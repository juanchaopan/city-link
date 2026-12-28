/**
 * 城市经济：税率分税门控、7 类维护费分项与按对象贡献、过路费每日上限、
 * 24 游戏小时环形账本与本城本地通知信维护（客户端与服务端共用）。
 *
 * 严格纯整数与万分比定点数运算，零平台依赖。
 */

import type { AdGrantPurpose, BuildingType, SyncBuilding, TaxByClass } from '@city-link/protocol';
import { getResidentialEnvIncomeStarCap } from './city-utilities-env';
import { MAX_HOURLY_LEDGER_ENTRIES } from './codec-economy';
import type { HourlyLedgerEntry } from './codec-economy';
import { MAX_LOCAL_MAILS } from './codec-local-mail';
import type { LocalMailItem } from './codec-local-mail';
import { decodeRoadGrade } from './codec-sections';
import type { TaxRateByClass } from './codec-sections';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  buildNonResTaxParams,
  computeAgriculturalDailySupply,
  computeNonResBuildingHourlyTax,
  computeResidentialBuildingHourlyTax,
} from './local-market';
import type { NonResTaxParams } from './local-market';
import {
  classifyFacilityMaintenanceCategory,
  computeCityMaintenanceBreakdown,
  computeCoveredPopulationByPublicServiceFacility,
  getCivicDiscountBps,
  getFacilityEffectiveDailyMaintenance,
  hasActiveCityHall,
} from './service-coverage';
import type {
  CityMaintenanceBreakdown,
  FacilityMaintenancePrecomputed,
  MaintenanceCategory,
} from './service-coverage';
import {
  apportionLargestRemainder,
  ensureBuildingRuntime,
  getBuildingDenseIndex,
  getJobAssignmentsCache,
  hasStateRewardBuilding,
  i32At,
  isOperationalStatusCode,
} from './sim-helpers';
import type { CitySimState } from './sim-state';
import { getRoadCostConfig, isObjectOperational } from './sync-costs';
import {
  collectIdleMetroStationIds,
  computeSingleTransitLineDailyMaintenance,
  listOperatingTransitLines,
} from './transit-lines';

export {
  classifyFacilityMaintenanceCategory,
  hasActiveCityHall,
  MAINTENANCE_CATEGORIES,
} from './service-coverage';
export type { MaintenanceCategory } from './service-coverage';

/** 7 类维护费分项金额（可表示日维护费或小时维护费，单位：整数分）。 */
export interface MaintenanceCategoryBreakdown {
  readonly roads: number;
  readonly rail: number;
  readonly transit: number;
  readonly utilities: number;
  readonly publicServices: number;
  readonly wasteAndPark: number;
  readonly rewardBuildings: number;
}

/** 7 类维护费完整汇报（含折后日/小时分项与市政服务中心折扣系数）。 */
export interface CityMaintenanceCategoryReport {
  readonly daily: MaintenanceCategoryBreakdown;
  readonly hourly: MaintenanceCategoryBreakdown;
  readonly totalDaily: number;
  readonly totalHourly: number;
  readonly civicDiscountBps: number;
}

/** 单栋楼的小时税收贡献（供 C2 地图着色与气泡展示）。 */
export interface BuildingTaxContribution {
  readonly buildingId: number;
  readonly buildingType: BuildingType;
  readonly hourlyTax: number;
}

/** 单个维护费对象的日/小时支出贡献（供 C2a 地图着色展示）。 */
export interface MaintenanceObjectContribution {
  readonly objectType: 'road' | 'rail' | 'transit_line' | 'facility';
  readonly objectId: number;
  readonly category: MaintenanceCategory;
  readonly dailyMaintenance: number;
  readonly hourlyMaintenance: number;
}

/** 24 游戏小时环形账本累计汇总（供 C1 收入/支出分段条与净收入曲线使用）。 */
export interface HourlyLedgerSummary {
  readonly hoursCount: number;
  readonly residentialTax: number;
  readonly commercialTax: number;
  readonly industrialTax: number;
  readonly agriculturalTax: number;
  readonly toll: number;
  readonly roads: number;
  readonly rail: number;
  readonly transit: number;
  readonly utilities: number;
  readonly publicServices: number;
  readonly wasteAndPark: number;
  readonly rewardBuildings: number;
  readonly totalIncome: number;
  readonly totalExpense: number;
  readonly totalNet: number;
  readonly latestNet: number;
}

/** 判断四类税率档位是否完全一致。 */
export function areTaxRatesUniform(taxByClass: TaxRateByClass): boolean {
  const base = taxByClass.residential;
  return (
    taxByClass.commercial === base &&
    taxByClass.industrial === base &&
    taxByClass.agricultural === base
  );
}

/**
 * 规范化四类税率：允许分税时原样返回拷贝；未解锁分税时强制按 `residential` 档统一四类。
 */
export function normalizeTaxRateByClass(
  taxByClass: TaxRateByClass,
  canSplit: boolean,
): TaxRateByClass {
  if (canSplit) {
    return {
      residential: taxByClass.residential,
      commercial: taxByClass.commercial,
      industrial: taxByClass.industrial,
      agricultural: taxByClass.agricultural,
    };
  }
  const unified = taxByClass.residential;
  return {
    residential: unified,
    commercial: unified,
    industrial: unified,
    agricultural: unified,
  };
}

/** 按市政厅生效状态规范化并写回城市四类税率，返回实际生效税率。 */
export function setTaxRateByClass(
  state: CitySimState,
  nextTax: TaxRateByClass,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): TaxRateByClass {
  const effective = normalizeTaxRateByClass(nextTax, hasActiveCityHall(state, config));
  state.taxByClass.residential = effective.residential;
  state.taxByClass.commercial = effective.commercial;
  state.taxByClass.industrial = effective.industrial;
  state.taxByClass.agricultural = effective.agricultural;
  return effective;
}

function toCategoryBreakdown(values: readonly number[]): MaintenanceCategoryBreakdown {
  return {
    roads: values[0] ?? 0,
    rail: values[1] ?? 0,
    transit: values[2] ?? 0,
    utilities: values[3] ?? 0,
    publicServices: values[4] ?? 0,
    wasteAndPark: values[5] ?? 0,
    rewardBuildings: values[6] ?? 0,
  };
}

/** 从既有 `CityMaintenanceBreakdown` 派生 7 类折后日维护费与精确守恒的 7 类小时维护费。 */
export function buildMaintenanceCategoriesFromBreakdown(
  breakdown: CityMaintenanceBreakdown,
): CityMaintenanceCategoryReport {
  const discountBps = breakdown.civicDiscountBps;
  const rawRegular = [
    breakdown.dailyRoads + breakdown.dailyRoadTransport,
    breakdown.dailyRails + breakdown.dailyRailTransport,
    breakdown.dailyTransit + breakdown.dailyTransitTransport,
    breakdown.dailyUtilities,
    breakdown.dailyPublicServices,
    breakdown.dailyParks + breakdown.dailyWaste,
  ];
  const dailyRegularParts = apportionLargestRemainder(
    breakdown.dailyRegularAfterDiscount,
    rawRegular,
  );
  const dailyValues = [...dailyRegularParts, breakdown.dailyRewards];
  const hourlyValues = apportionLargestRemainder(breakdown.totalHourlyMaintenance, dailyValues);
  return {
    daily: toCategoryBreakdown(dailyValues),
    hourly: toCategoryBreakdown(hourlyValues),
    totalDaily: breakdown.totalDailyMaintenance,
    totalHourly: breakdown.totalHourlyMaintenance,
    civicDiscountBps: discountBps,
  };
}

/** 计算城市当前 7 类维护费分项（含市政服务中心常规项 -20%、奖励建筑不打折）。 */
export function computeMaintenanceByCategory(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): CityMaintenanceCategoryReport {
  return buildMaintenanceCategoriesFromBreakdown(computeCityMaintenanceBreakdown(state, config));
}

function collectResidentialStarSums(
  state: CitySimState,
  config: BalanceConfig,
): Map<number, number> {
  const hasMuseum = hasStateRewardBuilding(state, 'museum', config);
  const solidMap = state.localMarketSnapshot.buildingSolidStars;
  const starSums = new Map<number, number>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    const resB = state.buildings.get(row.residentialId);
    if (!resB || resB.status === 'constructing' || resB.status === 'rebuilding') continue;
    const envCap = getResidentialEnvIncomeStarCap(
      ensureBuildingRuntime(state, resB).envAvg,
      hasMuseum,
      config,
    );
    const empSolid = Math.max(1, solidMap.get(row.employerId) ?? 1);
    const incStar = clampInt(Math.min(empSolid, envCap), 1, 4);
    starSums.set(resB.id, (starSums.get(resB.id) ?? 0) + row.count * incStar);
  }
  return starSums;
}

interface BuildingTaxEvalContext {
  readonly resStarSums: ReadonlyMap<number, number> | null;
  readonly empWorkers: Int32Array | null;
  readonly effMap: ReadonlyMap<number, number>;
  readonly resTaxCtx: {
    readonly basePerHour: number;
    readonly taxMult: number;
    readonly simNowMs: number;
    readonly config: BalanceConfig;
  };
  readonly nonResTaxCtx: {
    readonly taxParams: NonResTaxParams;
    readonly simNowMs: number;
    readonly config: BalanceConfig;
  };
  readonly hasAgriTechPark: boolean;
}

function computeSingleBuildingHourlyTax(
  state: CitySimState,
  b: SyncBuilding,
  slot: number,
  ctx: BuildingTaxEvalContext,
): number {
  if (b.type === 'residential') {
    return computeResidentialBuildingHourlyTax(
      state,
      b,
      ctx.resStarSums?.get(b.id) ?? 0,
      ctx.resTaxCtx,
    );
  }
  const effStarBps = ctx.effMap.get(b.id) ?? 0;
  if (effStarBps <= 0) return 0;
  const quantity =
    b.type === 'agricultural'
      ? computeAgriculturalDailySupply(
          state,
          b,
          ctx.hasAgriTechPark,
          ctx.nonResTaxCtx.simNowMs,
          ctx.nonResTaxCtx.config,
        )
      : ctx.empWorkers
        ? i32At(ctx.empWorkers, slot)
        : 0;
  return computeNonResBuildingHourlyTax(state, b, effStarBps, quantity, ctx.nonResTaxCtx);
}

function buildTaxEvalContext(
  state: CitySimState,
  buildingType: BuildingType | undefined,
  config: BalanceConfig,
): {
  readonly index: ReturnType<typeof getBuildingDenseIndex>;
  readonly ctx: BuildingTaxEvalContext;
} {
  const index = getBuildingDenseIndex(state);
  const simNowMs = state.simTime * 1_000;
  const empWorkers =
    buildingType === 'residential'
      ? null
      : getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes).empWorkers;
  return {
    index,
    ctx: {
      resStarSums:
        buildingType === undefined || buildingType === 'residential'
          ? collectResidentialStarSums(state, config)
          : null,
      empWorkers,
      effMap: state.localMarketSnapshot.buildingEffectiveStarBps,
      resTaxCtx: {
        basePerHour: floorDiv(
          config.money.resBaseTaxPerPersonStarPerDay,
          config.time.calendar.gameHoursPerDay,
        ),
        taxMult: config.money.taxRateMultipliersBps[state.taxByClass.residential],
        simNowMs,
        config,
      },
      nonResTaxCtx: {
        taxParams: buildNonResTaxParams(state, config),
        simNowMs,
        config,
      },
      hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park', config),
    },
  };
}

/**
 * 查询每栋楼的小时税收贡献（按 `buildingId` 升序，供 C2 地图按贡献金额着色与点击气泡展示）。
 * 可按 `buildingType` 过滤单类税。
 */
export function computeBuildingHourlyTaxContributions(
  state: CitySimState,
  buildingType?: BuildingType,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly BuildingTaxContribution[] {
  const { index, ctx } = buildTaxEvalContext(state, buildingType, config);
  const list: BuildingTaxContribution[] = [];
  for (let slot = 0; slot < index.count; slot++) {
    const b = index.all[slot];
    if (!b || b.status === 'constructing' || b.status === 'rebuilding') continue;
    if (buildingType !== undefined && b.type !== buildingType) continue;
    const hourlyTax = computeSingleBuildingHourlyTax(state, b, slot, ctx);
    if (hourlyTax > 0) {
      list.push({ buildingId: b.id, buildingType: b.type, hourlyTax });
    }
  }
  return list;
}

function collectRoadMaintenanceObjects(
  state: CitySimState,
  discountBps: number,
  config: BalanceConfig,
  out: MaintenanceObjectContribution[],
): void {
  const { roads } = state;
  const hours = config.time.calendar.gameHoursPerDay;
  for (let slot = 0; slot < roads.count; slot++) {
    if (!isOperationalStatusCode(roads.status[slot] ?? 0)) continue;
    const grade = decodeRoadGrade(roads.grade[slot] ?? 0);
    const elevated = roads.elevated[slot] !== 0;
    const length = roads.length[slot] ?? 0;
    const rawDaily = length * getRoadCostConfig(grade, elevated, config).dailyMaintenance;
    const daily = mulDivFloor(rawDaily, discountBps, BPS_SCALE);
    if (daily <= 0) continue;
    out.push({
      objectType: 'road',
      objectId: roads.id[slot] ?? 0,
      category: 'roads',
      dailyMaintenance: daily,
      hourlyMaintenance: floorDiv(daily, hours),
    });
  }
}

function collectRailAndTransitObjects(
  state: CitySimState,
  discountBps: number,
  category: MaintenanceCategory | undefined,
  config: BalanceConfig,
  out: MaintenanceObjectContribution[],
): void {
  const hours = config.time.calendar.gameHoursPerDay;
  if (category === undefined || category === 'rail') {
    const perTile = config.money.transportInfra.railTrack.dailyMaintenance;
    for (const rail of state.rails.values()) {
      const daily = mulDivFloor(rail.length * perTile, discountBps, BPS_SCALE);
      if (daily <= 0) continue;
      out.push({
        objectType: 'rail',
        objectId: rail.id,
        category: 'rail',
        dailyMaintenance: daily,
        hourlyMaintenance: floorDiv(daily, hours),
      });
    }
  }
  if (category === undefined || category === 'transit') {
    for (const line of listOperatingTransitLines(state)) {
      const rawDaily = computeSingleTransitLineDailyMaintenance(line, config);
      const daily = mulDivFloor(rawDaily, discountBps, BPS_SCALE);
      if (daily <= 0) continue;
      out.push({
        objectType: 'transit_line',
        objectId: line.id,
        category: 'transit',
        dailyMaintenance: daily,
        hourlyMaintenance: floorDiv(daily, hours),
      });
    }
  }
}

function collectFacilityMaintenanceObjects(
  state: CitySimState,
  discountBps: number,
  category: MaintenanceCategory | undefined,
  config: BalanceConfig,
  out: MaintenanceObjectContribution[],
): void {
  const hours = config.time.calendar.gameHoursPerDay;
  const precomputed: FacilityMaintenancePrecomputed = {
    civicDiscountBps: discountBps,
    idleMetroStationIds: collectIdleMetroStationIds(state),
    ...(category === undefined || category === 'publicServices'
      ? { publicServiceCoveredPop: computeCoveredPopulationByPublicServiceFacility(state, config) }
      : {}),
  };

  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status)) continue;
    const facCat = classifyFacilityMaintenanceCategory(fac);
    if (category !== undefined && facCat !== category) continue;
    const daily = getFacilityEffectiveDailyMaintenance(state, fac.id, config, precomputed);
    if (daily <= 0) continue;
    out.push({
      objectType: 'facility',
      objectId: fac.id,
      category: facCat,
      dailyMaintenance: daily,
      hourlyMaintenance: floorDiv(daily, hours),
    });
  }
}

/**
 * 查询地图上所有产生维护费的对象贡献（道路、铁轨、公交地铁线、各类设施与奖励建筑），
 * 可按 7 类维护费分项筛选，供 C2a 地图着色展示。
 */
export function listMaintenanceObjectContributions(
  state: CitySimState,
  category?: MaintenanceCategory,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly MaintenanceObjectContribution[] {
  const discountBps = getCivicDiscountBps(state, config);
  const out: MaintenanceObjectContribution[] = [];

  if (category === undefined || category === 'roads') {
    collectRoadMaintenanceObjects(state, discountBps, config, out);
  }
  collectRailAndTransitObjects(state, discountBps, category, config, out);
  collectFacilityMaintenanceObjects(state, discountBps, category, config, out);
  return out.sort((a, b) => a.objectType.localeCompare(b.objectType) || a.objectId - b.objectId);
}

/** 离线收益延长按四类税拆分后的纯整数计算结果（单位：整数分）。 */
export interface OfflineExtendTaxResult {
  readonly taxByClass: TaxByClass;
  readonly totalTax: number;
}

/** 按天限次的激励视频用途键（除不限次的 `end_city` 外全部 6 种）。 */
export type LimitedAdGrantPurpose = Exclude<AdGrantPurpose, 'end_city'>;

/** 查询指定城市等级的激励视频保底资金（纯整数分，等级夹紧到 [1, 10]）。 */
export function getVideoMoneyFloor(
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const floors = config.money.videoMoneyFloors;
  const idx = clampInt(Math.trunc(level) - 1, 0, floors.length - 1);
  return floors[idx] ?? 0;
}

/** 返回各限次激励视频用途的默认每日上限映射（源自 BalanceConfig）。 */
export function getDefaultFreeGrantLimits(
  config: BalanceConfig = BALANCE_CONFIG_V1,
): Record<LimitedAdGrantPurpose, number> {
  const limits = config.money.freeGrantDailyLimits;
  return {
    video_money: limits.videoMoney,
    speed_up_construction: limits.speedUpConstruction,
    reroll_slot: limits.rerollSlot,
    double_offline: limits.doubleOffline,
    extend_offline: limits.extendOffline,
    double_level_reward: limits.doubleLevelUpReward,
  };
}

function computeAvgHourlyVerifiedTax(
  verifiedTaxByClass: TaxByClass,
  verifiedHoursMilli: number,
): number {
  const safeHoursMilli = Math.trunc(verifiedHoursMilli);
  if (safeHoursMilli <= 0) return 0;
  const totalTax =
    Math.max(0, Math.trunc(verifiedTaxByClass.residential)) +
    Math.max(0, Math.trunc(verifiedTaxByClass.commercial)) +
    Math.max(0, Math.trunc(verifiedTaxByClass.industrial)) +
    Math.max(0, Math.trunc(verifiedTaxByClass.agricultural));
  if (totalTax <= 0) return 0;
  return mulDivFloor(totalTax, 1_000, safeHoursMilli);
}

/**
 * 计算单次看视频领资金的金额（纯整数分，客户端展示与服务端发奖共用）：
 * 按 EMA 累计时长 `verifiedHoursMilli` 还原四类已核每小时平均税
 * `avgHourlyTax = verifiedHoursMilli > 0 ? floor(totalTax * 1000 / verifiedHoursMilli) : 0`，
 * 再与本级保底取大值。
 */
export function computeVideoMoneyAmount(
  verifiedTaxByClass: TaxByClass,
  verifiedHoursMilli: number,
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const avgHourlyTax = computeAvgHourlyVerifiedTax(verifiedTaxByClass, verifiedHoursMilli);
  return Math.max(
    avgHourlyTax * config.money.videoMoneyGameHours,
    getVideoMoneyFloor(level, config),
  );
}

/**
 * 计算单次离线可延长的整游戏小时数（纯整数向下取整，客户端与服务端共用）：
 * `elapsedHours = floor(max(0, elapsedMs) / (secPerGameHour * 1000))`，
 * 超出 `capHours` 的部分截断在 `[0, offlineExtendGameHours]` 范围内。
 */
export function computeOfflineExtendHours(
  elapsedMs: number,
  capHours: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const msPerGameHour = config.time.calendar.secPerGameHour * 1_000;
  const elapsedHours = floorDiv(Math.max(0, Math.trunc(elapsedMs)), msPerGameHour);
  return clampInt(elapsedHours - Math.trunc(capHours), 0, config.time.offlineExtendGameHours);
}

/**
 * 按四类税分别计算离线收益延长增量（纯整数向下取整分）：
 * 每类按 `floor(taxByClass[c] * extendHours / capHours)`，零小时或非正上限返回全 0。
 */
export function computeOfflineExtendTax(
  taxByClass: TaxByClass,
  capHours: number,
  extendHours: number,
): OfflineExtendTaxResult {
  const safeCap = Math.trunc(capHours);
  const safeExtend = Math.trunc(extendHours);
  if (safeCap <= 0 || safeExtend <= 0) {
    return {
      taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      totalTax: 0,
    };
  }
  const residential = mulDivFloor(
    Math.max(0, Math.trunc(taxByClass.residential)),
    safeExtend,
    safeCap,
  );
  const commercial = mulDivFloor(
    Math.max(0, Math.trunc(taxByClass.commercial)),
    safeExtend,
    safeCap,
  );
  const industrial = mulDivFloor(
    Math.max(0, Math.trunc(taxByClass.industrial)),
    safeExtend,
    safeCap,
  );
  const agricultural = mulDivFloor(
    Math.max(0, Math.trunc(taxByClass.agricultural)),
    safeExtend,
    safeCap,
  );
  return {
    taxByClass: { residential, commercial, industrial, agricultural },
    totalTax: residential + commercial + industrial + agricultural,
  };
}

/**
 * 计算单城每日过路费上限（纯整数定点数，客户端与服务端共用）：
 * `avgHourlyTax = verifiedHoursMilli > 0 ? floor(sum * 1000 / verifiedHoursMilli) : 0`，
 * `dailyTollCap = floor(avgHourlyTax * 24 * dailyTollCapOfTaxBps / 10_000)`。
 */
export function computeDailyTollCap(
  verifiedTaxByClass: TaxByClass,
  verifiedHoursMilli: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const avgHourlyTax = computeAvgHourlyVerifiedTax(verifiedTaxByClass, verifiedHoursMilli);
  if (avgHourlyTax <= 0) return 0;
  const scale = config.time.calendar.gameHoursPerDay * config.money.freight.dailyTollCapOfTaxBps;
  return mulDivFloor(avgHourlyTax, scale, BPS_SCALE);
}

/** 由本小时四类税、过路费、7 类小时维护费与小时末资金构造单条 `HourlyLedgerEntry`。 */
export function buildHourlyLedgerEntry(params: {
  readonly gameHour: number;
  readonly hourlyTaxByClass: TaxByClass;
  readonly toll?: number;
  readonly hourlyMaintenance: MaintenanceCategoryBreakdown;
  readonly endMoney: number;
}): HourlyLedgerEntry {
  const { gameHour, hourlyTaxByClass, hourlyMaintenance, endMoney } = params;
  return {
    gameHour: Math.max(0, Math.trunc(gameHour)),
    residentialTax: Math.max(0, hourlyTaxByClass.residential),
    commercialTax: Math.max(0, hourlyTaxByClass.commercial),
    industrialTax: Math.max(0, hourlyTaxByClass.industrial),
    agriculturalTax: Math.max(0, hourlyTaxByClass.agricultural),
    toll: Math.max(0, params.toll ?? 0),
    roads: Math.max(0, hourlyMaintenance.roads),
    rail: Math.max(0, hourlyMaintenance.rail),
    transit: Math.max(0, hourlyMaintenance.transit),
    utilities: Math.max(0, hourlyMaintenance.utilities),
    publicServices: Math.max(0, hourlyMaintenance.publicServices),
    wasteAndPark: Math.max(0, hourlyMaintenance.wasteAndPark),
    rewardBuildings: Math.max(0, hourlyMaintenance.rewardBuildings),
    endMoney: Math.trunc(endMoney),
  };
}

/** 将单条小时账本写入环形数组，超过 24 条时丢弃最早记录。 */
export function appendHourlyLedgerEntry(
  ledger: HourlyLedgerEntry[],
  entry: HourlyLedgerEntry,
): void {
  ledger.push(entry);
  while (ledger.length > MAX_HOURLY_LEDGER_ENTRIES) {
    ledger.shift();
  }
}

/** 计算单条小时账本的常规收入合计（四类税 + 过路费）。 */
export function getHourlyLedgerEntryIncome(entry: HourlyLedgerEntry): number {
  return (
    entry.residentialTax +
    entry.commercialTax +
    entry.industrialTax +
    entry.agriculturalTax +
    entry.toll
  );
}

/** 计算单条小时账本的常规维护费支出合计（7 类维护费之和）。 */
export function getHourlyLedgerEntryExpense(entry: HourlyLedgerEntry): number {
  return (
    entry.roads +
    entry.rail +
    entry.transit +
    entry.utilities +
    entry.publicServices +
    entry.wasteAndPark +
    entry.rewardBuildings
  );
}

/** 计算单条小时账本的常规净收入（收入 - 维护费，可为负）。 */
export function getHourlyLedgerEntryNet(entry: HourlyLedgerEntry): number {
  return getHourlyLedgerEntryIncome(entry) - getHourlyLedgerEntryExpense(entry);
}

/** 汇总 24 小时环形账本的各项累计收入、支出与净额（供 C1 面板直接使用）。 */
export function summarizeHourlyLedger(entries: readonly HourlyLedgerEntry[]): HourlyLedgerSummary {
  let residentialTax = 0;
  let commercialTax = 0;
  let industrialTax = 0;
  let agriculturalTax = 0;
  let toll = 0;
  let roads = 0;
  let rail = 0;
  let transit = 0;
  let utilities = 0;
  let publicServices = 0;
  let wasteAndPark = 0;
  let rewardBuildings = 0;

  for (const e of entries) {
    residentialTax += e.residentialTax;
    commercialTax += e.commercialTax;
    industrialTax += e.industrialTax;
    agriculturalTax += e.agriculturalTax;
    toll += e.toll;
    roads += e.roads;
    rail += e.rail;
    transit += e.transit;
    utilities += e.utilities;
    publicServices += e.publicServices;
    wasteAndPark += e.wasteAndPark;
    rewardBuildings += e.rewardBuildings;
  }

  const totalIncome = residentialTax + commercialTax + industrialTax + agriculturalTax + toll;
  const totalExpense =
    roads + rail + transit + utilities + publicServices + wasteAndPark + rewardBuildings;
  const latest = entries[entries.length - 1];
  return {
    hoursCount: entries.length,
    residentialTax,
    commercialTax,
    industrialTax,
    agriculturalTax,
    toll,
    roads,
    rail,
    transit,
    utilities,
    publicServices,
    wasteAndPark,
    rewardBuildings,
    totalIncome,
    totalExpense,
    totalNet: totalIncome - totalExpense,
    latestNet: latest ? getHourlyLedgerEntryNet(latest) : 0,
  };
}

/** 清理已到期的本城本地通知信（保留 `expiresAt > nowMs`）。 */
export function pruneExpiredLocalMails(
  mails: readonly LocalMailItem[],
  nowMs: number,
): LocalMailItem[] {
  return mails.filter((item) => item.expiresAt > nowMs).map((item) => ({ ...item }));
}

/** 向城市状态写入一封本城本地通知信（先按 `createdAt` 清理过期信，超出 64 条时淘汰最早记录）。 */
export function addLocalMail(state: CitySimState, mail: LocalMailItem): void {
  const kept = state.localMails.filter((item) => item.expiresAt > mail.createdAt);
  kept.push({ ...mail });
  while (kept.length > MAX_LOCAL_MAILS) {
    kept.shift();
  }
  state.localMails = kept;
}
