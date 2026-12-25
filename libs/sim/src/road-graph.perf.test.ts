import { describe, expect, it } from 'vitest';
import { fastestMs } from './perf-test-kit';
import { rebuildRoadGridAndGraph } from './road-graph';
import { addRoadSegment, createCitySimState } from './sim-state';
import type { CitySimState } from './sim-state';
import { traceTiles } from './transit-test-kit';
import type { Point } from './transit-test-kit';

const GRID_SIZE = 40;
const GRID_STEP = 6;
const WARMUP_RUNS = 3;
const REPEATS = 5;

/** 棋盘路网：每两个相邻交叉点之间一条路段，每隔 4 行、4 列是四车道。 */
function createGridCity(): CitySimState {
  const state = createCitySimState();
  const at = (column: number, row: number): Point => [column * GRID_STEP + 4, row * GRID_STEP + 4];
  for (let line = 0; line < GRID_SIZE; line++) {
    const grade = line % 4 === 0 ? 'four_lane' : 'two_lane';
    for (let i = 0; i < GRID_SIZE - 1; i++) {
      const horizontal = traceTiles(at(i, line), at(i + 1, line));
      const vertical = traceTiles(at(line, i), at(line, i + 1));
      addRoadSegment(state, { grade, elevated: false, tiles: horizontal });
      addRoadSegment(state, { grade, elevated: false, tiles: vertical });
    }
  }
  return state;
}

describe('路网重建耗时', () => {
  it('256×256 含数千路段与路口的大路网全量重建低于 10 ms', () => {
    const state = createGridCity();
    expect(state.roads.count).toBe(3_120);

    // 先跑几遍让 V8 编译好，再量耗时
    for (let i = 0; i < WARMUP_RUNS; i++) rebuildRoadGridAndGraph(state);
    const graph = rebuildRoadGridAndGraph(state);
    expect(graph.nodeCount).toBe(1_600);
    expect(graph.edgeCount).toBe(3_120);
    expect(graph.componentCount).toBe(1);
    expect(state.intersections.count).toBe(1_596); // 4 个角点仅 2 条腿

    const elapsedMs = fastestMs(REPEATS, () => state, rebuildRoadGridAndGraph);
    expect(elapsedMs).toBeLessThan(10);
  });
});
