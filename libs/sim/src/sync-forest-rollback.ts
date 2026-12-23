/** 取消工程退回清林费时，挑出要恢复成森林的格子：仍被别的路、铁轨或设施占着的不恢复。 */

import type { SyncFacilityObject, SyncRailSegment, SyncRoadSegment } from '@city-link/protocol';
import { MAP_GRID_SIZE } from './sync-verify-types';
import { isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

type FootprintRect = Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>;

/** 判断格子是否还被占着所需的已核对象。 */
export interface ForestOccupants {
  readonly roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  readonly railsMap: ReadonlyMap<number, SyncRailSegment>;
  readonly objectsMap: ReadonlyMap<number, SyncFacilityObject>;
}

function isClearedForestTile(
  tile: number,
  clearedForestSet: ReadonlySet<number>,
  terrain: SimTerrainView | undefined,
): boolean {
  if (!clearedForestSet.has(tile)) return false;
  return !terrain || isTerrainSurfaceForest(terrain.surface[tile] ?? 0);
}

/** 占地里满足条件的格子，按行排列。 */
function filterFootprintTiles(
  { anchorX, anchorY, width, depth }: FootprintRect,
  matches: (tile: number) => boolean,
): number[] {
  const result: number[] = [];
  for (let y = anchorY; y < anchorY + depth; y++) {
    for (let x = anchorX; x < anchorX + width; x++) {
      const tile = y * MAP_GRID_SIZE + x;
      if (matches(tile)) result.push(tile);
    }
  }
  return result;
}

/** 一条路或铁轨上已清掉的森林格，按走向排列。 */
export function collectPathClearedForestTiles(
  tiles: readonly number[],
  clearedForestSet: ReadonlySet<number>,
  terrain: SimTerrainView | undefined,
): number[] {
  return [...new Set(tiles)].filter((tile) => isClearedForestTile(tile, clearedForestSet, terrain));
}

/** 设施占地里已清掉的森林格，按行排列。 */
export function collectFacilityClearedForestTiles(
  obj: FootprintRect,
  clearedForestSet: ReadonlySet<number>,
  terrain: SimTerrainView | undefined,
): number[] {
  return filterFootprintTiles(obj, (tile) => isClearedForestTile(tile, clearedForestSet, terrain));
}

function collectOccupiedCandidateTiles(
  candidateSet: ReadonlySet<number>,
  { roadsMap, railsMap, objectsMap }: ForestOccupants,
): Set<number> {
  const occupied = new Set<number>();
  const isCandidate = (tile: number): boolean => candidateSet.has(tile);
  const mark = (tiles: readonly number[]): void => {
    for (const tile of tiles) occupied.add(tile);
  };
  for (const { tiles } of roadsMap.values()) mark(tiles.filter(isCandidate));
  for (const { tiles } of railsMap.values()) mark(tiles.filter(isCandidate));
  for (const obj of objectsMap.values()) mark(filterFootprintTiles(obj, isCandidate));
  return occupied;
}

/** 把候选格里没被占着的恢复成未清的森林，最多 `maxCount` 格。 */
export function rollbackClearedForest(
  candidates: readonly number[],
  occupants: ForestOccupants,
  maxCount: number,
  clearedForestSet: Set<number>,
): void {
  if (candidates.length === 0 || maxCount <= 0) return;
  const occupied = collectOccupiedCandidateTiles(new Set<number>(candidates), occupants);
  for (const tile of candidates.filter((item) => !occupied.has(item)).slice(0, maxCount)) {
    clearedForestSet.delete(tile);
  }
}
