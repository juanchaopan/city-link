import type { SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitRoadPlan } from './road-actions';
import type { CommitActionSuccess } from './road-actions';
import { previewRoadPlan } from './road-planner';
import { addRoadSegment, isForestCleared } from './sim-state';
import { cancel, demolish, drawRail, undo } from './sync-ops-test-kit';
import { connectServer, elapse, rebuildVerified, syncCity, verifyChanges } from './sync-test-kit';
import type { ServerCity } from './sync-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';
import { createEmptyVerifiedState } from './verified-codec';

const { highwayGround, highwayElevated, railTrack } = BALANCE_CONFIG_V1.money.transportInfra;
const HIGHWAY_BRIDGE = Math.floor((highwayGround.buildCost * 25_000) / 10_000);
const RAIL_BRIDGE = Math.floor((railTrack.buildCost * 25_000) / 10_000);

type Path = readonly [Point, Point];

function drawHighway(city: TransitTestCity, [from, to]: Path): CommitActionSuccess {
  const plan = previewRoadPlan(city.state, city.terrain, {
    grade: 'highway',
    segments: [traceTiles(from, to)],
  });
  const result = commitRoadPlan(city.state, city.terrain, plan, city.now);
  if (!result.ok) throw new Error(`${result.errorCode}: ${plan.errorCodes.join(',')}`);
  return result;
}

/** 做一件事，返回花掉的钱。 */
function spend(city: TransitTestCity, act: () => unknown): number {
  const before = city.state.money;
  act();
  return before - city.state.money;
}

/** 同步一次：两端算出的钱一分不差，没有任何纠偏。 */
function syncExact(
  city: TransitTestCity,
  server: ServerCity,
  cancelledIds: readonly number[] = [],
): void {
  const spent = server.money - city.state.money;
  const { audit, minExpense, nextMoney } = syncCity(city, server, cancelledIds);
  expect(audit.reasons).toEqual([]);
  expect(nextMoney).toBe(city.state.money);
  expect(minExpense).toBe(spent);
}

/** 马上撤销刚花了 `spent` 的操作并同步：两端都把这笔钱全退回来。 */
function expectFullRefund(
  city: TransitTestCity,
  server: ServerCity,
  record: Parameters<typeof undo>[1],
  spent: number,
): void {
  let cancelledIds: readonly number[] = [];
  const refunded = -spend(city, () => (cancelledIds = undo(city, record)));
  expect(refunded).toBe(spent);
  expect(syncCity(city, server, cancelledIds).audit.reasons).toEqual([]);
  expect(server.money).toBe(city.state.money);
}

/** 隔几分钟同步一次，直到工程都完工。 */
function finishWorks(city: TransitTestCity, server: ServerCity): void {
  for (let i = 0; i < 3; i++) {
    elapse(city, 300);
    expect(syncCity(city, server).audit.reasons).toEqual([]);
  }
}

const STRAIGHT_RAIL: Path = [
  [5, 10],
  [15, 10],
];
const STRAIGHT_HIGHWAY: Path = [
  [10, 6],
  [10, 14],
];
const DIAGONAL_RAIL: Path = [
  [10, 6],
  [15, 11],
];
const DIAGONAL_HIGHWAY: Path = [
  [10, 11],
  [15, 6],
];
const reverse = ([from, to]: Path): Path => [to, from];

interface Crossing {
  readonly name: string;
  readonly roads?: readonly Path[];
  readonly rail: Path;
  readonly highway: Path;
}

const CROSSINGS: readonly Crossing[] = [
  { name: '直着穿', rail: STRAIGHT_RAIL, highway: STRAIGHT_HIGHWAY },
  {
    name: '斜着穿过同一格',
    rail: STRAIGHT_RAIL,
    highway: [
      [6, 6],
      [14, 14],
    ],
  },
  { name: '两条斜线在四格中间相交', rail: DIAGONAL_RAIL, highway: DIAGONAL_HIGHWAY },
  { name: '反着画的斜线', rail: DIAGONAL_RAIL, highway: reverse(DIAGONAL_HIGHWAY) },
  {
    name: '在平交道口上修',
    roads: [
      [
        [10, 5],
        [10, 15],
      ],
    ],
    rail: STRAIGHT_RAIL,
    highway: [
      [6, 6],
      [14, 14],
    ],
  },
];

function createCrossingCity({ roads = [], rail }: Pick<Crossing, 'roads' | 'rail'>): {
  city: TransitTestCity;
  server: ServerCity;
} {
  const city = createTransitTestCity();
  for (const road of roads) layRoad(city, road);
  advance(city, 1);
  const server = connectServer(city);
  drawRail(city, ...rail);
  syncExact(city, server);
  finishWorks(city, server);
  return { city, server };
}

function highwayCost([[x0, y0], [x1, y1]]: Path, bridgeCount: number): number {
  const tileCount = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0)) + 1;
  return (tileCount - bridgeCount) * highwayGround.buildCost + bridgeCount * HIGHWAY_BRIDGE;
}

describe('后修的高速跨过铁路，两端每处只算一座桥', () => {
  it.each(CROSSINGS)('$name：同步、撤销以后净花费是 0', (crossing) => {
    const { city, server } = createCrossingCity(crossing);
    const before = city.state.money;
    const { undoRecord } = drawHighway(city, crossing.highway);
    const spent = before - city.state.money;
    expect(spent).toBe(highwayCost(crossing.highway, 1));
    syncExact(city, server);
    expectFullRefund(city, server, undoRecord, spent);
  });

  it.each(CROSSINGS)('$name：半路取消，两端退的钱一样', (crossing) => {
    const { city, server } = createCrossingCity(crossing);
    const { createdConstructionIds } = drawHighway(city, crossing.highway);
    syncExact(city, server);
    elapse(city, 30);
    const { audit, nextMoney } = syncCity(city, server, cancel(city, createdConstructionIds[0]));
    expect(audit.reasons).toEqual([]);
    expect(nextMoney).toBe(city.state.money);
  });

  it.each(CROSSINGS)('$name：铁路和高速都修好才第一次同步', ({ roads = [], rail, highway }) => {
    const city = createTransitTestCity();
    for (const road of roads) layRoad(city, road);
    advance(city, 1);
    const server = connectServer(city);
    drawRail(city, ...rail);
    drawHighway(city, highway);
    syncExact(city, server);
    expect(() => rebuildVerified(city)).not.toThrow();
  });

  it('坡上的斜交，走向反过来价钱也一样', () => {
    const costs = [DIAGONAL_HIGHWAY, reverse(DIAGONAL_HIGHWAY)].map((highway) => {
      const city = createTransitTestCity();
      city.terrain.heights.forEach((_, i) => {
        if (i % 257 > 12) city.terrain.heights[i] = 2;
      });
      const server = connectServer(city);
      drawRail(city, ...DIAGONAL_RAIL);
      syncExact(city, server);
      const spent = spend(city, () => drawHighway(city, highway));
      syncExact(city, server);
      return spent;
    });
    expect(costs[0]).toBe(costs[1]);
  });

  it('从铁路跟前接着修过去，桥算在新修的一格上', () => {
    const { city, server } = createCrossingCity({ rail: DIAGONAL_RAIL });
    drawHighway(city, [
      [8, 13],
      [12, 9],
    ]);
    syncExact(city, server);
    finishWorks(city, server);
    const spent = spend(city, () =>
      drawHighway(city, [
        [12, 9],
        [16, 5],
      ]),
    );
    expect(spent).toBe(3 * highwayGround.buildCost + HIGHWAY_BRIDGE);
    syncExact(city, server);
    finishWorks(city, server);
  });

  it('跨过铁路的高速合并、拆掉一头以后重报，不再收桥的钱', () => {
    const { city, server } = createCrossingCity({ rail: STRAIGHT_RAIL });
    drawHighway(city, STRAIGHT_HIGHWAY);
    syncExact(city, server);
    finishWorks(city, server);
    drawHighway(city, [
      [10, 14],
      [10, 24],
    ]);
    syncExact(city, server);
    finishWorks(city, server);
    expect(server.verified.roads).toHaveLength(1);
    demolish(city, { tiles: traceTiles([10, 18], [10, 24]) });
    finishWorks(city, server);
  });
});

describe('后修的铁路跨过高速，由铁路付桥的钱', () => {
  it.each([
    { name: '直着穿', highway: STRAIGHT_HIGHWAY, rail: STRAIGHT_RAIL },
    { name: '斜着穿', highway: DIAGONAL_HIGHWAY, rail: DIAGONAL_RAIL },
    { name: '反着画的斜线', highway: DIAGONAL_HIGHWAY, rail: reverse(DIAGONAL_RAIL) },
  ])('$name：高速还没完工、和高速一起报上去也一样', ({ highway, rail }) => {
    const city = createTransitTestCity();
    const server = connectServer(city);
    drawHighway(city, highway);
    const before = city.state.money;
    const { undoRecord } = drawRail(city, ...rail);
    const spent = before - city.state.money;
    const tileCount = traceTiles(...rail).length;
    expect(spent).toBe((tileCount - 1) * railTrack.buildCost + RAIL_BRIDGE);
    syncExact(city, server);
    expectFullRefund(city, server, undoRecord, spent);
  });
});

function makeRoad(
  tiles: number[],
  grade: SyncRoadSegment['grade'],
  elevated = false,
): SyncRoadSegment {
  return { id: 1, grade, elevated, tiles, length: tiles.length };
}

describe('把压着铁轨的路升级成高速', () => {
  it.each([
    { name: '直着穿', rail: STRAIGHT_RAIL, road: STRAIGHT_HIGHWAY },
    { name: '斜着穿', rail: DIAGONAL_RAIL, road: DIAGONAL_HIGHWAY },
  ])('高架落到地面：$name，两端造价相同，撤销退全款', ({ rail, road }) => {
    const city = createTransitTestCity();
    addRoadSegment(city.state, {
      grade: 'highway',
      elevated: true,
      tiles: traceTiles(...road),
      status: 'active',
    });
    advance(city, 1);
    const server = connectServer(city);
    drawRail(city, ...rail);
    syncExact(city, server);
    finishWorks(city, server);
    const before = city.state.money;
    const { undoRecord } = drawHighway(city, road);
    const spent = before - city.state.money;
    expect(spent).toBe(HIGHWAY_BRIDGE - highwayElevated.buildCost);
    syncExact(city, server);
    expectFullRefund(city, server, undoRecord, spent);
    drawHighway(city, road);
    syncExact(city, server);
    finishWorks(city, server);
    expect(server.verified.roads[0]?.elevated).toBe(false);
  });

  it('两车道直接升级成地面高速，下限里有一座桥', () => {
    const city = createTransitTestCity();
    const road = makeRoad(traceTiles(...DIAGONAL_HIGHWAY), 'two_lane');
    const railTiles = traceTiles(...DIAGONAL_RAIL);
    const verified = {
      ...createEmptyVerifiedState(),
      roads: [road],
      rails: [{ id: 2, tiles: railTiles, length: railTiles.length }],
    };
    const server = { verified, money: 0, lastSyncAt: city.now };
    const floorWithRails = (rails: typeof verified.rails): number =>
      verifyChanges(
        city,
        { ...server, verified: { ...verified, rails } },
        {
          constructionsUpsert: [
            {
              id: 9,
              objectId: 1,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 3,
              paid: 0,
              startedAt: city.now,
              finishAt: city.now + 60_000,
              undoUntil: city.now + 10_000,
            },
          ],
        },
      ).minExpense;
    expect(floorWithRails(verified.rails) - floorWithRails([])).toBe(
      HIGHWAY_BRIDGE - highwayGround.buildCost,
    );
  });
});

describe('防作弊', () => {
  it('原来有高架或两车道的格子，不算付过跨线桥', () => {
    const city = createTransitTestCity();
    const railTiles = traceTiles(...STRAIGHT_RAIL);
    const highwayTiles = traceTiles(...STRAIGHT_HIGHWAY);
    const floorOver = (roads: SyncRoadSegment[]): number =>
      verifyChanges(
        city,
        {
          verified: {
            ...createEmptyVerifiedState(),
            roads,
            rails: [{ id: 2, tiles: railTiles, length: railTiles.length }],
          },
          money: 0,
          lastSyncAt: city.now,
        },
        { roadsUpsert: [{ ...makeRoad(highwayTiles, 'highway'), id: 5 }] },
      ).minExpense;
    const plain = floorOver([]);
    expect(plain).toBe(8 * highwayGround.buildCost + HIGHWAY_BRIDGE);
    expect(floorOver([makeRoad(highwayTiles, 'highway', true)])).toBe(plain);
  });

  it('把铁轨删掉再加回来、中间夹一条新高速，桥的钱照付', () => {
    const city = createTransitTestCity();
    const rail = { id: 2, tiles: traceTiles(...STRAIGHT_RAIL), length: 11 };
    const server = {
      verified: { ...createEmptyVerifiedState(), rails: [rail] },
      money: 0,
      lastSyncAt: city.now,
    };
    const { minExpense } = verifyChanges(city, server, {
      railsRemove: [2],
      railsUpsert: [{ ...rail, id: 8 }],
      roadsUpsert: [{ ...makeRoad(traceTiles(...STRAIGHT_HIGHWAY), 'highway'), id: 5 }],
    });
    expect(minExpense).toBe(8 * highwayGround.buildCost + HIGHWAY_BRIDGE);
  });
});

describe('撤销跨铁路的高速，不恢复早就清掉的森林', () => {
  it('再修一次时两端都不再收清林费', () => {
    const city = createTransitTestCity();
    const forestTiles = [6, 7, 8, 9].map((y) => tileIndexOf(10, y));
    for (const tile of forestTiles) city.terrain.surface[tile] = TERRAIN_SURFACE.FOREST;
    const server = connectServer(city);
    const road = previewRoadPlan(city.state, city.terrain, {
      grade: 'two_lane',
      segments: [traceTiles(...STRAIGHT_HIGHWAY)],
    });
    expect(commitRoadPlan(city.state, city.terrain, road, city.now).ok).toBe(true);
    syncExact(city, server);
    finishWorks(city, server);
    demolish(city, { tiles: [tileIndexOf(10, 8)] });
    finishWorks(city, server);
    drawRail(city, ...STRAIGHT_RAIL);
    syncExact(city, server);
    finishWorks(city, server);

    const { undoRecord } = drawHighway(city, STRAIGHT_HIGHWAY);
    syncExact(city, server);
    elapse(city, 5);
    expect(syncCity(city, server, undo(city, undoRecord)).audit.reasons).toEqual([]);
    expect(forestTiles.every((tile) => isForestCleared(city.state, tile))).toBe(true);
    drawHighway(city, STRAIGHT_HIGHWAY);
    syncExact(city, server);
  });
});
