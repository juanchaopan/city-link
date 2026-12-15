/**
 * 同步增量校验、资金守恒截断、指数衰减滑动平均、离线收益与重建基线引擎。
 *
 * 严格遵循纯整数与定点运算，无 Math.random / Date / Math.pow / Math.exp / Math.log，
 * 客户端预测与服务端校验调用完全相同的逻辑。
 */

import type {
  BaselineRebuild,
  CitySyncRequest,
  Climate,
  OfflineClaimSummary,
  PendingCredit,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRailSegment,
  SyncRoadSegment,
  TaxByClass,
} from '@city-link/protocol';
import { encodeDensityTier, encodeZoneType } from './codec-sections';
import type { ClearedForestRun, TaxRateByClass } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { createFacilityTerrainBatchCache } from './facility-catalog';
import type { FacilityFootprintRect } from './facility-catalog';
import {
  ceilDiv,
  clampInt,
  decayByHalfLife,
  floorDiv,
  mulDivCeil,
  mulDivFloor,
} from './fixed-math';
import {
  computeRoadBaseDurationSec,
  computeRoadTileUnitCost,
  decodeRoadLevelCode,
  EMPTY_TILE_ROAD_INFO,
  encodeRoadLevelCode,
  getRoadUnlockLevel,
  resolveRoadTileTerrainKind,
} from './road-geometry';
import type { CitySaveData } from './save-codec';
import {
  clampDetachedDemolishingCapacity,
  clampVacatingBuildingCapacity,
  collectBuildingForestTiles,
  countBrushZoneForestTiles,
  countNewlyZonedForestTiles,
  isBuildingTypeDensityUnlocked,
  sanitizeIncomingZonePatches,
  verifyBuildingUpsert,
} from './sync-building-verify';
import type { BuildingVerifyClipReason, BuildingVerifyContext } from './sync-building-verify';
import { capCityEducation, capCityJobsByEducation } from './sync-city-caps';
import {
  applyZonePatches,
  computeVerifiedTotals,
  computeZoneTileTransitionCost,
  getEffectiveSegmentLength,
  getFacilityBuildCost,
  getFacilityConstructionSec,
  hasActiveAgriTechPark,
  isObjectOperational,
} from './sync-costs';
import type { AppliedZoneChanges, BudgetByService, PolicyTier } from './sync-costs';
import {
  classifyFacilityMutation,
  computeBaselineUtilityUpgradeMaxCost,
  computeFacilityMutationCost,
  computeFacilityMutationDurationSec,
  computeUtilityUpgradeMinDurationSec,
  isUtilityUpgradeTargetLevelUnlocked,
  MAX_INCOMING_FACILITY_BRUSH_TILES,
  validateFacilityUpsertAllowed,
} from './sync-facility-verify';
import type { FacilityMutationKind, FacilityVerifyClipReason } from './sync-facility-verify';
import {
  addClearedForestRunsToSet,
  collectNewFacilityForestTiles,
  collectNewRoadForestTiles,
  collectPreExistingCoveredTiles,
  computeEffectiveClearedForestTiles,
  computeRoadUpgradeCosts,
  countTerrainForestTiles,
  encodeTileSetToClearedForestRuns,
  markRemovedFacilityForestCleared,
  markRemovedRoadForestCleared,
  MutableRoadOccupancy,
  recordCancelledBuildRoadTileCredits,
  recordRemovedRoadTileCredits,
  verifySingleRoadUpsert,
} from './sync-road-verify';
import type { RemovedRoadTileCreditMap } from './sync-road-verify';
import { isRiverAt, isSlopeTile, isTerrainSurfaceForest, tileXOf, tileYOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState, VERIFIED_DATA_VERSION } from './verified-codec';
import type {
  VerifiedCityState,
  VerifiedFacilityUpgradeRollback,
  VerifiedPort,
  VerifiedSaleCaps,
  VerifiedTotals,
  VerifiedZoneUndoRun,
  VerifiedZoneUndoWindow,
} from './verified-codec';

export { decayByHalfLife } from './fixed-math';
export type { TaxRateByClass } from './codec-sections';
export type { BudgetByService, PolicyTier } from './sync-costs';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_BUILDINGS_PER_CITY = 16_384;
const MAX_BUILDING_FOOTPRINT_DIM = 16;
const MAX_ROADS_PER_CITY = 65_536;
const MAX_RAILS_PER_CITY = 65_536;
const MAX_CONSTRUCTIONS_PER_CITY = 16_384;
const MAX_ZONE_UNDO_WINDOWS = 256;
const MAX_ZONE_UNDO_RUN_COUNT = 65_535;
const MAX_FACILITY_UPGRADE_ROLLBACKS = 1_024;
const MAX_ROLLBACK_CLEARED_FOREST_TILES = 64;
const MAX_SALE_RATE_MILLI = 1_000;
const MS_PER_SEC = 1_000;

/** 服务端传入的当前城市元数据（来自 city 文档）。 */
export interface CityMetaForVerify {
  level: number;
  xp: number;
  money: number;
  creditsApplied: number;
  lastSyncAt: number;
  taxByClass: TaxRateByClass;
  budgetByService: BudgetByService;
  verifiedTaxByClass: TaxByClass;
  /** 在线累计游戏小时数 × 1000（毫小时，整数）。 */
  verifiedHoursMilli: number;
  isBot: boolean;
}

/** 同步校验触发的截断/修正原因标识。 */
export type SyncClipReason =
  | BuildingVerifyClipReason
  | FacilityVerifyClipReason
  | 'STARTED_AT_CLAMPED'
  | 'FINISH_AT_CLAMPED'
  | 'PREMATURE_COMPLETION'
  | 'ROAD_REJECTED'
  | 'CONSTRUCTION_REJECTED'
  | 'CONSTRUCTION_PAID_CLAMPED'
  | 'UNKNOWN_CANCELLED_CONSTRUCTION'
  | 'ZONE_PATCH_LIMIT_EXCEEDED'
  | 'TAX_CAPPED_RESIDENTIAL'
  | 'TAX_CAPPED_COMMERCIAL'
  | 'TAX_CAPPED_INDUSTRIAL'
  | 'TAX_CAPPED_AGRICULTURAL'
  | 'EXPENSE_UNDERREPORTED'
  | 'MONEY_DELTA_CAPPED'
  | 'XP_DELTA_CAPPED'
  | 'XP_DELTA_FLOORED';

/** 单次同步校验的审计与截断汇总。 */
export interface SyncAuditClip {
  clipped: boolean;
  reasons: SyncClipReason[];
  /** 资金负向截断的绝对金额（= -adjustDelta，整数分）。 */
  clippedMoney: number;
  /** 四类税收合计被截断的金额（整数分）。 */
  clippedTax: number;
  /** 经验增量被修正的绝对值。 */
  clippedXp: number;
}

/** `verifySyncBatch` 的输入参数。 */
export interface VerifySyncBatchInput {
  verifiedState: VerifiedCityState;
  cityMeta: CityMetaForVerify;
  request: CitySyncRequest;
  serverNow: number;
  newlyAppliedCredits: readonly PendingCredit[];
  /** 服务端已执行广告记录的工程加速秒数映射（constructionId -> speedupSec）。 */
  adSpeedupsByConstructionId?: Readonly<Record<number, number>>;
  /** 服务端在 border_pair.cancelled_construction 中确认取消的工程 ID 集合（仅此集合享受服务端取消全额退款）。 */
  serverCancelledConstructionIds?: ReadonlySet<number>;
  /** 城市地形只读视图；传入时执行坡地/桥梁/跨线桥/设施地形与几何校验及权威造价重算。 */
  terrain?: SimTerrainView;
  /** 城市所属地区气候；传入时校验奖励建筑的气候互斥规则。 */
  cityClimate?: Climate;
  config?: BalanceConfig;
}

/** `verifySyncBatch` 的输出结果。 */
export interface VerifySyncBatchResult {
  nextVerifiedState: VerifiedCityState;
  isOfflineGap: boolean;
  onlineHoursMilli: number;
  maxTaxByClass: TaxByClass;
  cappedTaxByClass: TaxByClass;
  cappedTotalTax: number;
  minExpense: number;
  expectedMaxMoneyDelta: number;
  /** 本批新核销的服务端入账总额（整数分，单独累加到服务端城市资金，不计入本地 moneyDelta 上限）。 */
  newlyAppliedCreditsTotal: number;
  /** 负向资金纠偏量（<= 0；若未超上限则为 0），保证 request.moneyDelta + adjustDelta <= expectedMaxMoneyDelta。 */
  adjustDelta: number;
  /** 核对后的城市资金（= cityMeta.money + newlyAppliedCreditsTotal + request.moneyDelta + adjustDelta）。 */
  nextMoney: number;
  minXpDelta: number;
  maxXpDelta: number;
  verifiedXpDelta: number;
  nextVerifiedTaxByClass: TaxByClass;
  nextVerifiedHoursMilli: number;
  audit: SyncAuditClip;
}

/** `calculateOfflineClaim` 的输入参数。 */
export interface CalculateOfflineClaimInput {
  cityId: string;
  fromTime: number;
  toTime: number;
  isBot: boolean;
  taxRateByClass: TaxRateByClass;
  verifiedTaxByClass: TaxByClass;
  verifiedHoursMilli: number;
  /** 离开时每小时维护费下限（整数分/游戏小时，已按离开时预算折算）。 */
  hourlyMaintenanceFloor: number;
  tollsShown?: number;
  config?: BalanceConfig;
}

/** `calculateOfflineClaim` 的计算结果。 */
export interface CalculateOfflineClaimResult {
  claim: OfflineClaimSummary;
  /** 四类离线税合计（对应写入离线 credit 的金额）。 */
  totalTax: number;
  /** 离线净收益（totalTax - maintenance，可为负）。 */
  netAmount: number;
  /** 本次实际离线时长是否超过基础补算上限（是否展示延长按钮）。 */
  canExtend: boolean;
}

/** `verifyBaselineRebuild` 的输入参数。 */
export interface VerifyBaselineRebuildInput {
  rebuild: BaselineRebuild;
  expectedSaveHash: string;
  saveMoney: number;
  cityMeta: Pick<CityMetaForVerify, 'level' | 'budgetByService'>;
  unappliedCredits: readonly PendingCredit[];
  /** 客户端已计入的入账进度上限（由服务端夹紧到 inbox.credit_seq）；传入时仅核销此上限内的入账并将 creditsApplied 精确对齐到此值。 */
  targetCreditsApplied?: number;
  nextSyncSeq: number;
  serverNow: number;
  existingPorts?: readonly VerifiedPort[];
  existingSaleCaps?: VerifiedSaleCaps;
  existingClearedForestRuns?: readonly ClearedForestRun[];
  existingPaidForestCredit?: number;
  /** 服务端已执行广告记录的工程加速秒数映射（constructionId -> speedupSec）。 */
  adSpeedups?: Readonly<Record<number, number>>;
  /** 城市地形只读视图；传入时执行道路与设施地形合法性核验。 */
  terrain?: SimTerrainView;
  /** 城市所属地区气候；传入时校验奖励建筑的气候互斥规则。 */
  cityClimate?: Climate;
  config?: BalanceConfig;
}

/** `verifyBaselineRebuild` 成功或拒绝的判别联合结果。 */
export type VerifyBaselineRebuildResult =
  | {
      ok: true;
      verifiedState: VerifiedCityState;
      baselineMoney: number;
      unappliedCreditsTotal: number;
      expectedMoneyAfterCredits: number;
      creditsApplied: number;
      audit: SyncAuditClip;
    }
  | {
      ok: false;
      errorCode: 'SAVE_HASH_MISMATCH';
      reason: string;
    };

class ClipCollector {
  private readonly reasonSet = new Set<SyncClipReason>();

  add(reason: SyncClipReason): void {
    this.reasonSet.add(reason);
  }

  toAudit(clippedMoney: number, clippedTax: number, clippedXp: number): SyncAuditClip {
    const reasons = [...this.reasonSet];
    return {
      clipped: reasons.length > 0,
      reasons,
      clippedMoney,
      clippedTax,
      clippedXp,
    };
  }
}

function indexById<T extends { id: number }>(items: readonly T[]): Map<number, T> {
  const map = new Map<number, T>();
  for (const item of items) {
    map.set(item.id, item);
  }
  return map;
}

function sortedValuesById<T extends { id: number }>(map: Map<number, T>): T[] {
  return [...map.values()].sort((a, b) => a.id - b.id);
}

function addCostById(map: Map<number, number>, id: number, amount: number): void {
  if (amount > 0) {
    map.set(id, (map.get(id) ?? 0) + amount);
  }
}

interface InfraApplyParams {
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  constructionsMap: Map<number, SyncConstruction>;
  changes: SyncChanges;
  cityLevel: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  terrain: SimTerrainView | undefined;
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
  initialRemovedRoadCredits: RemovedRoadTileCreditMap;
  config: BalanceConfig;
}

interface InfraApplyResult {
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  occupancy: MutableRoadOccupancy | undefined;
  infraBuildCostFloor: number;
  infraBuildCostById: Map<number, number>;
  roadUncoveredForestById: Map<number, number>;
}

function isSettledRoadUpgrade(
  c: SyncConstruction,
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
): boolean {
  if (c.kind !== 'upgrade') return false;
  const road = roadsMap.get(c.objectId);
  if (!road) return false;
  return encodeRoadLevelCode(road.grade, road.elevated) === c.toLevel;
}

function isSettledFacilityUpgrade(
  c: SyncConstruction,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): boolean {
  if (c.kind !== 'upgrade') return false;
  const obj = objectsMap.get(c.objectId);
  return obj?.status === 'active' && obj.level === c.toLevel;
}

function pruneExpiredSettledConstructions(
  constructionsMap: Map<number, SyncConstruction>,
  entityMaps: {
    objectsMap: ReadonlyMap<number, SyncFacilityObject>;
    roadsMap: ReadonlyMap<number, SyncRoadSegment>;
    railsMap: ReadonlyMap<number, SyncRailSegment>;
  },
  serverNow: number,
): void {
  for (const [id, c] of constructionsMap.entries()) {
    if (
      serverNow > c.undoUntil &&
      (isSettledRoadUpgrade(c, entityMaps.roadsMap) ||
        isSettledFacilityUpgrade(c, entityMaps.objectsMap) ||
        isZoneUndoWindowConstruction(c, entityMaps))
    ) {
      constructionsMap.delete(id);
    }
  }
}

function isRoadGeometryOrSpecChanged(prev: SyncRoadSegment, next: SyncRoadSegment): boolean {
  if (
    prev.grade !== next.grade ||
    prev.elevated !== next.elevated ||
    prev.length !== next.length ||
    prev.tiles.length !== next.tiles.length
  ) {
    return true;
  }
  for (let i = 0; i < prev.tiles.length; i++) {
    if (prev.tiles[i] !== next.tiles[i]) return true;
  }
  return false;
}

function deleteSettledRoadUpgradesForRoad(
  constructionsMap: Map<number, SyncConstruction>,
  prev: SyncRoadSegment,
): void {
  const prevLevel = encodeRoadLevelCode(prev.grade, prev.elevated);
  for (const [id, c] of constructionsMap.entries()) {
    if (c.objectId === prev.id && c.kind === 'upgrade' && c.toLevel === prevLevel) {
      constructionsMap.delete(id);
    }
  }
}

function findPendingRoadUpgradeConstruction(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  road: SyncRoadSegment,
  prev: SyncRoadSegment,
): SyncConstruction | undefined {
  if (road.grade === prev.grade && road.elevated === prev.elevated) return undefined;
  const targetLevel = encodeRoadLevelCode(road.grade, road.elevated);
  let matched: SyncConstruction | undefined;
  for (const item of constructionsMap.values()) {
    if (item.objectId === road.id && item.kind === 'upgrade' && item.toLevel === targetLevel) {
      if (!matched || item.startedAt >= matched.startedAt) matched = item;
    }
  }
  return matched;
}

function resolveRoadUpgradeCompletion(
  params: {
    verifiedRoad: SyncRoadSegment;
    rawCostFloor: number;
    prev: SyncRoadSegment;
    activeUpgrade: SyncConstruction;
    serverNow: number;
    adSpeedups: Readonly<Record<number, number>>;
  },
  clips: ClipCollector,
): { road: SyncRoadSegment; costFloor: number; completed: boolean } {
  const speedupSec = Object.hasOwn(params.adSpeedups, params.activeUpgrade.id)
    ? (params.adSpeedups[params.activeUpgrade.id] ?? 0)
    : 0;
  const minFinishAt = Math.max(
    params.activeUpgrade.startedAt,
    params.activeUpgrade.finishAt - speedupSec * MS_PER_SEC,
  );
  if (minFinishAt > params.serverNow) {
    clips.add('PREMATURE_COMPLETION');
    return {
      road: { ...params.verifiedRoad, grade: params.prev.grade, elevated: params.prev.elevated },
      costFloor: 0,
      completed: false,
    };
  }
  return {
    road: params.verifiedRoad,
    costFloor: Math.max(0, params.rawCostFloor - params.activeUpgrade.paid),
    completed: true,
  };
}

function settleVerifiedRoadWithPendingUpgrade(
  params: InfraApplyParams,
  verified: { road: SyncRoadSegment; costFloor: number },
  prev: SyncRoadSegment | undefined,
  occupancy: MutableRoadOccupancy | undefined,
  clips: ClipCollector,
): { road: SyncRoadSegment; costFloor: number } {
  const activeUpgrade = prev
    ? findPendingRoadUpgradeConstruction(params.constructionsMap, verified.road, prev)
    : undefined;
  if (!prev || !activeUpgrade) {
    return verified;
  }
  const outcome = resolveRoadUpgradeCompletion(
    {
      verifiedRoad: verified.road,
      rawCostFloor: verified.costFloor,
      prev,
      activeUpgrade,
      serverNow: params.serverNow,
      adSpeedups: params.adSpeedups,
    },
    clips,
  );
  if (outcome.completed) {
    if (params.serverNow > activeUpgrade.undoUntil) {
      params.constructionsMap.delete(activeUpgrade.id);
    }
  } else if (occupancy) {
    occupancy.removeSegment(verified.road);
    occupancy.addSegment(outcome.road);
  }
  return { road: outcome.road, costFloor: outcome.costFloor };
}

function processSingleRoadUpsert(
  road: SyncRoadSegment,
  params: InfraApplyParams,
  ctx: {
    occupancy: MutableRoadOccupancy | undefined;
    removedCredits: RemovedRoadTileCreditMap;
    infraBuildCostById: Map<number, number>;
    roadUncoveredForestById: Map<number, number>;
  },
  clips: ClipCollector,
): number {
  const prev = params.roadsMap.get(road.id);
  if (!prev && params.roadsMap.size >= MAX_ROADS_PER_CITY) {
    clips.add('ROAD_REJECTED');
    return 0;
  }
  const verified = verifySingleRoadUpsert({
    road,
    prev,
    cityLevel: params.cityLevel,
    terrain: params.terrain,
    occupancy: ctx.occupancy,
    removedCredits: ctx.removedCredits,
    config: params.config,
  });
  if (!verified.accepted) {
    clips.add('ROAD_REJECTED');
    return 0;
  }
  if (prev && isRoadGeometryOrSpecChanged(prev, verified.road)) {
    deleteSettledRoadUpgradesForRoad(params.constructionsMap, prev);
  }
  const settled = settleVerifiedRoadWithPendingUpgrade(
    params,
    verified,
    prev,
    ctx.occupancy,
    clips,
  );
  if (params.terrain && params.preExistingCovered && params.requiredForestOut) {
    const beforeCount = params.requiredForestOut.size;
    collectNewRoadForestTiles(
      settled.road,
      prev,
      params.preExistingCovered,
      params.terrain,
      params.requiredForestOut,
    );
    addCostById(
      ctx.roadUncoveredForestById,
      settled.road.id,
      params.requiredForestOut.size - beforeCount,
    );
  }
  addCostById(ctx.infraBuildCostById, settled.road.id, settled.costFloor);
  params.roadsMap.set(settled.road.id, settled.road);
  return settled.costFloor;
}

function applyRoadChanges(
  params: InfraApplyParams,
  infraBuildCostById: Map<number, number>,
  roadUncoveredForestById: Map<number, number>,
  clips: ClipCollector,
): { roadCostFloor: number; occupancy: MutableRoadOccupancy | undefined } {
  const { roadsMap, constructionsMap, changes, terrain } = params;
  const removedCredits: RemovedRoadTileCreditMap = new Map();
  for (const [key, specs] of params.initialRemovedRoadCredits) {
    removedCredits.set(key, [...specs]);
  }
  for (const id of changes.roadsRemove) {
    const removed = roadsMap.get(id);
    if (removed) {
      recordRemovedRoadTileCredits(removed, removedCredits);
      markRemovedRoadForestCleared(removed, terrain, params.clearedForestSet);
    }
    roadsMap.delete(id);
    deleteConstructionsForObject(constructionsMap, id);
  }
  const needOccupancy =
    changes.roadsUpsert.length > 0 ||
    (terrain !== undefined && changes.constructionsUpsert.length > 0);
  const occupancy = needOccupancy ? new MutableRoadOccupancy(roadsMap.values()) : undefined;
  let roadCostFloor = 0;
  for (const road of changes.roadsUpsert) {
    roadCostFloor += processSingleRoadUpsert(
      road,
      params,
      { occupancy, removedCredits, infraBuildCostById, roadUncoveredForestById },
      clips,
    );
  }
  return { roadCostFloor, occupancy };
}

function applyRailChanges(
  params: InfraApplyParams,
  infraBuildCostById: Map<number, number>,
): number {
  const { railsMap, constructionsMap, changes, config } = params;
  for (const id of changes.railsRemove) {
    railsMap.delete(id);
    deleteConstructionsForObject(constructionsMap, id);
  }
  const railUnitCost = config.money.transportInfra.railTrack.buildCost;
  let railCostFloor = 0;
  for (const rail of changes.railsUpsert) {
    const prev = railsMap.get(rail.id);
    if (!prev && railsMap.size >= MAX_RAILS_PER_CITY) continue;
    const nextLen = getEffectiveSegmentLength(rail);
    const prevLen = prev ? getEffectiveSegmentLength(prev) : 0;
    const cost = Math.max(0, nextLen - prevLen) * railUnitCost;
    railCostFloor += cost;
    addCostById(infraBuildCostById, rail.id, cost);
    railsMap.set(rail.id, { ...rail, length: nextLen });
  }
  return railCostFloor;
}

function applyRoadAndRailChanges(params: InfraApplyParams, clips: ClipCollector): InfraApplyResult {
  const infraBuildCostById = new Map<number, number>();
  const roadUncoveredForestById = new Map<number, number>();
  const { roadCostFloor, occupancy } = applyRoadChanges(
    params,
    infraBuildCostById,
    roadUncoveredForestById,
    clips,
  );
  const railCostFloor = applyRailChanges(params, infraBuildCostById);
  return {
    roads: sortedValuesById(params.roadsMap),
    rails: sortedValuesById(params.railsMap),
    roadsMap: params.roadsMap,
    railsMap: params.railsMap,
    occupancy,
    infraBuildCostFloor: roadCostFloor + railCostFloor,
    infraBuildCostById,
    roadUncoveredForestById,
  };
}

function computeCancelRefund(
  prev: SyncConstruction,
  serverNow: number,
  serverCancelledIds?: ReadonlySet<number>,
): number {
  if (prev.kind === 'demolish') {
    return 0;
  }
  if (serverCancelledIds?.has(prev.id)) {
    return prev.paid;
  }
  if (serverNow <= prev.undoUntil) {
    return prev.paid;
  }
  if (prev.finishAt <= prev.startedAt || serverNow >= prev.finishAt) {
    return 0;
  }
  const totalMs = prev.finishAt - prev.startedAt;
  const remainingMs = prev.finishAt - serverNow;
  return mulDivFloor(prev.paid, Math.min(remainingMs, totalMs), totalMs);
}

const BRUSH_ZONE_CODES: ReadonlySet<number> = new Set([
  encodeZoneType('residential'),
  encodeZoneType('commercial'),
  encodeZoneType('industrial'),
  encodeZoneType('agricultural'),
]);

interface RolledBackMaxDensity {
  readonly zone: number;
  readonly maxDensity: number;
}

interface ConstructionsCancelContext {
  constructionsMap: Map<number, SyncConstruction>;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  cancelledIdSet: ReadonlySet<number>;
  cityLevel: number;
  serverNow: number;
  serverCancelledIds: ReadonlySet<number> | undefined;
  terrain: SimTerrainView | undefined;
  clearedForestSet: Set<number>;
  paidForestCredit: { value: number };
  cancelledRoadCredits: RemovedRoadTileCreditMap;
  zoneResult: AppliedZoneChanges;
  consumedUndoTiles: Set<number>;
  rolledBackCreatedZoneByTile: Map<number, number>;
  rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  waivedRezoneCost: { value: number };
  config: BalanceConfig;
}

function cancelRoadUpgradeConstruction(
  prev: SyncConstruction,
  road: SyncRoadSegment,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const currentLevel = encodeRoadLevelCode(road.grade, road.elevated);
  if (currentLevel !== prev.toLevel) {
    return refund;
  }
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > prev.undoUntil && !isServerCancelled) {
    return 0;
  }
  const fromSpec = decodeRoadLevelCode(prev.fromLevel);
  if (!fromSpec || ctx.cityLevel < getRoadUnlockLevel(fromSpec.grade)) {
    return 0;
  }
  ctx.roadsMap.set(prev.objectId, {
    ...road,
    grade: fromSpec.grade,
    elevated: fromSpec.elevated,
  });
  return refund;
}

function doesRectOverlapOtherFacility(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  facilityId: number,
  rect: FacilityFootprintRect,
): boolean {
  for (const other of objectsMap.values()) {
    if (other.id === facilityId) continue;
    const overlapX =
      rect.anchorX < other.anchorX + other.width && rect.anchorX + rect.width > other.anchorX;
    const overlapY =
      rect.anchorY < other.anchorY + other.depth && rect.anchorY + rect.depth > other.anchorY;
    if (overlapX && overlapY) return true;
  }
  return false;
}

function computeUpgradeMaxForestRollback(
  tileCount: number,
  prev: SyncConstruction,
  refund: number,
  ctx: ConstructionsCancelContext,
): number {
  if (ctx.serverNow <= prev.undoUntil || (ctx.serverCancelledIds?.has(prev.id) ?? false)) {
    return tileCount;
  }
  const perTile = ctx.config.money.clearForestPerTile;
  const facilityOnlyCostFloor = Math.max(0, prev.paid - tileCount * perTile);
  if (perTile <= 0 || refund <= facilityOnlyCostFloor) {
    return 0;
  }
  return Math.min(tileCount, ceilDiv(refund - facilityOnlyCostFloor, perTile));
}

function rollbackUpgradeClearedForestTiles(
  rollback: VerifiedFacilityUpgradeRollback | undefined,
  prev: SyncConstruction,
  refund: number,
  ctx: ConstructionsCancelContext,
): void {
  if (!rollback || rollback.clearedForestTiles.length === 0) return;
  const maxRollback = computeUpgradeMaxForestRollback(
    rollback.clearedForestTiles.length,
    prev,
    refund,
    ctx,
  );
  if (maxRollback <= 0) return;
  const rollbackTiles = selectRollbackRoadForestTiles(
    rollback.clearedForestTiles,
    ctx.roadsMap,
    ctx.objectsMap,
    maxRollback,
  );
  for (const tile of rollbackTiles) {
    ctx.clearedForestSet.delete(tile);
  }
}

function canRollbackCompletedPlantUpgrade(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  rollback: VerifiedFacilityUpgradeRollback | undefined,
  ctx: ConstructionsCancelContext,
): rollback is VerifiedFacilityUpgradeRollback {
  if (rollback?.facilityId !== obj.id) return false;
  if (obj.status !== 'active' || obj.kind !== 'utility_plant') return false;
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > prev.undoUntil && !isServerCancelled) return false;
  if (obj.level !== prev.toLevel) return false;
  return !doesRectOverlapOtherFacility(ctx.objectsMap, obj.id, {
    anchorX: rollback.fromAnchorX,
    anchorY: rollback.fromAnchorY,
    width: rollback.fromWidth,
    depth: rollback.fromDepth,
  });
}

function cancelFacilityUpgradeConstruction(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const rollback = ctx.upgradeRollbacksMap.get(prev.id);
  ctx.upgradeRollbacksMap.delete(prev.id);
  if (obj.status === 'upgrading') {
    ctx.objectsMap.set(prev.objectId, { ...obj, status: 'active' });
    rollbackUpgradeClearedForestTiles(rollback, prev, refund, ctx);
    return refund;
  }
  if (!canRollbackCompletedPlantUpgrade(prev, obj, rollback, ctx)) {
    return 0;
  }
  ctx.objectsMap.set(prev.objectId, {
    ...obj,
    status: 'active',
    subtype: rollback.fromSubtype,
    level: rollback.fromLevel,
    anchorX: rollback.fromAnchorX,
    anchorY: rollback.fromAnchorY,
    width: rollback.fromWidth,
    depth: rollback.fromDepth,
  });
  rollbackUpgradeClearedForestTiles(rollback, prev, refund, ctx);
  return refund;
}

function cancelUpgradeConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    return cancelFacilityUpgradeConstruction(prev, obj, ctx, refund);
  }
  const road = ctx.roadsMap.get(prev.objectId);
  if (road) {
    return cancelRoadUpgradeConstruction(prev, road, ctx, refund);
  }
  return 0;
}

function cancelClearForestConstruction(ctx: ConstructionsCancelContext, refund: number): number {
  const perTile = ctx.config.money.clearForestPerTile;
  if (perTile <= 0 || refund <= 0) return 0;
  const maxRefundable = ctx.paidForestCredit.value * perTile;
  const effectiveRefund = Math.min(refund, maxRefundable);
  if (effectiveRefund > 0) {
    const deductedTiles = Math.min(ctx.paidForestCredit.value, ceilDiv(effectiveRefund, perTile));
    ctx.paidForestCredit.value -= deductedTiles;
  }
  return effectiveRefund;
}

function buildLocalRoadOccupancy(
  tiles: readonly number[],
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
): MutableRoadOccupancy | undefined {
  if (roadsMap.size === 0 || tiles.length === 0) {
    return undefined;
  }
  const tileSet = new Set<number>(tiles);
  const overlapping: SyncRoadSegment[] = [];
  for (const other of roadsMap.values()) {
    if (other.tiles.some((t) => tileSet.has(t))) {
      overlapping.push(other);
    }
  }
  return overlapping.length > 0 ? new MutableRoadOccupancy(overlapping) : undefined;
}

function resolveRoadTileBaseKind(
  terrain: SimTerrainView,
  tile: number,
): 'flat' | 'slope' | 'bridge' {
  if (isRiverAt(terrain, tile)) {
    return 'bridge';
  }
  return isSlopeTile(terrain, tileXOf(tile, terrain.size), tileYOf(tile, terrain.size))
    ? 'slope'
    : 'flat';
}

function computeExistingSameLayerStaticUnitCost(
  occupancy: MutableRoadOccupancy | undefined,
  road: SyncRoadSegment,
  tileIdx: number,
  baseKind: 'flat' | 'slope' | 'bridge',
  config: BalanceConfig,
): number {
  const existingSpec = occupancy?.getMaxExistingSameLayerSpec(road, tileIdx, config);
  if (!existingSpec) return 0;
  const oldKind = resolveRoadTileTerrainKind(
    baseKind,
    existingSpec.grade,
    existingSpec.elevated,
    EMPTY_TILE_ROAD_INFO,
  );
  return computeRoadTileUnitCost(existingSpec.grade, existingSpec.elevated, oldKind, config);
}

function computeRoadOnlyCostFloor(
  road: SyncRoadSegment,
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
  terrain: SimTerrainView | undefined,
  config: BalanceConfig,
): number {
  const flatUnit = computeRoadTileUnitCost(road.grade, road.elevated, 'flat', config);
  const effectiveLen = getEffectiveSegmentLength(road);
  const occupancy = buildLocalRoadOccupancy(road.tiles, roadsMap);
  let sum = Math.max(0, effectiveLen - road.tiles.length) * flatUnit;
  for (let i = 0; i < road.tiles.length; i++) {
    const tile = road.tiles[i] ?? 0;
    const baseKind = terrain ? resolveRoadTileBaseKind(terrain, tile) : 'flat';
    const existing = terrain && occupancy ? occupancy.lookup(tile) : EMPTY_TILE_ROAD_INFO;
    const terrainKind = terrain
      ? resolveRoadTileTerrainKind(baseKind, road.grade, road.elevated, existing)
      : 'flat';
    const newUnit = computeRoadTileUnitCost(road.grade, road.elevated, terrainKind, config);
    const existingUnit = computeExistingSameLayerStaticUnitCost(
      occupancy,
      road,
      i,
      baseKind,
      config,
    );
    sum += Math.max(0, newUnit - existingUnit);
  }
  return sum;
}

function collectRoadClearedForestTiles(
  road: SyncRoadSegment,
  clearedForestSet: ReadonlySet<number>,
  terrain: SimTerrainView | undefined,
): number[] {
  const result: number[] = [];
  const seen = new Set<number>();
  for (const tile of road.tiles) {
    if (seen.has(tile) || !clearedForestSet.has(tile)) continue;
    if (terrain && !isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) continue;
    seen.add(tile);
    result.push(tile);
  }
  return result;
}

function markOccupiedFacilityTiles(
  obj: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  candidateSet: ReadonlySet<number>,
  occupied: Set<number>,
): void {
  for (let dy = 0; dy < obj.depth; dy++) {
    const row = (obj.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < obj.width; dx++) {
      const tile = row + obj.anchorX + dx;
      if (candidateSet.has(tile)) occupied.add(tile);
    }
  }
}

function collectOccupiedCandidateTiles(
  candidateSet: ReadonlySet<number>,
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): Set<number> {
  const occupied = new Set<number>();
  for (const other of roadsMap.values()) {
    for (const tile of other.tiles) {
      if (candidateSet.has(tile)) occupied.add(tile);
    }
  }
  for (const obj of objectsMap.values()) {
    markOccupiedFacilityTiles(obj, candidateSet, occupied);
  }
  return occupied;
}

function selectRollbackRoadForestTiles(
  candidates: readonly number[],
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  maxCount: number,
): number[] {
  if (candidates.length === 0 || maxCount <= 0) {
    return [];
  }
  const occupied = collectOccupiedCandidateTiles(new Set<number>(candidates), roadsMap, objectsMap);
  return candidates.filter((tile) => !occupied.has(tile)).slice(0, maxCount);
}

function collectFacilityClearedForestTiles(
  obj: Pick<SyncFacilityObject, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  clearedForestSet: ReadonlySet<number>,
  terrain: SimTerrainView | undefined,
): number[] {
  const result: number[] = [];
  for (let dy = 0; dy < obj.depth; dy++) {
    const row = (obj.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < obj.width; dx++) {
      const tile = row + obj.anchorX + dx;
      if (!clearedForestSet.has(tile)) continue;
      if (terrain && !isTerrainSurfaceForest(terrain.surface[tile] ?? 0)) continue;
      result.push(tile);
    }
  }
  return result;
}

function cancelFacilityBuildConstruction(
  prev: SyncConstruction,
  obj: SyncFacilityObject,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (isObjectOperational(obj.status) && !isServerCancelled) {
    return 0;
  }
  ctx.objectsMap.delete(prev.objectId);
  const facilityOnlyCostFloor = getFacilityBuildCost(obj, ctx.config);
  const perTile = ctx.config.money.clearForestPerTile;
  if (refund > facilityOnlyCostFloor && perTile > 0) {
    const maxRollback = ceilDiv(refund - facilityOnlyCostFloor, perTile);
    const candidates = collectFacilityClearedForestTiles(obj, ctx.clearedForestSet, ctx.terrain);
    const rollbackTiles = selectRollbackRoadForestTiles(
      candidates,
      ctx.roadsMap,
      ctx.objectsMap,
      maxRollback,
    );
    for (const tile of rollbackTiles) {
      ctx.clearedForestSet.delete(tile);
    }
  }
  return refund;
}

function cancelRoadBuildConstruction(
  prev: SyncConstruction,
  road: SyncRoadSegment,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  ctx.roadsMap.delete(prev.objectId);
  const roadOnlyCostFloor = computeRoadOnlyCostFloor(road, ctx.roadsMap, ctx.terrain, ctx.config);
  const unrefundedPriorCredit = Math.max(0, roadOnlyCostFloor - prev.paid);
  if (unrefundedPriorCredit > 0) {
    recordCancelledBuildRoadTileCredits(road, unrefundedPriorCredit, ctx.cancelledRoadCredits);
  }
  const perTile = ctx.config.money.clearForestPerTile;
  if (refund <= roadOnlyCostFloor || perTile <= 0) {
    return refund;
  }
  const maxRollback = ceilDiv(refund - roadOnlyCostFloor, perTile);
  const candidates = collectRoadClearedForestTiles(road, ctx.clearedForestSet, ctx.terrain);
  const rollbackTiles = selectRollbackRoadForestTiles(
    candidates,
    ctx.roadsMap,
    ctx.objectsMap,
    maxRollback,
  );
  for (const tile of rollbackTiles) {
    ctx.clearedForestSet.delete(tile);
  }
  return refund;
}

function isExactRevertedUndoTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  zoneResult: AppliedZoneChanges,
): boolean {
  return (
    (zoneResult.prevZoneGrid[tile] ?? 0) === run.newZone &&
    (zoneResult.prevDensityGrid[tile] ?? 0) === run.newDensity &&
    (zoneResult.zoneGrid[tile] ?? 0) === run.prevZone &&
    (zoneResult.densityGrid[tile] ?? 0) === run.prevDensity
  );
}

function isUndoRevertedPrepaidForestTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
): boolean {
  return (
    !BRUSH_ZONE_CODES.has(run.prevZone) &&
    BRUSH_ZONE_CODES.has(run.newZone) &&
    ctx.terrain !== undefined &&
    isTerrainSurfaceForest(ctx.terrain.surface[tile] ?? 0) &&
    !ctx.clearedForestSet.has(tile)
  );
}

function recordRolledBackZoneTile(
  tile: number,
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
): void {
  if (run.newZone !== run.prevZone && run.newZone !== 0) {
    ctx.rolledBackCreatedZoneByTile.set(tile, run.newZone);
    return;
  }
  if (run.newZone === run.prevZone && run.newZone !== 0 && run.newDensity > run.prevDensity) {
    const existing = ctx.rolledBackMaxDensityByTile.get(tile);
    if (!existing || run.prevDensity < existing.maxDensity) {
      ctx.rolledBackMaxDensityByTile.set(tile, { zone: run.newZone, maxDensity: run.prevDensity });
    }
  }
}

function accumulateZoneUndoRunRollback(
  run: VerifiedZoneUndoRun,
  ctx: ConstructionsCancelContext,
  acc: { waiver: number; origZoneCost: number; forestTiles: number },
): void {
  const end = Math.min(MAP_TILE_COUNT, run.start + run.count);
  const revertTileCost = computeZoneTileTransitionCost(
    run.newZone,
    run.newDensity,
    run.prevZone,
    run.prevDensity,
    ctx.config,
  );
  const origTileCost = computeZoneTileTransitionCost(
    run.prevZone,
    run.prevDensity,
    run.newZone,
    run.newDensity,
    ctx.config,
  );
  for (let tile = run.start; tile < end; tile++) {
    if (ctx.consumedUndoTiles.has(tile)) continue;
    if (!isExactRevertedUndoTile(tile, run, ctx.zoneResult)) continue;
    ctx.consumedUndoTiles.add(tile);
    recordRolledBackZoneTile(tile, run, ctx);
    acc.waiver += revertTileCost;
    acc.origZoneCost += origTileCost;
    if (isUndoRevertedPrepaidForestTile(tile, run, ctx)) acc.forestTiles += 1;
  }
}

function cancelZoneUndoConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
): number {
  const win = ctx.zoneUndoWindowsMap.get(prev.id);
  ctx.zoneUndoWindowsMap.delete(prev.id);
  if (!win) return 0;
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  if (ctx.serverNow > win.undoUntil && !isServerCancelled) return 0;
  const acc = { waiver: 0, origZoneCost: 0, forestTiles: 0 };
  for (const run of win.runs) {
    accumulateZoneUndoRunRollback(run, ctx, acc);
  }
  ctx.waivedRezoneCost.value += acc.waiver;
  const perTile = ctx.config.money.clearForestPerTile;
  const refundedForestTiles =
    perTile > 0 ? Math.min(acc.forestTiles, win.forestTilesPaid, ctx.paidForestCredit.value) : 0;
  ctx.paidForestCredit.value -= refundedForestTiles;
  return Math.min(win.paid, acc.origZoneCost + refundedForestTiles * perTile);
}

function cancelBuildConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  if (isClearForestConstruction(prev)) {
    return cancelClearForestConstruction(ctx, refund);
  }
  if (ctx.zoneUndoWindowsMap.has(prev.id)) {
    return cancelZoneUndoConstruction(prev, ctx);
  }
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    return cancelFacilityBuildConstruction(prev, obj, ctx, refund);
  }
  const road = ctx.roadsMap.get(prev.objectId);
  if (road) {
    return cancelRoadBuildConstruction(prev, road, ctx, refund);
  }
  if (ctx.railsMap.delete(prev.objectId)) {
    return refund;
  }
  if (isZoneUndoWindowConstruction(prev, ctx)) {
    return cancelZoneUndoConstruction(prev, ctx);
  }
  return 0;
}

function applySingleConstructionCancel(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
): number {
  if (prev.kind === 'demolish') {
    return 0;
  }
  const refund = computeCancelRefund(prev, ctx.serverNow, ctx.serverCancelledIds);
  if (prev.kind === 'upgrade') {
    return cancelUpgradeConstruction(prev, ctx, refund);
  }
  return cancelBuildConstruction(prev, ctx, refund);
}

function applyConstructionsCancel(ctx: ConstructionsCancelContext, clips: ClipCollector): number {
  let validCancelRefund = 0;
  for (const cancelId of ctx.cancelledIdSet) {
    const prev = ctx.constructionsMap.get(cancelId);
    if (!prev) {
      clips.add('UNKNOWN_CANCELLED_CONSTRUCTION');
      continue;
    }
    validCancelRefund += applySingleConstructionCancel(prev, ctx);
    ctx.constructionsMap.delete(cancelId);
  }
  return validCancelRefund;
}

function collectDedupedObjectSpeedupSec(
  constructionsMap: Map<number, SyncConstruction>,
  upserts: readonly SyncConstruction[],
  cancelledIdSet: ReadonlySet<number>,
  adSpeedups: Readonly<Record<number, number>>,
): Map<number, number> {
  const targetByConstructionId = new Map<number, number>();
  for (const c of constructionsMap.values()) {
    targetByConstructionId.set(c.id, c.objectId);
  }
  for (const raw of upserts) {
    if (!cancelledIdSet.has(raw.id) && !targetByConstructionId.has(raw.id)) {
      targetByConstructionId.set(raw.id, raw.objectId);
    }
  }
  const byObjectId = new Map<number, number>();
  for (const [constructionId, objectId] of targetByConstructionId.entries()) {
    const sec = Object.hasOwn(adSpeedups, constructionId) ? (adSpeedups[constructionId] ?? 0) : 0;
    if (sec > 0) {
      byObjectId.set(objectId, (byObjectId.get(objectId) ?? 0) + sec);
    }
  }
  return byObjectId;
}

interface VerifiedFacilityUpgradeMeta {
  readonly fromSubtype: string;
  readonly fromLevel: number;
  readonly fromAnchorX: number;
  readonly fromAnchorY: number;
  readonly fromWidth: number;
  readonly fromDepth: number;
  readonly toLevel: number;
  readonly targetRect: FacilityFootprintRect;
  readonly durationSec: number;
  readonly clearedForestTiles: readonly number[];
}

interface FacilityApplyParams {
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: ReadonlyMap<number, SyncRoadSegment>;
  railsMap: ReadonlyMap<number, SyncRailSegment>;
  zoneGrid: Uint8Array;
  existingBuildings: readonly SyncBuilding[];
  constructionsMap: Map<number, SyncConstruction>;
  changes: SyncChanges;
  levelIdx: number;
  cityClimate: Climate | undefined;
  isBaselineRebuild: boolean;
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  terrain: SimTerrainView | undefined;
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
  config: BalanceConfig;
}

function fillFacilityOccupancyRect(
  occupancy: Uint32Array,
  rect: FacilityFootprintRect,
  value: number,
  matchId?: number,
): void {
  for (let dy = 0; dy < rect.depth; dy++) {
    const row = (rect.anchorY + dy) * MAP_GRID_SIZE;
    for (let dx = 0; dx < rect.width; dx++) {
      const idx = row + rect.anchorX + dx;
      if (idx < 0 || idx >= MAP_TILE_COUNT) continue;
      if (matchId === undefined || occupancy[idx] === matchId) {
        occupancy[idx] = value;
      }
    }
  }
}

function buildFacilityOccupancyGrid(
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
): Uint32Array {
  const occupancy = new Uint32Array(MAP_TILE_COUNT);
  for (const obj of objectsMap.values()) {
    fillFacilityOccupancyRect(occupancy, obj, obj.id);
  }
  return occupancy;
}

function collectBaselineUpgradingIds(params: FacilityApplyParams): ReadonlySet<number> | undefined {
  if (!params.isBaselineRebuild) return undefined;
  const ids = new Set<number>();
  for (const c of params.changes.constructionsUpsert) {
    if (c.kind === 'upgrade' && c.toLevel >= 1 && c.toLevel <= 3) {
      ids.add(c.objectId);
    }
  }
  return ids;
}

function deleteConstructionsForObject(
  constructionsMap: Map<number, SyncConstruction>,
  objectId: number,
): void {
  for (const [id, item] of constructionsMap.entries()) {
    if (item.objectId === objectId) {
      constructionsMap.delete(id);
    }
  }
}

function removeFacilities(params: FacilityApplyParams): void {
  for (const id of params.changes.objectsRemove) {
    const removed = params.objectsMap.get(id);
    if (removed) {
      markRemovedFacilityForestCleared(removed, params.terrain, params.clearedForestSet);
    }
    params.objectsMap.delete(id);
    deleteConstructionsForObject(params.constructionsMap, id);
  }
}

function trackFacilityUncoveredForest(
  params: FacilityApplyParams,
  targetObj: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  facilityUncoveredForestById: Map<number, number>,
): number[] {
  if (!params.terrain || !params.preExistingCovered || !params.requiredForestOut) return [];
  const added = new Set<number>();
  collectNewFacilityForestTiles(targetObj, prev, params.preExistingCovered, params.terrain, added);
  const newlyAdded: number[] = [];
  for (const tile of added) {
    if (!params.requiredForestOut.has(tile)) {
      params.requiredForestOut.add(tile);
      newlyAdded.push(tile);
    }
  }
  if (newlyAdded.length > 1) {
    newlyAdded.sort((a, b) => a - b);
  }
  addCostById(facilityUncoveredForestById, targetObj.id, newlyAdded.length);
  return newlyAdded;
}

function isPlantReplacementMutation(mutation: Exclude<FacilityMutationKind, 'rejected'>): boolean {
  return mutation === 'upgrade' || mutation === 'downgrade' || mutation === 'replace_kind';
}

function isBrushFacilityKind(kind: SyncFacilityObject['kind']): boolean {
  return kind === 'park' || kind === 'waste_site';
}

function updateFacilityOccupancyAfterVerify(
  occupancy: Uint32Array,
  prev: SyncFacilityObject | undefined,
  raw: SyncFacilityObject,
  verified: SyncFacilityObject,
): void {
  if (prev) {
    fillFacilityOccupancyRect(occupancy, prev, 0, prev.id);
  }
  fillFacilityOccupancyRect(occupancy, verified, verified.id);
  if (verified.status === 'upgrading') {
    fillFacilityOccupancyRect(occupancy, raw, verified.id);
  }
}

function settleAcceptedFacilityOutcome(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  outcome: VerifiedFacilityOutcome,
  params: FacilityApplyParams,
  acc: {
    facilityBuildCostById: Map<number, number>;
    facilityUpgradeCostById: Map<number, number>;
    facilityUpgradeMetaById: Map<number, VerifiedFacilityUpgradeMeta>;
    facilityUncoveredForestById: Map<number, number>;
    facilityOccupancy: Uint32Array | undefined;
  },
): void {
  if (outcome.mutation === 'morphed') {
    deleteConstructionsForObject(params.constructionsMap, outcome.verified.id);
  } else if (outcome.consumedConstructionId !== undefined) {
    const consumed = params.constructionsMap.get(outcome.consumedConstructionId);
    if (!consumed || params.serverNow > consumed.undoUntil) {
      params.constructionsMap.delete(outcome.consumedConstructionId);
    }
  }
  const clearedForestTiles = trackFacilityUncoveredForest(
    params,
    raw,
    prev,
    acc.facilityUncoveredForestById,
  );
  if (isPlantReplacementMutation(outcome.mutation) && prev !== undefined) {
    addCostById(acc.facilityUpgradeCostById, outcome.verified.id, outcome.buildCost);
    acc.facilityUpgradeMetaById.set(outcome.verified.id, {
      fromSubtype: prev.subtype,
      fromLevel: prev.level,
      fromAnchorX: prev.anchorX,
      fromAnchorY: prev.anchorY,
      fromWidth: prev.width,
      fromDepth: prev.depth,
      toLevel: raw.level,
      targetRect: {
        anchorX: raw.anchorX,
        anchorY: raw.anchorY,
        width: raw.width,
        depth: raw.depth,
      },
      durationSec: outcome.durationSec,
      clearedForestTiles: clearedForestTiles.slice(0, MAX_ROLLBACK_CLEARED_FOREST_TILES),
    });
  } else {
    addCostById(acc.facilityBuildCostById, outcome.verified.id, outcome.buildCost);
  }
  if (acc.facilityOccupancy) {
    updateFacilityOccupancyAfterVerify(acc.facilityOccupancy, prev, raw, outcome.verified);
  }
  params.objectsMap.set(outcome.verified.id, outcome.verified);
}

function tryReserveBrushTileBudget(
  raw: SyncFacilityObject,
  budget: { used: number; max: number },
  clips: ClipCollector,
): boolean {
  if (!isBrushFacilityKind(raw.kind)) return true;
  const area = Math.max(0, raw.width) * Math.max(0, raw.depth);
  if (budget.used + area > budget.max) {
    clips.add('FACILITY_REJECTED');
    return false;
  }
  budget.used += area;
  return true;
}

function createFacilityBatchContext(params: FacilityApplyParams) {
  const hasUpserts = params.changes.objectsUpsert.length > 0;
  const facilityOccupancy = hasUpserts ? buildFacilityOccupancyGrid(params.objectsMap) : undefined;
  const terrainBatchCache =
    hasUpserts && params.terrain ? createFacilityTerrainBatchCache() : undefined;
  const baselineUpgradingIds = hasUpserts ? collectBaselineUpgradingIds(params) : undefined;
  return {
    acc: {
      facilityBuildCostById: new Map<number, number>(),
      facilityUpgradeCostById: new Map<number, number>(),
      facilityUpgradeMetaById: new Map<number, VerifiedFacilityUpgradeMeta>(),
      facilityUncoveredForestById: new Map<number, number>(),
      facilityOccupancy,
    },
    baselineUpgradingIds,
    brushBudget: {
      used: 0,
      max: params.isBaselineRebuild ? MAP_TILE_COUNT : MAX_INCOMING_FACILITY_BRUSH_TILES,
    },
    verifyCtx: {
      ...params,
      ...(terrainBatchCache ? { terrainBatchCache } : {}),
      ...(facilityOccupancy ? { facilityOccupancy } : {}),
    },
  };
}

function applyFacilityChanges(
  params: FacilityApplyParams,
  clips: ClipCollector,
): {
  objects: SyncFacilityObject[];
  objectsMap: Map<number, SyncFacilityObject>;
  facilityBuildCostFloor: number;
  facilityBuildCostById: Map<number, number>;
  facilityUpgradeCostById: Map<number, number>;
  facilityUpgradeMetaById: Map<number, VerifiedFacilityUpgradeMeta>;
  facilityUncoveredForestById: Map<number, number>;
} {
  const { objectsMap } = params;
  removeFacilities(params);
  let facilityBuildCostFloor = 0;
  const { acc, baselineUpgradingIds, brushBudget, verifyCtx } = createFacilityBatchContext(params);

  for (const raw of params.changes.objectsUpsert) {
    const prev = objectsMap.get(raw.id);
    const mutation = classifyFacilityMutation(raw, prev, params.config);
    if (mutation === 'rejected') {
      clips.add('FACILITY_REJECTED');
      continue;
    }
    if (!tryReserveBrushTileBudget(raw, brushBudget, clips)) continue;
    if (!validateFacilityUpsertAllowed(raw, verifyCtx, clips)) continue;
    const outcome = verifySingleFacility(
      raw,
      prev,
      mutation,
      { ...params, isBaselineUpgrading: baselineUpgradingIds?.has(raw.id) ?? false },
      clips,
    );
    facilityBuildCostFloor += outcome.buildCost;
    settleAcceptedFacilityOutcome(raw, prev, outcome, params, acc);
  }

  return {
    objects: sortedValuesById(objectsMap),
    objectsMap,
    facilityBuildCostFloor,
    facilityBuildCostById: acc.facilityBuildCostById,
    facilityUpgradeCostById: acc.facilityUpgradeCostById,
    facilityUpgradeMetaById: acc.facilityUpgradeMetaById,
    facilityUncoveredForestById: acc.facilityUncoveredForestById,
  };
}

interface FacilityCompletionResult {
  readonly status: SyncFacilityObject['status'];
  readonly finishAt: number;
  readonly keepPrevSpec: boolean;
}

function resolvePrematureUpgrade(
  rawStatus: SyncFacilityObject['status'],
  finishAt: number,
  clips: ClipCollector,
): FacilityCompletionResult {
  if (rawStatus === 'active' || rawStatus === 'demolishing') {
    clips.add('PREMATURE_COMPLETION');
  }
  return { status: 'upgrading', finishAt, keepPrevSpec: true };
}

function resolvePrematureFacility(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    prevOperational: boolean;
    isBaselineUpgrading: boolean;
    finishAt: number;
  },
  clips: ClipCollector,
): FacilityCompletionResult {
  if (
    isPlantReplacementMutation(params.mutation) &&
    params.prev !== undefined &&
    params.prevOperational
  ) {
    return resolvePrematureUpgrade(params.raw.status, params.finishAt, clips);
  }
  if (
    params.isBaselineUpgrading &&
    params.raw.kind === 'utility_plant' &&
    params.raw.status === 'upgrading'
  ) {
    return { status: 'upgrading', finishAt: params.finishAt, keepPrevSpec: false };
  }
  if (isObjectOperational(params.raw.status)) {
    // 未到服务端认定完工时刻却上报任何生效状态（active / upgrading / demolishing），一律强制降回在建态。
    clips.add('PREMATURE_COMPLETION');
    return { status: 'constructing', finishAt: params.finishAt, keepPrevSpec: false };
  }
  return { status: params.raw.status, finishAt: params.finishAt, keepPrevSpec: false };
}

function resolveUnchangedOperationalStatus(
  prevStatus: SyncFacilityObject['status'],
  rawStatus: SyncFacilityObject['status'],
): SyncFacilityObject['status'] {
  if (rawStatus === 'demolishing') return 'demolishing';
  if (prevStatus === 'demolishing' && rawStatus === 'active') return 'active';
  return prevStatus;
}

function resolveOperationalFacilityShortcut(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  finishAt: number,
): FacilityCompletionResult | undefined {
  if (!prev || !isObjectOperational(prev.status)) return undefined;
  if (isPlantReplacementMutation(mutation) && raw.status === 'upgrading') {
    return { status: 'upgrading', finishAt, keepPrevSpec: true };
  }
  return undefined;
}

function resolveFacilityCompletion(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    isBaselineUpgrading: boolean;
    startedAt: number;
    minFinishAt: number;
    serverNow: number;
  },
  clips: ClipCollector,
): FacilityCompletionResult {
  if (params.prev && isObjectOperational(params.prev.status) && params.mutation === 'unchanged') {
    return {
      status: resolveUnchangedOperationalStatus(params.prev.status, params.raw.status),
      finishAt: Math.max(params.startedAt, params.prev.finishAt),
      keepPrevSpec: false,
    };
  }
  let finishAt = params.raw.finishAt;
  if (finishAt < params.minFinishAt) {
    finishAt = params.minFinishAt;
    clips.add('FINISH_AT_CLAMPED');
  }
  const shortcut = resolveOperationalFacilityShortcut(
    params.raw,
    params.prev,
    params.mutation,
    finishAt,
  );
  if (shortcut) return shortcut;
  if (params.minFinishAt > params.serverNow) {
    const prevOperational = params.prev !== undefined && isObjectOperational(params.prev.status);
    return resolvePrematureFacility(
      {
        raw: params.raw,
        prev: params.prev,
        mutation: params.mutation,
        prevOperational,
        isBaselineUpgrading: params.isBaselineUpgrading,
        finishAt,
      },
      clips,
    );
  }
  const settledFinishAt =
    params.raw.status === 'active' && finishAt > params.serverNow
      ? Math.max(params.startedAt, params.minFinishAt)
      : finishAt;
  return { status: params.raw.status, finishAt: settledFinishAt, keepPrevSpec: false };
}

function isMatchingUpgradeConstruction(
  item: SyncConstruction,
  raw: SyncFacilityObject,
  prevLevel: number,
): boolean {
  return (
    item.objectId === raw.id &&
    item.kind === 'upgrade' &&
    item.fromLevel === prevLevel &&
    item.toLevel === raw.level
  );
}

function findPendingUpgradeConstruction(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
): SyncConstruction | undefined {
  if (prev?.status !== 'upgrading') return undefined;
  let matched: SyncConstruction | undefined;
  for (const item of constructionsMap.values()) {
    if (!isMatchingUpgradeConstruction(item, raw, prev.level)) continue;
    if (!matched || item.startedAt >= matched.startedAt) {
      matched = item;
    }
  }
  return matched;
}

interface SingleFacilityVerifyParams {
  constructionsMap: Map<number, SyncConstruction>;
  isBaselineUpgrading: boolean;
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  config: BalanceConfig;
}

interface VerifiedFacilityOutcome {
  verified: SyncFacilityObject;
  buildCost: number;
  durationSec: number;
  mutation: Exclude<FacilityMutationKind, 'rejected'>;
  consumedConstructionId: number | undefined;
}

function resolveFacilityCostAndStart(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  params: SingleFacilityVerifyParams,
  clips: ClipCollector,
): { activeUpgrade: SyncConstruction | undefined; buildCost: number; startedAt: number } {
  const activeUpgrade = isPlantReplacementMutation(mutation)
    ? findPendingUpgradeConstruction(params.constructionsMap, raw, prev)
    : undefined;
  const rawDeltaCost = computeFacilityMutationCost(raw, prev, mutation, params.config);
  const buildCost = activeUpgrade ? Math.max(0, rawDeltaCost - activeUpgrade.paid) : rawDeltaCost;
  const inheritedStart = mutation === 'unchanged' ? prev?.startedAt : activeUpgrade?.startedAt;
  const startedAt = resolveVerifiedStartedAt(
    raw.startedAt,
    inheritedStart,
    params.windowStart,
    params.serverNow,
    clips,
  );
  return { activeUpgrade, buildCost, startedAt };
}

function buildVerifiedFacilityObject(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  startedAt: number,
  completion: FacilityCompletionResult,
): SyncFacilityObject {
  const base = completion.keepPrevSpec && prev ? prev : raw;
  return {
    ...base,
    id: raw.id,
    startedAt,
    finishAt: completion.finishAt,
    status: completion.status,
  };
}

function verifySingleFacility(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  mutation: Exclude<FacilityMutationKind, 'rejected'>,
  params: SingleFacilityVerifyParams,
  clips: ClipCollector,
): VerifiedFacilityOutcome {
  const { activeUpgrade, buildCost, startedAt } = resolveFacilityCostAndStart(
    raw,
    prev,
    mutation,
    params,
    clips,
  );
  const speedupMs = (params.objectSpeedupSec.get(raw.id) ?? 0) * MS_PER_SEC;
  const durationSec = computeFacilityMutationDurationSec(raw, prev, mutation, params.config);
  const minFinishAt = computeMinFinishAt(startedAt, durationSec * MS_PER_SEC, speedupMs);
  const completion = resolveFacilityCompletion(
    {
      raw,
      prev,
      mutation,
      isBaselineUpgrading: params.isBaselineUpgrading,
      startedAt,
      minFinishAt,
      serverNow: params.serverNow,
    },
    clips,
  );
  return {
    verified: buildVerifiedFacilityObject(raw, prev, startedAt, completion),
    buildCost,
    durationSec,
    mutation,
    consumedConstructionId:
      activeUpgrade && !completion.keepPrevSpec ? activeUpgrade.id : undefined,
  };
}

function resolveVerifiedStartedAt(
  reported: number,
  prevStartedAt: number | undefined,
  windowStart: number,
  serverNow: number,
  clips: ClipCollector,
): number {
  if (prevStartedAt !== undefined) {
    return prevStartedAt;
  }
  const clamped = clampInt(reported, windowStart, serverNow);
  if (clamped !== reported) {
    clips.add('STARTED_AT_CLAMPED');
  }
  return clamped;
}

function computeMinFinishAt(startedAt: number, durationMs: number, speedupMs: number): number {
  return startedAt + Math.max(0, durationMs - speedupMs);
}

interface BatchZoneUndoDiff {
  readonly runs: VerifiedZoneUndoRun[];
  readonly forestTilesPaid: number;
  consumed: boolean;
}

interface ConstructionsUpsertContext {
  constructionsMap: Map<number, SyncConstruction>;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  batchZoneUndoDiff: BatchZoneUndoDiff;
  isBaselineRebuild: boolean;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  buildingsMap: Map<number, SyncBuilding>;
  vacatingBuildings: readonly SyncBuilding[];
  cancelledIdSet: ReadonlySet<number>;
  remainingBuildCostByObjectId: Map<number, number>;
  remainingUpgradeCostByObjectId: Map<number, number>;
  remainingBuildForestCost: { value: number };
  remainingBuildForestCostById: Map<number, number>;
  remainingIndependentClearForestCost: { value: number };
  remainingZoneBuildCost: { value: number };
  roadUpgradeCostFloor: { value: number };
  effectiveClearedForestTiles: number;
  roadUncoveredForestById: ReadonlyMap<number, number>;
  facilityUncoveredForestById: ReadonlyMap<number, number>;
  facilityUpgradeMetaById: ReadonlyMap<number, VerifiedFacilityUpgradeMeta>;
  cityLevel: number;
  terrain: SimTerrainView | undefined;
  occupancy: MutableRoadOccupancy | undefined;
  windowStart: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  config: BalanceConfig;
}

function isClearForestConstruction(
  item: Pick<SyncConstruction, 'kind' | 'fromLevel' | 'toLevel'>,
): boolean {
  return item.kind === 'build' && item.fromLevel === 0 && item.toLevel === 0;
}

function isZoneUndoWindowConstruction(
  item: Pick<SyncConstruction, 'id' | 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  entityMaps: {
    objectsMap: ReadonlyMap<number, SyncFacilityObject>;
    roadsMap: ReadonlyMap<number, SyncRoadSegment>;
    railsMap: ReadonlyMap<number, SyncRailSegment>;
  },
): boolean {
  return (
    item.kind === 'build' &&
    item.fromLevel === 0 &&
    item.toLevel === 1 &&
    item.id === item.objectId &&
    !entityMaps.objectsMap.has(item.objectId) &&
    !entityMaps.roadsMap.has(item.objectId) &&
    !entityMaps.railsMap.has(item.objectId)
  );
}

function doesRoadOverlapVacating(
  road: SyncRoadSegment,
  vacating: readonly SyncBuilding[],
): boolean {
  if (vacating.length === 0) return false;
  for (const tile of road.tiles) {
    const x = tile & 255;
    const y = tile >> 8;
    for (const b of vacating) {
      if (x >= b.anchorX && x < b.anchorX + b.width && y >= b.anchorY && y < b.anchorY + b.depth) {
        return true;
      }
    }
  }
  return false;
}

function doesFacilityOverlapVacating(
  rect: FacilityFootprintRect,
  vacating: readonly SyncBuilding[],
): boolean {
  for (const b of vacating) {
    const overlapX = rect.anchorX < b.anchorX + b.width && rect.anchorX + rect.width > b.anchorX;
    const overlapY = rect.anchorY < b.anchorY + b.depth && rect.anchorY + rect.depth > b.anchorY;
    if (overlapX && overlapY) return true;
  }
  return false;
}

function resolveRoadConstructionDurationSec(
  item: Pick<SyncConstruction, 'kind' | 'toLevel'>,
  road: SyncRoadSegment,
  ctx: ConstructionsUpsertContext,
): number {
  const target =
    item.kind === 'upgrade'
      ? (decodeRoadLevelCode(item.toLevel) ?? { grade: road.grade, elevated: road.elevated })
      : { grade: road.grade, elevated: road.elevated };
  const baseSec = computeRoadBaseDurationSec(
    target.grade,
    target.elevated,
    getEffectiveSegmentLength(road),
    ctx.config,
  );
  let roadSec = baseSec;
  if (item.kind === 'upgrade') {
    const costs = computeRoadUpgradeCosts({
      road,
      targetGrade: target.grade,
      targetElevated: target.elevated,
      terrain: ctx.terrain,
      occupancy: ctx.occupancy,
      config: ctx.config,
    });
    if (costs.deltaCost > 0 && costs.fullCost > 0) {
      roadSec = Math.max(1, mulDivCeil(baseSec, costs.deltaCost, costs.fullCost));
    }
  }
  if (doesRoadOverlapVacating(road, ctx.vacatingBuildings)) {
    return Math.max(roadSec, ctx.config.time.constructionSec.expropriateOrDisconnectVacate);
  }
  return roadSec;
}

function resolveFacilityConstructionBaseSec(
  item: Pick<SyncConstruction, 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  config: BalanceConfig,
): number {
  if (item.kind === 'upgrade' && item.toLevel > 0) {
    if (obj.kind === 'utility_plant' && item.toLevel > item.fromLevel && item.fromLevel >= 1) {
      return computeUtilityUpgradeMinDurationSec(obj, item.fromLevel, item.toLevel, config);
    }
    return getFacilityConstructionSec({ ...obj, level: item.toLevel }, config);
  }
  return getFacilityConstructionSec(obj, config);
}

function resolveFacilityConstructionDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  ctx: ConstructionsUpsertContext,
): number {
  const upgradeMeta =
    item.kind === 'upgrade' ? ctx.facilityUpgradeMetaById.get(item.objectId) : undefined;
  const footprintRect = upgradeMeta?.targetRect ?? obj;
  const baseSec = upgradeMeta
    ? upgradeMeta.durationSec
    : resolveFacilityConstructionBaseSec(item, obj, ctx.config);
  const sec = doesFacilityOverlapVacating(footprintRect, ctx.vacatingBuildings)
    ? Math.max(baseSec, ctx.config.time.constructionSec.expropriateOrDisconnectVacate)
    : baseSec;
  return sec * MS_PER_SEC;
}

function resolveConstructionDurationMs(
  item: Pick<SyncConstruction, 'id' | 'objectId' | 'kind' | 'fromLevel' | 'toLevel' | 'paid'>,
  ctx: ConstructionsUpsertContext,
): number {
  if (item.kind === 'demolish') return 0;
  if (isClearForestConstruction(item)) {
    const perTileCost = ctx.config.money.clearForestPerTile;
    const tiles = perTileCost > 0 ? Math.floor(item.paid / perTileCost) : 0;
    return tiles * ctx.config.time.constructionSec.clearForestPerTile * MS_PER_SEC;
  }
  const obj = ctx.objectsMap.get(item.objectId);
  if (obj) return resolveFacilityConstructionDurationMs(item, obj, ctx);
  const road = ctx.roadsMap.get(item.objectId);
  if (road) return resolveRoadConstructionDurationSec(item, road, ctx) * MS_PER_SEC;
  if (isZoneUndoWindowConstruction(item, ctx)) {
    return ctx.config.time.operation.undoWindowSec * MS_PER_SEC;
  }
  return 0;
}

function shouldClampSplitUpgradeDuration(
  itemKind: SyncConstruction['kind'],
  obj: SyncFacilityObject,
  hasUpgradeMeta: boolean,
  isBaselineRebuild: boolean,
): boolean {
  return (
    itemKind === 'upgrade' &&
    !hasUpgradeMeta &&
    !isBaselineRebuild &&
    obj.status === 'upgrading' &&
    obj.finishAt >= obj.startedAt
  );
}

function resolveFacilityMaxDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  obj: SyncFacilityObject,
  durationMs: number,
  ctx: ConstructionsUpsertContext,
): number {
  const upgradeMeta =
    item.kind === 'upgrade' ? ctx.facilityUpgradeMetaById.get(item.objectId) : undefined;
  const facForestTiles = ctx.facilityUncoveredForestById.get(item.objectId) ?? 0;
  const forestExtraMs =
    facForestTiles * ctx.config.time.constructionSec.clearForestPerTile * MS_PER_SEC;
  const verifiedToLevel = upgradeMeta ? upgradeMeta.toLevel : item.toLevel;
  const fullSec =
    item.kind === 'upgrade' && verifiedToLevel > 0
      ? getFacilityConstructionSec({ ...obj, level: verifiedToLevel }, ctx.config)
      : 0;
  let maxMs = Math.max(durationMs, fullSec * MS_PER_SEC) + forestExtraMs;
  if (doesFacilityOverlapVacating(upgradeMeta?.targetRect ?? obj, ctx.vacatingBuildings)) {
    maxMs = Math.max(
      maxMs,
      ctx.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC,
    );
  }
  if (
    shouldClampSplitUpgradeDuration(
      item.kind,
      obj,
      upgradeMeta !== undefined,
      ctx.isBaselineRebuild,
    )
  ) {
    maxMs = Math.min(maxMs, Math.max(durationMs, obj.finishAt - obj.startedAt));
  }
  return maxMs;
}

function resolveMaxConstructionDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'fromLevel' | 'toLevel'>,
  durationMs: number,
  ctx: ConstructionsUpsertContext,
): number {
  if (isClearForestConstruction(item)) {
    return durationMs;
  }
  if (item.kind === 'build' && ctx.roadsMap.has(item.objectId)) {
    const roadForestTiles = ctx.roadUncoveredForestById.get(item.objectId) ?? 0;
    const forestExtraMs =
      roadForestTiles * ctx.config.time.constructionSec.clearForestPerTile * MS_PER_SEC;
    return durationMs + forestExtraMs;
  }
  const obj = ctx.objectsMap.get(item.objectId);
  if (obj) {
    return resolveFacilityMaxDurationMs(item, obj, durationMs, ctx);
  }
  return durationMs;
}

function clampConstructionFinishAt(
  item: Pick<SyncConstruction, 'id' | 'objectId' | 'kind' | 'fromLevel' | 'toLevel' | 'paid'>,
  startedAt: number,
  reportedFinishAt: number,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  const durationMs = resolveConstructionDurationMs(item, ctx);
  if (durationMs === 0) {
    if (reportedFinishAt !== startedAt) {
      clips.add('FINISH_AT_CLAMPED');
    }
    return startedAt;
  }
  const speedupSec =
    !isZoneUndoWindowConstruction(item, ctx) && Object.hasOwn(ctx.adSpeedups, item.id)
      ? (ctx.adSpeedups[item.id] ?? 0)
      : 0;
  const speedupMs = speedupSec * MS_PER_SEC;
  const minFinishAt = computeMinFinishAt(startedAt, durationMs, speedupMs);
  const maxDurationMs = resolveMaxConstructionDurationMs(item, durationMs, ctx);
  const maxFinishAt = startedAt + Math.max(0, maxDurationMs - speedupMs);
  const clamped = clampInt(reportedFinishAt, minFinishAt, maxFinishAt);
  if (clamped !== reportedFinishAt) {
    clips.add('FINISH_AT_CLAMPED');
  }
  return clamped;
}

function updateExistingConstruction(
  prev: SyncConstruction,
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  if (isSettledRoadUpgrade(prev, ctx.roadsMap)) {
    return;
  }
  const clampedFinishAt = clampConstructionFinishAt(prev, prev.startedAt, raw.finishAt, ctx, clips);
  const nextFinishAt = Math.min(prev.finishAt, clampedFinishAt);
  if (nextFinishAt !== clampedFinishAt) {
    clips.add('FINISH_AT_CLAMPED');
  }
  ctx.constructionsMap.set(prev.id, { ...prev, finishAt: nextFinishAt });
}

function canAcceptZoneUndoWindowConstruction(ctx: ConstructionsUpsertContext): boolean {
  return (
    !ctx.isBaselineRebuild &&
    !ctx.batchZoneUndoDiff.consumed &&
    ctx.batchZoneUndoDiff.runs.length > 0 &&
    ctx.zoneUndoWindowsMap.size < MAX_ZONE_UNDO_WINDOWS
  );
}

function hasConstructionTarget(raw: SyncConstruction, ctx: ConstructionsUpsertContext): boolean {
  if (isClearForestConstruction(raw)) {
    return ctx.effectiveClearedForestTiles > 0;
  }
  if (raw.kind === 'demolish' && ctx.buildingsMap.has(raw.objectId)) {
    return true;
  }
  if (
    ctx.objectsMap.has(raw.objectId) ||
    ctx.roadsMap.has(raw.objectId) ||
    ctx.railsMap.has(raw.objectId)
  ) {
    return true;
  }
  return isZoneUndoWindowConstruction(raw, ctx) && canAcceptZoneUndoWindowConstruction(ctx);
}

function consumeFromCostMap(map: Map<number, number>, id: number, requested: number): number {
  const avail = map.get(id) ?? 0;
  const taken = Math.min(requested, avail);
  map.set(id, avail - taken);
  return taken;
}

function consumeBuildForestCostForObject(
  objectId: number,
  needed: number,
  ctx: ConstructionsUpsertContext,
): number {
  if (needed <= 0) return 0;
  const ownAvail = ctx.remainingBuildForestCostById.get(objectId) ?? 0;
  const fromForest = Math.min(needed, ctx.remainingBuildForestCost.value, ownAvail);
  if (fromForest > 0) {
    ctx.remainingBuildForestCostById.set(objectId, ownAvail - fromForest);
    ctx.remainingBuildForestCost.value -= fromForest;
  }
  return fromForest;
}

function allocateBuildConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): number {
  let paid = consumeFromCostMap(ctx.remainingBuildCostByObjectId, raw.objectId, raw.paid);
  if (paid < raw.paid && (ctx.roadsMap.has(raw.objectId) || ctx.objectsMap.has(raw.objectId))) {
    paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
  }
  return paid;
}

function allocateConstructionPaid(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): number {
  let paid: number;
  if (raw.kind === 'demolish') {
    paid = 0;
  } else if (isClearForestConstruction(raw)) {
    paid = Math.min(raw.paid, ctx.remainingIndependentClearForestCost.value);
    ctx.remainingIndependentClearForestCost.value -= paid;
  } else if (raw.kind === 'upgrade') {
    paid = consumeFromCostMap(ctx.remainingUpgradeCostByObjectId, raw.objectId, raw.paid);
    if (paid < raw.paid && ctx.objectsMap.has(raw.objectId)) {
      paid += consumeBuildForestCostForObject(raw.objectId, raw.paid - paid, ctx);
    }
  } else if (isZoneUndoWindowConstruction(raw, ctx)) {
    paid = Math.min(raw.paid, ctx.remainingZoneBuildCost.value);
    ctx.remainingZoneBuildCost.value -= paid;
  } else {
    paid = allocateBuildConstructionPaid(raw, ctx);
  }
  if (paid !== raw.paid) {
    clips.add('CONSTRUCTION_PAID_CLAMPED');
  }
  return paid;
}

function hasPendingRoadUpgrade(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  roadId: number,
  currentLevel: number,
): boolean {
  for (const c of constructionsMap.values()) {
    if (c.objectId === roadId && c.kind === 'upgrade' && c.toLevel !== currentLevel) {
      return true;
    }
  }
  return false;
}

function hasPendingFacilityUpgrade(
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  objectId: number,
): boolean {
  for (const c of constructionsMap.values()) {
    if (c.objectId === objectId && c.kind === 'upgrade') {
      return true;
    }
  }
  return false;
}

function prepareRoadUpgradeConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): { accepted: true; fromLevel: number } | { accepted: false } {
  if (raw.kind !== 'upgrade') return { accepted: true, fromLevel: raw.fromLevel };
  const road = ctx.roadsMap.get(raw.objectId);
  if (!road) return { accepted: true, fromLevel: raw.fromLevel };
  const authoritativeFromLevel = encodeRoadLevelCode(road.grade, road.elevated);
  const target = decodeRoadLevelCode(raw.toLevel);
  if (
    !target ||
    raw.toLevel === authoritativeFromLevel ||
    ctx.cityLevel < getRoadUnlockLevel(target.grade) ||
    hasPendingRoadUpgrade(ctx.constructionsMap, road.id, authoritativeFromLevel)
  ) {
    return { accepted: false };
  }
  deleteSettledRoadUpgradesForRoad(ctx.constructionsMap, road);
  const { deltaCost } = computeRoadUpgradeCosts({
    road,
    targetGrade: target.grade,
    targetElevated: target.elevated,
    terrain: ctx.terrain,
    occupancy: ctx.occupancy,
    config: ctx.config,
  });
  ctx.roadUpgradeCostFloor.value += deltaCost;
  addCostById(ctx.remainingUpgradeCostByObjectId, road.id, deltaCost);
  return { accepted: true, fromLevel: authoritativeFromLevel };
}

function prepareFacilityUpgradeConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): { accepted: true; fromLevel: number; toLevel: number } | { accepted: false } {
  if (raw.kind !== 'upgrade') {
    return { accepted: true, fromLevel: raw.fromLevel, toLevel: raw.toLevel };
  }
  const obj = ctx.objectsMap.get(raw.objectId);
  if (!obj) {
    return { accepted: true, fromLevel: raw.fromLevel, toLevel: raw.toLevel };
  }
  if (hasPendingFacilityUpgrade(ctx.constructionsMap, obj.id)) {
    return { accepted: false };
  }
  const verifiedMeta = ctx.facilityUpgradeMetaById.get(obj.id);
  if (verifiedMeta) {
    return { accepted: true, fromLevel: verifiedMeta.fromLevel, toLevel: verifiedMeta.toLevel };
  }
  if (
    obj.status !== 'upgrading' ||
    !isUtilityUpgradeTargetLevelUnlocked(obj, raw.toLevel, ctx.cityLevel, ctx.config)
  ) {
    return { accepted: false };
  }
  if (ctx.isBaselineRebuild) {
    const { maxUpgradeCost, maxExpansionTiles } = computeBaselineUtilityUpgradeMaxCost(
      obj,
      raw.toLevel,
      ctx.cityLevel,
      ctx.config,
    );
    const forestAllowance =
      Math.min(maxExpansionTiles, ctx.effectiveClearedForestTiles) *
      ctx.config.money.clearForestPerTile;
    addCostById(ctx.remainingUpgradeCostByObjectId, obj.id, maxUpgradeCost + forestAllowance);
  }
  return { accepted: true, fromLevel: obj.level, toLevel: raw.toLevel };
}

function recordVerifiedZoneUndoWindow(
  normalized: SyncConstruction,
  undoUntil: number,
  paid: number,
  ctx: ConstructionsUpsertContext,
): void {
  ctx.zoneUndoWindowsMap.set(normalized.id, {
    constructionId: normalized.id,
    undoUntil,
    paid,
    forestTilesPaid: ctx.batchZoneUndoDiff.forestTilesPaid,
    runs: ctx.batchZoneUndoDiff.runs,
  });
  ctx.batchZoneUndoDiff.consumed = true;
}

function recordFacilityUpgradeRollback(
  construction: SyncConstruction,
  ctx: ConstructionsUpsertContext,
): void {
  if (construction.kind !== 'upgrade' || ctx.isBaselineRebuild) return;
  const meta = ctx.facilityUpgradeMetaById.get(construction.objectId);
  if (!meta || ctx.upgradeRollbacksMap.size >= MAX_FACILITY_UPGRADE_ROLLBACKS) return;
  ctx.upgradeRollbacksMap.set(construction.id, {
    constructionId: construction.id,
    facilityId: construction.objectId,
    fromSubtype: meta.fromSubtype,
    fromLevel: meta.fromLevel,
    fromAnchorX: meta.fromAnchorX,
    fromAnchorY: meta.fromAnchorY,
    fromWidth: meta.fromWidth,
    fromDepth: meta.fromDepth,
    clearedForestTiles: [...meta.clearedForestTiles],
  });
}

function insertNewConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  if (!hasConstructionTarget(raw, ctx) || ctx.constructionsMap.size >= MAX_CONSTRUCTIONS_PER_CITY) {
    clips.add('CONSTRUCTION_REJECTED');
    return;
  }
  const roadUpgrade = prepareRoadUpgradeConstruction(raw, ctx);
  if (!roadUpgrade.accepted) {
    clips.add('CONSTRUCTION_REJECTED');
    return;
  }
  const facUpgrade = prepareFacilityUpgradeConstruction(
    { ...raw, fromLevel: roadUpgrade.fromLevel },
    ctx,
  );
  if (!facUpgrade.accepted) {
    clips.add('CONSTRUCTION_REJECTED');
    return;
  }
  const normalized: SyncConstruction = {
    ...raw,
    fromLevel: facUpgrade.fromLevel,
    toLevel: facUpgrade.toLevel,
  };
  const startedAt = resolveVerifiedStartedAt(
    normalized.startedAt,
    undefined,
    ctx.windowStart,
    ctx.serverNow,
    clips,
  );
  const maxUndoUntil = startedAt + ctx.config.time.operation.undoWindowSec * MS_PER_SEC;
  const isZoneUndo = isZoneUndoWindowConstruction(normalized, ctx);
  const undoUntil = isZoneUndo
    ? Math.max(0, Math.min(normalized.undoUntil, maxUndoUntil))
    : maxUndoUntil;
  const paid = allocateConstructionPaid(normalized, ctx, clips);
  if (isZoneUndo) {
    recordVerifiedZoneUndoWindow(normalized, undoUntil, paid, ctx);
  }
  const finishAt = clampConstructionFinishAt(
    { ...normalized, paid },
    startedAt,
    normalized.finishAt,
    ctx,
    clips,
  );
  const inserted: SyncConstruction = { ...normalized, paid, startedAt, finishAt, undoUntil };
  ctx.constructionsMap.set(normalized.id, inserted);
  recordFacilityUpgradeRollback(inserted, ctx);
}

function applyConstructionsUpsert(
  upserts: readonly SyncConstruction[],
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  for (const raw of upserts) {
    if (ctx.cancelledIdSet.has(raw.id)) {
      clips.add('CONSTRUCTION_REJECTED');
      continue;
    }
    const prev = ctx.constructionsMap.get(raw.id);
    if (prev) {
      updateExistingConstruction(prev, raw, ctx, clips);
    } else {
      insertNewConstruction(raw, ctx, clips);
    }
  }
}

function getSaleCapMilli(saleCaps: VerifiedSaleCaps, key: string): number {
  if (!Object.hasOwn(saleCaps.ratesMilli, key)) return MAX_SALE_RATE_MILLI;
  const val = saleCaps.ratesMilli[key];
  if (val === undefined) return MAX_SALE_RATE_MILLI;
  return clampInt(val, 0, MAX_SALE_RATE_MILLI);
}

function computeJobClassDailyTax(
  jobsByStars: readonly [number, number, number, number],
  basePerJobStarPerDay: number,
  classKey: 'commercial' | 'industrial',
  saleCaps: VerifiedSaleCaps,
): number {
  let daily = 0;
  for (let s = 0; s < 4; s++) {
    const jobs = jobsByStars[s] ?? 0;
    if (jobs === 0) continue;
    const star = s + 1;
    const rateMilli = getSaleCapMilli(saleCaps, `${classKey}:${String(star)}`);
    const rawDaily = jobs * star * basePerJobStarPerDay;
    daily += mulDivCeil(rawDaily, rateMilli, MAX_SALE_RATE_MILLI);
  }
  return daily;
}

function computeAgrDailyNormalTax(
  agriculturalTiles: number,
  levelIdx: number,
  hasAgriTechPark: boolean,
  saleCaps: VerifiedSaleCaps,
  config: BalanceConfig,
): number {
  const agrStarCaps = hasAgriTechPark
    ? config.experience.agrStarCapsWithTechPark
    : config.experience.agrStarCaps;
  const agrMaxStar = agrStarCaps[levelIdx] ?? 1;
  const agrOutputBase =
    agriculturalTiles * config.growth.lowDensityBasePerTile.agricultureOutputPerDay;
  const agrOutput = hasAgriTechPark
    ? mulDivCeil(
        agrOutputBase,
        config.growth.lowDensityBasePerTile.agricultureTechParkOutputMultiplierBps,
        BPS_SCALE,
      )
    : agrOutputBase;
  let agrRateMilli = 0;
  for (let star = 1; star <= agrMaxStar; star++) {
    const rate = getSaleCapMilli(saleCaps, `agricultural:${String(star)}`);
    if (rate > agrRateMilli) {
      agrRateMilli = rate;
    }
  }
  return mulDivCeil(
    agrOutput * agrMaxStar * config.money.agrBaseTaxPerUnitStarPerDay,
    agrRateMilli,
    MAX_SALE_RATE_MILLI,
  );
}

function computeMaxTaxByClass(params: {
  totals: VerifiedTotals;
  saleCaps: VerifiedSaleCaps;
  taxByClass: TaxRateByClass;
  levelIdx: number;
  hasAgriTechPark: boolean;
  onlineHoursMilli: number;
  config: BalanceConfig;
}): TaxByClass {
  if (params.onlineHoursMilli === 0) {
    return { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  }
  const { totals, saleCaps, taxByClass, levelIdx, hasAgriTechPark, onlineHoursMilli, config } =
    params;
  const resMaxStar = config.experience.resComStarCaps[levelIdx] ?? 1;
  const resDailyNormal =
    totals.totalPopulation * resMaxStar * config.money.resBaseTaxPerPersonStarPerDay;
  const comDailyNormal = computeJobClassDailyTax(
    totals.commercialJobsByStars,
    config.money.comBaseTaxPerJobStarPerDay,
    'commercial',
    saleCaps,
  );
  const indDailyNormal = computeJobClassDailyTax(
    totals.industrialJobsByStars,
    config.money.indBaseTaxPerJobStarPerDay,
    'industrial',
    saleCaps,
  );
  const agrDailyNormal = computeAgrDailyNormalTax(
    totals.agriculturalTiles,
    levelIdx,
    hasAgriTechPark,
    saleCaps,
    config,
  );

  const dayHoursMilli = config.time.calendar.gameHoursPerDay * 1_000;
  const scaleDaily = (dailyNormal: number, tier: PolicyTier): number => {
    const withRate = mulDivCeil(dailyNormal, config.money.taxRateMultipliersBps[tier], BPS_SCALE);
    return mulDivCeil(withRate, onlineHoursMilli, dayHoursMilli);
  };

  return {
    residential: scaleDaily(resDailyNormal, taxByClass.residential),
    commercial: scaleDaily(comDailyNormal, taxByClass.commercial),
    industrial: scaleDaily(indDailyNormal, taxByClass.industrial),
    agricultural: scaleDaily(agrDailyNormal, taxByClass.agricultural),
  };
}

function capReportedTax(
  reported: TaxByClass,
  maxTax: TaxByClass,
  clips: ClipCollector,
): { capped: TaxByClass; cappedTotal: number; clippedTax: number } {
  const capOne = (rep: number, maxVal: number, reason: SyncClipReason): number => {
    if (rep > maxVal) {
      clips.add(reason);
      return maxVal;
    }
    return rep;
  };
  const residential = capOne(reported.residential, maxTax.residential, 'TAX_CAPPED_RESIDENTIAL');
  const commercial = capOne(reported.commercial, maxTax.commercial, 'TAX_CAPPED_COMMERCIAL');
  const industrial = capOne(reported.industrial, maxTax.industrial, 'TAX_CAPPED_INDUSTRIAL');
  const agricultural = capOne(
    reported.agricultural,
    maxTax.agricultural,
    'TAX_CAPPED_AGRICULTURAL',
  );
  const cappedTotal = residential + commercial + industrial + agricultural;
  const reportedTotal =
    reported.residential + reported.commercial + reported.industrial + reported.agricultural;
  return {
    capped: { residential, commercial, industrial, agricultural },
    cappedTotal,
    clippedTax: Math.max(0, reportedTotal - cappedTotal),
  };
}

const FULL_XP_CREDIT_SOURCES = new Set<PendingCredit['source']>([
  'toll',
  'offline',
  'offline_double',
  'offline_extend',
]);

const ABOVE_FLOOR_XP_CREDIT_SOURCES = new Set<PendingCredit['source']>(['ad_money', 'free_grant']);

function computeXpEligibleCreditMoney(
  credits: readonly PendingCredit[],
  levelIdx: number,
  config: BalanceConfig,
): number {
  const floor = config.money.videoMoneyFloors[levelIdx] ?? 0;
  let eligible = 0;
  for (const credit of credits) {
    if (credit.amount <= 0) continue;
    if (FULL_XP_CREDIT_SOURCES.has(credit.source)) {
      eligible += credit.amount;
    } else if (ABOVE_FLOOR_XP_CREDIT_SOURCES.has(credit.source)) {
      eligible += Math.max(0, credit.amount - floor);
    }
  }
  return eligible;
}

function verifyXpDelta(
  params: {
    reportedXpDelta: number;
    totalPopulation: number;
    cityMoney: number;
    onlineHoursMilli: number;
    cappedTotalTax: number;
    newlyAppliedCredits: readonly PendingCredit[];
    levelIdx: number;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): { minXpDelta: number; maxXpDelta: number; verifiedXpDelta: number; clippedXp: number } {
  const { config, onlineHoursMilli } = params;
  const popScale = integerSqrt(params.totalPopulation);
  const satMult = config.experience.satisfactionXpMultipliersBps;
  const maxPopXp = mulDivCeil(popScale * satMult.veryGood, onlineHoursMilli, BPS_SCALE * 1_000);
  const minPopXp =
    params.cityMoney >= 0
      ? mulDivFloor(popScale * satMult.veryPoor, onlineHoursMilli, BPS_SCALE * 1_000)
      : 0;

  const xpEligibleCredits = computeXpEligibleCreditMoney(
    params.newlyAppliedCredits,
    params.levelIdx,
    config,
  );
  const incomeDenom = BPS_SCALE * CURRENCY_SUBUNIT_PER_YUAN;
  const maxIncomeXp = mulDivCeil(
    params.cappedTotalTax + xpEligibleCredits,
    config.experience.incomeXpRatePerYuanBps,
    incomeDenom,
  );
  const maxXpDelta = maxPopXp + maxIncomeXp;
  const minXpDelta = Math.min(maxXpDelta, minPopXp);

  let verifiedXpDelta = params.reportedXpDelta;
  if (verifiedXpDelta > maxXpDelta) {
    verifiedXpDelta = maxXpDelta;
    clips.add('XP_DELTA_CAPPED');
  } else if (verifiedXpDelta < minXpDelta) {
    verifiedXpDelta = minXpDelta;
    clips.add('XP_DELTA_FLOORED');
  }
  return {
    minXpDelta,
    maxXpDelta,
    verifiedXpDelta,
    clippedXp: Math.abs(params.reportedXpDelta - verifiedXpDelta),
  };
}

function updateTaxEma(params: {
  prevTaxByClass: TaxByClass;
  prevHoursMilli: number;
  cappedTaxByClass: TaxByClass;
  taxByClass: TaxRateByClass;
  onlineHoursMilli: number;
  config: BalanceConfig;
}): { nextVerifiedTaxByClass: TaxByClass; nextVerifiedHoursMilli: number } {
  const { prevTaxByClass, prevHoursMilli, cappedTaxByClass, taxByClass, onlineHoursMilli, config } =
    params;
  if (onlineHoursMilli === 0) {
    return {
      nextVerifiedTaxByClass: { ...prevTaxByClass },
      nextVerifiedHoursMilli: prevHoursMilli,
    };
  }
  const halfLife = config.money.taxEmaHalfLifeGameHours;
  const mults = config.money.taxRateMultipliersBps;
  const normalize = (amount: number, tier: PolicyTier): number =>
    mulDivFloor(amount, BPS_SCALE, mults[tier]);

  return {
    nextVerifiedTaxByClass: {
      residential:
        decayByHalfLife(prevTaxByClass.residential, onlineHoursMilli, halfLife) +
        normalize(cappedTaxByClass.residential, taxByClass.residential),
      commercial:
        decayByHalfLife(prevTaxByClass.commercial, onlineHoursMilli, halfLife) +
        normalize(cappedTaxByClass.commercial, taxByClass.commercial),
      industrial:
        decayByHalfLife(prevTaxByClass.industrial, onlineHoursMilli, halfLife) +
        normalize(cappedTaxByClass.industrial, taxByClass.industrial),
      agricultural:
        decayByHalfLife(prevTaxByClass.agricultural, onlineHoursMilli, halfLife) +
        normalize(cappedTaxByClass.agricultural, taxByClass.agricultural),
    },
    nextVerifiedHoursMilli:
      decayByHalfLife(prevHoursMilli, onlineHoursMilli, halfLife) + onlineHoursMilli,
  };
}

function isBuildingFootprintValid(raw: SyncBuilding): boolean {
  return (
    raw.width >= 1 &&
    raw.width <= MAX_BUILDING_FOOTPRINT_DIM &&
    raw.depth >= 1 &&
    raw.depth <= MAX_BUILDING_FOOTPRINT_DIM &&
    raw.anchorX >= 0 &&
    raw.anchorY >= 0 &&
    raw.anchorX + raw.width <= MAP_GRID_SIZE &&
    raw.anchorY + raw.depth <= MAP_GRID_SIZE
  );
}

function isSameBuildingFootprintAndType(raw: SyncBuilding, prev: SyncBuilding): boolean {
  return (
    raw.anchorX === prev.anchorX &&
    raw.anchorY === prev.anchorY &&
    raw.width === prev.width &&
    raw.depth === prev.depth &&
    raw.type === prev.type
  );
}

function overlapsRolledBackCreatedZone(
  b: SyncBuilding,
  rolledBackCreatedZoneByTile: ReadonlyMap<number, number>,
): boolean {
  if (rolledBackCreatedZoneByTile.size === 0) return false;
  const bZone = encodeZoneType(b.type);
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      if (rolledBackCreatedZoneByTile.get(rowStart + dx) === bZone) return true;
    }
  }
  return false;
}

function exceedsRolledBackZoneDensity(
  b: SyncBuilding,
  rolledBackMaxDensityByTile: ReadonlyMap<number, RolledBackMaxDensity>,
): boolean {
  if (rolledBackMaxDensityByTile.size === 0) return false;
  const bZone = encodeZoneType(b.type);
  const bDensity = encodeDensityTier(b.density);
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      const cap = rolledBackMaxDensityByTile.get(rowStart + dx);
      if (cap?.zone === bZone && bDensity > cap.maxDensity) return true;
    }
  }
  return false;
}

function isBuildingInvalidatedByZoneUndo(
  b: SyncBuilding,
  params: Pick<BuildingApplyParams, 'rolledBackCreatedZoneByTile' | 'rolledBackMaxDensityByTile'>,
): boolean {
  return (
    overlapsRolledBackCreatedZone(b, params.rolledBackCreatedZoneByTile) ||
    exceedsRolledBackZoneDensity(b, params.rolledBackMaxDensityByTile)
  );
}

function isExistingBuildingZoneMatched(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  sameExisting: boolean,
  params: BuildingApplyParams,
): boolean {
  const allowHigherDensity =
    (params.isBaselineRebuild && isBuildingTypeDensityUnlocked(raw, params.levelIdx + 1)) ||
    (sameExisting &&
      prev !== undefined &&
      encodeDensityTier(raw.density) <= encodeDensityTier(prev.density));
  return isBuildingFootprintInZone(raw, params.zoneGrid, params.densityGrid, allowHigherDensity);
}

function isVacatingBuildingPlacementAllowed(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  sameExisting: boolean,
  params: BuildingApplyParams,
): boolean {
  if (params.isBaselineRebuild) {
    const vacateMs = params.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC;
    const statusSince = Math.min(raw.statusSince, params.serverNow);
    return (
      isBuildingTypeDensityUnlocked(raw, params.levelIdx + 1) &&
      statusSince + vacateMs > params.serverNow
    );
  }
  if (!sameExisting || !prev || isBuildingInvalidatedByZoneUndo(raw, params)) return false;
  if (prev.status === 'demolishing') {
    return isExistingBuildingZoneMatched(raw, prev, sameExisting, params);
  }
  return encodeDensityTier(raw.density) <= encodeDensityTier(prev.density);
}

function isBuildingFootprintInZone(
  raw: SyncBuilding,
  zoneGrid: Uint8Array,
  densityGrid: Uint8Array,
  allowHigherDensity: boolean,
): boolean {
  const expectedZone = encodeZoneType(raw.type);
  const reqDensity = encodeDensityTier(raw.density);
  for (let dy = 0; dy < raw.depth; dy++) {
    const rowStart = (raw.anchorY + dy) * MAP_GRID_SIZE + raw.anchorX;
    for (let dx = 0; dx < raw.width; dx++) {
      const idx = rowStart + dx;
      if ((zoneGrid[idx] ?? 0) !== expectedZone) return false;
      if (!allowHigherDensity && reqDensity > (densityGrid[idx] ?? 0)) return false;
    }
  }
  return true;
}

function isBuildingWithinMatchingZone(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): boolean {
  const sameExisting = prev !== undefined && isSameBuildingFootprintAndType(raw, prev);
  if (raw.status === 'vacating') {
    return isVacatingBuildingPlacementAllowed(raw, prev, sameExisting, params);
  }
  if (isBuildingInvalidatedByZoneUndo(raw, params)) {
    return false;
  }
  if (isExistingBuildingZoneMatched(raw, prev, sameExisting, params)) {
    return true;
  }
  return (
    raw.status === 'demolishing' &&
    sameExisting &&
    encodeDensityTier(raw.density) <= encodeDensityTier(prev.density) &&
    (prev.status === 'vacating' || prev.status === 'demolishing')
  );
}

function hasBuildingOverlap(raw: SyncBuilding, occupied: Uint32Array): boolean {
  for (let dy = 0; dy < raw.depth; dy++) {
    const rowStart = (raw.anchorY + dy) * MAP_GRID_SIZE + raw.anchorX;
    for (let dx = 0; dx < raw.width; dx++) {
      const occupant = occupied[rowStart + dx] ?? 0;
      if (occupant !== 0 && occupant !== raw.id) {
        return true;
      }
    }
  }
  return false;
}

function fillBuildingFootprint(b: SyncBuilding, occupied: Uint32Array, value: number): void {
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      const idx = rowStart + dx;
      if (value !== 0 || occupied[idx] === b.id) {
        occupied[idx] = value;
      }
    }
  }
}

interface BuildingApplyParams extends BuildingVerifyContext {
  zoneGrid: Uint8Array;
  densityGrid: Uint8Array;
  clearedForestSet: ReadonlySet<number>;
  isBaselineRebuild: boolean;
  windowStart: number;
  serverNow: number;
  constructionsMap: Map<number, SyncConstruction>;
  rolledBackCreatedZoneByTile: ReadonlyMap<number, number>;
  rolledBackMaxDensityByTile: ReadonlyMap<number, RolledBackMaxDensity>;
  /** 本批需付清林费（或抵扣已预付清林费）的新踩森林格，仅传入地形时收集。 */
  requiredForestOut: Set<number> | undefined;
}

function isBuildingPlacementValid(
  raw: SyncBuilding,
  ctx: {
    prev: SyncBuilding | undefined;
    isOverCount: boolean;
    occupied: Uint32Array;
    params: BuildingApplyParams;
  },
  clips: ClipCollector,
): boolean {
  if (!isBuildingTypeDensityUnlocked(raw, ctx.params.levelIdx + 1)) {
    clips.add('ZONE_LEVEL_LOCKED');
  } else if (!isBuildingFootprintValid(raw)) {
    clips.add('BUILDING_FOOTPRINT_INVALID');
  } else if (ctx.isOverCount) {
    clips.add('BUILDING_COUNT_CAPPED');
  } else if (!isBuildingWithinMatchingZone(raw, ctx.prev, ctx.params)) {
    clips.add('BUILDING_OUTSIDE_ZONE');
  } else if (hasBuildingOverlap(raw, ctx.occupied)) {
    clips.add('BUILDING_OVERLAP');
  } else {
    return true;
  }
  return false;
}

function findDemolishConstructionUndoUntil(
  buildingId: number,
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
): number | undefined {
  let earliest: number | undefined;
  for (const c of constructionsMap.values()) {
    if (c.kind === 'demolish' && c.objectId === buildingId) {
      earliest = earliest === undefined ? c.undoUntil : Math.min(earliest, c.undoUntil);
    }
  }
  return earliest;
}

function resolveDemolishingDeadline(
  b: SyncBuilding,
  constructionsMap: ReadonlyMap<number, SyncConstruction>,
  config: BalanceConfig,
): number {
  const undoWindowMs = config.time.operation.undoWindowSec * MS_PER_SEC;
  const byStatusSince = b.statusSince + undoWindowMs;
  const constructionUndoUntil = findDemolishConstructionUndoUntil(b.id, constructionsMap);
  return constructionUndoUntil !== undefined
    ? Math.min(constructionUndoUntil, byStatusSince)
    : byStatusSince;
}

function deleteDemolishConstructionsForBuilding(
  constructionsMap: Map<number, SyncConstruction>,
  buildingId: number,
): void {
  for (const [id, item] of constructionsMap.entries()) {
    if (item.kind === 'demolish' && item.objectId === buildingId) {
      constructionsMap.delete(id);
    }
  }
}

function normalizeVacatingUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  const authStatusSince =
    !params.isBaselineRebuild && prev?.status === 'vacating'
      ? Math.min(prev.statusSince, params.serverNow)
      : Math.min(raw.statusSince, params.serverNow);
  const vacateMs = params.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC;
  if (params.serverNow >= authStatusSince + vacateMs) {
    return { expired: true, building: raw };
  }
  const building =
    authStatusSince === raw.statusSince ? raw : { ...raw, statusSince: authStatusSince };
  return { expired: false, building };
}

function normalizeDemolishingUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  const authStatusSince =
    !params.isBaselineRebuild && prev?.status === 'demolishing'
      ? Math.min(prev.statusSince, params.serverNow)
      : clampInt(raw.statusSince, params.windowStart, params.serverNow);
  const building =
    authStatusSince === raw.statusSince ? raw : { ...raw, statusSince: authStatusSince };
  const deadline = resolveDemolishingDeadline(building, params.constructionsMap, params.config);
  return { expired: params.serverNow >= deadline, building };
}

function normalizeBuildingStatusUpsert(
  raw: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
): { expired: boolean; building: SyncBuilding } {
  if (raw.status === 'vacating') return normalizeVacatingUpsert(raw, prev, params);
  if (raw.status === 'demolishing') return normalizeDemolishingUpsert(raw, prev, params);
  return { expired: false, building: raw };
}

function removeBuildingDuringSweep(
  id: number,
  buildingsMap: Map<number, SyncBuilding>,
  constructionsMap: Map<number, SyncConstruction>,
): void {
  buildingsMap.delete(id);
  deleteDemolishConstructionsForBuilding(constructionsMap, id);
}

function sweepPostUpsertBuildings(
  buildingsMap: Map<number, SyncBuilding>,
  params: BuildingApplyParams,
  clips: ClipCollector,
): void {
  for (const [id, b] of Array.from(buildingsMap.entries())) {
    if (isBuildingInvalidatedByZoneUndo(b, params)) {
      removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
      continue;
    }
    if (b.status === 'vacating') {
      const clamped = clampVacatingBuildingCapacity(b, params.serverNow, params.config, clips);
      if (!clamped) removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
      else if (clamped !== b) buildingsMap.set(id, clamped);
    } else if (
      b.status === 'demolishing' &&
      params.serverNow >= resolveDemolishingDeadline(b, params.constructionsMap, params.config)
    ) {
      removeBuildingDuringSweep(id, buildingsMap, params.constructionsMap);
    }
  }
}

function removeBuildingFromApplyMaps(
  prev: SyncBuilding,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  constructionsMap: Map<number, SyncConstruction>,
): void {
  fillBuildingFootprint(prev, occupied, 0);
  buildingsMap.delete(prev.id);
  deleteDemolishConstructionsForBuilding(constructionsMap, prev.id);
}

function applyDetachedDemolishingClamp(
  clean: SyncBuilding,
  prev: SyncBuilding | undefined,
  params: BuildingApplyParams,
  clips: ClipCollector,
): SyncBuilding | undefined {
  if (clean.status !== 'demolishing' || !prev) return clean;
  const sameExisting = isSameBuildingFootprintAndType(clean, prev);
  if (isExistingBuildingZoneMatched(clean, prev, sameExisting, params)) return clean;
  return clampDetachedDemolishingCapacity(clean, prev, params.serverNow, params.config, clips);
}

function commitVerifiedBuilding(
  clean: SyncBuilding,
  prev: SyncBuilding | undefined,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  params: BuildingApplyParams,
): void {
  if (prev) fillBuildingFootprint(prev, occupied, 0);
  fillBuildingFootprint(clean, occupied, clean.id);
  if (params.terrain && params.requiredForestOut) {
    collectBuildingForestTiles(
      clean,
      params.terrain,
      params.clearedForestSet,
      params.requiredForestOut,
    );
  }
  buildingsMap.set(clean.id, clean);
}

function processSingleBuildingUpsert(
  raw: SyncBuilding,
  buildingsMap: Map<number, SyncBuilding>,
  occupied: Uint32Array,
  params: BuildingApplyParams,
  clips: ClipCollector,
): void {
  const prev = buildingsMap.get(raw.id);
  const normalized = normalizeBuildingStatusUpsert(raw, prev, params);
  if (normalized.expired) {
    if (prev) removeBuildingFromApplyMaps(prev, buildingsMap, occupied, params.constructionsMap);
    return;
  }
  const candidate = normalized.building;
  const isOverCount = !prev && buildingsMap.size >= MAX_BUILDINGS_PER_CITY;
  if (!isBuildingPlacementValid(candidate, { prev, isOverCount, occupied, params }, clips)) return;
  const verified = verifyBuildingUpsert(candidate, params, clips);
  if (!verified) return;
  const clean = applyDetachedDemolishingClamp(verified, prev, params, clips);
  if (!clean) {
    if (prev) removeBuildingFromApplyMaps(prev, buildingsMap, occupied, params.constructionsMap);
    return;
  }
  commitVerifiedBuilding(clean, prev, buildingsMap, occupied, params);
}

function applyBuildingChanges(
  prevBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
  params: BuildingApplyParams,
  clips: ClipCollector,
): SyncBuilding[] {
  const buildingsMap = indexById(prevBuildings);
  for (const id of changes.buildingsRemove) {
    buildingsMap.delete(id);
    deleteDemolishConstructionsForBuilding(params.constructionsMap, id);
  }
  const occupied = new Uint32Array(MAP_TILE_COUNT);
  for (const existing of buildingsMap.values()) {
    fillBuildingFootprint(existing, occupied, existing.id);
  }
  for (const raw of changes.buildingsUpsert) {
    processSingleBuildingUpsert(raw, buildingsMap, occupied, params, clips);
  }
  sweepPostUpsertBuildings(buildingsMap, params, clips);
  return sortedValuesById(buildingsMap);
}

interface EntityChangesParams {
  baseState: VerifiedCityState;
  changes: SyncChanges;
  levelIdx: number;
  budgetByService: BudgetByService;
  windowStart: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  serverCancelledConstructionIds?: ReadonlySet<number>;
  terrain?: SimTerrainView;
  cityClimate?: Climate;
  isBaselineRebuild?: boolean;
  nextSyncSeq: number;
  config: BalanceConfig;
}

interface EntityChangesResult {
  nextVerifiedState: VerifiedCityState;
  buildCostFloor: number;
  validCancelRefund: number;
  hasAgriTechPark: boolean;
}

function buildNextVerifiedSnapshot(params: {
  baseState: VerifiedCityState;
  nextSyncSeq: number;
  configVersion: number;
  zonePatches: VerifiedCityState['zonePatches'];
  buildings: SyncBuilding[];
  objects: SyncFacilityObject[];
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  constructions: SyncConstruction[];
  totals: VerifiedTotals;
  clearedForestRuns: ClearedForestRun[];
  paidForestCredit: number;
  zoneUndoWindows: VerifiedZoneUndoWindow[];
  facilityUpgradeRollbacks: VerifiedFacilityUpgradeRollback[];
}): VerifiedCityState {
  return {
    verifiedVersion: VERIFIED_DATA_VERSION,
    configVersion: params.configVersion,
    syncSeq: params.nextSyncSeq,
    zonePatches: params.zonePatches,
    buildings: params.buildings,
    objects: params.objects,
    roads: params.roads,
    rails: params.rails,
    constructions: params.constructions,
    totals: params.totals,
    ports: [...params.baseState.ports],
    saleCaps: {
      ratesMilli: { ...params.baseState.saleCaps.ratesMilli },
      latestRegionGameDate: params.baseState.saleCaps.latestRegionGameDate,
    },
    clearedForestRuns: params.clearedForestRuns,
    paidForestCredit: params.paidForestCredit,
    zoneUndoWindows: params.zoneUndoWindows,
    facilityUpgradeRollbacks: params.facilityUpgradeRollbacks,
  };
}

function mergeCostMaps(
  first: Map<number, number>,
  second: Map<number, number>,
): Map<number, number> {
  const merged = new Map<number, number>(first);
  for (const [id, cost] of second.entries()) {
    merged.set(id, (merged.get(id) ?? 0) + cost);
  }
  return merged;
}

interface CoreEntityApplyResult {
  infra: InfraApplyResult;
  objects: SyncFacilityObject[];
  objectsMap: Map<number, SyncFacilityObject>;
  facilityBuildCostFloor: number;
  facilityBuildCostById: Map<number, number>;
  facilityUpgradeCostById: Map<number, number>;
  facilityUpgradeMetaById: Map<number, VerifiedFacilityUpgradeMeta>;
  facilityUncoveredForestById: Map<number, number>;
  constructionsMap: Map<number, SyncConstruction>;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  consumedUndoTiles: Set<number>;
  rolledBackCreatedZoneByTile: Map<number, number>;
  rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  cancelledIdSet: ReadonlySet<number>;
  validCancelRefund: number;
  clearedForestSet: Set<number>;
  paidForestCredit: { value: number };
  uncoveredForestTiles: Set<number> | undefined;
  waivedRezoneCost: number;
}

function indexZoneUndoWindows(
  windows: readonly VerifiedZoneUndoWindow[],
): Map<number, VerifiedZoneUndoWindow> {
  const map = new Map<number, VerifiedZoneUndoWindow>();
  for (const win of windows) {
    map.set(win.constructionId, {
      ...win,
      runs: win.runs.map((run) => ({ ...run })),
    });
  }
  return map;
}

function indexFacilityUpgradeRollbacks(
  items: readonly VerifiedFacilityUpgradeRollback[],
): Map<number, VerifiedFacilityUpgradeRollback> {
  const map = new Map<number, VerifiedFacilityUpgradeRollback>();
  for (const item of items) {
    map.set(item.constructionId, {
      ...item,
      clearedForestTiles: [...item.clearedForestTiles],
    });
  }
  return map;
}

function pruneOrphanedFacilityUpgradeRollbacks(
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>,
  constructionsMap: Map<number, SyncConstruction>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  serverNow: number,
): void {
  for (const [cId, rb] of upgradeRollbacksMap.entries()) {
    const c = constructionsMap.get(cId);
    const expiredSettled =
      c !== undefined && serverNow > c.undoUntil && isSettledFacilityUpgrade(c, objectsMap);
    if (
      c?.kind !== 'upgrade' ||
      c.objectId !== rb.facilityId ||
      !objectsMap.has(rb.facilityId) ||
      expiredSettled
    ) {
      upgradeRollbacksMap.delete(cId);
      if (expiredSettled) {
        constructionsMap.delete(cId);
      }
    }
  }
}

function pruneExpiredZoneUndoWindows(
  windowsMap: Map<number, VerifiedZoneUndoWindow>,
  serverNow: number,
): void {
  for (const [id, win] of windowsMap.entries()) {
    if (win.undoUntil < serverNow) windowsMap.delete(id);
  }
}

function canExtendZoneDiffRun(
  run: VerifiedZoneUndoRun | undefined,
  tile: number,
  codes: { prevZone: number; prevDensity: number; newZone: number; newDensity: number },
): run is VerifiedZoneUndoRun {
  return (
    run !== undefined &&
    run.start + run.count === tile &&
    run.count < MAX_ZONE_UNDO_RUN_COUNT &&
    run.prevZone === codes.prevZone &&
    run.prevDensity === codes.prevDensity &&
    run.newZone === codes.newZone &&
    run.newDensity === codes.newDensity
  );
}

function computeZoneDiffRuns(
  zoneResult: AppliedZoneChanges,
  excludedTiles: ReadonlySet<number>,
): VerifiedZoneUndoRun[] {
  const runs: VerifiedZoneUndoRun[] = [];
  for (let tile = 0; tile < MAP_TILE_COUNT; tile++) {
    if (excludedTiles.has(tile)) continue;
    const prevZone = zoneResult.prevZoneGrid[tile] ?? 0;
    const prevDensity = zoneResult.prevDensityGrid[tile] ?? 0;
    const newZone = zoneResult.zoneGrid[tile] ?? 0;
    const newDensity = zoneResult.densityGrid[tile] ?? 0;
    if (prevZone === newZone && prevDensity === newDensity) continue;
    const last = runs[runs.length - 1];
    if (canExtendZoneDiffRun(last, tile, { prevZone, prevDensity, newZone, newDensity })) {
      last.count += 1;
    } else {
      runs.push({ start: tile, count: 1, prevZone, prevDensity, newZone, newDensity });
    }
  }
  return runs;
}

interface InitialEntityMaps {
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  constructionsMap: Map<number, SyncConstruction>;
  zoneUndoWindowsMap: Map<number, VerifiedZoneUndoWindow>;
  upgradeRollbacksMap: Map<number, VerifiedFacilityUpgradeRollback>;
  consumedUndoTiles: Set<number>;
  rolledBackCreatedZoneByTile: Map<number, number>;
  rolledBackMaxDensityByTile: Map<number, RolledBackMaxDensity>;
  cancelledIdSet: ReadonlySet<number>;
  validCancelRefund: number;
  clearedForestSet: Set<number>;
  paidForestCredit: { value: number };
  cancelledRoadCredits: RemovedRoadTileCreditMap;
  waivedRezoneCost: number;
}

function buildBaseEntityMaps(baseState: VerifiedCityState) {
  const clearedForestSet = new Set<number>();
  addClearedForestRunsToSet(baseState.clearedForestRuns, clearedForestSet);
  return {
    objectsMap: indexById(baseState.objects),
    roadsMap: indexById(baseState.roads),
    railsMap: indexById(baseState.rails),
    constructionsMap: indexById(baseState.constructions),
    zoneUndoWindowsMap: indexZoneUndoWindows(baseState.zoneUndoWindows),
    upgradeRollbacksMap: indexFacilityUpgradeRollbacks(baseState.facilityUpgradeRollbacks),
    clearedForestSet,
    paidForestCredit: { value: Math.max(0, baseState.paidForestCredit) },
  };
}

function initEntityMapsAndCancel(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  clips: ClipCollector,
): InitialEntityMaps {
  const base = buildBaseEntityMaps(params.baseState);
  const cancelledRoadCredits: RemovedRoadTileCreditMap = new Map();
  const consumedUndoTiles = new Set<number>();
  const rolledBackCreatedZoneByTile = new Map<number, number>();
  const rolledBackMaxDensityByTile = new Map<number, RolledBackMaxDensity>();
  const waivedRezoneCost = { value: 0 };
  const cancelledIdSet = new Set<number>([
    ...params.changes.constructionsCancel.cancelledIds,
    ...params.changes.constructionsCancel.clientCancelledBorderConstructionIds,
  ]);
  const validCancelRefund = applyConstructionsCancel(
    {
      ...base,
      cancelledIdSet,
      cityLevel: params.levelIdx + 1,
      serverNow: params.serverNow,
      serverCancelledIds: params.serverCancelledConstructionIds,
      terrain: params.terrain,
      cancelledRoadCredits,
      zoneResult,
      consumedUndoTiles,
      rolledBackCreatedZoneByTile,
      rolledBackMaxDensityByTile,
      waivedRezoneCost,
      config: params.config,
    },
    clips,
  );
  pruneExpiredSettledConstructions(base.constructionsMap, base, params.serverNow);
  pruneExpiredZoneUndoWindows(base.zoneUndoWindowsMap, params.serverNow);
  pruneOrphanedFacilityUpgradeRollbacks(
    base.upgradeRollbacksMap,
    base.constructionsMap,
    base.objectsMap,
    params.serverNow,
  );
  return {
    ...base,
    consumedUndoTiles,
    rolledBackCreatedZoneByTile,
    rolledBackMaxDensityByTile,
    cancelledIdSet,
    validCancelRefund,
    cancelledRoadCredits,
    waivedRezoneCost: waivedRezoneCost.value,
  };
}

function prepareForestTracking(
  terrain: SimTerrainView | undefined,
  roadsMap: ReadonlyMap<number, SyncRoadSegment>,
  objectsMap: ReadonlyMap<number, SyncFacilityObject>,
  clearedForestSet: Set<number>,
): {
  preExistingCovered: ReadonlySet<number> | undefined;
  clearedForestSet: Set<number>;
  requiredForestOut: Set<number> | undefined;
} {
  return {
    preExistingCovered:
      terrain !== undefined
        ? collectPreExistingCoveredTiles(roadsMap.values(), objectsMap.values(), clearedForestSet)
        : undefined,
    clearedForestSet,
    requiredForestOut: terrain !== undefined ? new Set<number>() : undefined,
  };
}

function collectBuildingsForCentralParkCheck(
  baseBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
): readonly SyncBuilding[] {
  const hasCentralPark = changes.objectsUpsert.some(
    (obj) => obj.kind === 'reward_building' && obj.subtype === 'central_park',
  );
  if (!hasCentralPark) return [];
  const removed = new Set(changes.buildingsRemove);
  const combined: SyncBuilding[] = [];
  for (const b of baseBuildings) {
    if (!removed.has(b.id)) combined.push(b);
  }
  for (const b of changes.buildingsUpsert) {
    combined.push(b);
  }
  return combined;
}

function applyInfraAndFacilities(
  params: EntityChangesParams,
  zoneResult: ReturnType<typeof applyZonePatches>,
  clips: ClipCollector,
): CoreEntityApplyResult {
  const { changes, config, terrain, serverNow, adSpeedups } = params;
  const init = initEntityMapsAndCancel(params, zoneResult, clips);
  const forestCtx = prepareForestTracking(
    terrain,
    init.roadsMap,
    init.objectsMap,
    init.clearedForestSet,
  );
  const sharedForest = { changes, terrain, serverNow, config, ...forestCtx };
  const infra = applyRoadAndRailChanges(
    {
      ...sharedForest,
      roadsMap: init.roadsMap,
      railsMap: init.railsMap,
      constructionsMap: init.constructionsMap,
      cityLevel: params.levelIdx + 1,
      adSpeedups,
      initialRemovedRoadCredits: init.cancelledRoadCredits,
    },
    clips,
  );
  const objectSpeedupSec = collectDedupedObjectSpeedupSec(
    init.constructionsMap,
    changes.constructionsUpsert,
    init.cancelledIdSet,
    adSpeedups,
  );
  const facRes = applyFacilityChanges(
    {
      ...sharedForest,
      objectsMap: init.objectsMap,
      roadsMap: infra.roadsMap,
      railsMap: infra.railsMap,
      zoneGrid: zoneResult.zoneGrid,
      existingBuildings: collectBuildingsForCentralParkCheck(params.baseState.buildings, changes),
      constructionsMap: init.constructionsMap,
      levelIdx: params.levelIdx,
      cityClimate: params.cityClimate,
      isBaselineRebuild: params.isBaselineRebuild ?? false,
      windowStart: params.windowStart,
      objectSpeedupSec,
    },
    clips,
  );
  return {
    ...init,
    infra,
    ...facRes,
    uncoveredForestTiles: forestCtx.requiredForestOut,
  };
}

function computeNextPaidForestCredit(params: {
  isBaselineRebuild: boolean;
  prevCredit: number;
  creditUsed: number;
  extraPaidForest: number;
  clearedForestCount: number;
  terrain: SimTerrainView | undefined;
}): number {
  const maxCredit =
    params.terrain !== undefined
      ? Math.max(0, countTerrainForestTiles(params.terrain) - params.clearedForestCount)
      : MAP_TILE_COUNT;
  if (params.isBaselineRebuild) {
    return clampInt(params.prevCredit, 0, maxCredit);
  }
  return clampInt(params.prevCredit - params.creditUsed + params.extraPaidForest, 0, maxCredit);
}

function reconcileForestClearing(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
): {
  effectiveClearedForestTiles: number;
  buildPaidForestTiles: number;
  extraPaidForestTiles: number;
  clearForestCostFloor: number;
  nextPaidForestCredit: number;
} {
  const uncoveredCount = core.uncoveredForestTiles?.size ?? 0;
  const prevPaidForestCredit = params.isBaselineRebuild ? 0 : core.paidForestCredit.value;
  const requiredForestTiles = Math.max(0, uncoveredCount - prevPaidForestCredit);
  const effectiveClearedForestTiles = computeEffectiveClearedForestTiles(
    params.changes.clearedForestTiles,
    requiredForestTiles,
    params.terrain,
  );
  const paidForUncovered = Math.min(effectiveClearedForestTiles, uncoveredCount);
  const creditUsed = params.isBaselineRebuild
    ? 0
    : Math.min(prevPaidForestCredit, uncoveredCount - paidForUncovered);
  const extraPaidForestTiles = Math.max(0, effectiveClearedForestTiles - uncoveredCount);
  if (core.uncoveredForestTiles) {
    for (const tile of core.uncoveredForestTiles) {
      core.clearedForestSet.add(tile);
    }
  }
  const nextPaidForestCredit = computeNextPaidForestCredit({
    isBaselineRebuild: params.isBaselineRebuild ?? false,
    prevCredit: core.paidForestCredit.value,
    creditUsed,
    extraPaidForest: extraPaidForestTiles,
    clearedForestCount: core.clearedForestSet.size,
    terrain: params.terrain,
  });
  return {
    effectiveClearedForestTiles,
    buildPaidForestTiles: paidForUncovered,
    extraPaidForestTiles,
    clearForestCostFloor: effectiveClearedForestTiles * params.config.money.clearForestPerTile,
    nextPaidForestCredit,
  };
}

function buildForestCostMap(
  uncoveredForestById: ReadonlyMap<number, number>,
  perForestTile: number,
): Map<number, number> {
  const map = new Map<number, number>();
  for (const [id, tiles] of uncoveredForestById.entries()) {
    const cost = tiles * perForestTile;
    if (cost > 0) {
      map.set(id, cost);
    }
  }
  return map;
}

function buildConstructionsUpsertContext(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  buildings: readonly SyncBuilding[],
  zoneInfo: { zoneResult: AppliedZoneChanges; newlyZonedForestTiles: number },
  forest: ReturnType<typeof reconcileForestClearing>,
): { upsertCtx: ConstructionsUpsertContext; roadUpgradeCostFloor: { value: number } } {
  const perForestTile = params.config.money.clearForestPerTile;
  const roadUpgradeCostFloor = { value: 0 };
  const isBaselineRebuild = params.isBaselineRebuild ?? false;
  const batchZoneUndoDiff: BatchZoneUndoDiff = {
    runs: isBaselineRebuild ? [] : computeZoneDiffRuns(zoneInfo.zoneResult, core.consumedUndoTiles),
    forestTilesPaid: zoneInfo.newlyZonedForestTiles,
    consumed: false,
  };
  return {
    roadUpgradeCostFloor,
    upsertCtx: {
      constructionsMap: core.constructionsMap,
      zoneUndoWindowsMap: core.zoneUndoWindowsMap,
      upgradeRollbacksMap: core.upgradeRollbacksMap,
      batchZoneUndoDiff,
      isBaselineRebuild,
      objectsMap: core.objectsMap,
      roadsMap: core.infra.roadsMap,
      railsMap: core.infra.railsMap,
      buildingsMap: indexById(buildings),
      vacatingBuildings: buildings.filter((b) => b.status === 'vacating'),
      cancelledIdSet: core.cancelledIdSet,
      remainingBuildCostByObjectId: mergeCostMaps(
        core.facilityBuildCostById,
        core.infra.infraBuildCostById,
      ),
      remainingUpgradeCostByObjectId: new Map(core.facilityUpgradeCostById),
      remainingBuildForestCost: { value: forest.buildPaidForestTiles * perForestTile },
      remainingBuildForestCostById: mergeCostMaps(
        buildForestCostMap(core.infra.roadUncoveredForestById, perForestTile),
        buildForestCostMap(core.facilityUncoveredForestById, perForestTile),
      ),
      remainingIndependentClearForestCost: { value: forest.extraPaidForestTiles * perForestTile },
      remainingZoneBuildCost: { value: Math.max(0, zoneInfo.zoneResult.zoningBuildCostFloor) },
      roadUpgradeCostFloor,
      effectiveClearedForestTiles: forest.effectiveClearedForestTiles,
      roadUncoveredForestById: core.infra.roadUncoveredForestById,
      facilityUncoveredForestById: core.facilityUncoveredForestById,
      facilityUpgradeMetaById: core.facilityUpgradeMetaById,
      cityLevel: params.levelIdx + 1,
      terrain: params.terrain,
      occupancy: core.infra.occupancy,
      windowStart: params.windowStart,
      serverNow: params.serverNow,
      adSpeedups: params.adSpeedups,
      config: params.config,
    },
  };
}

function applyConstructionsAfterBuildings(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  buildings: readonly SyncBuilding[],
  zoneInfo: { zoneResult: AppliedZoneChanges; newlyZonedForestTiles: number },
  clips: ClipCollector,
): { clearForestCostFloor: number; roadUpgradeCostFloor: number; nextPaidForestCredit: number } {
  const forest = reconcileForestClearing(params, core);
  const { upsertCtx, roadUpgradeCostFloor } = buildConstructionsUpsertContext(
    params,
    core,
    buildings,
    zoneInfo,
    forest,
  );
  applyConstructionsUpsert(params.changes.constructionsUpsert, upsertCtx, clips);
  return {
    clearForestCostFloor: forest.clearForestCostFloor,
    roadUpgradeCostFloor: roadUpgradeCostFloor.value,
    nextPaidForestCredit: forest.nextPaidForestCredit,
  };
}

function sortedZoneUndoWindows(
  windowsMap: ReadonlyMap<number, VerifiedZoneUndoWindow>,
): VerifiedZoneUndoWindow[] {
  return [...windowsMap.values()].sort((a, b) => a.constructionId - b.constructionId);
}

function sortedFacilityUpgradeRollbacks(
  rollbacksMap: ReadonlyMap<number, VerifiedFacilityUpgradeRollback>,
): VerifiedFacilityUpgradeRollback[] {
  return [...rollbacksMap.values()].sort((a, b) => a.constructionId - b.constructionId);
}

function finalizeAllEntityChanges(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  zoneResult: AppliedZoneChanges,
  buildings: SyncBuilding[],
  extraCosts: {
    clearForestCostFloor: number;
    roadUpgradeCostFloor: number;
    nextPaidForestCredit: number;
    hasAgriTechPark: boolean;
  },
): EntityChangesResult {
  const { baseState, config } = params;
  pruneOrphanedFacilityUpgradeRollbacks(
    core.upgradeRollbacksMap,
    core.constructionsMap,
    core.objectsMap,
    params.serverNow,
  );
  const totals = computeVerifiedTotals(
    {
      buildings,
      roads: core.infra.roads,
      rails: core.infra.rails,
      objects: core.objects,
      zoneTileCounts: zoneResult.zoneTileCounts,
      budgetByService: params.budgetByService,
    },
    config,
  );
  const buildCostFloor =
    zoneResult.zoningBuildCostFloor +
    core.infra.infraBuildCostFloor +
    core.facilityBuildCostFloor +
    extraCosts.roadUpgradeCostFloor +
    extraCosts.clearForestCostFloor;
  const nextVerifiedState = buildNextVerifiedSnapshot({
    baseState,
    nextSyncSeq: params.nextSyncSeq,
    configVersion: config.version,
    zonePatches: zoneResult.zonePatches,
    buildings,
    objects: core.objects,
    roads: core.infra.roads,
    rails: core.infra.rails,
    constructions: sortedValuesById(core.constructionsMap),
    totals,
    clearedForestRuns: encodeTileSetToClearedForestRuns(core.clearedForestSet),
    paidForestCredit: extraCosts.nextPaidForestCredit,
    zoneUndoWindows: sortedZoneUndoWindows(core.zoneUndoWindowsMap),
    facilityUpgradeRollbacks: sortedFacilityUpgradeRollbacks(core.upgradeRollbacksMap),
  });
  return {
    nextVerifiedState,
    buildCostFloor,
    validCancelRefund: core.validCancelRefund,
    hasAgriTechPark: extraCosts.hasAgriTechPark,
  };
}

/** 新划在未清森林上的分区预付清林费：计入费用下限，并记入已付清林费供后续长楼清树抵扣。 */
function prepayZoneForest(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  core: CoreEntityApplyResult,
): number {
  if (!params.terrain || params.isBaselineRebuild) return 0;
  const tiles = countNewlyZonedForestTiles(
    zoneResult.prevZoneGrid,
    zoneResult.zoneGrid,
    params.terrain,
    core.clearedForestSet,
  );
  zoneResult.zoningBuildCostFloor += tiles * params.config.money.clearForestPerTile;
  core.paidForestCredit.value += tiles;
  return tiles;
}

/**
 * 重建基线时分区取自完整存档：每个仍有森林的刷子分区格都已在划区时付过清森林费，
 * 已付清林费至少等于这些格数（本批长楼清掉的森林格除外）。
 */
function restoreBaselineZoneForestCredit(
  params: EntityChangesParams,
  zoneResult: AppliedZoneChanges,
  core: CoreEntityApplyResult,
): void {
  if (!params.terrain || !params.isBaselineRebuild) return;
  const zonedForestTiles = countBrushZoneForestTiles(
    zoneResult.zoneGrid,
    params.terrain,
    (tile) => core.clearedForestSet.has(tile) || (core.uncoveredForestTiles?.has(tile) ?? false),
  );
  core.paidForestCredit.value = Math.max(core.paidForestCredit.value, zonedForestTiles);
}

function applyVerifiedBuildings(
  params: EntityChangesParams,
  core: CoreEntityApplyResult,
  zoneResult: AppliedZoneChanges,
  clips: ClipCollector,
): { buildings: SyncBuilding[]; hasAgriTechPark: boolean } {
  const { config, levelIdx } = params;
  const hasAgriTechPark = hasActiveAgriTechPark(core.objects);
  const upserted = applyBuildingChanges(
    params.baseState.buildings,
    params.changes,
    {
      levelIdx,
      hasAgriTechPark,
      terrain: params.terrain,
      windowStart: params.windowStart,
      serverNow: params.serverNow,
      config,
      zoneGrid: zoneResult.zoneGrid,
      densityGrid: zoneResult.densityGrid,
      clearedForestSet: core.clearedForestSet,
      isBaselineRebuild: params.isBaselineRebuild ?? false,
      constructionsMap: core.constructionsMap,
      rolledBackCreatedZoneByTile: core.rolledBackCreatedZoneByTile,
      rolledBackMaxDensityByTile: core.rolledBackMaxDensityByTile,
      requiredForestOut: core.uncoveredForestTiles,
    },
    clips,
  );
  const capCtx = { levelIdx, objects: core.objects, config };
  const educated = capCityEducation(upserted, capCtx, clips);
  return { buildings: capCityJobsByEducation(educated, capCtx, clips), hasAgriTechPark };
}

function applyAllEntityChanges(
  params: EntityChangesParams,
  clips: ClipCollector,
): EntityChangesResult {
  const { baseState, changes, config } = params;
  const zoneResult = applyZonePatches(
    baseState.zonePatches,
    sanitizeIncomingZonePatches(
      changes.zonePatches,
      { levelIdx: params.levelIdx, terrain: params.terrain },
      clips,
    ),
    config,
  );
  if (zoneResult.truncated) clips.add('ZONE_PATCH_LIMIT_EXCEEDED');
  const core = applyInfraAndFacilities(params, zoneResult, clips);
  if (core.waivedRezoneCost > 0) {
    zoneResult.zoningBuildCostFloor = Math.max(
      0,
      zoneResult.zoningBuildCostFloor - core.waivedRezoneCost,
    );
  }
  const newlyZonedForestTiles = prepayZoneForest(params, zoneResult, core);
  const { buildings, hasAgriTechPark } = applyVerifiedBuildings(params, core, zoneResult, clips);
  restoreBaselineZoneForestCredit(params, zoneResult, core);
  const { clearForestCostFloor, roadUpgradeCostFloor, nextPaidForestCredit } =
    applyConstructionsAfterBuildings(
      params,
      core,
      buildings,
      { zoneResult, newlyZonedForestTiles },
      clips,
    );
  return finalizeAllEntityChanges(params, core, zoneResult, buildings, {
    clearForestCostFloor,
    roadUpgradeCostFloor,
    nextPaidForestCredit,
    hasAgriTechPark,
  });
}

function sumCreditsAmount(credits: readonly PendingCredit[]): number {
  let total = 0;
  for (const credit of credits) {
    total += credit.amount;
  }
  return total;
}

function computeOnlineWindow(
  lastSyncAt: number,
  serverNow: number,
  isBot: boolean,
  config: BalanceConfig,
): { isOfflineGap: boolean; onlineHoursMilli: number } {
  const offlineThresholdSec = isBot
    ? config.time.offlineThresholdBotSec
    : config.time.offlineThresholdHumanSec;
  const elapsedRealMs = Math.max(0, serverNow - lastSyncAt);
  const isOfflineGap = floorDiv(elapsedRealMs, MS_PER_SEC) > offlineThresholdSec;
  const onlineHoursMilli = isOfflineGap
    ? 0
    : floorDiv(elapsedRealMs, config.time.calendar.secPerGameHour);
  return { isOfflineGap, onlineHoursMilli };
}

function evaluateMoneyAndExpense(
  params: {
    prevHourlyMaintenanceFloor: number;
    nextState: VerifiedCityState;
    request: CitySyncRequest;
    newlyAppliedCredits: readonly PendingCredit[];
    buildCostFloor: number;
    validCancelRefund: number;
    cappedTotalTax: number;
    onlineHoursMilli: number;
  },
  clips: ClipCollector,
): {
  minExpense: number;
  expectedMaxMoneyDelta: number;
  newlyAppliedCreditsTotal: number;
  adjustDelta: number;
} {
  const hourlyMaint = Math.min(
    params.prevHourlyMaintenanceFloor,
    params.nextState.totals.hourlyMaintenanceFloor,
  );
  const onlineMaintFloor = mulDivFloor(hourlyMaint, params.onlineHoursMilli, 1_000);
  const netMinExpense = onlineMaintFloor + params.buildCostFloor - params.validCancelRefund;
  if (params.request.expenseReported < Math.max(0, netMinExpense)) {
    clips.add('EXPENSE_UNDERREPORTED');
  }
  const newlyAppliedCreditsTotal = sumCreditsAmount(params.newlyAppliedCredits);
  const expectedMaxMoneyDelta = params.cappedTotalTax - netMinExpense;
  const adjustDelta =
    params.request.moneyDelta > expectedMaxMoneyDelta
      ? expectedMaxMoneyDelta - params.request.moneyDelta
      : 0;
  if (adjustDelta < 0) {
    clips.add('MONEY_DELTA_CAPPED');
  }
  return {
    minExpense: netMinExpense,
    expectedMaxMoneyDelta,
    newlyAppliedCreditsTotal,
    adjustDelta,
  };
}

function computeWindowMaxTaxByClass(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  ctx: { levelIdx: number; onlineHoursMilli: number; config: BalanceConfig },
): TaxByClass {
  const prevMaxTax = computeMaxTaxByClass({
    totals: input.verifiedState.totals,
    saleCaps: input.verifiedState.saleCaps,
    taxByClass: input.cityMeta.taxByClass,
    levelIdx: ctx.levelIdx,
    hasAgriTechPark: hasActiveAgriTechPark(input.verifiedState.objects),
    onlineHoursMilli: ctx.onlineHoursMilli,
    config: ctx.config,
  });
  const nextMaxTax = computeMaxTaxByClass({
    totals: entityRes.nextVerifiedState.totals,
    saleCaps: entityRes.nextVerifiedState.saleCaps,
    taxByClass: input.cityMeta.taxByClass,
    levelIdx: ctx.levelIdx,
    hasAgriTechPark: entityRes.hasAgriTechPark,
    onlineHoursMilli: ctx.onlineHoursMilli,
    config: ctx.config,
  });
  return {
    residential: Math.max(prevMaxTax.residential, nextMaxTax.residential),
    commercial: Math.max(prevMaxTax.commercial, nextMaxTax.commercial),
    industrial: Math.max(prevMaxTax.industrial, nextMaxTax.industrial),
    agricultural: Math.max(prevMaxTax.agricultural, nextMaxTax.agricultural),
  };
}

function evaluateTaxAndMoney(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  ctx: { levelIdx: number; onlineHoursMilli: number; config: BalanceConfig },
  clips: ClipCollector,
): {
  maxTaxByClass: TaxByClass;
  cappedTaxByClass: TaxByClass;
  cappedTotalTax: number;
  clippedTax: number;
  minExpense: number;
  expectedMaxMoneyDelta: number;
  newlyAppliedCreditsTotal: number;
  adjustDelta: number;
} {
  const maxTaxByClass = computeWindowMaxTaxByClass(input, entityRes, ctx);
  const taxRes = capReportedTax(input.request.taxReportedByClass, maxTaxByClass, clips);
  const moneyRes = evaluateMoneyAndExpense(
    {
      prevHourlyMaintenanceFloor: input.verifiedState.totals.hourlyMaintenanceFloor,
      nextState: entityRes.nextVerifiedState,
      request: input.request,
      newlyAppliedCredits: input.newlyAppliedCredits,
      buildCostFloor: entityRes.buildCostFloor,
      validCancelRefund: entityRes.validCancelRefund,
      cappedTotalTax: taxRes.cappedTotal,
      onlineHoursMilli: ctx.onlineHoursMilli,
    },
    clips,
  );
  return {
    maxTaxByClass,
    cappedTaxByClass: taxRes.capped,
    cappedTotalTax: taxRes.cappedTotal,
    clippedTax: taxRes.clippedTax,
    ...moneyRes,
  };
}

function evaluateBatchFinancials(
  input: VerifySyncBatchInput,
  entityRes: EntityChangesResult,
  levelIdx: number,
  config: BalanceConfig,
  clips: ClipCollector,
): VerifySyncBatchResult {
  const { cityMeta, request, serverNow } = input;
  const isIntermediatePart = request.partIndex < request.partCount;
  const { isOfflineGap, onlineHoursMilli } = isIntermediatePart
    ? { isOfflineGap: false, onlineHoursMilli: 0 }
    : computeOnlineWindow(cityMeta.lastSyncAt, serverNow, cityMeta.isBot, config);
  const fin = evaluateTaxAndMoney(input, entityRes, { levelIdx, onlineHoursMilli, config }, clips);
  const xpRes = verifyXpDelta(
    {
      reportedXpDelta: request.xpDelta,
      totalPopulation: entityRes.nextVerifiedState.totals.totalPopulation,
      cityMoney: cityMeta.money,
      onlineHoursMilli,
      cappedTotalTax: fin.cappedTotalTax,
      newlyAppliedCredits: input.newlyAppliedCredits,
      levelIdx,
      config,
    },
    clips,
  );
  const emaRes = updateTaxEma({
    prevTaxByClass: cityMeta.verifiedTaxByClass,
    prevHoursMilli: cityMeta.verifiedHoursMilli,
    cappedTaxByClass: fin.cappedTaxByClass,
    taxByClass: cityMeta.taxByClass,
    onlineHoursMilli,
    config,
  });
  return {
    nextVerifiedState: entityRes.nextVerifiedState,
    isOfflineGap,
    onlineHoursMilli,
    maxTaxByClass: fin.maxTaxByClass,
    cappedTaxByClass: fin.cappedTaxByClass,
    cappedTotalTax: fin.cappedTotalTax,
    minExpense: fin.minExpense,
    expectedMaxMoneyDelta: fin.expectedMaxMoneyDelta,
    newlyAppliedCreditsTotal: fin.newlyAppliedCreditsTotal,
    adjustDelta: fin.adjustDelta,
    nextMoney: cityMeta.money + fin.newlyAppliedCreditsTotal + request.moneyDelta + fin.adjustDelta,
    minXpDelta: xpRes.minXpDelta,
    maxXpDelta: xpRes.maxXpDelta,
    verifiedXpDelta: xpRes.verifiedXpDelta,
    ...emaRes,
    audit: clips.toAudit(-fin.adjustDelta, fin.clippedTax, xpRes.clippedXp),
  };
}

/**
 * 执行一次 `city.sync` 增量校验与防作弊核对，产出新已核数据、截断后税收/经验、资金守恒调整量与更新后的滑动平均。
 */
export function verifySyncBatch(input: VerifySyncBatchInput): VerifySyncBatchResult {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const clips = new ClipCollector();
  const levelIdx = clampInt(input.cityMeta.level - 1, 0, 9);
  const entityRes = applyAllEntityChanges(
    {
      baseState: input.verifiedState,
      changes: input.request.changes,
      levelIdx,
      budgetByService: input.cityMeta.budgetByService,
      windowStart: Math.min(input.cityMeta.lastSyncAt, input.serverNow),
      serverNow: input.serverNow,
      adSpeedups: input.adSpeedupsByConstructionId ?? {},
      serverCancelledConstructionIds: input.serverCancelledConstructionIds,
      terrain: input.terrain,
      cityClimate: input.cityClimate,
      nextSyncSeq: input.verifiedState.syncSeq + 1,
      config,
    },
    clips,
  );
  return evaluateBatchFinancials(input, entityRes, levelIdx, config, clips);
}

/**
 * 按 data-model.md 第 10 节规则计算单次离线收益记录。
 *
 * 未超过离线门槛（真人 10 分钟 / 机器人 60 分钟）时返回 null。
 */
export function calculateOfflineClaim(
  input: CalculateOfflineClaimInput,
): CalculateOfflineClaimResult | null {
  const config = input.config ?? BALANCE_CONFIG_V1;
  const elapsedMs = Math.max(0, input.toTime - input.fromTime);
  const elapsedSec = floorDiv(elapsedMs, MS_PER_SEC);
  const thresholdSec = input.isBot
    ? config.time.offlineThresholdBotSec
    : config.time.offlineThresholdHumanSec;
  if (elapsedSec <= thresholdSec) {
    return null;
  }

  const capHours = config.time.offlineCapGameHours;
  const extraHours = config.time.offlineExtendGameHours;
  const rawOfflineHoursMilli = floorDiv(elapsedMs, config.time.calendar.secPerGameHour);
  const capHoursMilli = capHours * 1_000;
  const cappedHoursMilli = Math.min(rawOfflineHoursMilli, capHoursMilli);

  const taxByClass = computeOfflineTaxByClass(
    input.verifiedTaxByClass,
    input.verifiedHoursMilli,
    input.taxRateByClass,
    cappedHoursMilli,
    config,
  );
  const totalTax =
    taxByClass.residential +
    taxByClass.commercial +
    taxByClass.industrial +
    taxByClass.agricultural;
  const maintenance = mulDivFloor(input.hourlyMaintenanceFloor, cappedHoursMilli, 1_000);

  return {
    claim: {
      id: `${input.cityId}_${String(input.fromTime)}`,
      fromTime: input.fromTime,
      toTime: input.toTime,
      capHours,
      extraHours,
      taxByClass,
      maintenance,
      tollsShown: input.tollsShown ?? 0,
      doubled: false,
      extended: false,
    },
    totalTax,
    netAmount: totalTax - maintenance,
    canExtend: rawOfflineHoursMilli > capHoursMilli,
  };
}

function computeOfflineTaxByClass(
  verifiedTaxByClass: TaxByClass,
  verifiedHoursMilli: number,
  taxRateByClass: TaxRateByClass,
  cappedHoursMilli: number,
  config: BalanceConfig,
): TaxByClass {
  if (verifiedHoursMilli <= 0 || cappedHoursMilli <= 0) {
    return { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  }
  const mults = config.money.taxRateMultipliersBps;
  const calcOne = (verifiedTax: number, tier: PolicyTier): number => {
    const effectiveBps = Math.min(mults[tier], mults.normal);
    const baseAtNormal = mulDivFloor(verifiedTax, cappedHoursMilli, verifiedHoursMilli);
    return mulDivFloor(baseAtNormal, effectiveBps, BPS_SCALE);
  };
  return {
    residential: calcOne(verifiedTaxByClass.residential, taxRateByClass.residential),
    commercial: calcOne(verifiedTaxByClass.commercial, taxRateByClass.commercial),
    industrial: calcOne(verifiedTaxByClass.industrial, taxRateByClass.industrial),
    agricultural: calcOne(verifiedTaxByClass.agricultural, taxRateByClass.agricultural),
  };
}

/** 从已解码的完整云存档构造全量重建基线用的 `SyncChanges`（供服务端直接从验过哈希的云存档重建）。 */
export function buildBaselineChangesFromSave(save: CitySaveData): SyncChanges {
  return {
    zonePatches: save.zonePatches.map((patch) => ({ ...patch })),
    buildingsUpsert: save.buildings.map((b) => ({
      ...b,
      residentsByEdu: [...b.residentsByEdu],
      jobsByStars: [...b.jobsByStars],
    })),
    buildingsRemove: [],
    roadsUpsert: save.roads.map((r) => ({ ...r, tiles: [...r.tiles] })),
    roadsRemove: [],
    railsUpsert: save.rails.map((r) => ({ ...r, tiles: [...r.tiles] })),
    railsRemove: [],
    objectsUpsert: save.objects.map((o) => ({ ...o })),
    objectsRemove: [],
    constructionsUpsert: save.constructions.map((c) => ({ ...c })),
    constructionsCancel: {
      cancelledIds: [],
      clientCancelledBorderConstructionIds: [],
    },
    clearedForestTiles: save.localState.clearedForestTiles,
    opLogCount: 0,
    opLogDigest: '',
  };
}

function sumBaselineUnappliedCredits(
  credits: readonly PendingCredit[],
  saveCreditsApplied: number,
  targetCreditsApplied?: number,
): { total: number; nextCreditsApplied: number } {
  const maxCreditSeq =
    targetCreditsApplied !== undefined
      ? Math.max(saveCreditsApplied, targetCreditsApplied)
      : undefined;
  let total = 0;
  let nextCreditsApplied = maxCreditSeq ?? saveCreditsApplied;
  for (const credit of credits) {
    if (credit.seq <= saveCreditsApplied) continue;
    if (maxCreditSeq !== undefined && credit.seq > maxCreditSeq) continue;
    total += credit.amount;
    if (credit.seq > nextCreditsApplied) {
      nextCreditsApplied = credit.seq;
    }
  }
  return { total, nextCreditsApplied };
}

function createBaselineSeedState(
  input: VerifyBaselineRebuildInput,
  configVersion: number,
): VerifiedCityState {
  const baseState = createEmptyVerifiedState(configVersion);
  if (input.existingPorts) {
    baseState.ports = [...input.existingPorts];
  }
  if (input.existingSaleCaps) {
    baseState.saleCaps = {
      ratesMilli: { ...input.existingSaleCaps.ratesMilli },
      latestRegionGameDate: input.existingSaleCaps.latestRegionGameDate,
    };
  }
  if (input.existingClearedForestRuns) {
    baseState.clearedForestRuns = input.existingClearedForestRuns.map((run) => ({ ...run }));
  }
  if (input.existingPaidForestCredit !== undefined) {
    baseState.paidForestCredit = Math.max(0, input.existingPaidForestCredit);
  }
  return baseState;
}

/**
 * 重建基线全量校验：严格核对 saveHash === expectedSaveHash，
 * 以 saveMoney + 后续未计入 credits 建立资金基线并全量重算 VerifiedCityState 与 totals。
 */
export function verifyBaselineRebuild(
  input: VerifyBaselineRebuildInput,
): VerifyBaselineRebuildResult {
  if (input.rebuild.saveHash !== input.expectedSaveHash) {
    return {
      ok: false,
      errorCode: 'SAVE_HASH_MISMATCH',
      reason: `存档哈希不匹配：上报 ${input.rebuild.saveHash}，服务端登记 ${input.expectedSaveHash}`,
    };
  }
  const config = input.config ?? BALANCE_CONFIG_V1;
  const clips = new ClipCollector();
  const baseState = createBaselineSeedState(input, config.version);
  const levelIdx = clampInt(input.cityMeta.level - 1, 0, 9);
  const { nextVerifiedState } = applyAllEntityChanges(
    {
      baseState,
      changes: input.rebuild.fullChanges,
      levelIdx,
      budgetByService: input.cityMeta.budgetByService,
      windowStart: 0,
      serverNow: input.serverNow,
      adSpeedups: input.adSpeedups ?? {},
      terrain: input.terrain,
      cityClimate: input.cityClimate,
      isBaselineRebuild: true,
      nextSyncSeq: input.nextSyncSeq,
      config,
    },
    clips,
  );
  const { total: unappliedCreditsTotal, nextCreditsApplied } = sumBaselineUnappliedCredits(
    input.unappliedCredits,
    input.rebuild.creditsApplied,
    input.targetCreditsApplied,
  );

  return {
    ok: true,
    verifiedState: nextVerifiedState,
    baselineMoney: input.saveMoney,
    unappliedCreditsTotal,
    expectedMoneyAfterCredits: input.saveMoney + unappliedCreditsTotal,
    creditsApplied: nextCreditsApplied,
    audit: clips.toAudit(0, 0, 0),
  };
}
