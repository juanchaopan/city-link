/**
 * 道路自动匝道（4 种模板）与自动立交（喇叭/苜蓿叶双模板）。
 *
 * 全部采用纯整数几何与确定性遍历，供 `road-planner` 预览与客户端虚影渲染共用。
 */

import type { RoadGrade } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { splitPathIntoStrokes } from './path-strokes';
import {
  getAdjacentDir8Bit,
  isPlanTileCollinearWithDirMask,
  isSameElevationHighwayContinuationAtTile,
} from './road-geometry';
import { ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import {
  getRoadSegmentTiles,
  isTileReservedByPendingUpgrade,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState } from './sim-state';
import {
  getTileCorners,
  isFlatTile,
  isInTerrainBounds,
  isWaterAt,
  tileIndexOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 四种自动匝道固定模板类型（D4）。 */
export type RampTemplateKind =
  'parallel_ground' | 'perpendicular_ground' | 'parallel_elevated' | 'perpendicular_elevated';

/** 两种自动立交固定模板类型（D12）。 */
export type InterchangeTemplateKind = 'trumpet' | 'cloverleaf';

/** 匝道和立交放不下的原因。 */
export type TemplateErrorCode =
  'RAMP_TERRAIN_INVALID' | 'INTERCHANGE_TERRAIN_INVALID' | 'BLOCKED_BY_ROUNDABOUT';

/** 预览期自动匹配的匝道项。 */
export interface PlannedRampItem {
  readonly template: RampTemplateKind;
  readonly status: 'valid' | 'invalid';
  readonly errorCode?: Exclude<TemplateErrorCode, 'INTERCHANGE_TERRAIN_INVALID'>;
  readonly roadEndpointTile: number;
  readonly highwayTile: number;
  readonly highwayElevated: boolean;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly buildCost: number;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly expropriatedBuildingIds: number[];
}

/** 预览期自动匹配的立交项。 */
export interface PlannedInterchangeItem {
  readonly template: InterchangeTemplateKind;
  readonly status: 'valid' | 'invalid';
  readonly errorCode?: Exclude<TemplateErrorCode, 'RAMP_TERRAIN_INVALID'>;
  readonly centerTile: number;
  readonly anchorX: number;
  readonly anchorY: number;
  readonly width: number;
  readonly depth: number;
  readonly buildCost: number;
  readonly dailyMaintenance: number;
  readonly durationSec: number;
  readonly expropriatedBuildingIds: number[];
}

interface HighwayLayerSegmentMeta {
  readonly segmentId: number;
  readonly dirMask: number;
}

interface HighwayLayerMeta {
  segmentId: number;
  dirMask: number;
  hasEndpoint: boolean;
  segments: HighwayLayerSegmentMeta[];
}

interface HighwayTileLayerMeta {
  readonly tile: number;
  lastElevated: boolean;
  ground?: HighwayLayerMeta;
  elevated?: HighwayLayerMeta;
}

interface RampHighwayAxisMeta {
  readonly tile: number;
  readonly elevated: boolean;
  readonly dirX: number;
  readonly dirY: number;
}

/** 某格高速规划命中的既有高速续接或跨高程共线换级匹配结果。 */
export interface HighwayContinuationMatch {
  readonly elevated: boolean;
  readonly segmentId: number;
  readonly matchedSegmentIds: readonly number[];
}

function ensureHighwayLayer(
  map: Map<number, HighwayTileLayerMeta>,
  tile: number,
  info: { segmentId: number; elevated: boolean },
): HighwayLayerMeta {
  let entry = map.get(tile);
  if (!entry) {
    entry = { tile, lastElevated: info.elevated };
    map.set(tile, entry);
  } else {
    entry.lastElevated = info.elevated;
  }
  const key = info.elevated ? 'elevated' : 'ground';
  let layer = entry[key];
  if (!layer) {
    layer = {
      segmentId: info.segmentId,
      dirMask: 0,
      hasEndpoint: false,
      segments: [],
    };
    entry[key] = layer;
  } else {
    layer.segmentId = info.segmentId;
  }
  return layer;
}

function recordHighwaySlotMeta(
  map: Map<number, HighwayTileLayerMeta>,
  tiles: Uint16Array,
  info: { segmentId: number; elevated: boolean },
): void {
  const len = tiles.length;
  for (let i = 0; i < len; i++) {
    const t = tiles[i] ?? 0;
    const layer = ensureHighwayLayer(map, t, info);
    if (i === 0 || i === len - 1) layer.hasEndpoint = true;
    let segDirMask = 0;
    if (i > 0) segDirMask |= getAdjacentDir8Bit(t, tiles[i - 1] ?? 0);
    if (i + 1 < len) segDirMask |= getAdjacentDir8Bit(t, tiles[i + 1] ?? 0);
    layer.dirMask |= segDirMask;
    layer.segments.push({ segmentId: info.segmentId, dirMask: segDirMask });
  }
}

function collectHighwayTileMeta(state: CitySimState): Map<number, HighwayTileLayerMeta> {
  const map = new Map<number, HighwayTileLayerMeta>();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    if ((roads.grade[slot] ?? 0) !== ROAD_GRADE_CODE.HIGHWAY) continue;
    recordHighwaySlotMeta(map, getRoadSegmentTiles(state, slot), {
      segmentId: roads.id[slot] ?? 0,
      elevated: (roads.elevated[slot] ?? 0) !== 0,
    });
  }
  return map;
}

function resolvePrimaryAxisFromDirMask(dirMask: number): { dirX: number; dirY: number } {
  for (let d = 0; d < 8; d++) {
    if ((dirMask & (1 << d)) !== 0) {
      return { dirX: ROAD_DIR8_DX[d] ?? 0, dirY: ROAD_DIR8_DY[d] ?? 0 };
    }
  }
  return { dirX: 0, dirY: 0 };
}

function pickRampHighwayMeta(entry: HighwayTileLayerMeta): RampHighwayAxisMeta {
  const elevated = entry.lastElevated ? entry.elevated !== undefined : entry.ground === undefined;
  const layer = elevated ? entry.elevated : entry.ground;
  const axis = resolvePrimaryAxisFromDirMask(layer?.dirMask ?? 0);
  return { tile: entry.tile, elevated, dirX: axis.dirX, dirY: axis.dirY };
}

function isRectInTerrainBounds(
  terrain: SimTerrainView,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): boolean {
  return (
    rect.anchorX >= 0 &&
    rect.anchorY >= 0 &&
    rect.anchorX + rect.width <= terrain.size &&
    rect.anchorY + rect.depth <= terrain.size
  );
}

function checkFlatTileMatchesHeight(
  terrain: SimTerrainView,
  x: number,
  y: number,
  expectedHeight: number,
): number {
  if (!isInTerrainBounds(terrain, x, y)) return -1;
  const idx = tileIndexOf(x, y, terrain.size);
  if (isWaterAt(terrain, idx) || !isFlatTile(terrain, x, y)) return -1;
  const h = getTileCorners(terrain, x, y).minHeight;
  if (expectedHeight >= 0 && h !== expectedHeight) return -1;
  return h;
}

function checkFlatFootprintAndBuildings(
  state: CitySimState,
  terrain: SimTerrainView,
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
): { valid: boolean; expropriatedBuildingIds: number[] } {
  if (!isRectInTerrainBounds(terrain, rect)) {
    return { valid: false, expropriatedBuildingIds: [] };
  }
  let expectedHeight = -1;
  const buildingIds = new Set<number>();
  for (let dy = 0; dy < rect.depth; dy++) {
    const y = rect.anchorY + dy;
    for (let dx = 0; dx < rect.width; dx++) {
      const x = rect.anchorX + dx;
      expectedHeight = checkFlatTileMatchesHeight(terrain, x, y, expectedHeight);
      if (expectedHeight < 0 || isTileReservedByPendingUpgrade(state, x, y)) {
        return { valid: false, expropriatedBuildingIds: [] };
      }
      const bId = state.buildingGrid[tileIndexOf(x, y, terrain.size)] ?? 0;
      if (bId > 0) buildingIds.add(bId);
    }
  }
  return { valid: true, expropriatedBuildingIds: Array.from(buildingIds).sort((a, b) => a - b) };
}

interface BestHighwayCandidate {
  meta?: HighwayTileLayerMeta;
  cheb: number;
  manh: number;
}

function updateBestHighwayCandidate(
  best: BestHighwayCandidate,
  meta: HighwayTileLayerMeta,
  cheb: number,
  manh: number,
): void {
  const isCloser =
    cheb < best.cheb ||
    (cheb === best.cheb && manh < best.manh) ||
    (cheb === best.cheb &&
      manh === best.manh &&
      best.meta !== undefined &&
      meta.tile < best.meta.tile);
  if (isCloser) {
    best.meta = meta;
    best.cheb = cheb;
    best.manh = manh;
  }
}

function scanHighwayRowNearEndpoint(
  ex: number,
  ny: number,
  absDy: number,
  hwMap: Map<number, HighwayTileLayerMeta>,
  best: BestHighwayCandidate,
): void {
  const row = ny * SIM_MAP_SIZE;
  for (let dx = -2; dx <= 2; dx++) {
    const nx = ex + dx;
    const cheb = Math.max(Math.abs(dx), absDy);
    if (cheb < 1 || nx < 0 || nx >= SIM_MAP_SIZE) continue;
    const meta = hwMap.get(row + nx);
    if (meta) updateBestHighwayCandidate(best, meta, cheb, Math.abs(dx) + absDy);
  }
}

function findNearestHighwayForEndpoint(
  endpointTile: number,
  hwMap: Map<number, HighwayTileLayerMeta>,
): RampHighwayAxisMeta | undefined {
  if (hwMap.has(endpointTile)) return undefined;
  const ex = endpointTile & 255;
  const ey = endpointTile >> 8;
  const best: BestHighwayCandidate = { cheb: 99, manh: 99 };

  for (let dy = -2; dy <= 2; dy++) {
    const ny = ey + dy;
    if (ny >= 0 && ny < SIM_MAP_SIZE) {
      scanHighwayRowNearEndpoint(ex, ny, Math.abs(dy), hwMap, best);
    }
  }
  return best.meta ? pickRampHighwayMeta(best.meta) : undefined;
}

function resolveRampTemplateKind(
  roadDir: { dx: number; dy: number },
  hwMeta: RampHighwayAxisMeta,
): RampTemplateKind {
  const dot = Math.abs(roadDir.dx * hwMeta.dirX + roadDir.dy * hwMeta.dirY);
  const cross = Math.abs(roadDir.dx * hwMeta.dirY - roadDir.dy * hwMeta.dirX);
  const isParallel = dot >= cross && (hwMeta.dirX !== 0 || hwMeta.dirY !== 0);
  if (hwMeta.elevated) {
    return isParallel ? 'parallel_elevated' : 'perpendicular_elevated';
  }
  return isParallel ? 'parallel_ground' : 'perpendicular_ground';
}

function computeRampFootprint(
  endpointTile: number,
  hwMeta: RampHighwayAxisMeta,
  template: RampTemplateKind,
  mapSize: number,
): { anchorX: number; anchorY: number; width: number; depth: number } {
  const ex = endpointTile & 255;
  const ey = endpointTile >> 8;
  const hx = hwMeta.tile & 255;
  const hy = hwMeta.tile >> 8;
  const minX = Math.min(ex, hx);
  const maxX = Math.max(ex, hx);
  const minY = Math.min(ey, hy);
  const maxY = Math.max(ey, hy);
  const hwHorizontal = Math.abs(hwMeta.dirX) >= Math.abs(hwMeta.dirY);

  let targetW = maxX - minX + 1;
  let targetD = maxY - minY + 1;
  if (template === 'parallel_ground') {
    targetW = Math.max(targetW, hwHorizontal ? 3 : 2);
    targetD = Math.max(targetD, hwHorizontal ? 2 : 3);
  } else if (template === 'parallel_elevated') {
    targetW = Math.max(targetW, hwHorizontal ? 4 : 2);
    targetD = Math.max(targetD, hwHorizontal ? 2 : 4);
  } else if (template === 'perpendicular_elevated') {
    targetW = Math.max(targetW, 3);
    targetD = Math.max(targetD, 3);
  } else {
    targetW = Math.max(targetW, 2);
    targetD = Math.max(targetD, 2);
  }

  const anchorX = clampInt(minX, 0, mapSize - targetW);
  const anchorY = clampInt(minY, 0, mapSize - targetD);
  return { anchorX, anchorY, width: targetW, depth: targetD };
}

function isTileTouchingFacilityRect(
  tile: number,
  fac: { anchorX: number; anchorY: number; width: number; depth: number },
): boolean {
  const x = tile & 255;
  const y = tile >> 8;
  return (
    x >= fac.anchorX - 1 &&
    x <= fac.anchorX + fac.width &&
    y >= fac.anchorY - 1 &&
    y <= fac.anchorY + fac.depth
  );
}

function hasExistingRampTouching(state: CitySimState, tileA: number, tileB: number): boolean {
  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'transport_facility') continue;
    if (fac.subtype !== 'ramp' && fac.subtype !== 'interchange') continue;
    if (isTileTouchingFacilityRect(tileA, fac) && isTileTouchingFacilityRect(tileB, fac)) {
      return true;
    }
  }
  return false;
}

function endpointApproachDirection(
  plannedTiles: readonly number[],
  atEnd: boolean,
): { dx: number; dy: number } {
  if (plannedTiles.length < 2) return { dx: 1, dy: 0 };
  const from = atEnd ? (plannedTiles[plannedTiles.length - 2] ?? 0) : (plannedTiles[1] ?? 0);
  const to = atEnd ? (plannedTiles[plannedTiles.length - 1] ?? 0) : (plannedTiles[0] ?? 0);
  return {
    dx: Math.sign((to & 255) - (from & 255)),
    dy: Math.sign((to >> 8) - (from >> 8)),
  };
}

function buildPlannedRampItem(ctx: {
  state: CitySimState;
  terrain: SimTerrainView;
  endpointTile: number;
  hwMeta: RampHighwayAxisMeta;
  roadDir: { dx: number; dy: number };
  config: BalanceConfig;
}): PlannedRampItem {
  const { state, terrain, endpointTile, hwMeta, roadDir, config } = ctx;
  const template = resolveRampTemplateKind(roadDir, hwMeta);
  const rect = computeRampFootprint(endpointTile, hwMeta, template, terrain.size);
  const check = checkFlatFootprintAndBuildings(state, terrain, rect);
  const rampCost = config.money.transportInfra.ramp;
  return {
    template,
    status: check.valid ? 'valid' : 'invalid',
    ...(!check.valid ? { errorCode: 'RAMP_TERRAIN_INVALID' as const } : {}),
    roadEndpointTile: endpointTile,
    highwayTile: hwMeta.tile,
    highwayElevated: hwMeta.elevated,
    ...rect,
    buildCost: check.valid ? rampCost.buildCost : 0,
    dailyMaintenance: check.valid ? rampCost.dailyMaintenance : 0,
    durationSec: check.valid ? config.time.constructionSec.ramp : 0,
    expropriatedBuildingIds: check.expropriatedBuildingIds,
  };
}

function collectPlanEndpoints(plannedTiles: readonly number[]): { tile: number; atEnd: boolean }[] {
  const endpoints: { tile: number; atEnd: boolean }[] = [];
  const first = plannedTiles[0];
  const last = plannedTiles[plannedTiles.length - 1];
  if (last !== undefined) endpoints.push({ tile: last, atEnd: true });
  if (first !== undefined && first !== last) endpoints.push({ tile: first, atEnd: false });
  return endpoints;
}

function rectOverlapsTileSet(
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  occupied: ReadonlySet<number>,
): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      if (occupied.has(row + rect.anchorX + dx)) return true;
    }
  }
  return false;
}

function recordRectInTileSet(
  rect: { anchorX: number; anchorY: number; width: number; depth: number },
  occupied: Set<number>,
): void {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      occupied.add(row + rect.anchorX + dx);
    }
  }
}

/**
 * 检测普通道路端点落于已有高速旁 1–2 格时自动触发的匝道模板（D4）。
 */
export function detectAutoRamps(
  state: CitySimState,
  terrain: SimTerrainView,
  grade: RoadGrade,
  plannedTiles: readonly number[],
  config: BalanceConfig = BALANCE_CONFIG_V1,
): PlannedRampItem[] {
  if (grade === 'highway' || plannedTiles.length === 0) return [];
  const hwMap = collectHighwayTileMeta(state);
  if (hwMap.size === 0) return [];

  const ramps: PlannedRampItem[] = [];
  const occupiedTiles = new Set<number>();
  for (const ep of collectPlanEndpoints(plannedTiles)) {
    if (ramps.some((prev) => chebyshevTileDistance(ep.tile, prev.roadEndpointTile) < 3)) {
      continue;
    }
    const hwMeta = findNearestHighwayForEndpoint(ep.tile, hwMap);
    if (!hwMeta || hasExistingRampTouching(state, ep.tile, hwMeta.tile)) continue;
    const item = buildPlannedRampItem({
      state,
      terrain,
      endpointTile: ep.tile,
      hwMeta,
      roadDir: endpointApproachDirection(plannedTiles, ep.atEnd),
      config,
    });
    if (rectOverlapsTileSet(item, occupiedTiles)) continue;
    recordRectInTileSet(item, occupiedTiles);
    ramps.push(item);
  }
  return ramps;
}

function findCollinearLayerMatch(
  plannedTiles: readonly number[],
  index: number,
  elevated: boolean,
  layer: HighwayLayerMeta,
  rejectAmbiguousSingleTile: boolean,
): HighwayContinuationMatch | undefined {
  let matchedSegId: number | undefined;
  const matchedSegIds = new Set<number>();
  for (const seg of layer.segments) {
    if (!isPlanTileCollinearWithDirMask(plannedTiles, index, seg.dirMask)) continue;
    matchedSegId = seg.segmentId;
    matchedSegIds.add(seg.segmentId);
  }
  if (matchedSegId === undefined) return undefined;
  if (rejectAmbiguousSingleTile && plannedTiles.length <= 1 && matchedSegIds.size > 1) {
    return undefined;
  }
  return {
    elevated,
    segmentId: matchedSegId,
    matchedSegmentIds: Array.from(matchedSegIds),
  };
}

function resolveHighwayTileContinuationMatch(
  plannedTiles: readonly number[],
  index: number,
  targetElevated: boolean,
  entry: HighwayTileLayerMeta,
): HighwayContinuationMatch | undefined {
  const sameLayer = targetElevated ? entry.elevated : entry.ground;
  if (
    sameLayer &&
    isSameElevationHighwayContinuationAtTile(
      plannedTiles,
      index,
      sameLayer.hasEndpoint,
      sameLayer.dirMask,
    )
  ) {
    return (
      findCollinearLayerMatch(plannedTiles, index, targetElevated, sameLayer, false) ?? {
        elevated: targetElevated,
        segmentId: sameLayer.segmentId,
        matchedSegmentIds: Array.from(new Set(sameLayer.segments.map((s) => s.segmentId))),
      }
    );
  }
  const otherLayer = targetElevated ? entry.ground : entry.elevated;
  return otherLayer
    ? findCollinearLayerMatch(plannedTiles, index, !targetElevated, otherLayer, true)
    : undefined;
}

/**
 * 走回头路的一笔会分成几段存，所以每一段的两头各自算端点，和一段一段分开画的结果一样；
 * 重走的格子沿用第一遍经过时的结果。
 */
function buildHighwayContinuationMatches(
  plannedTiles: readonly number[],
  targetElevated: boolean,
  hwMap: Map<number, HighwayTileLayerMeta>,
): (HighwayContinuationMatch | undefined)[] {
  const matchByIndex = new Map<number, HighwayContinuationMatch | undefined>();
  const matchByTile = new Map<number, HighwayContinuationMatch>();
  for (const { start, end } of splitPathIntoStrokes(plannedTiles)) {
    const strokeTiles = plannedTiles.slice(start, end + 1);
    strokeTiles.forEach((tile, i) => {
      const entry = hwMap.get(tile);
      const match =
        entry && resolveHighwayTileContinuationMatch(strokeTiles, i, targetElevated, entry);
      matchByIndex.set(start + i, match);
      if (match) matchByTile.set(tile, match);
    });
  }
  return plannedTiles.map((tile, i) =>
    matchByIndex.has(i) ? matchByIndex.get(i) : matchByTile.get(tile),
  );
}

/**
 * 按路径下标收集高速规划中属于「同高程端点续接/共线重合」或「跨高程严格共线换级」的既有高速格匹配信息。
 */
export function collectHighwayContinuationMatches(
  state: CitySimState,
  plannedTiles: readonly number[],
  targetElevated: boolean,
): readonly (HighwayContinuationMatch | undefined)[] {
  if (plannedTiles.length === 0) return [];
  const hwMap = collectHighwayTileMeta(state);
  return buildHighwayContinuationMatches(plannedTiles, targetElevated, hwMap);
}

function collectAbsorbedCrossGradeSegmentsByTile(
  plannedTiles: readonly number[],
  targetElevated: boolean,
  continuationMatches: readonly (HighwayContinuationMatch | undefined)[],
): Map<number, Set<number>> {
  const absorbedByTile = new Map<number, Set<number>>();
  for (let i = 0; i < plannedTiles.length; i++) {
    const match = continuationMatches[i];
    if (!match || match.elevated === targetElevated) continue;
    const tile = plannedTiles[i] ?? -1;
    let segIds = absorbedByTile.get(tile);
    if (!segIds) {
      segIds = new Set<number>();
      absorbedByTile.set(tile, segIds);
    }
    for (const segId of match.matchedSegmentIds) {
      segIds.add(segId);
    }
  }
  return absorbedByTile;
}

function hasUnabsorbedSegmentInLayer(
  layer: HighwayLayerMeta | undefined,
  absorbedSegIds: ReadonlySet<number> | undefined,
): boolean {
  if (!layer) return false;
  if (!absorbedSegIds || absorbedSegIds.size === 0) return layer.segments.length > 0;
  return layer.segments.some((seg) => !absorbedSegIds.has(seg.segmentId));
}

function hasUnabsorbedHighwayAtTile(
  entry: HighwayTileLayerMeta | undefined,
  absorbedSegIds: ReadonlySet<number> | undefined,
): boolean {
  if (!entry) return false;
  return (
    hasUnabsorbedSegmentInLayer(entry.ground, absorbedSegIds) ||
    hasUnabsorbedSegmentInLayer(entry.elevated, absorbedSegIds)
  );
}

function findDiagonalHighwayCross(
  t: number,
  next: number,
  hwMap: Map<number, HighwayTileLayerMeta>,
  absorbedByTile: ReadonlyMap<number, ReadonlySet<number>>,
): number | undefined {
  const dx = (next & 255) - (t & 255);
  const dy = (next >> 8) - (t >> 8);
  if (Math.abs(dx) !== 1 || Math.abs(dy) !== 1) return undefined;
  const crossA = tileIndexOf((t & 255) + dx, t >> 8, SIM_MAP_SIZE);
  const crossB = tileIndexOf(t & 255, (t >> 8) + dy, SIM_MAP_SIZE);
  if (
    hasUnabsorbedHighwayAtTile(hwMap.get(crossA), absorbedByTile.get(crossA)) &&
    hasUnabsorbedHighwayAtTile(hwMap.get(crossB), absorbedByTile.get(crossB))
  ) {
    return Math.min(t, next, crossA, crossB);
  }
  return undefined;
}

function dedupeNearbyCenters(rawCenters: number[]): number[] {
  rawCenters.sort((a, b) => a - b);
  const deduped: number[] = [];
  for (const c of rawCenters) {
    const near = deduped.some((prev) => chebyshevTileDistance(prev, c) <= 3);
    if (!near) deduped.push(c);
  }
  return deduped;
}

function findNonContinuationDiagonalCross(
  plannedTiles: readonly number[],
  index: number,
  continuationMatches: readonly (HighwayContinuationMatch | undefined)[],
  hwMap: Map<number, HighwayTileLayerMeta>,
  absorbedByTile: ReadonlyMap<number, ReadonlySet<number>>,
): number | undefined {
  if (index + 1 >= plannedTiles.length) return undefined;
  if (continuationMatches[index] !== undefined || continuationMatches[index + 1] !== undefined) {
    return undefined;
  }
  return findDiagonalHighwayCross(
    plannedTiles[index] ?? -1,
    plannedTiles[index + 1] ?? -1,
    hwMap,
    absorbedByTile,
  );
}

function findHighwayCrossingCenters(
  plannedTiles: readonly number[],
  targetElevated: boolean,
  hwMap: Map<number, HighwayTileLayerMeta>,
  continuationMatches: readonly (HighwayContinuationMatch | undefined)[],
): number[] {
  const absorbedByTile = collectAbsorbedCrossGradeSegmentsByTile(
    plannedTiles,
    targetElevated,
    continuationMatches,
  );
  const rawCenters: number[] = [];
  for (let i = 0; i < plannedTiles.length; i++) {
    const t = plannedTiles[i] ?? -1;
    if (
      continuationMatches[i] === undefined &&
      hasUnabsorbedHighwayAtTile(hwMap.get(t), absorbedByTile.get(t))
    ) {
      rawCenters.push(t);
    }
    const diag = findNonContinuationDiagonalCross(
      plannedTiles,
      i,
      continuationMatches,
      hwMap,
      absorbedByTile,
    );
    if (diag !== undefined) rawCenters.push(diag);
  }
  return dedupeNearbyCenters(rawCenters);
}

function hasExistingInterchangeAt(state: CitySimState, centerTile: number): boolean {
  const cx = centerTile & 255;
  const cy = centerTile >> 8;
  for (const fac of state.facilities.values()) {
    if (fac.kind !== 'transport_facility' || fac.subtype !== 'interchange') continue;
    if (
      cx >= fac.anchorX &&
      cx < fac.anchorX + fac.width &&
      cy >= fac.anchorY &&
      cy < fac.anchorY + fac.depth
    ) {
      return true;
    }
  }
  return false;
}

function buildPlannedInterchangeItem(
  state: CitySimState,
  terrain: SimTerrainView,
  centerTile: number,
  template: InterchangeTemplateKind,
  config: BalanceConfig,
): PlannedInterchangeItem {
  const dim = template === 'cloverleaf' ? 7 : 5;
  const half = dim >> 1;
  const rect = {
    anchorX: (centerTile & 255) - half,
    anchorY: (centerTile >> 8) - half,
    width: dim,
    depth: dim,
  };
  const check = checkFlatFootprintAndBuildings(state, terrain, rect);
  const costCfg = config.money.transportInfra.interchange;
  return {
    template,
    status: check.valid ? 'valid' : 'invalid',
    ...(!check.valid ? { errorCode: 'INTERCHANGE_TERRAIN_INVALID' as const } : {}),
    centerTile,
    ...rect,
    buildCost: costCfg.buildCost,
    dailyMaintenance: costCfg.dailyMaintenance,
    durationSec: config.time.constructionSec.interchange,
    expropriatedBuildingIds: check.expropriatedBuildingIds,
  };
}

/**
 * 检测高速公路与另一条高速公路相交时自动匹配的立交模板（D12：喇叭型/苜蓿叶型）。
 */
export function detectAutoInterchanges(
  state: CitySimState,
  terrain: SimTerrainView,
  grade: RoadGrade,
  plannedTiles: readonly number[],
  options: {
    elevated?: boolean;
    template?: InterchangeTemplateKind;
    config?: BalanceConfig;
    continuationMatches?: readonly (HighwayContinuationMatch | undefined)[];
  } = {},
): PlannedInterchangeItem[] {
  if (grade !== 'highway' || plannedTiles.length === 0) return [];
  const hwMap = collectHighwayTileMeta(state);
  if (hwMap.size === 0) return [];

  const targetElevated = Boolean(options.elevated);
  const template: InterchangeTemplateKind = options.template ?? 'trumpet';
  const config = options.config ?? BALANCE_CONFIG_V1;
  const continuationMatches =
    options.continuationMatches ??
    buildHighwayContinuationMatches(plannedTiles, targetElevated, hwMap);
  const items: PlannedInterchangeItem[] = [];
  for (const centerTile of findHighwayCrossingCenters(
    plannedTiles,
    targetElevated,
    hwMap,
    continuationMatches,
  )) {
    if (hasExistingInterchangeAt(state, centerTile)) continue;
    items.push(buildPlannedInterchangeItem(state, terrain, centerTile, template, config));
  }
  return items;
}

/** 统计两个 256×256 格索引的切比雪夫距离（供外部测试与渲染复用）。 */
export function chebyshevTileDistance(tileA: number, tileB: number): number {
  if (tileA < 0 || tileB < 0 || tileA >= SIM_TILE_COUNT || tileB >= SIM_TILE_COUNT) return 256;
  return Math.max(Math.abs((tileA & 255) - (tileB & 255)), Math.abs((tileA >> 8) - (tileB >> 8)));
}
