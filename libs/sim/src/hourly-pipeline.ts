/**
 * 整点分片模拟管道（HourlySimPipeline）。
 *
 * 将每个游戏小时的完整模拟拆为细粒度原子微步注册到 `SimScheduler`，在 4 ms 帧预算内跨帧平滑执行；
 * 交通分配作为分片任务排在每个小时的微步之后；
 * 同时提供 `runFullHourlyTick` 供单元测试与无界面机器人模拟直接单次运行。
 */

import {
  computeDemandBars,
  stepBuildingGrowth,
  stepDailyBuildingEvaluation,
} from './building-growth';
import type { BuildingGrowthResult, DailyBuildingEvalResult } from './building-growth';
import {
  ensureEnvDynamicFresh,
  ensureNearbyMallFresh,
  ensureUtilitiesFresh,
} from './city-utilities-env';
import type { NearbyMallSummary, UtilitiesSummary } from './city-utilities-env';
import type { HourlyLedgerEntry } from './codec-economy';
import type { BalanceConfig } from './config/types';
import { applyHourlyXpGain, settleHour } from './hourly-accounting';
import {
  evaluationContextOf,
  growthContextOf,
  hourSlotOf,
  resolveCityParams,
  resolveExternalInput,
} from './hourly-deps';
import type { HourlySimPipelineDeps } from './hourly-deps';
import { advanceServiceGrace, createHourlySteps } from './hourly-steps';
import type { HourlySimStepDefinition } from './hourly-steps';
import type { HourlyXpGain } from './level-unlocks';
import { computeLocalMarket } from './local-market';
import type { LocalMarketResult } from './local-market';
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
import { recomputeResidentialSatisfaction } from './satisfaction-sim';
import type { SatisfactionUpdateSummary } from './satisfaction-sim';
import type { SimScheduler } from './scheduler';
import { ensureServiceCoverageFresh } from './service-coverage';
import type { CityMaintenanceBreakdown, ServiceCoverageSummary } from './service-coverage';
import { applyVacatingProgress } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { TrafficAssigner } from './traffic-assigner';
import { ensureTrafficExhaustFresh } from './traffic-exhaust';

export type { HourlySimPipelineDeps } from './hourly-deps';
export type { HourlySimStepDefinition } from './hourly-steps';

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

/** 按依赖创建一座城的交通分配。 */
export function createTrafficAssigner(
  deps: HourlySimPipelineDeps,
  config: BalanceConfig,
): TrafficAssigner {
  return new TrafficAssigner(config, deps.getExternalTrips, deps.getBorderPortTiles);
}

/** 将整点微步按顺序注册到 `SimScheduler`，再把交通分配注册成跟在后面的分片任务；返回整点微步。 */
export function registerHourlySimPipeline(
  scheduler: SimScheduler,
  deps: HourlySimPipelineDeps,
): readonly HourlySimStepDefinition[] {
  const steps = createHourlySteps(deps);
  for (const step of steps) {
    scheduler.registerHourlyStep(step.name, step.run);
  }
  let assigner: TrafficAssigner | null = null;
  scheduler.registerHourlyTask('hourly_traffic', ({ state, gameHour, config }, hasTime) => {
    assigner ??= createTrafficAssigner(deps, deps.config ?? config);
    return assigner.run(state, gameHour, hasTime);
  });
  return steps;
}

function refreshCityLayers(
  state: CitySimState,
  simNowMs: number,
  deps: HourlySimPipelineDeps,
  config: BalanceConfig,
): Pick<FullHourlyTickResult, 'utilities' | 'serviceCoverage' | 'nearbyMall'> {
  applyVacatingProgress(state, simNowMs, config);
  const utilities = ensureUtilitiesFresh(state, config);
  const serviceCoverage = ensureServiceCoverageFresh(state, config);
  advanceServiceGrace(state, deps);
  ensureTrafficExhaustFresh(state, config);
  ensureEnvDynamicFresh(state, deps.terrain, config);
  return { utilities, serviceCoverage, nearbyMall: ensureNearbyMallFresh(state, config) };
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
  const { cityLevel, config } = resolveCityParams(state, deps);
  const hour = gameHour ?? Math.trunc(state.simTime / config.time.calendar.secPerGameHour);

  const layers = refreshCityLayers(state, simNowMs, deps, config);
  const market = computeLocalMarket(state, config, resolveExternalInput(state, simNowMs, deps));
  const settled = settleHour(state, hour, market, deps, config);
  const { maintenance, ledgerEntry, eligibleIncomeCents } = settled;
  const moveInOut = stepPopulationMoveInOut(state, cityLevel, config);
  const education = stepEducationAdvance(state, config);
  const jobMatching = stepJobMatching(state, config);
  const satisfaction = recomputeResidentialSatisfaction(state, config);
  state.simHourCount += 1;
  const demandBars = computeDemandBars(state, deps.terrain, cityLevel, config);
  const growth = stepBuildingGrowth(state, growthContextOf(state, simNowMs, deps));
  const jobSwitch = stepDailyJobSwitch(state, hourSlotOf(hour, config), config);
  const dailyEval = stepDailyBuildingEvaluation(
    state,
    evaluationContextOf(state, simNowMs, hour, deps),
  );
  const xpParams = { cityLevel, simNowMs, eligibleIncomeCents, config };
  const xpGain = applyHourlyXpGain(state, xpParams, deps);
  createTrafficAssigner(deps, config).run(state, hour, () => true);

  return {
    gameHour: hour,
    ...layers,
    market,
    maintenance,
    moveInOut,
    education,
    jobMatching,
    satisfaction,
    demandBars,
    growth,
    jobSwitch,
    dailyEval,
    ledgerEntry,
    xpGain,
  };
}
