/** 拆除对公交线和地铁线的影响：拆线要一起拆的地铁站，拆路或拆站会暂停的线。 */

import { buildBusRoadNetwork, isUsableBusRoute, planBusRoute } from './bus-route';
import type { BalanceConfig } from './config/types';
import type { RemainingRoads, RoadSection } from './road-sections';
import { u32At, u8At } from './sim-helpers';
import { OBJECT_STATUS_CODE } from './sim-state';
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

/** 拆完后不能整条照用的路：被切开的，加上已经在拆的。 */
function collectLeavingRoadIds(state: CitySimState, cutRoadIds: ReadonlySet<number>): Set<number> {
  const ids = new Set(cutRoadIds);
  for (let slot = 0; slot < state.roads.count; slot++) {
    if (u8At(state.roads.status, slot) === OBJECT_STATUS_CODE.DEMOLISHING) {
      ids.add(u32At(state.roads.id, slot));
    }
  }
  return ids;
}

/** 选中要拆的路段、设施和线路。 */
export interface TransitDemolishSelection {
  readonly roadSections: readonly RoadSection[];
  /** 拆掉这些路段以后剩下的路。 */
  readonly remainingRoads: RemainingRoads;
  readonly facilityIds: readonly number[];
  readonly transitLineIds: readonly number[];
}

/** 正在运营、拆掉选中的路和地铁站以后会暂停的线，按编号升序；一起拆的线不算。 */
export function findTransitLinesToSuspend(
  state: CitySimState,
  selection: TransitDemolishSelection,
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

  const sectionTiles = new Set(selection.roadSections.flatMap(({ tiles }) => tiles));
  const affectedBusLines = lines.filter(
    (line) => line.mode === 'bus' && line.path.some((tile) => sectionTiles.has(tile)),
  );
  if (affectedBusLines.length === 0) return metroIds;
  const { cutRoadIds, keptPieces } = selection.remainingRoads;
  const network = buildBusRoadNetwork(
    state,
    config,
    collectLeavingRoadIds(state, cutRoadIds),
    keptPieces,
  );
  const busIds = affectedBusLines
    .filter((line) => !isUsableBusRoute(planBusRoute(network, line.stops, line.loop)))
    .map(({ id }) => id);
  return [...metroIds, ...busIds].sort((a, b) => a - b);
}
