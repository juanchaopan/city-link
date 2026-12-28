import { BALANCE_CONFIG_V1, computeDefaultForeignMarket } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryDatabase, type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createMemoryServer } from '../../../memory';
import type { CitySummaryDoc } from '../../city';
import { DAY_MS } from '../../shared';
import { buildCountryBundle, computeNextRegionSettleAt } from '../../world';
import {
  runDailyMaintenanceTrade,
  runDueRegionSettlements,
  runNationalAggregation,
  type TradeSettlementDeps,
} from './trade-settlement-service';

const MS_PER_GAME_DAY =
  BALANCE_CONFIG_V1.time.calendar.secPerGameHour *
  BALANCE_CONFIG_V1.time.calendar.gameHoursPerDay *
  1_000;
const MS_PER_GAME_HOUR = BALANCE_CONFIG_V1.time.calendar.secPerGameHour * 1_000;

function seedThreeCityTransitRegion(
  db: MemoryDatabase,
  clockOrigin: number,
  onlineUntil: number,
): { regionId: string; cityA: string; cityB: string; cityC: string } {
  const bundle = buildCountryBundle(1, clockOrigin);
  db.countries.set(bundle.country.id, bundle.country);
  db.riverNetworks.set(bundle.riverNetwork.id, bundle.riverNetwork);
  for (const r of bundle.regions) {
    db.regions.set(r.id, {
      ...r,
      state: r.seq === 1 ? 'open' : 'generating',
      opened_at: r.seq === 1 ? clockOrigin : null,
      next_settle_at: computeNextRegionSettleAt(clockOrigin, r.settle_offset, clockOrigin),
    });
  }
  for (const s of bundle.slots) db.slots.set(s.id, s);
  for (const g of bundle.gateways) db.gateways.set(g.id, g);

  const regionId = 'c_1_1';
  const slotA = 'c_1_1_1';
  const slotB = 'c_1_1_2';
  const slotC = 'c_1_1_3';
  const cityA = 'pA_1';
  const cityB = 'pB_1';
  const cityC = 'pC_1';
  const pairAB = `${slotA}_${slotB}`;
  const pairBC = `${slotB}_${slotC}`;

  const makeInbox = (cityId: string) => ({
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
  db.cityInboxes.set(cityA, makeInbox(cityA));
  db.cityInboxes.set(cityB, makeInbox(cityB));
  db.cityInboxes.set(cityC, makeInbox(cityC));

  const sumA: CitySummaryDoc = {
    id: cityA,
    city_id: cityA,
    region_id: regionId,
    slot_id: slotA,
    sync_seq: 5,
    population: 400,
    tax_per_game_day: 2_000_000,
    online_until: onlineUntil,
    ended: false,
    export_supply: { 'consumerGood:2': 100 },
    verified_supply: { 'consumerGood:2': 100 },
    unmet_demand: {},
    through_routes: [],
    connected_port_keys: [`highway:${pairAB}`],
    docks: 0,
    hub_facilities: [],
    facilities: {},
    reward_attraction: 0,
  };
  const sumB: CitySummaryDoc = {
    id: cityB,
    city_id: cityB,
    region_id: regionId,
    slot_id: slotB,
    sync_seq: 6,
    population: 500,
    tax_per_game_day: 5_000_000,
    online_until: onlineUntil,
    ended: false,
    export_supply: {},
    verified_supply: {},
    unmet_demand: {},
    through_routes: [
      {
        fromPairId: pairAB,
        fromKind: 'highway',
        toPairId: pairBC,
        toKind: 'highway',
        baseCostBps: 10_000,
        factorMilli: 1_000,
      },
    ],
    connected_port_keys: [`highway:${pairAB}`, `highway:${pairBC}`],
    docks: 0,
    hub_facilities: [],
    facilities: {},
    reward_attraction: 0,
  };
  const sumC: CitySummaryDoc = {
    id: cityC,
    city_id: cityC,
    region_id: regionId,
    slot_id: slotC,
    sync_seq: 7,
    population: 800,
    tax_per_game_day: 2_000_000,
    online_until: onlineUntil,
    ended: false,
    export_supply: {},
    verified_supply: {},
    unmet_demand: { consumerGood: 100 },
    through_routes: [],
    connected_port_keys: [`highway:${pairBC}`],
    docks: 0,
    hub_facilities: [],
    facilities: {},
    reward_attraction: 0,
  };
  db.citySummaries.set(cityA, sumA);
  db.citySummaries.set(cityB, sumB);
  db.citySummaries.set(cityC, sumC);

  db.borderPairs.set(pairAB, {
    id: pairAB,
    slot_a: slotA,
    slot_b: slotB,
    region_a: regionId,
    region_b: regionId,
    city_a: cityA,
    city_b: cityB,
    version: 1,
    ports: {
      highway: {
        cell: 100,
        side_a: { head: 'highway', matched: true },
        side_b: { head: 'highway', matched: true },
      },
    },
  });
  db.borderPairs.set(pairBC, {
    id: pairBC,
    slot_a: slotB,
    slot_b: slotC,
    region_a: regionId,
    region_b: regionId,
    city_a: cityB,
    city_b: cityC,
    version: 1,
    ports: {
      highway: {
        cell: 120,
        side_a: { head: 'highway', matched: true },
        side_b: { head: 'highway', matched: true },
      },
    },
  });

  return { regionId, cityA, cityB, cityC };
}

function makeDeps(db: MemoryDatabase, now: () => number): TradeSettlementDeps {
  return {
    repository: createMemoryTradeRepository(db),
    world: createMemoryWorldRepository(db),
    city: createMemoryCityRepository(db),
    now,
  };
}

describe('地区结算服务：租约并发、同输入跳过重算、离线跳过、国家汇总与 04:00 维护', () => {
  it('两个并发 tick 同时抢同一个到期地区：仅一个抢到租约并写一次 region_result、发一次 toll_pending', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionId, cityB } = seedThreeCityTransitRegion(
      db,
      clockOrigin,
      clockOrigin + 10 * MS_PER_GAME_DAY,
    );
    const region = db.regions.get(regionId);
    if (!region) throw new Error('missing region');
    const settleAt = region.next_settle_at;

    const deps = makeDeps(db, () => settleAt);
    const [out1, out2] = await Promise.all([
      runDueRegionSettlements(deps, {
        nowMs: settleAt,
        budgetDeadlineMs: settleAt + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 1_440,
      }),
      runDueRegionSettlements(deps, {
        nowMs: settleAt,
        budgetDeadlineMs: settleAt + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 1_440,
      }),
    ]);

    expect(out1.settledRegions + out2.settledRegions).toBe(1);
    expect(db.regionResults.size).toBe(1);
    const doc = db.regionResults.get(`${regionId}_1`);
    expect(doc).toBeDefined();
    const expectedToll = doc?.per_city[cityB]?.total_toll ?? 0;
    expect(expectedToll).toBeGreaterThan(0);
    // 过路费严格只加了一次，绝不双发
    expect(db.cityInboxes.get(cityB)?.toll_pending).toBe(expectedToll);
    expect(db.cityInboxes.get(cityB)?.toll_upto).toBe(1);
    expect(db.regions.get(regionId)?.next_settle_at).toBe(settleAt + MS_PER_GAME_DAY);
  });

  function settleOneDay(db: MemoryDatabase, nowMs: number) {
    return runDueRegionSettlements(
      makeDeps(db, () => nowMs),
      {
        nowMs,
        budgetDeadlineMs: nowMs + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 1_440,
      },
    );
  }

  function seedSingleOpenRegionCountry(db: MemoryDatabase, clockOrigin: number): void {
    const bundle = buildCountryBundle(1, clockOrigin);
    db.countries.set(bundle.country.id, bundle.country);
    db.riverNetworks.set(bundle.riverNetwork.id, bundle.riverNetwork);
    for (const r of bundle.regions) {
      db.regions.set(r.id, {
        ...r,
        state: r.seq === 1 ? 'open' : 'generating',
        opened_at: r.seq === 1 ? clockOrigin : null,
        next_settle_at: computeNextRegionSettleAt(clockOrigin, r.settle_offset, clockOrigin),
      });
    }
    for (const s of bundle.slots) db.slots.set(s.id, s);
    for (const g of bundle.gateways) db.gateways.set(g.id, g);
  }

  function mustGet<T>(map: ReadonlyMap<string, T>, key: string): T {
    const val = map.get(key);
    if (val === undefined) throw new Error(`missing map entry: ${key}`);
    return val;
  }

  function seedRegionLeftoverResult(
    db: MemoryDatabase,
    opts: {
      regionId: string;
      gameDate: number;
      leftoverDemand: Record<string, number>;
      leftoverSupply: Record<string, number>;
      createdAt: number;
      foreignLeftoverSupply?: Record<string, number>;
    },
  ): void {
    db.regionResults.set(`${opts.regionId}_${String(opts.gameDate)}`, {
      id: `${opts.regionId}_${String(opts.gameDate)}`,
      region_id: opts.regionId,
      country_id: 'c_1',
      game_date: opts.gameDate,
      per_city: {},
      leftover_demand: opts.leftoverDemand,
      leftover_supply: opts.leftoverSupply,
      ...(opts.foreignLeftoverSupply
        ? { foreign_leftover_supply: opts.foreignLeftoverSupply }
        : {}),
      created_at: opts.createdAt,
    });
  }

  function seedDomesticAirportExporter(
    db: MemoryDatabase,
    day3SettleMs: number,
    clockOrigin: number,
  ): void {
    db.citySummaries.set('pNat_1', {
      id: 'pNat_1',
      city_id: 'pNat_1',
      region_id: 'c_1_1',
      slot_id: 'c_1_1_1',
      sync_seq: 1,
      population: 1_000,
      tax_per_game_day: 2_000_000,
      online_until: day3SettleMs + 8 * 3_600_000,
      ended: false,
      export_supply: { 'consumerGood:3': 200 },
      verified_supply: { 'consumerGood:3': 200 },
      unmet_demand: {},
      through_routes: [],
      connected_port_keys: [],
      docks: 0,
      hub_facilities: [{ facilityId: 50, subtype: 'domesticAirport' }],
      facilities: { domesticAirport: 1 },
      reward_attraction: 0,
    });
    db.cityInboxes.set('pNat_1', {
      id: 'pNat_1',
      city_id: 'pNat_1',
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 0,
      toll_upto: 0,
      toll_credited_at: clockOrigin,
    });
  }

  it('连续两游戏日 inputs 完全相同时跳过重算、照抄写入新 game_date，且照常给在市场城累加新一天的过路费', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionId, cityA, cityB } = seedThreeCityTransitRegion(
      db,
      clockOrigin,
      clockOrigin + 10 * MS_PER_GAME_DAY,
    );
    let nowMs = mustGet(db.regions, regionId).next_settle_at;

    const day1 = await settleOneDay(db, nowMs);
    expect(day1).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 });
    const day1Doc = mustGet(db.regionResults, `${regionId}_1`);
    const dailyToll = day1Doc.per_city[cityB]?.total_toll ?? 0;
    expect(dailyToll).toBeGreaterThan(0);
    expect(mustGet(db.cityInboxes, cityB).toll_pending).toBe(dailyToll);

    nowMs += MS_PER_GAME_DAY;
    const day2 = await settleOneDay(db, nowMs);
    expect(day2).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 1 });
    const day2Doc = mustGet(db.regionResults, `${regionId}_2`);
    expect(day2Doc.per_city).toEqual(day1Doc.per_city);
    expect(day2Doc.game_date).toBe(2);
    expect(mustGet(db.cityInboxes, cityB).toll_pending).toBe(dailyToll * 2);
    expect(mustGet(db.cityInboxes, cityB).toll_upto).toBe(2);

    mustGet(db.citySummaries, cityA).sync_seq += 1;
    nowMs += MS_PER_GAME_DAY;
    const day3 = await settleOneDay(db, nowMs);
    expect(day3).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 });
    expect(db.regionResults.has(`${regionId}_3`)).toBe(true);
  });

  it('全地区离线超 8 小时（无 inMarket 城）时跳过结算且不写 region_result；settlement_enabled=false 时直接跳过', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionId, cityB } = seedThreeCityTransitRegion(db, clockOrigin, clockOrigin + 1_000);
    const region = db.regions.get(regionId);
    if (!region) throw new Error('missing region');
    const settleAt = region.next_settle_at;
    const deps = makeDeps(db, () => settleAt);

    // 1. settlement_enabled = false -> 直接跳过，不推进租约
    const disabled = await runDueRegionSettlements(deps, {
      nowMs: settleAt,
      budgetDeadlineMs: settleAt + 5_000,
      settlementEnabled: false,
      settlementCycleSec: 1_440,
    });
    expect(disabled).toEqual({ settledRegions: 0, skippedRegions: 0, copiedRegions: 0 });
    expect(db.regions.get(regionId)?.next_settle_at).toBe(settleAt);

    // 2. 开启后因全部城市 online_until <= settleAt，跳过且不写 region_result、不发过路费
    const offline = await runDueRegionSettlements(deps, {
      nowMs: settleAt,
      budgetDeadlineMs: settleAt + 5_000,
      settlementEnabled: true,
      settlementCycleSec: 1_440,
    });
    expect(offline).toEqual({ settledRegions: 0, skippedRegions: 1, copiedRegions: 0 });
    expect(db.regionResults.size).toBe(0);
    expect(db.cityInboxes.get(cityB)?.toll_pending).toBe(0);
  });

  it('单地区开放全国需求严格为 0；双地区开放汇总后互相提供全国需求份额并在次日结算卖出 3★ 货', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    seedSingleOpenRegionCountry(db, clockOrigin);
    seedRegionLeftoverResult(db, {
      regionId: 'c_1_1',
      gameDate: 1,
      leftoverDemand: { consumerGood: 300 },
      leftoverSupply: { consumerGood: 200 },
      createdAt: clockOrigin + MS_PER_GAME_DAY,
      foreignLeftoverSupply: { consumerGood: 50 },
    });

    const runAggAt = (ts: number) =>
      runNationalAggregation(
        makeDeps(db, () => ts),
        { nowMs: ts, budgetDeadlineMs: ts + 5_000 },
      );

    expect((await runAggAt(clockOrigin + 30 * MS_PER_GAME_HOUR)).aggregatedCountries).toBe(0);
    expect(db.nationalDemands.size).toBe(0);

    const aggDay1Ms = clockOrigin + 36 * MS_PER_GAME_HOUR;
    expect((await runAggAt(aggDay1Ms)).aggregatedCountries).toBe(1);
    const nd1 = mustGet(db.nationalDemands, 'c_1_1');
    expect(nd1.by_region.c_1_1).toEqual({
      national: {
        consumerGood: 0,
        agriculture: 0,
        highTech: 0,
        mineral: 0,
        industrialGood: 0,
        buildingMaterial: 0,
        officeService: 0,
      },
      foreign: computeDefaultForeignMarket(0).capsByCategory,
    });

    const reg2 = mustGet(db.regions, 'c_1_2');
    reg2.state = 'open';
    reg2.opened_at = aggDay1Ms;
    seedRegionLeftoverResult(db, {
      regionId: 'c_1_1',
      gameDate: 2,
      leftoverDemand: { consumerGood: 100 },
      leftoverSupply: { consumerGood: 400 },
      createdAt: clockOrigin + 2 * MS_PER_GAME_DAY,
    });
    seedRegionLeftoverResult(db, {
      regionId: 'c_1_2',
      gameDate: 2,
      leftoverDemand: { consumerGood: 500 },
      leftoverSupply: { consumerGood: 200 },
      createdAt: clockOrigin + 2 * MS_PER_GAME_DAY,
    });

    expect((await runAggAt(clockOrigin + 60 * MS_PER_GAME_HOUR)).aggregatedCountries).toBe(1);
    const nd2 = mustGet(db.nationalDemands, 'c_1_2');
    expect(nd2.by_region.c_1_1?.national.consumerGood).toBe(500);
    expect(nd2.by_region.c_1_2?.national.consumerGood).toBe(100);

    const reg1 = mustGet(db.regions, 'c_1_1');
    const day3SettleMs = clockOrigin + 3 * MS_PER_GAME_DAY + reg1.settle_offset * 1_000;
    reg1.next_settle_at = day3SettleMs;
    seedDomesticAirportExporter(db, day3SettleMs, clockOrigin);

    const settleDay3 = await settleOneDay(db, day3SettleMs);
    expect(settleDay3.settledRegions).toBe(1);
    const pNatEntry = mustGet(db.regionResults, 'c_1_1_3').per_city.pNat_1;
    expect(pNatEntry?.tier_sale_rates?.['consumerGood:3']?.nationalMilli).toBe(800);
    expect(pNatEntry?.main_destinations?.consumerGood).toBe(reg2.name);
  });

  it('北京时间 04:00 幂等入队 daily_maint_<YYYYMMDD>，按国际机场/国际港城数更新 foreign_market 并清理超 3 天 region_result', async () => {
    // 2026-12-27 03:59 北京时间 = 2026-12-26 19:59 UTC
    let nowMs = Date.UTC(2026, 11, 26, 19, 59, 0);
    const server = createMemoryServer({ now: () => nowMs });
    const db = server.database;

    // 种 3 座城：1 座活跃国际机场、1 座活跃国际港、1 座已结束国际机场（不计数）、1 座仅内河码头（不计数）
    const baseSummary = {
      region_id: 'c_1_1',
      sync_seq: 1,
      population: 100,
      tax_per_game_day: 100_000,
      online_until: nowMs + DAY_MS,
    };
    db.citySummaries.set('c_air', {
      ...baseSummary,
      id: 'c_air',
      city_id: 'c_air',
      ended: false,
      facilities: { internationalAirport: 1 },
    });
    db.citySummaries.set('c_port', {
      ...baseSummary,
      id: 'c_port',
      city_id: 'c_port',
      ended: false,
      hub_facilities: [{ facilityId: 9, subtype: 'internationalPort' }],
    });
    db.citySummaries.set('c_ended', {
      ...baseSummary,
      id: 'c_ended',
      city_id: 'c_ended',
      ended: true,
      facilities: { internationalAirport: 1 },
    });
    db.citySummaries.set('c_dock', {
      ...baseSummary,
      id: 'c_dock',
      city_id: 'c_dock',
      ended: false,
      facilities: { riverPort: 1, domesticAirport: 1 },
    });

    // 种一条 4 天前的过期 region_result 与一条 1 天前的保留 region_result
    db.regionResults.set('c_1_1_1', {
      id: 'c_1_1_1',
      region_id: 'c_1_1',
      country_id: 'c_1',
      game_date: 1,
      per_city: {},
      created_at: nowMs - 4 * DAY_MS,
    });
    db.regionResults.set('c_1_1_5', {
      id: 'c_1_1_5',
      region_id: 'c_1_1',
      country_id: 'c_1',
      game_date: 5,
      per_city: {},
      created_at: nowMs - DAY_MS,
    });

    // 03:59 北京时间：不入队 daily_maint_20261227
    const beforeTick = await server.runTick({ budgetMs: 5_000 });
    expect(beforeTick.executedDailyMaintenance).toBe(0);
    expect(db.jobs.has('daily_maint_20261227')).toBe(false);
    expect(db.foreignMarkets.size).toBe(0);

    // 推进到 04:00 北京时间（2026-12-26 20:00 UTC）：幂等入队并执行每日维护
    nowMs = Date.UTC(2026, 11, 26, 20, 0, 0);
    const atFourTick = await server.runTick({ budgetMs: 5_000 });
    expect(atFourTick.executedDailyMaintenance).toBe(1);
    expect(db.jobs.get('daily_maint_20261227')?.state).toBe('done');

    // 验证 7 类 foreign_market 全部按 N=2（c_air + c_port）更新
    const expectedForeign = computeDefaultForeignMarket(2);
    expect(db.foreignMarkets.size).toBe(7);
    for (const cat of expectedForeign.categories) {
      const doc = db.foreignMarkets.get(`c_1_${cat.category}`);
      expect(doc).toMatchObject({
        country_id: 'c_1',
        category: cat.category,
        demand_cap: cat.demandCap,
        cities_with_gateway: 2,
        price_factor_airport: cat.priceFactorAirportBps,
        price_factor_port: cat.priceFactorPortBps,
      });
    }
    // 过期 4 天的 region_result 已清理，1 天前的保留
    expect(db.regionResults.has('c_1_1_1')).toBe(false);
    expect(db.regionResults.has('c_1_1_5')).toBe(true);

    // 同日 05:00 再次 tick：幂等不重复执行
    nowMs = Date.UTC(2026, 11, 26, 21, 0, 0);
    const repeatTick = await server.runTick({ budgetMs: 5_000 });
    expect(repeatTick.executedDailyMaintenance).toBe(0);
    expect(db.jobs.get('daily_maint_20261227')?.state).toBe('done');

    // 直接调用 runDailyMaintenanceTrade 返回精确统计
    const directRes = await runDailyMaintenanceTrade(
      makeDeps(db, () => nowMs),
      { nowMs },
    );
    expect(directRes).toEqual({ completed: true, updatedCountries: 1, deletedRegionResults: 0 });
  });

  it('C5: settlement_cycle_sec=600 在同一游戏日两次租约到期时，第二次直接跳过且不重复发过路费', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionId, cityB } = seedThreeCityTransitRegion(
      db,
      clockOrigin,
      clockOrigin + 10 * MS_PER_GAME_DAY,
    );
    const firstSettleAt = mustGet(db.regions, regionId).next_settle_at;

    const first = await runDueRegionSettlements(
      makeDeps(db, () => firstSettleAt),
      {
        nowMs: firstSettleAt,
        budgetDeadlineMs: firstSettleAt + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 600,
      },
    );
    expect(first).toEqual({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 });
    expect(db.regionResults.size).toBe(1);
    const firstToll = mustGet(db.cityInboxes, cityB).toll_pending;
    expect(firstToll).toBeGreaterThan(0);

    // 600 秒后仍处于同一游戏日（1 游戏日 = 1440 秒），租约再次到期时必须跳过，toll_pending 绝不翻倍
    const secondSettleAt = firstSettleAt + 600_000;
    const second = await runDueRegionSettlements(
      makeDeps(db, () => secondSettleAt),
      {
        nowMs: secondSettleAt,
        budgetDeadlineMs: secondSettleAt + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 600,
      },
    );
    expect(second).toEqual({ settledRegions: 0, skippedRegions: 1, copiedRegions: 0 });
    expect(db.regionResults.size).toBe(1);
    expect(mustGet(db.cityInboxes, cityB).toll_pending).toBe(firstToll);
  });

  it('C10: daily_maintenance 在小预算下按国家与过期删除批次分段续跑，不漏国家也不漏过期清理', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    for (const seq of [1, 2, 3]) {
      const bundle = buildCountryBundle(seq, clockOrigin);
      db.countries.set(bundle.country.id, bundle.country);
      for (const r of bundle.regions) {
        db.regions.set(r.id, { ...r, state: r.seq === 1 ? 'open' : 'generating' });
      }
    }
    const baseNow = clockOrigin + 10 * DAY_MS;
    for (let i = 1; i <= 5; i += 1) {
      db.regionResults.set(`c_1_1_${String(i)}`, {
        id: `c_1_1_${String(i)}`,
        region_id: 'c_1_1',
        country_id: 'c_1',
        game_date: i,
        per_city: {},
        created_at: baseNow - 5 * DAY_MS,
      });
    }

    // 每次调用查库/删除推进时钟，迫使每步仅处理 1 国或 1 批（limit=2）后交出 nextCursor
    let clock = baseNow;
    const rawRepo = createMemoryTradeRepository(db);
    const wrappedRepo = {
      ...rawRepo,
      upsertForeignMarkets: async (docs: Parameters<typeof rawRepo.upsertForeignMarkets>[0]) => {
        await rawRepo.upsertForeignMarkets(docs);
        clock += 100;
      },
      deleteExpiredRegionResults: async (beforeMs: number, limit?: number) => {
        const res = await rawRepo.deleteExpiredRegionResults(beforeMs, limit);
        clock += 100;
        return res;
      },
    };
    const deps: TradeSettlementDeps = {
      repository: wrappedRepo,
      world: createMemoryWorldRepository(db),
      city: createMemoryCityRepository(db),
      now: () => clock,
    };

    let cursor: { phase: 'foreign_market' | 'cleanup'; countrySeqAfter?: number } | undefined;
    let totalUpdated = 0;
    let totalDeleted = 0;
    let steps = 0;
    let completed = false;
    while (!completed && steps < 10) {
      steps += 1;
      const stepRes = await runDailyMaintenanceTrade(deps, {
        nowMs: baseNow,
        budgetDeadlineMs: clock + 50,
        ...(cursor ? { cursor } : {}),
        deleteBatchLimit: 2,
      });
      totalUpdated += stepRes.updatedCountries;
      totalDeleted += stepRes.deletedRegionResults;
      completed = stepRes.completed;
      cursor = stepRes.nextCursor;
    }

    expect(completed).toBe(true);
    expect(steps).toBeGreaterThanOrEqual(4);
    expect(totalUpdated).toBe(3);
    expect(totalDeleted).toBe(5);
    expect(db.foreignMarkets.size).toBe(21);
    expect(db.regionResults.size).toBe(0);
  });

  it('C11: runNationalAggregation 一次性批量过滤已汇总国家，跳过前 120 国并成功汇总尾部第 121 国', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const aggNowMs = clockOrigin + 36 * MS_PER_GAME_HOUR;
    for (let seq = 1; seq <= 121; seq += 1) {
      const id = `c_${String(seq)}`;
      db.countries.set(id, {
        id,
        seq,
        name: `国家${String(seq)}`,
        seed: seq,
        terrain_version: 1,
        clock_origin: clockOrigin,
        shape: [],
        created_at: clockOrigin,
      });
      db.regions.set(`${id}_1`, {
        id: `${id}_1`,
        country_id: id,
        country_seq: seq,
        seq: 1,
        layout_region_id: 0,
        name: '一区',
        grid_x: 0,
        grid_y: 0,
        climate: 'temperate',
        settle_offset: 0,
        next_settle_at: clockOrigin + MS_PER_GAME_DAY,
        state: 'open',
        city_count: 1,
        opened_at: clockOrigin,
      });
      if (seq <= 120) {
        db.nationalDemands.set(`${id}_1`, {
          id: `${id}_1`,
          country_id: id,
          game_date: 1,
          by_region: {},
          created_at: aggNowMs,
        });
      }
    }

    const repo = createMemoryTradeRepository(db);
    const findByIdSpy = vi.spyOn(repo, 'findNationalDemandById');
    const batchCheckSpy = vi.spyOn(repo, 'listExistingNationalDemandIds');
    const deps: TradeSettlementDeps = {
      repository: repo,
      world: createMemoryWorldRepository(db),
      city: createMemoryCityRepository(db),
      now: () => aggNowMs,
    };

    const out = await runNationalAggregation(deps, {
      nowMs: aggNowMs,
      budgetDeadlineMs: aggNowMs + 5_000,
    });
    expect(out).toEqual({ aggregatedCountries: 1 });
    expect(batchCheckSpy).toHaveBeenCalledTimes(1);
    expect(findByIdSpy).not.toHaveBeenCalled();
    expect(db.nationalDemands.has('c_121_1')).toBe(true);
  });

  it('C12/C13: 单地区与单城过路费异常被隔离且支持重试，预算耗尽入口 0 查库直接短路', async () => {
    const db = createMemoryDatabase();
    const clockOrigin = 1_700_000_000_000;
    const { regionId, cityB } = seedThreeCityTransitRegion(
      db,
      clockOrigin,
      clockOrigin + 10 * MS_PER_GAME_DAY,
    );
    const reg1 = mustGet(db.regions, regionId);
    const reg2 = mustGet(db.regions, 'c_1_2');
    reg2.state = 'open';
    reg2.next_settle_at = reg1.next_settle_at;
    const settleAt = reg1.next_settle_at;

    // 1. C13: 入口实时时间已达 budgetDeadlineMs 时，结算与汇总直接短路 0 查库
    const worldRepo = createMemoryWorldRepository(db);
    const listDueSpy = vi.spyOn(worldRepo, 'listDueSettlementRegions');
    const listCountriesSpy = vi.spyOn(worldRepo, 'listCountries');
    const exhaustedDeps: TradeSettlementDeps = {
      repository: createMemoryTradeRepository(db),
      world: worldRepo,
      city: createMemoryCityRepository(db),
      now: () => settleAt + 100,
    };
    expect(
      await runDueRegionSettlements(exhaustedDeps, {
        nowMs: settleAt,
        budgetDeadlineMs: settleAt + 50,
        settlementEnabled: true,
        settlementCycleSec: 1_440,
      }),
    ).toEqual({ settledRegions: 0, skippedRegions: 0, copiedRegions: 0 });
    expect(
      await runNationalAggregation(exhaustedDeps, {
        nowMs: settleAt,
        budgetDeadlineMs: settleAt + 50,
      }),
    ).toEqual({ aggregatedCountries: 0 });
    expect(listDueSpy).not.toHaveBeenCalled();
    expect(listCountriesSpy).not.toHaveBeenCalled();

    // 2. C12: 第 1 个地区抛错不阻断第 2 个地区；过路费发放首次失败重试 1 次后成功入账
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const rawCity = createMemoryCityRepository(db);
    let tollAttempt = 0;
    const flakyCity = {
      ...rawCity,
      listCitySummariesByRegion: async (rId: string) => {
        if (rId === 'c_1_2') throw new Error('region 2 transient error');
        return rawCity.listCitySummariesByRegion(rId);
      },
      incrementCityTollPending: async (cId: string, delta: number, gameDate: number) => {
        if (cId === cityB && tollAttempt === 0) {
          tollAttempt += 1;
          throw new Error('tx conflict');
        }
        await rawCity.incrementCityTollPending(cId, delta, gameDate);
      },
    };
    const res = await runDueRegionSettlements(
      {
        repository: createMemoryTradeRepository(db),
        world: createMemoryWorldRepository(db),
        city: flakyCity,
        now: () => settleAt,
      },
      {
        nowMs: settleAt,
        budgetDeadlineMs: settleAt + 5_000,
        settlementEnabled: true,
        settlementCycleSec: 1_440,
      },
    );
    expect(res.settledRegions).toBe(1);
    expect(tollAttempt).toBe(1);
    expect(mustGet(db.cityInboxes, cityB).toll_pending).toBeGreaterThan(0);
    expect(warnSpy).toHaveBeenCalled();
    warnSpy.mockRestore();
  });

  it('安全防作弊 4：内存适配器 incrementCityTollPending 按 gameDate 严格幂等，重试不重复加钱，次日正常累加', async () => {
    const db = createMemoryDatabase();
    db.cityInboxes.set('city_toll', {
      id: 'city_toll',
      city_id: 'city_toll',
      credit_seq: 1,
      ports_version: 0,
      mail_version: 0,
      adjust_flag: false,
      toll_pending: 100,
      toll_upto: 4,
      toll_credited_at: 0,
    });
    const cityRepo = createMemoryCityRepository(db);

    // 同 gameDate = 5 连续调用两次（模拟重试）-> 严格只累加一次
    await cityRepo.incrementCityTollPending('city_toll', 800, 5);
    await cityRepo.incrementCityTollPending('city_toll', 800, 5);
    expect(mustGet(db.cityInboxes, 'city_toll')).toMatchObject({
      toll_pending: 900,
      toll_upto: 5,
    });

    // 更旧 gameDate = 3 幂等忽略
    await cityRepo.incrementCityTollPending('city_toll', 500, 3);
    expect(mustGet(db.cityInboxes, 'city_toll')).toMatchObject({
      toll_pending: 900,
      toll_upto: 5,
    });

    // 次日 gameDate = 6 正常累加
    await cityRepo.incrementCityTollPending('city_toll', 350, 6);
    expect(mustGet(db.cityInboxes, 'city_toll')).toMatchObject({
      toll_pending: 1_250,
      toll_upto: 6,
    });
  });
});
