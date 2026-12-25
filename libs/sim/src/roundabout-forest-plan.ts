/** 修路预览里新出现的环岛，以及它们的占地里要付清林费的格子。 */

import type { PlannedIntersectionItem } from './road-intersections';
import { isRoundaboutCenter, listRoundaboutTiles } from './roundabout-footprint';
import { isZoneForestPaid } from './sim-state';
import type { CitySimState } from './sim-state';
import { hasForestAt } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 这次修路新出现的环岛的中心格；已经有的环岛接上新路时不算。 */
export function listPlannedRoundabouts(
  state: CitySimState,
  intersections: readonly Pick<PlannedIntersectionItem, 'kind' | 'tileIndex'>[],
): number[] {
  return intersections
    .filter(({ kind, tileIndex }) => kind === 'roundabout' && !isRoundaboutCenter(state, tileIndex))
    .map(({ tileIndex }) => tileIndex);
}

/**
 * 新环岛占地里还没清过、也没预付过清林费的格子；`billedTiles` 是路、匝道和立交已经算过钱的，
 * 不再重复算。
 */
export function listPayableRoundaboutForest(
  state: CitySimState,
  terrain: SimTerrainView,
  intersections: readonly Pick<PlannedIntersectionItem, 'kind' | 'tileIndex'>[],
  billedTiles: readonly number[],
): number[] {
  const billed = new Set(billedTiles);
  return listPlannedRoundabouts(state, intersections)
    .flatMap(listRoundaboutTiles)
    .filter(
      (tile) =>
        hasForestAt(terrain, state.clearedForestBits, tile) &&
        !billed.has(tile) &&
        !isZoneForestPaid(state, tile),
    );
}
