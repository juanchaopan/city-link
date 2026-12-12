/**
 * 本城市场供需匹配、计税星级/实心星判定、缺失通道建议、对外出口摘要与每小时四类税收计算。
 *
 * 严格纯整数与万分比定点数运算；本城需求严格从 1★ 到 4★ 从低星买起，矿产卖剩按 1★ 收购。
 */

import type { SyncBuilding, TaxByClass } from '@city-link/protocol';
import {
  formatExportSupplyKey,
  getCategoryMarketKey,
  isFoodFactoryVariety,
  isMallCategory,
  isOfficeCategory,
} from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { getResidentialEnvIncomeStarCap } from './city-utilities-env';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  addTuple4At,
  atZero,
  ensureBuildingRuntime,
  getSortedBuildings,
  getVacatingRemainingBps,
  hasAppliedVacatingProgress,
  hasStateRewardBuilding,
} from './sim-helpers';
import type { CitySimState, LocalMarketSnapshot } from './sim-state';
import { isObjectOperational } from './sync-costs';

/** 全部 7 类市场商品与服务键（固定顺序确保确定性遍历）。 */
export const MARKET_COMMODITY_KEYS: readonly MarketCommodityKey[] = [
  'agriculture',
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
  'officeService',
];

/** 外部地区/全国/海外市场售出率（万分比 bps，按 `category:star` 索引）。 */
export interface ExternalTierSaleRates {
  readonly regionalBps?: number;
  readonly nationalBps?: number;
  readonly foreignBps?: number;
}

/** 外部注入的外地客人每日人次（#36 接入前默认全 0）。 */
export interface ExternalVisitorsInput {
  readonly visitorsShort: number;
  readonly visitorsLong: number;
  readonly shoppers: number;
}

/** `computeLocalMarket` 可选外部输入。 */
export interface LocalMarketExternalInput {
  readonly regionSaleRates?: Readonly<Record<string, ExternalTierSaleRates>>;
  readonly visitors?: ExternalVisitorsInput;
  readonly simNowMs?: number;
}

/** 建筑空心星对应的首缺外部通道建议。 */
export type MissingChannelKind =
  'riverPort' | 'rail' | 'airport' | 'internationalAirport' | 'neighbor' | null;

/** 本城市场每小时结算完整输出。 */
export interface LocalMarketResult {
  readonly snapshot: LocalMarketSnapshot;
  readonly hourlyTaxByClass: TaxByClass;
  readonly totalHourlyTax: number;
  readonly missingChannels: Map<number, MissingChannelKind>;
  readonly dailySupplyByBuilding: Map<number, number>;
}

interface CityChannelAvailability {
  readonly hasRiverPort: boolean;
  readonly hasRail: boolean;
  readonly hasDomesticAirport: boolean;
  readonly hasIntlAirport: boolean;
  readonly hasIntlPort: boolean;
}

function isMarketParticipatingBuilding(b: SyncBuilding): boolean {
  return isObjectOperational(b.status) || b.status === 'vacating';
}

function getEffectiveVacateScaleBps(
  state: CitySimState,
  b: SyncBuilding,
  simNowMs: number,
  config: BalanceConfig,
  isAreaBased: boolean,
): number {
  if (b.status !== 'vacating') return BPS_SCALE;
  if (!isAreaBased && hasAppliedVacatingProgress(state, b.id)) return BPS_SCALE;
  return getVacatingRemainingBps(b, simNowMs, config);
}

const RIVER_PORT_SUBTYPES = new Set(['riverPort', 'river_port']);
const RAIL_FREIGHT_SUBTYPES = new Set(['railFreightStation', 'rail_freight_station']);
const DOMESTIC_AIRPORT_SUBTYPES = new Set(['domesticAirport', 'domestic_airport']);
const INTL_AIRPORT_SUBTYPES = new Set(['internationalAirport', 'international_airport']);
const INTL_PORT_SUBTYPES = new Set(['internationalPort', 'international_port']);

function recordTransportFacilityChannel(
  sub: string,
  level: number,
  ch: {
    hasRiverPort: boolean;
    hasRail: boolean;
    hasDomesticAirport: boolean;
    hasIntlAirport: boolean;
    hasIntlPort: boolean;
  },
): void {
  if (RIVER_PORT_SUBTYPES.has(sub)) ch.hasRiverPort = true;
  if (RAIL_FREIGHT_SUBTYPES.has(sub)) ch.hasRail = true;
  if (DOMESTIC_AIRPORT_SUBTYPES.has(sub) || sub === 'airport') ch.hasDomesticAirport = true;
  if (INTL_AIRPORT_SUBTYPES.has(sub) || (sub === 'airport' && level >= 2)) {
    ch.hasIntlAirport = true;
    ch.hasDomesticAirport = true;
  }
  if (INTL_PORT_SUBTYPES.has(sub)) ch.hasIntlPort = true;
}

function detectCityChannels(state: CitySimState): CityChannelAvailability {
  const ch = {
    hasRiverPort: false,
    hasRail: state.rails.size > 0,
    hasDomesticAirport: false,
    hasIntlAirport: false,
    hasIntlPort: false,
  };
  for (const fac of state.facilities.values()) {
    if (fac.kind === 'transport_facility' && isObjectOperational(fac.status)) {
      recordTransportFacilityChannel(fac.subtype, fac.level, ch);
    }
  }
  return ch;
}

function missingChannelForStar4(b: SyncBuilding, ch: CityChannelAvailability): MissingChannelKind {
  if (isOfficeCategory(b.category)) {
    return ch.hasIntlAirport ? 'neighbor' : 'internationalAirport';
  }
  return ch.hasIntlAirport || ch.hasIntlPort ? 'neighbor' : 'internationalAirport';
}

function resolveMissingChannelWithFlags(
  b: SyncBuilding,
  solidStars: number,
  ch: CityChannelAvailability,
): MissingChannelKind {
  if (solidStars >= b.stars || b.type === 'residential' || isMallCategory(b.category)) return null;
  const targetStar = clampInt(solidStars + 1, 2, 4);
  if (targetStar === 4) return missingChannelForStar4(b, ch);
  if (!ch.hasRiverPort) return 'riverPort';
  if (!ch.hasRail) return 'rail';
  if (targetStar === 3 && !ch.hasDomesticAirport) return 'airport';
  return 'neighbor';
}

/** 判定单栋有空心星的建筑按“码头 → 铁路 → 飞机”顺序的首缺外部通道建议。 */
export function getBuildingMissingChannel(
  state: CitySimState,
  building: SyncBuilding,
  solidStars: number,
): MissingChannelKind {
  return resolveMissingChannelWithFlags(building, solidStars, detectCityChannels(state));
}

function sumAssignedWorkersByEmployer(state: CitySimState): Map<number, number> {
  const map = new Map<number, number>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    map.set(row.employerId, (map.get(row.employerId) ?? 0) + row.count);
  }
  return map;
}

type SupplyCategoryKey = keyof BalanceConfig['demand']['supplyPerWorkerDayBps'];

const SUPPLY_CATEGORY_KEYS: ReadonlySet<string> = new Set<SupplyCategoryKey>([
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
  'businessService',
  'fintech',
]);

function lookupSupplyRateBps(category: string, stars: number, config: BalanceConfig): number {
  if (!SUPPLY_CATEGORY_KEYS.has(category)) return 0;
  const row = config.demand.supplyPerWorkerDayBps[category as SupplyCategoryKey];
  return atZero(row, clampInt(stars - 1, 0, 3));
}

interface SupplyAggregation {
  readonly commoditySupply: Record<MarketCommodityKey, [number, number, number, number]>;
  readonly mallCapByStar: [number, number, number, number];
  hospitalityCap4: number;
  readonly dailySupplyByBuilding: Map<number, number>;
  readonly downstreamWorkers: {
    mineralBuyers: number;
    industrialBuyers: number;
    foodFactories: number;
    officeWorkers: number;
    nonOfficeJobs: number;
  };
}

function createEmptySupplyAggregation(): SupplyAggregation {
  return {
    commoditySupply: {
      agriculture: [0, 0, 0, 0],
      mineral: [0, 0, 0, 0],
      buildingMaterial: [0, 0, 0, 0],
      industrialGood: [0, 0, 0, 0],
      consumerGood: [0, 0, 0, 0],
      highTech: [0, 0, 0, 0],
      officeService: [0, 0, 0, 0],
    },
    mallCapByStar: [0, 0, 0, 0],
    hospitalityCap4: 0,
    dailySupplyByBuilding: new Map<number, number>(),
    downstreamWorkers: {
      mineralBuyers: 0,
      industrialBuyers: 0,
      foodFactories: 0,
      officeWorkers: 0,
      nonOfficeJobs: 0,
    },
  };
}

function recordIndustrialDownstream(
  b: SyncBuilding,
  workers: number,
  agg: SupplyAggregation,
): void {
  if (b.category === 'buildingMaterial' || b.category === 'industrialGood') {
    agg.downstreamWorkers.mineralBuyers += workers;
  } else if (b.category === 'consumerGood' || b.category === 'highTech') {
    agg.downstreamWorkers.industrialBuyers += workers;
    if (isFoodFactoryVariety(b.category, b.density, b.stars, b.variant)) {
      agg.downstreamWorkers.foodFactories += workers;
    }
  }
}

function sumBuildingJobs(b: SyncBuilding): number {
  return b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
}

function accumulateAgriculturalSupply(
  state: CitySimState,
  b: SyncBuilding,
  ctx: { hasAgriTechPark: boolean; simNowMs: number; config: BalanceConfig },
  agg: SupplyAggregation,
): void {
  const base = ctx.config.growth.lowDensityBasePerTile;
  const techMult = ctx.hasAgriTechPark ? base.agricultureTechParkOutputMultiplierBps : BPS_SCALE;
  const raw = mulDivFloor(b.width * b.depth * base.agricultureOutputPerDay, techMult, BPS_SCALE);
  const scale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, true);
  const sup = mulDivFloor(raw, scale, BPS_SCALE);
  addTuple4At(agg.commoditySupply.agriculture, clampInt(b.stars - 1, 0, 2), sup);
  agg.dailySupplyByBuilding.set(b.id, sup);
  agg.downstreamWorkers.nonOfficeJobs += sumBuildingJobs(b);
}

function accumulateMallSupply(
  state: CitySimState,
  b: SyncBuilding,
  ctx: { simNowMs: number; config: BalanceConfig },
  agg: SupplyAggregation,
): void {
  const starIdx = clampInt(b.stars - 1, 0, 3);
  const mult = ctx.config.growth.densityMultipliers[b.density];
  const scale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, true);
  const cap = mulDivFloor(
    b.width * b.depth * mult * ctx.config.growth.lowDensityBasePerTile.mallServiceCapacityPerDay,
    scale,
    BPS_SCALE,
  );
  addTuple4At(agg.mallCapByStar, starIdx, cap);
  if (b.category === 'hospitality' && starIdx === 3) agg.hospitalityCap4 += cap;
  agg.dailySupplyByBuilding.set(b.id, cap);
  agg.downstreamWorkers.nonOfficeJobs += sumBuildingJobs(b);
}

function accumulateBuildingSupply(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    workersByEmp: Map<number, number>;
    hasAgriTechPark: boolean;
    simNowMs: number;
    config: BalanceConfig;
  },
  agg: SupplyAggregation,
): void {
  if (b.type === 'agricultural') {
    accumulateAgriculturalSupply(state, b, ctx, agg);
    return;
  }
  if (b.type === 'commercial' && isMallCategory(b.category)) {
    accumulateMallSupply(state, b, ctx, agg);
    return;
  }
  const marketKey = getCategoryMarketKey(b.category);
  if (!marketKey) return;
  const workers = ctx.workersByEmp.get(b.id) ?? 0;
  const rateBps = lookupSupplyRateBps(b.category, b.stars, ctx.config);
  const scale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, false);
  const sup = mulDivFloor(mulDivFloor(workers, rateBps, BPS_SCALE), scale, BPS_SCALE);
  addTuple4At(agg.commoditySupply[marketKey], clampInt(b.stars - 1, 0, 3), sup);
  agg.dailySupplyByBuilding.set(b.id, sup);

  if (b.type === 'industrial') {
    recordIndustrialDownstream(b, workers, agg);
    agg.downstreamWorkers.nonOfficeJobs += sumBuildingJobs(b);
  } else if (isOfficeCategory(b.category)) {
    agg.downstreamWorkers.officeWorkers += workers;
  }
}

function buildResidentialEnvCapMap(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  hasMuseum: boolean,
  config: BalanceConfig,
): Map<number, number> {
  const envCapByRes = new Map<number, number>();
  for (const b of buildings) {
    if (b.type !== 'residential' || !isMarketParticipatingBuilding(b)) continue;
    const rt = ensureBuildingRuntime(state, b);
    envCapByRes.set(b.id, getResidentialEnvIncomeStarCap(rt.envAvg, hasMuseum, config));
  }
  return envCapByRes;
}

function aggregateResidentsByIncomeStar(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  hasMuseum: boolean,
  config: BalanceConfig,
): { byStar: [number, number, number, number]; totalPop: number } {
  const byStar: [number, number, number, number] = [0, 0, 0, 0];
  const prevSolid = state.localMarketSnapshot.buildingSolidStars;
  const envCapByRes = buildResidentialEnvCapMap(state, buildings, hasMuseum, config);
  const employedByRes = new Map<number, number>();

  for (const row of state.jobAssignments) {
    const envCap = envCapByRes.get(row.residentialId);
    if (row.count <= 0 || envCap === undefined) continue;
    const empSolid = Math.max(1, prevSolid.get(row.employerId) ?? 1);
    const incStar = clampInt(Math.min(empSolid, envCap), 1, 4);
    addTuple4At(byStar, incStar - 1, row.count);
    employedByRes.set(row.residentialId, (employedByRes.get(row.residentialId) ?? 0) + row.count);
  }

  let totalPop = byStar[0] + byStar[1] + byStar[2] + byStar[3];
  for (const b of buildings) {
    if (b.type !== 'residential' || !isMarketParticipatingBuilding(b)) continue;
    const pop =
      b.residentsByEdu[0] + b.residentsByEdu[1] + b.residentsByEdu[2] + b.residentsByEdu[3];
    const unemployed = Math.max(0, pop - (employedByRes.get(b.id) ?? 0));
    byStar[0] += unemployed;
    totalPop += unemployed;
  }
  return { byStar, totalPop };
}

function computeLocalCommodityDemands(
  state: CitySimState,
  resPop: { byStar: [number, number, number, number]; totalPop: number },
  downstream: SupplyAggregation['downstreamWorkers'],
  config: BalanceConfig,
): Record<MarketCommodityKey, number> {
  const d = config.demand;
  const rd = d.residentDemandPerDayBps;
  const fm = d.factoryMaterialConsumptionPerJobBps;

  let consumerGood = 0;
  let highTech = 0;
  for (let s = 0; s < 4; s++) {
    const pop = resPop.byStar[s] ?? 0;
    consumerGood += mulDivFloor(pop, rd.consumerGoodByStar[s] ?? 0, BPS_SCALE);
    highTech += mulDivFloor(pop, rd.highTechByStar[s] ?? 0, BPS_SCALE);
  }
  highTech += mulDivFloor(downstream.officeWorkers, d.officeHighTechDemandPerJobBps, BPS_SCALE);

  const agriculture =
    mulDivFloor(resPop.totalPop, rd.agricultureAllStars, BPS_SCALE) +
    mulDivFloor(downstream.foodFactories, fm.agriculture, BPS_SCALE);

  const totalSpend =
    Math.max(0, state.recentBuildSpend[0]) +
    Math.max(0, state.recentBuildSpend[1]) +
    Math.max(0, state.recentBuildSpend[2]);
  const buildingMaterial =
    floorDiv(totalSpend, d.buildingMaterialSpendUnitPrice) +
    mulDivFloor(resPop.totalPop, rd.buildingMaterialPerResident, BPS_SCALE);

  const mineral = mulDivFloor(downstream.mineralBuyers, fm.mineral, BPS_SCALE);
  const industrialGood = mulDivFloor(downstream.industrialBuyers, fm.industrialGood, BPS_SCALE);

  let officeService = mulDivFloor(
    downstream.nonOfficeJobs,
    d.officeServiceDemandPerNonOfficeJobBps,
    BPS_SCALE,
  );
  if (hasStateRewardBuilding(state, 'sightseeing_tower')) {
    officeService = mulDivFloor(officeService, 12_000, BPS_SCALE);
  }

  return {
    agriculture,
    mineral,
    buildingMaterial,
    industrialGood,
    consumerGood,
    highTech,
    officeService,
  };
}

interface CommodityTierOutcome {
  readonly effectiveTaxStarBps: number;
  readonly solidStars: number;
  readonly totalSoldBps: number;
}

function computeHighestSolidStar(
  star: number,
  tiers: readonly [number, number, number, number],
  threshold: number,
): number {
  for (let s = star; s >= 2; s--) {
    if (atZero(tiers, s - 1) >= threshold) return s;
  }
  return tiers[0] > 0 ? 1 : 0;
}

function takeExternalTierShare(rem: number, allowed: boolean, rateBps: number | undefined): number {
  if (!allowed || rem <= 0) return 0;
  return mulDivFloor(rem, clampInt(rateBps ?? 0, 0, BPS_SCALE), BPS_SCALE);
}

function resolveCommodityStarOutcome(
  cat: MarketCommodityKey,
  star: number,
  localSaleBps: number,
  ext: ExternalTierSaleRates | undefined,
  config: BalanceConfig,
): CommodityTierOutcome {
  let tier1 = localSaleBps;
  let rem = BPS_SCALE - tier1;
  const tier2 = takeExternalTierShare(rem, star >= 2, ext?.regionalBps);
  rem -= tier2;
  const tier3 = takeExternalTierShare(rem, star >= 3, ext?.nationalBps);
  rem -= tier3;
  const tier4 = takeExternalTierShare(rem, star >= 4, ext?.foreignBps);
  rem -= tier4;

  if (cat === 'mineral' && rem > 0) {
    tier1 += mulDivFloor(rem, config.money.mineralFloorBuyoutBps, BPS_SCALE);
  }
  const tiers: [number, number, number, number] = [tier1, tier2, tier3, tier4];
  return {
    effectiveTaxStarBps: tier1 + tier2 * 2 + tier3 * 3 + tier4 * 4,
    solidStars: computeHighestSolidStar(star, tiers, config.growth.solidStarThresholdBps),
    totalSoldBps: clampInt(tier1 + tier2 + tier3 + tier4, 0, BPS_SCALE),
  };
}

function matchAllCommodities(
  agg: SupplyAggregation,
  localDemand: Record<MarketCommodityKey, number>,
  regionSaleRates: Readonly<Record<string, ExternalTierSaleRates>> | undefined,
  config: BalanceConfig,
): {
  exportSupply: Record<string, number>;
  unmetDemand: Record<string, number>;
  outcomes: Map<string, CommodityTierOutcome>;
  categorySaleRateBps: Record<string, number>;
} {
  const exportSupply: Record<string, number> = {};
  const unmetDemand: Record<string, number> = {};
  const outcomes = new Map<string, CommodityTierOutcome>();
  const categorySaleRateBps: Record<string, number> = {};

  for (const cat of MARKET_COMMODITY_KEYS) {
    let remDemand = localDemand[cat];
    let totalCatSup = 0;
    let weightedSoldSum = 0;
    const maxStar = cat === 'agriculture' ? 3 : 4;

    for (let star = 1; star <= maxStar; star++) {
      const sup = agg.commoditySupply[cat][star - 1] ?? 0;
      const localSold = Math.min(sup, remDemand);
      remDemand -= localSold;
      const leftover = sup - localSold;
      const key = formatExportSupplyKey(cat, star);
      if (leftover > 0) exportSupply[key] = leftover;
      const localSaleBps = sup > 0 ? mulDivFloor(localSold, BPS_SCALE, sup) : 0;
      const outcome = resolveCommodityStarOutcome(
        cat,
        star,
        localSaleBps,
        regionSaleRates?.[key],
        config,
      );
      outcomes.set(key, outcome);
      totalCatSup += sup;
      weightedSoldSum += sup * outcome.totalSoldBps;
    }
    unmetDemand[cat] = remDemand;
    if (totalCatSup > 0) {
      categorySaleRateBps[cat] = floorDiv(weightedSoldSum, totalCatSup);
    }
  }

  return { exportSupply, unmetDemand, outcomes, categorySaleRateBps };
}

interface MallMatchOutcome {
  readonly saleRateByStarBps: [number, number, number, number];
  readonly surplusByStarBps: [number, number, number, number];
}

function consumeMallCapacityDownward(
  cap: readonly [number, number, number, number],
  used: [number, number, number, number],
  startStarIdx: number,
  amount: number,
): number {
  let rem = amount;
  for (let s = startStarIdx; s >= 0 && rem > 0; s--) {
    const avail = Math.max(0, (cap[s] ?? 0) - (used[s] ?? 0));
    const take = Math.min(rem, avail);
    used[s] = (used[s] ?? 0) + take;
    rem -= take;
  }
  return rem;
}

function consumeMallCapacityUpwardFrom2(
  cap: readonly [number, number, number, number],
  used: [number, number, number, number],
  amount: number,
): number {
  let rem = amount;
  for (let s = 1; s < 4 && rem > 0; s++) {
    const avail = Math.max(0, (cap[s] ?? 0) - (used[s] ?? 0));
    const take = Math.min(rem, avail);
    used[s] = (used[s] ?? 0) + take;
    rem -= take;
  }
  return rem;
}

function computeRawMallDemands(
  state: CitySimState,
  resPopByStar: readonly [number, number, number, number],
  visitors: ExternalVisitorsInput | undefined,
  config: BalanceConfig,
): {
  resDemand: [number, number, number, number];
  longSpend: number;
  shortAndShopperSpend: number;
} {
  const rd = config.demand.residentDemandPerDayBps.mallConsumptionByStar;
  const towerMult = hasStateRewardBuilding(state, 'sightseeing_tower') ? 12_000 : BPS_SCALE;
  const resDemand: [number, number, number, number] = [0, 0, 0, 0];
  for (let s = 0; s < 4; s++) {
    resDemand[s] = mulDivFloor(
      mulDivFloor(atZero(resPopByStar, s), atZero(rd, s), BPS_SCALE),
      towerMult,
      BPS_SCALE,
    );
  }
  const vSpend = config.demand.visitors.dailySpendBps;
  const longSpend = visitors
    ? mulDivFloor(Math.max(0, visitors.visitorsLong), vSpend.longTourist, BPS_SCALE)
    : 0;
  const shortAndShopperSpend = visitors
    ? mulDivFloor(Math.max(0, visitors.visitorsShort), vSpend.shortTourist, BPS_SCALE) +
      mulDivFloor(Math.max(0, visitors.shoppers), vSpend.shopper, BPS_SCALE)
    : 0;
  return { resDemand, longSpend, shortAndShopperSpend };
}

function allocateLongTouristsToMalls(
  cap: readonly [number, number, number, number],
  hospitalityCap4: number,
  used: [number, number, number, number],
  longSpend: number,
): number {
  if (longSpend <= 0) return 0;
  const hospTake = Math.min(longSpend, hospitalityCap4);
  used[3] += hospTake;
  const remAfterHosp = longSpend - hospTake;
  const rest4 = Math.min(remAfterHosp, Math.max(0, cap[3] - used[3]));
  used[3] += rest4;
  const overflow = remAfterHosp - rest4;
  consumeMallCapacityDownward(cap, used, 2, overflow);
  return overflow;
}

function matchLocalMalls(
  state: CitySimState,
  resPopByStar: readonly [number, number, number, number],
  agg: SupplyAggregation,
  visitors: ExternalVisitorsInput | undefined,
  config: BalanceConfig,
): MallMatchOutcome {
  const { resDemand, longSpend, shortAndShopperSpend } = computeRawMallDemands(
    state,
    resPopByStar,
    visitors,
    config,
  );
  const cap = agg.mallCapByStar;
  const used: [number, number, number, number] = [0, 0, 0, 0];
  const tierRawDemand: [number, number, number, number] = [
    resDemand[0],
    resDemand[1] + shortAndShopperSpend,
    resDemand[2],
    resDemand[3] + longSpend,
  ];
  const tierOverflow: [number, number, number, number] = [
    0,
    0,
    0,
    allocateLongTouristsToMalls(cap, agg.hospitalityCap4, used, longSpend),
  ];

  for (let s = 3; s >= 0; s--) {
    const d = atZero(resDemand, s);
    const directTake = Math.min(d, Math.max(0, atZero(cap, s) - atZero(used, s)));
    addTuple4At(used, s, directTake);
    const overflow = d - directTake;
    addTuple4At(tierOverflow, s, overflow);
    if (overflow > 0 && s > 0) consumeMallCapacityDownward(cap, used, s - 1, overflow);
  }
  if (shortAndShopperSpend > 0) {
    tierOverflow[1] += consumeMallCapacityUpwardFrom2(cap, used, shortAndShopperSpend);
  }

  const saleRateByStarBps: [number, number, number, number] = [0, 0, 0, 0];
  const surplusByStarBps: [number, number, number, number] = [0, 0, 0, 0];
  for (let s = 0; s < 4; s++) {
    const c = atZero(cap, s);
    const r = atZero(tierRawDemand, s);
    saleRateByStarBps[s] = c > 0 ? mulDivFloor(atZero(used, s), BPS_SCALE, c) : 0;
    surplusByStarBps[s] = r > 0 ? mulDivFloor(atZero(tierOverflow, s), BPS_SCALE, r) : 0;
  }
  return { saleRateByStarBps, surplusByStarBps };
}

function resolveMallSolidStar(stars: number, rateBps: number, solidThreshold: number): number {
  if (rateBps >= solidThreshold) return stars;
  return stars === 1 && rateBps > 0 ? 1 : 0;
}

function assignSingleBuildingStarAndChannel(
  b: SyncBuilding,
  ctx: {
    commOutcomes: Map<string, CommodityTierOutcome>;
    mallOutcome: MallMatchOutcome;
    channels: CityChannelAvailability;
    solidThreshold: number;
  },
  out: {
    effectiveStarBps: Map<number, number>;
    solidStars: Map<number, number>;
    missingChannels: Map<number, MissingChannelKind>;
  },
): void {
  if (b.type === 'commercial' && isMallCategory(b.category)) {
    const rate = atZero(ctx.mallOutcome.saleRateByStarBps, clampInt(b.stars - 1, 0, 3));
    out.effectiveStarBps.set(b.id, rate * b.stars);
    out.solidStars.set(b.id, resolveMallSolidStar(b.stars, rate, ctx.solidThreshold));
    out.missingChannels.set(b.id, null);
    return;
  }
  const marketKey = getCategoryMarketKey(b.category);
  if (!marketKey) return;
  const res = ctx.commOutcomes.get(formatExportSupplyKey(marketKey, b.stars));
  const solid = res?.solidStars ?? 0;
  out.effectiveStarBps.set(b.id, res?.effectiveTaxStarBps ?? 0);
  out.solidStars.set(b.id, solid);
  out.missingChannels.set(b.id, resolveMissingChannelWithFlags(b, solid, ctx.channels));
}

function assignBuildingStarsAndChannels(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  commOutcomes: Map<string, CommodityTierOutcome>,
  mallOutcome: MallMatchOutcome,
  config: BalanceConfig,
): {
  effectiveStarBps: Map<number, number>;
  solidStars: Map<number, number>;
  missingChannels: Map<number, MissingChannelKind>;
} {
  const out = {
    effectiveStarBps: new Map<number, number>(),
    solidStars: new Map<number, number>(),
    missingChannels: new Map<number, MissingChannelKind>(),
  };
  const ctx = {
    commOutcomes,
    mallOutcome,
    channels: detectCityChannels(state),
    solidThreshold: config.growth.solidStarThresholdBps,
  };
  for (const b of buildings) {
    if (b.type !== 'residential' && isMarketParticipatingBuilding(b)) {
      assignSingleBuildingStarAndChannel(b, ctx, out);
    }
  }
  return out;
}

function accumulateResidentialIncomeStars(
  state: CitySimState,
  envCapByRes: Map<number, number>,
  solidStars: Map<number, number>,
): { starSumByRes: Map<number, number>; empCountByRes: Map<number, number> } {
  const starSumByRes = new Map<number, number>();
  const empCountByRes = new Map<number, number>();
  for (const row of state.jobAssignments) {
    const envCap = envCapByRes.get(row.residentialId);
    if (row.count <= 0 || envCap === undefined) continue;
    const empSolid = Math.max(1, solidStars.get(row.employerId) ?? 1);
    const incStar = clampInt(Math.min(empSolid, envCap), 1, 4);
    starSumByRes.set(
      row.residentialId,
      (starSumByRes.get(row.residentialId) ?? 0) + row.count * incStar,
    );
    empCountByRes.set(row.residentialId, (empCountByRes.get(row.residentialId) ?? 0) + row.count);
  }
  return { starSumByRes, empCountByRes };
}

function computeResidentialHourlyTaxAndIncome(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  ctx: {
    solidStars: Map<number, number>;
    hasMuseum: boolean;
    simNowMs: number;
    config: BalanceConfig;
  },
): number {
  const basePerHour = floorDiv(
    ctx.config.money.resBaseTaxPerPersonStarPerDay,
    ctx.config.time.calendar.gameHoursPerDay,
  );
  const taxMult = ctx.config.money.taxRateMultipliersBps[state.taxByClass.residential];
  const envCapByRes = buildResidentialEnvCapMap(state, buildings, ctx.hasMuseum, ctx.config);
  const { starSumByRes, empCountByRes } = accumulateResidentialIncomeStars(
    state,
    envCapByRes,
    ctx.solidStars,
  );

  let totalTax = 0;
  for (const b of buildings) {
    if (b.type !== 'residential' || !isMarketParticipatingBuilding(b)) continue;
    const rt = ensureBuildingRuntime(state, b);
    const starSum = starSumByRes.get(b.id) ?? 0;
    const empCount = empCountByRes.get(b.id) ?? 0;
    rt.incomeDayRing[0] = empCount > 0 ? floorDiv(starSum * 1_000, empCount) : 1_000;
    const vacScale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, false);
    totalTax += mulDivFloor(
      mulDivFloor(starSum * basePerHour, taxMult, BPS_SCALE),
      vacScale,
      BPS_SCALE,
    );
  }
  return totalTax;
}

function computeSingleNonResTax(
  state: CitySimState,
  b: SyncBuilding,
  ctx: {
    workersByEmp: Map<number, number>;
    dailySupplyByBuilding: Map<number, number>;
    effStarBps: number;
    simNowMs: number;
    config: BalanceConfig;
  },
): number {
  const hours = ctx.config.time.calendar.gameHoursPerDay;
  const mults = ctx.config.money.taxRateMultipliersBps;
  if (b.type === 'agricultural') {
    const agrBase = floorDiv(ctx.config.money.agrBaseTaxPerUnitStarPerDay, hours);
    const raw = mulDivFloor(
      (ctx.dailySupplyByBuilding.get(b.id) ?? 0) * agrBase,
      ctx.effStarBps,
      BPS_SCALE,
    );
    return mulDivFloor(raw, mults[state.taxByClass.agricultural], BPS_SCALE);
  }
  const workers = ctx.workersByEmp.get(b.id) ?? 0;
  const vacScale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, false);
  const baseDay =
    b.type === 'commercial'
      ? ctx.config.money.comBaseTaxPerJobStarPerDay
      : ctx.config.money.indBaseTaxPerJobStarPerDay;
  const raw = mulDivFloor(workers * floorDiv(baseDay, hours), ctx.effStarBps, BPS_SCALE);
  return mulDivFloor(
    mulDivFloor(raw, mults[state.taxByClass[b.type]], BPS_SCALE),
    vacScale,
    BPS_SCALE,
  );
}

function computeNonResidentialHourlyTaxes(
  state: CitySimState,
  buildings: readonly SyncBuilding[],
  ctx: {
    workersByEmp: Map<number, number>;
    dailySupplyByBuilding: Map<number, number>;
    effectiveStarBps: Map<number, number>;
    simNowMs: number;
    config: BalanceConfig;
  },
): { commercial: number; industrial: number; agricultural: number } {
  const out = { commercial: 0, industrial: 0, agricultural: 0 };
  for (const b of buildings) {
    if (b.type === 'residential' || !isMarketParticipatingBuilding(b)) continue;
    const effStarBps = ctx.effectiveStarBps.get(b.id) ?? 0;
    if (effStarBps <= 0) continue;
    out[b.type] += computeSingleNonResTax(state, b, { ...ctx, effStarBps });
  }
  return out;
}

/**
 * 执行一次本城市场供需匹配，刷新 `state.localMarketSnapshot`，并返回本小时四类税收与缺失通道建议。
 */
export function computeLocalMarket(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  externalInput?: LocalMarketExternalInput,
): LocalMarketResult {
  const simNowMs = externalInput?.simNowMs ?? state.simTime * 1_000;
  const buildings = getSortedBuildings(state);
  const workersByEmp = sumAssignedWorkersByEmployer(state);
  const hasAgriTechPark = hasStateRewardBuilding(state, 'agri_tech_park');
  const hasMuseum = hasStateRewardBuilding(state, 'museum');

  const agg = createEmptySupplyAggregation();
  for (const b of buildings) {
    if (b.type !== 'residential' && isMarketParticipatingBuilding(b)) {
      accumulateBuildingSupply(state, b, { workersByEmp, hasAgriTechPark, simNowMs, config }, agg);
    }
  }

  const resPop = aggregateResidentsByIncomeStar(state, buildings, hasMuseum, config);
  const localDemand = computeLocalCommodityDemands(state, resPop, agg.downstreamWorkers, config);
  const commRes = matchAllCommodities(agg, localDemand, externalInput?.regionSaleRates, config);
  const mallRes = matchLocalMalls(state, resPop.byStar, agg, externalInput?.visitors, config);
  const assigned = assignBuildingStarsAndChannels(
    state,
    buildings,
    commRes.outcomes,
    mallRes,
    config,
  );

  const snapshot: LocalMarketSnapshot = {
    exportSupply: commRes.exportSupply,
    unmetDemand: commRes.unmetDemand,
    buildingEffectiveStarBps: assigned.effectiveStarBps,
    buildingSolidStars: assigned.solidStars,
    mallSurplusByStarBps: mallRes.surplusByStarBps,
    categorySaleRateBps: commRes.categorySaleRateBps,
  };
  state.localMarketSnapshot = snapshot;

  const residential = computeResidentialHourlyTaxAndIncome(state, buildings, {
    solidStars: assigned.solidStars,
    hasMuseum,
    simNowMs,
    config,
  });
  const nonRes = computeNonResidentialHourlyTaxes(state, buildings, {
    workersByEmp,
    dailySupplyByBuilding: agg.dailySupplyByBuilding,
    effectiveStarBps: assigned.effectiveStarBps,
    simNowMs,
    config,
  });
  const hourlyTaxByClass: TaxByClass = { residential, ...nonRes };
  return {
    snapshot,
    hourlyTaxByClass,
    totalHourlyTax: residential + nonRes.commercial + nonRes.industrial + nonRes.agricultural,
    missingChannels: assigned.missingChannels,
    dailySupplyByBuilding: agg.dailySupplyByBuilding,
  };
}
