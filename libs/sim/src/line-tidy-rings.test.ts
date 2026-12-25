import { describe, expect, it } from 'vitest';
import { tidyLines } from './line-tidy';
import { commitDemolish, commitRoadPlan } from './road-actions';
import { previewDemolish, previewRoadPlan } from './road-planner';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { listRoadSegments } from './sim-state';
import { tileIndexOf } from './terrain-view';
import { advance, createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

/** 一条绕成一圈的路，左边有一条路穿过；圈的接头在左上角，离右边的改动很远。 */
function createRingCity(): TransitTestCity {
  const city = createTransitTestCity();
  layRoad(city, [
    [10, 10],
    [30, 10],
    [30, 20],
    [10, 20],
    [10, 10],
  ]);
  layRoad(city, [
    [13, 5],
    [13, 25],
  ]);
  advance(city, 1);
  return city;
}

/** 等工程完工并整理后的路；读档后整张图再整理一遍不应该有变化。 */
function settleRoads(city: TransitTestCity): string[] {
  advance(city, 900);
  advance(city, 1);
  const { bytes } = encodeCitySave(exportCitySave(city.state));
  const reloaded = loadCitySaveIntoState(decodeCitySave(bytes));
  expect(tidyLines(reloaded, city.now)).toBeUndefined();
  return listRoadSegments(city.state)
    .map(({ grade, tiles }) => `${grade}:${tiles.join(',')}`)
    .sort();
}

describe('绕成一圈的路在远处断开', () => {
  it('拆掉一段后，原来接头的两边合成一条', () => {
    const city = createRingCity();
    const preview = previewDemolish(city.state, { tiles: [tileIndexOf(25, 10)] });
    expect(commitDemolish(city.state, preview, city.now).ok).toBe(true);
    const left = traceTiles([13, 10], [10, 10], [10, 20], [13, 20]);
    expect(settleRoads(city)).toEqual(
      [`two_lane:${traceTiles([13, 5], [13, 25]).join(',')}`, `two_lane:${left.join(',')}`].sort(),
    );
  });

  it('给一段换等级后，其余部分仍是一条', () => {
    const city = createRingCity();
    const plan = previewRoadPlan(city.state, city.terrain, {
      grade: 'four_lane',
      segments: [traceTiles([20, 20], [30, 20])],
    });
    expect(commitRoadPlan(city.state, city.terrain, plan, city.now).ok).toBe(true);
    const grades = settleRoads(city).map((road) => road.split(':')[0]);
    expect(grades).toEqual(['four_lane', 'two_lane', 'two_lane']);
  });
});
