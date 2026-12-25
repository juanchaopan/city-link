/** 服务端核对清林工程的工期：和修路一起动工时接在路后面，最多加上路的工期，不能随便往后报。 */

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
import { TERRAIN_SURFACE } from './terrain-view';

const CLEARED_TILES = 2;
const CLEARING_PAID = CLEARED_TILES * 1_500;
const CLEARING_MS = CLEARED_TILES * 3_000;
const ROAD_MS = 5_000;
const HOUR_MS = 3_600_000;
const CLEARING_ID = 21;

/** 一格路也不压森林的城市；清林额度按上报的格数收钱。 */
function createWoodedCity(): TamperedCity {
  const target = createTamperedCity();
  target.city.terrain.surface.fill(TERRAIN_SURFACE.FOREST, 40_000);
  return target;
}

function makeClearing(target: TamperedCity, durationMs: number) {
  return makeWork(target, CLEARING_ID, 20, {
    toLevel: 0,
    paid: CLEARING_PAID,
    finishAt: target.city.now + durationMs,
  });
}

function makeRoadChanges(target: TamperedCity) {
  return {
    road: makeRoad(10, 'two_lane', [10, 10], [19, 10]),
    work: makeWork(target, 11, 10, { finishAt: target.city.now + ROAD_MS }),
  };
}

function clearingDurationOf({ server }: TamperedCity): number {
  const work = server.verified.constructions.find(({ id }) => id === CLEARING_ID);
  return work ? work.finishAt - work.startedAt : 0;
}

/** 同时上报一条路和一笔清林。 */
function reportRoadAndClearing(target: TamperedCity, durationMs: number): void {
  const { road, work } = makeRoadChanges(target);
  report(target, {
    roadsUpsert: [road],
    constructionsUpsert: [work, makeClearing(target, durationMs)],
    clearedForestTiles: CLEARED_TILES,
  });
}

describe('清林工程的工期', () => {
  it('单独清林时只能是每格 3 秒', () => {
    const target = createWoodedCity();
    report(target, {
      constructionsUpsert: [makeClearing(target, HOUR_MS)],
      clearedForestTiles: CLEARED_TILES,
    });
    expect(clearingDurationOf(target)).toBe(CLEARING_MS);
  });

  it.each([
    { how: '接在路后面', reported: ROAD_MS + CLEARING_MS, expected: ROAD_MS + CLEARING_MS },
    { how: '报得太长', reported: HOUR_MS, expected: ROAD_MS + CLEARING_MS },
    { how: '报得太短', reported: 0, expected: CLEARING_MS },
  ])('和路一起动工，$how', ({ reported, expected }) => {
    const target = createWoodedCity();
    reportRoadAndClearing(target, reported);
    expect(clearingDurationOf(target)).toBe(expected);
  });

  it('路取消以后再报同一笔清林，完工时刻不变', () => {
    const target = createWoodedCity();
    const clearing = makeClearing(target, ROAD_MS + CLEARING_MS);
    reportRoadAndClearing(target, ROAD_MS + CLEARING_MS);
    wait(target, 1);
    report(target, cancelIds(11));
    report(target, { constructionsUpsert: [clearing] });
    expect(clearingDurationOf(target)).toBe(ROAD_MS + CLEARING_MS);
  });
});
