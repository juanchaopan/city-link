/**
 * 每日升降星和密度的判定：每栋楼按编号 mod 24 每天轮到一次，人才池随判定扣减，可以分片做。
 */

import type { DensityTier, SyncBuilding } from '@city-link/protocol';
import {
  getBuildingCategorySpec,
  getCategoryMaxStars,
  getCategoryMinStars,
  isMallCategory,
  isOfficeCategory,
  pickBuildingVariantAndStyle,
} from './building-catalog';
import { ZONE_ORDER } from './building-growth-cache';
import { findFirstMineralInRect } from './building-sites';
import type { BuildingRuntimeState, JobAssignmentRow } from './codec-sections';
import {
  decodeDensityTier,
  getLowEffectiveStarDays,
  getMallLowSaleDays,
  packLowPerfDays,
} from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { hourSlotMask, hoursSinceSlot, listBuildingsInSlots } from './day-slots';
import { clampInt, mulDivFloor } from './fixed-math';
import { getSatisfactionTier } from './satisfaction-sim';
import {
  apportionLargestRemainder,
  atZero,
  computeBuildingJobsByStars,
  computeResidentialCapacity,
  getBuildingDenseIndex,
  getBuildingTypeStarCapForLevel,
  getEligibleJobTiersForEdu,
  getOrInitDenseRuntime,
  hasStateRewardBuilding,
  lookupBuildingDenseSlot,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex } from './sim-helpers';
import { markBuildingDerivedDirty, SIM_MAP_SIZE } from './sim-state';
import type { CitySimState } from './sim-state';
import { countSurplusTalent, takeTalent } from './talent-pool';
import type { StarTuple } from './talent-pool';
import type { SimTerrainView } from './terrain-view';

const DENSITY_ORDER: readonly DensityTier[] = ['low', 'medium', 'high'];
/** 连续多少天表现差最多记到几天。 */
const MAX_LOW_PERF_DAYS = 15;

/** 每日判定的输入上下文。 */
export interface DailyBuildingEvalContext {
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  /** 判定做到一天里的第几个小时。 */
  readonly hourSlot: number;
  /** 截至 `hourSlot` 一共几个小时轮到的楼，默认只有这一个小时。 */
  readonly hours?: number;
  readonly simNowMs: number;
  readonly citySeed?: number;
  readonly config?: BalanceConfig;
}

/** 升降星和密度判定的结果摘要。 */
export interface DailyBuildingEvalResult {
  readonly evaluatedCount: number;
  readonly upgradedStarIds: readonly number[];
  readonly downgradedStarIds: readonly number[];
  readonly upgradedDensityIds: readonly number[];
  readonly downgradedDensityIds: readonly number[];
}

/** 分片判定的会话。 */
export interface BuildingEvaluationSession {
  readonly state: CitySimState;
  readonly terrain: SimTerrainView;
  readonly cityLevel: number;
  readonly citySeed: number;
  readonly config: BalanceConfig;
  readonly index: BuildingDenseIndex;
  readonly buildings: readonly SyncBuilding[];
  readonly hourSlot: number;
  /** 做到 `hourSlot` 这个小时的时刻。 */
  readonly end: EvalMoment;
  /** 升降以后至少保持多少秒。 */
  readonly holdSec: number;
  readonly hasAgriTechPark: boolean;
  readonly hasVocational: boolean;
  readonly hasConvention: boolean;
  /** 全城没有对口岗位的人才，第一次用到时才统计。 */
  talentPool: StarTuple | null;
  jobRows: JobRowLookup | null;
  hasEmptyRows: boolean;
  nextBuilding: number;
  readonly result: {
    evaluatedCount: number;
    readonly upgradedStarIds: number[];
    readonly downgradedStarIds: number[];
    readonly upgradedDensityIds: number[];
    readonly downgradedDensityIds: number[];
  };
}

/** 一栋楼轮到的时刻。 */
interface EvalMoment {
  readonly simTimeSec: number;
  readonly simNowMs: number;
}

interface JobRowLookup {
  readonly byHome: ReadonlyMap<number, readonly JobAssignmentRow[]>;
  readonly byEmployer: ReadonlyMap<number, readonly JobAssignmentRow[]>;
}

/** 正在判定的一栋楼。 */
interface EvalSubject {
  readonly b: SyncBuilding;
  readonly runtime: BuildingRuntimeState;
  readonly moment: EvalMoment;
  readonly hasUtilities: boolean;
  readonly zoneDensityCap: DensityTier;
  readonly isMall: boolean;
}

interface EvalDecision {
  readonly stars: number;
  readonly density: DensityTier;
}

function densityIndex(density: DensityTier): number {
  return DENSITY_ORDER.indexOf(density);
}

function lowerDensity(density: DensityTier): DensityTier {
  return DENSITY_ORDER[Math.max(0, densityIndex(density) - 1)] ?? 'low';
}

function higherDensity(density: DensityTier): DensityTier {
  return DENSITY_ORDER[densityIndex(density) + 1] ?? density;
}

function groupJobRows(
  rows: readonly JobAssignmentRow[],
  keyOf: (row: JobAssignmentRow) => number,
): Map<number, JobAssignmentRow[]> {
  const groups = new Map<number, JobAssignmentRow[]>();
  for (const row of rows) {
    const group = groups.get(keyOf(row));
    if (group) group.push(row);
    else groups.set(keyOf(row), [row]);
  }
  return groups;
}

/** 判定期间只减人、不加行，所以按住宅和公司分好组以后一直能用。 */
function getJobRows(session: BuildingEvaluationSession): JobRowLookup {
  const { jobAssignments } = session.state;
  session.jobRows ??= {
    byHome: groupJobRows(jobAssignments, (row) => row.residentialId),
    byEmployer: groupJobRows(jobAssignments, (row) => row.employerId),
  };
  return session.jobRows;
}

/** 人才够填新增的岗位就从池里扣掉，返回够不够；会展中心让办公楼的高星岗位少要一些人。 */
function tryConsumeTalent(
  session: BuildingEvaluationSession,
  b: SyncBuilding,
  nextJobs: Readonly<StarTuple>,
  baseJobs: Readonly<StarTuple>,
): boolean {
  const { state, index, config, hasVocational, hasConvention } = session;
  const isRelaxed = hasConvention && b.type === 'commercial' && isOfficeCategory(b.category);
  const highStarBps = isRelaxed
    ? BPS_SCALE - config.growth.conventionCenterOfficeEduRelaxBps
    : BPS_SCALE;
  const addedAt = (star: number): number =>
    Math.max(0, atZero(nextJobs, star) - atZero(baseJobs, star));
  const highStarAt = (star: number): number => mulDivFloor(addedAt(star), highStarBps, BPS_SCALE);

  session.talentPool ??= countSurplusTalent(state, index);
  const left = takeTalent(session.talentPool, {
    addedJobsByStar: [addedAt(0), addedAt(1), highStarAt(2), highStarAt(3)],
    allowVocational: b.type === 'industrial' && hasVocational,
  });
  if (left) session.talentPool = left;
  return left !== null;
}

function decideHomeDensity(
  { state, config }: BuildingEvaluationSession,
  { b, runtime, zoneDensityCap, hasUtilities }: EvalSubject,
): DensityTier {
  const satisfactionTier = getSatisfactionTier(runtime.satisfaction, config);
  const current = densityIndex(b.density);
  const cap = densityIndex(zoneDensityCap);
  if (current > cap || !hasUtilities || satisfactionTier <= 1) return lowerDensity(b.density);
  const canGrow = satisfactionTier >= 3 && state.demandBars[0] > 0 && current < cap;
  return canGrow ? higherDensity(b.density) : b.density;
}

/** 住宅的星级是最近三天平均收入星级，每次最多动一档；密度看满意度和需求。 */
function decideHome(session: BuildingEvaluationSession, subject: EvalSubject): EvalDecision {
  const { b, runtime, moment } = subject;
  const { incomeDayRing: ring } = runtime;
  const averageMilli = Math.trunc((ring[0] + ring[1] + ring[2]) / 3);
  ring[2] = ring[1];
  ring[1] = ring[0];
  const maxStars = getBuildingTypeStarCapForLevel(
    'residential',
    session.cityLevel - 1,
    session.hasAgriTechPark,
    session.config,
  );
  const target = clampInt(Math.trunc((averageMilli + 500) / 1_000), 1, maxStars);
  let stars = b.stars;
  if (
    target !== runtime.visualStars &&
    moment.simTimeSec >= runtime.visualStarSince + session.holdSec
  ) {
    runtime.visualStars += Math.sign(target - runtime.visualStars);
    runtime.visualStarSince = moment.simTimeSec;
    stars = runtime.visualStars;
  }
  const isDensityReady = moment.simTimeSec >= runtime.densitySince + session.holdSec;
  return { stars, density: isDensityReady ? decideHomeDensity(session, subject) : b.density };
}

function updateLowPerfDays(
  { state, config: { growth } }: BuildingEvaluationSession,
  { b, runtime, isMall }: EvalSubject,
): void {
  const effectiveStarBps = state.localMarketSnapshot.buildingEffectiveStarBps.get(b.id) ?? 0;
  const isLow = effectiveStarBps < growth.lowEffectiveStarThresholdBps;
  const isMallLow =
    isMall && Math.trunc(effectiveStarBps / Math.max(1, b.stars)) < growth.solidStarThresholdBps;
  const days = isLow ? getLowEffectiveStarDays(runtime.lowPerfDays) + 1 : 0;
  const mallDays = isMallLow ? getMallLowSaleDays(runtime.lowPerfDays) + 1 : 0;
  runtime.lowPerfDays = packLowPerfDays(
    Math.min(MAX_LOW_PERF_DAYS, days),
    Math.min(MAX_LOW_PERF_DAYS, mallDays),
  );
}

function shouldLowerCompanyStars(
  { state, config }: BuildingEvaluationSession,
  { b, runtime, hasUtilities, isMall }: EvalSubject,
): boolean {
  if (!hasUtilities || state.taxHighDays[b.type] >= config.money.highTaxDowngradeDays) return true;
  return (
    isMall && getMallLowSaleDays(runtime.lowPerfDays) >= config.growth.lowPerformanceDowngradeDays
  );
}

function canRaiseCompanyStars(
  { state, config }: BuildingEvaluationSession,
  { b, runtime, hasUtilities, isMall }: EvalSubject,
): boolean {
  if (state.taxByClass[b.type] === 'high' || !hasUtilities || runtime.lowPerfDays > 0) return false;
  return (
    !isMall ||
    atZero(state.localMarketSnapshot.mallSurplusByStarBps, b.stars) >=
      config.growth.mallUpgradeSurplusBps
  );
}

function decideCompanyStars(session: BuildingEvaluationSession, subject: EvalSubject): number {
  const { b } = subject;
  const { cityLevel, hasAgriTechPark, config } = session;
  const minStars = getCategoryMinStars(b.category);
  const maxStars = Math.min(
    getCategoryMaxStars(b.category, hasAgriTechPark),
    getBuildingTypeStarCapForLevel(b.type, cityLevel - 1, hasAgriTechPark, config),
  );
  if (b.stars > maxStars || (b.stars > minStars && shouldLowerCompanyStars(session, subject))) {
    return Math.max(minStars, b.stars - 1);
  }
  if (b.stars >= maxStars || !canRaiseCompanyStars(session, subject)) return b.stars;
  const nextJobs = computeBuildingJobsByStars(
    b.type,
    b.width * b.depth,
    b.density,
    b.stars + 1,
    config,
  );
  return tryConsumeTalent(session, b, nextJobs, b.jobsByStars) ? b.stars + 1 : b.stars;
}

function decideCompanyDensity(
  session: BuildingEvaluationSession,
  { b, runtime, zoneDensityCap, hasUtilities }: EvalSubject,
  nextStars: number,
): DensityTier {
  const { state, config } = session;
  const current = densityIndex(b.density);
  const cap = densityIndex(zoneDensityCap);
  const isLowTooLong =
    getLowEffectiveStarDays(runtime.lowPerfDays) >= config.growth.lowPerformanceDowngradeDays;
  if (current > cap || !hasUtilities || isLowTooLong) return lowerDensity(b.density);

  const demand = atZero(state.demandBars, ZONE_ORDER.indexOf(b.type));
  if (current >= cap || state.taxByClass[b.type] === 'high' || demand <= 0) return b.density;
  const nextDensity = higherDensity(b.density);
  const area = b.width * b.depth;
  const baseJobs = computeBuildingJobsByStars(b.type, area, b.density, nextStars, config);
  const nextJobs = computeBuildingJobsByStars(b.type, area, nextDensity, nextStars, config);
  return tryConsumeTalent(session, b, nextJobs, baseJobs) ? nextDensity : b.density;
}

function decideCompany(session: BuildingEvaluationSession, subject: EvalSubject): EvalDecision {
  const { b, runtime, moment } = subject;
  updateLowPerfDays(session, subject);
  const isStarReady = moment.simTimeSec >= runtime.starsSince + session.holdSec;
  const isDensityReady =
    b.type !== 'agricultural' && moment.simTimeSec >= runtime.densitySince + session.holdSec;
  const stars = isStarReady ? decideCompanyStars(session, subject) : b.stars;
  const density = isDensityReady ? decideCompanyDensity(session, subject, stars) : b.density;
  return { stars, density };
}

function hasNeededUtilities(
  { state, index }: BuildingEvaluationSession,
  b: SyncBuilding,
  slot: number,
): boolean {
  const anchor = b.anchorY * SIM_MAP_SIZE + b.anchorX;
  if (u8At(state.waterMask, anchor) === 0) return false;
  return u8At(index.requiresPower, slot) === 0 || u8At(state.powerMask, anchor) !== 0;
}

function isFootprintInMapBounds(b: SyncBuilding): boolean {
  return (
    b.width > 0 &&
    b.depth > 0 &&
    b.anchorX >= 0 &&
    b.anchorY >= 0 &&
    b.anchorX + b.width <= SIM_MAP_SIZE &&
    b.anchorY + b.depth <= SIM_MAP_SIZE
  );
}

/** 占地里最低的分区密度就是这栋楼的上限。 */
function resolveZoneDensityCap(state: CitySimState, b: SyncBuilding): DensityTier {
  if (b.type === 'agricultural' || !isFootprintInMapBounds(b)) return 'low';
  let minCode = 2;
  for (let dy = 0; dy < b.depth; dy++) {
    const rowStart = (b.anchorY + dy) * SIM_MAP_SIZE + b.anchorX;
    for (let dx = 0; dx < b.width; dx++) {
      minCode = Math.min(minCode, u8At(state.densityGrid, rowStart + dx));
    }
    if (minCode === 0) return 'low';
  }
  return decodeDensityTier(minCode);
}

function describeSubject(session: BuildingEvaluationSession, b: SyncBuilding): EvalSubject {
  const { state, index, config, end, hourSlot } = session;
  const { gameHoursPerDay, secPerGameHour } = config.time.calendar;
  const slot = lookupBuildingDenseSlot(index, b.id);
  const agoSec = hoursSinceSlot(b.id, hourSlot, gameHoursPerDay) * secPerGameHour;
  return {
    b,
    runtime: getOrInitDenseRuntime(state, index, slot, 0),
    moment: {
      simTimeSec: Math.max(0, end.simTimeSec - agoSec),
      simNowMs: end.simNowMs - agoSec * 1_000,
    },
    hasUtilities: hasNeededUtilities(session, b, slot),
    zoneDensityCap: resolveZoneDensityCap(state, b),
    isMall: b.type === 'commercial' && isMallCategory(b.category),
  };
}

/** 重建以后岗位可能变少，超出的人离开岗位。 */
function trimWorkersAfterRebuild(session: BuildingEvaluationSession, b: SyncBuilding): void {
  const open: StarTuple = [...b.jobsByStars];
  const isVocational = b.type === 'industrial' && session.hasVocational;
  const rows = (getJobRows(session).byEmployer.get(b.id) ?? [])
    .filter((row) => row.count > 0)
    .sort((a, c) => c.edu - a.edu || a.residentialId - c.residentialId);
  for (const row of rows) {
    let left = row.count;
    for (const tier of getEligibleJobTiersForEdu(row.edu, isVocational)) {
      const take = Math.min(left, atZero(open, tier));
      open[tier] = atZero(open, tier) - take;
      left -= take;
    }
    if (left === 0) continue;
    row.count -= left;
    session.hasEmptyRows = true;
  }
}

/** 降密度以后住不下的人搬走，他们的工作也空出来。 */
function trimResidentsAfterRebuild(session: BuildingEvaluationSession, b: SyncBuilding): void {
  const [r0, r1, r2, r3] = b.residentsByEdu;
  const excess = r0 + r1 + r2 + r3 - computeResidentialCapacity(b, session.config);
  if (excess <= 0) return;
  const cuts = apportionLargestRemainder(excess, b.residentsByEdu);
  const houseRows = getJobRows(session).byHome.get(b.id) ?? [];
  for (let edu = 0; edu < 4; edu++) {
    const left = Math.max(0, atZero(b.residentsByEdu, edu) - atZero(cuts, edu));
    b.residentsByEdu[edu] = left;
    const rows = houseRows.filter((row) => row.edu === edu);
    let surplus = rows.reduce((sum, row) => sum + row.count, 0) - left;
    for (const row of rows.reverse()) {
      const cut = clampInt(surplus, 0, row.count);
      row.count -= cut;
      surplus -= cut;
    }
  }
  session.hasEmptyRows = true;
}

/** 重建时换一个新的外观。 */
function restyleBuilding(session: BuildingEvaluationSession, b: SyncBuilding): void {
  const spec = getBuildingCategorySpec(b.category);
  if (!spec) return;
  const { variant, styleSeed } = pickBuildingVariantAndStyle({
    citySeed: session.citySeed,
    buildingId: b.id,
    growthCount: b.growthCount,
    category: spec.id,
    density: b.density,
    stars: b.stars,
    terrainMineral: spec.id === 'mineral' ? findFirstMineralInRect(session.terrain, b) : undefined,
  });
  b.variant = variant;
  b.styleSeed = styleSeed;
}

function rebuildBuilding(
  session: BuildingEvaluationSession,
  { b, runtime, moment }: EvalSubject,
  next: EvalDecision,
): void {
  const { state, config } = session;
  const isDensityChanged = next.density !== b.density;
  if (next.stars !== b.stars) runtime.starsSince = moment.simTimeSec;
  if (isDensityChanged) runtime.densitySince = moment.simTimeSec;
  b.stars = next.stars;
  b.density = next.density;
  runtime.lowPerfDays = 0;
  state.buildingMetaVersion += 1;
  // 住宅只换外观星级，不用重建
  if (b.type === 'residential' && !isDensityChanged) return;

  b.status = 'rebuilding';
  b.statusSince = moment.simNowMs;
  b.growthCount += 1;
  markBuildingDerivedDirty(state, b);
  restyleBuilding(session, b);
  if (b.type === 'residential') {
    trimResidentsAfterRebuild(session, b);
    return;
  }
  const area = b.width * b.depth;
  b.jobsByStars = computeBuildingJobsByStars(b.type, area, b.density, b.stars, config);
  trimWorkersAfterRebuild(session, b);
}

function recordTransition(
  { result }: BuildingEvaluationSession,
  b: SyncBuilding,
  next: EvalDecision,
): void {
  if (next.stars > b.stars) result.upgradedStarIds.push(b.id);
  else if (next.stars < b.stars) result.downgradedStarIds.push(b.id);
  const densityChange = densityIndex(next.density) - densityIndex(b.density);
  if (densityChange > 0) result.upgradedDensityIds.push(b.id);
  else if (densityChange < 0) result.downgradedDensityIds.push(b.id);
}

/** 判定一栋楼，返回它有没有变。 */
function evaluateBuilding(session: BuildingEvaluationSession, b: SyncBuilding): boolean {
  if (b.status !== 'active' && b.status !== 'upgrading') return false;
  session.result.evaluatedCount += 1;
  const subject = describeSubject(session, b);
  const next =
    b.type === 'residential' ? decideHome(session, subject) : decideCompany(session, subject);
  if (next.stars === b.stars && next.density === b.density) return false;
  recordTransition(session, b, next);
  rebuildBuilding(session, subject, next);
  return true;
}

/** 每天第 0 小时：高税天数加一或清零，建设支出往后挪一天。 */
function advanceDailyCityCounters(state: CitySimState): void {
  for (const cls of ZONE_ORDER) {
    state.taxHighDays[cls] = state.taxByClass[cls] === 'high' ? state.taxHighDays[cls] + 1 : 0;
  }
  state.recentBuildSpend = [0, state.recentBuildSpend[0], state.recentBuildSpend[1]];
}

/**
 * 准备一次判定：截至 `hourSlot` 的 `hours` 个小时里轮到的楼，按编号升序。
 *
 * 每栋楼仍按自己轮到的那个小时算保持时间和重建的开工时刻，所以一次判很多小时，
 * 和逐小时判的节奏一致。
 */
export function beginBuildingEvaluation(
  state: CitySimState,
  ctx: DailyBuildingEvalContext,
): BuildingEvaluationSession {
  const { terrain, cityLevel, hourSlot, hours = 1, simNowMs, citySeed = 1 } = ctx;
  const config = ctx.config ?? BALANCE_CONFIG_V1;
  const { gameHoursPerDay, secPerGameHour } = config.time.calendar;
  const slotMask = hourSlotMask(hourSlot, hours, gameHoursPerDay);
  if ((slotMask & 1) !== 0) advanceDailyCityCounters(state);
  const index = getBuildingDenseIndex(state);
  return {
    state,
    terrain,
    cityLevel,
    citySeed,
    config,
    index,
    buildings: listBuildingsInSlots(index.all, index.bySlot24, slotMask),
    hourSlot,
    end: { simTimeSec: Math.max(0, Math.trunc(state.simTime)), simNowMs },
    holdSec: config.growth.visualStarHoldDays * gameHoursPerDay * secPerGameHour,
    hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park'),
    hasVocational: hasStateRewardBuilding(state, 'vocational_college'),
    hasConvention: hasStateRewardBuilding(state, 'convention_center'),
    talentPool: null,
    jobRows: null,
    hasEmptyRows: false,
    nextBuilding: 0,
    result: {
      evaluatedCount: 0,
      upgradedStarIds: [],
      downgradedStarIds: [],
      upgradedDensityIds: [],
      downgradedDensityIds: [],
    },
  };
}

/** 做一片判定：最多看 `maxBuildings` 栋、最多改 `maxRebuilds` 栋；全部判完时返回 true。 */
export function runBuildingEvaluationSlice(
  session: BuildingEvaluationSession,
  maxBuildings: number,
  maxRebuilds: number,
): boolean {
  const { state, buildings } = session;
  const end = Math.min(buildings.length, session.nextBuilding + maxBuildings);
  let rebuilds = 0;
  while (session.nextBuilding < end && rebuilds < maxRebuilds) {
    const b = buildings[session.nextBuilding];
    session.nextBuilding += 1;
    if (b && evaluateBuilding(session, b)) rebuilds += 1;
  }
  if (session.nextBuilding < buildings.length) return false;
  if (session.hasEmptyRows) {
    state.jobAssignments = state.jobAssignments.filter((row) => row.count > 0);
    state.jobAssignmentsVersion += 1;
    session.hasEmptyRows = false;
  }
  return true;
}

/**
 * 每日按 `building.id % 24 === hourSlot` 轮转判定星级与密度，即时扣减当小时全城人才池。
 */
export function stepDailyBuildingEvaluation(
  state: CitySimState,
  ctx: DailyBuildingEvalContext,
): DailyBuildingEvalResult {
  const session = beginBuildingEvaluation(state, ctx);
  runBuildingEvaluationSlice(session, Infinity, Infinity);
  return session.result;
}
