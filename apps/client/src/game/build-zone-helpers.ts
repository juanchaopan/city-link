import {
  type CitySimState,
  type DemolishPreview,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  tileIndexOf,
  tileXOf,
  tileYOf,
  type ZoneOrBuildingDemolishPreview,
} from '@city-link/sim';
import { collectTilesForRect } from './city-building-changes';

const MAX_CONTIGUOUS_EMPTY_ZONE_TILES = 1_024;
const ORTHO_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** 收集基础格集与关联楼宇占地涉及的全部标脏格索引。 */
export function collectZoneAndBuildingDirtyTiles(
  state: CitySimState,
  baseTiles: Iterable<number>,
  buildingIds: Iterable<number>,
): number[] {
  const tiles = Array.from(baseTiles);
  for (const bId of buildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 将纯“分区 + 楼”拆除预览包装为兼容 `DemolishPreview` 形状的对象。 */
export function wrapZoneDemolishAsDemolishPreview(
  zonePreview: ZoneOrBuildingDemolishPreview,
): DemolishPreview {
  return {
    valid: zonePreview.valid,
    canAfford: true,
    canConfirm: zonePreview.canConfirm,
    shortfall: 0,
    roadSegmentIds: [],
    facilityIds: [],
    buildingIds: [...zonePreview.buildingIds],
    disconnectedBuildingIds: [],
    disconnectedBuildingCount: 0,
    disconnectedPopulation: 0,
    demolishedBuildingPopulation: zonePreview.affectedCount,
    totalAffectedPopulation: zonePreview.affectedCount,
    totalCost: 0,
    undoWindowSec: zonePreview.undoWindowSec,
  };
}

function isEmptyZoneMatch(state: CitySimState, idx: number, zoneCode: number): boolean {
  return (
    (state.zoneGrid[idx] ?? 0) === zoneCode &&
    (state.buildingGrid[idx] ?? 0) === 0 &&
    (state.facilityGrid[idx] ?? 0) === 0 &&
    (state.railGrid[idx] ?? 0) === 0
  );
}

function enqueueEmptyZoneNeighbors(
  state: CitySimState,
  cur: number,
  zoneCode: number,
  visited: Set<number>,
  queue: number[],
): void {
  const cx = tileXOf(cur, SIM_MAP_SIZE);
  const cy = tileYOf(cur, SIM_MAP_SIZE);
  for (const [dx, dy] of ORTHO_DIRS) {
    const nx = cx + dx;
    const ny = cy + dy;
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const nIdx = tileIndexOf(nx, ny, SIM_MAP_SIZE);
    if (visited.has(nIdx) || !isEmptyZoneMatch(state, nIdx, zoneCode)) continue;
    visited.add(nIdx);
    queue.push(nIdx);
  }
}

/** 沿四邻域收集与目标空分区格同类的整片连续空分区轮廓格集（用于 E12 高亮）。 */
export function collectContiguousEmptyZoneTiles(state: CitySimState, startTile: number): number[] {
  if (startTile < 0 || startTile >= SIM_TILE_COUNT) return [];
  const zoneCode = state.zoneGrid[startTile] ?? 0;
  if (zoneCode === 0 || !isEmptyZoneMatch(state, startTile, zoneCode)) return [];

  const visited = new Set<number>([startTile]);
  const queue: number[] = [startTile];
  let head = 0;

  while (head < queue.length && visited.size < MAX_CONTIGUOUS_EMPTY_ZONE_TILES) {
    const cur = queue[head] ?? -1;
    head += 1;
    enqueueEmptyZoneNeighbors(state, cur, zoneCode, visited, queue);
  }
  return Array.from(visited).sort((a, b) => a - b);
}
