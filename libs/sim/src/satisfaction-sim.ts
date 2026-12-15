/**
 * 八项在线等待期、完整五档住宅满意度与 C4 满意度小卡 9 项分项因素汇总。
 *
 * 严格纯整数与万分比定点数运算，零浮点/随机/Date；
 * 热路径预先折叠全城预算倍率、垃圾缺口与等待期折算扣分，256×256 满城（6,000+ 住宅）无临时对象分配。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { ensureNearbyMallFresh, ensureUtilitiesFresh } from './city-utilities-env';
import type { ServiceGraceEntry } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  analyzeWasteClusters,
  computeWasteStatus,
  ensureServiceCoverageFresh,
  getDensePublicServiceFlags,
} from './service-coverage';
import {
  getBuildingDenseIndex,
  getJobAssignmentsCache,
  getOrInitDenseRuntime,
  i32At,
  sumStateRewardAddBonus,
  u16At,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import {
  BUILDING_SERVICE_FLAG,
  SERVICE_GRACE_KEYS,
  syncServiceGraceForCityLevel,
} from './sim-state';
import type { CitySimState } from './sim-state';

/** 满意度五档枚举值（0=很差, 1=差, 2=一般, 3=好, 4=很好）。 */
export type SatisfactionTier = 0 | 1 | 2 | 3 | 4;

/** C4 满意度小卡九大因素固定键名。 */
export const SATISFACTION_FACTOR_KEYS = [
  'service',
  'utilities',
  'waste',
  'commute',
  'environment',
  'jobs',
  'shopping',
  'tax',
  'reward',
] as const;

/** C4 满意度小卡单因素键名。 */
export type SatisfactionFactorKey = (typeof SATISFACTION_FACTOR_KEYS)[number];

/** 单因素加减方向。 */
export type SatisfactionFactorDirection = 'positive' | 'negative' | 'neutral';

/** C4 满意度小卡三档箭头强度（0=无箭头, 1=轻, 2=中, 3=强）。 */
export type SatisfactionArrowStrength = 0 | 1 | 2 | 3;

/** C4 满意度小卡单项因素汇总。 */
export interface SatisfactionFactorSummary {
  readonly key: SatisfactionFactorKey;
  readonly delta: number;
  readonly direction: SatisfactionFactorDirection;
  readonly arrows: SatisfactionArrowStrength;
}

/** C4 满意度小卡完整汇总输出。 */
export interface CitySatisfactionBreakdown {
  readonly score: number;
  readonly tier: SatisfactionTier;
  readonly totalPopulation: number;
  readonly factors: readonly SatisfactionFactorSummary[];
  readonly byKey: Readonly<Record<SatisfactionFactorKey, SatisfactionFactorSummary>>;
}

/** 全城人口加权平均满意度汇总。 */
export interface CityAverageSatisfaction {
  readonly score: number;
  readonly tier: SatisfactionTier;
  readonly totalPopulation: number;
}

/** 单次住宅满意度刷新汇总。 */
export interface SatisfactionUpdateSummary {
  readonly updatedResidentialCount: number;
  readonly averageScore: number;
  readonly averageTier: SatisfactionTier;
}

const ARROW_MED_THRESHOLD = 25;
const ARROW_HIGH_THRESHOLD = 60;

/** 将满意度整数分（0..1000）映射为五档枚举（0=很差..4=很好）。 */
export function getSatisfactionTier(
  score: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SatisfactionTier {
  const t = config.growth.satisfaction.thresholds;
  if (score < t[0]) return 0;
  if (score < t[1]) return 1;
  if (score < t[2]) return 2;
  if (score < t[3]) return 3;
  return 4;
}

/** 计算单项服务在当前等待期下的缺失扣分生效权重（万分比 bps，0..10_000）。 */
export function getServiceGracePenaltyWeightBps(
  entry: ServiceGraceEntry,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (!entry.unlocked || entry.remainingOnlineHours > 0) return 0;
  const rampTotal = Math.max(1, config.growth.satisfaction.newServiceRampGameHours);
  const ramp = clampInt(entry.rampHours, 0, rampTotal);
  return floorDiv(ramp * BPS_SCALE, rampTotal);
}

/** 按单项服务在线等待期（72h 倒数 + 24h 线性爬坡）折算负向缺失扣分（返回 <= 0 整数）。 */
export function scaleServiceGracePenalty(
  basePenalty: number,
  entry: ServiceGraceEntry,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  if (basePenalty >= 0 || !entry.unlocked || entry.remainingOnlineHours > 0) return 0;
  const rampTotal = Math.max(1, config.growth.satisfaction.newServiceRampGameHours);
  const ramp = clampInt(entry.rampHours, 0, rampTotal);
  return -mulDivFloor(Math.abs(basePenalty), ramp, rampTotal);
}

/**
 * 推进八项服务的在线等待期 1 个游戏小时（仅在线时推进，离线补算显式跳过）。
 * 解锁后先从 72 递减至 0，随后 rampHours 从 0 递增至 24。
 */
export function advanceServiceGraceOnlineHour(
  state: CitySimState,
  isOffline = false,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  cityLevel?: number,
): void {
  syncServiceGraceForCityLevel(state, config, cityLevel);
  if (isOffline) return;
  const rampTotal = config.growth.satisfaction.newServiceRampGameHours;
  for (const key of SERVICE_GRACE_KEYS) {
    const entry = state.serviceGrace[key];
    if (!entry.unlocked) continue;
    if (entry.remainingOnlineHours > 0) {
      entry.remainingOnlineHours -= 1;
    } else if (entry.rampHours < rampTotal) {
      entry.rampHours += 1;
    }
  }
}

interface RewardSatFlags {
  readonly baseCitywide: number;
  readonly zooBonus: number;
  readonly culturalBonus: number;
}

interface SatLoopParams {
  readonly waterMask: Uint8Array;
  readonly powerMask: Uint8Array;
  readonly gasMask: Uint8Array;
  readonly nearbyMallMask: Uint8Array;
  readonly denseServiceFlags: Uint16Array | null;
  readonly allMissingServiceDelta: number;
  readonly employed: Int32Array;
  readonly underemp2: Int32Array;
  readonly excessCommute: Int32Array;
  readonly baseScore: number;
  readonly taxDelta: number;
  readonly basePlusTaxPlusWaste: number;
  readonly missingWaterPenalty: number;
  readonly missingPowerPenalty: number;
  readonly gasBonus: number;
  readonly gasPenalty: number;
  readonly wasteDelta: number;
  readonly policeBonus: number;
  readonly policePenalty: number;
  readonly fireBonus: number;
  readonly firePenalty: number;
  readonly hospitalBonus: number;
  readonly hospitalPenalty: number;
  readonly elemOnlyBonus: number;
  readonly elemMidBonus: number;
  readonly missingAllSchoolPenalty: number;
  readonly missingMidSchoolPenalty: number;
  readonly nearbyMallBonus: number;
  readonly missingNearbyMallPenalty: number;
  readonly envPosPer10: number;
  readonly envPosCap: number;
  readonly envNegPer10Abs: number;
  readonly unempPenAbs: number;
  readonly u2PenAbs: number;
  readonly commPenPer10Abs: number;
  readonly commMaxPenAbs: number;
  readonly moveRatioBps: number;
  readonly minScore: number;
  readonly maxScore: number;
  readonly maxRewardBonus: number;
  readonly rewardFlags: RewardSatFlags;
  readonly hasRewards: boolean;
}

function computeWasteSatisfactionDelta(state: CitySimState, config: BalanceConfig): number {
  const f = config.growth.satisfaction.factors;
  const wasteGrace = state.serviceGrace.waste;
  const wastePenaltyActive = wasteGrace.unlocked && wasteGrace.remainingOnlineHours === 0;
  const clusters = analyzeWasteClusters(state, config);
  if (!wastePenaltyActive && clusters.length === 0) return 0;
  const waste = computeWasteStatus(state, config);
  if (waste.shortfallBps > 0) {
    if (!wastePenaltyActive) return 0;
    const rawPen = -mulDivFloor(Math.abs(f.missingWasteMaxPenalty), waste.shortfallBps, BPS_SCALE);
    return scaleServiceGracePenalty(rawPen, wasteGrace, config);
  }
  return waste.totalCapacity > 0 ? f.wasteSatisfiedBonus : 0;
}

function buildPublicServiceSatParams(state: CitySimState, config: BalanceConfig) {
  const f = config.growth.satisfaction.factors;
  const bSat = config.money.budgetSatisfactionMultipliersBps;
  const budget = state.budgetByService;
  const grace = state.serviceGrace;
  const policePenalty = scaleServiceGracePenalty(f.missingPolicePenalty, grace.police, config);
  const firePenalty = scaleServiceGracePenalty(f.missingFirePenalty, grace.fire, config);
  const hospitalPenalty = scaleServiceGracePenalty(
    f.missingHospitalPenalty,
    grace.hospital,
    config,
  );
  const missingAllSchoolPenalty = scaleServiceGracePenalty(
    f.missingAllSchoolsPenalty,
    grace.elementary,
    config,
  );
  return {
    denseServiceFlags: getDensePublicServiceFlags(state, config),
    allMissingServiceDelta: policePenalty + firePenalty + hospitalPenalty + missingAllSchoolPenalty,
    policeBonus: mulDivFloor(f.policeSatisfiedBonus, bSat[budget.police], BPS_SCALE),
    policePenalty,
    fireBonus: mulDivFloor(f.fireSatisfiedBonus, bSat[budget.fire], BPS_SCALE),
    firePenalty,
    hospitalBonus: mulDivFloor(f.hospitalSatisfiedBonus, bSat[budget.hospital], BPS_SCALE),
    hospitalPenalty,
    elemOnlyBonus: mulDivFloor(f.elementaryOnlyBonus, bSat[budget.school], BPS_SCALE),
    elemMidBonus: mulDivFloor(f.elementaryAndMiddleBonus, bSat[budget.school], BPS_SCALE),
    missingAllSchoolPenalty,
    missingMidSchoolPenalty: scaleServiceGracePenalty(
      f.missingMiddleSchoolPenalty,
      grace.middle,
      config,
    ),
  };
}

function buildSatLoopParams(
  state: CitySimState,
  index: BuildingDenseIndex,
  config: BalanceConfig,
): SatLoopParams {
  const satCfg = config.growth.satisfaction;
  const f = satCfg.factors;
  const grace = state.serviceGrace;
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const rewardFlags: RewardSatFlags = {
    baseCitywide: sumStateRewardAddBonus(state, 'citywide_satisfaction', config),
    zooBonus: sumStateRewardAddBonus(state, 'satisfaction_star_1_2', config),
    culturalBonus: sumStateRewardAddBonus(state, 'satisfaction_edu_middle_uni', config),
  };
  const wasteDelta = computeWasteSatisfactionDelta(state, config);
  const taxDelta = f.residentialTaxDelta[state.taxByClass.residential];

  return {
    waterMask: state.waterMask,
    powerMask: state.powerMask,
    gasMask: state.gasMask,
    nearbyMallMask: state.nearbyMallMask,
    ...buildPublicServiceSatParams(state, config),
    employed: jobCache.resEmployed,
    underemp2: jobCache.resUnderemp2,
    excessCommute: jobCache.resExcessCommute,
    baseScore: satCfg.baseScore,
    taxDelta,
    basePlusTaxPlusWaste: satCfg.baseScore + taxDelta + wasteDelta,
    missingWaterPenalty: f.missingWaterPenalty,
    missingPowerPenalty: f.missingPowerPenalty,
    gasBonus: f.gasSatisfiedBonus,
    gasPenalty: scaleServiceGracePenalty(f.missingGasPenalty, grace.gas, config),
    wasteDelta,
    nearbyMallBonus: f.nearbyMallBonus,
    missingNearbyMallPenalty: scaleServiceGracePenalty(
      f.missingNearbyMallPenalty,
      grace.nearbyMall,
      config,
    ),
    envPosPer10: f.envPositivePer10,
    envPosCap: f.envPositiveCap,
    envNegPer10Abs: Math.abs(f.envNegativePer10),
    unempPenAbs: Math.abs(f.unemployedPenalty),
    u2PenAbs: Math.abs(f.underemployedBy2PlusPenalty),
    commPenPer10Abs: Math.abs(f.commutePenaltyPer10Min),
    commMaxPenAbs: Math.abs(f.commuteMaxPenalty),
    moveRatioBps: satCfg.hourlyMoveRatioBps,
    minScore: satCfg.minScore,
    maxScore: satCfg.maxScore,
    maxRewardBonus: satCfg.maxCitywideRewardBonus,
    rewardFlags,
    hasRewards: (rewardFlags.baseCitywide | rewardFlags.zooBonus | rewardFlags.culturalBonus) !== 0,
  };
}

function computeRewardSatContribution(
  b: SyncBuilding,
  visualStars: number,
  totalPop: number,
  flags: RewardSatFlags,
  cap: number,
): number {
  let bonus = flags.baseCitywide;
  if (flags.zooBonus > 0 && visualStars <= 2) {
    bonus += flags.zooBonus;
  }
  if (flags.culturalBonus > 0 && totalPop > 0) {
    const highEdu = b.residentsByEdu[2] + b.residentsByEdu[3];
    bonus += Math.trunc((flags.culturalBonus * highEdu) / totalPop);
  }
  return bonus < 0 ? 0 : bonus > cap ? cap : bonus;
}

function computePublicServiceDelta(p: SatLoopParams, bFlags: number): number {
  let delta = (bFlags & BUILDING_SERVICE_FLAG.POLICE) !== 0 ? p.policeBonus : p.policePenalty;
  delta += (bFlags & BUILDING_SERVICE_FLAG.FIRE) !== 0 ? p.fireBonus : p.firePenalty;
  delta += (bFlags & BUILDING_SERVICE_FLAG.HOSPITAL) !== 0 ? p.hospitalBonus : p.hospitalPenalty;
  if ((bFlags & BUILDING_SERVICE_FLAG.ELEMENTARY) === 0) {
    delta += p.missingAllSchoolPenalty;
  } else if ((bFlags & BUILDING_SERVICE_FLAG.MIDDLE) !== 0) {
    delta += p.elemMidBonus;
  } else {
    delta += p.elemOnlyBonus + p.missingMidSchoolPenalty;
  }
  return delta;
}

function computeUtilitiesDelta(p: SatLoopParams, tile: number): number {
  let delta = p.waterMask[tile] === 0 ? p.missingWaterPenalty : 0;
  if (p.powerMask[tile] === 0) delta += p.missingPowerPenalty;
  delta += p.gasMask[tile] !== 0 ? p.gasBonus : p.gasPenalty;
  return delta;
}

function computeEnvDelta(p: SatLoopParams, envAvg: number): number {
  if (envAvg > 0) {
    const pos = Math.trunc((envAvg * p.envPosPer10) / 10);
    return pos < p.envPosCap ? pos : p.envPosCap;
  }
  if (envAvg < 0) {
    return -Math.trunc((-envAvg * p.envNegPer10Abs) / 10);
  }
  return 0;
}

function computeJobsDeltaPositivePop(
  p: SatLoopParams,
  slot: number,
  emp: number,
  totalPop: number,
): number {
  const unemp = totalPop > emp ? totalPop - emp : 0;
  let delta = unemp > 0 ? -Math.trunc((unemp * p.unempPenAbs) / totalPop) : 0;
  const u2 = i32At(p.underemp2, slot);
  if (u2 > 0) delta -= Math.trunc((u2 * p.u2PenAbs) / totalPop);
  return delta;
}

function computeCommuteDeltaWithEmp(p: SatLoopParams, slot: number, emp: number): number {
  if (emp <= 0) return 0;
  const ec = i32At(p.excessCommute, slot);
  if (ec <= 0) return 0;
  const pen = Math.trunc((Math.trunc(ec / emp) * p.commPenPer10Abs) / 10);
  return -(pen < p.commMaxPenAbs ? pen : p.commMaxPenAbs);
}

function computeJobsDelta(p: SatLoopParams, slot: number, totalPop: number): number {
  if (totalPop <= 0) return 0;
  return computeJobsDeltaPositivePop(p, slot, i32At(p.employed, slot), totalPop);
}

function computeCommuteDelta(p: SatLoopParams, slot: number, totalPop: number): number {
  if (totalPop <= 0) return 0;
  return computeCommuteDeltaWithEmp(p, slot, i32At(p.employed, slot));
}

function computeEmpAndCommuteDeltaFast(p: SatLoopParams, slot: number, totalPop: number): number {
  const emp = i32At(p.employed, slot);
  return (
    computeJobsDeltaPositivePop(p, slot, emp, totalPop) + computeCommuteDeltaWithEmp(p, slot, emp)
  );
}

function computeResidentialTargetSatFast(
  p: SatLoopParams,
  b: SyncBuilding,
  slot: number,
  totalPop: number,
  rt: { readonly envAvg: number; readonly visualStars: number },
): number {
  const tile = (b.anchorY << 8) | b.anchorX;
  const denseFlags = p.denseServiceFlags;
  let target =
    p.basePlusTaxPlusWaste +
    (denseFlags
      ? computePublicServiceDelta(p, u16At(denseFlags, slot))
      : p.allMissingServiceDelta) +
    computeUtilitiesDelta(p, tile) +
    (p.nearbyMallMask[tile] !== 0 ? p.nearbyMallBonus : p.missingNearbyMallPenalty) +
    computeEnvDelta(p, rt.envAvg);
  if (totalPop > 0) target += computeEmpAndCommuteDeltaFast(p, slot, totalPop);
  if (p.hasRewards) {
    target += computeRewardSatContribution(
      b,
      rt.visualStars,
      totalPop,
      p.rewardFlags,
      p.maxRewardBonus,
    );
  }
  return clampInt(target, p.minScore, p.maxScore);
}

function stepSingleHouseSatisfaction(
  p: SatLoopParams,
  b: SyncBuilding,
  slot: number,
  pop: number,
  rt: { satisfaction: number; readonly envAvg: number; readonly visualStars: number },
): number {
  const target = computeResidentialTargetSatFast(p, b, slot, pop, rt);
  const delta = target - rt.satisfaction;
  let step =
    delta >= 0
      ? Math.trunc((delta * p.moveRatioBps) / BPS_SCALE)
      : -Math.trunc((-delta * p.moveRatioBps) / BPS_SCALE);
  if (delta !== 0 && step === 0) {
    step = delta > 0 ? 1 : -1;
  }
  rt.satisfaction = clampInt(rt.satisfaction + step, p.minScore, p.maxScore);
  return rt.satisfaction;
}

/**
 * 按分片区间刷新部分住宅满意度 `runtime.satisfaction`（供 4 ms 分片整点管道拆分，零跨栋依赖）。
 */
export function recomputeResidentialSatisfactionSlice(
  state: CitySimState,
  sliceIndex: number,
  totalSlices: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): void {
  ensureUtilitiesFresh(state, config);
  ensureServiceCoverageFresh(state, config);
  ensureNearbyMallFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const resSlots = index.residentialSlots;
  const n = resSlots.length;
  const start = Math.trunc((n * sliceIndex) / totalSlices);
  const end = Math.trunc((n * (sliceIndex + 1)) / totalSlices);
  if (start >= end) return;
  const p = buildSatLoopParams(state, index, config);
  const all = index.all;
  const runtimes = index.runtimes;

  for (let i = start; i < end; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!b) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    const r = b.residentsByEdu;
    stepSingleHouseSatisfaction(p, b, slot, r[0] + r[1] + r[2] + r[3], rt);
  }
}

function resolveAverageSatisfactionScore(
  weightedSum: number,
  totalPop: number,
  houseSum: number,
  houseCount: number,
  baseScore: number,
): number {
  if (totalPop > 0) return Math.trunc(weightedSum / totalPop);
  return houseCount > 0 ? Math.trunc(houseSum / houseCount) : baseScore;
}

/**
 * 每小时刷新每栋住宅的满意度 `runtime.satisfaction`（0..1000，向目标分移动 30%，非零最小挪 1 分）。
 */
export function recomputeResidentialSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): SatisfactionUpdateSummary {
  ensureUtilitiesFresh(state, config);
  ensureServiceCoverageFresh(state, config);
  ensureNearbyMallFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const p = buildSatLoopParams(state, index, config);

  let updated = 0;
  let weightedSum = 0;
  let totalPop = 0;
  let houseSum = 0;
  let houseCount = 0;
  const all = index.all;
  const runtimes = index.runtimes;
  const resSlots = index.residentialSlots;

  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!b) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    const r = b.residentsByEdu;
    const pop = r[0] + r[1] + r[2] + r[3];
    const sat = stepSingleHouseSatisfaction(p, b, slot, pop, rt);
    updated += 1;
    if (b.status !== 'constructing') {
      weightedSum += sat * pop;
      totalPop += pop;
      houseSum += sat;
      houseCount += 1;
    }
  }

  const averageScore = resolveAverageSatisfactionScore(
    weightedSum,
    totalPop,
    houseSum,
    houseCount,
    config.growth.satisfaction.baseScore,
  );
  return {
    updatedResidentialCount: updated,
    averageScore,
    averageTier: getSatisfactionTier(averageScore, config),
  };
}

/** 计算全城人口加权平均满意度分与五档枚举（无人口时退回住宅均值或默认 500）。 */
export function getCityAverageSatisfaction(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityAverageSatisfaction {
  const index = getBuildingDenseIndex(state);
  const baseScore = config.growth.satisfaction.baseScore;
  let weightedSum = 0;
  let totalPop = 0;
  let houseSum = 0;
  let houseCount = 0;

  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!b || b.status === 'constructing') continue;
    const sat = index.runtimes[slot]?.satisfaction ?? baseScore;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    weightedSum += sat * pop;
    totalPop += pop;
    houseSum += sat;
    houseCount += 1;
  }

  const score = resolveAverageSatisfactionScore(
    weightedSum,
    totalPop,
    houseSum,
    houseCount,
    baseScore,
  );
  return {
    score,
    tier: getSatisfactionTier(score, config),
    totalPopulation: totalPop,
  };
}

function classifyFactorArrowStrength(delta: number): SatisfactionArrowStrength {
  const abs = Math.abs(delta);
  if (abs === 0) return 0;
  if (abs < ARROW_MED_THRESHOLD) return 1;
  if (abs < ARROW_HIGH_THRESHOLD) return 2;
  return 3;
}

function toFactorSummary(key: SatisfactionFactorKey, delta: number): SatisfactionFactorSummary {
  const direction: SatisfactionFactorDirection =
    delta > 0 ? 'positive' : delta < 0 ? 'negative' : 'neutral';
  return {
    key,
    delta,
    direction,
    arrows: classifyFactorArrowStrength(delta),
  };
}

function accumulateSingleHouseBreakdown(
  p: SatLoopParams,
  index: BuildingDenseIndex,
  slot: number,
  pop: number,
  sums: Int32Array,
): void {
  const b = index.all[slot];
  const rt = index.runtimes[slot];
  if (!b || !rt) return;
  const weight = pop > 0 ? pop : 1;
  const tile = (b.anchorY << 8) | b.anchorX;
  const serviceDelta = p.denseServiceFlags
    ? computePublicServiceDelta(p, u16At(p.denseServiceFlags, slot))
    : p.allMissingServiceDelta;
  const rewardDelta = p.hasRewards
    ? computeRewardSatContribution(b, rt.visualStars, pop, p.rewardFlags, p.maxRewardBonus)
    : 0;
  sums[0] = i32At(sums, 0) + serviceDelta * weight;
  sums[1] = i32At(sums, 1) + computeUtilitiesDelta(p, tile) * weight;
  sums[2] = i32At(sums, 2) + p.wasteDelta * weight;
  sums[3] = i32At(sums, 3) + computeCommuteDelta(p, slot, pop) * weight;
  sums[4] = i32At(sums, 4) + computeEnvDelta(p, rt.envAvg) * weight;
  sums[5] = i32At(sums, 5) + computeJobsDelta(p, slot, pop) * weight;
  sums[6] =
    i32At(sums, 6) +
    (p.nearbyMallMask[tile] !== 0 ? p.nearbyMallBonus : p.missingNearbyMallPenalty) * weight;
  sums[7] = i32At(sums, 7) + p.taxDelta * weight;
  sums[8] = i32At(sums, 8) + rewardDelta * weight;
}

function buildFactorSummaries(
  weightedSums: Int32Array,
  houseSums: Int32Array,
  totalWeightPop: number,
  houseCount: number,
): {
  readonly factors: SatisfactionFactorSummary[];
  readonly byKey: Record<SatisfactionFactorKey, SatisfactionFactorSummary>;
} {
  const factors: SatisfactionFactorSummary[] = [];
  const byKey = {} as Record<SatisfactionFactorKey, SatisfactionFactorSummary>;
  for (let k = 0; k < SATISFACTION_FACTOR_KEYS.length; k++) {
    const key = SATISFACTION_FACTOR_KEYS[k];
    if (!key) continue;
    const sum = totalWeightPop > 0 ? i32At(weightedSums, k) : i32At(houseSums, k);
    const denom = totalWeightPop > 0 ? totalWeightPop : houseCount;
    const item = toFactorSummary(key, denom > 0 ? Math.trunc(sum / denom) : 0);
    factors.push(item);
    byKey[key] = item;
  }
  return { factors, byKey };
}

/**
 * 纯函数计算全城 C4 满意度小卡的 9 项分项因素汇总（含加减方向与三档箭头强度）。
 */
export function computeCitySatisfactionBreakdown(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CitySatisfactionBreakdown {
  ensureUtilitiesFresh(state, config);
  ensureServiceCoverageFresh(state, config);
  ensureNearbyMallFresh(state, config);
  const index = getBuildingDenseIndex(state);
  const p = buildSatLoopParams(state, index, config);

  const weightedSums = new Int32Array(SATISFACTION_FACTOR_KEYS.length);
  const houseSums = new Int32Array(SATISFACTION_FACTOR_KEYS.length);
  let weightedSatSum = 0;
  let totalPop = 0;
  let houseSatSum = 0;
  let houseCount = 0;

  for (let i = 0; i < index.residentialSlots.length; i++) {
    const slot = i32At(index.residentialSlots, i);
    const b = index.all[slot];
    if (!b || b.status === 'constructing') continue;
    const existingRt = index.runtimes[slot];
    const sat = existingRt ? existingRt.satisfaction : p.baseScore;
    if (!existingRt) getOrInitDenseRuntime(state, index, slot);
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    weightedSatSum += sat * pop;
    totalPop += pop;
    houseSatSum += sat;
    houseCount += 1;
    if (pop > 0) {
      accumulateSingleHouseBreakdown(p, index, slot, pop, weightedSums);
    } else if (totalPop === 0) {
      accumulateSingleHouseBreakdown(p, index, slot, 0, houseSums);
    }
  }

  const score = resolveAverageSatisfactionScore(
    weightedSatSum,
    totalPop,
    houseSatSum,
    houseCount,
    p.baseScore,
  );
  return {
    score,
    tier: getSatisfactionTier(score, config),
    totalPopulation: totalPop,
    ...buildFactorSummaries(weightedSums, houseSums, totalPop, houseCount),
  };
}
