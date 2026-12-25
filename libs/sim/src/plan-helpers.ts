/**
 * 道路、铁路、车站规划预览共用的只读计算：路径解析、清林与征收范围、受影响人口、资金缺口。
 */

import { buildSnappedPolyline, concatRoadSegments, countBuildingPopulation } from './road-geometry';
import type { GridPoint } from './road-geometry';
import type { CitySimState } from './sim-state';
import { hasForestAt, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 线路路径输入：给折线控制点，或直接给已吸附的格序列。 */
export interface LinearPathInput {
  /** 通过折线控制点经八方向吸附生成路径。 */
  readonly waypoints?: readonly GridPoint[];
  /** 直接传入已吸附的一段或多段格序列（多段折线自动去重拼接）。 */
  readonly segments?: readonly (readonly number[])[];
}

/** 规划里附带修建的矩形设施；只有 `valid` 的才计入清林和征收。 */
export interface PlannedRectFacility {
  readonly status: 'valid' | 'invalid';
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly expropriatedBuildingIds: readonly number[];
}

/** 解析规划输入为连续格序列。 */
export function resolvePlannedPathTiles(input: LinearPathInput, mapSize: number): number[] {
  if (input.waypoints && input.waypoints.length > 0) {
    return buildSnappedPolyline(input.waypoints, mapSize).tiles;
  }
  if (input.segments && input.segments.length > 0) {
    return concatRoadSegments(input.segments);
  }
  return [];
}

/** 计算资金缺口；免费或资金够时为 0。 */
export function computeShortfall(money: number, totalCost: number): number {
  if (totalCost <= 0 || money >= totalCost) return 0;
  return totalCost - money;
}

/** 统计指定建筑的居民总数。 */
export function sumPopulationByIds(state: CitySimState, ids: readonly number[]): number {
  let pop = 0;
  for (const id of ids) {
    const b = state.buildings.get(id);
    if (b) pop += countBuildingPopulation(b);
  }
  return pop;
}

function collectForestInRect(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: PlannedRectFacility,
  out: Set<number>,
): void {
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = tileIndexOf(rect.anchorX + dx, y, terrain.size);
      if (hasForestAt(terrain, state.clearedForestBits, idx)) out.add(idx);
    }
  }
}

/** 收集路径格和附带设施占地上要清的森林、要征收的楼，均按编号升序。 */
export function collectClearanceTargets(
  state: CitySimState,
  terrain: SimTerrainView,
  tiles: Iterable<number>,
  facilities: readonly PlannedRectFacility[],
): { clearedForestTiles: number[]; expropriatedBuildingIds: number[] } {
  const forestSet = new Set<number>();
  const buildingSet = new Set<number>();

  for (const t of tiles) {
    if (hasForestAt(terrain, state.clearedForestBits, t)) forestSet.add(t);
    const bId = state.buildingGrid[t] ?? 0;
    if (bId > 0 && state.buildings.has(bId)) buildingSet.add(bId);
  }

  for (const fac of facilities) {
    if (fac.status !== 'valid') continue;
    for (const bId of fac.expropriatedBuildingIds) {
      if (state.buildings.has(bId)) buildingSet.add(bId);
    }
    collectForestInRect(state, terrain, fac, forestSet);
  }

  return {
    clearedForestTiles: Array.from(forestSet).sort((a, b) => a - b),
    expropriatedBuildingIds: Array.from(buildingSet).sort((a, b) => a - b),
  };
}
