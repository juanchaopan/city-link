import type { SyncChanges, SyncTransitLine } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { cancel, drawRail, placeFreightStation, undo } from './sync-ops-test-kit';
import { collectChanges, connectServer, elapse, syncCity, verifyChanges } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import type { VerifySyncBatchResult } from './sync-verify';
import {
  advance,
  createTransitTestCity,
  layRoad,
  planBus,
  planMetro,
  startLine,
  traceTiles,
} from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

const { railTrack, railFreightStation, metroLine, metroStation, busLine, busStop, twoLaneRoad } =
  BALANCE_CONFIG_V1.money.transportInfra;

const BUS_STOPS: readonly Point[] = [
  [12, 10],
  [30, 10],
];
const WEST_EAST: readonly Point[] = [
  [50, 100],
  [80, 100],
];
const LONGER: readonly Point[] = [...WEST_EAST, [95, 115]];
const METRO_COST = 31 * metroLine.buildCost + 2 * metroStation.buildCost;
/** 公交走的那条路每天的维护费。 */
const ROAD_DAILY = 31 * twoLaneRoad.dailyMaintenance;

interface TestPair {
  readonly city: TransitTestCity;
  readonly server: ServerCity;
}

function createCity(): TestPair {
  const city = createTransitTestCity();
  layRoad(city, [
    [10, 10],
    [40, 10],
  ]);
  advance(city, 1);
  return { city, server: connectServer(city) };
}

function advanceSynced({ city, server }: TestPair, seconds: number): void {
  for (let left = seconds; left > 0; left -= 300) {
    elapse(city, Math.min(left, 300));
    syncCity(city, server);
  }
}

function onlyLine({ verified }: ServerCity): SyncTransitLine {
  const [line] = verified.transitLines ?? [];
  if (!line) throw new Error('服务端没有线路');
  return line;
}

/** 有一条建成的地铁线的城市。 */
function createMetroCity(): TestPair & { readonly line: SyncTransitLine } {
  const pair = createCity();
  startLine(pair.city, planMetro(pair.city, WEST_EAST));
  advanceSynced(pair, 900);
  return { ...pair, line: onlyLine(pair.server) };
}

/** 客户端说一分钱没花，服务端按造价下限补扣。 */
function expectCharged(result: VerifySyncBatchResult, server: ServerCity, cost: number): void {
  expect(result.minExpense).toBe(cost);
  expect(result.nextMoney).toBe(server.money - cost);
}

const cancelOnly = (cancelledIds: number[]): Partial<SyncChanges> => ({
  constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] },
});

describe('等级、位置、条数和编号不合规则的不收', () => {
  it.each<{ name: string; level: number; act: (city: TransitTestCity) => unknown }>([
    { name: '铁轨要 3 级', level: 2, act: (city) => drawRail(city, [10, 20], [30, 20]) },
    { name: '公交线要 4 级', level: 3, act: (city) => startLine(city, planBus(city, BUS_STOPS)) },
    {
      name: '地铁线和地铁站要 6 级',
      level: 5,
      act: (city) => startLine(city, planMetro(city, WEST_EAST)),
    },
  ])('$name', ({ level, act }) => {
    const { city, server } = createCity();
    act(city);
    city.state.level = level;
    const { audit, nextVerifiedState } = verifyChanges(city, server, collectChanges(city, server));
    expect(audit.clipped).toBe(true);
    expect(nextVerifiedState.rails).toEqual([]);
    expect(nextVerifiedState.objects).toEqual([]);
    expect(nextVerifiedState.transitLines).toBeUndefined();
  });

  it('火车站要 3 级，还要压着 4 格笔直的铁轨', () => {
    const pair = createCity();
    const { city, server } = pair;
    drawRail(city, [10, 20], [30, 20]);
    advanceSynced(pair, 400);
    placeFreightStation(city, [12, 20]);
    const changes = collectChanges(city, server);
    const verifyMoved = (moved: Partial<SyncChanges['objectsUpsert'][number]>) =>
      verifyChanges(city, server, {
        ...changes,
        objectsUpsert: changes.objectsUpsert.map((station) => ({ ...station, ...moved })),
      });
    for (const moved of [
      { anchorY: 40 },
      { width: 2, depth: 4 },
      { anchorX: 28 },
      { width: 1, depth: 1 },
      { subtype: 'railFreightStation', anchorY: 40 },
    ]) {
      const result = verifyMoved(moved);
      expect(result.audit.reasons).toContain('FACILITY_REJECTED');
      expect(result.nextVerifiedState.objects).toEqual([]);
    }
    expectCharged(verifyMoved({}), server, railFreightStation.buildCost);
    city.state.level = 2;
    expect(verifyMoved({}).audit.reasons).toContain('FACILITY_LEVEL_LOCKED');
  });

  it('地铁站放在坡上不收，停靠它的线也不收', () => {
    const { city, server } = createCity();
    startLine(city, planMetro(city, WEST_EAST));
    city.terrain.heights[100 * 257 + 50] = 2;
    const { audit, nextVerifiedState } = verifyChanges(city, server, collectChanges(city, server));
    expect(audit.reasons).toContain('FACILITY_TERRAIN_INVALID');
    expect(audit.reasons).toContain('TRANSIT_LINE_REJECTED');
    expect(nextVerifiedState.transitLines).toBeUndefined();
  });

  it.each<{ name: string; points: readonly Point[] }>([
    {
      name: '在道路上转弯',
      points: [
        [20, 6],
        [20, 10],
        [24, 14],
      ],
    },
    {
      name: '和道路同向重叠',
      points: [
        [12, 10],
        [20, 10],
      ],
    },
    {
      name: '铺到地图边',
      points: [
        [0, 30],
        [10, 30],
      ],
    },
  ])('铁轨$name，不收', ({ points }) => {
    const { city, server } = createCity();
    const tiles = traceTiles(...points);
    const railsUpsert = [{ id: 900, tiles, length: tiles.length }];
    const { audit, nextVerifiedState } = verifyChanges(city, server, { railsUpsert });
    expect(audit.reasons).toContain('RAIL_REJECTED');
    expect(nextVerifiedState.rails).toEqual([]);
  });

  it('公交线走在没有路的格子上或走高速，不收', () => {
    const { city, server } = createCity();
    startLine(city, planBus(city, BUS_STOPS));
    const changes = collectChanges(city, server);
    const highways = server.verified.roads.map((r) => ({ ...r, grade: 'highway' as const }));
    for (const roads of [[], highways]) {
      const verified = { ...server.verified, roads };
      const result = verifyChanges(city, { ...server, verified }, changes);
      expect(result.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
      expect(result.nextVerifiedState.transitLines).toBeUndefined();
    }
  });

  it('地铁线不带站、或走向不经过停靠的站，不收', () => {
    const { city, server } = createCity();
    startLine(city, planMetro(city, WEST_EAST));
    const changes = collectChanges(city, server);
    const transitLinesUpsert = (changes.transitLinesUpsert ?? []).map((line) => ({
      ...line,
      path: line.path.slice(0, 4),
    }));
    for (const tampered of [{ objectsUpsert: [] }, { transitLinesUpsert }]) {
      const result = verifyChanges(city, server, { ...changes, ...tampered });
      expect(result.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
      expect(result.nextVerifiedState.transitLines).toBeUndefined();
    }
  });

  it('同类线的编号不能重，已有的线不能换编号和种类；公交和地铁各编各的号', () => {
    const { city, server } = createCity();
    startLine(city, planBus(city, BUS_STOPS));
    startLine(city, planMetro(city, WEST_EAST));
    expect(syncCity(city, server).audit.reasons).toEqual([]);
    const bus = onlyLine(server);
    for (const tampered of [{ id: 901 }, { number: 9 }, { mode: 'metro' as const }]) {
      const line = { ...bus, ...tampered };
      const result = verifyChanges(city, server, { transitLinesUpsert: [line] });
      expect(result.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
      expect(result.nextVerifiedState.transitLines).toEqual(server.verified.transitLines);
    }
  });

  it.each([
    { name: '公交', maxLines: 32, plan: (city: TransitTestCity) => planBus(city, BUS_STOPS) },
    { name: '地铁', maxLines: 16, plan: (city: TransitTestCity) => planMetro(city, WEST_EAST) },
  ])('$name线最多 $maxLines 条', ({ maxLines, plan }) => {
    const { city, server } = createCity();
    startLine(city, plan(city));
    syncCity(city, server);
    const line = onlyLine(server);
    const transitLinesUpsert = Array.from({ length: maxLines }, (_, i) => ({
      ...line,
      id: 1_000 + i,
      number: i + 2,
    }));
    const result = verifyChanges(city, server, { transitLinesUpsert });
    expect(result.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
    expect(result.nextVerifiedState.transitLines).toHaveLength(maxLines);
  });
});

describe('少报造价、谎报完工，照样按规则收', () => {
  it('铺轨报一分钱没花，服务端补扣', () => {
    const { city, server } = createCity();
    drawRail(city, [10, 20], [30, 20]);
    const result = verifyChanges(city, server, collectChanges(city, server));
    expect(result.audit.reasons).toContain('MONEY_DELTA_CAPPED');
    expectCharged(result, server, 21 * railTrack.buildCost);
  });

  it('开地铁线少报造价、不报工程，都按线路和新站补扣；少报一座站的线不收', () => {
    const { city, server } = createCity();
    startLine(city, planMetro(city, WEST_EAST));
    const changes = collectChanges(city, server);
    const cheapWork = changes.constructionsUpsert.map((c) => ({
      ...c,
      paid: 31 * metroLine.buildCost,
    }));
    for (const constructionsUpsert of [changes.constructionsUpsert, cheapWork, []]) {
      const result = verifyChanges(city, server, { ...changes, constructionsUpsert });
      expectCharged(result, server, METRO_COST);
    }
    const objectsUpsert = changes.objectsUpsert.slice(0, 1);
    const missing = verifyChanges(city, server, { ...changes, objectsUpsert });
    expect(missing.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
    expect(missing.nextVerifiedState.transitLines).toBeUndefined();
  });

  it('刚动工就报完工，线、站和工程都按没完工记', () => {
    const { city, server } = createCity();
    startLine(city, planMetro(city, WEST_EAST));
    const changes = collectChanges(city, server);
    const finished = { status: 'active' as const, finishAt: city.now };
    const result = verifyChanges(city, server, {
      ...changes,
      objectsUpsert: changes.objectsUpsert.map((o) => ({ ...o, ...finished })),
      transitLinesUpsert: (changes.transitLinesUpsert ?? []).map((l) => ({ ...l, ...finished })),
      constructionsUpsert: changes.constructionsUpsert.map((c) => ({ ...c, finishAt: city.now })),
    });
    expect(result.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(result.audit.reasons).toContain('FINISH_AT_CLAMPED');
    const { transitLines = [], objects, constructions } = result.nextVerifiedState;
    expect(transitLines.map(({ status }) => status)).toEqual(['constructing']);
    expect(objects.map(({ status }) => status)).toEqual(['constructing', 'constructing']);
    expect(constructions[0]?.finishAt).toBe(city.now + 600_000);
    expectCharged(result, server, METRO_COST);

    server.verified = result.nextVerifiedState;
    elapse(city, 60);
    const later = verifyChanges(city, server, {
      transitLinesUpsert: transitLines.map((line) => ({ ...line, status: 'active' as const })),
    });
    expect(later.nextVerifiedState.transitLines?.[0]?.status).toBe('constructing');
  });

  it('改线不报工程、直接换成更长的走向，新挖的格子照收，没到工期也不算完工', () => {
    const { city, server, line } = createMetroCity();
    startLine(city, planMetro(city, LONGER, [], line.id));
    const changes = collectChanges(city, server);
    const cost = 15 * metroLine.buildCost + metroStation.buildCost;
    expectCharged(verifyChanges(city, server, changes), server, cost);

    const result = verifyChanges(city, server, {
      ...changes,
      transitLinesUpsert: (changes.transitLinesUpsert ?? []).map((l) => ({
        ...l,
        status: 'active' as const,
      })),
      constructionsUpsert: [],
    });
    expectCharged(result, server, cost);
    expect(result.audit.reasons).toContain('PREMATURE_COMPLETION');
    expect(result.nextVerifiedState.transitLines?.[0]?.status).toBe('upgrading');
  });

  it('动工时报短的走向、完工时换成长的，多出来的格子照收', () => {
    const pair = createMetroCity();
    const { city, server, line } = pair;
    startLine(city, planMetro(city, [...WEST_EAST, [85, 105]], [], line.id));
    syncCity(city, server);
    advanceSynced(pair, 300);
    elapse(city, 300);
    const [edited] = collectChanges(city, server).transitLinesUpsert ?? [];
    if (!edited) throw new Error('改线没有完工');
    const expenseOf = (path: number[]): number =>
      verifyChanges(city, server, { transitLinesUpsert: [{ ...edited, path }] }).minExpense;
    expect(expenseOf(traceTiles(...LONGER)) - expenseOf(edited.path)).toBe(
      10 * metroLine.buildCost,
    );
  });
});

describe('靠合并、换编号、取消和留下新站都套不出钱', () => {
  it('在建铁轨换个编号重报再取消原来的，铁轨还在就不退钱', () => {
    const { city, server } = createCity();
    drawRail(city, [10, 20], [30, 20]);
    syncCity(city, server);
    const railsUpsert = server.verified.rails.map((rail) => ({ ...rail, id: 900 }));
    const [work] = server.verified.constructions;
    if (!work) throw new Error('没有铺轨工程');
    const refund = { moneyDelta: work.paid };
    const { nextVerifiedState } = verifyChanges(city, server, { railsUpsert });
    const copied = { ...server, verified: nextVerifiedState };
    const inTwoSyncs = verifyChanges(city, copied, cancelOnly([work.id]), refund);
    expect(inTwoSyncs.nextMoney).toBe(server.money);
    const atOnce = verifyChanges(city, server, { ...cancelOnly([work.id]), railsUpsert }, refund);
    expect(atOnce.nextMoney).toBe(server.money);
  });

  it('删掉铁轨不退钱，同一批删掉再铺回来也不重收', () => {
    const pair = createCity();
    const { city, server } = pair;
    drawRail(city, [10, 20], [30, 20]);
    advanceSynced(pair, 400);
    const { rails } = server.verified;
    const railsRemove = rails.map(({ id }) => id);
    const removed = verifyChanges(city, server, { railsRemove }, { moneyDelta: 1 });
    expect(removed.nextMoney).toBe(server.money);
    const railsUpsert = rails.map((rail) => ({ ...rail, id: 900 }));
    expectCharged(verifyChanges(city, server, { railsRemove, railsUpsert }), server, 0);
  });

  it('取消开线却留着新站，站的钱不退', () => {
    const { city, server } = createCity();
    const { undoRecord } = startLine(city, planMetro(city, WEST_EAST));
    syncCity(city, server);
    const honest = collectChanges(city, server, undo(city, undoRecord));
    const refund = { moneyDelta: METRO_COST };
    const all = verifyChanges(city, server, honest, refund);
    expect(all.nextMoney).toBe(server.money + METRO_COST);
    const kept = verifyChanges(city, server, { ...honest, objectsRemove: [] }, refund);
    expect(kept.nextMoney).toBe(server.money + 31 * metroLine.buildCost);
    expect(kept.nextVerifiedState.objects).toHaveLength(2);
  });

  it('完工以后再取消不退钱，同一个工程取消两次只退一次', () => {
    const { city, server } = createCity();
    const { createdConstructionIds } = startLine(city, planMetro(city, WEST_EAST));
    syncCity(city, server);
    const changes = cancelOnly([...createdConstructionIds]);
    const refund = { moneyDelta: METRO_COST };
    const late = { ...city, now: city.now + 700_000 };
    const finished = verifyChanges(late, server, changes, refund);
    expect(finished.nextMoney).toBeLessThanOrEqual(server.money);

    syncCity(city, server, cancel(city, createdConstructionIds[0]));
    expect(verifyChanges(city, server, changes, refund).nextMoney).toBe(server.money);
  });
});

describe('躲不掉维护费', () => {
  const hourly = (daily: number): number => Math.floor(daily / 24);
  const floorOf = ({ nextVerifiedState }: VerifySyncBatchResult): number =>
    nextVerifiedState.totals.hourlyMaintenanceFloor;

  it('站都通着路的公交线报暂停，按各站之间的格距收', () => {
    const pair = createCity();
    const { city, server } = pair;
    startLine(city, planBus(city, BUS_STOPS));
    advanceSynced(pair, 60);
    const stopsDaily = ROAD_DAILY + 2 * busStop.dailyMaintenance;
    expect(server.verified.totals.hourlyMaintenanceFloor).toBe(
      hourly(stopsDaily + 19 * busLine.dailyMaintenance),
    );
    const suspended = { ...onlyLine(server), suspended: true };
    const lie = verifyChanges(city, server, { transitLinesUpsert: [suspended] });
    expect(floorOf(lie)).toBe(hourly(stopsDaily + 18 * busLine.dailyMaintenance));
  });

  it('站都在的地铁线报暂停，不认', () => {
    const { city, server, line } = createMetroCity();
    const suspended = { ...line, suspended: true };
    const lie = verifyChanges(city, server, { transitLinesUpsert: [suspended] });
    expect(lie.audit.reasons).toContain('TRANSIT_LINE_REJECTED');
    expect(lie.nextVerifiedState.totals).toEqual(server.verified.totals);
  });

  it('两条地铁线共用的站只收一次', () => {
    const pair = createMetroCity();
    startLine(
      pair.city,
      planMetro(pair.city, [
        [80, 100],
        [80, 130],
      ]),
    );
    advanceSynced(pair, 900);
    expect(pair.server.verified.totals.hourlyMaintenanceFloor).toBe(
      hourly(ROAD_DAILY + 62 * metroLine.dailyMaintenance + 3 * metroStation.dailyMaintenance),
    );
  });

  it('给建好的铁轨补报一个新建工程，维护费照收', () => {
    const pair = createCity();
    const { city, server } = pair;
    drawRail(city, [10, 20], [30, 20]);
    syncCity(city, server);
    const works = server.verified.constructions;
    advanceSynced(pair, 400);
    const constructionsUpsert = works.map((work) => ({
      ...work,
      id: 950,
      startedAt: city.now,
      finishAt: city.now + 180_000,
    }));
    const lie = verifyChanges(city, server, { constructionsUpsert });
    expect(lie.nextVerifiedState.constructions.map(({ id }) => id)).toContain(950);
    expect(floorOf(lie)).toBe(server.verified.totals.hourlyMaintenanceFloor);
    expect(floorOf(lie)).toBe(hourly(ROAD_DAILY + 21 * railTrack.dailyMaintenance));
  });
});

describe('旧版客户端', () => {
  it('不报线路时，已核线路和维护费保持不变', () => {
    const { city, server } = createMetroCity();
    const { audit, nextVerifiedState } = verifyChanges(city, server, {});
    expect(audit.reasons).toEqual([]);
    expect(nextVerifiedState.transitLines).toEqual(server.verified.transitLines);
    expect(nextVerifiedState.totals).toEqual(server.verified.totals);
  });
});
