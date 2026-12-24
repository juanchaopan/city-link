/** 线路动工之后的变化：完工、取消、撤销，以及再次改线或拆线前的了结。 */

import { MAX_TRANSIT_STOPS_PER_LINE } from '@city-link/protocol';
import type { SyncConstruction, SyncFacilityObject, SyncTransitLine } from '@city-link/protocol';
import type { MutableSyncDelta, UndoRecord } from './action-types';
import type { BalanceConfig } from './config/types';
import { doTracksMeetInStation, getMetroStationRect, sortStopsAlongPath } from './metro-track';
import { buildRailLayout } from './rail-network';
import type { RailLayout } from './rail-network';
import {
  allocateObjectId,
  markFacilityDerivedDirty,
  removeConstruction,
  removeFacility,
  removeTransitLine,
  upsertConstruction,
  upsertTransitLine,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import {
  findMetroStationAtStop,
  isMetroStationFacility,
  isMetroStopUsedByOthers,
  listRectTiles,
  listTransitLines,
} from './transit-lines';

/** 一次线路完工牵动的线路和地铁站。 */
export interface TransitLineChange {
  /** 内容有变化的线路，按编号升序。 */
  readonly lineIds: readonly number[];
  readonly activatedStationIds: readonly number[];
  readonly removedStationIds: readonly number[];
}

function stopTileOf(station: SyncFacilityObject): number {
  return tileIndexOf(station.anchorX, station.anchorY);
}

/** 这个工程出钱建的地铁站；动工时它们的编号连着排在工程编号前面。 */
function listStationsBuiltBy(state: CitySimState, c: SyncConstruction): SyncFacilityObject[] {
  const stations: SyncFacilityObject[] = [];
  for (let id = c.id - 1; ; id--) {
    const facility = state.facilities.get(id);
    if (!facility || !isMetroStationFacility(facility) || facility.startedAt !== c.startedAt) {
      return stations.reverse();
    }
    stations.push(facility);
  }
}

/** 完工线路的走向和它的新站。 */
interface OpenedStations {
  readonly layout: RailLayout;
  readonly stops: readonly number[];
}

/** 线路在新站的占地里和完工的线相交时，把新站加进这条线；没有可加的就返回原来的对象。 */
function withMeetingStops(
  line: SyncTransitLine,
  opened: OpenedStations,
  config: BalanceConfig,
): SyncTransitLine {
  const layout = buildRailLayout([line.path]);
  const added = opened.stops
    .filter(
      (stop) =>
        !line.stops.includes(stop) &&
        doTracksMeetInStation(
          layout,
          opened.layout,
          listRectTiles(getMetroStationRect(stop, config)),
        ),
    )
    .slice(0, Math.max(0, MAX_TRANSIT_STOPS_PER_LINE - line.stops.length));
  return added.length === 0
    ? line
    : { ...line, stops: sortStopsAlongPath([...line.stops, ...added], line.path, config) };
}

/** 让相交的其他地铁线停靠新站，返回有变化的线路编号；改线中的线，新旧走向都处理。 */
function linkOtherLines(
  state: CitySimState,
  lineId: number,
  opened: OpenedStations,
  config: BalanceConfig,
): number[] {
  const others = listTransitLines(state).filter(
    (line) => line.mode === 'metro' && line.id !== lineId && line.status !== 'demolishing',
  );
  return others
    .filter((line) => {
      const original = state.transitLineOriginals.get(line.id);
      const nextOriginal = original && withMeetingStops(original, opened, config);
      const next = withMeetingStops(line, opened, config);
      if (nextOriginal === original && next === line) return false;
      if (nextOriginal) state.transitLineOriginals.set(line.id, nextOriginal);
      upsertTransitLine(state, next);
      return true;
    })
    .map(({ id }) => id);
}

/** 拆掉改线后不再停靠、别的线也不用的地铁站。 */
function removeDroppedStations(
  state: CitySimState,
  line: SyncTransitLine,
  previousStops: readonly number[],
): number[] {
  const removedIds: number[] = [];
  for (const stop of previousStops) {
    if (line.stops.includes(stop) || isMetroStopUsedByOthers(state, stop, new Set([line.id]))) {
      continue;
    }
    const station = findMetroStationAtStop(state, stop);
    if (station?.status === 'active' && removeFacility(state, station.id)) {
      removedIds.push(station.id);
    }
  }
  return removedIds;
}

/** 线路完工：开通新走向和新站，相交的地铁线一起停靠新站。工程对象不是线路时返回 undefined。 */
export function completeTransitLine(
  state: CitySimState,
  c: SyncConstruction,
  config: BalanceConfig,
): TransitLineChange | undefined {
  const line = state.transitLines.get(c.objectId);
  if (!line) return undefined;
  upsertTransitLine(state, { ...line, status: 'active' });
  if (line.mode === 'bus') {
    return { lineIds: [line.id], activatedStationIds: [], removedStationIds: [] };
  }
  const stations = listStationsBuiltBy(state, c);
  for (const station of stations) station.status = 'active';
  if (stations.length > 0) markFacilityDerivedDirty(state);
  const opened = { layout: buildRailLayout([line.path]), stops: stations.map(stopTileOf) };
  const linkedIds = linkOtherLines(state, line.id, opened, config);
  const previousStops = state.transitLineOriginals.get(line.id)?.stops ?? [];
  return {
    lineIds: [line.id, ...linkedIds].sort((a, b) => a - b),
    activatedStationIds: stations.map(({ id }) => id),
    removedStationIds: removeDroppedStations(state, line, previousStops),
  };
}

/** 再次改线或拆线之前，把这条线已经完工、只是还能撤销的工程了结掉。 */
export function settleTransitLine(state: CitySimState, lineId: number): void {
  for (const c of [...state.constructions.values()]) {
    if (c.objectId === lineId) removeConstruction(state, c.id);
  }
  state.transitLineOriginals.delete(lineId);
}

/** 回到动工前：改线恢复原走向，拆线恢复运营。 */
function restoreTransitLine(
  state: CitySimState,
  lineId: number,
  syncDelta: MutableSyncDelta,
): void {
  const line = state.transitLineOriginals.get(lineId) ?? state.transitLines.get(lineId);
  if (!line) return;
  const restored: SyncTransitLine = { ...line, status: 'active' };
  state.transitLineOriginals.delete(lineId);
  upsertTransitLine(state, restored);
  syncDelta.transitLinesUpsert.push(restored);
}

function removeUnbuiltLine(state: CitySimState, lineId: number, syncDelta: MutableSyncDelta): void {
  if (removeTransitLine(state, lineId)) syncDelta.transitLinesRemove.push(lineId);
}

/** 按撤销记录恢复线路；线路新建的站由设施快照移除。 */
export function restoreTransitLineSnapshots(
  state: CitySimState,
  snapshots: UndoRecord['transitLineSnapshots'],
  syncDelta: MutableSyncDelta,
): void {
  for (const { id, existed } of snapshots) {
    if (existed) restoreTransitLine(state, id, syncDelta);
    else removeUnbuiltLine(state, id, syncDelta);
  }
}

/** 撤销会移除的新站没有被别的线用上，线路也都还在，才能撤销。 */
export function canUndoTransitLines(state: CitySimState, undoRecord: UndoRecord): boolean {
  const lineIds = new Set(undoRecord.transitLineSnapshots.map(({ id }) => id));
  if (lineIds.size === 0) return true;
  const createdStops = undoRecord.facilitySnapshots
    .filter(({ existed }) => !existed)
    .flatMap(({ id }) => state.facilities.get(id) ?? [])
    .map(stopTileOf);
  return (
    [...lineIds].every((id) => state.transitLines.has(id)) &&
    createdStops.every((stop) => !isMetroStopUsedByOthers(state, stop, lineIds))
  );
}

function isStationShared(
  state: CitySimState,
  station: SyncFacilityObject,
  { objectId }: SyncConstruction,
): boolean {
  return isMetroStopUsedByOthers(state, stopTileOf(station), new Set([objectId]));
}

/** 线路工程出钱建、别的线已经在用的地铁站的造价；取消这个工程时不退。 */
export function computeSharedStationCost(
  state: CitySimState,
  c: SyncConstruction,
  config: BalanceConfig,
): number {
  const shared = listStationsBuiltBy(state, c).filter((station) =>
    isStationShared(state, station, c),
  );
  return shared.length * config.money.transportInfra.metroStation.buildCost;
}

/**
 * 取消线路工程：新线移除，改线恢复原走向，没有别的线要用的新站一起移除。
 *
 * 别的线已经在用的新站继续建，另立一个工程接着算工期。返回留在这些站上、不能退的造价。
 */
export function revertTransitConstruction(
  state: CitySimState,
  c: SyncConstruction,
  syncDelta: MutableSyncDelta,
  config: BalanceConfig,
): number {
  const keptCost = computeSharedStationCost(state, c, config);
  for (const station of listStationsBuiltBy(state, c)) {
    if (!isStationShared(state, station, c)) {
      if (removeFacility(state, station.id)) syncDelta.objectsRemove.push(station.id);
      continue;
    }
    const construction: SyncConstruction = {
      ...c,
      id: allocateObjectId(state),
      objectId: station.id,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: config.money.transportInfra.metroStation.buildCost,
    };
    upsertConstruction(state, construction);
    syncDelta.constructionsUpsert.push(construction);
  }
  if (c.kind === 'build') removeUnbuiltLine(state, c.objectId, syncDelta);
  else restoreTransitLine(state, c.objectId, syncDelta);
  return keptCost;
}
