/**
 * 同步增量校验、资金守恒截断、指数衰减滑动平均、离线收益与重建基线引擎。
 *
 * 严格遵循纯整数与定点运算，无 Math.random / Date / Math.pow / Math.exp / Math.log，
 * 客户端预测与服务端校验调用完全相同的逻辑。
 */

import type {
  BaselineRebuild,
  CitySyncRequest,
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
import { BALANCE_CONFIG_V1, BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, decayByHalfLife, floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import { getRoadUnlockLevel } from './road-geometry';
import type { CitySaveData } from './save-codec';
import {
  applyZonePatches,
  computeVerifiedTotals,
  findRewardBuilding,
  getEffectiveSegmentLength,
  getFacilityBuildCost,
  getFacilityConstructionSec,
  hasActiveAgriTechPark,
  isKnownFacility,
  isObjectOperational,
} from './sync-costs';
import type { BudgetByService, PolicyTier } from './sync-costs';
import {
  computeClearForestCostFloor,
  MutableRoadOccupancy,
  verifySingleRoadUpsert,
} from './sync-road-verify';
import type { SimTerrainView } from './terrain-view';
import { createEmptyVerifiedState, VERIFIED_DATA_VERSION } from './verified-codec';
import type {
  VerifiedCityState,
  VerifiedPort,
  VerifiedSaleCaps,
  VerifiedTotals,
} from './verified-codec';

export { decayByHalfLife } from './fixed-math';
export type { BudgetByService, PolicyTier } from './sync-costs';

const MAP_GRID_SIZE = 256;
const MAP_TILE_COUNT = MAP_GRID_SIZE * MAP_GRID_SIZE;
const MAX_BUILDINGS_PER_CITY = 16_384;
const MAX_BUILDING_FOOTPRINT_DIM = 16;
const MAX_FACILITY_FOOTPRINT_DIM = 64;
const MAX_FACILITIES_PER_CITY = 16_384;
const MAX_ROADS_PER_CITY = 65_536;
const MAX_RAILS_PER_CITY = 65_536;
const MAX_CONSTRUCTIONS_PER_CITY = 16_384;
const MAX_SALE_RATE_MILLI = 1_000;
const MS_PER_SEC = 1_000;

/** 四类税率档位。 */
export interface TaxRateByClass {
  residential: PolicyTier;
  commercial: PolicyTier;
  industrial: PolicyTier;
  agricultural: PolicyTier;
}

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
  | 'STARTED_AT_CLAMPED'
  | 'FINISH_AT_CLAMPED'
  | 'PREMATURE_COMPLETION'
  | 'BUILDING_FOOTPRINT_INVALID'
  | 'BUILDING_COUNT_CAPPED'
  | 'BUILDING_OVERLAP'
  | 'BUILDING_OUTSIDE_ZONE'
  | 'BUILDING_STAR_CAPPED'
  | 'BUILDING_RESIDENTS_CAPPED'
  | 'BUILDING_JOBS_CAPPED'
  | 'BUILDING_JOB_STAR_CAPPED'
  | 'ROAD_REJECTED'
  | 'FACILITY_REJECTED'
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
  /** 城市地形只读视图；传入时执行坡地/桥梁/跨线桥地形与几何校验及权威造价重算。 */
  terrain?: SimTerrainView;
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
  /** 服务端已执行广告记录的工程加速秒数映射（constructionId -> speedupSec）。 */
  adSpeedups?: Readonly<Record<number, number>>;
  /** 城市地形只读视图；传入时执行道路地形合法性核验。 */
  terrain?: SimTerrainView;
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

function clampTuple4FromTop(
  tuple: readonly [number, number, number, number],
  maxSum: number,
): [number, number, number, number] {
  const out: [number, number, number, number] = [tuple[0], tuple[1], tuple[2], tuple[3]];
  let excess = out[0] + out[1] + out[2] + out[3] - maxSum;
  for (let i = 3; i >= 0 && excess > 0; i--) {
    const current = out[i] ?? 0;
    const cut = Math.min(current, excess);
    out[i] = current - cut;
    excess -= cut;
  }
  return out;
}

function sumTuple4(tuple: readonly [number, number, number, number]): number {
  return tuple[0] + tuple[1] + tuple[2] + tuple[3];
}

interface SanitizeBuildingContext {
  stars: number;
  area: number;
  densityMult: number;
  config: BalanceConfig;
}

function sanitizeBuilding(
  raw: SyncBuilding,
  levelIdx: number,
  hasAgriTechPark: boolean,
  config: BalanceConfig,
  clips: ClipCollector,
): SyncBuilding {
  const starCap = getBuildingStarCap(raw.type, levelIdx, hasAgriTechPark, config);
  let stars = raw.stars;
  if (stars > starCap) {
    stars = starCap;
    clips.add('BUILDING_STAR_CAPPED');
  }
  const ctx: SanitizeBuildingContext = {
    stars,
    area: raw.width * raw.depth,
    densityMult: config.growth.densityMultipliers[raw.density],
    config,
  };
  if (raw.type === 'residential') {
    return sanitizeResidentialBuilding(raw, ctx, clips);
  }
  return sanitizeWorkBuilding(raw, ctx, clips);
}

function getBuildingStarCap(
  type: SyncBuilding['type'],
  levelIdx: number,
  hasAgriTechPark: boolean,
  config: BalanceConfig,
): number {
  if (type === 'industrial') {
    return config.experience.indStarCaps[levelIdx] ?? 1;
  }
  if (type === 'agricultural') {
    const caps = hasAgriTechPark
      ? config.experience.agrStarCapsWithTechPark
      : config.experience.agrStarCaps;
    return caps[levelIdx] ?? 1;
  }
  return config.experience.resComStarCaps[levelIdx] ?? 1;
}

function sanitizeResidentialBuilding(
  raw: SyncBuilding,
  ctx: SanitizeBuildingContext,
  clips: ClipCollector,
): SyncBuilding {
  const maxRes =
    ctx.area * ctx.config.growth.lowDensityBasePerTile.residentialResidents * ctx.densityMult;
  let residentsByEdu: [number, number, number, number] = [...raw.residentsByEdu];
  if (sumTuple4(residentsByEdu) > maxRes) {
    residentsByEdu = clampTuple4FromTop(residentsByEdu, maxRes);
    clips.add('BUILDING_RESIDENTS_CAPPED');
  }
  const jobsByStars: [number, number, number, number] = [0, 0, 0, 0];
  if (sumTuple4(raw.jobsByStars) > 0) {
    clips.add('BUILDING_JOBS_CAPPED');
  }
  return { ...raw, stars: ctx.stars, residentsByEdu, jobsByStars };
}

function sanitizeWorkBuilding(
  raw: SyncBuilding,
  ctx: SanitizeBuildingContext,
  clips: ClipCollector,
): SyncBuilding {
  const residentsByEdu: [number, number, number, number] = [0, 0, 0, 0];
  if (sumTuple4(raw.residentsByEdu) > 0) {
    clips.add('BUILDING_RESIDENTS_CAPPED');
  }
  let jobsByStars: [number, number, number, number] = [...raw.jobsByStars];
  for (let s = ctx.stars; s < 4; s++) {
    if ((jobsByStars[s] ?? 0) > 0) {
      jobsByStars[s] = 0;
      clips.add('BUILDING_JOB_STAR_CAPPED');
    }
  }
  const maxJobs = computeMaxBuildingJobs(raw.type, ctx.area, ctx.densityMult, ctx.config);
  if (sumTuple4(jobsByStars) > maxJobs) {
    jobsByStars = clampTuple4FromTop(jobsByStars, maxJobs);
    clips.add('BUILDING_JOBS_CAPPED');
  }
  return { ...raw, stars: ctx.stars, residentsByEdu, jobsByStars };
}

function computeMaxBuildingJobs(
  type: SyncBuilding['type'],
  area: number,
  densityMult: number,
  config: BalanceConfig,
): number {
  const base = config.growth.lowDensityBasePerTile;
  if (type === 'commercial') {
    return area * Math.max(base.mallJobs, base.officeJobs) * densityMult;
  }
  if (type === 'industrial') {
    return area * base.industrialJobs * densityMult;
  }
  return Math.max(1, mulDivCeil(area, base.agricultureJobsBps, BPS_SCALE));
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
  terrain: SimTerrainView | undefined;
  config: BalanceConfig;
}

interface InfraApplyResult {
  roads: SyncRoadSegment[];
  rails: SyncRailSegment[];
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  infraBuildCostFloor: number;
  infraBuildCostById: Map<number, number>;
}

function applyRoadChanges(
  params: InfraApplyParams,
  infraBuildCostById: Map<number, number>,
  clips: ClipCollector,
): number {
  const { roadsMap, constructionsMap, changes, cityLevel, terrain, config } = params;
  for (const id of changes.roadsRemove) {
    roadsMap.delete(id);
    deleteConstructionsForObject(constructionsMap, id);
  }
  const occupancy =
    terrain !== undefined && changes.roadsUpsert.length > 0
      ? new MutableRoadOccupancy(roadsMap.values())
      : undefined;
  let roadCostFloor = 0;
  for (const road of changes.roadsUpsert) {
    const prev = roadsMap.get(road.id);
    if (!prev && roadsMap.size >= MAX_ROADS_PER_CITY) {
      clips.add('ROAD_REJECTED');
      continue;
    }
    const verified = verifySingleRoadUpsert({
      road,
      prev,
      cityLevel,
      terrain,
      occupancy,
      config,
    });
    if (!verified.accepted) {
      clips.add('ROAD_REJECTED');
      continue;
    }
    roadCostFloor += verified.costFloor;
    addCostById(infraBuildCostById, verified.road.id, verified.costFloor);
    roadsMap.set(verified.road.id, verified.road);
  }
  return roadCostFloor;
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
  const roadCostFloor = applyRoadChanges(params, infraBuildCostById, clips);
  const railCostFloor = applyRailChanges(params, infraBuildCostById);
  return {
    roads: sortedValuesById(params.roadsMap),
    rails: sortedValuesById(params.railsMap),
    roadsMap: params.roadsMap,
    railsMap: params.railsMap,
    infraBuildCostFloor: roadCostFloor + railCostFloor,
    infraBuildCostById,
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
  if (prev.finishAt <= prev.startedAt) {
    return serverNow <= prev.undoUntil ? prev.paid : 0;
  }
  if (serverNow >= prev.finishAt) {
    return 0;
  }
  if (serverNow <= prev.undoUntil) {
    return prev.paid;
  }
  const totalMs = prev.finishAt - prev.startedAt;
  const remainingMs = prev.finishAt - serverNow;
  return mulDivFloor(prev.paid, Math.min(remainingMs, totalMs), totalMs);
}

interface ConstructionsCancelContext {
  constructionsMap: Map<number, SyncConstruction>;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  cancelledIdSet: ReadonlySet<number>;
  serverNow: number;
  serverCancelledIds: ReadonlySet<number> | undefined;
}

function cancelUpgradeConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj?.status !== 'upgrading' || obj.level >= prev.toLevel) {
    return 0;
  }
  const restoredLevel = prev.fromLevel > 0 ? Math.min(obj.level, prev.fromLevel) : obj.level;
  ctx.objectsMap.set(prev.objectId, { ...obj, status: 'active', level: restoredLevel });
  return refund;
}

function cancelBuildConstruction(
  prev: SyncConstruction,
  ctx: ConstructionsCancelContext,
  refund: number,
): number {
  const isServerCancelled = ctx.serverCancelledIds?.has(prev.id) ?? false;
  const obj = ctx.objectsMap.get(prev.objectId);
  if (obj) {
    if (isObjectOperational(obj.status) && !isServerCancelled) {
      return 0;
    }
    ctx.objectsMap.delete(prev.objectId);
    return refund;
  }
  if (ctx.roadsMap.delete(prev.objectId) || ctx.railsMap.delete(prev.objectId)) {
    return refund;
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

function hasDuplicateRewardBuilding(
  objectsMap: Map<number, SyncFacilityObject>,
  raw: SyncFacilityObject,
): boolean {
  for (const other of objectsMap.values()) {
    if (other.id !== raw.id && other.kind === 'reward_building' && other.subtype === raw.subtype) {
      return true;
    }
  }
  return false;
}

function isFacilityFootprintValid(raw: SyncFacilityObject): boolean {
  return (
    raw.width >= 1 &&
    raw.width <= MAX_FACILITY_FOOTPRINT_DIM &&
    raw.depth >= 1 &&
    raw.depth <= MAX_FACILITY_FOOTPRINT_DIM &&
    raw.anchorX >= 0 &&
    raw.anchorY >= 0 &&
    raw.anchorX + raw.width <= MAP_GRID_SIZE &&
    raw.anchorY + raw.depth <= MAP_GRID_SIZE
  );
}

function isRewardBuildingAllowed(
  raw: SyncFacilityObject,
  objectsMap: Map<number, SyncFacilityObject>,
  levelIdx: number,
  config: BalanceConfig,
): boolean {
  const reward = findRewardBuilding(raw.subtype, config);
  if (!reward || levelIdx + 1 < reward.unlockLevel) {
    return false;
  }
  return !hasDuplicateRewardBuilding(objectsMap, raw);
}

function isFacilityAllowed(
  raw: SyncFacilityObject,
  objectsMap: Map<number, SyncFacilityObject>,
  levelIdx: number,
  config: BalanceConfig,
): boolean {
  if (!isKnownFacility(raw, config) || !isFacilityFootprintValid(raw)) {
    return false;
  }
  if (!objectsMap.has(raw.id) && objectsMap.size >= MAX_FACILITIES_PER_CITY) {
    return false;
  }
  if (raw.kind === 'reward_building') {
    return isRewardBuildingAllowed(raw, objectsMap, levelIdx, config);
  }
  if (raw.kind === 'transport_facility' && raw.subtype === 'interchange') {
    return levelIdx + 1 >= getRoadUnlockLevel('highway');
  }
  return true;
}

interface FacilityApplyParams {
  objectsMap: Map<number, SyncFacilityObject>;
  constructionsMap: Map<number, SyncConstruction>;
  changes: SyncChanges;
  levelIdx: number;
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  config: BalanceConfig;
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

function applyFacilityChanges(
  params: FacilityApplyParams,
  clips: ClipCollector,
): {
  objects: SyncFacilityObject[];
  objectsMap: Map<number, SyncFacilityObject>;
  facilityBuildCostFloor: number;
  facilityBuildCostById: Map<number, number>;
} {
  const { objectsMap } = params;
  for (const id of params.changes.objectsRemove) {
    objectsMap.delete(id);
    deleteConstructionsForObject(params.constructionsMap, id);
  }
  let facilityBuildCostFloor = 0;
  const facilityBuildCostById = new Map<number, number>();

  for (const raw of params.changes.objectsUpsert) {
    if (!isFacilityAllowed(raw, objectsMap, params.levelIdx, params.config)) {
      clips.add('FACILITY_REJECTED');
      continue;
    }
    const prev = objectsMap.get(raw.id);
    const outcome = verifySingleFacility(raw, prev, params, clips);
    if (!outcome) {
      clips.add('FACILITY_REJECTED');
      continue;
    }
    if (outcome.mutation === 'morphed') {
      deleteConstructionsForObject(params.constructionsMap, outcome.verified.id);
    } else if (outcome.consumedConstructionId !== undefined) {
      params.constructionsMap.delete(outcome.consumedConstructionId);
    }
    facilityBuildCostFloor += outcome.buildCost;
    addCostById(facilityBuildCostById, outcome.verified.id, outcome.buildCost);
    objectsMap.set(outcome.verified.id, outcome.verified);
  }

  return {
    objects: sortedValuesById(objectsMap),
    objectsMap,
    facilityBuildCostFloor,
    facilityBuildCostById,
  };
}

function resolvePrematureUpgrade(
  rawStatus: SyncFacilityObject['status'],
  prevLevel: number,
  finishAt: number,
  clips: ClipCollector,
): { status: SyncFacilityObject['status']; level: number; finishAt: number } {
  if (rawStatus === 'active') {
    clips.add('PREMATURE_COMPLETION');
    return { status: 'upgrading', level: prevLevel, finishAt };
  }
  return { status: rawStatus, level: prevLevel, finishAt };
}

function resolvePrematureFacility(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    prevOperational: boolean;
    finishAt: number;
  },
  clips: ClipCollector,
): { status: SyncFacilityObject['status']; level: number; finishAt: number } {
  if (params.mutation === 'upgrade' && params.prev !== undefined && params.prevOperational) {
    return resolvePrematureUpgrade(params.raw.status, params.prev.level, params.finishAt, clips);
  }
  if (isObjectOperational(params.raw.status)) {
    // 未到服务端认定完工时刻却上报任何生效状态（active / upgrading / demolishing），一律强制降回在建态。
    clips.add('PREMATURE_COMPLETION');
    return { status: 'constructing', level: params.raw.level, finishAt: params.finishAt };
  }
  return { status: params.raw.status, level: params.raw.level, finishAt: params.finishAt };
}

function resolveFacilityCompletion(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    mutation: Exclude<FacilityMutationKind, 'rejected'>;
    startedAt: number;
    minFinishAt: number;
    serverNow: number;
  },
  clips: ClipCollector,
): { status: SyncFacilityObject['status']; level: number; finishAt: number } {
  let finishAt = params.raw.finishAt;
  if (finishAt < params.minFinishAt) {
    finishAt = params.minFinishAt;
    clips.add('FINISH_AT_CLAMPED');
  }
  const prevOperational = params.prev !== undefined && isObjectOperational(params.prev.status);
  if (params.mutation === 'unchanged' && prevOperational) {
    return { status: params.raw.status, level: params.raw.level, finishAt };
  }
  if (params.minFinishAt > params.serverNow) {
    return resolvePrematureFacility(
      {
        raw: params.raw,
        prev: params.prev,
        mutation: params.mutation,
        prevOperational,
        finishAt,
      },
      clips,
    );
  }
  const settledFinishAt =
    params.raw.status === 'active' && finishAt > params.serverNow
      ? Math.max(params.startedAt, params.minFinishAt)
      : finishAt;
  return { status: params.raw.status, level: params.raw.level, finishAt: settledFinishAt };
}

type FacilityMutationKind = 'new' | 'morphed' | 'upgrade' | 'unchanged' | 'rejected';

function classifyFacilityMutation(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
): FacilityMutationKind {
  if (!prev) return 'new';
  const prevArea = prev.width * prev.depth;
  const nextArea = raw.width * raw.depth;
  if (prev.kind !== raw.kind || prev.subtype !== raw.subtype || nextArea > prevArea) {
    return 'morphed';
  }
  if (nextArea < prevArea || raw.level < prev.level) {
    return 'rejected';
  }
  return raw.level > prev.level ? 'upgrade' : 'unchanged';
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
  if (prev?.status !== 'upgrading' || raw.level <= prev.level) return undefined;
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
  windowStart: number;
  serverNow: number;
  objectSpeedupSec: Map<number, number>;
  config: BalanceConfig;
}

interface VerifiedFacilityOutcome {
  verified: SyncFacilityObject;
  buildCost: number;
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
  const activeUpgrade =
    mutation === 'upgrade'
      ? findPendingUpgradeConstruction(params.constructionsMap, raw, prev)
      : undefined;
  const rawDeltaCost = computeFacilityDeltaCost(raw, prev, mutation === 'morphed', params.config);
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

function verifySingleFacility(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  params: SingleFacilityVerifyParams,
  clips: ClipCollector,
): VerifiedFacilityOutcome | null {
  const mutation = classifyFacilityMutation(raw, prev);
  if (mutation === 'rejected') {
    return null;
  }
  const { activeUpgrade, buildCost, startedAt } = resolveFacilityCostAndStart(
    raw,
    prev,
    mutation,
    params,
    clips,
  );
  const speedupMs = (params.objectSpeedupSec.get(raw.id) ?? 0) * MS_PER_SEC;
  const durationMs = getFacilityConstructionSec(raw, params.config) * MS_PER_SEC;
  const minFinishAt = computeMinFinishAt(startedAt, durationMs, speedupMs);
  const { status, level, finishAt } = resolveFacilityCompletion(
    {
      raw,
      prev,
      mutation,
      startedAt,
      minFinishAt,
      serverNow: params.serverNow,
    },
    clips,
  );
  return {
    verified: { ...raw, level, startedAt, finishAt, status },
    buildCost,
    mutation,
    consumedConstructionId: activeUpgrade && level === raw.level ? activeUpgrade.id : undefined,
  };
}

function computeFacilityDeltaCost(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  isMorphed: boolean,
  config: BalanceConfig,
): number {
  const newCost = getFacilityBuildCost(raw, config);
  if (!prev || isMorphed) return newCost;
  if (raw.level > prev.level) {
    const oldCost = getFacilityBuildCost(prev, config);
    return Math.max(0, newCost - oldCost);
  }
  return 0;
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

interface ConstructionsUpsertContext {
  constructionsMap: Map<number, SyncConstruction>;
  objectsMap: Map<number, SyncFacilityObject>;
  roadsMap: Map<number, SyncRoadSegment>;
  railsMap: Map<number, SyncRailSegment>;
  cancelledIdSet: ReadonlySet<number>;
  remainingCostByObjectId: Map<number, number>;
  windowStart: number;
  serverNow: number;
  adSpeedups: Readonly<Record<number, number>>;
  config: BalanceConfig;
}

function resolveConstructionDurationMs(
  item: Pick<SyncConstruction, 'objectId' | 'kind' | 'toLevel'>,
  ctx: ConstructionsUpsertContext,
): number {
  if (item.kind === 'demolish') return 0;
  const obj = ctx.objectsMap.get(item.objectId);
  if (!obj) return 0;
  const targetObj =
    item.kind === 'upgrade' && item.toLevel > 0 ? { ...obj, level: item.toLevel } : obj;
  return getFacilityConstructionSec(targetObj, ctx.config) * MS_PER_SEC;
}

function clampConstructionFinishAt(
  item: Pick<SyncConstruction, 'id' | 'objectId' | 'kind' | 'toLevel'>,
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
  const speedupSec = Object.hasOwn(ctx.adSpeedups, item.id) ? (ctx.adSpeedups[item.id] ?? 0) : 0;
  const speedupMs = speedupSec * MS_PER_SEC;
  const minFinishAt = computeMinFinishAt(startedAt, durationMs, speedupMs);
  const vacateMs = ctx.config.time.constructionSec.expropriateOrDisconnectVacate * MS_PER_SEC;
  const maxFinishAt = startedAt + Math.max(0, Math.max(durationMs, vacateMs) - speedupMs);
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
  const clampedFinishAt = clampConstructionFinishAt(prev, prev.startedAt, raw.finishAt, ctx, clips);
  const nextFinishAt = Math.min(prev.finishAt, clampedFinishAt);
  if (nextFinishAt !== clampedFinishAt) {
    clips.add('FINISH_AT_CLAMPED');
  }
  ctx.constructionsMap.set(prev.id, { ...prev, finishAt: nextFinishAt });
}

function hasConstructionTarget(objectId: number, ctx: ConstructionsUpsertContext): boolean {
  return ctx.objectsMap.has(objectId) || ctx.roadsMap.has(objectId) || ctx.railsMap.has(objectId);
}

function allocateConstructionPaid(
  raw: SyncConstruction,
  remainingCostByObjectId: Map<number, number>,
  clips: ClipCollector,
): number {
  if (raw.kind === 'demolish') {
    if (raw.paid !== 0) {
      clips.add('CONSTRUCTION_PAID_CLAMPED');
    }
    return 0;
  }
  const availableCost = remainingCostByObjectId.get(raw.objectId) ?? 0;
  const paid = Math.min(raw.paid, availableCost);
  if (paid !== raw.paid) {
    clips.add('CONSTRUCTION_PAID_CLAMPED');
  }
  remainingCostByObjectId.set(raw.objectId, availableCost - paid);
  return paid;
}

function insertNewConstruction(
  raw: SyncConstruction,
  ctx: ConstructionsUpsertContext,
  clips: ClipCollector,
): void {
  if (
    !hasConstructionTarget(raw.objectId, ctx) ||
    ctx.constructionsMap.size >= MAX_CONSTRUCTIONS_PER_CITY
  ) {
    clips.add('CONSTRUCTION_REJECTED');
    return;
  }
  const startedAt = resolveVerifiedStartedAt(
    raw.startedAt,
    undefined,
    ctx.windowStart,
    ctx.serverNow,
    clips,
  );
  const undoUntil = startedAt + ctx.config.time.operation.undoWindowSec * MS_PER_SEC;
  const paid = allocateConstructionPaid(raw, ctx.remainingCostByObjectId, clips);
  const finishAt = clampConstructionFinishAt(raw, startedAt, raw.finishAt, ctx, clips);
  ctx.constructionsMap.set(raw.id, { ...raw, paid, startedAt, finishAt, undoUntil });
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

function isBuildingWithinMatchingZone(
  raw: SyncBuilding,
  zoneGrid: Uint8Array,
  densityGrid: Uint8Array,
): boolean {
  const expectedZone = encodeZoneType(raw.type);
  const reqDensity = encodeDensityTier(raw.density);
  for (let dy = 0; dy < raw.depth; dy++) {
    const rowStart = (raw.anchorY + dy) * MAP_GRID_SIZE + raw.anchorX;
    for (let dx = 0; dx < raw.width; dx++) {
      const idx = rowStart + dx;
      if ((zoneGrid[idx] ?? 0) !== expectedZone || reqDensity > (densityGrid[idx] ?? 0)) {
        return false;
      }
    }
  }
  return true;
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

function applyBuildingChanges(
  prevBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
  params: {
    levelIdx: number;
    hasAgriTechPark: boolean;
    zoneGrid: Uint8Array;
    densityGrid: Uint8Array;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): SyncBuilding[] {
  const buildingsMap = indexById(prevBuildings);
  for (const id of changes.buildingsRemove) {
    buildingsMap.delete(id);
  }
  const occupied = new Uint32Array(MAP_TILE_COUNT);
  for (const existing of buildingsMap.values()) {
    fillBuildingFootprint(existing, occupied, existing.id);
  }
  for (const raw of changes.buildingsUpsert) {
    if (!isBuildingFootprintValid(raw)) {
      clips.add('BUILDING_FOOTPRINT_INVALID');
      continue;
    }
    const prev = buildingsMap.get(raw.id);
    if (!prev && buildingsMap.size >= MAX_BUILDINGS_PER_CITY) {
      clips.add('BUILDING_COUNT_CAPPED');
      continue;
    }
    if (!isBuildingWithinMatchingZone(raw, params.zoneGrid, params.densityGrid)) {
      clips.add('BUILDING_OUTSIDE_ZONE');
      continue;
    }
    if (hasBuildingOverlap(raw, occupied)) {
      clips.add('BUILDING_OVERLAP');
      continue;
    }
    const clean = sanitizeBuilding(
      raw,
      params.levelIdx,
      params.hasAgriTechPark,
      params.config,
      clips,
    );
    if (prev) {
      fillBuildingFootprint(prev, occupied, 0);
    }
    fillBuildingFootprint(clean, occupied, clean.id);
    buildingsMap.set(clean.id, clean);
  }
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

interface FacilitiesAndConstructionsResult {
  objects: SyncFacilityObject[];
  constructions: SyncConstruction[];
  facilityBuildCostFloor: number;
}

function applyFacilitiesAndConstructions(
  params: EntityChangesParams,
  state: {
    objectsMap: Map<number, SyncFacilityObject>;
    constructionsMap: Map<number, SyncConstruction>;
    cancelledIdSet: ReadonlySet<number>;
    infra: InfraApplyResult;
  },
  clips: ClipCollector,
): FacilitiesAndConstructionsResult {
  const { changes, config } = params;
  const { objectsMap, constructionsMap, cancelledIdSet, infra } = state;
  const objectSpeedupSec = collectDedupedObjectSpeedupSec(
    constructionsMap,
    changes.constructionsUpsert,
    cancelledIdSet,
    params.adSpeedups,
  );
  const facRes = applyFacilityChanges(
    {
      objectsMap,
      constructionsMap,
      changes,
      levelIdx: params.levelIdx,
      windowStart: params.windowStart,
      serverNow: params.serverNow,
      objectSpeedupSec,
      config,
    },
    clips,
  );
  const upsertCtx: ConstructionsUpsertContext = {
    constructionsMap,
    objectsMap: facRes.objectsMap,
    roadsMap: infra.roadsMap,
    railsMap: infra.railsMap,
    cancelledIdSet,
    remainingCostByObjectId: mergeCostMaps(facRes.facilityBuildCostById, infra.infraBuildCostById),
    windowStart: params.windowStart,
    serverNow: params.serverNow,
    adSpeedups: params.adSpeedups,
    config,
  };
  applyConstructionsUpsert(changes.constructionsUpsert, upsertCtx, clips);
  return {
    objects: facRes.objects,
    constructions: sortedValuesById(constructionsMap),
    facilityBuildCostFloor: facRes.facilityBuildCostFloor,
  };
}

function applyInfraFacilitiesAndConstructions(
  params: EntityChangesParams,
  clips: ClipCollector,
): { infra: InfraApplyResult; fac: FacilitiesAndConstructionsResult; validCancelRefund: number } {
  const { baseState, changes, config } = params;
  const objectsMap = indexById(baseState.objects);
  const roadsMap = indexById(baseState.roads);
  const railsMap = indexById(baseState.rails);
  const constructionsMap = indexById(baseState.constructions);
  const cancelledIdSet = new Set<number>([
    ...changes.constructionsCancel.cancelledIds,
    ...changes.constructionsCancel.clientCancelledBorderConstructionIds,
  ]);
  const validCancelRefund = applyConstructionsCancel(
    {
      constructionsMap,
      objectsMap,
      roadsMap,
      railsMap,
      cancelledIdSet,
      serverNow: params.serverNow,
      serverCancelledIds: params.serverCancelledConstructionIds,
    },
    clips,
  );
  const infra = applyRoadAndRailChanges(
    {
      roadsMap,
      railsMap,
      constructionsMap,
      changes,
      cityLevel: params.levelIdx + 1,
      terrain: params.terrain,
      config,
    },
    clips,
  );
  const fac = applyFacilitiesAndConstructions(
    params,
    { objectsMap, constructionsMap, cancelledIdSet, infra },
    clips,
  );
  return { infra, fac, validCancelRefund };
}

function applyAllEntityChanges(
  params: EntityChangesParams,
  clips: ClipCollector,
): EntityChangesResult {
  const { baseState, changes, config } = params;
  const zoneResult = applyZonePatches(baseState.zonePatches, changes.zonePatches, config);
  if (zoneResult.truncated) {
    clips.add('ZONE_PATCH_LIMIT_EXCEEDED');
  }
  const { infra, fac, validCancelRefund } = applyInfraFacilitiesAndConstructions(params, clips);
  const hasAgriTechPark = hasActiveAgriTechPark(fac.objects);
  const buildings = applyBuildingChanges(
    baseState.buildings,
    changes,
    {
      levelIdx: params.levelIdx,
      hasAgriTechPark,
      zoneGrid: zoneResult.zoneGrid,
      densityGrid: zoneResult.densityGrid,
      config,
    },
    clips,
  );
  const totals = computeVerifiedTotals(
    {
      buildings,
      roads: infra.roads,
      rails: infra.rails,
      objects: fac.objects,
      zoneTileCounts: zoneResult.zoneTileCounts,
      budgetByService: params.budgetByService,
    },
    config,
  );
  const buildCostFloor =
    zoneResult.zoningBuildCostFloor +
    infra.infraBuildCostFloor +
    fac.facilityBuildCostFloor +
    computeClearForestCostFloor(changes.clearedForestTiles, params.terrain, config);

  return {
    nextVerifiedState: buildNextVerifiedSnapshot({
      baseState,
      nextSyncSeq: params.nextSyncSeq,
      configVersion: config.version,
      zonePatches: zoneResult.zonePatches,
      buildings,
      objects: fac.objects,
      roads: infra.roads,
      rails: infra.rails,
      constructions: fac.constructions,
      totals,
    }),
    buildCostFloor,
    validCancelRefund,
    hasAgriTechPark,
  };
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
  const baseState = createEmptyVerifiedState(config.version);
  if (input.existingPorts) {
    baseState.ports = [...input.existingPorts];
  }
  if (input.existingSaleCaps) {
    baseState.saleCaps = {
      ratesMilli: { ...input.existingSaleCaps.ratesMilli },
      latestRegionGameDate: input.existingSaleCaps.latestRegionGameDate,
    };
  }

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
