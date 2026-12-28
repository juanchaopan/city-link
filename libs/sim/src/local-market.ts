/**
 * 本城市场供需匹配、计税星级/实心星判定、缺失通道建议、对外出口摘要与每小时四类税收计算。
 *
 * 严格纯整数与万分比定点数运算；本城需求严格从 1★ 到 4★ 从低星买起，矿产卖剩按 1★ 收购。
 * 热路径全程复用紧凑 TypedArray 与整数桶（7 类商品 × 4 星级），消除 1 万栋楼下的字符串与 Map 分配。
 */

import type { SyncBuilding, TaxByClass } from '@city-link/protocol';
import {
  formatExportSupplyKey,
  getCategoryMarketKey,
  isMallCategory,
  isOfficeCategory,
} from './building-catalog';
import type { MarketCommodityKey } from './building-catalog';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import {
  addTuple4At,
  atZero,
  getBuildingDenseIndex,
  getJobAssignmentsCache,
  getOrInitDenseRuntime,
  getStateRewardMultiplyBps,
  getVacatingRemainingBps,
  hasAppliedVacatingProgress,
  hasStateRewardBuilding,
  i32At,
  i8At,
  lookupBuildingDenseSlot,
  u8At,
} from './sim-helpers';
import type { BuildingDenseIndex, JobAssignmentsCache } from './sim-helpers';
import type { CitySimState, LocalMarketSnapshot, RoadGraph } from './sim-state';
import { isObjectOperational } from './sync-costs';
import {
  computeSmoothedExternalSaleRates,
  getDeliveredVisitors,
  hasDeliveredTradeRates,
} from './trade-smoothing';
import type { ExternalTierSaleRates, ExternalVisitorsInput } from './trade-smoothing';

export type { ExternalTierSaleRates, ExternalVisitorsInput };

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

/** 整点管道内部精简市场结算输出（跳过无人消费的逐楼 Map 构建）。 */
export interface HourlyLocalMarketTaxSummary {
  readonly snapshot: LocalMarketSnapshot;
  readonly hourlyTaxByClass: TaxByClass;
  readonly totalHourlyTax: number;
}

/** 城市当前已连通并生效的对外货运/航空通道可用性。 */
export interface CityChannelAvailability {
  readonly hasRiverPort: boolean;
  readonly hasRail: boolean;
  readonly hasDomesticAirport: boolean;
  readonly hasIntlAirport: boolean;
  readonly hasIntlPort: boolean;
}

interface MarketScratchBuffers {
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

const COMM_SUPPLY = new Int32Array(28);
const COMM_EFF_STAR_BPS = new Int32Array(28);
const COMM_SOLID_STARS = new Uint8Array(28);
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

function clampStarIdx(stars: number, maxIdx = 3): number {
  const s = stars - 1;
  return s < 0 ? 0 : s > maxIdx ? maxIdx : s;
}

function isBuildingMarketActive(b: SyncBuilding | undefined): b is SyncBuilding {
  return b !== undefined && b.status !== 'constructing' && b.status !== 'rebuilding';
}

function acquireMarketScratch(n: number): MarketScratchBuffers {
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

let marketScratchGeneration = 0;

interface MarketSyncCache {
  snapshotRef: LocalMarketSnapshot | null;
  buildingsVersion: number;
  metaVersion: number;
  count: number;
  mapSize: number;
  maxSyncedSolid: number;
  syncedEff: Int32Array;
  syncedSolid: Uint8Array;
  syncedActive: Uint8Array;
}

const MARKET_SYNC_CACHE = new WeakMap<CitySimState, MarketSyncCache>();

function getOrCreateMarketSyncCache(state: CitySimState): MarketSyncCache {
  let cache = MARKET_SYNC_CACHE.get(state);
  if (!cache) {
    cache = {
      snapshotRef: null,
      buildingsVersion: -1,
      metaVersion: -1,
      count: 0,
      mapSize: 0,
      maxSyncedSolid: 1,
      syncedEff: new Int32Array(0),
      syncedSolid: new Uint8Array(0),
      syncedActive: new Uint8Array(0),
    };
    MARKET_SYNC_CACHE.set(state, cache);
  }
  return cache;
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

/** 扫描城市已生效的铁路、河港与机场设施，返回对外通道可用性汇总。 */
export function detectCityChannels(state: CitySimState): CityChannelAvailability {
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

const DOMESTIC_AIRPORT_MARKET_KEYS: ReadonlySet<MarketCommodityKey> = new Set([
  'highTech',
  'consumerGood',
  'officeService',
]);

function missingChannelForStar3(b: SyncBuilding, ch: CityChannelAvailability): MissingChannelKind {
  const marketKey = getCategoryMarketKey(b.category);
  if (marketKey !== null && DOMESTIC_AIRPORT_MARKET_KEYS.has(marketKey)) {
    return ch.hasDomesticAirport ? 'neighbor' : 'airport';
  }
  return ch.hasIntlAirport ? 'neighbor' : 'internationalAirport';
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
  if (targetStar === 3) return missingChannelForStar3(b, ch);
  return 'neighbor';
}

/** 判定单栋有空心星的建筑按“码头 → 铁路 → 飞机”顺序的首缺外部通道建议。 */
export function getBuildingMissingChannel(
  state: CitySimState,
  building: SyncBuilding,
  solidStars: number,
  channels?: CityChannelAvailability,
): MissingChannelKind {
  return resolveMissingChannelWithFlags(
    building,
    solidStars,
    channels ?? detectCityChannels(state),
  );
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

function loadSupplyRateTable(config: BalanceConfig): void {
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

function loadPrevSolidFromSyncCache(
  index: BuildingDenseIndex,
  prevSolid: Uint8Array,
  cache: MarketSyncCache,
): number {
  if (cache.maxSyncedSolid <= 1) return 1;
  prevSolid.fill(1, 0, index.count);
  let maxSolid = 1;
  const syncedSolid = cache.syncedSolid;
  const empSlots = index.employerSlots;
  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const s = u8At(syncedSolid, slot);
    const eff = s > 1 ? s : 1;
    prevSolid[slot] = eff;
    if (eff > maxSolid) maxSolid = eff;
  }
  return maxSolid;
}

function loadPrevSolidFromSnapshotMap(
  prevMap: Map<number, number>,
  index: BuildingDenseIndex,
  prevSolid: Uint8Array,
): number {
  if (prevMap.size === 0) return 1;
  prevSolid.fill(1, 0, index.count);
  let maxSolid = 1;
  for (const [bId, solid] of prevMap) {
    const slot = lookupBuildingDenseSlot(index, bId);
    if (slot < 0) continue;
    const eff = solid > 1 ? solid : 1;
    prevSolid[slot] = eff;
    if (eff > maxSolid) maxSolid = eff;
  }
  return maxSolid;
}

function loadPrevSolidIntoScratch(
  state: CitySimState,
  index: BuildingDenseIndex,
  buf: MarketScratchBuffers,
  canUseSyncCache: boolean,
  cache: MarketSyncCache,
): number {
  if (canUseSyncCache) return loadPrevSolidFromSyncCache(index, buf.prevSolid, cache);
  return loadPrevSolidFromSnapshotMap(
    state.localMarketSnapshot.buildingSolidStars,
    index,
    buf.prevSolid,
  );
}

function resolveEnvStarCapFast(envAvg: number, t2: number, t3: number, t4: number): number {
  if (envAvg >= t4) return 4;
  if (envAvg >= t3) return 3;
  return envAvg >= t2 ? 2 : 1;
}

function populateResidentialEnvCaps(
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

function aggregateResPopByPrevSolid(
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

function applyVacateScale(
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

function aggregateAllEmployerSupply(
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

function computeLocalCommodityDemandsFlat(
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

function resolveCommodityStarOutcomeFlat(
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

function matchAllCommoditiesFlat(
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

function matchLocalMalls(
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

function resolveMallSolidStar(stars: number, rateBps: number, solidThreshold: number): number {
  if (rateBps >= solidThreshold) return stars;
  return stars === 1 && rateBps > 0 ? 1 : 0;
}

interface NonResAssignContext {
  readonly index: BuildingDenseIndex;
  readonly workersArr: Int32Array;
  readonly buf: MarketScratchBuffers;
  readonly mallOutcome: MallMatchOutcome;
  readonly solidThreshold: number;
  readonly maxPrevSolid: number;
  readonly simNowMs: number;
  readonly config: BalanceConfig;
  readonly canCheckSyncUnchanged: boolean;
  readonly cache: MarketSyncCache;
}

/** 非住宅单栋建筑小时计税共享参数。 */
export interface NonResTaxParams {
  readonly agrBase: number;
  readonly comBase: number;
  readonly indBase: number;
  readonly agrTaxMult: number;
  readonly comTaxMult: number;
  readonly indTaxMult: number;
}

/** 计算单栋非住宅建筑的小时税收（农业按日供应、商工按在岗人数，含搬空折减语义）。 */
export function computeNonResBuildingHourlyTax(
  state: CitySimState,
  b: SyncBuilding,
  effStarBps: number,
  quantity: number,
  ctx: {
    readonly taxParams: NonResTaxParams;
    readonly simNowMs: number;
    readonly config: BalanceConfig;
  },
): number {
  if (effStarBps <= 0 || quantity <= 0) return 0;
  const p = ctx.taxParams;
  if (b.type === 'agricultural') {
    const raw = mulDivFloor(quantity * p.agrBase, effStarBps, BPS_SCALE);
    return mulDivFloor(raw, p.agrTaxMult, BPS_SCALE);
  }
  const baseHour = b.type === 'commercial' ? p.comBase : p.indBase;
  const taxMult = b.type === 'commercial' ? p.comTaxMult : p.indTaxMult;
  const raw = mulDivFloor(quantity * baseHour, effStarBps, BPS_SCALE);
  const tax = mulDivFloor(raw, taxMult, BPS_SCALE);
  return b.status === 'vacating' ? applyVacateScale(state, b, tax, ctx, false) : tax;
}

/** 计算单栋住宅建筑的小时税收（按在岗住户收入星级总和与住宅税档，含搬空折减语义）。 */
export function computeResidentialBuildingHourlyTax(
  state: CitySimState,
  b: SyncBuilding,
  starSum: number,
  ctx: {
    readonly basePerHour: number;
    readonly taxMult: number;
    readonly simNowMs: number;
    readonly config: BalanceConfig;
  },
): number {
  if (starSum <= 0) return 0;
  const taxed = mulDivFloor(starSum * ctx.basePerHour, ctx.taxMult, BPS_SCALE);
  return b.status === 'vacating' ? applyVacateScale(state, b, taxed, ctx, false) : taxed;
}

function computeEmployerTaxAmount(
  state: CitySimState,
  b: SyncBuilding,
  slot: number,
  effStarBps: number,
  ctx: {
    workersArr: Int32Array;
    dailySupplyArr: Int32Array;
    taxParams: NonResTaxParams;
    simNowMs: number;
    config: BalanceConfig;
  },
): number {
  const quantity =
    b.type === 'agricultural' ? i32At(ctx.dailySupplyArr, slot) : i32At(ctx.workersArr, slot);
  return computeNonResBuildingHourlyTax(state, b, effStarBps, quantity, ctx);
}

function writeSingleEmployerStarOutcome(
  b: SyncBuilding,
  slot: number,
  ctx: NonResAssignContext,
): boolean {
  const starIdx = clampStarIdx(b.stars);
  if (b.type === 'commercial' && u8At(ctx.index.isMall, slot) !== 0) {
    const rate = ctx.mallOutcome.saleRateByStarBps[starIdx] ?? 0;
    ctx.buf.effStarBps[slot] = rate * b.stars;
    ctx.buf.newSolid[slot] = resolveMallSolidStar(b.stars, rate, ctx.solidThreshold);
    return true;
  }
  const mKeyIdx = i8At(ctx.index.marketKeyIdx, slot);
  if (mKeyIdx < 0) return false;
  const bucket = (mKeyIdx << 2) | starIdx;
  ctx.buf.effStarBps[slot] = i32At(COMM_EFF_STAR_BPS, bucket);
  ctx.buf.newSolid[slot] = u8At(COMM_SOLID_STARS, bucket);
  return true;
}

function isEmployerSyncEntryDirty(
  cache: MarketSyncCache,
  slot: number,
  effStarBps: number,
  solid: number,
): boolean {
  return (
    u8At(cache.syncedActive, slot) === 0 ||
    i32At(cache.syncedEff, slot) !== effStarBps ||
    u8At(cache.syncedSolid, slot) !== solid
  );
}

/** 构造非住宅三类税的小时基准额与当前税档倍率参数。 */
export function buildNonResTaxParams(state: CitySimState, config: BalanceConfig): NonResTaxParams {
  const hours = config.time.calendar.gameHoursPerDay;
  const mults = config.money.taxRateMultipliersBps;
  return {
    agrBase: floorDiv(config.money.agrBaseTaxPerUnitStarPerDay, hours),
    comBase: floorDiv(config.money.comBaseTaxPerJobStarPerDay, hours),
    indBase: floorDiv(config.money.indBaseTaxPerJobStarPerDay, hours),
    agrTaxMult: mults[state.taxByClass.agricultural],
    comTaxMult: mults[state.taxByClass.commercial],
    indTaxMult: mults[state.taxByClass.industrial],
  };
}

interface NonResTaxAccum {
  commercial: number;
  industrial: number;
  agricultural: number;
  solidChanged: boolean;
  maxNewSolid: number;
  mapsDirty: boolean;
}

function accumulateNonResTaxByType(
  bType: SyncBuilding['type'],
  tax: number,
  acc: NonResTaxAccum,
): void {
  if (bType === 'commercial') acc.commercial += tax;
  else if (bType === 'industrial') acc.industrial += tax;
  else if (bType === 'agricultural') acc.agricultural += tax;
}

function recordEmployerSolidAndDirty(
  slot: number,
  effStarBps: number,
  solid: number,
  ctx: NonResAssignContext,
  acc: NonResTaxAccum,
): void {
  const effSolid = solid > 1 ? solid : 1;
  if (effSolid > acc.maxNewSolid) acc.maxNewSolid = effSolid;
  const prevS = ctx.maxPrevSolid <= 1 ? 1 : u8At(ctx.buf.prevSolid, slot);
  if (effSolid !== prevS) acc.solidChanged = true;
  if (!acc.mapsDirty && isEmployerSyncEntryDirty(ctx.cache, slot, effStarBps, solid)) {
    acc.mapsDirty = true;
  }
}

function markInactiveEmployerDirty(
  state: CitySimState,
  buildingId: number,
  slot: number,
  ctx: NonResAssignContext,
  acc: NonResTaxAccum,
): void {
  if (!acc.mapsDirty && u8At(ctx.cache.syncedActive, slot) !== 0) acc.mapsDirty = true;
  const hadPrevSolid = ctx.canCheckSyncUnchanged
    ? u8At(ctx.cache.syncedActive, slot) !== 0 && u8At(ctx.cache.syncedSolid, slot) !== 0
    : (state.localMarketSnapshot.buildingSolidStars.get(buildingId) ?? 0) !== 0;
  if (hadPrevSolid) acc.solidChanged = true;
}

function assignNonResStarsAndComputeTaxes(
  state: CitySimState,
  ctx: NonResAssignContext,
): NonResTaxAccum {
  const { index, buf } = ctx;
  buf.newSolid.fill(0, 0, index.count);
  const taxCtx = {
    workersArr: ctx.workersArr,
    dailySupplyArr: buf.dailySupply,
    taxParams: buildNonResTaxParams(state, ctx.config),
    simNowMs: ctx.simNowMs,
    config: ctx.config,
  };
  const acc: NonResTaxAccum = {
    commercial: 0,
    industrial: 0,
    agricultural: 0,
    solidChanged: false,
    maxNewSolid: 1,
    mapsDirty: !ctx.canCheckSyncUnchanged,
  };
  const all = index.all;
  const empSlots = index.employerSlots;

  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    if (!b) continue;
    if (b.status === 'constructing' || b.status === 'rebuilding') {
      markInactiveEmployerDirty(state, b.id, slot, ctx, acc);
      continue;
    }
    if (!writeSingleEmployerStarOutcome(b, slot, ctx)) continue;
    const effStarBps = i32At(buf.effStarBps, slot);
    const solid = u8At(buf.newSolid, slot);
    recordEmployerSolidAndDirty(slot, effStarBps, solid, ctx, acc);
    accumulateNonResTaxByType(
      b.type,
      computeEmployerTaxAmount(state, b, slot, effStarBps, taxCtx),
      acc,
    );
  }
  return acc;
}

function prepareSyncCacheBuffers(
  index: BuildingDenseIndex,
  effMap: Map<number, number>,
  solidMap: Map<number, number>,
  cache: MarketSyncCache,
): boolean {
  const fullRebuild =
    cache.buildingsVersion !== index.version ||
    cache.metaVersion !== index.metaVersion ||
    cache.count !== index.count ||
    cache.mapSize !== solidMap.size;
  if (!fullRebuild) return false;
  effMap.clear();
  solidMap.clear();
  if (cache.syncedEff.length < index.count) {
    cache.syncedEff = new Int32Array(index.count);
    cache.syncedSolid = new Uint8Array(index.count);
    cache.syncedActive = new Uint8Array(index.count);
  } else {
    cache.syncedActive.fill(0, 0, index.count);
  }
  return true;
}

function isEmployerSlotTrackedInMarket(
  index: BuildingDenseIndex,
  b: SyncBuilding,
  slot: number,
): boolean {
  if (b.status === 'constructing' || b.status === 'rebuilding') return false;
  return (
    (b.type === 'commercial' && u8At(index.isMall, slot) !== 0) ||
    i8At(index.marketKeyIdx, slot) >= 0
  );
}

function syncSingleTrackedSlotToMaps(
  bId: number,
  slot: number,
  fullRebuild: boolean,
  buf: MarketScratchBuffers,
  maps: { effMap: Map<number, number>; solidMap: Map<number, number>; cache: MarketSyncCache },
): number {
  const eff = i32At(buf.effStarBps, slot);
  const sol = u8At(buf.newSolid, slot);
  const wasActive = u8At(maps.cache.syncedActive, slot);
  if (fullRebuild || wasActive === 0 || i32At(maps.cache.syncedEff, slot) !== eff) {
    maps.effMap.set(bId, eff);
    maps.cache.syncedEff[slot] = eff;
  }
  if (fullRebuild || wasActive === 0 || u8At(maps.cache.syncedSolid, slot) !== sol) {
    maps.solidMap.set(bId, sol);
    maps.cache.syncedSolid[slot] = sol;
  }
  maps.cache.syncedActive[slot] = 1;
  return sol;
}

function syncSnapshotMapsInPlace(
  index: BuildingDenseIndex,
  buf: MarketScratchBuffers,
  effMap: Map<number, number>,
  solidMap: Map<number, number>,
  cache: MarketSyncCache,
): void {
  const fullRebuild = prepareSyncCacheBuffers(index, effMap, solidMap, cache);
  const all = index.all;
  const empSlots = index.employerSlots;
  const maps = { effMap, solidMap, cache };
  let maxSol = 1;
  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    if (!b) continue;
    if (!isEmployerSlotTrackedInMarket(index, b, slot)) {
      if (!fullRebuild && u8At(cache.syncedActive, slot) !== 0) {
        effMap.delete(b.id);
        solidMap.delete(b.id);
        cache.syncedActive[slot] = 0;
      }
      continue;
    }
    const sol = syncSingleTrackedSlotToMaps(b.id, slot, fullRebuild, buf, maps);
    if (sol > maxSol) maxSol = sol;
  }
  cache.buildingsVersion = index.version;
  cache.metaVersion = index.metaVersion;
  cache.count = index.count;
  cache.mapSize = solidMap.size;
  cache.maxSyncedSolid = maxSol;
}

function buildFreshPerBuildingMaps(
  state: CitySimState,
  index: BuildingDenseIndex,
  buf: MarketScratchBuffers,
): {
  effectiveStarBps: Map<number, number>;
  solidStars: Map<number, number>;
  missingChannels: Map<number, MissingChannelKind>;
  dailySupplyByBuilding: Map<number, number>;
} {
  const effectiveStarBps = new Map<number, number>();
  const solidStars = new Map<number, number>();
  const missingChannels = new Map<number, MissingChannelKind>();
  const dailySupplyByBuilding = new Map<number, number>();
  const channels = detectCityChannels(state);
  const all = index.all;
  const empSlots = index.employerSlots;

  for (let i = 0; i < empSlots.length; i++) {
    const slot = i32At(empSlots, i);
    const b = all[slot];
    if (!b || !isEmployerSlotTrackedInMarket(index, b, slot)) continue;
    const isMall = b.type === 'commercial' && u8At(index.isMall, slot) !== 0;
    const eff = i32At(buf.effStarBps, slot);
    const sol = u8At(buf.newSolid, slot);
    effectiveStarBps.set(b.id, eff);
    solidStars.set(b.id, sol);
    dailySupplyByBuilding.set(b.id, i32At(buf.dailySupply, slot));
    missingChannels.set(b.id, isMall ? null : resolveMissingChannelWithFlags(b, sol, channels));
  }
  return { effectiveStarBps, solidStars, missingChannels, dailySupplyByBuilding };
}

function accumulateResidentialIncomeSecondPass(
  index: BuildingDenseIndex,
  jobCache: JobAssignmentsCache,
  buf: MarketScratchBuffers,
): void {
  buf.starSum.fill(0, 0, index.count);
  buf.empCount.fill(0, 0, index.count);
  const rowCount = jobCache.rowCount;
  const colRes = jobCache.colResSlot;
  const colEmp = jobCache.colEmpSlot;
  const colCnt = jobCache.colCount;
  const envCapArr = buf.envCap;
  const newSolidArr = buf.newSolid;
  const starSum = buf.starSum;
  const empCount = buf.empCount;

  for (let i = 0; i < rowCount; i++) {
    const resSlot = colRes[i] ?? -1;
    if (resSlot < 0) continue;
    const envCap = u8At(envCapArr, resSlot);
    if (envCap === 0) continue;
    const empSlot = colEmp[i] ?? -1;
    const rawSolid = empSlot >= 0 ? u8At(newSolidArr, empSlot) : 1;
    const empSolid = rawSolid > 1 ? rawSolid : 1;
    const incStar = clampInt(empSolid < envCap ? empSolid : envCap, 1, 4);
    const cnt = i32At(colCnt, i);
    starSum[resSlot] = i32At(starSum, resSlot) + cnt * incStar;
    empCount[resSlot] = i32At(empCount, resSlot) + cnt;
  }
}

interface ResTaxOpts {
  readonly allStar1: boolean;
  readonly reuseFirstPass: boolean;
  readonly prevStarSumMatchesEmployed: boolean;
  readonly envCapsComputed: boolean;
  readonly hasMuseum: boolean;
  readonly simNowMs: number;
  readonly config: BalanceConfig;
}

function resolveResTaxArrays(
  state: CitySimState,
  index: BuildingDenseIndex,
  jobCache: JobAssignmentsCache,
  buf: MarketScratchBuffers,
  opts: ResTaxOpts,
): { starSumArr: Int32Array; empCountArr: Int32Array } {
  if (opts.allStar1) {
    return { starSumArr: jobCache.resEmployed, empCountArr: jobCache.resEmployed };
  }
  if (opts.reuseFirstPass) {
    return {
      starSumArr: opts.prevStarSumMatchesEmployed ? jobCache.resEmployed : buf.prevStarSum,
      empCountArr: jobCache.resEmployed,
    };
  }
  if (!opts.envCapsComputed) {
    populateResidentialEnvCaps(state, index, buf, opts.hasMuseum, opts.config);
  }
  accumulateResidentialIncomeSecondPass(index, jobCache, buf);
  return { starSumArr: buf.starSum, empCountArr: buf.empCount };
}

function computeResidentialHourlyTaxFast(
  state: CitySimState,
  index: BuildingDenseIndex,
  jobCache: JobAssignmentsCache,
  buf: MarketScratchBuffers,
  opts: ResTaxOpts,
): number {
  const resTaxCtx = {
    basePerHour: floorDiv(
      opts.config.money.resBaseTaxPerPersonStarPerDay,
      opts.config.time.calendar.gameHoursPerDay,
    ),
    taxMult: opts.config.money.taxRateMultipliersBps[state.taxByClass.residential],
    simNowMs: opts.simNowMs,
    config: opts.config,
  };
  const { starSumArr, empCountArr } = resolveResTaxArrays(state, index, jobCache, buf, opts);

  let totalTax = 0;
  const all = index.all;
  const runtimes = index.runtimes;
  const resSlots = index.residentialSlots;
  for (let i = 0; i < resSlots.length; i++) {
    const slot = i32At(resSlots, i);
    const b = all[slot];
    if (!isBuildingMarketActive(b)) continue;
    const rt = runtimes[slot] ?? getOrInitDenseRuntime(state, index, slot);
    const starSum = i32At(starSumArr, slot);
    const empCount = i32At(empCountArr, slot);
    rt.incomeDayRing[0] = empCount > 0 ? Math.trunc((starSum * 1_000) / empCount) : 1_000;
    totalTax += computeResidentialBuildingHourlyTax(state, b, starSum, resTaxCtx);
  }
  return totalTax;
}

interface CoreMarketOutcome {
  readonly index: BuildingDenseIndex;
  readonly buf: MarketScratchBuffers;
  readonly commRes: ReturnType<typeof matchAllCommoditiesFlat>;
  readonly mallRes: MallMatchOutcome;
  readonly hourlyTaxByClass: TaxByClass;
  readonly totalHourlyTax: number;
  readonly mapsDirty: boolean;
}

function canReuseMarketSyncCache(
  state: CitySimState,
  index: BuildingDenseIndex,
  cache: MarketSyncCache,
  allowInPlaceCache: boolean,
): boolean {
  return (
    allowInPlaceCache &&
    cache.snapshotRef === state.localMarketSnapshot &&
    cache.buildingsVersion === index.version &&
    cache.metaVersion === index.metaVersion &&
    cache.count === index.count &&
    cache.mapSize === state.localMarketSnapshot.buildingSolidStars.size
  );
}

/** 本城市场分片执行会话（将供需匹配与计税/写回拆为两个独立微步以降低单步峰值耗时）。 */
export interface HourlyLocalMarketSession {
  readonly state: CitySimState;
  readonly config: BalanceConfig;
  readonly simNowMs: number;
  readonly externalInput?: LocalMarketExternalInput;
  readonly roadGraph: RoadGraph;
  readonly buildingsVersion: number;
  readonly buildingStatusVersion: number;
  readonly buildingMetaVersion: number;
  readonly jobAssignmentsVersion: number;
  readonly scratchGeneration: number;
  readonly index: BuildingDenseIndex;
  readonly jobCache: JobAssignmentsCache;
  readonly buf: MarketScratchBuffers;
  readonly cache: MarketSyncCache;
  readonly canUseSyncCache: boolean;
  readonly hasMuseum: boolean;
  readonly maxPrevSolid: number;
  readonly prevStarSumMatchesEmployed: boolean;
  readonly envCapsComputed: boolean;
  readonly commRes: ReturnType<typeof matchAllCommoditiesFlat>;
  readonly mallRes: MallMatchOutcome;
}

function isLocalMarketSessionFresh(session: HourlyLocalMarketSession): boolean {
  const { state } = session;
  return (
    session.scratchGeneration === marketScratchGeneration &&
    state.roadGraph === session.roadGraph &&
    state.buildingsVersion === session.buildingsVersion &&
    state.buildingStatusVersion === session.buildingStatusVersion &&
    state.buildingMetaVersion === session.buildingMetaVersion &&
    state.jobAssignmentsVersion === session.jobAssignmentsVersion
  );
}

function captureMarketSessionVersions(state: CitySimState, scratchGeneration: number) {
  return {
    roadGraph: state.roadGraph,
    buildingsVersion: state.buildingsVersion,
    buildingStatusVersion: state.buildingStatusVersion,
    buildingMetaVersion: state.buildingMetaVersion,
    jobAssignmentsVersion: state.jobAssignmentsVersion,
    scratchGeneration,
  };
}

function resolveEffectiveRegionSaleRates(
  state: CitySimState,
  externalInput: LocalMarketExternalInput | undefined,
): Readonly<Record<string, ExternalTierSaleRates>> | undefined {
  if (externalInput?.regionSaleRates !== undefined) return externalInput.regionSaleRates;
  return hasDeliveredTradeRates(state.tradeDelivered)
    ? computeSmoothedExternalSaleRates(state.tradeDelivered)
    : undefined;
}

function resolveEffectiveVisitors(
  state: CitySimState,
  externalInput: LocalMarketExternalInput | undefined,
): ExternalVisitorsInput | undefined {
  if (externalInput?.visitors !== undefined) return externalInput.visitors;
  const td = state.tradeDelivered;
  if (td.visitorsShort === 0 && td.visitorsLong === 0 && td.shoppers === 0) return undefined;
  return getDeliveredVisitors(td);
}

function prepareCoreMarketPhase1(
  state: CitySimState,
  config: BalanceConfig,
  externalInput: LocalMarketExternalInput | undefined,
  allowInPlaceCache: boolean,
): HourlyLocalMarketSession {
  marketScratchGeneration += 1;
  const simNowMs = externalInput?.simNowMs ?? state.simTime * 1_000;
  loadSupplyRateTable(config);
  const index = getBuildingDenseIndex(state);
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const buf = acquireMarketScratch(index.count);
  const cache = getOrCreateMarketSyncCache(state);
  const canUseSyncCache = canReuseMarketSyncCache(state, index, cache, allowInPlaceCache);
  const hasAgriTechPark = hasStateRewardBuilding(state, 'agri_tech_park');
  const hasMuseum = hasStateRewardBuilding(state, 'museum');

  const maxPrevSolid = loadPrevSolidIntoScratch(state, index, buf, canUseSyncCache, cache);
  const resAgg = aggregateResPopByPrevSolid(state, index, jobCache, buf, {
    maxPrevSolid,
    hasMuseum,
    config,
  });
  const supAgg = aggregateAllEmployerSupply(state, index, jobCache.empWorkers, buf, {
    hasAgriTechPark,
    simNowMs,
    config,
  });
  computeLocalCommodityDemandsFlat(
    state,
    resAgg.byStar,
    resAgg.totalPop,
    supAgg.downstream,
    config,
  );
  const commRes = matchAllCommoditiesFlat(
    resolveEffectiveRegionSaleRates(state, externalInput),
    config,
  );
  const visitors = resolveEffectiveVisitors(state, externalInput);
  const mallRes = matchLocalMalls(state, resAgg.byStar, supAgg, visitors, config);
  return {
    state,
    config,
    simNowMs,
    ...(externalInput ? { externalInput } : {}),
    ...captureMarketSessionVersions(state, marketScratchGeneration),
    index,
    jobCache,
    buf,
    cache,
    canUseSyncCache,
    hasMuseum,
    maxPrevSolid,
    prevStarSumMatchesEmployed: resAgg.prevStarSumMatchesEmployed,
    envCapsComputed: resAgg.envCapsComputed,
    commRes,
    mallRes,
  };
}

function finishCoreMarketPhase2(session: HourlyLocalMarketSession): CoreMarketOutcome {
  const { state, config, simNowMs, index, jobCache, buf, cache } = session;
  const nonRes = assignNonResStarsAndComputeTaxes(state, {
    index,
    workersArr: jobCache.empWorkers,
    buf,
    mallOutcome: session.mallRes,
    solidThreshold: config.growth.solidStarThresholdBps,
    maxPrevSolid: session.maxPrevSolid,
    simNowMs,
    config,
    canCheckSyncUnchanged: session.canUseSyncCache,
    cache,
  });
  const residential = computeResidentialHourlyTaxFast(state, index, jobCache, buf, {
    allStar1: nonRes.maxNewSolid <= 1,
    reuseFirstPass: !nonRes.solidChanged && !jobCache.hasExternalEmployer,
    prevStarSumMatchesEmployed: session.prevStarSumMatchesEmployed,
    envCapsComputed: session.envCapsComputed,
    hasMuseum: session.hasMuseum,
    simNowMs,
    config,
  });
  const hourlyTaxByClass: TaxByClass = {
    residential,
    commercial: nonRes.commercial,
    industrial: nonRes.industrial,
    agricultural: nonRes.agricultural,
  };
  return {
    index,
    buf,
    commRes: session.commRes,
    mallRes: session.mallRes,
    hourlyTaxByClass,
    totalHourlyTax: residential + nonRes.commercial + nonRes.industrial + nonRes.agricultural,
    mapsDirty: nonRes.mapsDirty,
  };
}

function commitHourlyMarketOutcome(
  state: CitySimState,
  core: CoreMarketOutcome,
): HourlyLocalMarketTaxSummary {
  const snap = state.localMarketSnapshot;
  const cache = getOrCreateMarketSyncCache(state);
  if (core.mapsDirty) {
    syncSnapshotMapsInPlace(
      core.index,
      core.buf,
      snap.buildingEffectiveStarBps,
      snap.buildingSolidStars,
      cache,
    );
  }
  snap.exportSupply = core.commRes.exportSupply;
  snap.unmetDemand = core.commRes.unmetDemand;
  snap.mallSurplusByStarBps = core.mallRes.surplusByStarBps;
  snap.categorySaleRateBps = core.commRes.categorySaleRateBps;
  cache.snapshotRef = snap;
  return {
    snapshot: snap,
    hourlyTaxByClass: core.hourlyTaxByClass,
    totalHourlyTax: core.totalHourlyTax,
  };
}

/** 整点管道市场阶段 1：汇总全城居民消费、企业供给并完成商品与商场供需匹配。 */
export function beginHourlyLocalMarketPhase(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  externalInput?: LocalMarketExternalInput,
): HourlyLocalMarketSession {
  return prepareCoreMarketPhase1(state, config, externalInput, true);
}

/** 整点管道市场阶段 2：结算企业/住宅星级与四类税收并原地增量写回 `state.localMarketSnapshot`。 */
export function finishHourlyLocalMarketPhase(
  session: HourlyLocalMarketSession,
): HourlyLocalMarketTaxSummary {
  const active = isLocalMarketSessionFresh(session)
    ? session
    : prepareCoreMarketPhase1(session.state, session.config, session.externalInput, true);
  return commitHourlyMarketOutcome(active.state, finishCoreMarketPhase2(active));
}

/**
 * 执行一次本城市场供需匹配，刷新 `state.localMarketSnapshot`，并返回本小时四类税收与缺失通道建议。
 */
export function computeLocalMarket(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  externalInput?: LocalMarketExternalInput,
): LocalMarketResult {
  const core = finishCoreMarketPhase2(prepareCoreMarketPhase1(state, config, externalInput, false));
  const maps = buildFreshPerBuildingMaps(state, core.index, core.buf);
  const snapshot: LocalMarketSnapshot = {
    exportSupply: core.commRes.exportSupply,
    unmetDemand: core.commRes.unmetDemand,
    buildingEffectiveStarBps: maps.effectiveStarBps,
    buildingSolidStars: maps.solidStars,
    mallSurplusByStarBps: core.mallRes.surplusByStarBps,
    categorySaleRateBps: core.commRes.categorySaleRateBps,
  };
  state.localMarketSnapshot = snapshot;
  getOrCreateMarketSyncCache(state).snapshotRef = null;

  return {
    snapshot,
    hourlyTaxByClass: core.hourlyTaxByClass,
    totalHourlyTax: core.totalHourlyTax,
    missingChannels: maps.missingChannels,
    dailySupplyByBuilding: maps.dailySupplyByBuilding,
  };
}
