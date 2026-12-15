/**
 * 分区画刷预览/执行/10 秒撤销、推土机拆“分区 + 楼”与空分区格 E12 诊断。
 *
 * 严格纯整数运算与确定性遍历，不读取系统时钟，所有时间戳由调用方传入。
 */

import type {
  BuildingType,
  DensityTier,
  ObjectStatus,
  SyncBuilding,
  SyncConstruction,
  ZonePatch,
  ZoneType,
} from '@city-link/protocol';
import { ensureUtilitiesFresh } from './city-utilities-env';
import {
  decodeDensityTier,
  decodeZoneType,
  encodeDensityTier,
  encodeZoneType,
} from './codec-sections';
import type { JobAssignmentRow } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';
import { collectOperationalNormalRoadTiles, countBuildingPopulation } from './road-geometry';
import type { TileRectInput } from './road-planner';
import {
  collectBuildingJobAssignmentsSnapshot,
  getZoneBrushDepth,
  restoreBuildingUndoSnapshots,
} from './sim-helpers';
import type { BrushZoneType } from './sim-helpers';
import {
  allocateObjectId,
  buildDeltaZonePatches,
  getRoadSegmentTiles,
  isTileReservedByPendingUpgrade,
  isZoneForestPaid,
  markBuildingDerivedDirty,
  removeBuilding,
  removeConstruction,
  setZoneForestPaid,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  syncZonePatchesFromGrids,
  upsertConstruction,
} from './sim-state';
import type { CitySimState } from './sim-state';
import { getZoneTileBuildCost } from './sync-costs';
import {
  hasForestAt,
  isSaddleTile,
  isSlopeTile,
  isWaterAt,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';

export { getZoneBrushDepth } from './sim-helpers';
export type { BrushZoneType } from './sim-helpers';

/** 单格分区画刷变更分类。 */
export type ZoneTileBrushAction =
  'new' | 'unchanged' | 'upgrade_density' | 'downgrade_density' | 'rezone';

/** 分区画刷输入参数。 */
export interface ZoneBrushInput {
  readonly zone: BrushZoneType;
  /** 农业不分密度，传入时统一归一化为 `'low'`。 */
  readonly densityCap?: DensityTier;
  readonly rect: TileRectInput;
}

/** 分区预览中单个有效格的明细。 */
export interface PreviewZoneTile {
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
  readonly action: ZoneTileBrushAction;
  readonly zoneCost: number;
  readonly needsForestPrepay: boolean;
  readonly isGentleSlope: boolean;
  readonly unbuildableSlope: boolean;
}

/** 换类分区触发征收的单栋异类建筑摘要。 */
export interface ExpropriatedBuildingSummary {
  readonly id: number;
  readonly type: BuildingType;
  readonly category: string;
  readonly affectedCount: number;
}

/** 分区画刷只读预览结果。 */
export interface ZoneBrushPreview {
  readonly zone: BrushZoneType;
  readonly densityCap: DensityTier;
  readonly brushDepth: number;
  readonly requiredLevel: number;
  readonly unlocked: boolean;
  readonly valid: boolean;
  readonly canAfford: boolean;
  readonly canConfirm: boolean;
  readonly tiles: readonly PreviewZoneTile[];
  readonly tileIndices: readonly number[];
  /** 非农业分区上不可长楼的缓坡格（农业缓坡允许长楼，故农业时为空）。 */
  readonly slopeTiles: readonly number[];
  /** 选区内全部缓坡格（含农业允许长楼的缓坡）。 */
  readonly gentleSlopeTiles: readonly number[];
  readonly excludedWaterTiles: readonly number[];
  readonly excludedSaddleTiles: readonly number[];
  readonly forestPrepayTiles: readonly number[];
  readonly changedTileCount: number;
  readonly hasDowngradeNoRefund: boolean;
  readonly expropriatedBuildings: readonly ExpropriatedBuildingSummary[];
  readonly expropriatedBuildingIds: readonly number[];
  readonly expropriatedBuildingCount: number;
  readonly expropriatedAffectedCount: number;
  readonly zoneCost: number;
  readonly forestCost: number;
  readonly totalCost: number;
  readonly shortfall: number;
}

/** 单格分区撤销快照。 */
export interface ZoneTileUndoSnapshot {
  readonly tileIndex: number;
  readonly prevZoneCode: number;
  readonly prevDensityCode: number;
  readonly prevPaidForest: boolean;
}

/** 单栋建筑状态撤销快照。 */
export interface ZoneBuildingUndoSnapshot {
  readonly id: number;
  readonly previousStatus: ObjectStatus;
  readonly previousStatusSince: number;
  readonly previousResidentsByEdu?: [number, number, number, number];
  readonly previousJobsByStars?: [number, number, number, number];
  readonly previousJobAssignments?: JobAssignmentRow[];
}

/** 分区画刷 10 秒撤销句柄。 */
export interface ZoneUndoHandle {
  readonly batchId: number;
  readonly undoConstructionId?: number;
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly tileSnapshots: readonly ZoneTileUndoSnapshot[];
  readonly buildingSnapshots: readonly ZoneBuildingUndoSnapshot[];
  /** 划区确认前已落在受影响格位上的建筑 ID 升序列表（用于区分撤销期内新长出的建筑）。 */
  readonly preExistingBuildingIds: readonly number[];
  undone: boolean;
}

/** 分区操作同步增量。 */
export interface ZoneSyncDelta {
  readonly moneyDelta: number;
  readonly expenseReported: number;
  readonly zonePatches: ZonePatch[];
  readonly buildingsUpsert: SyncBuilding[];
  readonly buildingsRemove: number[];
  readonly constructionsUpsert: SyncConstruction[];
  readonly cancelledConstructionIds: number[];
}

/** 分区操作失败结果。 */
export interface ZoneActionFailure {
  readonly ok: false;
  readonly errorCode:
    | 'LEVEL_LOCKED'
    | 'NO_CHANGES'
    | 'INSUFFICIENT_FUNDS'
    | 'UNDO_EXPIRED'
    | 'UNDO_NOT_APPLICABLE'
    | 'NO_TARGETS';
  readonly requiredLevel?: number;
  readonly requiredMoney?: number;
  readonly shortfall?: number;
}

/** 分区画刷提交成功结果。 */
export interface ApplyZoneBrushSuccess {
  readonly ok: true;
  readonly preview: ZoneBrushPreview;
  readonly undoHandle: ZoneUndoHandle;
  readonly syncDelta: ZoneSyncDelta;
}

export type ApplyZoneBrushResult = ApplyZoneBrushSuccess | ZoneActionFailure;

/** 分区画刷撤销成功结果。 */
export interface UndoZoneActionSuccess {
  readonly ok: true;
  readonly refunded: number;
  readonly syncDelta: ZoneSyncDelta;
}

export type UndoZoneActionResult = UndoZoneActionSuccess | ZoneActionFailure;

/** 推土机拆“分区 + 楼”输入（支持点单楼、点单格或框选矩形）。 */
export interface ZoneOrBuildingDemolishInput {
  readonly buildingId?: number;
  readonly tileIndex?: number;
  readonly rect?: TileRectInput;
}

/** 推土机拆“分区 + 楼”预览结果（免费且负资金可用）。 */
export interface ZoneOrBuildingDemolishPreview {
  readonly valid: boolean;
  readonly canAfford: true;
  readonly canConfirm: boolean;
  readonly totalCost: 0;
  readonly shortfall: 0;
  readonly undoWindowSec: number;
  readonly buildingIds: readonly number[];
  readonly zoneTiles: readonly number[];
  readonly affectedCount: number;
}

/** 推土机拆“分区 + 楼”10 秒撤销句柄。 */
export interface ZoneDemolishUndoHandle {
  readonly batchId: number;
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly createdConstructionIds: readonly number[];
  readonly buildingSnapshots: readonly ZoneBuildingUndoSnapshot[];
  readonly zoneTiles: readonly number[];
}

/** 推土机拆“分区 + 楼”提交成功结果。 */
export interface ApplyZoneDemolishSuccess {
  readonly ok: true;
  readonly batchId: number;
  readonly undoUntil: number;
  readonly buildingIds: readonly number[];
  readonly zoneTiles: readonly number[];
  readonly undoHandle: ZoneDemolishUndoHandle;
  readonly syncDelta: ZoneSyncDelta;
}

export type ApplyZoneDemolishResult = ApplyZoneDemolishSuccess | ZoneActionFailure;

/** 推土机拆“分区 + 楼”撤销成功结果。 */
export interface UndoZoneDemolishSuccess {
  readonly ok: true;
  readonly restoredBuildingIds: readonly number[];
  readonly restoredZoneTiles: readonly number[];
  readonly syncDelta: ZoneSyncDelta;
}

export type UndoZoneDemolishResult = UndoZoneDemolishSuccess | ZoneActionFailure;

/** 空分区格 E12 诊断原因。 */
export type EmptyZoneTileReason =
  'missingRoad' | 'missingWater' | 'missingPower' | 'lowDemand' | 'onSlope' | 'ready';

/** 空分区格 E12 结构化诊断结果。 */
export interface EmptyZoneTileDiagnosis {
  readonly tileIndex: number;
  readonly zone: ZoneType;
  readonly densityCap: DensityTier;
  readonly isEmptyZone: boolean;
  readonly missingRoad: boolean;
  readonly missingWater: boolean;
  readonly missingPower: boolean;
  readonly lowDemand: boolean;
  readonly onSlope: boolean;
  readonly ready: boolean;
  readonly reasons: readonly EmptyZoneTileReason[];
  readonly primaryReason: EmptyZoneTileReason;
}

const ZONE_UNLOCK_LEVEL: Readonly<Record<BrushZoneType, number>> = {
  residential: 1,
  commercial: 1,
  industrial: 1,
  agricultural: 2,
};

const DENSITY_UNLOCK_LEVEL: Readonly<Record<DensityTier, number>> = {
  low: 1,
  medium: 3,
  high: 6,
};

const DEMAND_BAR_INDEX: Readonly<Record<BrushZoneType, number>> = {
  residential: 0,
  commercial: 1,
  industrial: 2,
  agricultural: 3,
};

/** 查询分区类型与密度上限对应的解锁城市等级。 */
export function getZoneBrushUnlockLevel(zone: BrushZoneType, densityCap: DensityTier): number {
  const effectiveDensity: DensityTier = zone === 'agricultural' ? 'low' : densityCap;
  return Math.max(ZONE_UNLOCK_LEVEL[zone], DENSITY_UNLOCK_LEVEL[effectiveDensity]);
}

/** 统计单栋建筑受影响人数：住宅按居民数，商工农按在岗/岗位数。 */
export function countBuildingAffectedPeople(building: SyncBuilding): number {
  if (building.type === 'residential') {
    return countBuildingPopulation(building);
  }
  const j = building.jobsByStars;
  return j[0] + j[1] + j[2] + j[3];
}

function collectRoadInfraMask(state: CitySimState): Uint8Array {
  const mask = new Uint8Array(SIM_TILE_COUNT);
  const { roads } = state;
  for (let slot = 0; slot < roads.count; slot++) {
    for (const tile of getRoadSegmentTiles(state, slot)) {
      mask[tile] = 1;
    }
  }
  return mask;
}

interface ClampedRect {
  readonly minX: number;
  readonly maxX: number;
  readonly minY: number;
  readonly maxY: number;
}

function clampRect(rect: TileRectInput, size: number): ClampedRect {
  const maxC = size - 1;
  return {
    minX: clampInt(Math.min(rect.x0, rect.x1), 0, maxC),
    maxX: clampInt(Math.max(rect.x0, rect.x1), 0, maxC),
    minY: clampInt(Math.min(rect.y0, rect.y1), 0, maxC),
    maxY: clampInt(Math.max(rect.y0, rect.y1), 0, maxC),
  };
}

function hasRoadInBox(
  normalRoadMask: Uint8Array,
  cx: number,
  cy: number,
  radius: number,
  size: number,
): boolean {
  const x0 = Math.max(0, cx - radius);
  const x1 = Math.min(size - 1, cx + radius);
  const y0 = Math.max(0, cy - radius);
  const y1 = Math.min(size - 1, cy + radius);
  for (let y = y0; y <= y1; y++) {
    const row = y * size;
    for (let x = x0; x <= x1; x++) {
      if ((normalRoadMask[row + x] ?? 0) !== 0) return true;
    }
  }
  return false;
}

function buildWithinRoadDepthMask(
  rect: ClampedRect,
  normalRoadMask: Uint8Array,
  depth: number,
  size: number,
): Uint8Array {
  const width = rect.maxX - rect.minX + 1;
  const height = rect.maxY - rect.minY + 1;
  const extY0 = Math.max(0, rect.minY - depth);
  const extY1 = Math.min(size - 1, rect.maxY + depth);
  const extHeight = extY1 - extY0 + 1;
  const horiz = new Uint8Array(extHeight * width);

  for (let ey = extY0; ey <= extY1; ey++) {
    fillHorizontalWindowRow(normalRoadMask, horiz, {
      ey,
      extY0,
      minX: rect.minX,
      width,
      depth,
      size,
    });
  }

  const out = new Uint8Array(width * height);
  for (let lx = 0; lx < width; lx++) {
    fillVerticalWindowCol(horiz, out, {
      lx,
      width,
      extY0,
      extY1,
      minY: rect.minY,
      maxY: rect.maxY,
      depth,
    });
  }
  return out;
}

function fillHorizontalWindowRow(
  roadMask: Uint8Array,
  horiz: Uint8Array,
  p: { ey: number; extY0: number; minX: number; width: number; depth: number; size: number },
): void {
  const rowBase = p.ey * p.size;
  const outBase = (p.ey - p.extY0) * p.width;
  const startL = Math.max(0, p.minX - p.depth);
  const startR = Math.min(p.size - 1, p.minX + p.depth);
  let sum = 0;
  for (let rx = startL; rx <= startR; rx++) {
    sum += roadMask[rowBase + rx] ?? 0;
  }
  for (let lx = 0; lx < p.width; lx++) {
    horiz[outBase + lx] = sum > 0 ? 1 : 0;
    const leaveX = p.minX + lx - p.depth;
    const enterX = p.minX + lx + p.depth + 1;
    if (leaveX >= 0) sum -= roadMask[rowBase + leaveX] ?? 0;
    if (enterX < p.size) sum += roadMask[rowBase + enterX] ?? 0;
  }
}

function fillVerticalWindowCol(
  horiz: Uint8Array,
  out: Uint8Array,
  p: {
    lx: number;
    width: number;
    extY0: number;
    extY1: number;
    minY: number;
    maxY: number;
    depth: number;
  },
): void {
  const startT = Math.max(p.extY0, p.minY - p.depth);
  const startB = Math.min(p.extY1, p.minY + p.depth);
  let sum = 0;
  for (let y = startT; y <= startB; y++) {
    sum += horiz[(y - p.extY0) * p.width + p.lx] ?? 0;
  }
  const height = p.maxY - p.minY + 1;
  for (let ly = 0; ly < height; ly++) {
    out[ly * p.width + p.lx] = sum > 0 ? 1 : 0;
    const leaveY = p.minY + ly - p.depth;
    const enterY = p.minY + ly + p.depth + 1;
    if (leaveY >= p.extY0) sum -= horiz[(leaveY - p.extY0) * p.width + p.lx] ?? 0;
    if (enterY <= p.extY1) sum += horiz[(enterY - p.extY0) * p.width + p.lx] ?? 0;
  }
}

function classifyZoneTileChange(
  oldZone: ZoneType,
  oldDensity: DensityTier,
  targetZone: BrushZoneType,
  targetDensity: DensityTier,
  config: BalanceConfig,
): { action: ZoneTileBrushAction; zoneCost: number } {
  const newCost = getZoneTileBuildCost(targetZone, targetDensity, config);
  if (oldZone === 'none') {
    return { action: 'new', zoneCost: newCost };
  }
  if (oldZone !== targetZone) {
    return { action: 'rezone', zoneCost: newCost };
  }
  const oldCode = encodeDensityTier(oldDensity);
  const newCode = encodeDensityTier(targetDensity);
  if (oldCode === newCode) {
    return { action: 'unchanged', zoneCost: 0 };
  }
  if (newCode > oldCode) {
    const oldCost = getZoneTileBuildCost(oldZone, oldDensity, config);
    return { action: 'upgrade_density', zoneCost: Math.max(0, newCost - oldCost) };
  }
  return { action: 'downgrade_density', zoneCost: 0 };
}

interface BrushScanAccum {
  readonly tiles: PreviewZoneTile[];
  readonly tileIndices: number[];
  readonly slopeTiles: number[];
  readonly gentleSlopeTiles: number[];
  readonly excludedWaterTiles: number[];
  readonly excludedSaddleTiles: number[];
  readonly forestPrepayTiles: number[];
  readonly expropriatedSet: Set<number>;
  changedTileCount: number;
  hasDowngradeNoRefund: boolean;
  zoneCost: number;
}

function createBrushScanAccum(): BrushScanAccum {
  return {
    tiles: [],
    tileIndices: [],
    slopeTiles: [],
    gentleSlopeTiles: [],
    excludedWaterTiles: [],
    excludedSaddleTiles: [],
    forestPrepayTiles: [],
    expropriatedSet: new Set<number>(),
    changedTileCount: 0,
    hasDowngradeNoRefund: false,
    zoneCost: 0,
  };
}

function isTileBlockedByInfra(
  state: CitySimState,
  roadInfraMask: Uint8Array,
  tileIdx: number,
): boolean {
  return (
    (roadInfraMask[tileIdx] ?? 0) !== 0 ||
    (state.elevatedRoadGrid[tileIdx] ?? 0) !== 0 ||
    (state.railGrid[tileIdx] ?? 0) !== 0 ||
    (state.facilityGrid[tileIdx] ?? 0) !== 0 ||
    isTileReservedByPendingUpgrade(state, tileIdx & 255, tileIdx >> 8)
  );
}

function recordExpropriationAtTile(
  state: CitySimState,
  tileIdx: number,
  targetZone: BrushZoneType,
  expropriatedSet: Set<number>,
): void {
  const bId = state.buildingGrid[tileIdx] ?? 0;
  if (bId <= 0 || expropriatedSet.has(bId)) return;
  const building = state.buildings.get(bId);
  if (!building) return;
  if (building.status === 'vacating' || building.status === 'demolishing') return;
  if (building.type !== targetZone) {
    expropriatedSet.add(bId);
  }
}

function appendEvaluatedBrushTile(acc: BrushScanAccum, tile: PreviewZoneTile): void {
  acc.tiles.push(tile);
  acc.tileIndices.push(tile.tileIndex);
  if (tile.isGentleSlope) acc.gentleSlopeTiles.push(tile.tileIndex);
  if (tile.unbuildableSlope) acc.slopeTiles.push(tile.tileIndex);
  if (tile.needsForestPrepay) acc.forestPrepayTiles.push(tile.tileIndex);
  if (tile.action !== 'unchanged') acc.changedTileCount += 1;
  if (tile.action === 'downgrade_density') acc.hasDowngradeNoRefund = true;
  acc.zoneCost += tile.zoneCost;
}

interface BrushTileEvalContext {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly groundRoadMask: Uint8Array;
  readonly targetZone: BrushZoneType;
  readonly targetDensity: DensityTier;
  readonly config: BalanceConfig;
}

function evaluateBrushTile(
  ctx: BrushTileEvalContext,
  coord: { x: number; y: number; tileIdx: number },
  acc: BrushScanAccum,
): void {
  const { state, terrain, targetZone, targetDensity, config } = ctx;
  const { x, y, tileIdx } = coord;
  if (isWaterAt(terrain, tileIdx)) {
    acc.excludedWaterTiles.push(tileIdx);
    return;
  }
  if (isTileBlockedByInfra(state, ctx.groundRoadMask, tileIdx)) return;
  if (isSaddleTile(terrain, x, y)) {
    acc.excludedSaddleTiles.push(tileIdx);
    return;
  }

  const oldZone = decodeZoneType(state.zoneGrid[tileIdx] ?? 0);
  const oldDensity = decodeDensityTier(state.densityGrid[tileIdx] ?? 0);
  const { action, zoneCost } = classifyZoneTileChange(
    oldZone,
    oldDensity,
    targetZone,
    targetDensity,
    config,
  );
  const isGentleSlope = isSlopeTile(terrain, x, y);
  const needsForestPrepay =
    action !== 'unchanged' &&
    hasForestAt(terrain, state.clearedForestBits, tileIdx) &&
    !isZoneForestPaid(state, tileIdx);

  appendEvaluatedBrushTile(acc, {
    tileIndex: tileIdx,
    x,
    y,
    action,
    zoneCost,
    needsForestPrepay,
    isGentleSlope,
    unbuildableSlope: isGentleSlope && targetZone !== 'agricultural',
  });
  recordExpropriationAtTile(state, tileIdx, targetZone, acc.expropriatedSet);
}

function scanBrushRect(
  evalCtx: BrushTileEvalContext,
  rect: ClampedRect,
  withinDepth: Uint8Array,
  acc: BrushScanAccum,
): void {
  const width = rect.maxX - rect.minX + 1;
  const size = evalCtx.terrain.size;
  for (let y = rect.minY; y <= rect.maxY; y++) {
    const ly = y - rect.minY;
    for (let x = rect.minX; x <= rect.maxX; x++) {
      if ((withinDepth[ly * width + (x - rect.minX)] ?? 0) === 0) continue;
      evaluateBrushTile(evalCtx, { x, y, tileIdx: tileIndexOf(x, y, size) }, acc);
    }
  }
}

function summarizeExpropriatedBuildings(
  state: CitySimState,
  ids: ReadonlySet<number>,
): {
  list: ExpropriatedBuildingSummary[];
  sortedIds: number[];
  totalAffected: number;
} {
  const sortedIds = Array.from(ids).sort((a, b) => a - b);
  const list: ExpropriatedBuildingSummary[] = [];
  let totalAffected = 0;
  for (const id of sortedIds) {
    const b = state.buildings.get(id);
    if (!b) continue;
    const affectedCount = countBuildingAffectedPeople(b);
    totalAffected += affectedCount;
    list.push({ id: b.id, type: b.type, category: b.category, affectedCount });
  }
  return { list, sortedIds, totalAffected };
}

/**
 * 预览分区画刷：裁切至贴可开门道路刷子深度、排除水面/占位/鞍形格、标记坡格与清林预付费，
 * 并统计重刷三情形与换类征收的异类楼及受影响人数。
 */
export function previewZoneBrush(
  state: CitySimState,
  terrain: SimTerrainView,
  input: ZoneBrushInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ZoneBrushPreview {
  const targetZone = input.zone;
  const targetDensity: DensityTier =
    targetZone === 'agricultural' ? 'low' : (input.densityCap ?? 'low');
  const brushDepth = getZoneBrushDepth(targetZone, config);
  const requiredLevel = getZoneBrushUnlockLevel(targetZone, targetDensity);
  const unlocked = state.level >= requiredLevel;
  const rect = clampRect(input.rect, terrain.size);
  const normalRoadMask = collectOperationalNormalRoadTiles(state);
  const groundRoadMask = collectRoadInfraMask(state);
  const withinDepth = buildWithinRoadDepthMask(rect, normalRoadMask, brushDepth, terrain.size);

  const acc = createBrushScanAccum();
  const evalCtx: BrushTileEvalContext = {
    state,
    terrain,
    groundRoadMask,
    targetZone,
    targetDensity,
    config,
  };
  scanBrushRect(evalCtx, rect, withinDepth, acc);

  const exp = summarizeExpropriatedBuildings(state, acc.expropriatedSet);
  const forestCost = acc.forestPrepayTiles.length * config.money.clearForestPerTile;
  const totalCost = acc.zoneCost + forestCost;
  const canAfford = totalCost === 0 || state.money >= totalCost;
  const shortfall = totalCost === 0 ? 0 : Math.max(0, totalCost - state.money);
  const valid = unlocked && acc.changedTileCount > 0;

  return {
    zone: targetZone,
    densityCap: targetDensity,
    brushDepth,
    requiredLevel,
    unlocked,
    valid,
    canAfford,
    canConfirm: valid && canAfford,
    tiles: acc.tiles,
    tileIndices: acc.tileIndices,
    slopeTiles: acc.slopeTiles,
    gentleSlopeTiles: acc.gentleSlopeTiles,
    excludedWaterTiles: acc.excludedWaterTiles,
    excludedSaddleTiles: acc.excludedSaddleTiles,
    forestPrepayTiles: acc.forestPrepayTiles,
    changedTileCount: acc.changedTileCount,
    hasDowngradeNoRefund: acc.hasDowngradeNoRefund,
    expropriatedBuildings: exp.list,
    expropriatedBuildingIds: exp.sortedIds,
    expropriatedBuildingCount: exp.sortedIds.length,
    expropriatedAffectedCount: exp.totalAffected,
    zoneCost: acc.zoneCost,
    forestCost,
    totalCost,
    shortfall,
  };
}

function cloneSyncBuilding(b: SyncBuilding): SyncBuilding {
  return {
    ...b,
    residentsByEdu: [...b.residentsByEdu],
    jobsByStars: [...b.jobsByStars],
  };
}

function validateZoneBrushApply(preview: ZoneBrushPreview): ZoneActionFailure | undefined {
  if (!preview.unlocked) {
    return { ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: preview.requiredLevel };
  }
  if (preview.changedTileCount === 0) {
    return { ok: false, errorCode: 'NO_CHANGES' };
  }
  if (!preview.canAfford) {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: preview.totalCost,
      shortfall: preview.shortfall,
    };
  }
  return undefined;
}

function pruneOverwrittenPendingZoneDemolitions(
  state: CitySimState,
  changedTileSet: ReadonlySet<number>,
): void {
  if (state.pendingZoneDemolitions.size === 0 || changedTileSet.size === 0) return;
  for (const item of state.pendingZoneDemolitions.values()) {
    if (item.zoneTiles.length === 0) continue;
    item.zoneTiles = item.zoneTiles.filter((tile) => !changedTileSet.has(tile));
  }
}

function applyZoneTileChanges(
  state: CitySimState,
  preview: ZoneBrushPreview,
): { snapshots: ZoneTileUndoSnapshot[]; preExistingBuildingIds: number[] } {
  const targetZCode = encodeZoneType(preview.zone);
  const targetDCode = encodeDensityTier(preview.densityCap);
  const snapshots: ZoneTileUndoSnapshot[] = [];
  const changedTileSet = new Set<number>();
  const existingBuildingSet = new Set<number>();
  for (const tile of preview.tiles) {
    if (tile.action === 'unchanged') continue;
    const bId = state.buildingGrid[tile.tileIndex] ?? 0;
    if (bId > 0) existingBuildingSet.add(bId);
    snapshots.push({
      tileIndex: tile.tileIndex,
      prevZoneCode: state.zoneGrid[tile.tileIndex] ?? 0,
      prevDensityCode: state.densityGrid[tile.tileIndex] ?? 0,
      prevPaidForest: isZoneForestPaid(state, tile.tileIndex),
    });
    changedTileSet.add(tile.tileIndex);
    state.zoneGrid[tile.tileIndex] = targetZCode;
    state.densityGrid[tile.tileIndex] = targetDCode;
    if (tile.needsForestPrepay) {
      setZoneForestPaid(state, tile.tileIndex, true);
    }
  }
  pruneOverwrittenPendingZoneDemolitions(state, changedTileSet);
  return {
    snapshots,
    preExistingBuildingIds: Array.from(existingBuildingSet).sort((a, b) => a - b),
  };
}

function captureBuildingUndoSnapshot(
  state: CitySimState,
  b: SyncBuilding,
): ZoneBuildingUndoSnapshot {
  return {
    id: b.id,
    previousStatus: b.status,
    previousStatusSince: b.statusSince,
    previousResidentsByEdu: [...b.residentsByEdu],
    previousJobsByStars: [...b.jobsByStars],
    previousJobAssignments: collectBuildingJobAssignmentsSnapshot(state, b.id),
  };
}

function expropriateBuildingsOnRezone(
  state: CitySimState,
  buildingIds: readonly number[],
  simNowMs: number,
): { snapshots: ZoneBuildingUndoSnapshot[]; upserts: SyncBuilding[] } {
  const snapshots: ZoneBuildingUndoSnapshot[] = [];
  const upserts: SyncBuilding[] = [];
  for (const bId of buildingIds) {
    const b = state.buildings.get(bId);
    if (!b) continue;
    snapshots.push(captureBuildingUndoSnapshot(state, b));
    b.status = 'vacating';
    b.statusSince = simNowMs;
    markBuildingDerivedDirty(state, b);
    upserts.push(cloneSyncBuilding(b));
  }
  return { snapshots, upserts };
}

function createZoneUndoWindowConstruction(
  state: CitySimState,
  totalCost: number,
  simNowMs: number,
  undoUntil: number,
): SyncConstruction {
  const id = allocateObjectId(state);
  const c: SyncConstruction = {
    id,
    objectId: id,
    kind: 'build',
    fromLevel: 0,
    toLevel: 1,
    paid: totalCost,
    startedAt: simNowMs,
    finishAt: undoUntil,
    undoUntil,
  };
  upsertConstruction(state, c);
  return c;
}

/**
 * 执行分区画刷：硬校验等级解锁与资金余额，一次性扣款、更新分区格与预付森林标记，
 * 并将范围内异类旧楼置为 `vacating`（2 分钟搬空，征收免费），返回 10 秒撤销句柄。
 */
export function applyZoneBrush(
  state: CitySimState,
  terrain: SimTerrainView,
  input: ZoneBrushInput,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ApplyZoneBrushResult {
  const preview = previewZoneBrush(state, terrain, input, config);
  const failure = validateZoneBrushApply(preview);
  if (failure) return failure;

  const { snapshots: tileSnapshots, preExistingBuildingIds } = applyZoneTileChanges(state, preview);
  const exprop = expropriateBuildingsOnRezone(state, preview.expropriatedBuildingIds, simNowMs);

  state.money -= preview.totalCost;
  state.recentBuildSpend[0] += preview.totalCost;
  syncZonePatchesFromGrids(state);
  const deltaPatches = buildDeltaZonePatches(
    state,
    tileSnapshots.map((s) => s.tileIndex),
  );

  const undoUntil = simNowMs + config.time.operation.undoWindowSec * 1_000;
  const undoConstruction = createZoneUndoWindowConstruction(
    state,
    preview.totalCost,
    simNowMs,
    undoUntil,
  );

  const undoHandle: ZoneUndoHandle = {
    batchId: undoConstruction.id,
    undoConstructionId: undoConstruction.id,
    startedAt: simNowMs,
    undoUntil,
    paid: preview.totalCost,
    tileSnapshots,
    buildingSnapshots: exprop.snapshots,
    preExistingBuildingIds,
    undone: false,
  };

  return {
    ok: true,
    preview,
    undoHandle,
    syncDelta: {
      moneyDelta: -preview.totalCost,
      expenseReported: preview.totalCost,
      zonePatches: deltaPatches,
      buildingsUpsert: exprop.upserts,
      buildingsRemove: [],
      constructionsUpsert: [undoConstruction],
      cancelledConstructionIds: [],
    },
  };
}

function removeBuildingsGrownDuringUndoWindow(
  state: CitySimState,
  handle: ZoneUndoHandle,
): number[] {
  const preExisting = new Set<number>(handle.preExistingBuildingIds);
  for (const snap of handle.buildingSnapshots) {
    preExisting.add(snap.id);
  }
  const grownIds = new Set<number>();
  for (const snap of handle.tileSnapshots) {
    const bId = state.buildingGrid[snap.tileIndex] ?? 0;
    if (bId > 0 && !preExisting.has(bId)) {
      grownIds.add(bId);
    }
  }
  const removed = Array.from(grownIds).sort((a, b) => a - b);
  for (const bId of removed) {
    removeBuilding(state, bId);
  }
  return removed;
}

/**
 * 10 秒内全额撤销划区操作：恢复资金、分区格、预付清林标记与被征收楼宇状态及人口/岗位，
 * 并清理撤销窗口期内新长在受影响格位上的建筑。
 */
export function undoZoneAction(
  state: CitySimState,
  handle: ZoneUndoHandle,
  simNowMs: number,
): UndoZoneActionResult {
  if (simNowMs > handle.undoUntil) {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (handle.undone) {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }
  handle.undone = true;

  for (const snap of handle.tileSnapshots) {
    state.zoneGrid[snap.tileIndex] = snap.prevZoneCode;
    state.densityGrid[snap.tileIndex] = snap.prevDensityCode;
    setZoneForestPaid(state, snap.tileIndex, snap.prevPaidForest);
  }
  const buildingsRemove = removeBuildingsGrownDuringUndoWindow(state, handle);
  const buildingsUpsert = restoreBuildingUndoSnapshots(state, handle.buildingSnapshots);
  const cancelledConstructionIds: number[] = [];
  if (
    handle.undoConstructionId !== undefined &&
    removeConstruction(state, handle.undoConstructionId)
  ) {
    cancelledConstructionIds.push(handle.undoConstructionId);
  }

  state.money += handle.paid;
  state.recentBuildSpend[0] = Math.max(0, state.recentBuildSpend[0] - handle.paid);
  syncZonePatchesFromGrids(state);
  const deltaPatches = buildDeltaZonePatches(
    state,
    handle.tileSnapshots.map((s) => s.tileIndex),
  );

  return {
    ok: true,
    refunded: handle.paid,
    syncDelta: {
      moneyDelta: handle.paid,
      expenseReported: 0,
      zonePatches: deltaPatches,
      buildingsUpsert,
      buildingsRemove,
      constructionsUpsert: [],
      cancelledConstructionIds,
    },
  };
}

function addBuildingFootprintZoneTiles(
  state: CitySimState,
  building: SyncBuilding,
  zoneTilesOut: Set<number>,
): void {
  for (let dy = 0; dy < building.depth; dy++) {
    const row = (building.anchorY + dy) * SIM_MAP_SIZE;
    for (let dx = 0; dx < building.width; dx++) {
      const idx = row + building.anchorX + dx;
      if ((state.zoneGrid[idx] ?? 0) !== 0) {
        zoneTilesOut.add(idx);
      }
    }
  }
}

function addDemolishBuildingTarget(
  state: CitySimState,
  buildingId: number,
  buildingsOut: Set<number>,
  zoneTilesOut: Set<number>,
): void {
  const b = state.buildings.get(buildingId);
  if (!b || b.status === 'demolishing') return;
  buildingsOut.add(b.id);
  addBuildingFootprintZoneTiles(state, b, zoneTilesOut);
}

function collectRectDemolishTargets(
  state: CitySimState,
  rect: TileRectInput,
  buildingsOut: Set<number>,
  zoneTilesOut: Set<number>,
): void {
  const r = clampRect(rect, SIM_MAP_SIZE);
  for (let y = r.minY; y <= r.maxY; y++) {
    const row = y * SIM_MAP_SIZE;
    for (let x = r.minX; x <= r.maxX; x++) {
      const idx = row + x;
      if ((state.zoneGrid[idx] ?? 0) !== 0) {
        zoneTilesOut.add(idx);
      }
      const bId = state.buildingGrid[idx] ?? 0;
      if (bId > 0) {
        addDemolishBuildingTarget(state, bId, buildingsOut, zoneTilesOut);
      }
    }
  }
}

function collectTileDemolishTarget(
  state: CitySimState,
  tileIndex: number | undefined,
  buildingSet: Set<number>,
  zoneTileSet: Set<number>,
): void {
  if (tileIndex === undefined || tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) return;
  const bId = state.buildingGrid[tileIndex] ?? 0;
  if (bId > 0) {
    addDemolishBuildingTarget(state, bId, buildingSet, zoneTileSet);
  } else if ((state.zoneGrid[tileIndex] ?? 0) !== 0) {
    zoneTileSet.add(tileIndex);
  }
}

function sumAffectedPeopleByIds(state: CitySimState, buildingIds: readonly number[]): number {
  let total = 0;
  for (const id of buildingIds) {
    const b = state.buildings.get(id);
    if (b) total += countBuildingAffectedPeople(b);
  }
  return total;
}

/**
 * 预览推土机拆除单栋楼“分区 + 楼”、单个空分区格，或矩形框选区内全部“分区 + 楼”。
 * 拆除免费且负资金可用。
 */
export function previewZoneOrBuildingDemolish(
  state: CitySimState,
  input: ZoneOrBuildingDemolishInput,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ZoneOrBuildingDemolishPreview {
  const buildingSet = new Set<number>();
  const zoneTileSet = new Set<number>();

  if (input.buildingId !== undefined) {
    addDemolishBuildingTarget(state, input.buildingId, buildingSet, zoneTileSet);
  }
  collectTileDemolishTarget(state, input.tileIndex, buildingSet, zoneTileSet);
  if (input.rect !== undefined) {
    collectRectDemolishTargets(state, input.rect, buildingSet, zoneTileSet);
  }

  const buildingIds = Array.from(buildingSet).sort((a, b) => a - b);
  const zoneTiles = Array.from(zoneTileSet).sort((a, b) => a - b);
  const valid = buildingIds.length > 0 || zoneTiles.length > 0;

  return {
    valid,
    canAfford: true,
    canConfirm: valid,
    totalCost: 0,
    shortfall: 0,
    undoWindowSec: config.time.operation.undoWindowSec,
    buildingIds,
    zoneTiles,
    affectedCount: sumAffectedPeopleByIds(state, buildingIds),
  };
}

function markBuildingsDemolishing(
  state: CitySimState,
  buildingIds: readonly number[],
  simNowMs: number,
  undoUntil: number,
): {
  buildingSnapshots: ZoneBuildingUndoSnapshot[];
  createdConstructionIds: number[];
  buildingsUpsert: SyncBuilding[];
  constructionsUpsert: SyncConstruction[];
} {
  const buildingSnapshots: ZoneBuildingUndoSnapshot[] = [];
  const createdConstructionIds: number[] = [];
  const buildingsUpsert: SyncBuilding[] = [];
  const constructionsUpsert: SyncConstruction[] = [];
  for (const bId of buildingIds) {
    const b = state.buildings.get(bId);
    if (!b) continue;
    buildingSnapshots.push(captureBuildingUndoSnapshot(state, b));
    b.status = 'demolishing';
    b.statusSince = simNowMs;
    markBuildingDerivedDirty(state, b);
    buildingsUpsert.push(cloneSyncBuilding(b));

    const c: SyncConstruction = {
      id: allocateObjectId(state),
      objectId: b.id,
      kind: 'demolish',
      fromLevel: 0,
      toLevel: 0,
      paid: 0,
      startedAt: simNowMs,
      finishAt: simNowMs,
      undoUntil,
    };
    upsertConstruction(state, c);
    createdConstructionIds.push(c.id);
    constructionsUpsert.push(c);
  }
  return { buildingSnapshots, createdConstructionIds, buildingsUpsert, constructionsUpsert };
}

/**
 * 执行推土机拆“分区 + 楼”：免费且负资金可用，进入 10 秒 `demolishing` 态（期间照旧有效），
 * 满 10 秒由 `SimScheduler` 移除建筑并清空对应分区格。
 */
export function applyZoneOrBuildingDemolish(
  state: CitySimState,
  input: ZoneOrBuildingDemolishInput,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): ApplyZoneDemolishResult {
  const preview = previewZoneOrBuildingDemolish(state, input, config);
  if (!preview.valid) {
    return { ok: false, errorCode: 'NO_TARGETS' };
  }

  const batchId = allocateObjectId(state);
  const undoUntil = simNowMs + config.time.operation.undoWindowSec * 1_000;
  const marked = markBuildingsDemolishing(state, preview.buildingIds, simNowMs, undoUntil);

  state.pendingZoneDemolitions.set(batchId, {
    batchId,
    undoUntil,
    zoneTiles: [...preview.zoneTiles],
    buildingIds: [...preview.buildingIds],
  });

  const undoHandle: ZoneDemolishUndoHandle = {
    batchId,
    startedAt: simNowMs,
    undoUntil,
    createdConstructionIds: marked.createdConstructionIds,
    buildingSnapshots: marked.buildingSnapshots,
    zoneTiles: [...preview.zoneTiles],
  };

  return {
    ok: true,
    batchId,
    undoUntil,
    buildingIds: preview.buildingIds,
    zoneTiles: preview.zoneTiles,
    undoHandle,
    syncDelta: {
      moneyDelta: 0,
      expenseReported: 0,
      zonePatches: [],
      buildingsUpsert: marked.buildingsUpsert,
      buildingsRemove: [],
      constructionsUpsert: marked.constructionsUpsert,
      cancelledConstructionIds: [],
    },
  };
}

/**
 * 10 秒内撤销推土机拆“分区 + 楼”：取消待落地拆除并原样恢复建筑状态。
 */
export function undoZoneOrBuildingDemolish(
  state: CitySimState,
  handle: ZoneDemolishUndoHandle,
  simNowMs: number,
): UndoZoneDemolishResult {
  if (simNowMs > handle.undoUntil) {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (!state.pendingZoneDemolitions.has(handle.batchId)) {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }
  state.pendingZoneDemolitions.delete(handle.batchId);

  const cancelledConstructionIds: number[] = [];
  for (const cId of handle.createdConstructionIds) {
    if (removeConstruction(state, cId)) {
      cancelledConstructionIds.push(cId);
    }
  }

  const buildingsUpsert = restoreBuildingUndoSnapshots(state, handle.buildingSnapshots);
  const restoredBuildingIds = buildingsUpsert.map((b) => b.id);

  return {
    ok: true,
    restoredBuildingIds,
    restoredZoneTiles: [...handle.zoneTiles],
    syncDelta: {
      moneyDelta: 0,
      expenseReported: 0,
      zonePatches: [],
      buildingsUpsert,
      buildingsRemove: [],
      constructionsUpsert: [],
      cancelledConstructionIds,
    },
  };
}

function isBrushZoneType(zone: ZoneType): zone is BrushZoneType {
  return (
    zone === 'residential' ||
    zone === 'commercial' ||
    zone === 'industrial' ||
    zone === 'agricultural'
  );
}

function makeNonEmptyDiagnosis(
  tileIndex: number,
  zone: ZoneType,
  densityCap: DensityTier,
): EmptyZoneTileDiagnosis {
  return {
    tileIndex,
    zone,
    densityCap,
    isEmptyZone: false,
    missingRoad: false,
    missingWater: false,
    missingPower: false,
    lowDemand: false,
    onSlope: false,
    ready: false,
    reasons: [],
    primaryReason: 'ready',
  };
}

function isTileFreeOfRoadOrInfra(state: CitySimState, tileIndex: number): boolean {
  return (
    (state.groundRoadGrid[tileIndex] ?? 0) === 0 &&
    (state.elevatedRoadGrid[tileIndex] ?? 0) === 0 &&
    (state.facilityGrid[tileIndex] ?? 0) === 0 &&
    (state.railGrid[tileIndex] ?? 0) === 0 &&
    !isTileReservedByPendingUpgrade(state, tileIndex & 255, tileIndex >> 8)
  );
}

function isEmptyBrushZoneTile(state: CitySimState, tileIndex: number, zone: ZoneType): boolean {
  return (
    isBrushZoneType(zone) &&
    (state.buildingGrid[tileIndex] ?? 0) === 0 &&
    isTileFreeOfRoadOrInfra(state, tileIndex)
  );
}

function collectEmptyZoneReasons(flags: {
  onSlope: boolean;
  missingRoad: boolean;
  missingWater: boolean;
  missingPower: boolean;
  lowDemand: boolean;
}): EmptyZoneTileReason[] {
  const reasons: EmptyZoneTileReason[] = [];
  if (flags.onSlope) reasons.push('onSlope');
  if (flags.missingRoad) reasons.push('missingRoad');
  if (flags.missingWater) reasons.push('missingWater');
  if (flags.missingPower) reasons.push('missingPower');
  if (flags.lowDemand) reasons.push('lowDemand');
  if (reasons.length === 0) reasons.push('ready');
  return reasons;
}

function isSlopeBlockingZone(
  terrain: SimTerrainView,
  x: number,
  y: number,
  zone: BrushZoneType,
): boolean {
  if (isSaddleTile(terrain, x, y)) return true;
  return zone !== 'agricultural' && isSlopeTile(terrain, x, y);
}

function computeEmptyZoneFlags(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
  zone: BrushZoneType,
  config: BalanceConfig,
): {
  onSlope: boolean;
  missingRoad: boolean;
  missingWater: boolean;
  missingPower: boolean;
  lowDemand: boolean;
} {
  const x = tileXOf(tileIndex, terrain.size);
  const y = tileYOf(tileIndex, terrain.size);
  const normalRoadMask = collectOperationalNormalRoadTiles(state);
  const missingRoad = !hasRoadInBox(
    normalRoadMask,
    x,
    y,
    getZoneBrushDepth(zone, config),
    terrain.size,
  );
  return {
    onSlope: isSlopeBlockingZone(terrain, x, y, zone),
    missingRoad,
    missingWater: (state.waterMask[tileIndex] ?? 0) === 0,
    missingPower: zone !== 'agricultural' && (state.powerMask[tileIndex] ?? 0) === 0,
    lowDemand: (state.demandBars[DEMAND_BAR_INDEX[zone]] ?? 0) <= 0,
  };
}

/**
 * E12 空分区格诊断：判定指定空分区格未长楼的全部缺失原因（坡格、缺路、缺水、缺电、需求条短或就绪）。
 */
export function diagnoseEmptyZoneTile(
  state: CitySimState,
  terrain: SimTerrainView,
  tileIndex: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): EmptyZoneTileDiagnosis {
  if (tileIndex < 0 || tileIndex >= SIM_TILE_COUNT) {
    return makeNonEmptyDiagnosis(tileIndex, 'none', 'low');
  }
  const zone = decodeZoneType(state.zoneGrid[tileIndex] ?? 0);
  const densityCap = decodeDensityTier(state.densityGrid[tileIndex] ?? 0);
  if (!isEmptyBrushZoneTile(state, tileIndex, zone) || !isBrushZoneType(zone)) {
    return makeNonEmptyDiagnosis(tileIndex, zone, densityCap);
  }
  if (state.utilitiesDirty) {
    ensureUtilitiesFresh(state, config);
  }

  const flags = computeEmptyZoneFlags(state, terrain, tileIndex, zone, config);
  const reasons = collectEmptyZoneReasons(flags);
  return {
    tileIndex,
    zone,
    densityCap,
    isEmptyZone: true,
    ...flags,
    ready: reasons[0] === 'ready',
    reasons,
    primaryReason: reasons[0] ?? 'ready',
  };
}
