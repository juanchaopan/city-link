import { describe, expect, it } from 'vitest';
import { tidyLines } from './line-tidy';
import { fastestMs } from './perf-test-kit';
import { commitRoadPlan, undoLastAction } from './road-actions';
import { previewRoadPlan } from './road-planner';
import { createTransitTestCity, layRoad, traceTiles } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

const REPEATS = 5;

/** 满城的方格路网，每两个路口之间单独一条路，全部等着整理。 */
function createDenseCity(): TransitTestCity {
  const city = createTransitTestCity();
  for (let row = 4; row < 248; row += 4) {
    for (let x = 4; x < 248; x += 8) {
      layRoad(city, [
        [x, row],
        [x + 8, row],
      ]);
      layRoad(city, [
        [x, row],
        [x, row + 4],
      ]);
    }
  }
  return city;
}

function tidy({ state, now }: TransitTestCity): void {
  tidyLines(state, now);
}

/** 修一条路，整理后再撤销，留下一小片等着整理的地方。 */
function buildAndUndo(city: TransitTestCity): void {
  const { state, terrain, now } = city;
  const plan = previewRoadPlan(state, terrain, {
    grade: 'two_lane',
    segments: [traceTiles([100, 252], [110, 252])],
  });
  const built = commitRoadPlan(state, terrain, plan, now);
  if (!built.ok) throw new Error(`修路没有成功：${built.errorCode}`);
  tidy(city);
  expect(undoLastAction(state, built.undoRecord, now)).toMatchObject({ ok: true });
}

describe('整理路和铁轨的耗时', () => {
  it('满城整理一遍在 200 ms 内', () => {
    expect(fastestMs(REPEATS, createDenseCity, tidy)).toBeLessThan(200);
  });

  it('整理过之后只看变动附近，在 20 ms 内', () => {
    const city = createDenseCity();
    tidy(city);
    expect(city.state.roads.count).toBeLessThan(200);

    const prepare = (): TransitTestCity => {
      buildAndUndo(city);
      return city;
    };
    expect(fastestMs(REPEATS, prepare, tidy)).toBeLessThan(20);
  });
});
