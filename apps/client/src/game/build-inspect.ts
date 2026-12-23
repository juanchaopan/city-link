/** 点地图时查出点到了什么：工地、设施、楼、路口、路段、空分区，以及铁路线段和公交站、地铁站。 */

import type { ConstructionKind, SyncConstruction, SyncFacilityObject } from '@city-link/protocol';
import {
  type CitySimState,
  findConstructionByObjectId,
  findMetroStationCovering,
  getIntersectionAtTile,
  getRailNetwork,
  getRailSegment,
  getRoadSegment,
  listTransitLines,
  mulDivFloor,
  rebuildRoadGridAndGraph,
  type RoadSegmentView,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { BuildRuntime } from './build-runtime';
import type { MapInspectResult, TransportInspectResult } from './build-types';
import { collectContiguousEmptyZoneTiles } from './build-zone-helpers';
import { collectTilesForRect } from './city-building-changes';
import type { CitySimSession } from './city-sim-types';
import { computeLoadRatioBps } from './traffic-load-levels';
import { formatTransitLineName, resolveCityFacilityName } from './transport-view';

interface TileLocation {
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
}

function locate(tileIndex: number): TileLocation {
  return { tileIndex, x: tileXOf(tileIndex, SIM_MAP_SIZE), y: tileYOf(tileIndex, SIM_MAP_SIZE) };
}

function resolveRoadName({ grade, elevated }: RoadSegmentView): string {
  if (grade === 'two_lane') return '两车道';
  if (grade === 'four_lane') return '四车道';
  return elevated ? '高架高速' : '高速公路';
}

function resolveConstructionTitle(
  session: CitySimSession,
  objectId: number,
  kind: ConstructionKind,
): string {
  const state = session.getState();
  const isUpgrade = kind === 'upgrade';
  const road = getRoadSegment(state, objectId);
  if (road) return `${resolveRoadName(road)}${isUpgrade ? '换等级' : ''}`;
  if (getRailSegment(state, objectId)) return '铁路线';
  const line = state.transitLines.get(objectId);
  if (line) return `${formatTransitLineName(line)}${isUpgrade ? '改线' : ''}`;
  const facility = state.facilities.get(objectId);
  if (!facility) return '施工工地';
  const name = resolveCityFacilityName(facility, session.getConfig());
  return `${name}${isUpgrade ? '升级' : ''}`;
}

function findActiveConstruction(
  state: CitySimState,
  objectId: number,
  nowMs: number,
): SyncConstruction | undefined {
  if (objectId <= 0) return undefined;
  const c = findConstructionByObjectId(state, objectId);
  return c && c.kind !== 'demolish' && nowMs < c.finishAt ? c : undefined;
}

/** 在这一格停站的线路；公交按路面格，地铁按占着这一格的站。 */
function findStopAtTile(state: CitySimState, tileIndex: number) {
  const station = findMetroStationCovering(state, tileIndex);
  const mode = station ? 'metro' : 'bus';
  const stopTile = station
    ? tileIndexOf(station.anchorX, station.anchorY, SIM_MAP_SIZE)
    : tileIndex;
  const lineIds = listTransitLines(state)
    .filter((line) => line.mode === mode && line.stops.includes(stopTile))
    .map(({ id }) => id);
  return { station, mode, stopTile, lineIds } as const;
}

function inspectConstruction(
  rt: BuildRuntime,
  at: TileLocation,
  nowMs: number,
): MapInspectResult | null {
  const state = rt.session.getState();
  const { tileIndex } = at;
  const stationId = state.facilityGrid[tileIndex] ?? 0;
  const station = state.facilities.get(stationId);
  const candidates = [
    stationId,
    // 新地铁站和它的线共用一个工程，工程记在线路上
    ...(station?.status === 'constructing' ? findStopAtTile(state, tileIndex).lineIds : []),
    state.elevatedRoadGrid[tileIndex] ?? 0,
    state.groundRoadGrid[tileIndex] ?? 0,
    state.railGrid[tileIndex] ?? 0,
    state.buildingGrid[tileIndex] ?? 0,
  ];
  const c = candidates.flatMap((id) => findActiveConstruction(state, id, nowMs) ?? [])[0];
  if (!c) return null;
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const remainingMs = Math.max(0, c.finishAt - nowMs);
  const canFullUndo = nowMs <= c.undoUntil;
  return {
    kind: 'construction',
    ...at,
    constructionId: c.id,
    objectId: c.objectId,
    constructionKind: c.kind,
    title: resolveConstructionTitle(rt.session, c.objectId, c.kind),
    progress: Math.min(1, Math.max(0, nowMs - c.startedAt) / totalMs),
    remainingMs,
    startedAt: c.startedAt,
    finishAt: c.finishAt,
    undoUntil: c.undoUntil,
    paid: c.paid,
    estimatedCancelRefund: canFullUndo ? c.paid : mulDivFloor(c.paid, remainingMs, totalMs),
    canFullUndo,
  };
}

function inspectFacility(rt: BuildRuntime, at: TileLocation): MapInspectResult | null {
  const { facilityGrid, facilities } = rt.session.getState();
  const facility = facilities.get(facilityGrid[at.tileIndex] ?? 0);
  if (!facility) return null;
  const detail = rt.session.getFacilityDetail(facility.id);
  return { kind: 'facility', ...at, facility: { ...facility }, detail };
}

function inspectBuilding(
  rt: BuildRuntime,
  at: TileLocation,
  nowMs: number,
): MapInspectResult | null {
  const id = rt.session.getState().buildingGrid[at.tileIndex] ?? 0;
  if (id <= 0) return null;
  const building = rt.session.getRenderSnapshot(nowMs).buildings.find((item) => item.id === id);
  if (!building) return null;
  const kind = building.type === 'agricultural' ? 'farm' : 'building';
  return { kind, ...at, building, tiles: collectTilesForRect(building) };
}

function inspectIntersection(rt: BuildRuntime, at: TileLocation): MapInspectResult | null {
  const state = rt.session.getState();
  const intersection = getIntersectionAtTile(state, at.tileIndex);
  if (!intersection) return null;
  const toggleCost = rt.session.getConfig().money.transportInfra.fourLaneRoad.buildCost;
  const canAffordToggle = state.money >= toggleCost;
  return { kind: 'intersection', ...at, intersection, toggleCost, canAffordToggle };
}

function readRoadLoadBps(rt: BuildRuntime, tile: number): number {
  const { links } = rt.session.getRenderSnapshot().transport.getTrafficLoads();
  const link = links.find(({ tiles }) => tiles.includes(tile));
  return link ? computeLoadRatioBps(link.forward + link.backward, link.capacity) : 0;
}

function inspectRoad(rt: BuildRuntime, at: TileLocation): MapInspectResult | null {
  const state = rt.session.getState();
  const { tileIndex } = at;
  const elevatedId = state.elevatedRoadGrid[tileIndex] ?? 0;
  const road = getRoadSegment(state, elevatedId || (state.groundRoadGrid[tileIndex] ?? 0));
  if (!road) return null;
  const { twoLane, fourLane, highway } = rt.session.getConfig().traffic.roadSegments;
  const { lanes } = { two_lane: twoLane, four_lane: fourLane, highway }[road.grade];
  return { kind: 'road', ...at, road, lanes, loadRatioBps: readRoadLoadBps(rt, tileIndex) };
}

function inspectEmptyZone(rt: BuildRuntime, at: TileLocation): MapInspectResult | null {
  const state = rt.session.getState();
  if ((state.zoneGrid[at.tileIndex] ?? 0) === 0) return null;
  const diagnosis = rt.session.diagnoseEmptyZoneTile(at.tileIndex);
  if (!diagnosis.isEmptyZone) return null;
  const contiguousTiles = collectContiguousEmptyZoneTiles(state, at.tileIndex);
  return { kind: 'empty_zone', ...at, diagnosis, contiguousTiles };
}

function isTileInMap(tileIndex: number): boolean {
  return tileIndex >= 0 && tileIndex < SIM_TILE_COUNT;
}

function getFreshState(rt: BuildRuntime): CitySimState {
  const state = rt.session.getState();
  if (state.roadGraphDirty) rebuildRoadGridAndGraph(state, rt.session.getConfig());
  return state;
}

/** 按优先级查一格：工地 > 设施 > 楼 > 路口 > 路段 > 空分区格。 */
export function inspectTile(
  rt: BuildRuntime,
  tileIndex: number,
  nowMs: number,
): MapInspectResult | null {
  if (!isTileInMap(tileIndex)) return null;
  getFreshState(rt);
  const at = locate(tileIndex);
  return (
    inspectConstruction(rt, at, nowMs) ??
    inspectFacility(rt, at) ??
    inspectBuilding(rt, at, nowMs) ??
    inspectIntersection(rt, at) ??
    inspectRoad(rt, at) ??
    inspectEmptyZone(rt, at)
  );
}

function inspectTransitStop(rt: BuildRuntime, at: TileLocation): TransportInspectResult | null {
  const { station, mode, stopTile, lineIds } = findStopAtTile(rt.session.getState(), at.tileIndex);
  if (!station && lineIds.length === 0) return null;
  const { transport } = rt.session.getRenderSnapshot();
  const usage = transport.getTransitUsage();
  const lines = transport.lists.transitLines
    .filter(({ id }) => lineIds.includes(id))
    .map((line) => ({
      line,
      name: formatTransitLineName(line),
      dailyRiders: usage.lines.find(({ lineId }) => lineId === line.id)?.dailyRiders ?? 0,
    }));
  const stop = usage.stops.find((item) => item.mode === mode && item.tile === stopTile);
  const facility: { readonly station?: SyncFacilityObject } = station
    ? { station: { ...station } }
    : {};
  const dailyRiders = stop?.dailyRiders ?? 0;
  return { kind: 'transit_stop', ...at, mode, stopTile, ...facility, lines, dailyRiders };
}

/** 从点到的格子往两边找到最近的交汇点或端点。 */
function sliceRailSection(
  tiles: readonly number[],
  index: number,
  junctions: ReadonlySet<number>,
): number[] {
  const lastIndex = tiles.length - 1;
  const isJunction = (i: number): boolean => junctions.has(tiles[i] ?? -1);
  let start = Math.max(0, index - 1);
  while (start > 0 && !isJunction(start)) start -= 1;
  let end = Math.min(lastIndex, index + 1);
  while (end < lastIndex && !isJunction(end)) end += 1;
  return tiles.slice(start, end + 1);
}

function inspectRail(rt: BuildRuntime, at: TileLocation): TransportInspectResult | null {
  const state = rt.session.getState();
  const hasRoad = (state.groundRoadGrid[at.tileIndex] ?? 0) > 0;
  const rail = getRailSegment(state, state.railGrid[at.tileIndex] ?? 0);
  if (!rail || hasRoad || state.pendingRails.has(rail.id)) return null;
  const { junctionTiles } = getRailNetwork(state).layout;
  const sectionTiles = sliceRailSection(
    rail.tiles,
    rail.tiles.indexOf(at.tileIndex),
    junctionTiles,
  );
  return { kind: 'rail', ...at, rail: { ...rail, tiles: [...rail.tiles] }, sectionTiles };
}

/** 查一格上的公交站、地铁站或铁路线段；道口上算点到了路，车站压着的铁轨算点到了车站。 */
export function inspectTransport(
  rt: BuildRuntime,
  tileIndex: number,
): TransportInspectResult | null {
  if (!isTileInMap(tileIndex)) return null;
  const state = getFreshState(rt);
  const at = locate(tileIndex);
  const isOccupied = (state.facilityGrid[tileIndex] ?? 0) > 0;
  return inspectTransitStop(rt, at) ?? (isOccupied ? null : inspectRail(rt, at));
}
