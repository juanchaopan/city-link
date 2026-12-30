/**
 * 本城市场的供需匹配：汇总居民消费和企业供给，从低星到高星卖货、分配商场客流，得出各类各星级的售出率。
 *
 * 严格纯整数与万分比定点数运算；本城需求严格从 1★ 到 4★ 从低星买起，矿产卖剩按 1★ 收购。
 * 热路径全程复用紧凑 TypedArray 与整数桶（7 类商品 × 4 星级），消除 1 万栋楼下的字符串与 Map 分配。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { formatExportSupplyKey } from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  addTuple4At,
  atZero,
  getOrInitDenseRuntime,
  getStateRewardMultiplyBps,
  getVacatingRemainingBps,
  hasAppliedVacatingProgress,
  i32At,
  i8At,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex, JobAssignmentsCache } from './sim-helpers';
import type { CitySimState } from './sim-state';
import type { ExternalTierSaleRates, ExternalVisitorsInput } from './trade-smoothing';

export const MARKET_COMMODITY_KEYS: readonly MarketCommodityKey[] = [
  'agriculture',
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
  'officeService',
];

export interface MarketScratchBuffers {
  envCap: Uint8Array;
  prevStarSum: Int32Array;
  starSum: Int32Array;
  empCount: Int32Array;
  dailySupply: Int32Array;
  prevSolid: Uint8Array;
  newSolid: Uint8Array;
  effStarBps: Int32Array;
}

const MARKET_SCRATCH: MarketScratchBuffers = {
  envCap: new Uint8Array(16_384),
  prevStarSum: new Int32Array(16_384),
  starSum: new Int32Array(16_384),
  empCount: new Int32Array(16_384),
  dailySupply: new Int32Array(16_384),
  prevSolid: new Uint8Array(16_384),
  newSolid: new Uint8Array(16_384),
  effStarBps: new Int32Array(16_384),
};

export const COMM_SUPPLY = new Int32Array(28);
export const COMM_EFF_STAR_BPS = new Int32Array(28);
export const COMM_SOLID_STARS = new Uint8Array(28);
const COMM_LOCAL_DEMAND = new Int32Array(7);

const EXPORT_KEY_TABLE: readonly string[] = (() => {
  const out: string[] = [];
  for (const cat of MARKET_COMMODITY_KEYS) {
    for (let star = 1; star <= 4; star++) {
      out.push(formatExportSupplyKey(cat, star));
    }
  }
  return out;
})();

export function clampStarIdx(stars: number, maxIdx = 3): number {
  const s = stars - 1;
  return s < 0 ? 0 : s > maxIdx ? maxIdx : s;
}

export function isBuildingMarketActive(b: SyncBuilding | undefined): b is SyncBuilding {
  return b !== undefined && b.status !== 'constructing' && b.status !== 'rebuilding';
}

export function acquireMarketScratch(n: number): MarketScratchBuffers {
  if (MARKET_SCRATCH.envCap.length < n) {
    let cap = MARKET_SCRATCH.envCap.length;
    while (cap < n) cap <<= 1;
    MARKET_SCRATCH.envCap = new Uint8Array(cap);
    MARKET_SCRATCH.prevStarSum = new Int32Array(cap);
    MARKET_SCRATCH.starSum = new Int32Array(cap);
    MARKET_SCRATCH.empCount = new Int32Array(cap);
    MARKET_SCRATCH.dailySupply = new Int32Array(cap);
    MARKET_SCRATCH.prevSolid = new Uint8Array(cap);
    MARKET_SCRATCH.newSolid = new Uint8Array(cap);
    MARKET_SCRATCH.effStarBps = new Int32Array(cap);
  }
  return MARKET_SCRATCH;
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

const SUPPLY_RATE_KEYS: readonly (keyof BalanceConfig['demand']['supplyPerWorkerDayBps'])[] = [
  'mineral',
  'buildingMaterial',
  'industrialGood',
  'consumerGood',
  'highTech',
  'businessService',
  'fintech',
];

const SUPPLY_RATE_TABLE = new Int32Array(32);

export function loadSupplyRateTable(config: BalanceConfig): void {
  const src = config.demand.supplyPerWorkerDayBps;
  for (let i = 0; i < SUPPLY_RATE_KEYS.length; i++) {
    const key = SUPPLY_RATE_KEYS[i];
    if (!key) continue;
    const row = src[key];
    const base = (i + 1) << 2;
    SUPPLY_RATE_TABLE[base] = row[0];
    SUPPLY_RATE_TABLE[base + 1] = row[1];
    SUPPLY_RATE_TABLE[base + 2] = row[2];
    SUPPLY_RATE_TABLE[base + 3] = row[3];
  }
}

function lookupSupplyRateBpsFast(category: string, mKeyIdx: number, starIdx: number): number {
  let rowIdx = mKeyIdx;
  if (mKeyIdx === 6) {
    rowIdx = category === 'fintech' ? 7 : category === 'businessService' ? 6 : 0;
  } else if (mKeyIdx < 1 || mKeyIdx > 5) {
    return 0;
  }
  return rowIdx > 0 ? i32At(SUPPLY_RATE_TABLE, (rowIdx << 2) | starIdx) : 0;
}

interface DownstreamWorkers {
  mineralBuyers: number;
  industrialBuyers: number;
  foodFactories: number;
  officeWorkers: number;
  nonOfficeJobs: number;
}

function sumBuildingJobs(b: SyncBuilding): number {
  return b.jobsByStars[0] + b.jobsByStars[1] + b.jobsByStars[2] + b.jobsByStars[3];
}

function resolveEnvStarCapFast(envAvg: number, t2: number, t3: number, t4: number): number {
  if (envAvg >= t4) return 4;
  if (envAvg >= t3) return 3;
  return envAvg >= t2 ? 2 : 1;
}

export function populateResidentialEnvCaps(
  state: CitySimState,
  index: BuildingDenseIndex,
  buf: MarketScratchBuffers,
  hasMuseum: boolean,
  config: BalanceConfig,
): void {
  const all = index.all;
  const runtimes = index.runtimes;
  const envCap = buf.envCap;
  envCap.fill(0, 0, index.count);
  const thresholds = config.growth.environment.envIncomeStarThresholds;
  const relax = hasMuseum ? config.growth.environment.museumEnvThresholdRelax : 0;
  const t2 = thresholds[1] + relax;
  const t3 = thresholds[2] + relax;
  const t4 = thresholds[3] + relax;

  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!isBuildingMarketActive(b)) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    envCap[slot] = resolveEnvStarCapFast(rt.envAvg, t2, t3, t4);
  }
}

function aggregateResPopAllStar1(
  index: BuildingDenseIndex,
  employed: Int32Array,
): {
  byStar: [number, number, number, number];
  totalPop: number;
  prevStarSumMatchesEmployed: boolean;
  envCapsComputed: boolean;
} {
  let totalPop = 0;
  const all = index.all;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!isBuildingMarketActive(b)) continue;
    const r = b.residentsByEdu;
    const pop = r[0] + r[1] + r[2] + r[3];
    const emp = i32At(employed, slot);
    totalPop += emp > pop ? emp : pop;
  }
  return {
    byStar: [totalPop, 0, 0, 0],
    totalPop,
    prevStarSumMatchesEmployed: true,
    envCapsComputed: false,
  };
}

function sumMultiStarJobRows(
  state: CitySimState,
  jobCache: JobAssignmentsCache,
  buf: MarketScratchBuffers,
): [number, number, number, number] {
  const byStar: [number, number, number, number] = [0, 0, 0, 0];
  const prevMap = state.localMarketSnapshot.buildingSolidStars;
  const rowCount = jobCache.rowCount;
  const colRes = jobCache.colResSlot;
  const colEmp = jobCache.colEmpSlot;
  const colEmpId = jobCache.colEmpId;
  const colCnt = jobCache.colCount;
  const envCapArr = buf.envCap;
  const prevSolid = buf.prevSolid;
  const prevStarSum = buf.prevStarSum;

  for (let i = 0; i < rowCount; i++) {
    const resSlot = colRes[i] ?? -1;
    if (resSlot < 0) continue;
    const envCap = u8At(envCapArr, resSlot);
    if (envCap === 0) continue;
    const empSlot = colEmp[i] ?? -1;
    const empSolid =
      empSlot >= 0 ? u8At(prevSolid, empSlot) : Math.max(1, prevMap.get(colEmpId[i] ?? -1) ?? 1);
    const incStar = clampInt(empSolid < envCap ? empSolid : envCap, 1, 4);
    const cnt = i32At(colCnt, i);
    addTuple4At(byStar, incStar - 1, cnt);
    prevStarSum[resSlot] = i32At(prevStarSum, resSlot) + cnt * incStar;
  }
  return byStar;
}

export function aggregateResPopByPrevSolid(
  state: CitySimState,
  index: BuildingDenseIndex,
  jobCache: JobAssignmentsCache,
  buf: MarketScratchBuffers,
  opts: { maxPrevSolid: number; hasMuseum: boolean; config: BalanceConfig },
): {
  byStar: [number, number, number, number];
  totalPop: number;
  prevStarSumMatchesEmployed: boolean;
  envCapsComputed: boolean;
} {
  if (opts.maxPrevSolid <= 1 && !jobCache.hasExternalEmployer) {
    return aggregateResPopAllStar1(index, jobCache.resEmployed);
  }
  populateResidentialEnvCaps(state, index, buf, opts.hasMuseum, opts.config);
  buf.prevStarSum.fill(0, 0, index.count);
  const byStar = sumMultiStarJobRows(state, jobCache, buf);
  let totalPop = byStar[0] + byStar[1] + byStar[2] + byStar[3];
  const all = index.all;
  const employed = jobCache.resEmployed;
  const envCapArr = buf.envCap;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    if (u8At(envCapArr, slot) === 0) continue;
    const b = all[slot];
    if (!b) continue;
    const r = b.residentsByEdu;
    const diff = r[0] + r[1] + r[2] + r[3] - i32At(employed, slot);
    if (diff > 0) {
      byStar[0] += diff;
      totalPop += diff;
    }
  }
  return { byStar, totalPop, prevStarSumMatchesEmployed: false, envCapsComputed: true };
}

function isFoodFactoryFast(stars: number, variant: number): boolean {
  const v = Math.trunc(variant);
  if (stars <= 1) return ((v % 3) + 3) % 3 === 0;
  return ((v % 13) + 13) % 13 < 7;
}

function recordIndustrialDownstream(
  b: SyncBuilding,
  workers: number,
  downstream: DownstreamWorkers,
): void {
  if (b.category === 'buildingMaterial' || b.category === 'industrialGood') {
    downstream.mineralBuyers += workers;
  } else if (b.category === 'consumerGood' || b.category === 'highTech') {
    downstream.industrialBuyers += workers;
    if (b.category === 'consumerGood' && isFoodFactoryFast(b.stars, b.variant)) {
      downstream.foodFactories += workers;
    }
  }
}

interface EmployerSupplyCtx {
  readonly index: BuildingDenseIndex;
  readonly workersArr: Int32Array;
  readonly buf: MarketScratchBuffers;
  readonly hasAgriTechPark: boolean;
  readonly simNowMs: number;
  readonly config: BalanceConfig;
  readonly mallCapByStar: [number, number, number, number];
  readonly downstream: DownstreamWorkers;
}

export function applyVacateScale(
  state: CitySimState,
  b: SyncBuilding,
  raw: number,
  ctx: { simNowMs: number; config: BalanceConfig },
  isAreaBased: boolean,
): number {
  if (b.status !== 'vacating') return raw;
  const scale = getEffectiveVacateScaleBps(state, b, ctx.simNowMs, ctx.config, isAreaBased);
  return Math.trunc((raw * scale) / BPS_SCALE);
}

function accumulateAgriSupply(
  state: CitySimState,
  b: SyncBuilding,
  slot: number,
  ctx: EmployerSupplyCtx,
): void {
  const sup = computeAgriculturalDailySupply(
    state,
    b,
    ctx.hasAgriTechPark,
    ctx.simNowMs,
    ctx.config,
  );
  const idx = clampStarIdx(b.stars, 2);
  COMM_SUPPLY[idx] = i32At(COMM_SUPPLY, idx) + sup;
  ctx.buf.dailySupply[slot] = sup;
  ctx.downstream.nonOfficeJobs += sumBuildingJobs(b);
}

/** 计算单栋农业建筑的日供应量（含农业科技园加成与搬空折减）。 */
export function computeAgriculturalDailySupply(
  state: CitySimState,
  b: SyncBuilding,
  hasAgriTechPark: boolean,
  simNowMs: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const base = config.growth.lowDensityBasePerTile;
  const techMult = hasAgriTechPark ? base.agricultureTechParkOutputMultiplierBps : BPS_SCALE;
  const raw = mulDivFloor(b.width * b.depth * base.agricultureOutputPerDay, techMult, BPS_SCALE);
  return b.status === 'vacating'
    ? applyVacateScale(state, b, raw, { simNowMs, config }, true)
    : raw;
}

function accumulateMallSupply(
  state: CitySimState,
  b: SyncBuilding,
  slot: number,
  ctx: EmployerSupplyCtx,
): number {
  const starIdx = clampStarIdx(b.stars);
  const mult = ctx.config.growth.densityMultipliers[b.density];
  const rawCap =
    b.width * b.depth * mult * ctx.config.growth.lowDensityBasePerTile.mallServiceCapacityPerDay;
  const cap = b.status === 'vacating' ? applyVacateScale(state, b, rawCap, ctx, true) : rawCap;
  ctx.mallCapByStar[starIdx] = (ctx.mallCapByStar[starIdx] ?? 0) + cap;
  ctx.buf.dailySupply[slot] = cap;
  ctx.downstream.nonOfficeJobs += sumBuildingJobs(b);
  return b.category === 'hospitality' && starIdx === 3 ? cap : 0;
}

function accumulateCommoditySupply(
  state: CitySimState,
  b: SyncBuilding,
  slot: number,
  ctx: EmployerSupplyCtx,
): void {
  const mKeyIdx = i8At(ctx.index.marketKeyIdx, slot);
  if (mKeyIdx < 0) return;
  const starIdx = clampStarIdx(b.stars);
  const workers = i32At(ctx.workersArr, slot);
  const rateBps = lookupSupplyRateBpsFast(b.category, mKeyIdx, starIdx);
  const rawSup = Math.trunc((workers * rateBps) / BPS_SCALE);
  const sup = b.status === 'vacating' ? applyVacateScale(state, b, rawSup, ctx, false) : rawSup;
  const bucket = (mKeyIdx << 2) | starIdx;
  COMM_SUPPLY[bucket] = i32At(COMM_SUPPLY, bucket) + sup;
  ctx.buf.dailySupply[slot] = sup;
  if (b.type === 'industrial') {
    recordIndustrialDownstream(b, workers, ctx.downstream);
    ctx.downstream.nonOfficeJobs += sumBuildingJobs(b);
  } else if (u8At(ctx.index.isOffice, slot) !== 0) {
    ctx.downstream.officeWorkers += workers;
  }
}

export function aggregateAllEmployerSupply(
  state: CitySimState,
  index: BuildingDenseIndex,
  workersArr: Int32Array,
  buf: MarketScratchBuffers,
  opts: { hasAgriTechPark: boolean; simNowMs: number; config: BalanceConfig },
): {
  mallCapByStar: [number, number, number, number];
  hospitalityCap4: number;
  downstream: DownstreamWorkers;
} {
  COMM_SUPPLY.fill(0);
  const mallCapByStar: [number, number, number, number] = [0, 0, 0, 0];
  const downstream: DownstreamWorkers = {
    mineralBuyers: 0,
    industrialBuyers: 0,
    foodFactories: 0,
    officeWorkers: 0,
    nonOfficeJobs: 0,
  };
  let hospitalityCap4 = 0;
  const ctx: EmployerSupplyCtx = {
    index,
    workersArr,
    buf,
    hasAgriTechPark: opts.hasAgriTechPark,
    simNowMs: opts.simNowMs,
    config: opts.config,
    mallCapByStar,
    downstream,
  };
  const all = index.all;
  const empSlots = index.employerSlots;
  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    if (!isBuildingMarketActive(b)) continue;
    if (b.type === 'agricultural') accumulateAgriSupply(state, b, slot, ctx);
    else if (b.type === 'commercial' && u8At(index.isMall, slot) !== 0) {
      hospitalityCap4 += accumulateMallSupply(state, b, slot, ctx);
    } else accumulateCommoditySupply(state, b, slot, ctx);
  }
  return { mallCapByStar, hospitalityCap4, downstream };
}

export function computeLocalCommodityDemandsFlat(
  state: CitySimState,
  resPopByStar: readonly [number, number, number, number],
  totalPop: number,
  downstream: DownstreamWorkers,
  config: BalanceConfig,
): void {
  const d = config.demand;
  const rd = d.residentDemandPerDayBps;
  const fm = d.factoryMaterialConsumptionPerJobBps;

  let consumerGood = 0;
  let highTech = 0;
  for (let s = 0; s < 4; s++) {
    const pop = atZero(resPopByStar, s);
    consumerGood += mulDivFloor(pop, atZero(rd.consumerGoodByStar, s), BPS_SCALE);
    highTech += mulDivFloor(pop, atZero(rd.highTechByStar, s), BPS_SCALE);
  }
  highTech += mulDivFloor(downstream.officeWorkers, d.officeHighTechDemandPerJobBps, BPS_SCALE);

  const agriculture =
    mulDivFloor(totalPop, rd.agricultureAllStars, BPS_SCALE) +
    mulDivFloor(downstream.foodFactories, fm.agriculture, BPS_SCALE);

  const totalSpend =
    Math.max(0, state.recentBuildSpend[0]) +
    Math.max(0, state.recentBuildSpend[1]) +
    Math.max(0, state.recentBuildSpend[2]);
  const buildingMaterial =
    floorDiv(totalSpend, d.buildingMaterialSpendUnitPrice) +
    mulDivFloor(totalPop, rd.buildingMaterialPerResident, BPS_SCALE);

  let officeService = mulDivFloor(
    downstream.nonOfficeJobs,
    d.officeServiceDemandPerNonOfficeJobBps,
    BPS_SCALE,
  );
  const towerMult = getStateRewardMultiplyBps(state, 'com_office_demand', config);
  if (towerMult !== BPS_SCALE) {
    officeService = mulDivFloor(officeService, towerMult, BPS_SCALE);
  }

  COMM_LOCAL_DEMAND[0] = agriculture;
  COMM_LOCAL_DEMAND[1] = mulDivFloor(downstream.mineralBuyers, fm.mineral, BPS_SCALE);
  COMM_LOCAL_DEMAND[2] = buildingMaterial;
  COMM_LOCAL_DEMAND[3] = mulDivFloor(downstream.industrialBuyers, fm.industrialGood, BPS_SCALE);
  COMM_LOCAL_DEMAND[4] = consumerGood;
  COMM_LOCAL_DEMAND[5] = highTech;
  COMM_LOCAL_DEMAND[6] = officeService;
}

function computeHighestSolidStar(
  star: number,
  tiers: readonly [number, number, number, number],
  threshold: number,
): number {
  if (star >= 4 && tiers[3] >= threshold) return 4;
  if (star >= 3 && tiers[2] >= threshold) return 3;
  if (star >= 2 && tiers[1] >= threshold) return 2;
  return tiers[0] > 0 ? 1 : 0;
}

function takeExternalTierShare(
  exportRem: number,
  rem: number,
  allowed: boolean,
  rateBps: number | undefined,
): number {
  if (!allowed || rem <= 0 || exportRem <= 0) return 0;
  const share = mulDivFloor(exportRem, clampInt(rateBps ?? 0, 0, BPS_SCALE), BPS_SCALE);
  return share < rem ? share : rem;
}

export function resolveCommodityStarOutcomeFlat(
  catIdx: number,
  star: number,
  localSaleBps: number,
  ext: ExternalTierSaleRates | undefined,
  config: BalanceConfig,
): number {
  let tier1 = localSaleBps;
  const exportRem = BPS_SCALE - tier1;
  let rem = exportRem;
  const tier2 = takeExternalTierShare(exportRem, rem, star >= 2, ext?.regionalBps);
  rem -= tier2;
  const tier3 = takeExternalTierShare(exportRem, rem, star >= 3, ext?.nationalBps);
  rem -= tier3;
  const tier4 = takeExternalTierShare(exportRem, rem, star >= 4, ext?.foreignBps);
  rem -= tier4;

  if (catIdx === 1 && rem > 0) {
    tier1 += mulDivFloor(rem, config.money.mineralFloorBuyoutBps, BPS_SCALE);
  }
  const bucket = (catIdx << 2) | (star - 1);
  COMM_EFF_STAR_BPS[bucket] = tier1 + tier2 * 2 + tier3 * 3 + tier4 * 4;
  COMM_SOLID_STARS[bucket] = computeHighestSolidStar(
    star,
    [tier1, tier2, tier3, tier4],
    config.growth.solidStarThresholdBps,
  );
  return clampInt(tier1 + tier2 + tier3 + tier4, 0, BPS_SCALE);
}

function matchSingleCommodity(
  catIdx: number,
  cat: MarketCommodityKey,
  regionSaleRates: Readonly<Record<string, ExternalTierSaleRates>> | undefined,
  out: {
    exportSupply: Record<string, number>;
    unmetDemand: Record<string, number>;
    categorySaleRateBps: Record<string, number>;
  },
  config: BalanceConfig,
): void {
  let remDemand = i32At(COMM_LOCAL_DEMAND, catIdx);
  let totalCatSup = 0;
  let weightedSoldSum = 0;
  const maxStar = catIdx === 0 ? 3 : 4;
  for (let star = 1; star <= maxStar; star++) {
    const bucket = (catIdx << 2) | (star - 1);
    const sup = i32At(COMM_SUPPLY, bucket);
    const localSold = sup < remDemand ? sup : remDemand;
    remDemand -= localSold;
    const leftover = sup - localSold;
    const key = EXPORT_KEY_TABLE[bucket] ?? formatExportSupplyKey(cat, star);
    if (leftover > 0) out.exportSupply[key] = leftover;
    const localSaleBps = sup > 0 ? mulDivFloor(localSold, BPS_SCALE, sup) : 0;
    const totalSoldBps = resolveCommodityStarOutcomeFlat(
      catIdx,
      star,
      localSaleBps,
      regionSaleRates?.[key],
      config,
    );
    totalCatSup += sup;
    weightedSoldSum += sup * totalSoldBps;
  }
  out.unmetDemand[cat] = remDemand;
  if (totalCatSup > 0) out.categorySaleRateBps[cat] = floorDiv(weightedSoldSum, totalCatSup);
}

export function matchAllCommoditiesFlat(
  regionSaleRates: Readonly<Record<string, ExternalTierSaleRates>> | undefined,
  config: BalanceConfig,
): {
  exportSupply: Record<string, number>;
  unmetDemand: Record<string, number>;
  categorySaleRateBps: Record<string, number>;
} {
  const out = {
    exportSupply: {} as Record<string, number>,
    unmetDemand: {} as Record<string, number>,
    categorySaleRateBps: {} as Record<string, number>,
  };
  for (let catIdx = 0; catIdx < 7; catIdx++) {
    const cat = MARKET_COMMODITY_KEYS[catIdx];
    if (cat) matchSingleCommodity(catIdx, cat, regionSaleRates, out, config);
  }
  return out;
}

export interface MallMatchOutcome {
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
    const avail = Math.max(0, atZero(cap, s) - atZero(used, s));
    const take = Math.min(rem, avail);
    used[s] = atZero(used, s) + take;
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
    const avail = Math.max(0, atZero(cap, s) - atZero(used, s));
    const take = Math.min(rem, avail);
    used[s] = atZero(used, s) + take;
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
  const towerMult = getStateRewardMultiplyBps(state, 'com_office_demand', config);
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

export function matchLocalMalls(
  state: CitySimState,
  resPopByStar: readonly [number, number, number, number],
  mallSupply: {
    readonly mallCapByStar: readonly [number, number, number, number];
    readonly hospitalityCap4: number;
  },
  visitors: ExternalVisitorsInput | undefined,
  config: BalanceConfig,
): MallMatchOutcome {
  const { mallCapByStar, hospitalityCap4 } = mallSupply;
  const { resDemand, longSpend, shortAndShopperSpend } = computeRawMallDemands(
    state,
    resPopByStar,
    visitors,
    config,
  );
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
    allocateLongTouristsToMalls(mallCapByStar, hospitalityCap4, used, longSpend),
  ];

  for (let s = 3; s >= 0; s--) {
    const d = atZero(resDemand, s);
    const directTake = Math.min(d, Math.max(0, atZero(mallCapByStar, s) - atZero(used, s)));
    addTuple4At(used, s, directTake);
    const overflow = d - directTake;
    addTuple4At(tierOverflow, s, overflow);
    if (overflow > 0 && s > 0) consumeMallCapacityDownward(mallCapByStar, used, s - 1, overflow);
  }
  if (shortAndShopperSpend > 0) {
    tierOverflow[1] += consumeMallCapacityUpwardFrom2(mallCapByStar, used, shortAndShopperSpend);
  }

  const saleRateByStarBps: [number, number, number, number] = [0, 0, 0, 0];
  const surplusByStarBps: [number, number, number, number] = [0, 0, 0, 0];
  for (let s = 0; s < 4; s++) {
    const c = atZero(mallCapByStar, s);
    const r = atZero(tierRawDemand, s);
    saleRateByStarBps[s] = c > 0 ? mulDivFloor(atZero(used, s), BPS_SCALE, c) : 0;
    surplusByStarBps[s] = r > 0 ? mulDivFloor(atZero(tierOverflow, s), BPS_SCALE, r) : 0;
  }
  return { saleRateByStarBps, surplusByStarBps };
}
