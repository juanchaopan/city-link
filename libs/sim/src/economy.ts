/**
 * 城市经济：税率分税门控、7 类维护费分项与按对象贡献、过路费每日上限、
 * 24 游戏小时环形账本与本城本地通知信维护（客户端与服务端共用）。
 *
 * 严格纯整数与万分比定点数运算，零平台依赖。
 */

import type {
  BuildingType,
  SyncBuilding,
  SyncFacilityObject,
  TaxByClass,
} from '@city-link/protocol';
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
  computeCityMaintenanceBreakdown,
  getFacilityEffectiveDailyMaintenance,
  isSplitTaxUnlocked,
} from './service-coverage';
import type { CityMaintenanceBreakdown } from './service-coverage';
import {
  apportionLargestRemainder,
  ensureBuildingRuntime,
  hasStateRewardBuilding,
} from './sim-helpers';
import { OBJECT_STATUS_CODE } from './sim-state';
import type { CitySimState } from './sim-state';
import { getRoadCostConfig, isObjectOperational } from './sync-costs';
import { computeTransitMaintenance, listOperatingTransitLines } from './transit-lines';

/** C1/C2a 展示与 24h 账本共用的 7 类维护费固定键顺序。 */
export const MAINTENANCE_CATEGORIES = [
  'roads',
  'rail',
  'transit',
  'utilities',
  'publicServices',
  'wasteAndPark',
  'rewardBuildings',
] as const;

/** 7 类维护费分项键名。 */
export type MaintenanceCategory = (typeof MAINTENANCE_CATEGORIES)[number];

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

const ROAD_FACILITY_SUBTYPES = new Set(['ramp', 'interchange']);
const RAIL_FACILITY_SUBTYPES = new Set([
  'railFreightStation',
  'rail_freight_station',
  'railPassengerStation',
  'rail_passenger_station',
]);

/** 判断城市是否拥有在用且已连路的市政厅（`city_hall`），决定是否允许四类税率分开调整。 */
export function hasActiveCityHall(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return isSplitTaxUnlocked(state, config);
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

/** 将单个设施对象归类到 7 类维护费分项之一。 */
export function classifyFacilityMaintenanceCategory(
  fac: Pick<SyncFacilityObject, 'kind' | 'subtype'>,
): MaintenanceCategory {
  if (fac.kind === 'utility_plant') return 'utilities';
  if (fac.kind === 'public_service') return 'publicServices';
  if (fac.kind === 'park' || fac.kind === 'waste_site') return 'wasteAndPark';
  if (fac.kind === 'reward_building') return 'rewardBuildings';
  if (ROAD_FACILITY_SUBTYPES.has(fac.subtype)) return 'roads';
  if (RAIL_FACILITY_SUBTYPES.has(fac.subtype)) return 'rail';
  return 'transit';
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

function resolveEnvStarCap(envAvg: number, hasMuseum: boolean, config: BalanceConfig): number {
  const t = config.growth.environment.envIncomeStarThresholds;
  const relax = hasMuseum ? config.growth.environment.museumEnvThresholdRelax : 0;
  if (envAvg >= t[3] + relax) return 4;
  if (envAvg >= t[2] + relax) return 3;
  return envAvg >= t[1] + relax ? 2 : 1;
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
    const envCap = resolveEnvStarCap(ensureBuildingRuntime(state, resB).envAvg, hasMuseum, config);
    const empSolid = Math.max(1, solidMap.get(row.employerId) ?? 1);
    const incStar = clampInt(Math.min(empSolid, envCap), 1, 4);
    starSums.set(resB.id, (starSums.get(resB.id) ?? 0) + row.count * incStar);
  }
  return starSums;
}

function collectEmployerWorkers(state: CitySimState): Map<number, number> {
  const workers = new Map<number, number>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    workers.set(row.employerId, (workers.get(row.employerId) ?? 0) + row.count);
  }
  return workers;
}

function computeSingleNonResTax(
  b: SyncBuilding,
  effStarBps: number,
  workers: number,
  opts: { hasAgriTechPark: boolean; taxByClass: TaxRateByClass; config: BalanceConfig },
): number {
  if (effStarBps <= 0) return 0;
  const { config, taxByClass } = opts;
  const hours = config.time.calendar.gameHoursPerDay;
  const mults = config.money.taxRateMultipliersBps;
  if (b.type === 'agricultural') {
    const base = config.growth.lowDensityBasePerTile;
    const techMult = opts.hasAgriTechPark ? base.agricultureTechParkOutputMultiplierBps : BPS_SCALE;
    const supply = mulDivFloor(
      b.width * b.depth * base.agricultureOutputPerDay,
      techMult,
      BPS_SCALE,
    );
    const agrBase = floorDiv(config.money.agrBaseTaxPerUnitStarPerDay, hours);
    const raw = mulDivFloor(supply * agrBase, effStarBps, BPS_SCALE);
    return mulDivFloor(raw, mults[taxByClass.agricultural], BPS_SCALE);
  }
  const basePerDay =
    b.type === 'commercial'
      ? config.money.comBaseTaxPerJobStarPerDay
      : config.money.indBaseTaxPerJobStarPerDay;
  const baseHour = floorDiv(basePerDay, hours);
  const raw = mulDivFloor(workers * baseHour, effStarBps, BPS_SCALE);
  const tier = b.type === 'commercial' ? taxByClass.commercial : taxByClass.industrial;
  return mulDivFloor(raw, mults[tier], BPS_SCALE);
}

interface BuildingTaxEvalContext {
  readonly resStarSums: ReadonlyMap<number, number> | null;
  readonly empWorkers: ReadonlyMap<number, number> | null;
  readonly effMap: ReadonlyMap<number, number>;
  readonly resBase: number;
  readonly resMult: number;
  readonly hasAgriTechPark: boolean;
  readonly taxByClass: TaxRateByClass;
  readonly config: BalanceConfig;
}

function computeSingleBuildingHourlyTax(b: SyncBuilding, ctx: BuildingTaxEvalContext): number {
  if (b.type === 'residential') {
    return mulDivFloor((ctx.resStarSums?.get(b.id) ?? 0) * ctx.resBase, ctx.resMult, BPS_SCALE);
  }
  return computeSingleNonResTax(b, ctx.effMap.get(b.id) ?? 0, ctx.empWorkers?.get(b.id) ?? 0, {
    hasAgriTechPark: ctx.hasAgriTechPark,
    taxByClass: ctx.taxByClass,
    config: ctx.config,
  });
}

function buildTaxEvalContext(
  state: CitySimState,
  buildingType: BuildingType | undefined,
  config: BalanceConfig,
): BuildingTaxEvalContext {
  return {
    resStarSums:
      buildingType === undefined || buildingType === 'residential'
        ? collectResidentialStarSums(state, config)
        : null,
    empWorkers: buildingType === 'residential' ? null : collectEmployerWorkers(state),
    effMap: state.localMarketSnapshot.buildingEffectiveStarBps,
    resBase: floorDiv(
      config.money.resBaseTaxPerPersonStarPerDay,
      config.time.calendar.gameHoursPerDay,
    ),
    resMult: config.money.taxRateMultipliersBps[state.taxByClass.residential],
    hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park', config),
    taxByClass: state.taxByClass,
    config,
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
  const ctx = buildTaxEvalContext(state, buildingType, config);
  const list: BuildingTaxContribution[] = [];
  for (const b of state.buildings.values()) {
    if (b.status === 'constructing' || b.status === 'rebuilding') continue;
    if (buildingType !== undefined && b.type !== buildingType) continue;
    const hourlyTax = computeSingleBuildingHourlyTax(b, ctx);
    if (hourlyTax > 0) {
      list.push({ buildingId: b.id, buildingType: b.type, hourlyTax });
    }
  }
  return list.sort((a, b) => a.buildingId - b.buildingId);
}

function isOperationalRoadCode(code: number): boolean {
  return (
    code === OBJECT_STATUS_CODE.ACTIVE ||
    code === OBJECT_STATUS_CODE.UPGRADING ||
    code === OBJECT_STATUS_CODE.DEMOLISHING
  );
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
    if (!isOperationalRoadCode(roads.status[slot] ?? 0)) continue;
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
      const m = computeTransitMaintenance([line], config);
      const rawDaily = m.dailyBusLines + m.dailyBusStops + m.dailyMetroLines;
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

/**
 * 查询地图上所有产生维护费的对象贡献（道路、铁轨、公交地铁线、各类设施与奖励建筑），
 * 可按 7 类维护费分项筛选，供 C2a 地图着色展示。
 */
export function listMaintenanceObjectContributions(
  state: CitySimState,
  category?: MaintenanceCategory,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): readonly MaintenanceObjectContribution[] {
  const breakdown = computeCityMaintenanceBreakdown(state, config);
  const discountBps = breakdown.civicDiscountBps;
  const hours = config.time.calendar.gameHoursPerDay;
  const out: MaintenanceObjectContribution[] = [];

  if (category === undefined || category === 'roads') {
    collectRoadMaintenanceObjects(state, discountBps, config, out);
  }
  collectRailAndTransitObjects(state, discountBps, category, config, out);

  for (const fac of state.facilities.values()) {
    if (!isObjectOperational(fac.status)) continue;
    const facCat = classifyFacilityMaintenanceCategory(fac);
    if (category !== undefined && facCat !== category) continue;
    const daily = getFacilityEffectiveDailyMaintenance(state, fac.id, config);
    if (daily <= 0) continue;
    out.push({
      objectType: 'facility',
      objectId: fac.id,
      category: facCat,
      dailyMaintenance: daily,
      hourlyMaintenance: floorDiv(daily, hours),
    });
  }
  return out.sort((a, b) => a.objectType.localeCompare(b.objectType) || a.objectId - b.objectId);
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
  if (verifiedHoursMilli <= 0) return 0;
  const totalTax =
    Math.max(0, verifiedTaxByClass.residential) +
    Math.max(0, verifiedTaxByClass.commercial) +
    Math.max(0, verifiedTaxByClass.industrial) +
    Math.max(0, verifiedTaxByClass.agricultural);
  if (totalTax <= 0) return 0;
  const avgHourlyTax = mulDivFloor(totalTax, 1_000, verifiedHoursMilli);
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
