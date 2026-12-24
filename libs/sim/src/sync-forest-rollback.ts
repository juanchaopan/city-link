/** 取消工程退回清林费时，挑出要恢复成森林的格子：仍被别的路、铁轨或设施占着的不恢复。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { isTerrainSurfaceForest } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { listRectTiles } from './transit-lines';

type FootprintRect = Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>;

/** 恢复森林要读写的数据。 */
export interface ForestRollbackContext {
  readonly clearedForestSet: Set<number>;
  readonly terrain: SimTerrainView | undefined;
  /** 一格上还有没有路、铁轨或设施。 */
  readonly standing: { readonly isOccupied: (tile: number) => boolean };
}

/** 一些格子里已清掉的森林格，保持原来的顺序，重复的只算一次。 */
export function collectClearedForestTiles(
  tiles: Iterable<number>,
  { clearedForestSet, terrain }: Pick<ForestRollbackContext, 'clearedForestSet' | 'terrain'>,
): number[] {
  return [...new Set(tiles)].filter(
    (tile) =>
      clearedForestSet.has(tile) &&
      (!terrain || isTerrainSurfaceForest(terrain.surface[tile] ?? 0)),
  );
}

/** 设施占地里已清掉的森林格，按行排列。 */
export function collectFacilityClearedForestTiles(
  rect: FootprintRect,
  ctx: Pick<ForestRollbackContext, 'clearedForestSet' | 'terrain'>,
): number[] {
  return collectClearedForestTiles(listRectTiles(rect), ctx);
}

/** 把候选格里没被占着的恢复成未清的森林，最多 `maxCount` 格。 */
export function rollbackClearedForest(
  candidates: readonly number[],
  maxCount: number,
  { clearedForestSet, standing }: ForestRollbackContext,
): void {
  if (candidates.length === 0 || maxCount <= 0) return;
  const vacant = candidates.filter((tile) => !standing.isOccupied(tile));
  for (const tile of vacant.slice(0, maxCount)) clearedForestSet.delete(tile);
}
