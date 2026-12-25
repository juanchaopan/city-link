/** 火车站的种类，以及车站与铁轨占格的关系；铺轨、建路和拆除都要避开车站。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import type { CitySimState } from './sim-state';

/** 货运站或客运站，取值就是设施的 `subtype`。 */
export type RailStationKind = 'rail_freight_station' | 'rail_passenger_station';

/** 判断设施是否为火车站。 */
export function isRailStationFacility(
  facility: Pick<SyncFacilityObject, 'kind' | 'subtype'>,
): boolean {
  return (
    facility.kind === 'transport_facility' &&
    (facility.subtype === 'rail_freight_station' || facility.subtype === 'rail_passenger_station')
  );
}

/** 占着指定格子的火车站编号（升序）；拆除撤销窗口内的车站仍然占着格子。 */
export function findRailStationsOnTiles(state: CitySimState, tiles: Iterable<number>): number[] {
  const ids = new Set<number>();
  for (const tile of tiles) {
    const facility = state.facilities.get(state.facilityGrid[tile] ?? 0);
    if (facility && isRailStationFacility(facility)) ids.add(facility.id);
  }
  return [...ids].sort((a, b) => a - b);
}
