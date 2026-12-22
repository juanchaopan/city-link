/** 拆除对公交线和地铁线的影响：拆线要一起拆的地铁站，拆路或拆站会暂停的线。 */

import { buildBusRoadNetwork, isUsableBusRoute, planBusRoute } from './bus-route';
import type { BalanceConfig } from './config/types';
import { u32At, u8At } from './sim-helpers';
import { getRoadSegmentTiles, OBJECT_STATUS_CODE } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import {
  findMetroStationAtStop,
  isMetroStopUsedByOthers,
  listOperatingTransitLines,
} from './transit-lines';

/** 选中的线，加上已经在拆的线。 */
function collectLeavingLineIds(state: CitySimState, selectedIds: readonly number[]): Set<number> {
  const ids = new Set(selectedIds);
  for (const line of state.transitLines.values()) {
    if (line.status === 'demolishing') ids.add(line.id);
  }
  return ids;
}

/** 拆掉这些线以后没有线停靠的地铁站，按编号升序；也在拆的线不算还要用。 */
export function findStationsOnlyServing(state: CitySimState, lineIds: readonly number[]): number[] {
  const leavingIds = collectLeavingLineIds(state, lineIds);
  const stops = lineIds
    .flatMap((id) => state.transitLines.get(id) ?? [])
    .flatMap((line) => (line.mode === 'metro' ? line.stops : []))
    .filter((stop) => !isMetroStopUsedByOthers(state, stop, leavingIds));
  const stationIds = [...new Set(stops)]
    .flatMap((stop) => findMetroStationAtStop(state, stop) ?? [])
    .filter(({ status }) => status === 'active')
    .map(({ id }) => id);
  return stationIds.sort((a, b) => a - b);
}

/** 选中的路段占的格子，以及拆完后不在了的全部路段（含已经在拆的）。 */
function collectRemovedRoads(state: CitySimState, selectedIds: ReadonlySet<number>) {
  const ids = new Set(selectedIds);
  const tiles = new Set<number>();
  for (let slot = 0; slot < state.roads.count; slot++) {
    const id = u32At(state.roads.id, slot);
    if (selectedIds.has(id)) {
      for (const tile of getRoadSegmentTiles(state, slot)) tiles.add(tile);
    }
    if (u8At(state.roads.status, slot) === OBJECT_STATUS_CODE.DEMOLISHING) ids.add(id);
  }
  return { ids, tiles };
}

/** 正在运营、拆掉选中的路和地铁站以后会暂停的线，按编号升序；一起拆的线不算。 */
export function findTransitLinesToSuspend(
  state: CitySimState,
  selection: {
    readonly roadSegmentIds: readonly number[];
    readonly facilityIds: readonly number[];
    readonly transitLineIds: readonly number[];
  },
  config: BalanceConfig,
): number[] {
  const leavingIds = collectLeavingLineIds(state, selection.transitLineIds);
  const lines = listOperatingTransitLines(state).filter(
    (line) => !line.suspended && !leavingIds.has(line.id),
  );
  const removedStops = new Set(
    selection.facilityIds
      .flatMap((id) => state.facilities.get(id) ?? [])
      .map(({ anchorX, anchorY }) => tileIndexOf(anchorX, anchorY)),
  );
  const metroIds = lines
    .filter((line) => line.mode === 'metro' && line.stops.some((stop) => removedStops.has(stop)))
    .map(({ id }) => id);

  const removedRoads = collectRemovedRoads(state, new Set(selection.roadSegmentIds));
  const affectedBusLines = lines.filter(
    (line) => line.mode === 'bus' && line.path.some((tile) => removedRoads.tiles.has(tile)),
  );
  if (affectedBusLines.length === 0) return metroIds;
  const network = buildBusRoadNetwork(state, config, removedRoads.ids);
  const busIds = affectedBusLines
    .filter((line) => !isUsableBusRoute(planBusRoute(network, line.stops, line.loop)))
    .map(({ id }) => id);
  return [...metroIds, ...busIds].sort((a, b) => a - b);
}
