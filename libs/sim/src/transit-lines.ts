/** 公交线和地铁线共用的规则：解锁、数量上限、编号、颜色、站的占用、运营中的走向和维护费。 */

import type { SyncFacilityObject, SyncTransitLine } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import type { FacilityFootprintRect } from './facility-catalog';
import { SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { isObjectOperational } from './sync-costs';
import { tileIndexOf } from './terrain-view';

/** 线路种类。 */
export type TransitMode = SyncTransitLine['mode'];

/** 每种线路的解锁等级和全城数量上限。 */
export const TRANSIT_MODE_RULES: Readonly<
  Record<TransitMode, { readonly unlockLevel: number; readonly maxLines: number }>
> = {
  bus: { unlockLevel: 4, maxLines: 32 },
  metro: { unlockLevel: 6, maxLines: 16 },
};

/** 线路颜色的种数，按线路编号循环使用。 */
export const TRANSIT_LINE_COLOR_COUNT = 12;

/** 线路颜色的序号（0 到 11）。 */
export function getTransitLineColorIndex(lineNumber: number): number {
  return (lineNumber - 1) % TRANSIT_LINE_COLOR_COUNT;
}

/** 同一种线里没被占用的最小编号。 */
export function getNextTransitLineNumber(state: CitySimState, mode: TransitMode): number {
  const used = new Set<number>();
  for (const line of state.transitLines.values()) {
    if (line.mode === mode) used.add(line.number);
  }
  let next = 1;
  while (used.has(next)) next += 1;
  return next;
}

/** 按编号升序列出全部线路；改线中的是新走向。 */
export function listTransitLines(state: CitySimState): SyncTransitLine[] {
  return [...state.transitLines.values()].sort((a, b) => a.id - b.id);
}

/**
 * 正在运营的走向：改线完工前是原来的走向，拆线撤销窗口内照常运营；还没建好的线返回 undefined。
 * 暂停的线也在内，是否暂停看 `suspended`。
 */
export function getOperatingTransitLine(
  state: CitySimState,
  lineId: number,
): SyncTransitLine | undefined {
  const line = state.transitLines.get(lineId);
  if (!line || line.status === 'constructing') return undefined;
  return line.status === 'upgrading' ? state.transitLineOriginals.get(lineId) : line;
}

/** 按编号升序列出全部运营中的走向。 */
export function listOperatingTransitLines(state: CitySimState): SyncTransitLine[] {
  return listTransitLines(state).flatMap(({ id }) => getOperatingTransitLine(state, id) ?? []);
}

/** 判断设施是否为地铁站。 */
export function isMetroStationFacility(facility: Pick<SyncFacilityObject, 'kind'>): boolean {
  return facility.kind === 'metro_station';
}

/** 占着指定格子的地铁站（含在建和拆除撤销窗口内的）。 */
export function findMetroStationCovering(
  state: CitySimState,
  tile: number,
): SyncFacilityObject | undefined {
  const facility = state.facilities.get(state.facilityGrid[tile] ?? 0);
  return facility && isMetroStationFacility(facility) ? facility : undefined;
}

/** 锚点正好在指定格子上的地铁站；线路的 `stops` 记的就是锚点格。 */
export function findMetroStationAtStop(
  state: CitySimState,
  stopTile: number,
): SyncFacilityObject | undefined {
  const facility = findMetroStationCovering(state, stopTile);
  return facility && tileIndexOf(facility.anchorX, facility.anchorY) === stopTile
    ? facility
    : undefined;
}

/** 矩形占地内的格子，按行展开。 */
export function listRectTiles(rect: FacilityFootprintRect): number[] {
  const { anchorX, anchorY, width, depth } = rect;
  return Array.from({ length: width * depth }, (_, i) => {
    const row = Math.trunc(i / width);
    return (anchorY + row) * SIM_MAP_SIZE + anchorX + (i - row * width);
  });
}

/** 除了 `exceptLineIds` 以外，有没有线路（含改线中的原走向）停靠这个地铁站。 */
export function isMetroStopUsedByOthers(
  state: CitySimState,
  stopTile: number,
  exceptLineIds: ReadonlySet<number>,
): boolean {
  return [...state.transitLines.values(), ...state.transitLineOriginals.values()].some(
    (line) => line.mode === 'metro' && !exceptLineIds.has(line.id) && line.stops.includes(stopTile),
  );
}

/** 算维护费用到的线路内容。 */
export interface TransitLineShape {
  readonly mode: TransitMode;
  readonly stops: readonly number[];
  readonly path: readonly number[];
  readonly suspended: boolean;
}

/** 每天的线路维护费，按种类分开。 */
export interface TransitMaintenance {
  readonly dailyBusLines: number;
  readonly dailyBusStops: number;
  readonly dailyMetroLines: number;
  readonly dailyMetroStations: number;
}

function sumLinesOfMode(
  lines: readonly TransitLineShape[],
  mode: TransitMode,
): { readonly tileCount: number; readonly stopCount: number } {
  let tileCount = 0;
  const stops = new Set<number>();
  for (const line of lines) {
    if (line.mode !== mode || line.suspended) continue;
    tileCount += new Set(line.path).size;
    for (const stop of line.stops) stops.add(stop);
  }
  return { tileCount, stopCount: stops.size };
}

/** 单条运营中线路每天的维护费（公交含线与公交站，地铁仅含线路本身；暂停的线为 0）。 */
export function computeSingleTransitLineDailyMaintenance(
  line: TransitLineShape,
  config: BalanceConfig,
): number {
  if (line.suspended) return 0;
  const { busLine, busStop, metroLine } = config.money.transportInfra;
  const tileCount = new Set(line.path).size;
  if (line.mode === 'bus') {
    return (
      tileCount * busLine.dailyMaintenance + new Set(line.stops).size * busStop.dailyMaintenance
    );
  }
  return tileCount * metroLine.dailyMaintenance;
}

/** 一组运营中的线每天的维护费：线按经过的格数，几条线共用的站只算一次，暂停的线不算。 */
export function computeTransitMaintenance(
  lines: readonly TransitLineShape[],
  config: BalanceConfig,
): TransitMaintenance {
  const { busLine, busStop, metroLine, metroStation } = config.money.transportInfra;
  const bus = sumLinesOfMode(lines, 'bus');
  const metro = sumLinesOfMode(lines, 'metro');
  return {
    dailyBusLines: bus.tileCount * busLine.dailyMaintenance,
    dailyBusStops: bus.stopCount * busStop.dailyMaintenance,
    dailyMetroLines: metro.tileCount * metroLine.dailyMaintenance,
    dailyMetroStations: metro.stopCount * metroStation.dailyMaintenance,
  };
}

/** 停靠的线都暂停了的地铁站，不收维护费。 */
export function collectIdleMetroStationIds(state: CitySimState): Set<number> {
  const idle = new Set<number>();
  const running = new Set<number>();
  for (const line of listOperatingTransitLines(state)) {
    if (line.mode !== 'metro') continue;
    for (const stop of line.stops) {
      const station = findMetroStationAtStop(state, stop);
      if (station) (line.suspended ? idle : running).add(station.id);
    }
  }
  for (const id of running) idle.delete(id);
  return idle;
}

/**
 * 有地铁从地下开过的格子：暂停的线没有车，不算；几条线重叠只算一次；
 * 站的占地另有自己的减分，不算在内。
 */
export function collectMetroUndergroundTiles(state: CitySimState): Set<number> {
  const tiles = new Set<number>();
  for (const line of listOperatingTransitLines(state)) {
    if (line.mode !== 'metro' || line.suspended) continue;
    for (const tile of line.path) {
      const station = findMetroStationCovering(state, tile);
      if (!station || !isObjectOperational(station.status)) tiles.add(tile);
    }
  }
  return tiles;
}
