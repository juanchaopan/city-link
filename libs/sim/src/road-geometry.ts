/**
 * 道路八方向纯整数吸附、地形/坡地/桥梁/跨线桥判定与单格造价公式。
 *
 * 全整数运算、无三角函数与平台依赖，客户端规划预览与服务端同步校验直接复用同一份逻辑。
 */

import type { RoadGrade, SyncBuilding } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { ceilDiv, clampInt, mulDivFloor } from './fixed-math';
import { ROAD_DIR8_BIT_BY_DELTA, ROAD_DIR8_DX, ROAD_DIR8_DY } from './road-graph';
import {
  getRoadSegmentTiles,
  OBJECT_STATUS_CODE,
  ROAD_GRADE_CODE,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { getRoadCostConfig } from './sync-costs';
import {
  getTileCorners,
  getTileShape,
  isCutAndFillSlope,
  isFlatTile,
  isInTerrainBounds,
  isLakeOrSeaAt,
  isRiverAt,
  isWaterAt,
  TILE_SHAPE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** tan(22.5°) × 1000 整数阈值，用于纯整数八方向扇区划分。 */
const OCTANT_TAN_MILLI = 414;
const OCTANT_SCALE = 1_000;

/** 地图格坐标点。 */
export interface GridPoint {
  readonly x: number;
  readonly y: number;
}

/** 单段八方向吸附结果。 */
export interface SnapDirectionResult {
  readonly startX: number;
  readonly startY: number;
  readonly endX: number;
  readonly endY: number;
  readonly dirX: -1 | 0 | 1;
  readonly dirY: -1 | 0 | 1;
  readonly steps: number;
  readonly tiles: number[];
}

/** 多段折线八方向吸附结果。 */
export interface SnappedPolylineResult {
  readonly segments: SnapDirectionResult[];
  readonly tiles: number[];
}

/** 单格道路所处地形/跨越类别（决定造价倍率与渲染表现）。 */
export type RoadTileTerrainKind = 'flat' | 'slope' | 'bridge' | 'overpass' | 'elevated_over';

/** 道路路径逐格校验失败原因码。 */
export type RoadPathErrorCode =
  | 'EMPTY_PATH'
  | 'OUT_OF_BOUNDS'
  | 'NON_CONTIGUOUS'
  | 'SADDLE_TILE'
  | 'WATER_LAKE_OR_SEA'
  | 'BRIDGE_TOO_LONG'
  | 'BRIDGE_ENDS_INVALID'
  | 'TURN_ON_SLOPE'
  | 'TURN_ON_BRIDGE';

/** 某格当前已有道路分层占位摘要。 */
export interface TileExistingRoadInfo {
  readonly hasGroundNormal: boolean;
  readonly groundNormalGrade?: 'two_lane' | 'four_lane';
  readonly groundNormalSegmentId?: number;
  readonly groundNormalDirMask?: number;
  readonly hasGroundHighway: boolean;
  readonly groundHighwaySegmentId?: number;
  readonly hasElevatedHighway: boolean;
  readonly elevatedHighwaySegmentId?: number;
}

/** 按格索引查询已有道路占位的只读函数。 */
export type RoadOccupancyLookup = (tileIndex: number) => TileExistingRoadInfo;

/** 逐格道路路径分类明细。 */
export interface ClassifiedRoadTile {
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
  readonly terrainKind: RoadTileTerrainKind;
  readonly cutSlope: boolean;
  readonly isBridge: boolean;
  readonly isOverpass: boolean;
  readonly isElevatedOver: boolean;
  readonly isTurn: boolean;
  readonly valid: boolean;
  readonly errorCode?: RoadPathErrorCode;
  readonly unitCost: number;
}

/** 路径中识别到的单段跨河桥区间。 */
export interface BridgeSpanInfo {
  readonly startIdx: number;
  readonly endIdx: number;
  readonly length: number;
  readonly valid: boolean;
  readonly errorCode?: 'BRIDGE_TOO_LONG' | 'BRIDGE_ENDS_INVALID';
}

/** `classifyRoadPath` 的输入参数。 */
export interface ClassifyRoadPathInput {
  readonly tiles: readonly number[];
  readonly grade: RoadGrade;
  readonly elevated: boolean;
  readonly terrain: SimTerrainView;
  readonly existingRoads?: RoadOccupancyLookup;
}

/** `classifyRoadPath` 的完整判定输出。 */
export interface ClassifiedRoadPath {
  readonly valid: boolean;
  readonly tiles: ClassifiedRoadTile[];
  readonly errorCodes: RoadPathErrorCode[];
  readonly bridgeSpans: BridgeSpanInfo[];
}

/** 空道路分层占位常量（供升级旧单价核算等无动态交叉场景复用）。 */
export const EMPTY_TILE_ROAD_INFO: TileExistingRoadInfo = {
  hasGroundNormal: false,
  hasGroundHighway: false,
  hasElevatedHighway: false,
};

interface MutableTileRoadInfo {
  hasGroundNormal: boolean;
  groundNormalGrade?: 'two_lane' | 'four_lane';
  groundNormalSegmentId?: number;
  groundNormalDirMask: number;
  hasGroundHighway: boolean;
  groundHighwaySegmentId?: number;
  hasElevatedHighway: boolean;
  elevatedHighwaySegmentId?: number;
}

/** 道路等级对应的解锁城市等级。 */
export function getRoadUnlockLevel(grade: RoadGrade): number {
  if (grade === 'two_lane') return 1;
  if (grade === 'four_lane') return 2;
  return 7;
}

/** 判断给定城市等级是否已解锁指定道路等级。 */
export function isRoadGradeUnlocked(cityLevel: number, grade: RoadGrade): boolean {
  return cityLevel >= getRoadUnlockLevel(grade);
}

/** 将道路等级与高架标志编码为工程记录 `fromLevel`/`toLevel` 整数（1..4）。 */
export function encodeRoadLevelCode(grade: RoadGrade, elevated: boolean): number {
  if (grade === 'two_lane') return 1;
  if (grade === 'four_lane') return 2;
  return elevated ? 4 : 3;
}

/** 从工程记录 `toLevel` 整数解码目标道路等级与高架标志；非道路编码返回 undefined。 */
export function decodeRoadLevelCode(
  levelCode: number,
): { readonly grade: RoadGrade; readonly elevated: boolean } | undefined {
  if (levelCode === 1) return { grade: 'two_lane', elevated: false };
  if (levelCode === 2) return { grade: 'four_lane', elevated: false };
  if (levelCode === 3) return { grade: 'highway', elevated: false };
  if (levelCode === 4) return { grade: 'highway', elevated: true };
  return undefined;
}

/** 查询道路单格地形类型对应的造价倍率（万分比整数）。 */
export function getRoadTileTerrainMultBps(
  tileTerrainKind: RoadTileTerrainKind,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const mults = config.money.terrainCostMultipliersBps;
  if (tileTerrainKind === 'slope') return mults.slope;
  if (tileTerrainKind === 'bridge' || tileTerrainKind === 'overpass') return mults.bridge;
  return mults.flat;
}

/**
 * 客户端预览与服务端校验共用的纯整数单格道路造价计算函数。
 *
 * - `flat` 与 `elevated_over` 按 1.0×（高架高速跨普通路不叠加桥倍率）；
 * - `slope` 按 1.5×；
 * - `bridge` 与 `overpass` 按 2.5×。
 */
export function computeRoadTileUnitCost(
  grade: RoadGrade,
  elevated: boolean,
  tileTerrainKind: RoadTileTerrainKind,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const effectiveElevated = grade === 'highway' && elevated;
  const baseCost = getRoadCostConfig(grade, effectiveElevated, config).buildCost;
  const multBps = getRoadTileTerrainMultBps(tileTerrainKind, config);
  return mulDivFloor(baseCost, multBps, BPS_SCALE);
}

/** 计算给定道路等级、高架标志与格数对应的标准基础工期（秒）。 */
export function computeRoadBaseDurationSec(
  grade: RoadGrade,
  elevated: boolean,
  tileCount: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const sec = config.time.constructionSec;
  if (grade === 'two_lane') return sec.twoLaneRoad;
  if (grade === 'four_lane') return sec.fourLaneRoad;
  const len = Math.max(1, tileCount);
  const chunks = ceilDiv(len, sec.linearInfraTilesPerChunk);
  const groundSec = Math.max(sec.linearInfraMinSec, chunks * sec.linearInfraSecPerChunk);
  return elevated ? groundSec + sec.elevatedExtraSec : groundSec;
}

function clampDiagonalSteps(
  startX: number,
  startY: number,
  dirX: -1 | 1,
  dirY: -1 | 1,
  desired: { steps: number; mapSize: number },
): number {
  const maxX = dirX > 0 ? desired.mapSize - 1 - startX : startX;
  const maxY = dirY > 0 ? desired.mapSize - 1 - startY : startY;
  return Math.max(0, Math.min(desired.steps, maxX, maxY));
}

function resolveSnapVector(
  sx: number,
  sy: number,
  dx: number,
  dy: number,
  mapSize: number,
): { dirX: -1 | 0 | 1; dirY: -1 | 0 | 1; steps: number } {
  const adx = Math.abs(dx);
  const ady = Math.abs(dy);
  if (ady * OCTANT_SCALE < adx * OCTANT_TAN_MILLI) {
    return { dirX: dx > 0 ? 1 : -1, dirY: 0, steps: adx };
  }
  if (adx * OCTANT_SCALE < ady * OCTANT_TAN_MILLI) {
    return { dirX: 0, dirY: dy > 0 ? 1 : -1, steps: ady };
  }
  const dirX: -1 | 1 = dx > 0 ? 1 : -1;
  const dirY: -1 | 1 = dy > 0 ? 1 : -1;
  const projected = (adx + ady) >> 1;
  return {
    dirX,
    dirY,
    steps: clampDiagonalSteps(sx, sy, dirX, dirY, { steps: projected, mapSize }),
  };
}

/**
 * 纯整数八方向吸附：将起点到终点吸附至 E/NE/N/NW/W/SW/S/SE 之一并生成连续格序列。
 *
 * 起止坐标自动夹紧到 `[0, mapSize - 1]`，零浮点三角函数调用。
 */
export function snapToEightDirections(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  mapSize = SIM_MAP_SIZE,
): SnapDirectionResult {
  const maxCoord = mapSize - 1;
  const sx = clampInt(Math.round(startX), 0, maxCoord);
  const sy = clampInt(Math.round(startY), 0, maxCoord);
  const ex = clampInt(Math.round(endX), 0, maxCoord);
  const ey = clampInt(Math.round(endY), 0, maxCoord);
  const dx = ex - sx;
  const dy = ey - sy;

  if (dx === 0 && dy === 0) {
    return {
      startX: sx,
      startY: sy,
      endX: sx,
      endY: sy,
      dirX: 0,
      dirY: 0,
      steps: 0,
      tiles: [tileIndexOf(sx, sy, mapSize)],
    };
  }

  const { dirX, dirY, steps } = resolveSnapVector(sx, sy, dx, dy, mapSize);
  const tiles: number[] = [];
  for (let i = 0; i <= steps; i++) {
    tiles.push(tileIndexOf(sx + dirX * i, sy + dirY * i, mapSize));
  }
  return {
    startX: sx,
    startY: sy,
    endX: sx + dirX * steps,
    endY: sy + dirY * steps,
    dirX,
    dirY,
    steps,
    tiles,
  };
}

/** 将多段已吸附格序列按折线顺序拼接为连续格数组（自动去除相邻段首尾重复交点）。 */
export function concatRoadSegments(segments: readonly (readonly number[])[]): number[] {
  const tiles: number[] = [];
  for (const seg of segments) {
    for (const tile of seg) {
      if (tiles.length > 0 && tiles[tiles.length - 1] === tile) continue;
      tiles.push(tile);
    }
  }
  return tiles;
}

/** 按折线控制点依次执行八方向吸附并输出各分段与合并后的连续格序列。 */
export function buildSnappedPolyline(
  waypoints: readonly GridPoint[],
  mapSize = SIM_MAP_SIZE,
): SnappedPolylineResult {
  if (waypoints.length === 0) {
    return { segments: [], tiles: [] };
  }
  const first = waypoints[0];
  if (!first) return { segments: [], tiles: [] };
  if (waypoints.length === 1) {
    const single = snapToEightDirections(first.x, first.y, first.x, first.y, mapSize);
    return { segments: [single], tiles: [...single.tiles] };
  }

  const segments: SnapDirectionResult[] = [];
  let curX = first.x;
  let curY = first.y;
  for (let i = 1; i < waypoints.length; i++) {
    const wp = waypoints[i];
    if (!wp) continue;
    const seg = snapToEightDirections(curX, curY, wp.x, wp.y, mapSize);
    segments.push(seg);
    curX = seg.endX;
    curY = seg.endY;
  }
  return {
    segments,
    tiles: concatRoadSegments(segments.map((s) => s.tiles)),
  };
}

/** 计算相邻两格的 8 方向位掩码；非相邻或同格返回 0。 */
export function getAdjacentDir8Bit(fromTile: number, toTile: number): number {
  const dx = (toTile & 255) - (fromTile & 255);
  const dy = (toTile >> 8) - (fromTile >> 8);
  if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0)) return 0;
  return ROAD_DIR8_BIT_BY_DELTA[(dy + 1) * 3 + (dx + 1)] ?? 0;
}

function getTileDirMaskAtIndex(tiles: ArrayLike<number>, index: number): number {
  const tile = tiles[index];
  if (tile === undefined) return 0;
  let mask = 0;
  if (index > 0) mask |= getAdjacentDir8Bit(tile, tiles[index - 1] ?? tile);
  if (index + 1 < tiles.length) mask |= getAdjacentDir8Bit(tile, tiles[index + 1] ?? tile);
  return mask;
}

/** 判断向量 `(dx, dy)` 是否与既有 8 方向邻接位掩码中的至少一个方向共线（空掩码视为单格无方向，任意方向共线）。 */
export function isStepCollinearWithDirMask(dx: number, dy: number, dirMask: number): boolean {
  if (dirMask === 0) return true;
  for (let d = 0; d < 8; d++) {
    if ((dirMask & (1 << d)) === 0) continue;
    const edx = ROAD_DIR8_DX[d] ?? 0;
    const edy = ROAD_DIR8_DY[d] ?? 0;
    if (edx * dy - edy * dx === 0) return true;
  }
  return false;
}

function isPlanNeighborCollinearWithDirMask(
  tiles: readonly number[],
  curTile: number,
  neighborIndex: number,
  existingDirMask: number,
): boolean {
  if (neighborIndex < 0 || neighborIndex >= tiles.length) return true;
  const other = tiles[neighborIndex] ?? curTile;
  const dx = (other & 255) - (curTile & 255);
  const dy = (other >> 8) - (curTile >> 8);
  return isStepCollinearWithDirMask(dx, dy, existingDirMask);
}

/** 判断规划路径在 `index` 处的前后邻接方向是否均与既有 8 方向邻接位掩码共线。 */
export function isPlanTileCollinearWithDirMask(
  tiles: readonly number[],
  index: number,
  existingDirMask: number,
): boolean {
  if (tiles.length <= 1) return true;
  const cur = tiles[index] ?? 0;
  return (
    isPlanNeighborCollinearWithDirMask(tiles, cur, index - 1, existingDirMask) &&
    isPlanNeighborCollinearWithDirMask(tiles, cur, index + 1, existingDirMask)
  );
}

function matchesPlanTileCollinearWithDirMask(
  planTiles: readonly number[],
  sharedTile: number,
  segMask: number,
  isPlanIndexEligible?: (index: number) => boolean,
): boolean {
  for (let i = 0; i < planTiles.length; i++) {
    if (planTiles[i] !== sharedTile) continue;
    if (isPlanIndexEligible && !isPlanIndexEligible(i)) continue;
    if (isPlanTileCollinearWithDirMask(planTiles, i, segMask)) return true;
  }
  return false;
}

/** 统计既有路段与规划命中格集合之间的去重共享格数（封顶为 2，仅区分 0 / 1 / ≥2）、首个共享格与是否包含换级格。 */
export function summarizeSegmentTileOverlap(
  segTiles: Iterable<number>,
  isTileMatched: (tile: number) => boolean,
  gradeChangedTiles: ReadonlySet<number>,
): { readonly sharedCount: number; readonly firstShared: number; readonly hasChange: boolean } {
  let sharedCount = 0;
  let firstShared = -1;
  let hasChange = false;
  for (const tile of segTiles) {
    if (!isTileMatched(tile)) continue;
    if (gradeChangedTiles.has(tile)) hasChange = true;
    if (firstShared === -1) {
      firstShared = tile;
      sharedCount = 1;
    } else if (tile !== firstShared) {
      sharedCount = 2;
    }
  }
  return { sharedCount, firstShared, hasChange };
}

/**
 * 判断既有路段在 `sharedTile` 处是否与规划路径共线：
 * 逐一比对既有路段与规划路径每次访问 `sharedTile` 时的局部邻接方向，避免闭合/回访折线混并首尾方向或漏判。
 */
export function isSegmentCollinearWithPlanAtTile(
  segTiles: ArrayLike<number>,
  planTiles: readonly number[],
  sharedTile: number,
  isPlanIndexEligible?: (index: number) => boolean,
): boolean {
  for (let s = 0; s < segTiles.length; s++) {
    if (segTiles[s] !== sharedTile) continue;
    const segMask = getTileDirMaskAtIndex(segTiles, s);
    if (matchesPlanTileCollinearWithDirMask(planTiles, sharedTile, segMask, isPlanIndexEligible)) {
      return true;
    }
  }
  return false;
}

/**
 * 判断高速路径在 `index` 处是否属于同高程既有高速的续接或共线重合格：
 * 单格规划、端点对端点续接（允许 90°/45° 拐弯）或前后邻接方向与既有同高程位掩码共线。
 * 走到这一格又原路返回的，这一格也是端点。
 */
export function isSameElevationHighwayContinuationAtTile(
  tiles: readonly number[],
  index: number,
  hasExistingEndpoint: boolean,
  existingDirMask: number,
): boolean {
  if (tiles.length <= 1) return true;
  const isPlanEndpoint =
    index === 0 || index === tiles.length - 1 || tiles[index - 1] === tiles[index + 1];
  if (isPlanEndpoint && hasExistingEndpoint) return true;
  return isPlanTileCollinearWithDirMask(tiles, index, existingDirMask);
}

function getOrCreateTileOccupancy(
  map: Map<number, MutableTileRoadInfo>,
  tile: number,
): MutableTileRoadInfo {
  let info = map.get(tile);
  if (!info) {
    info = {
      hasGroundNormal: false,
      groundNormalDirMask: 0,
      hasGroundHighway: false,
      hasElevatedHighway: false,
    };
    map.set(tile, info);
  }
  return info;
}

function recordTileOccupancy(
  map: Map<number, MutableTileRoadInfo>,
  tile: number,
  seg: { id: number; grade: RoadGrade; elevated: boolean },
): MutableTileRoadInfo {
  const info = getOrCreateTileOccupancy(map, tile);
  if (seg.grade === 'highway') {
    if (seg.elevated) {
      info.hasElevatedHighway = true;
      info.elevatedHighwaySegmentId = seg.id;
    } else {
      info.hasGroundHighway = true;
      info.groundHighwaySegmentId = seg.id;
    }
    return info;
  }
  info.hasGroundNormal = true;
  info.groundNormalSegmentId = seg.id;
  if (info.groundNormalGrade !== 'four_lane') {
    info.groundNormalGrade = seg.grade;
  }
  return info;
}

function recordSegmentTilesOccupancy(
  map: Map<number, MutableTileRoadInfo>,
  tiles: ArrayLike<number>,
  seg: { id: number; grade: RoadGrade; elevated: boolean },
): void {
  const isNormal = seg.grade !== 'highway';
  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i] ?? 0;
    const info = recordTileOccupancy(map, tile, seg);
    if (isNormal && i + 1 < tiles.length) {
      const next = tiles[i + 1] ?? 0;
      const ab = getAdjacentDir8Bit(tile, next);
      const ba = getAdjacentDir8Bit(next, tile);
      if (ab !== 0) {
        info.groundNormalDirMask |= ab;
        getOrCreateTileOccupancy(map, next).groundNormalDirMask |= ba;
      }
    }
  }
}

/** 从 `CitySimState` 列式道路存储构造已有道路分层占位查询器。 */
export function createRoadOccupancyFromState(state: CitySimState): RoadOccupancyLookup {
  const map = new Map<number, MutableTileRoadInfo>();
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const id = roads.id[slot] ?? 0;
    const gradeCode = roads.grade[slot] ?? 0;
    const grade: RoadGrade =
      gradeCode === ROAD_GRADE_CODE.TWO_LANE
        ? 'two_lane'
        : gradeCode === ROAD_GRADE_CODE.FOUR_LANE
          ? 'four_lane'
          : 'highway';
    const elevated = (roads.elevated[slot] ?? 0) !== 0;
    recordSegmentTilesOccupancy(map, getRoadSegmentTiles(state, slot), { id, grade, elevated });
  }
  return (tileIndex: number) => map.get(tileIndex) ?? EMPTY_TILE_ROAD_INFO;
}

function isFlatLandAt(terrain: SimTerrainView, tileIdx: number): boolean {
  if (tileIdx < 0 || tileIdx >= terrain.surface.length) return false;
  if (isWaterAt(terrain, tileIdx)) return false;
  const x = tileXOf(tileIdx, terrain.size);
  const y = tileYOf(tileIdx, terrain.size);
  return isFlatTile(terrain, x, y);
}

function validateBridgeEnds(
  tiles: readonly number[],
  startIdx: number,
  endIdx: number,
  terrain: SimTerrainView,
): boolean {
  if (startIdx <= 0 || endIdx >= tiles.length - 1) return false;
  const beforeTile = tiles[startIdx - 1] ?? -1;
  const afterTile = tiles[endIdx + 1] ?? -1;
  if (!isFlatLandAt(terrain, beforeTile) || !isFlatLandAt(terrain, afterTile)) return false;
  const hStart = getTileCorners(
    terrain,
    tileXOf(beforeTile, terrain.size),
    tileYOf(beforeTile, terrain.size),
  ).minHeight;
  const hEnd = getTileCorners(
    terrain,
    tileXOf(afterTile, terrain.size),
    tileYOf(afterTile, terrain.size),
  ).minHeight;
  return hStart === hEnd;
}

function evaluateBridgeSpanError(
  tiles: readonly number[],
  startIdx: number,
  endIdx: number,
  terrain: SimTerrainView,
  maxBridgeSpan: number,
): 'BRIDGE_TOO_LONG' | 'BRIDGE_ENDS_INVALID' | undefined {
  if (endIdx - startIdx + 1 > maxBridgeSpan) return 'BRIDGE_TOO_LONG';
  return validateBridgeEnds(tiles, startIdx, endIdx, terrain) ? undefined : 'BRIDGE_ENDS_INVALID';
}

function detectBridgeSpans(
  tiles: readonly number[],
  terrain: SimTerrainView,
  maxBridgeSpan: number,
): { spans: BridgeSpanInfo[]; tileErrors: Map<number, 'BRIDGE_TOO_LONG' | 'BRIDGE_ENDS_INVALID'> } {
  const spans: BridgeSpanInfo[] = [];
  const tileErrors = new Map<number, 'BRIDGE_TOO_LONG' | 'BRIDGE_ENDS_INVALID'>();
  let i = 0;
  while (i < tiles.length) {
    if (!isRiverAt(terrain, tiles[i] ?? -1)) {
      i += 1;
      continue;
    }
    const startIdx = i;
    while (i + 1 < tiles.length && isRiverAt(terrain, tiles[i + 1] ?? -1)) {
      i += 1;
    }
    const endIdx = i;
    const errorCode = evaluateBridgeSpanError(tiles, startIdx, endIdx, terrain, maxBridgeSpan);
    spans.push({
      startIdx,
      endIdx,
      length: endIdx - startIdx + 1,
      valid: errorCode === undefined,
      errorCode,
    });
    if (errorCode !== undefined) {
      for (let k = startIdx; k <= endIdx; k++) tileErrors.set(k, errorCode);
    }
    i += 1;
  }
  return { spans, tileErrors };
}

interface StepGeometry {
  readonly x: number;
  readonly y: number;
  readonly inBounds: boolean;
  readonly contiguous: boolean;
  readonly isTurn: boolean;
  readonly dirX: number;
  readonly dirY: number;
  readonly hasDir: boolean;
}

function computeIncomingStep(
  tiles: readonly number[],
  index: number,
  coord: { x: number; y: number; size: number },
): { hasIn: boolean; dx: number; dy: number; contiguous: boolean } {
  if (index <= 0) return { hasIn: false, dx: 0, dy: 0, contiguous: true };
  const prev = tiles[index - 1] ?? -1;
  const dx = coord.x - tileXOf(prev, coord.size);
  const dy = coord.y - tileYOf(prev, coord.size);
  const contiguous = Math.abs(dx) <= 1 && Math.abs(dy) <= 1 && (dx !== 0 || dy !== 0);
  return { hasIn: true, dx, dy, contiguous };
}

function computeOutgoingStep(
  tiles: readonly number[],
  index: number,
  coord: { x: number; y: number; size: number },
): { hasOut: boolean; dx: number; dy: number } {
  if (index + 1 >= tiles.length) return { hasOut: false, dx: 0, dy: 0 };
  const next = tiles[index + 1] ?? -1;
  return {
    hasOut: true,
    dx: tileXOf(next, coord.size) - coord.x,
    dy: tileYOf(next, coord.size) - coord.y,
  };
}

const OUT_OF_BOUNDS_STEP: StepGeometry = {
  x: -1,
  y: -1,
  inBounds: false,
  contiguous: false,
  isTurn: false,
  dirX: 0,
  dirY: 0,
  hasDir: false,
};

function isTurnStep(
  incoming: { hasIn: boolean; dx: number; dy: number },
  outgoing: { hasOut: boolean; dx: number; dy: number },
): boolean {
  if (!incoming.hasIn || !outgoing.hasOut) return false;
  return incoming.dx !== outgoing.dx || incoming.dy !== outgoing.dy;
}

function computeStepGeometry(tiles: readonly number[], index: number, size: number): StepGeometry {
  const tile = tiles[index] ?? -1;
  if (!Number.isSafeInteger(tile) || tile < 0 || tile >= size * size) {
    return OUT_OF_BOUNDS_STEP;
  }
  const x = tileXOf(tile, size);
  const y = tileYOf(tile, size);
  const incoming = computeIncomingStep(tiles, index, { x, y, size });
  const outgoing = computeOutgoingStep(tiles, index, { x, y, size });
  return {
    x,
    y,
    inBounds: true,
    contiguous: incoming.contiguous,
    isTurn: isTurnStep(incoming, outgoing),
    dirX: incoming.hasIn ? incoming.dx : outgoing.dx,
    dirY: incoming.hasIn ? incoming.dy : outgoing.dy,
    hasDir: incoming.hasIn || outgoing.hasOut,
  };
}

interface CrossingEval {
  readonly terrainKind: RoadTileTerrainKind;
  readonly isOverpass: boolean;
  readonly isElevatedOver: boolean;
}

function applyCrossingOverlay(
  baseKind: RoadTileTerrainKind,
  grade: RoadGrade,
  elevated: boolean,
  existing: TileExistingRoadInfo,
): CrossingEval {
  if (grade !== 'highway' && existing.hasGroundHighway) {
    return { terrainKind: 'overpass', isOverpass: true, isElevatedOver: false };
  }
  if (grade === 'highway' && !elevated && existing.hasGroundNormal) {
    return { terrainKind: 'overpass', isOverpass: true, isElevatedOver: false };
  }
  if (grade === 'highway' && elevated && existing.hasGroundNormal) {
    return {
      terrainKind: baseKind === 'flat' ? 'elevated_over' : baseKind,
      isOverpass: false,
      isElevatedOver: true,
    };
  }
  return { terrainKind: baseKind, isOverpass: false, isElevatedOver: false };
}

/** 结合基础地形类别与既有路网占位，解析指定道路规格的权威单格地形类别。 */
export function resolveRoadTileTerrainKind(
  baseKind: 'flat' | 'slope' | 'bridge',
  grade: RoadGrade,
  elevated: boolean,
  existing: TileExistingRoadInfo,
): RoadTileTerrainKind {
  const effectiveElevated = grade === 'highway' && elevated;
  return applyCrossingOverlay(baseKind, grade, effectiveElevated, existing).terrainKind;
}

function hasNonCollinearExistingNormalDir(
  dirMask: number | undefined,
  dirX: number,
  dirY: number,
): boolean {
  if (!dirMask) return false;
  for (let d = 0; d < 8; d++) {
    if ((dirMask & (1 << d)) === 0) continue;
    const edx = ROAD_DIR8_DX[d] ?? 0;
    const edy = ROAD_DIR8_DY[d] ?? 0;
    if (edx * dirY - edy * dirX !== 0) return true;
  }
  return false;
}

interface TileEvalContext {
  readonly tile: number;
  readonly step: StepGeometry;
  readonly bridgeError: 'BRIDGE_TOO_LONG' | 'BRIDGE_ENDS_INVALID' | undefined;
  readonly input: ClassifyRoadPathInput;
  readonly config: BalanceConfig;
}

function classifySingleRoadTile(ctx: TileEvalContext): ClassifiedRoadTile {
  const { tile, step, bridgeError, input, config } = ctx;
  const elevated = input.grade === 'highway' && input.elevated;
  const existing = input.existingRoads?.(tile) ?? EMPTY_TILE_ROAD_INFO;

  const costSpec = { grade: input.grade, elevated, config };
  if (!step.inBounds || !isInTerrainBounds(input.terrain, step.x, step.y)) {
    return makeErrorTile(tile, step, 'OUT_OF_BOUNDS', costSpec);
  }
  if (!step.contiguous) {
    return makeErrorTile(tile, step, 'NON_CONTIGUOUS', costSpec);
  }
  if (isLakeOrSeaAt(input.terrain, tile)) {
    return makeErrorTile(tile, step, 'WATER_LAKE_OR_SEA', costSpec);
  }
  if (isRiverAt(input.terrain, tile)) {
    const err: RoadPathErrorCode | undefined = step.isTurn ? 'TURN_ON_BRIDGE' : bridgeError;
    const cross = applyCrossingOverlay('bridge', input.grade, elevated, existing);
    return buildClassifiedTile(tile, step, {
      terrainKind: cross.terrainKind,
      cutSlope: false,
      isBridge: true,
      isOverpass: cross.isOverpass,
      isElevatedOver: cross.isElevatedOver,
      errorCode: err,
      unitCost: computeRoadTileUnitCost(input.grade, elevated, cross.terrainKind, config),
    });
  }
  return classifyLandRoadTile(tile, step, { input, elevated, existing, config });
}

function hasSlopeTurnViolation(
  isSlope: boolean,
  step: StepGeometry,
  grade: RoadGrade,
  existing: TileExistingRoadInfo,
): boolean {
  if (!isSlope) return false;
  if (step.isTurn) return true;
  if (grade === 'highway' || !step.hasDir) return false;
  return hasNonCollinearExistingNormalDir(existing.groundNormalDirMask, step.dirX, step.dirY);
}

function classifyLandRoadTile(
  tile: number,
  step: StepGeometry,
  ctx: {
    input: ClassifyRoadPathInput;
    elevated: boolean;
    existing: TileExistingRoadInfo;
    config: BalanceConfig;
  },
): ClassifiedRoadTile {
  const { input, elevated, existing, config } = ctx;
  const shape = getTileShape(input.terrain, step.x, step.y);
  if (shape === TILE_SHAPE.SADDLE) {
    return makeErrorTile(tile, step, 'SADDLE_TILE', { grade: input.grade, elevated, config });
  }
  const isSlope = shape === TILE_SHAPE.RAMP || shape === TILE_SHAPE.CORNER;
  const err: RoadPathErrorCode | undefined = hasSlopeTurnViolation(
    isSlope,
    step,
    input.grade,
    existing,
  )
    ? 'TURN_ON_SLOPE'
    : undefined;
  const cutSlope =
    isSlope &&
    step.hasDir &&
    isCutAndFillSlope(input.terrain, step.x, step.y, step.dirX, step.dirY);
  const baseKind: RoadTileTerrainKind = isSlope ? 'slope' : 'flat';
  const cross = applyCrossingOverlay(baseKind, input.grade, elevated, existing);
  return buildClassifiedTile(tile, step, {
    terrainKind: cross.terrainKind,
    cutSlope,
    isBridge: false,
    isOverpass: cross.isOverpass,
    isElevatedOver: cross.isElevatedOver,
    errorCode: err,
    unitCost: computeRoadTileUnitCost(input.grade, elevated, cross.terrainKind, config),
  });
}

function makeErrorTile(
  tile: number,
  step: StepGeometry,
  errorCode: RoadPathErrorCode,
  spec: { grade: RoadGrade; elevated: boolean; config: BalanceConfig },
): ClassifiedRoadTile {
  return buildClassifiedTile(tile, step, {
    terrainKind: 'flat',
    cutSlope: false,
    isBridge: false,
    isOverpass: false,
    isElevatedOver: false,
    errorCode,
    unitCost: computeRoadTileUnitCost(spec.grade, spec.elevated, 'flat', spec.config),
  });
}

function buildClassifiedTile(
  tileIndex: number,
  step: StepGeometry,
  fields: {
    terrainKind: RoadTileTerrainKind;
    cutSlope: boolean;
    isBridge: boolean;
    isOverpass: boolean;
    isElevatedOver: boolean;
    errorCode?: RoadPathErrorCode;
    unitCost: number;
  },
): ClassifiedRoadTile {
  return {
    tileIndex,
    x: step.x,
    y: step.y,
    terrainKind: fields.terrainKind,
    cutSlope: fields.cutSlope,
    isBridge: fields.isBridge,
    isOverpass: fields.isOverpass,
    isElevatedOver: fields.isElevatedOver,
    isTurn: step.isTurn,
    valid: fields.errorCode === undefined,
    ...(fields.errorCode !== undefined ? { errorCode: fields.errorCode } : {}),
    unitCost: fields.unitCost,
  };
}

/**
 * 对一条连续道路格序列执行逐格地形、坡地转向、过河成桥与跨线桥校验。
 */
export function classifyRoadPath(
  input: ClassifyRoadPathInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ClassifiedRoadPath {
  const { tiles, terrain } = input;
  if (tiles.length === 0) {
    return { valid: false, tiles: [], errorCodes: ['EMPTY_PATH'], bridgeSpans: [] };
  }

  const { spans, tileErrors } = detectBridgeSpans(tiles, terrain, config.map.terrain.maxBridgeSpan);
  const classified: ClassifiedRoadTile[] = [];
  const errorSet = new Set<RoadPathErrorCode>();

  for (let i = 0; i < tiles.length; i++) {
    const tile = tiles[i] ?? -1;
    const step = computeStepGeometry(tiles, i, terrain.size);
    const result = classifySingleRoadTile({
      tile,
      step,
      bridgeError: tileErrors.get(i),
      input,
      config,
    });
    classified.push(result);
    if (result.errorCode !== undefined) {
      errorSet.add(result.errorCode);
    }
  }

  return {
    valid: errorSet.size === 0,
    tiles: classified,
    errorCodes: Array.from(errorSet),
    bridgeSpans: spans,
  };
}

function isOperationalNormalRoadSlot(state: CitySimState, slot: number): boolean {
  const { roads } = state;
  if ((roads.grade[slot] ?? 0) === ROAD_GRADE_CODE.HIGHWAY || (roads.elevated[slot] ?? 0) !== 0) {
    return false;
  }
  const status = roads.status[slot] ?? 0;
  return (
    status === OBJECT_STATUS_CODE.ACTIVE ||
    status === OBJECT_STATUS_CODE.UPGRADING ||
    status === OBJECT_STATUS_CODE.DEMOLISHING
  );
}

/** 收集当前全部可提供贴路门面的生效普通道路（两车道/四车道）格位图。 */
export function collectOperationalNormalRoadTiles(
  state: CitySimState,
  excludedRoadIds?: ReadonlySet<number>,
): Uint8Array {
  const mask = new Uint8Array(SIM_TILE_COUNT);
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    const id = roads.id[slot] ?? 0;
    if (excludedRoadIds?.has(id) || !isOperationalNormalRoadSlot(state, slot)) continue;
    for (const tile of getRoadSegmentTiles(state, slot)) {
      mask[tile] = 1;
    }
  }
  return mask;
}

function hasMaskHitInHorizontalEdge(
  y: number,
  startX: number,
  width: number,
  mask: Uint8Array,
  mapSize: number,
): boolean {
  if (y < 0 || y >= mapSize) return false;
  const row = y * mapSize;
  for (let dx = 0; dx < width; dx++) {
    if ((mask[row + startX + dx] ?? 0) !== 0) return true;
  }
  return false;
}

function hasMaskHitInVerticalEdge(
  x: number,
  startY: number,
  depth: number,
  mask: Uint8Array,
  mapSize: number,
): boolean {
  if (x < 0 || x >= mapSize) return false;
  for (let dy = 0; dy < depth; dy++) {
    if ((mask[(startY + dy) * mapSize + x] ?? 0) !== 0) return true;
  }
  return false;
}

/** 判断矩形占地四边（4-邻接共边）是否贴临至少一格有效普通路。 */
export function hasNormalRoadAdjacentToRect(
  rect: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly width: number;
    readonly depth: number;
  },
  normalRoadMask: Uint8Array,
  mapSize = SIM_MAP_SIZE,
): boolean {
  const { anchorX, anchorY, width, depth } = rect;
  return (
    hasMaskHitInHorizontalEdge(anchorY - 1, anchorX, width, normalRoadMask, mapSize) ||
    hasMaskHitInHorizontalEdge(anchorY + depth, anchorX, width, normalRoadMask, mapSize) ||
    hasMaskHitInVerticalEdge(anchorX - 1, anchorY, depth, normalRoadMask, mapSize) ||
    hasMaskHitInVerticalEdge(anchorX + width, anchorY, depth, normalRoadMask, mapSize)
  );
}

/** 统计单栋建筑的全部居民人数总和。 */
export function countBuildingPopulation(building: SyncBuilding): number {
  const r = building.residentsByEdu;
  return r[0] + r[1] + r[2] + r[3];
}
