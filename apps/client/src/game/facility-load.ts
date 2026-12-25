/** 匝道和立交的负荷：取占地里最挤的一段。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { SIM_MAP_SIZE, tileXOf, tileYOf, type TrafficLoadView } from '@city-link/sim';
import { computeLoadRatioBps } from './traffic-load-levels';

/** 占地里各段路“负荷 ÷ 容量”的最大值（万分比）。 */
export function computeFacilityLoadBps(
  { links }: Pick<TrafficLoadView, 'links'>,
  rect: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
): number {
  const isInside = (tile: number): boolean => {
    const x = tileXOf(tile, SIM_MAP_SIZE) - rect.anchorX;
    const y = tileYOf(tile, SIM_MAP_SIZE) - rect.anchorY;
    return x >= 0 && x < rect.width && y >= 0 && y < rect.depth;
  };
  return links
    .filter(({ tiles }) => tiles.some(isInside))
    .reduce(
      (max, { forward, backward, capacity }) =>
        Math.max(max, computeLoadRatioBps(forward + backward, capacity)),
      0,
    );
}
