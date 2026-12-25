/** 长新楼和空分区诊断共用的空格判断，两边对“这格还能不能长楼”的回答始终一致。 */

import { findRoundaboutCovering } from './roundabout-footprint';
import { isTileReservedByPendingUpgrade } from './sim-state';
import type { CitySimState } from './sim-state';

function isGridEmptyAt(grid: Uint8Array | Uint32Array, tile: number): boolean {
  return (grid[tile] ?? 0) === 0;
}

/** 这格上没有楼、路、铁路和设施，也没有留给换厂工程或环岛。 */
export function isTileOpenForGrowth(state: CitySimState, tile: number): boolean {
  return (
    isGridEmptyAt(state.buildingGrid, tile) &&
    isGridEmptyAt(state.groundRoadGrid, tile) &&
    isGridEmptyAt(state.elevatedRoadGrid, tile) &&
    isGridEmptyAt(state.facilityGrid, tile) &&
    isGridEmptyAt(state.railGrid, tile) &&
    !isTileReservedByPendingUpgrade(state, tile & 255, tile >> 8) &&
    findRoundaboutCovering(state, tile) === undefined
  );
}
