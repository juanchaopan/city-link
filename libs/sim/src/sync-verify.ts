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
import { BALANCE_CONFIG_V1, BPS_SCALE, CURRENCY_SUBUNIT_PER_YUAN } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { integerSqrt } from './config/validate-helpers';
import { clampInt, decayByHalfLife, floorDiv, mulDivCeil, mulDivFloor } from './fixed-math';
import {
  applyZonePatches,
  computeHourlyMaintenanceFloor,
  computeVerifiedTotals,
  getFacilityBuildCost,
  getFacilityConstructionSec,
  getRoadCostConfig,
  hasActiveAgriTechPark,
} from './sync-costs';
import type { BudgetByService, PolicyTier } from './sync-costs';
import { createEmptyVerifiedState, VERIFIED_DATA_VERSION } from './verified-codec';
import type {
  VerifiedCityState,
  VerifiedPort,
  VerifiedSaleCaps,
  VerifiedTotals,
} from './verified-codec';

export { decayByHalfLife } from './fixed-math';
export type { BudgetByService, PolicyTier } from './sync-costs';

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
  | 'BUILDING_STAR_CAPPED'
  | 'BUILDING_RESIDENTS_CAPPED'
  | 'BUILDING_JOBS_CAPPED'
  | 'BUILDING_JOB_STAR_CAPPED'
  | 'UNKNOWN_CANCELLED_CONSTRUCTION'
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
  /** 负向资金纠偏量（<= 0；若未超上限则为 0），保证 request.moneyDelta + adjustDelta <= expectedMaxMoneyDelta。 */
  adjustDelta: number;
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
  nextSyncSeq: number;
  serverNow: number;
  existingPorts?: readonly VerifiedPort[];
  existingSaleCaps?: VerifiedSaleCaps;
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

function applyRoadAndRailChanges(
  prevRoads: readonly SyncRoadSegment[],
  prevRails: readonly SyncRailSegment[],
  changes: SyncChanges,
  config: BalanceConfig,
): { roads: SyncRoadSegment[]; rails: SyncRailSegment[]; infraBuildCostFloor: number } {
  const roadsMap = indexById(prevRoads);
  for (const id of changes.roadsRemove) {
    roadsMap.delete(id);
  }
  let infraBuildCostFloor = 0;
  for (const road of changes.roadsUpsert) {
    const prev = roadsMap.get(road.id);
    const addedLength = prev ? Math.max(0, road.length - prev.length) : road.length;
    if (addedLength > 0) {
      infraBuildCostFloor +=
        addedLength * getRoadCostConfig(road.grade, road.elevated, config).buildCost;
    }
    roadsMap.set(road.id, road);
  }

  const railsMap = indexById(prevRails);
  for (const id of changes.railsRemove) {
    railsMap.delete(id);
  }
  for (const rail of changes.railsUpsert) {
    const prev = railsMap.get(rail.id);
    const addedLength = prev ? Math.max(0, rail.length - prev.length) : rail.length;
    if (addedLength > 0) {
      infraBuildCostFloor += addedLength * config.money.transportInfra.railTrack.buildCost;
    }
    railsMap.set(rail.id, rail);
  }

  return {
    roads: sortedValuesById(roadsMap),
    rails: sortedValuesById(railsMap),
    infraBuildCostFloor,
  };
}

function computeCancelRefund(prev: SyncConstruction, serverNow: number): number {
  if (serverNow <= prev.undoUntil || prev.borderPortRef !== undefined) {
    return prev.paid;
  }
  const totalMs = prev.finishAt - prev.startedAt;
  if (totalMs <= 0) {
    return 0;
  }
  const remainingMs = Math.max(0, prev.finishAt - serverNow);
  return mulDivFloor(prev.paid, Math.min(remainingMs, totalMs), totalMs);
}

function applyConstructionsCancel(
  constructionsMap: Map<number, SyncConstruction>,
  changes: SyncChanges,
  serverNow: number,
  clips: ClipCollector,
): number {
  const allCancelledIds = new Set<number>([
    ...changes.constructionsCancel.cancelledIds,
    ...changes.constructionsCancel.clientCancelledBorderConstructionIds,
  ]);
  let validCancelRefund = 0;
  for (const cancelId of allCancelledIds) {
    const prev = constructionsMap.get(cancelId);
    if (!prev) {
      clips.add('UNKNOWN_CANCELLED_CONSTRUCTION');
      continue;
    }
    validCancelRefund += computeCancelRefund(prev, serverNow);
    constructionsMap.delete(cancelId);
  }
  return validCancelRefund;
}

function collectObjectSpeedupSec(
  constructions: readonly SyncConstruction[],
  adSpeedups: Readonly<Record<number, number>>,
): Map<number, number> {
  const byObjectId = new Map<number, number>();
  for (const c of constructions) {
    const sec = adSpeedups[c.id] ?? 0;
    if (sec > 0) {
      byObjectId.set(c.objectId, (byObjectId.get(c.objectId) ?? 0) + sec);
    }
  }
  return byObjectId;
}

function applyFacilityChanges(
  params: {
    prevObjects: readonly SyncFacilityObject[];
    changes: SyncChanges;
    windowStart: number;
    serverNow: number;
    objectSpeedupSec: Map<number, number>;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): { objects: SyncFacilityObject[]; facilityBuildCostFloor: number } {
  const objectsMap = indexById(params.prevObjects);
  for (const id of params.changes.objectsRemove) {
    objectsMap.delete(id);
  }
  let facilityBuildCostFloor = 0;

  for (const raw of params.changes.objectsUpsert) {
    const prev = objectsMap.get(raw.id);
    const { verified, buildCost } = verifySingleFacility(raw, prev, params, clips);
    facilityBuildCostFloor += buildCost;
    objectsMap.set(verified.id, verified);
  }

  return { objects: sortedValuesById(objectsMap), facilityBuildCostFloor };
}

function resolveFacilityCompletion(
  params: {
    raw: SyncFacilityObject;
    prev: SyncFacilityObject | undefined;
    startedAt: number;
    minFinishAt: number;
    serverNow: number;
  },
  clips: ClipCollector,
): { status: SyncFacilityObject['status']; finishAt: number } {
  let finishAt = params.raw.finishAt;
  if (finishAt < params.minFinishAt) {
    finishAt = params.minFinishAt;
    clips.add('FINISH_AT_CLAMPED');
  }
  if (params.raw.status !== 'active' || params.prev?.status === 'active') {
    return { status: params.raw.status, finishAt };
  }
  if (params.minFinishAt > params.serverNow) {
    // 未到服务端认定完工时刻却上报在用，按在建记入已核数据，已完工对象不回退。
    clips.add('PREMATURE_COMPLETION');
    return { status: params.prev?.status === 'upgrading' ? 'upgrading' : 'constructing', finishAt };
  }
  return {
    status: 'active',
    finishAt:
      finishAt > params.serverNow ? Math.max(params.startedAt, params.minFinishAt) : finishAt,
  };
}

function verifySingleFacility(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  params: {
    windowStart: number;
    serverNow: number;
    objectSpeedupSec: Map<number, number>;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): { verified: SyncFacilityObject; buildCost: number } {
  const buildCost = computeFacilityDeltaCost(raw, prev, params.config);
  const startedAt = resolveVerifiedStartedAt(
    raw.startedAt,
    prev?.startedAt,
    params.windowStart,
    params.serverNow,
    clips,
  );
  const speedupMs = (params.objectSpeedupSec.get(raw.id) ?? 0) * MS_PER_SEC;
  const durationMs = getFacilityConstructionSec(raw, params.config) * MS_PER_SEC;
  const minFinishAt = computeMinFinishAt(startedAt, prev, durationMs, speedupMs);
  const { status, finishAt } = resolveFacilityCompletion(
    { raw, prev, startedAt, minFinishAt, serverNow: params.serverNow },
    clips,
  );
  return { verified: { ...raw, startedAt, finishAt, status }, buildCost };
}

function computeFacilityDeltaCost(
  raw: SyncFacilityObject,
  prev: SyncFacilityObject | undefined,
  config: BalanceConfig,
): number {
  const newCost = getFacilityBuildCost(raw, config);
  if (!prev) return newCost;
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

function computeMinFinishAt(
  startedAt: number,
  prev: { finishAt: number; status?: SyncFacilityObject['status'] } | undefined,
  durationMs: number,
  speedupMs: number,
): number {
  if (prev !== undefined && prev.status !== 'active') {
    return Math.max(startedAt, prev.finishAt - speedupMs);
  }
  return startedAt + Math.max(0, durationMs - speedupMs);
}

function applyConstructionsUpsert(
  constructionsMap: Map<number, SyncConstruction>,
  objectsMap: Map<number, SyncFacilityObject>,
  upserts: readonly SyncConstruction[],
  params: {
    windowStart: number;
    serverNow: number;
    adSpeedups: Readonly<Record<number, number>>;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): void {
  for (const raw of upserts) {
    const prev = constructionsMap.get(raw.id);
    const startedAt = resolveVerifiedStartedAt(
      raw.startedAt,
      prev?.startedAt,
      params.windowStart,
      params.serverNow,
      clips,
    );
    const speedupMs = (params.adSpeedups[raw.id] ?? 0) * MS_PER_SEC;
    const obj = objectsMap.get(raw.objectId);
    const durationMs =
      raw.kind === 'demolish' || !obj
        ? 0
        : getFacilityConstructionSec(obj, params.config) * MS_PER_SEC;
    const minFinishAt = computeMinFinishAt(startedAt, prev, durationMs, speedupMs);
    let finishAt = raw.finishAt;
    if (finishAt < minFinishAt) {
      finishAt = minFinishAt;
      clips.add('FINISH_AT_CLAMPED');
    }
    constructionsMap.set(raw.id, { ...raw, startedAt, finishAt });
  }
}

function getSaleCapMilli(saleCaps: VerifiedSaleCaps, key: string): number {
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
  const agrStarCaps = hasAgriTechPark
    ? config.experience.agrStarCapsWithTechPark
    : config.experience.agrStarCaps;
  const agrMaxStar = agrStarCaps[levelIdx] ?? 1;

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
  const agrOutputBase =
    totals.agriculturalTiles * config.growth.lowDensityBasePerTile.agricultureOutputPerDay;
  const agrOutput = hasAgriTechPark
    ? mulDivCeil(
        agrOutputBase,
        config.growth.lowDensityBasePerTile.agricultureTechParkOutputMultiplierBps,
        BPS_SCALE,
      )
    : agrOutputBase;
  const agrRateMilli = getSaleCapMilli(saleCaps, `agricultural:${String(agrMaxStar)}`);
  const agrDailyNormal = mulDivCeil(
    agrOutput * agrMaxStar * config.money.agrBaseTaxPerUnitStarPerDay,
    agrRateMilli,
    MAX_SALE_RATE_MILLI,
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

function applyBuildingChanges(
  prevBuildings: readonly SyncBuilding[],
  changes: SyncChanges,
  params: { levelIdx: number; hasAgriTechPark: boolean; config: BalanceConfig },
  clips: ClipCollector,
): SyncBuilding[] {
  const buildingsMap = indexById(prevBuildings);
  for (const id of changes.buildingsRemove) {
    buildingsMap.delete(id);
  }
  for (const raw of changes.buildingsUpsert) {
    const clean = sanitizeBuilding(
      raw,
      params.levelIdx,
      params.hasAgriTechPark,
      params.config,
      clips,
    );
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

function applyFacilitiesAndConstructions(
  params: EntityChangesParams,
  clips: ClipCollector,
): {
  objects: SyncFacilityObject[];
  constructions: SyncConstruction[];
  facilityBuildCostFloor: number;
  validCancelRefund: number;
} {
  const { baseState, changes, config } = params;
  const constructionsMap = indexById(baseState.constructions);
  const validCancelRefund = applyConstructionsCancel(
    constructionsMap,
    changes,
    params.serverNow,
    clips,
  );
  const objectSpeedupSec = collectObjectSpeedupSec(
    [...constructionsMap.values(), ...changes.constructionsUpsert],
    params.adSpeedups,
  );
  const { objects, facilityBuildCostFloor } = applyFacilityChanges(
    {
      prevObjects: baseState.objects,
      changes,
      windowStart: params.windowStart,
      serverNow: params.serverNow,
      objectSpeedupSec,
      config,
    },
    clips,
  );
  applyConstructionsUpsert(
    constructionsMap,
    indexById(objects),
    changes.constructionsUpsert,
    params,
    clips,
  );
  return {
    objects,
    constructions: sortedValuesById(constructionsMap),
    facilityBuildCostFloor,
    validCancelRefund,
  };
}

function applyAllEntityChanges(
  params: EntityChangesParams,
  clips: ClipCollector,
): EntityChangesResult {
  const { baseState, changes, config } = params;
  const zoneResult = applyZonePatches(baseState.zonePatches, changes.zonePatches, config);
  const infra = applyRoadAndRailChanges(baseState.roads, baseState.rails, changes, config);
  const fac = applyFacilitiesAndConstructions(params, clips);
  const hasAgriTechPark = hasActiveAgriTechPark(fac.objects);
  const buildings = applyBuildingChanges(
    baseState.buildings,
    changes,
    { levelIdx: params.levelIdx, hasAgriTechPark, config },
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
    changes.clearedForestTiles * config.money.clearForestPerTile;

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
    validCancelRefund: fac.validCancelRefund,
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
    nextState: VerifiedCityState;
    cityMeta: CityMetaForVerify;
    request: CitySyncRequest;
    newlyAppliedCredits: readonly PendingCredit[];
    buildCostFloor: number;
    validCancelRefund: number;
    cappedTotalTax: number;
    onlineHoursMilli: number;
    config: BalanceConfig;
  },
  clips: ClipCollector,
): { minExpense: number; expectedMaxMoneyDelta: number; adjustDelta: number } {
  const hourlyMaint = computeHourlyMaintenanceFloor(
    {
      roads: params.nextState.roads,
      rails: params.nextState.rails,
      objects: params.nextState.objects,
      zoneTileCounts: params.nextState.totals.zoneTileCounts,
      budgetByService: params.cityMeta.budgetByService,
    },
    params.config,
  );
  const onlineMaintFloor = mulDivFloor(hourlyMaint, params.onlineHoursMilli, 1_000);
  const minExpense = Math.max(
    0,
    onlineMaintFloor + params.buildCostFloor - params.validCancelRefund,
  );
  if (params.request.expenseReported < minExpense) {
    clips.add('EXPENSE_UNDERREPORTED');
  }
  const expectedMaxMoneyDelta =
    params.cappedTotalTax + sumCreditsAmount(params.newlyAppliedCredits) - minExpense;
  const adjustDelta =
    params.request.moneyDelta > expectedMaxMoneyDelta
      ? expectedMaxMoneyDelta - params.request.moneyDelta
      : 0;
  if (adjustDelta < 0) {
    clips.add('MONEY_DELTA_CAPPED');
  }
  return { minExpense, expectedMaxMoneyDelta, adjustDelta };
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
  adjustDelta: number;
} {
  const { cityMeta, request } = input;
  const maxTaxByClass = computeMaxTaxByClass({
    totals: entityRes.nextVerifiedState.totals,
    saleCaps: entityRes.nextVerifiedState.saleCaps,
    taxByClass: cityMeta.taxByClass,
    levelIdx: ctx.levelIdx,
    hasAgriTechPark: entityRes.hasAgriTechPark,
    onlineHoursMilli: ctx.onlineHoursMilli,
    config: ctx.config,
  });
  const taxRes = capReportedTax(request.taxReportedByClass, maxTaxByClass, clips);
  const moneyRes = evaluateMoneyAndExpense(
    {
      nextState: entityRes.nextVerifiedState,
      cityMeta,
      request,
      newlyAppliedCredits: input.newlyAppliedCredits,
      buildCostFloor: entityRes.buildCostFloor,
      validCancelRefund: entityRes.validCancelRefund,
      cappedTotalTax: taxRes.cappedTotal,
      onlineHoursMilli: ctx.onlineHoursMilli,
      config: ctx.config,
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
  const { isOfflineGap, onlineHoursMilli } = computeOnlineWindow(
    cityMeta.lastSyncAt,
    serverNow,
    cityMeta.isBot,
    config,
  );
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
    adjustDelta: fin.adjustDelta,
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
      adSpeedups: {},
      nextSyncSeq: input.nextSyncSeq,
      config,
    },
    clips,
  );

  let unappliedCreditsTotal = 0;
  for (const credit of input.unappliedCredits) {
    if (credit.seq > input.rebuild.creditsApplied) {
      unappliedCreditsTotal += credit.amount;
    }
  }

  return {
    ok: true,
    verifiedState: nextVerifiedState,
    baselineMoney: input.saveMoney,
    unappliedCreditsTotal,
    expectedMoneyAfterCredits: input.saveMoney + unappliedCreditsTotal,
    creditsApplied: input.rebuild.creditsApplied,
    audit: clips.toAudit(0, 0, 0),
  };
}
