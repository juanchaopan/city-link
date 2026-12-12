/**
 * 整点 8 微步分片模拟管道（HourlySimPipeline）。
 *
 * 将每个游戏小时的完整模拟拆为 8 个原子微步注册到 `SimScheduler`，在 4 ms 帧预算内跨帧平滑执行；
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
  recomputeEnvironmentField,
  recomputeNearbyMallMask,
  recomputeResidentialSatisfaction,
  recomputeUtilities,
} from './city-utilities-env';
import type {
  NearbyMallSummary,
  SatisfactionUpdateSummary,
  UtilitiesSummary,
} from './city-utilities-env';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { computeLocalMarket } from './local-market';
import type { LocalMarketExternalInput, LocalMarketResult } from './local-market';
import {
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatching,
  stepPopulationMoveInOut,
} from './population-sim';
import type {
  DailyJobSwitchSummary,
  EducationAdvanceSummary,
  JobMatchingSummary,
  MoveInOutSummary,
} from './population-sim';
import type { SimScheduler, SimStepHandler, SimTaskContext } from './scheduler';
import { applyVacatingProgress } from './sim-helpers';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';

/** 整点 8 微步管道依赖注入项。 */
export interface HourlySimPipelineDeps {
  readonly terrain: SimTerrainView;
  readonly getCityLevel?: (state: CitySimState) => number;
  readonly climate?: Climate;
  readonly citySeed?: number;
  readonly getExternalMarketInput?: (state: CitySimState) => LocalMarketExternalInput | undefined;
  /** 是否在整点市场步后直接将本小时四类税收计入 `state.money` 与 `state.localNetSinceAck`（默认 true）。 */
  readonly creditHourlyTax?: boolean;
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
  readonly nearbyMall: NearbyMallSummary;
  readonly market: LocalMarketResult;
  readonly moveInOut: MoveInOutSummary;
  readonly education: EducationAdvanceSummary;
  readonly jobMatching: JobMatchingSummary;
  readonly satisfaction: SatisfactionUpdateSummary;
  readonly demandBars: [number, number, number, number];
  readonly growth: BuildingGrowthResult;
  readonly jobSwitch: DailyJobSwitchSummary;
  readonly dailyEval: DailyBuildingEvalResult;
}

function resolveCityLevel(state: CitySimState, deps: HourlySimPipelineDeps): number {
  return deps.getCityLevel ? deps.getCityLevel(state) : state.level;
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
  market: LocalMarketResult,
  deps: HourlySimPipelineDeps,
): void {
  if (deps.creditHourlyTax === false || market.totalHourlyTax <= 0) return;
  state.money += market.totalHourlyTax;
  state.localNetSinceAck += market.totalHourlyTax;
  if (!state.firstTaxReported) {
    state.firstTaxReported = true;
  }
}

function runGrowthAndEvalStep(
  ctx: SimTaskContext,
  deps: HourlySimPipelineDeps,
  climate: Climate,
  citySeed: number,
): void {
  const cfg = deps.config ?? ctx.config;
  const cityLevel = resolveCityLevel(ctx.state, deps);
  const hoursPerDay = cfg.time.calendar.gameHoursPerDay;
  const hourSlot = ((ctx.gameHour % hoursPerDay) + hoursPerDay) % hoursPerDay;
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
  stepDailyJobSwitch(ctx.state, hourSlot, cfg);
  stepDailyBuildingEvaluation(ctx.state, {
    terrain: deps.terrain,
    cityLevel,
    hourSlot,
    simNowMs: ctx.simNowMs,
    citySeed,
    config: cfg,
  });
}

/**
 * 构造固定 8 个原子整点微步数组（水电 → 环境与就近商场 → 本城市场 → 搬进搬出 → 升学 → 找工作 → 基础满意度 → 需求/长楼/轮转判定与换岗）。
 */
export function createHourlySimPipeline(
  deps: HourlySimPipelineDeps,
): readonly HourlySimStepDefinition[] {
  const climate: Climate = deps.climate ?? 'temperate';
  const citySeed = deps.citySeed ?? 1;
  const cfgOf = (ctx: SimTaskContext): BalanceConfig => deps.config ?? ctx.config;
  const step = (name: string, run: SimStepHandler): HourlySimStepDefinition => ({ name, run });

  return [
    step('hourly_utilities', (ctx) => {
      const cfg = cfgOf(ctx);
      applyVacatingProgress(ctx.state, ctx.simNowMs, cfg);
      recomputeUtilities(ctx.state, cfg);
    }),
    step('hourly_env_and_mall', (ctx) => {
      const cfg = cfgOf(ctx);
      recomputeEnvironmentField(ctx.state, deps.terrain, cfg);
      recomputeNearbyMallMask(ctx.state, cfg);
    }),
    step('hourly_local_market', (ctx) => {
      const cfg = cfgOf(ctx);
      const market = computeLocalMarket(
        ctx.state,
        cfg,
        resolveExternalInput(ctx.state, ctx.simNowMs, deps),
      );
      applyHourlyTaxCredit(ctx.state, market, deps);
    }),
    step('hourly_move_in_out', (ctx) => {
      stepPopulationMoveInOut(ctx.state, resolveCityLevel(ctx.state, deps), cfgOf(ctx));
    }),
    step('hourly_education', (ctx) => {
      stepEducationAdvance(ctx.state, cfgOf(ctx));
    }),
    step('hourly_job_matching', (ctx) => {
      stepJobMatching(ctx.state, cfgOf(ctx));
    }),
    step('hourly_satisfaction', (ctx) => {
      recomputeResidentialSatisfaction(ctx.state, cfgOf(ctx));
    }),
    step('hourly_growth_and_eval', (ctx) => {
      runGrowthAndEvalStep(ctx, deps, climate, citySeed);
    }),
  ];
}

/** 将整点 8 个微步按顺序注册到 `SimScheduler`。 */
export function registerHourlySimPipeline(
  scheduler: SimScheduler,
  deps: HourlySimPipelineDeps,
): readonly HourlySimStepDefinition[] {
  const steps = createHourlySimPipeline(deps);
  for (const step of steps) {
    scheduler.registerHourlyStep(step.name, step.run);
  }
  return steps;
}

/**
 * 同步一次性执行完整 8 步整点模拟（便于单测与机器人模拟直接观测每步输出）。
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

  applyVacatingProgress(state, simNowMs, cfg);
  const utilities = recomputeUtilities(state, cfg);
  recomputeEnvironmentField(state, deps.terrain, cfg);
  const nearbyMall = recomputeNearbyMallMask(state, cfg);

  const market = computeLocalMarket(state, cfg, resolveExternalInput(state, simNowMs, deps));
  applyHourlyTaxCredit(state, market, deps);

  const moveInOut = stepPopulationMoveInOut(state, cityLevel, cfg);
  const education = stepEducationAdvance(state, cfg);
  const jobMatching = stepJobMatching(state, cfg);
  const satisfaction = recomputeResidentialSatisfaction(state, cfg);

  state.simHourCount += 1;
  const demandBars = computeDemandBars(state, deps.terrain, cityLevel, cfg);
  const growth = stepBuildingGrowth(state, {
    terrain: deps.terrain,
    cityLevel,
    climate,
    simNowMs,
    citySeed,
    config: cfg,
  });
  const jobSwitch = stepDailyJobSwitch(state, hourSlot, cfg);
  const dailyEval = stepDailyBuildingEvaluation(state, {
    terrain: deps.terrain,
    cityLevel,
    hourSlot,
    simNowMs,
    citySeed,
    config: cfg,
  });

  return {
    gameHour: resolvedHour,
    utilities,
    nearbyMall,
    market,
    moveInOut,
    education,
    jobMatching,
    satisfaction,
    demandBars,
    growth,
    jobSwitch,
    dailyEval,
  };
}
