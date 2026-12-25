/**
 * 地铁线的只读预览：两端和玩家点的格子放站，和别的线交叉处共用或自动加站，算造价和工期。
 *
 * 线在地下，地形和楼都不挡；站是 2×2 的地面占地，落在楼上走征收。
 */

import { MAX_TRANSIT_STOPS_PER_LINE } from '@city-link/protocol';
import type { SyncTransitLine } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { validateFacilityTerrain } from './facility-catalog';
import type { FacilityFootprintRect } from './facility-catalog';
import { ceilDiv } from './fixed-math';
import {
  doTracksMeetInStation,
  findTrackCrossings,
  getMetroStationRect,
  isSelfCrossing,
  sortStopsAlongPath,
} from './metro-track';
import {
  collectClearanceTargets,
  resolvePlannedPathTiles,
  sumPopulationByIds,
} from './plan-helpers';
import type { LinearPathInput } from './plan-helpers';
import { buildRailLayout } from './rail-network';
import type { RailLayout } from './rail-network';
import { computeRoadBaseDurationSec } from './road-geometry';
import { hasRoundaboutOnTiles } from './roundabout-footprint';
import { ensureRoadGraphFresh } from './sim-helpers';
import { isTileReservedByPendingUpgrade } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileIndexOf, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import {
  findMetroStationAtStop,
  findMetroStationCovering,
  listRectTiles,
  listTransitLines,
} from './transit-lines';
import { finishTransitPlan, resolveTransitLineTarget } from './transit-plan';
import type { InvalidTransitStop, TransitLinePlan, TransitStopErrorCode } from './transit-plan';

/** 地铁线规划输入。 */
export interface MetroLineInput extends LinearPathInput {
  /** 改线时传原线路的对象编号。 */
  readonly lineId?: number;
  /** 中间要停的站：线上的格子，或已有站的锚点格；两端不用传，走向首尾相同就是环线。 */
  readonly stopTiles: readonly number[];
  /** 打算动工的时刻（毫秒），用来算在建的站还要多久。 */
  readonly nowMs: number;
}

/** 预览里的一座地铁站。 */
export interface PlannedMetroStation {
  /** 站的锚点格，即线路 `stops` 里的值。 */
  readonly stopTile: number;
  readonly rect: FacilityFootprintRect;
  /** 沿用的已有站；没有时是这次新建的。 */
  readonly facilityId?: number;
  /** 和别的线交叉而自动加上的站。 */
  readonly automatic: boolean;
}

/** 地铁线预览。 */
export interface MetroLinePreview extends TransitLinePlan {
  /** 按走向排列，和 `stops` 一一对应。 */
  readonly stations: readonly PlannedMetroStation[];
  /** 要新挖的格数。 */
  readonly newTileCount: number;
  readonly lineCost: number;
  readonly stationCost: number;
  readonly expropriatedBuildingCount: number;
  readonly expropriatedPopulation: number;
}

interface MetroPlanContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly config: BalanceConfig;
  readonly pathTiles: readonly number[];
  readonly layout: RailLayout;
  /** 已选定的站，按锚点格索引。 */
  readonly stations: Map<number, PlannedMetroStation>;
}

/** 占地包含指定格子的各个锚点，先试格子自己当左上角。 */
function listAnchorsCovering(ctx: MetroPlanContext, tile: number): number[] {
  const { width, depth } = getMetroStationRect(tile, ctx.config);
  const x = tileXOf(tile);
  const y = tileYOf(tile);
  return Array.from({ length: width * depth }, (_, i) => ({
    anchorX: x - (i % width),
    anchorY: y - Math.trunc(i / width),
  }))
    .filter(({ anchorX, anchorY }) => anchorX >= 0 && anchorY >= 0)
    .map(({ anchorX, anchorY }) => tileIndexOf(anchorX, anchorY));
}

function touchesPath(ctx: MetroPlanContext, tiles: readonly number[]): boolean {
  return tiles.some((tile) => ctx.layout.dirMasks.has(tile));
}

/** 挡在站的占地上的东西：环岛、道路、铁轨、设施或这次规划里已选的站。 */
function findStationBlocker(
  { state, stations }: MetroPlanContext,
  tiles: readonly number[],
): TransitStopErrorCode | undefined {
  const planned = new Set([...stations.values()].flatMap((s) => listRectTiles(s.rect)));
  const isOccupied = (grid: Uint32Array): boolean => tiles.some((tile) => grid[tile] !== 0);
  const hasReservedTile = tiles.some(
    (tile) =>
      planned.has(tile) || isTileReservedByPendingUpgrade(state, tileXOf(tile), tileYOf(tile)),
  );
  const checks: readonly (readonly [TransitStopErrorCode, boolean])[] = [
    ['BLOCKED_BY_ROUNDABOUT', hasRoundaboutOnTiles(state, tiles)],
    ['BLOCKED_BY_ROAD', isOccupied(state.groundRoadGrid) || isOccupied(state.elevatedRoadGrid)],
    ['BLOCKED_BY_RAIL', isOccupied(state.railGrid)],
    ['BLOCKED_BY_FACILITY', isOccupied(state.facilityGrid) || hasReservedTile],
  ];
  return checks.find(([, blocked]) => blocked)?.[0];
}

function checkNewStation(
  ctx: MetroPlanContext,
  anchorTile: number,
): TransitStopErrorCode | undefined {
  const rect = getMetroStationRect(anchorTile, ctx.config);
  if (!validateFacilityTerrain(ctx.terrain, rect, 'flat_land', ctx.config).ok) return 'NOT_FLAT';
  const tiles = listRectTiles(rect);
  return touchesPath(ctx, tiles) ? findStationBlocker(ctx, tiles) : 'NOT_ON_LINE';
}

function addStation(
  ctx: MetroPlanContext,
  stopTile: number,
  automatic: boolean,
  facilityId?: number,
): void {
  ctx.stations.set(stopTile, {
    stopTile,
    rect: getMetroStationRect(stopTile, ctx.config),
    ...(facilityId === undefined ? {} : { facilityId }),
    automatic,
  });
}

/** 在指定格子设站：已选的站和已有的站直接用，否则找一个放得下的位置。 */
function selectStationAt(ctx: MetroPlanContext, tile: number): TransitStopErrorCode | undefined {
  const isCovered = [...ctx.stations.values()].some((s) => listRectTiles(s.rect).includes(tile));
  if (isCovered) return undefined;
  const existing = findMetroStationCovering(ctx.state, tile);
  if (existing) {
    if (existing.status === 'demolishing') return 'BLOCKED_BY_FACILITY';
    if (!touchesPath(ctx, listRectTiles(existing))) return 'NOT_ON_LINE';
    addStation(ctx, tileIndexOf(existing.anchorX, existing.anchorY), false, existing.id);
    return undefined;
  }
  const anchors = ctx.layout.dirMasks.has(tile) ? listAnchorsCovering(ctx, tile) : [tile];
  let firstError: TransitStopErrorCode | undefined;
  for (const anchor of anchors) {
    const errorCode = checkNewStation(ctx, anchor);
    if (!errorCode) {
      addStation(ctx, anchor, false);
      return undefined;
    }
    firstError ??= errorCode;
  }
  return firstError;
}

/** 让交叉处的一站同时停靠两条线；放不下，或那条线的站已满时，两条线只是穿过。 */
function connectCrossing(
  ctx: MetroPlanContext,
  other: { readonly line: SyncTransitLine; readonly layout: RailLayout },
  crossingTiles: readonly number[],
): void {
  const servesCrossing = (rect: FacilityFootprintRect): boolean => {
    const tiles = listRectTiles(rect);
    return (
      crossingTiles.some((tile) => tiles.includes(tile)) &&
      doTracksMeetInStation(ctx.layout, other.layout, tiles)
    );
  };
  if ([...ctx.stations.values()].some(({ rect }) => servesCrossing(rect))) return;

  const rectOf = (stop: number): FacilityFootprintRect => getMetroStationRect(stop, ctx.config);
  for (const stop of other.line.stops) {
    const station = servesCrossing(rectOf(stop))
      ? findMetroStationAtStop(ctx.state, stop)
      : undefined;
    if (station && station.status !== 'demolishing') {
      addStation(ctx, stop, true, station.id);
      return;
    }
  }
  if (other.line.stops.length >= MAX_TRANSIT_STOPS_PER_LINE) return;
  const anchor = crossingTiles
    .flatMap((tile) => listAnchorsCovering(ctx, tile))
    .find((candidate) => servesCrossing(rectOf(candidate)) && !checkNewStation(ctx, candidate));
  if (anchor !== undefined) addStation(ctx, anchor, true);
}

function connectOtherLines(ctx: MetroPlanContext, lineId: number | undefined): void {
  for (const line of listTransitLines(ctx.state)) {
    if (line.mode !== 'metro' || line.id === lineId || line.status === 'demolishing') continue;
    const layout = buildRailLayout([line.path]);
    for (const crossingTiles of findTrackCrossings(ctx.pathTiles, layout)) {
      connectCrossing(ctx, { line, layout }, crossingTiles);
    }
  }
}

function selectStations(
  ctx: MetroPlanContext,
  stopTiles: readonly number[],
  lineId: number | undefined,
): InvalidTransitStop[] {
  const { pathTiles } = ctx;
  const ends = new Set([...pathTiles.slice(0, 1), ...pathTiles.slice(-1)]);
  const invalidStops = [...ends, ...stopTiles].flatMap((tile) => {
    const errorCode = selectStationAt(ctx, tile);
    return errorCode ? [{ tile, errorCode }] : [];
  });
  connectOtherLines(ctx, lineId);
  return invalidStops;
}

/** 沿用的站里最晚建好的还要多少秒，零头进一；都建好了是 0。 */
function getStationWaitSec({ state, stations }: MetroPlanContext, nowMs: number): number {
  let waitMs = 0;
  for (const { facilityId } of stations.values()) {
    const station = facilityId === undefined ? undefined : state.facilities.get(facilityId);
    if (station?.status === 'constructing') waitMs = Math.max(waitMs, station.finishAt - nowMs);
  }
  return ceilDiv(waitMs, 1_000);
}

/** 新挖的格子和新建的站各自的造价、清林、征收和工期；同时动工，取最长的，不早于沿用的站建好。 */
function priceMetroWork(
  ctx: MetroPlanContext,
  newStations: readonly PlannedMetroStation[],
  newTileCount: number,
  nowMs: number,
) {
  const { state, terrain, config } = ctx;
  const sec = config.time.constructionSec;
  const { metroLine, metroStation } = config.money.transportInfra;
  const stationTiles = newStations.flatMap(({ rect }) => listRectTiles(rect));
  const targets = collectClearanceTargets(state, terrain, stationTiles, []);
  const clearSec = targets.clearedForestTiles.length * sec.clearForestPerTile;
  return {
    ...targets,
    lineCost: newTileCount * metroLine.buildCost,
    stationCost: newStations.length * metroStation.buildCost,
    durationSec: Math.max(
      computeRoadBaseDurationSec('highway', false, newTileCount, config),
      newStations.length > 0 ? sec.metroStation + clearSec : 0,
      targets.expropriatedBuildingIds.length > 0 ? sec.expropriateOrDisconnectVacate : 0,
      getStationWaitSec(ctx, nowMs),
    ),
  };
}

/** 预览新建或修改一条地铁线。 */
export function previewMetroLine(
  state: CitySimState,
  terrain: SimTerrainView,
  input: MetroLineInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): MetroLinePreview {
  // 站要避开道路，道路占的格子随路网一起更新
  ensureRoadGraphFresh(state, config);
  const pathTiles = resolvePlannedPathTiles(input, terrain.size);
  const loop = pathTiles.length > 3 && pathTiles[0] === pathTiles[pathTiles.length - 1];
  const target = resolveTransitLineTarget(state, 'metro', input.lineId);
  const ctx: MetroPlanContext = {
    state,
    terrain,
    config,
    pathTiles,
    layout: buildRailLayout([pathTiles]),
    stations: new Map(),
  };
  const invalidStops = selectStations(ctx, input.stopTiles, input.lineId);
  const stops = sortStopsAlongPath(ctx.stations.keys(), pathTiles, config);
  const stations = stops.flatMap((stop) => ctx.stations.get(stop) ?? []);
  const newStations = stations.filter(({ facilityId }) => facilityId === undefined);
  const dugTiles = new Set(target.existing?.path);
  const newTileCount = new Set(pathTiles.filter((tile) => !dugTiles.has(tile))).size;
  const { lineCost, stationCost, ...work } = priceMetroWork(
    ctx,
    newStations,
    newTileCount,
    input.nowMs,
  );
  const plan = finishTransitPlan(
    state,
    target,
    {
      ...work,
      loop,
      stops,
      pathTiles,
      newStationRects: newStations.map(({ rect }) => rect),
      buildCost: lineCost + stationCost,
      invalidStops,
      errorCodes: isSelfCrossing(pathTiles, loop) ? ['SELF_CROSSING'] : [],
    },
    config,
  );
  return {
    ...plan,
    stations,
    newTileCount,
    lineCost,
    stationCost,
    expropriatedBuildingCount: work.expropriatedBuildingIds.length,
    expropriatedPopulation: sumPopulationByIds(state, work.expropriatedBuildingIds),
  };
}
