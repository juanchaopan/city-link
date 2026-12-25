/** 修路压到换环岛时清过的格子，用的是额度；同一批里单独清林付的钱仍然全记在清林工程上。 */

import type { SyncConstruction } from '@city-link/protocol';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  cancelIds,
  createTamperedCity,
  makeRoad,
  makeWork,
  report,
  wait,
} from './sync-tamper-test-kit';
import type { TamperedCity } from './sync-tamper-test-kit';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';

/** 换环岛、一格两车道和一格清林的价格，单位是分。 */
const ROUNDABOUT_PRICE = 60_000;
const ROAD_TILE_PRICE = 4_000;
const CLEARING_PRICE = 1_500;
const FOOTPRINT_TILE_COUNT = 25;
const ROAD_LENGTH = 10;
const ROAD_COST = ROAD_LENGTH * ROAD_TILE_PRICE;
/** 单独清的森林。 */
const BRUSH_TILES = 4;
const BRUSH_COST = BRUSH_TILES * CLEARING_PRICE;
const ROAD_WORK_ID = 11;
const BRUSH_WORK_ID = 21;

let target: TamperedCity;

/** 换过一次环岛、撤销时间也过了的城市；路要经过的地方全是森林。 */
beforeEach(() => {
  target = createTamperedCity();
  target.city.terrain.surface.fill(TERRAIN_SURFACE.FOREST, tileIndexOf(0, 10), tileIndexOf(0, 41));
  report(target, {
    constructionsUpsert: [
      makeWork(target, 1, 2, { kind: 'upgrade', toLevel: 0, paid: ROUNDABOUT_PRICE }),
    ],
  });
  wait(target, 60);
});

/** 同一批里修一条全压着森林的路，再单独清几格林；返回两个工程记下的钱。 */
function reportRoadAndBrush(
  paid: { readonly road?: number; readonly brush?: number },
  arrange: (works: SyncConstruction[]) => SyncConstruction[] = (works) => works,
) {
  const works = [
    makeWork(target, ROAD_WORK_ID, 10, paid.road === undefined ? {} : { paid: paid.road }),
    makeWork(target, BRUSH_WORK_ID, 20, {
      toLevel: 0,
      ...(paid.brush === undefined ? {} : { paid: paid.brush }),
    }),
  ];
  report(target, {
    roadsUpsert: [makeRoad(10, 'two_lane', [20, 12], [19 + ROAD_LENGTH, 12])],
    constructionsUpsert: arrange(works),
    clearedForestTiles: BRUSH_TILES,
  });
  const paidOf = (id: number) =>
    target.server.verified.constructions.find((work) => work.id === id)?.paid ?? 0;
  return { road: paidOf(ROAD_WORK_ID), brush: paidOf(BRUSH_WORK_ID) };
}

describe('用额度修路，同一批里又单独清林', () => {
  it('清林付的钱全记在清林工程上', () => {
    expect(reportRoadAndBrush({ road: ROAD_COST, brush: BRUSH_COST })).toEqual({
      road: ROAD_COST,
      brush: BRUSH_COST,
    });
    expect(target.net).toBe(-ROUNDABOUT_PRICE - ROAD_COST - BRUSH_COST);
  });

  it('撤销清林全额退钱，修路用掉的额度不会回来', () => {
    reportRoadAndBrush({ road: ROAD_COST, brush: BRUSH_COST });
    report(target, cancelIds(BRUSH_WORK_ID));
    expect(target.net).toBe(-ROUNDABOUT_PRICE - ROAD_COST);
    expect(target.server.verified.paidForestCredit).toBe(FOOTPRINT_TILE_COUNT - ROAD_LENGTH);
  });

  it.each([
    { order: '路在前', arrange: (works: SyncConstruction[]) => works },
    { order: '清林在前', arrange: (works: SyncConstruction[]) => works.reverse() },
  ])('两个工程记下的清林费合起来不超过付过的，$order', ({ arrange }) => {
    const { road, brush } = reportRoadAndBrush({}, arrange);
    expect(road + brush).toBe(ROAD_COST + BRUSH_COST);
  });
});
