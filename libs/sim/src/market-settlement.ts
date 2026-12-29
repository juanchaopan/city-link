/**
 * 按售出率给每栋公司定计税星级和实心星，算四类税收和住户当天的收入星级，再把逐楼结果写回快照。
 */

import type { SyncBuilding } from '@city-link/protocol';
import { BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { detectCityChannels, resolveMissingChannelWithFlags } from './market-channels';
import type { MissingChannelKind } from './market-channels';
import {
  applyVacateScale,
  clampStarIdx,
  COMM_EFF_STAR_BPS,
  COMM_SOLID_STARS,
  isBuildingMarketActive,
  populateResidentialEnvCaps,
} from './market-matching';
import type { MallMatchOutcome, MarketScratchBuffers } from './market-matching';
import { getOrInitDenseRuntime, i32At, i8At, lookupBuildingDenseSlot, u8At } from './sim-helpers';
import type { BuildingDenseIndex, JobAssignmentsCache } from './sim-helpers';
import type { CitySimState, LocalMarketSnapshot } from './sim-state';

export interface MarketSyncCache {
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

export function getOrCreateMarketSyncCache(state: CitySimState): MarketSyncCache {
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

export function loadPrevSolidIntoScratch(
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

export function assignNonResStarsAndComputeTaxes(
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

export function syncSnapshotMapsInPlace(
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

export function buildFreshPerBuildingMaps(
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

export function computeResidentialHourlyTaxFast(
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

export function canReuseMarketSyncCache(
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
