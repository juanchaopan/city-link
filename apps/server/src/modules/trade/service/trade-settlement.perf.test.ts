import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryDatabase, type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import type { CitySummaryDoc } from '../../city';
import { makeOrderedPairId } from '../../shared';
import { buildCountryBundle, computeNextRegionSettleAt, type SlotDoc } from '../../world';
import { runDueRegionSettlements } from './trade-settlement-service';

const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;

function seedPerfCountry(
  db: MemoryDatabase,
  clockOrigin: number,
): { regionSlots: SlotDoc[]; settleAt: number } {
  const bundle = buildCountryBundle(1, clockOrigin);
  db.countries.set(bundle.country.id, bundle.country);
  db.riverNetworks.set(bundle.riverNetwork.id, bundle.riverNetwork);
  for (const r of bundle.regions) {
    db.regions.set(r.id, {
      ...r,
      state: r.seq === 1 ? 'full' : 'generating',
      opened_at: r.seq === 1 ? clockOrigin : null,
      city_count: r.seq === 1 ? 16 : 0,
      next_settle_at: computeNextRegionSettleAt(clockOrigin, r.settle_offset, clockOrigin),
    });
  }
  for (const s of bundle.slots) db.slots.set(s.id, s);
  for (const g of bundle.gateways) db.gateways.set(g.id, g);

  const reg1 = db.regions.get('c_1_1');
  if (!reg1) throw new Error('missing region c_1_1');
  const regionSlots = bundle.slots
    .filter((s) => s.region_id === 'c_1_1')
    .sort((a, b) => a.y - b.y || a.x - b.x);
  return { regionSlots, settleAt: reg1.next_settle_at };
}

function seedPerfCitySlots(
  db: MemoryDatabase,
  regionSlots: readonly SlotDoc[],
  clockOrigin: number,
): Map<string, string[]> {
  const cityPairsByCity = new Map<string, string[]>();
  regionSlots.forEach((slot, idx) => {
    const cityId = `perf_city_${String(idx + 1).padStart(2, '0')}`;
    slot.city_id = cityId;
    slot.free = false;
    cityPairsByCity.set(cityId, []);
    db.cityInboxes.set(cityId, {
      id: cityId,
      city_id: cityId,
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 0,
      toll_upto: 0,
      toll_credited_at: clockOrigin,
    });
  });
  return cityPairsByCity;
}

function addPerfBorderPair(
  db: MemoryDatabase,
  slotA: SlotDoc,
  slotB: SlotDoc,
  cityPairsByCity: Map<string, string[]>,
): void {
  const cityA = slotA.city_id;
  const cityB = slotB.city_id;
  if (!cityA || !cityB) return;
  const pairId = makeOrderedPairId(slotA.id, slotB.id);
  const isOrdered = slotA.id < slotB.id;
  db.borderPairs.set(pairId, {
    id: pairId,
    slot_a: isOrdered ? slotA.id : slotB.id,
    slot_b: isOrdered ? slotB.id : slotA.id,
    region_a: 'c_1_1',
    region_b: 'c_1_1',
    city_a: isOrdered ? cityA : cityB,
    city_b: isOrdered ? cityB : cityA,
    version: 1,
    ports: {
      highway: {
        cell: 100,
        side_a: { head: 'highway', matched: true },
        side_b: { head: 'highway', matched: true },
      },
      rail: {
        cell: 140,
        side_a: { head: 'rail', matched: true },
        side_b: { head: 'rail', matched: true },
      },
    },
  });
  cityPairsByCity.get(cityA)?.push(pairId);
  cityPairsByCity.get(cityB)?.push(pairId);
}

function seedPerfBorderPairs(
  db: MemoryDatabase,
  regionSlots: readonly SlotDoc[],
  cityPairsByCity: Map<string, string[]>,
): void {
  const slotByXY = new Map(regionSlots.map((s) => [`${String(s.x)},${String(s.y)}`, s]));
  for (const slot of regionSlots) {
    const right = slotByXY.get(`${String(slot.x + 1)},${String(slot.y)}`);
    if (right) addPerfBorderPair(db, slot, right, cityPairsByCity);
    const down = slotByXY.get(`${String(slot.x)},${String(slot.y + 1)}`);
    if (down) addPerfBorderPair(db, slot, down, cityPairsByCity);
  }
}

function buildPerfThroughRoutes(
  pairIds: readonly string[],
): NonNullable<CitySummaryDoc['through_routes']> {
  const sorted = [...pairIds].sort();
  const routes: NonNullable<CitySummaryDoc['through_routes']> = [];
  for (let i = 0; i < sorted.length; i += 1) {
    const fromPairId = sorted[i];
    if (!fromPairId) continue;
    for (let j = i + 1; j < sorted.length; j += 1) {
      const toPairId = sorted[j];
      if (!toPairId) continue;
      routes.push(
        {
          fromPairId,
          fromKind: 'highway',
          toPairId,
          toKind: 'highway',
          baseCostBps: 10_000,
          factorMilli: 1_200,
        },
        {
          fromPairId,
          fromKind: 'rail',
          toPairId,
          toKind: 'rail',
          baseCostBps: 10_000,
          factorMilli: 1_000,
        },
      );
    }
  }
  return routes;
}

const PERF_HUB_EXTRAS: readonly (
  'internationalAirport' | 'internationalPort' | 'domesticAirport'
)[] = ['internationalAirport', 'internationalPort', 'domesticAirport'];

function buildPerfCitySummary(
  slot: SlotDoc,
  idx: number,
  pairIds: readonly string[],
  settleAt: number,
): CitySummaryDoc {
  const cityId = slot.city_id ?? `perf_city_${String(idx + 1).padStart(2, '0')}`;
  const hubs: NonNullable<CitySummaryDoc['hub_facilities']> = [
    { facilityId: idx * 10 + 1, subtype: 'riverPort' },
  ];
  const extraSubtype = PERF_HUB_EXTRAS[idx];
  if (extraSubtype) hubs.push({ facilityId: 901 + idx, subtype: extraSubtype });

  const supply = {
    'consumerGood:2': 120,
    'consumerGood:3': 80,
    'consumerGood:4': 60,
    'agriculture:2': 100,
    'highTech:3': 90,
    'highTech:4': 50,
    'mineral:2': 70,
    'industrialGood:3': 85,
    'buildingMaterial:2': 95,
    'officeService:4': 40,
  };
  return {
    id: cityId,
    city_id: cityId,
    region_id: 'c_1_1',
    slot_id: slot.id,
    sync_seq: idx + 1,
    population: 3_000 + idx * 500,
    tax_per_game_day: 8_000_000,
    online_until: settleAt + MS_PER_GAME_DAY,
    ended: false,
    export_supply: supply,
    verified_supply: supply,
    unmet_demand: {
      consumerGood: 160,
      agriculture: 110,
      highTech: 95,
      mineral: 80,
      industrialGood: 90,
      buildingMaterial: 100,
      officeService: 60,
    },
    through_routes: buildPerfThroughRoutes(pairIds),
    connected_port_keys: pairIds.flatMap((pid) => [`highway:${pid}`, `rail:${pid}`]),
    docks: 1,
    hub_facilities: hubs,
    facilities: { riverPort: 1 },
    reward_attraction: 400,
    reward_attraction_detail: {
      shortAttraction: 400,
      longAttraction: 300,
      shortPerNeighbor: 100,
      shopperMultiplierBps: 11_000,
    },
    has_logistics_park: idx % 4 === 0,
    has_valid_passenger_station: idx % 3 === 0,
    mall_cap_2plus: 4_000,
  };
}

function seedPerfNationalDemand(db: MemoryDatabase, clockOrigin: number): void {
  db.nationalDemands.set('c_1_0', {
    id: 'c_1_0',
    country_id: 'c_1',
    game_date: 0,
    by_region: {
      c_1_1: {
        national: {
          consumerGood: 400,
          agriculture: 300,
          highTech: 350,
          mineral: 200,
          industrialGood: 300,
          buildingMaterial: 250,
          officeService: 180,
        },
        foreign: {
          consumerGood: 300,
          agriculture: 200,
          highTech: 300,
          mineral: 150,
          industrialGood: 200,
          buildingMaterial: 150,
          officeService: 150,
        },
      },
    },
    created_at: clockOrigin,
  });
}

describe('地区结算性能验收（16 城满编地区）', () => {
  it('单地区 16 城满编 + 24 条公路/铁路接口 + 河网水运 + 机场/国际港完整结算耗时远低于 0.3 秒（< 50 ms）', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionSlots, settleAt } = seedPerfCountry(db, clockOrigin);
    const cityPairsByCity = seedPerfCitySlots(db, regionSlots, clockOrigin);
    seedPerfBorderPairs(db, regionSlots, cityPairsByCity);

    regionSlots.forEach((slot, idx) => {
      const pairIds = cityPairsByCity.get(slot.city_id ?? '') ?? [];
      const summary = buildPerfCitySummary(slot, idx, pairIds, settleAt);
      db.citySummaries.set(summary.city_id, summary);
    });
    seedPerfNationalDemand(db, clockOrigin);

    const deps = {
      repository: createMemoryTradeRepository(db),
      world: createMemoryWorldRepository(db),
      city: createMemoryCityRepository(db),
      now: () => currentNowMs,
    };

    // 第 1 天作为 JIT 预热，第 2 天变更 sync_seq 强制完整重算并计时
    let currentNowMs = settleAt;
    const warmup = await runDueRegionSettlements(deps, {
      nowMs: currentNowMs,
      budgetDeadlineMs: currentNowMs + 5_000,
      settlementEnabled: true,
      settlementCycleSec: 1_440,
      maxRegionsPerTick: 1,
    });
    expect(warmup).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 });

    const firstSummary = db.citySummaries.get('perf_city_01');
    if (firstSummary) firstSummary.sync_seq += 1;
    currentNowMs = settleAt + MS_PER_GAME_DAY;
    for (const s of db.citySummaries.values()) {
      s.online_until = currentNowMs + MS_PER_GAME_DAY;
    }

    const start = performance.now();
    const outcome = await runDueRegionSettlements(deps, {
      nowMs: currentNowMs,
      budgetDeadlineMs: currentNowMs + 5_000,
      settlementEnabled: true,
      settlementCycleSec: 1_440,
      maxRegionsPerTick: 1,
    });
    const elapsedMs = performance.now() - start;

    expect(outcome).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 });
    expect(elapsedMs).toBeLessThan(50);

    const settledDoc = db.regionResults.get('c_1_1_2');
    expect(settledDoc).toBeDefined();
    expect(Object.keys(settledDoc?.per_city ?? {})).toHaveLength(16);
    expect(settledDoc?.links?.borderPairs.length).toBeGreaterThanOrEqual(24);
    expect(settledDoc?.links?.waterwayPairs.length).toBeGreaterThan(0);

    const totalTollsCredited = Array.from(db.cityInboxes.values()).reduce(
      (sum, inbox) => sum + inbox.toll_pending,
      0,
    );
    expect(totalTollsCredited).toBeGreaterThan(0);
  });
});
