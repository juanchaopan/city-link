/** 服务端核对清林工程的工期：最多接在同时动工的工程后面，报得再长，退的钱也不超过让出来的清林额度。 */

import type { SyncRoadSegment } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  cancelIds,
  createTamperedCity,
  makeRoad,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import type { VerifyOptions } from './sync-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';

const CLEARED_TILES = 2;
const CLEARING_PAID = CLEARED_TILES * 1_500;
const CLEARING_MS = CLEARED_TILES * 3_000;
const ROAD_MS = 5_000;
/** 看不到前面的工程时最多等这么久：四车道 30 秒，加上清 256 格森林。 */
const MAX_UNSEEN_WAIT_MS = 798_000;
const HOUR_MS = 3_600_000;
const AD_SPEEDUP_SEC = 1_800;
const ROAD_ID = 10;
const ROAD_WORK_ID = 11;
const CLEARING_ID = 21;
/** 从这一行往下全是森林。 */
const FOREST_TOP = 157;
const OPEN_ROAD = makeRoad(ROAD_ID, 'two_lane', [10, 10], [19, 10]);
/** 正好压着两格森林的路。 */
const FOREST_ROAD = makeRoad(ROAD_ID, 'two_lane', [10, 160], [11, 160]);

function createWoodedCity(): TamperedCity {
  const target = createTamperedCity();
  target.city.terrain.surface.fill(TERRAIN_SURFACE.FOREST, tileIndexOf(0, FOREST_TOP));
  return target;
}

function makeRoadWork(target: TamperedCity, durationMs: number) {
  return makeWork(target, ROAD_WORK_ID, ROAD_ID, { finishAt: target.city.now + durationMs });
}

function makeClearing(target: TamperedCity, durationMs: number, id = CLEARING_ID) {
  return makeWork(target, id, id + 1, {
    toLevel: 0,
    paid: CLEARING_PAID,
    finishAt: target.city.now + durationMs,
  });
}

function reportRoad(target: TamperedCity, road: SyncRoadSegment): void {
  report(target, { roadsUpsert: [road], constructionsUpsert: [makeRoadWork(target, ROAD_MS)] });
}

function reportClearing(target: TamperedCity, durationMs: number, id = CLEARING_ID): void {
  report(target, {
    constructionsUpsert: [makeClearing(target, durationMs, id)],
    clearedForestTiles: CLEARED_TILES,
  });
}

/** 同时上报一条路和一笔清林。 */
function reportRoadAndClearing(
  target: TamperedCity,
  works: { readonly road: SyncRoadSegment; readonly roadMs: number; readonly clearingMs: number },
  options: Pick<VerifyOptions, 'adSpeedups'> = {},
): void {
  report(
    target,
    {
      roadsUpsert: [works.road],
      constructionsUpsert: [
        makeRoadWork(target, works.roadMs),
        makeClearing(target, works.clearingMs),
      ],
      clearedForestTiles: CLEARED_TILES,
    },
    options,
  );
}

function clearingDurationOf({ server }: TamperedCity): number {
  const work = server.verified.constructions.find(({ id }) => id === CLEARING_ID);
  return work ? work.finishAt - work.startedAt : 0;
}

describe('清林工程的工期', () => {
  it.each([
    { how: '马上开始', reported: CLEARING_MS, expected: CLEARING_MS },
    {
      how: '接在这一批看不到的工程后面',
      reported: MAX_UNSEEN_WAIT_MS + CLEARING_MS,
      expected: MAX_UNSEEN_WAIT_MS + CLEARING_MS,
    },
    { how: '报得太长', reported: HOUR_MS, expected: MAX_UNSEEN_WAIT_MS + CLEARING_MS },
    { how: '报得太短', reported: 0, expected: CLEARING_MS },
  ])('只上报了清林，$how', ({ reported, expected }) => {
    const target = createWoodedCity();
    reportClearing(target, reported);
    expect(clearingDurationOf(target)).toBe(expected);
  });

  it.each([
    { how: '接在路后面', reported: ROAD_MS + CLEARING_MS, expected: ROAD_MS + CLEARING_MS },
    { how: '报得太长', reported: HOUR_MS, expected: MAX_UNSEEN_WAIT_MS + CLEARING_MS },
    { how: '报得太短', reported: 0, expected: CLEARING_MS },
  ])('和路一起动工，$how', ({ reported, expected }) => {
    const target = createWoodedCity();
    reportRoadAndClearing(target, { road: OPEN_ROAD, roadMs: ROAD_MS, clearingMs: reported });
    expect(clearingDurationOf(target)).toBe(expected);
  });

  it('前面的路看广告提前完工，清林仍按路原来的工期往后排', () => {
    const target = createWoodedCity();
    // 200 格高速公路，每 8 格一分钟
    const road = makeRoad(ROAD_ID, 'highway', [10, 10], [209, 10]);
    const clearingMs = 1_500_000 + CLEARING_MS;
    reportRoadAndClearing(
      target,
      { road, roadMs: 0, clearingMs },
      { adSpeedups: { [ROAD_WORK_ID]: AD_SPEEDUP_SEC } },
    );
    expect(clearingDurationOf(target)).toBe(clearingMs);
  });

  it('路取消以后再报同一笔清林，完工时刻不变', () => {
    const target = createWoodedCity();
    const clearingMs = ROAD_MS + CLEARING_MS;
    const clearing = makeClearing(target, clearingMs);
    reportRoadAndClearing(target, { road: OPEN_ROAD, roadMs: ROAD_MS, clearingMs });
    wait(target, 1);
    report(target, cancelIds(ROAD_WORK_ID));
    report(target, { constructionsUpsert: [clearing] });
    expect(clearingDurationOf(target)).toBe(clearingMs);
  });
});

describe('工期报得很长时取消清林', () => {
  /** 只修那条压着森林的路，一分钟以后总共花的钱，含这一分钟的维护费。 */
  function costOfForestRoad(): number {
    const target = createWoodedCity();
    reportRoad(target, FOREST_ROAD);
    wait(target, 60);
    report(target, {});
    return -target.net;
  }

  it('退了钱的格子以后动工要重新付清林费，总花费不比直接修路少', () => {
    const target = createWoodedCity();
    reportClearing(target, HOUR_MS);
    wait(target, 60);
    report(target, cancelIds(CLEARING_ID));
    expect(target.net).toBeLessThan(0);
    expect(target.server.verified.paidForestCredit).toBe(0);
    reportRoad(target, FOREST_ROAD);
    wait(target, 60);
    report(target, {});
    expect(-target.net).toBeGreaterThan(costOfForestRoad());
  });

  it('清过的格子已经修了路，一分不退', () => {
    const target = createWoodedCity();
    reportClearing(target, HOUR_MS);
    reportRoad(target, FOREST_ROAD);
    wait(target, 60);
    report(target, cancelIds(CLEARING_ID));
    expect(-target.net).toBe(costOfForestRoad());
  });

  it('反复清林再取消，退的钱每次都少于付的，也攒不出额度', () => {
    const target = createWoodedCity();
    for (let round = 0; round < 5; round++) {
      const before = target.net;
      const id = CLEARING_ID + 2 * round;
      reportClearing(target, HOUR_MS, id);
      wait(target, 60);
      report(target, cancelIds(id));
      expect(target.net).toBeLessThan(before);
      expect(target.server.verified.paidForestCredit).toBe(0);
    }
  });
});
