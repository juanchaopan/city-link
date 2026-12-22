import type { SyncChanges, SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitDemolish, commitRoadPlan } from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import { listRoadSegments } from './sim-state';
import { verifySyncBatch } from './sync-verify';
import type { VerifySyncBatchResult } from './sync-verify';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';
import { createEmptyVerifiedState } from './verified-codec';

const { twoLaneRoad, fourLaneRoad, highwayGround } = BALANCE_CONFIG_V1.money.transportInfra;
const START_MONEY = 3_500_000;

function makeRoad(id: number, grade: SyncRoadSegment['grade'], tiles: number[]): SyncRoadSegment {
  return { id, grade, elevated: false, tiles, length: tiles.length };
}

function traceRoad(
  id: number,
  grade: SyncRoadSegment['grade'],
  ...points: Point[]
): SyncRoadSegment {
  return makeRoad(id, grade, traceTiles(...points));
}

function listVerifiedRoads(city: TransitTestCity): SyncRoadSegment[] {
  return listRoadSegments(city.state).map(({ id, grade, tiles }) => makeRoad(id, grade, tiles));
}

const LEFT = traceRoad(1, 'two_lane', [10, 10], [15, 10]);
const RIGHT = traceRoad(2, 'two_lane', [16, 10], [20, 10]);
const MERGED = traceRoad(1, 'two_lane', [10, 10], [20, 10]);

/** 服务端核对一批改动，客户端报的支出是 `spent`。 */
function verify(
  city: TransitTestCity,
  roads: readonly SyncRoadSegment[],
  changes: Partial<SyncChanges>,
  spent = 0,
): VerifySyncBatchResult {
  return verifySyncBatch({
    verifiedState: { ...createEmptyVerifiedState(), roads: [...roads] },
    cityMeta: {
      level: 8,
      xp: 0,
      money: START_MONEY,
      creditsApplied: 1,
      lastSyncAt: city.now,
      taxByClass: {
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
        agricultural: 'normal',
      },
      budgetByService: { police: 'normal', fire: 'normal', hospital: 'normal', school: 'normal' },
      verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      verifiedHoursMilli: 0,
      isBot: false,
    },
    request: {
      protocolVersion: 8,
      action: 'city.sync',
      cityId: 'p1_1',
      batchId: 'batch-1',
      partIndex: 1,
      partCount: 1,
      sessionId: 'sess-1',
      syncSeq: 0,
      configVersion: 1,
      clientSentAt: city.now,
      moneyDelta: -spent,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: spent,
      xpDelta: 0,
      creditsApplied: 1,
      changes: {
        zonePatches: [],
        buildingsUpsert: [],
        buildingsRemove: [],
        roadsUpsert: [],
        roadsRemove: [],
        railsUpsert: [],
        railsRemove: [],
        objectsUpsert: [],
        objectsRemove: [],
        constructionsUpsert: [],
        constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
        clearedForestTiles: 0,
        opLogCount: 0,
        opLogDigest: '',
        ...changes,
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    },
    serverNow: city.now,
    newlyAppliedCredits: [],
    terrain: city.terrain,
  });
}

/** 没有截断，价钱正好是客户端付的。 */
function expectExactCharge(result: VerifySyncBatchResult, spent: number): void {
  expect(result.audit.reasons).toEqual([]);
  expect(result.minExpense).toBe(spent);
  expect(result.nextMoney).toBe(START_MONEY - spent);
}

describe('服务端核对合并后的路', () => {
  it('删掉几段、换成覆盖同样格子的一段，不算新建也不退钱', () => {
    const result = verify(createTransitTestCity(), [LEFT, RIGHT], {
      roadsRemove: [2],
      roadsUpsert: [MERGED],
    });
    expectExactCharge(result, 0);
    expect(result.nextVerifiedState.roads).toEqual([MERGED]);
  });

  it('合并的路里有桥、跨线桥和森林格时同样不收钱', () => {
    const city = createTransitTestCity();
    city.terrain.surface[tileIndexOf(12, 10)] = TERRAIN_SURFACE.RIVER;
    city.terrain.surface[tileIndexOf(18, 10)] = TERRAIN_SURFACE.FOREST;
    const highway = traceRoad(9, 'highway', [14, 5], [14, 15]);
    const result = verify(city, [LEFT, RIGHT, highway], {
      roadsRemove: [2],
      roadsUpsert: [MERGED],
    });
    expectExactCharge(result, 0);
    expect(result.nextVerifiedState.roads).toEqual([MERGED, highway]);
  });

  it('借合并夹带的新格子和提高的等级照样收钱，少报的补扣', () => {
    const city = createTransitTestCity();
    const longer = traceRoad(1, 'two_lane', [10, 10], [23, 10]);
    const extended = verify(city, [LEFT, RIGHT], { roadsRemove: [2], roadsUpsert: [longer] });
    expect(extended.minExpense).toBe(3 * twoLaneRoad.buildCost);
    expect(extended.nextMoney).toBe(START_MONEY - 3 * twoLaneRoad.buildCost);

    const raised = verify(city, [LEFT, RIGHT], {
      roadsRemove: [2],
      roadsUpsert: [{ ...MERGED, grade: 'four_lane' }],
    });
    expect(raised.minExpense).toBe(11 * (fourLaneRoad.buildCost - twoLaneRoad.buildCost));
  });

  it('先删掉路、修一条横穿的高速、再把路加回来，跨线桥的钱照付', () => {
    const highway = traceRoad(9, 'highway', [14, 5], [14, 15]);
    const result = verify(createTransitTestCity(), [MERGED], {
      roadsRemove: [1],
      roadsUpsert: [highway, { ...MERGED, id: 10 }],
    });
    const overpassCost = Math.floor((twoLaneRoad.buildCost * 25_000) / 10_000);
    expect(result.minExpense).toBe(
      11 * highwayGround.buildCost + overpassCost - twoLaneRoad.buildCost,
    );
  });
});

describe('客户端的改动经服务端核对不被纠偏', () => {
  it.each<{ name: string; existing: readonly Point[]; drawn: readonly Point[] }>([
    {
      name: '拐角的一边换等级',
      existing: [
        [10, 10],
        [14, 10],
        [14, 14],
      ],
      drawn: [
        [10, 10],
        [14, 10],
      ],
    },
    {
      name: '新修的一段拐弯接上要换等级的一段',
      existing: [
        [13, 10],
        [19, 10],
      ],
      drawn: [
        [13, 6],
        [13, 10],
        [19, 10],
      ],
    },
    {
      name: '中间一段换等级',
      existing: [
        [10, 10],
        [30, 10],
      ],
      drawn: [
        [15, 10],
        [20, 10],
      ],
    },
  ])('$name：完工整理后一次报上去，价钱正好是付过的', ({ existing, drawn }) => {
    const city = createTransitTestCity();
    layRoad(city, existing);
    advance(city, 1);
    const before = listVerifiedRoads(city);
    const plan = previewRoadPlan(city.state, city.terrain, {
      grade: 'four_lane',
      segments: drawn.slice(1).map((to, i) => traceTiles(drawn[i] ?? to, to)),
    });
    const moneyBefore = city.state.money;
    const committed = commitRoadPlan(city.state, city.terrain, plan, city.now);
    if (!committed.ok) throw new Error(committed.errorCode);
    const spent = moneyBefore - city.state.money;
    expect(spent).toBeGreaterThan(0);
    advance(city, 900);
    advance(city, 1);

    const roadsUpsert = listVerifiedRoads(city);
    const keptIds = new Set(roadsUpsert.map(({ id }) => id));
    const roadsRemove = before.map(({ id }) => id).filter((id) => !keptIds.has(id));
    const result = verify(city, before, { roadsUpsert, roadsRemove }, spent);
    expectExactCharge(result, spent);
    expect(result.nextVerifiedState.roads).toEqual(roadsUpsert);
  });

  it('只拆中间一段时，剩下两头用新编号上报也不收钱', () => {
    const city = createTransitTestCity();
    for (const [from, to] of [
      [
        [10, 10],
        [40, 10],
      ],
      [
        [20, 5],
        [20, 15],
      ],
      [
        [30, 5],
        [30, 15],
      ],
    ] as const) {
      layRoad(city, [from, to]);
    }
    advance(city, 1);
    const verified = listVerifiedRoads(city);
    const preview = previewDemolish(city.state, { tiles: [tileIndexOf(25, 10)] });
    const result = commitDemolish(city.state, preview, city.now);
    if (!result.ok) throw new Error(result.errorCode);
    const { roadsUpsert, roadsRemove } = result.syncDelta;
    expect(roadsUpsert.length).toBeGreaterThan(1);
    expectExactCharge(verify(city, verified, { roadsUpsert, roadsRemove }), 0);
  });
});
