/**
 * 整点分片模拟管道（HourlySimPipeline）。
 *
 * 将每个游戏小时的完整模拟拆为细粒度原子微步注册到 `SimScheduler`（含水电燃气/公共服务覆盖与等待期/
 * 地形环境/动态环境/商场脏缓存、本城市场、小时维护费与找工作 4 档多源最短路拆分），在 4 ms 帧预算内跨帧平滑执行；
 * 交通分配作为分片任务排在每个小时的微步之后；
 * 同时提供 `runFullHourlyTick` 供单元测试与无界面机器人模拟直接单次运行。
 */

import type { Climate } from '@city-link/protocol';
import {
  computeDemandBars,
  stepBuildingGrowth,
  stepDailyBuildingEvaluation,
} from './building-growth';
import type { BuildingGrowthResult, DailyBuildingEvalResult } from './building-growth';
import {
  ensureEnvDynamicFresh,
  ensureEnvTerrainFresh,
  ensureNearbyMallFresh,
  ensureUtilitiesFresh,
} from './city-utilities-env';
import type { NearbyMallSummary, UtilitiesSummary } from './city-utilities-env';
import type { HourlyLedgerEntry } from './codec-economy';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import {
  appendHourlyLedgerEntry,
  buildHourlyLedgerEntry,
  buildMaintenanceCategoriesFromBreakdown,
} from './economy';
import { capDisplayXp, computeHourlyXpGain, updateXpLevelMilestones } from './level-unlocks';
import type { HourlyXpGain } from './level-unlocks';
import {
  beginHourlyLocalMarketPhase,
  computeLocalMarket,
  finishHourlyLocalMarketPhase,
} from './local-market';
import type {
  HourlyLocalMarketSession,
  HourlyLocalMarketTaxSummary,
  LocalMarketExternalInput,
  LocalMarketResult,
} from './local-market';
import {
  beginJobMatchingSession,
  isJobMatchingSessionValid,
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatching,
  stepJobMatchingAssignSlice,
  stepJobMatchingTierPath,
  stepPopulationMoveInOut,
} from './population-sim';
import type {
  DailyJobSwitchSummary,
  EducationAdvanceSummary,
  JobMatchingSession,
  JobMatchingSummary,
  MoveInOutSummary,
} from './population-sim';
import {
  advanceServiceGraceOnlineHour,
  getCityAverageSatisfaction,
  recomputeResidentialSatisfaction,
  recomputeResidentialSatisfactionSlice,
} from './satisfaction-sim';
import type { SatisfactionUpdateSummary } from './satisfaction-sim';
import type { SimScheduler, SimStepHandler, SimTaskContext } from './scheduler';
import { computeCityMaintenanceBreakdown, ensureServiceCoverageFresh } from './service-coverage';
import type { CityMaintenanceBreakdown, ServiceCoverageSummary } from './service-coverage';
import { applyVacatingProgress } from './sim-helpers';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { TrafficAssigner } from './traffic-assigner';
import { ensureTrafficExhaustFresh } from './traffic-exhaust';
import type { ExternalTrip } from './traffic-inputs';
import type { BorderPortTileLookup } from './trade-traffic';

/** 整点微步管道依赖注入项。 */
export interface HourlySimPipelineDeps {
  readonly terrain: SimTerrainView;
  readonly getCityLevel?: (state: CitySimState) => number;
  readonly climate?: Climate;
  readonly citySeed?: number;
  readonly getExternalMarketInput?: (state: CitySimState) => LocalMarketExternalInput | undefined;
  /** 当天外来的车：外地客人、出货和过境货运；不提供时没有外来车。 */
  readonly getExternalTrips?: (state: CitySimState) => readonly ExternalTrip[];
  /** 可选：边界接口 `portKey -> 边界格索引` 映射，供货运货车交通注入定位高速边界口。 */
  readonly getBorderPortTiles?: (state: CitySimState) => BorderPortTileLookup | undefined;
  /** 是否在整点市场步后直接将本小时四类税收计入 `state.money` 与 `state.localNetSinceAck`（默认 true）。 */
  readonly creditHourlyTax?: boolean;
  /** 是否在整点维护步直接从 `state.money` 与 `state.localNetSinceAck` 扣减本小时维护费（默认 false，由接入维护费上报的调用方显式开启）。 */
  readonly debitHourlyMaintenance?: boolean;
  /** 是否将本小时收支写入 `state.recentHourlyLedger`（默认 true）。 */
  readonly recordHourlyLedger?: boolean;
  /** 是否在整点步末按本小时人口满意度与符合条件税收推进经验（默认 true）。 */
  readonly creditHourlyXp?: boolean;
  /** 本小时过路费入账查询（#36 接入前默认 0）。 */
  readonly getHourlyToll?: (state: CitySimState) => number;
  /** 是否处于离线补算模式（为 true 时跳过八项服务在线等待期倒计时，默认 false）。 */
  readonly isOffline?: boolean | ((state: CitySimState) => boolean);
  /** 整点市场步结算完成后的只读回调（供客户端追踪本小时四类税收增量与同步上报）。 */
  readonly onHourlyMarketComputed?: (summary: HourlyLocalMarketTaxSummary) => void;
  /** 整点维护费步结算完成后的只读回调（供客户端追踪本小时维护费明细与同步上报）。 */
  readonly onHourlyMaintenanceComputed?: (summary: CityMaintenanceBreakdown) => void;
  readonly config?: BalanceConfig;
}

/** 单个命名整点微步定义。 */
export interface HourlySimStepDefinition {
  readonly name: string;
  readonly run: SimStepHandler;
}

/** `runFullHourlyTick` 完整整点执行汇总。 */
export interface FullHourlyTickResult {
  readonly gameHour: number;
  readonly utilities: UtilitiesSummary;
  readonly serviceCoverage: ServiceCoverageSummary;
  readonly nearbyMall: NearbyMallSummary;
  readonly market: LocalMarketResult;
  readonly maintenance: CityMaintenanceBreakdown;
  readonly moveInOut: MoveInOutSummary;
  readonly education: EducationAdvanceSummary;
  readonly jobMatching: JobMatchingSummary;
  readonly satisfaction: SatisfactionUpdateSummary;
  readonly demandBars: [number, number, number, number];
  readonly growth: BuildingGrowthResult;
  readonly jobSwitch: DailyJobSwitchSummary;
  readonly dailyEval: DailyBuildingEvalResult;
  readonly ledgerEntry: HourlyLedgerEntry | null;
  readonly xpGain: HourlyXpGain;
}

function resolveCityLevel(state: CitySimState, deps: HourlySimPipelineDeps): number {
  return deps.getCityLevel ? deps.getCityLevel(state) : state.level;
}

function resolveIsOffline(state: CitySimState, deps: HourlySimPipelineDeps): boolean {
  if (typeof deps.isOffline === 'function') return deps.isOffline(state);
  return deps.isOffline === true;
}

function resolveExternalInput(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
): LocalMarketExternalInput {
  const ext = deps.getExternalMarketInput?.(state);
  return {
    regionSaleRates: ext?.regionSaleRates,
    visitors: ext?.visitors,
    simNowMs: ext?.simNowMs ?? simNowMs,
  };
}

function applyHourlyTaxCredit(
  state: CitySimState,
  totalHourlyTax: number,
  deps: HourlySimPipelineDeps,
): void {
  if (deps.creditHourlyTax === false || totalHourlyTax <= 0) return;
  state.money += totalHourlyTax;
  state.localNetSinceAck += totalHourlyTax;
  if (!state.firstTaxReported) {
    state.firstTaxReported = true;
  }
}

function applyHourlyMaintenanceDebit(
  state: CitySimState,
  totalHourlyMaintenance: number,
  deps: HourlySimPipelineDeps,
): void {
  if (deps.debitHourlyMaintenance !== true || totalHourlyMaintenance <= 0) return;
  state.money -= totalHourlyMaintenance;
  state.localNetSinceAck -= totalHourlyMaintenance;
}

function recordHourlyLedgerIfEnabled(
  state: CitySimState,
  gameHour: number,
  market: HourlyLocalMarketTaxSummary,
  maintenance: CityMaintenanceBreakdown,
  deps: HourlySimPipelineDeps,
): HourlyLedgerEntry | null {
  if (deps.recordHourlyLedger === false) return null;
  const toll = Math.max(0, deps.getHourlyToll?.(state) ?? 0);
  const categories = buildMaintenanceCategoriesFromBreakdown(maintenance);
  const entry = buildHourlyLedgerEntry({
    gameHour,
    hourlyTaxByClass: market.hourlyTaxByClass,
    toll,
    hourlyMaintenance: categories.hourly,
    endMoney: state.money,
  });
  appendHourlyLedgerEntry(state.recentHourlyLedger, entry);
  return entry;
}

function applyHourlyXpGain(
  state: CitySimState,
  params: {
    cityLevel: number;
    simNowMs: number;
    eligibleIncomeCents: number;
    config: BalanceConfig;
  },
  deps: HourlySimPipelineDeps,
): HourlyXpGain {
  if (deps.creditHourlyXp === false) {
    return { popXp: 0, moneyXp: 0, totalXp: 0 };
  }
  const avgSat = getCityAverageSatisfaction(state, params.config);
  const gain = computeHourlyXpGain({
    population: avgSat.totalPopulation,
    satisfactionTier: avgSat.tier,
    money: state.money,
    eligibleIncomeCents: params.eligibleIncomeCents,
    config: params.config,
  });
  state.xpTotal += gain.totalXp;
  state.xp = capDisplayXp(state.xpTotal, params.cityLevel, params.config);
  const milestones = updateXpLevelMilestones(
    state.xpLevelAt,
    state.xpTotal,
    params.simNowMs,
    params.config,
  );
  for (let i = 0; i < milestones.length; i++) {
    state.xpLevelAt[i] = milestones[i] ?? 0;
  }
  return gain;
}

/** 更新环境分；拥堵尾气是其中一种来源，先对到最近一次发布的车流。 */
function refreshDynamicEnvironment(
  state: CitySimState,
  terrain: SimTerrainView,
  config: BalanceConfig,
): void {
  ensureTrafficExhaustFresh(state, config);
  ensureEnvDynamicFresh(state, terrain, config);
}

function runGrowthStep(
  ctx: SimTaskContext,
  deps: HourlySimPipelineDeps,
  climate: Climate,
  citySeed: number,
): void {
  const cfg = deps.config ?? ctx.config;
  const cityLevel = resolveCityLevel(ctx.state, deps);
  ctx.state.simHourCount += 1;
  computeDemandBars(ctx.state, deps.terrain, cityLevel, cfg);
  stepBuildingGrowth(ctx.state, {
    terrain: deps.terrain,
    cityLevel,
    climate,
    simNowMs: ctx.simNowMs,
    citySeed,
    config: cfg,
  });
}

function runJobSwitchStep(ctx: SimTaskContext, deps: HourlySimPipelineDeps): void {
  const cfg = deps.config ?? ctx.config;
  const hoursPerDay = cfg.time.calendar.gameHoursPerDay;
  const hourSlot = ((ctx.gameHour % hoursPerDay) + hoursPerDay) % hoursPerDay;
  stepDailyJobSwitch(ctx.state, hourSlot, cfg);
}

function runDailyEvalStep(
  ctx: SimTaskContext,
  deps: HourlySimPipelineDeps,
  citySeed: number,
  lastEligibleIncomeRef: { value: number },
): void {
  const cfg = deps.config ?? ctx.config;
  const cityLevel = resolveCityLevel(ctx.state, deps);
  const hoursPerDay = cfg.time.calendar.gameHoursPerDay;
  const hourSlot = ((ctx.gameHour % hoursPerDay) + hoursPerDay) % hoursPerDay;
  stepDailyBuildingEvaluation(ctx.state, {
    terrain: deps.terrain,
    cityLevel,
    hourSlot,
    simNowMs: ctx.simNowMs,
    citySeed,
    config: cfg,
  });
  const eligibleIncomeCents = lastEligibleIncomeRef.value;
  lastEligibleIncomeRef.value = 0;
  applyHourlyXpGain(
    ctx.state,
    { cityLevel, simNowMs: ctx.simNowMs, eligibleIncomeCents, config: cfg },
    deps,
  );
}

function settleHourlyMarketAndMaintenance(
  state: CitySimState,
  gameHour: number,
  market: HourlyLocalMarketTaxSummary,
  deps: HourlySimPipelineDeps,
  cfg: BalanceConfig,
): {
  readonly maintenance: CityMaintenanceBreakdown;
  readonly ledgerEntry: HourlyLedgerEntry | null;
  readonly eligibleIncomeCents: number;
} {
  applyHourlyTaxCredit(state, market.totalHourlyTax, deps);
  deps.onHourlyMarketComputed?.(market);

  const maintenance = computeCityMaintenanceBreakdown(state, cfg);
  applyHourlyMaintenanceDebit(state, maintenance.totalHourlyMaintenance, deps);
  deps.onHourlyMaintenanceComputed?.(maintenance);

  const ledgerEntry = recordHourlyLedgerIfEnabled(state, gameHour, market, maintenance, deps);
  const hourlyToll = ledgerEntry ? ledgerEntry.toll : Math.max(0, deps.getHourlyToll?.(state) ?? 0);
  const eligibleIncomeCents =
    (deps.creditHourlyTax === false ? 0 : market.totalHourlyTax) + hourlyToll;
  return { maintenance, ledgerEntry, eligibleIncomeCents };
}

function createLocalMarketMicroSteps(
  deps: HourlySimPipelineDeps,
  cfgOf: (ctx: SimTaskContext) => BalanceConfig,
  lastEligibleIncomeRef: { value: number },
): HourlySimStepDefinition[] {
  let activeMarket: HourlyLocalMarketSession | null = null;
  return [
    {
      name: 'hourly_local_market_supply',
      run: (ctx) => {
        activeMarket = beginHourlyLocalMarketPhase(
          ctx.state,
          cfgOf(ctx),
          resolveExternalInput(ctx.state, ctx.simNowMs, deps),
        );
      },
    },
    {
      name: 'hourly_local_market_tax',
      run: (ctx) => {
        if (activeMarket?.state !== ctx.state) {
          activeMarket = null;
          lastEligibleIncomeRef.value = 0;
          return;
        }
        const market = finishHourlyLocalMarketPhase(activeMarket);
        activeMarket = null;
        const settled = settleHourlyMarketAndMaintenance(
          ctx.state,
          ctx.gameHour,
          market,
          deps,
          cfgOf(ctx),
        );
        lastEligibleIncomeRef.value = settled.eligibleIncomeCents;
      },
    },
  ];
}

function createJobMatchingMicroSteps(
  cfgOf: (ctx: SimTaskContext) => BalanceConfig,
): HourlySimStepDefinition[] {
  let activeSession: JobMatchingSession | null = null;
  const runTier =
    (tier: number): SimStepHandler =>
    (ctx) => {
      if (activeSession?.state !== ctx.state) {
        activeSession = null;
        return;
      }
      if (!isJobMatchingSessionValid(activeSession)) {
        activeSession.aborted = true;
        activeSession = null;
        return;
      }
      stepJobMatchingTierPath(activeSession, tier);
    };
  const runAssignSlice =
    (sliceIdx: number): SimStepHandler =>
    (ctx) => {
      if (activeSession?.state !== ctx.state) {
        activeSession = null;
        return;
      }
      stepJobMatchingAssignSlice(activeSession, sliceIdx, 4);
      if (sliceIdx === 3 || activeSession.aborted) activeSession = null;
    };
  return [
    {
      name: 'hourly_job_match_prep',
      run: (ctx) => {
        activeSession = beginJobMatchingSession(ctx.state, cfgOf(ctx), true).session;
      },
    },
    { name: 'hourly_job_match_tier_0', run: runTier(0) },
    { name: 'hourly_job_match_tier_1', run: runTier(1) },
    { name: 'hourly_job_match_tier_2', run: runTier(2) },
    { name: 'hourly_job_match_tier_3', run: runTier(3) },
    { name: 'hourly_job_match_assign_0', run: runAssignSlice(0) },
    { name: 'hourly_job_match_assign_1', run: runAssignSlice(1) },
    { name: 'hourly_job_match_assign_2', run: runAssignSlice(2) },
    { name: 'hourly_job_match_assign_3', run: runAssignSlice(3) },
  ];
}

function createPostMarketMicroSteps(
  deps: HourlySimPipelineDeps,
  cfgOf: (ctx: SimTaskContext) => BalanceConfig,
  opts: { climate: Climate; citySeed: number; lastEligibleIncomeRef: { value: number } },
): HourlySimStepDefinition[] {
  const step = (name: string, run: SimStepHandler): HourlySimStepDefinition => ({ name, run });
  return [
    step('hourly_move_in_out', (ctx) => {
      stepPopulationMoveInOut(ctx.state, resolveCityLevel(ctx.state, deps), cfgOf(ctx));
    }),
    step('hourly_education', (ctx) => {
      stepEducationAdvance(ctx.state, cfgOf(ctx));
    }),
    ...createJobMatchingMicroSteps(cfgOf),
    step('hourly_satisfaction_0', (ctx) => {
      recomputeResidentialSatisfactionSlice(ctx.state, 0, 2, cfgOf(ctx));
    }),
    step('hourly_satisfaction_1', (ctx) => {
      recomputeResidentialSatisfactionSlice(ctx.state, 1, 2, cfgOf(ctx));
    }),
    step('hourly_growth', (ctx) => {
      runGrowthStep(ctx, deps, opts.climate, opts.citySeed);
    }),
    step('hourly_job_switch', (ctx) => {
      runJobSwitchStep(ctx, deps);
    }),
    step('hourly_daily_eval', (ctx) => {
      runDailyEvalStep(ctx, deps, opts.citySeed, opts.lastEligibleIncomeRef);
    }),
  ];
}

/**
 * 构造细粒度原子整点微步数组（水电燃气 → 公共服务覆盖与等待期 → 地形环境 → 动态环境 → 就近商场 →
 * 本城市场与税收 → 小时维护费与账本 → 搬进搬出 → 升学 → 找工作分档最短路与分配 → 满意度 → 需求与长楼 → 轮转换岗与升降判定 → 小时经验）。
 */
export function createHourlySimPipeline(
  deps: HourlySimPipelineDeps,
): readonly HourlySimStepDefinition[] {
  const climate: Climate = deps.climate ?? 'temperate';
  const citySeed = deps.citySeed ?? 1;
  const cfgOf = (ctx: SimTaskContext): BalanceConfig => deps.config ?? ctx.config;
  const step = (name: string, run: SimStepHandler): HourlySimStepDefinition => ({ name, run });
  const lastEligibleIncomeRef = { value: 0 };

  return [
    step('hourly_utilities', (ctx) => {
      const cfg = cfgOf(ctx);
      applyVacatingProgress(ctx.state, ctx.simNowMs, cfg);
      ensureUtilitiesFresh(ctx.state, cfg);
      ensureServiceCoverageFresh(ctx.state, cfg);
      advanceServiceGraceOnlineHour(
        ctx.state,
        resolveIsOffline(ctx.state, deps),
        cfg,
        resolveCityLevel(ctx.state, deps),
      );
    }),
    step('hourly_env_terrain', (ctx) => {
      ensureEnvTerrainFresh(ctx.state, deps.terrain, cfgOf(ctx));
    }),
    step('hourly_env_dynamic', (ctx) => {
      refreshDynamicEnvironment(ctx.state, deps.terrain, cfgOf(ctx));
    }),
    step('hourly_nearby_mall', (ctx) => {
      ensureNearbyMallFresh(ctx.state, cfgOf(ctx));
    }),
    ...createLocalMarketMicroSteps(deps, cfgOf, lastEligibleIncomeRef),
    ...createPostMarketMicroSteps(deps, cfgOf, { climate, citySeed, lastEligibleIncomeRef }),
  ];
}

/** 将整点微步按顺序注册到 `SimScheduler`，再把交通分配注册成跟在后面的分片任务；返回整点微步。 */
export function registerHourlySimPipeline(
  scheduler: SimScheduler,
  deps: HourlySimPipelineDeps,
): readonly HourlySimStepDefinition[] {
  const steps = createHourlySimPipeline(deps);
  for (const step of steps) {
    scheduler.registerHourlyStep(step.name, step.run);
  }
  let assigner: TrafficAssigner | null = null;
  scheduler.registerHourlyTask('hourly_traffic', ({ state, gameHour, config }, hasTime) => {
    assigner ??= new TrafficAssigner(
      deps.config ?? config,
      deps.getExternalTrips,
      deps.getBorderPortTiles,
    );
    return assigner.run(state, gameHour, hasTime);
  });
  return steps;
}

function runHourlyPreMarketStages(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
  cfg: BalanceConfig,
): {
  readonly utilities: UtilitiesSummary;
  readonly serviceCoverage: ServiceCoverageSummary;
  readonly nearbyMall: NearbyMallSummary;
} {
  applyVacatingProgress(state, simNowMs, cfg);
  const utilities = ensureUtilitiesFresh(state, cfg);
  const serviceCoverage = ensureServiceCoverageFresh(state, cfg);
  advanceServiceGraceOnlineHour(
    state,
    resolveIsOffline(state, deps),
    cfg,
    resolveCityLevel(state, deps),
  );
  ensureEnvTerrainFresh(state, deps.terrain, cfg);
  refreshDynamicEnvironment(state, deps.terrain, cfg);
  const nearbyMall = ensureNearbyMallFresh(state, cfg);
  return { utilities, serviceCoverage, nearbyMall };
}

function runHourlyMarketAndMaintStages(
  state: CitySimState,
  simNowMs: number,
  resolvedHour: number,
  deps: HourlySimPipelineDeps,
  cfg: BalanceConfig,
): {
  readonly market: LocalMarketResult;
  readonly maintenance: CityMaintenanceBreakdown;
  readonly ledgerEntry: HourlyLedgerEntry | null;
  readonly eligibleIncomeCents: number;
} {
  const market = computeLocalMarket(state, cfg, resolveExternalInput(state, simNowMs, deps));
  return {
    market,
    ...settleHourlyMarketAndMaintenance(state, resolvedHour, market, deps, cfg),
  };
}

function runHourlyGrowthAndEvalStages(
  state: CitySimState,
  params: {
    deps: HourlySimPipelineDeps;
    cityLevel: number;
    climate: Climate;
    hourSlot: number;
    simNowMs: number;
    citySeed: number;
    config: BalanceConfig;
  },
) {
  const { deps, cityLevel, climate, hourSlot, simNowMs, citySeed, config } = params;
  state.simHourCount += 1;
  const demandBars = computeDemandBars(state, deps.terrain, cityLevel, config);
  const growth = stepBuildingGrowth(state, {
    terrain: deps.terrain,
    cityLevel,
    climate,
    simNowMs,
    citySeed,
    config,
  });
  const jobSwitch = stepDailyJobSwitch(state, hourSlot, config);
  const dailyEval = stepDailyBuildingEvaluation(state, {
    terrain: deps.terrain,
    cityLevel,
    hourSlot,
    simNowMs,
    citySeed,
    config,
  });
  return { demandBars, growth, jobSwitch, dailyEval };
}

/**
 * 同步一次性执行完整整点模拟，包括这个小时的交通分配（便于单测与机器人模拟直接观测每步输出）。
 */
export function runFullHourlyTick(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
  gameHour?: number,
): FullHourlyTickResult {
  const cfg = deps.config ?? BALANCE_CONFIG_V1;
  const cityLevel = resolveCityLevel(state, deps);
  const climate: Climate = deps.climate ?? 'temperate';
  const citySeed = deps.citySeed ?? 1;
  const resolvedHour = gameHour ?? Math.trunc(state.simTime / cfg.time.calendar.secPerGameHour);
  const hoursPerDay = cfg.time.calendar.gameHoursPerDay;
  const hourSlot = ((resolvedHour % hoursPerDay) + hoursPerDay) % hoursPerDay;

  const pre = runHourlyPreMarketStages(state, simNowMs, deps, cfg);
  const fin = runHourlyMarketAndMaintStages(state, simNowMs, resolvedHour, deps, cfg);
  const moveInOut = stepPopulationMoveInOut(state, cityLevel, cfg);
  const education = stepEducationAdvance(state, cfg);
  const jobMatching = stepJobMatching(state, cfg);
  const satisfaction = recomputeResidentialSatisfaction(state, cfg);
  const tail = runHourlyGrowthAndEvalStages(state, {
    deps,
    cityLevel,
    climate,
    hourSlot,
    simNowMs,
    citySeed,
    config: cfg,
  });
  const xpGain = applyHourlyXpGain(
    state,
    { cityLevel, simNowMs, eligibleIncomeCents: fin.eligibleIncomeCents, config: cfg },
    deps,
  );
  new TrafficAssigner(cfg, deps.getExternalTrips, deps.getBorderPortTiles).run(
    state,
    resolvedHour,
    () => true,
  );

  return {
    gameHour: resolvedHour,
    ...pre,
    market: fin.market,
    maintenance: fin.maintenance,
    moveInOut,
    education,
    jobMatching,
    satisfaction,
    ...tail,
    ledgerEntry: fin.ledgerEntry,
    xpGain,
  };
}
