/** 同一张铁路网上有哪些车站，看铁路和客运站（E12）时点亮。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import { type CitySimState, findRailComponentAtTile, isRailStationFacility } from '@city-link/sim';
import { collectTilesForRect } from './city-building-changes';

/** 和这些格子在同一张铁路网上的车站占的全部格子；格子上没有完工的铁轨时为空。 */
export function collectLinkedStationTiles(state: CitySimState, tiles: readonly number[]): number[] {
  const networkOf = (candidates: readonly number[]): number | undefined => {
    for (const tile of candidates) {
      const id = findRailComponentAtTile(state, tile);
      if (id !== undefined) return id;
    }
    return undefined;
  };
  const networkId = networkOf(tiles);
  if (networkId === undefined) return [];
  return [...state.facilities.values()]
    .filter((facility: SyncFacilityObject) => isRailStationFacility(facility))
    .map((station) => collectTilesForRect(station))
    .filter((stationTiles) => networkOf(stationTiles) === networkId)
    .flat();
}
