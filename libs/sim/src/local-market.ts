/**
 * 本城市场：供需匹配、计税星级和实心星判定、四类税收，把结果写回 `state.localMarketSnapshot`。
 *
 * 平时每小时匹配一次；离线补算不再匹配，一直用离开时的售出率给每栋楼定星级。
 */

import type { TaxByClass } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, BPS_SCALE } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import {
  acquireMarketScratch,
  aggregateAllEmployerSupply,
  aggregateResPopByPrevSolid,
  COMM_EFF_STAR_BPS,
  COMM_SOLID_STARS,
  COMM_SUPPLY,
  computeLocalCommodityDemandsFlat,
  loadSupplyRateTable,
  MARKET_COMMODITY_KEYS,
  matchAllCommoditiesFlat,
  matchLocalMalls,
  resolveCommodityStarOutcomeFlat,
} from './market-matching';
import type { MallMatchOutcome, MarketScratchBuffers } from './market-matching';
import type { MissingChannelKind } from './market-channels';
import {
  assignNonResStarsAndComputeTaxes,
  buildFreshPerBuildingMaps,
  canReuseMarketSyncCache,
  computeResidentialHourlyTaxFast,
  getOrCreateMarketSyncCache,
  loadPrevSolidIntoScratch,
  syncSnapshotMapsInPlace,
} from './market-settlement';
import type { MarketSyncCache } from './market-settlement';
import {
  atZero,
  getBuildingDenseIndex,
  getJobAssignmentsCache,
  hasStateRewardBuilding,
  i32At,
} from './sim-helpers';
import type { BuildingDenseIndex, JobAssignmentsCache } from './sim-helpers';
import type { CitySimState, LocalMarketSnapshot, RoadGraph } from './sim-state';
import {
  computeSmoothedExternalSaleRates,
  getDeliveredVisitors,
  hasDeliveredTradeRates,
} from './trade-smoothing';
import type { ExternalTierSaleRates, ExternalVisitorsInput } from './trade-smoothing';

export { detectCityChannels, getBuildingMissingChannel } from './market-channels';
export type { CityChannelAvailability, MissingChannelKind } from './market-channels';
export { computeAgriculturalDailySupply, MARKET_COMMODITY_KEYS } from './market-matching';
export {
  buildNonResTaxParams,
  computeNonResBuildingHourlyTax,
  computeResidentialBuildingHourlyTax,
} from './market-settlement';
export type { NonResTaxParams } from './market-settlement';
export type { ExternalTierSaleRates, ExternalVisitorsInput };

/** `computeLocalMarket` 可选外部输入。 */
export interface LocalMarketExternalInput {
  readonly regionSaleRates?: Readonly<Record<string, ExternalTierSaleRates>>;
  readonly visitors?: ExternalVisitorsInput;
  readonly simNowMs?: number;
}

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

/** 一次供需匹配的结果：各类商品和商场的售出率。 */
interface MarketMatch {
  readonly commRes: ReturnType<typeof matchAllCommoditiesFlat>;
  readonly mallRes: MallMatchOutcome;
}

/** 固定下来的售出率，离线补算期间一直用这一份。 */
export interface FrozenSaleRates extends MarketMatch {
  /** 每类商品每个星级的计税星级（bps），下标是 `类别 × 4 + 星级 − 1`。 */
  readonly effectiveStarBps: Int32Array;
  /** 每类商品每个星级的最高实心星，下标同上。 */
  readonly solidStars: Uint8Array;
}

/** 本城市场分片执行会话（将供需匹配与计税/写回拆为两个独立微步以降低单步峰值耗时）。 */
export interface HourlyLocalMarketSession extends MarketMatch {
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
}

interface CoreMarketOutcome extends MarketMatch {
  readonly index: BuildingDenseIndex;
  readonly buf: MarketScratchBuffers;
  readonly hourlyTaxByClass: TaxByClass;
  readonly totalHourlyTax: number;
  readonly mapsDirty: boolean;
}

/** 供需匹配要用的城市数据。 */
interface MatchContext {
  readonly state: CitySimState;
  readonly config: BalanceConfig;
  readonly simNowMs: number;
  readonly externalInput: LocalMarketExternalInput | undefined;
  readonly index: BuildingDenseIndex;
  readonly jobCache: JobAssignmentsCache;
  readonly buf: MarketScratchBuffers;
  readonly residents: ReturnType<typeof aggregateResPopByPrevSolid>;
}

/** 实心星一级一级往上传，最多传这么多次就不再变。 */
const MAX_SOLID_STAR_ROUNDS = 4;

/** 匹配结果暂存在共用的缓冲里；每次重写缓冲都换一个代次，旧会话据此知道自己过期了。 */
let marketScratchGeneration = 0;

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

/** 汇总全城的供给和需求，匹配出各类各星级的售出率。 */
function matchMarket(ctx: MatchContext): MarketMatch {
  const { state, config, simNowMs, externalInput, index, jobCache, buf, residents } = ctx;
  loadSupplyRateTable(config);
  const supply = aggregateAllEmployerSupply(state, index, jobCache.empWorkers, buf, {
    hasAgriTechPark: hasStateRewardBuilding(state, 'agri_tech_park'),
    simNowMs,
    config,
  });
  computeLocalCommodityDemandsFlat(
    state,
    residents.byStar,
    residents.totalPop,
    supply.downstream,
    config,
  );
  const commRes = matchAllCommoditiesFlat(
    resolveEffectiveRegionSaleRates(state, externalInput),
    config,
  );
  const visitors = resolveEffectiveVisitors(state, externalInput);
  return { commRes, mallRes: matchLocalMalls(state, residents.byStar, supply, visitors, config) };
}

/** 不匹配，直接把固定的售出率放回共用的缓冲。 */
function restoreSaleRates(rates: FrozenSaleRates): MarketMatch {
  COMM_EFF_STAR_BPS.set(rates.effectiveStarBps);
  COMM_SOLID_STARS.set(rates.solidStars);
  return { commRes: rates.commRes, mallRes: rates.mallRes };
}

function prepareCoreMarketPhase1(
  state: CitySimState,
  config: BalanceConfig,
  options: {
    readonly allowInPlaceCache: boolean;
    readonly externalInput?: LocalMarketExternalInput | undefined;
    readonly frozenRates?: FrozenSaleRates;
  },
): HourlyLocalMarketSession {
  marketScratchGeneration += 1;
  const { externalInput, frozenRates } = options;
  const simNowMs = externalInput?.simNowMs ?? state.simTime * 1_000;
  const index = getBuildingDenseIndex(state);
  const jobCache = getJobAssignmentsCache(state, index, config.growth.longCommuteThresholdMinutes);
  const buf = acquireMarketScratch(index.count);
  const cache = getOrCreateMarketSyncCache(state);
  const canUseSyncCache = canReuseMarketSyncCache(state, index, cache, options.allowInPlaceCache);
  const hasMuseum = hasStateRewardBuilding(state, 'museum');
  const maxPrevSolid = loadPrevSolidIntoScratch(state, index, buf, canUseSyncCache, cache);
  const residents = aggregateResPopByPrevSolid(state, index, jobCache, buf, {
    maxPrevSolid,
    hasMuseum,
    config,
  });
  const ctx = { state, config, simNowMs, externalInput, index, jobCache, buf, residents };
  return {
    state,
    config,
    simNowMs,
    ...(externalInput ? { externalInput } : {}),
    roadGraph: state.roadGraph,
    buildingsVersion: state.buildingsVersion,
    buildingStatusVersion: state.buildingStatusVersion,
    buildingMetaVersion: state.buildingMetaVersion,
    jobAssignmentsVersion: state.jobAssignmentsVersion,
    scratchGeneration: marketScratchGeneration,
    index,
    jobCache,
    buf,
    cache,
    canUseSyncCache,
    hasMuseum,
    maxPrevSolid,
    prevStarSumMatchesEmployed: residents.prevStarSumMatchesEmployed,
    envCapsComputed: residents.envCapsComputed,
    ...(frozenRates ? restoreSaleRates(frozenRates) : matchMarket(ctx)),
  };
}

function finishCoreMarketPhase2(session: HourlyLocalMarketSession): CoreMarketOutcome {
  const { state, config, simNowMs, index, jobCache, buf, cache, commRes, mallRes } = session;
  const nonRes = assignNonResStarsAndComputeTaxes(state, {
    index,
    workersArr: jobCache.empWorkers,
    buf,
    mallOutcome: mallRes,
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
  const { commercial, industrial, agricultural, mapsDirty } = nonRes;
  return {
    index,
    buf,
    commRes,
    mallRes,
    hourlyTaxByClass: { residential, commercial, industrial, agricultural },
    totalHourlyTax: residential + commercial + industrial + agricultural,
    mapsDirty,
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
  return prepareCoreMarketPhase1(state, config, { externalInput, allowInPlaceCache: true });
}

/** 整点管道市场阶段 2：结算企业/住宅星级与四类税收并原地增量写回 `state.localMarketSnapshot`。 */
export function finishHourlyLocalMarketPhase(
  session: HourlyLocalMarketSession,
): HourlyLocalMarketTaxSummary {
  const { state, config, externalInput } = session;
  const active = isLocalMarketSessionFresh(session)
    ? session
    : beginHourlyLocalMarketPhase(state, config, externalInput);
  return commitHourlyMarketOutcome(state, finishCoreMarketPhase2(active));
}

/**
 * 执行一次本城市场供需匹配，刷新 `state.localMarketSnapshot`，并返回本小时四类税收与缺失通道建议。
 */
export function computeLocalMarket(
  state: CitySimState,
  config: BalanceConfig = BALANCE_CONFIG_V1,
  externalInput?: LocalMarketExternalInput,
): LocalMarketResult {
  const core = finishCoreMarketPhase2(
    prepareCoreMarketPhase1(state, config, { externalInput, allowInPlaceCache: false }),
  );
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

/** 城里还没有的星级没有售出率：本城还有没满足的需求时当作全部卖得掉，否则卖不掉。 */
function fillMissingStarRates(
  { commRes, mallRes }: MarketMatch,
  config: BalanceConfig,
): MallMatchOutcome {
  MARKET_COMMODITY_KEYS.forEach((category, categoryIdx) => {
    if ((commRes.unmetDemand[category] ?? 0) <= 0) return;
    for (let star = 1; star <= 4; star++) {
      if (i32At(COMM_SUPPLY, categoryIdx * 4 + star - 1) > 0) continue;
      resolveCommodityStarOutcomeFlat(categoryIdx, star, BPS_SCALE, undefined, config);
    }
  });
  const { surplusByStarBps } = mallRes;
  const saleRateOf = (starIdx: number): number => {
    const rate = atZero(mallRes.saleRateByStarBps, starIdx);
    // 有客人没分到，商场却一单没卖，说明这个星级还没有商场
    return rate === 0 && atZero(surplusByStarBps, starIdx) > 0 ? BPS_SCALE : rate;
  };
  return {
    surplusByStarBps,
    saleRateByStarBps: [saleRateOf(0), saleRateOf(1), saleRateOf(2), saleRateOf(3)],
  };
}

/**
 * 固定这时的售出率，每匹配一轮停一次。
 *
 * 逐楼的星级不进存档，刚读档的城市要从一星重新往上传，所以匹配到实心星不再变为止。
 */
export function* freezeSaleRates(
  state: CitySimState,
  config: BalanceConfig,
  externalInput: LocalMarketExternalInput,
): Generator<undefined, FrozenSaleRates> {
  for (let round = 1; ; round++) {
    const session = beginHourlyLocalMarketPhase(state, config, externalInput);
    const core = finishCoreMarketPhase2(session);
    commitHourlyMarketOutcome(state, core);
    if (core.mapsDirty && round < MAX_SOLID_STAR_ROUNDS) {
      yield;
      continue;
    }
    return {
      commRes: core.commRes,
      mallRes: fillMissingStarRates(core, config),
      effectiveStarBps: COMM_EFF_STAR_BPS.slice(),
      solidStars: COMM_SOLID_STARS.slice(),
    };
  }
}

/** 按固定的售出率更新每家公司的计税星级、实心星和住户当天的收入星级；不匹配、不收税。 */
export function applyFrozenSaleRates(
  state: CitySimState,
  frozenRates: FrozenSaleRates,
  config: BalanceConfig,
): void {
  const session = prepareCoreMarketPhase1(state, config, { allowInPlaceCache: true, frozenRates });
  commitHourlyMarketOutcome(state, finishCoreMarketPhase2(session));
}
