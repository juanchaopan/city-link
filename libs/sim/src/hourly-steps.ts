/**
 * 整点任务的每个小步，以及离线补算按日推进时和它共用的几组小步。
 *
 * 依赖里带着 `frozenSaleRates` 时是离线补算，不记账、不走公共服务的等待期、不升学，
 * 满意度和售出率保持离开时的值。
 */

import {
  computeDemandBars,
  stepBuildingGrowth,
  stepDailyBuildingEvaluation,
} from './building-growth';
import {
  ensureNearbyMallFresh,
  refreshEnvDynamicInSteps,
  refreshEnvTerrainInSteps,
  refreshUtilitiesInSteps,
} from './city-utilities-env';
import type { BalanceConfig } from './config/types';
import { applyHourlyXpGain, settleHour } from './hourly-accounting';
import {
  evaluationContextOf,
  growthContextOf,
  hourSlotOf,
  resolveCityParams,
  resolveExternalInput,
} from './hourly-deps';
import type { CatchUpStepDeps, HourlySimPipelineDeps, HourlyStepDeps } from './hourly-deps';
import {
  applyFrozenSaleRates,
  beginHourlyLocalMarketPhase,
  finishHourlyLocalMarketPhase,
} from './local-market';
import type { HourlyLocalMarketSession } from './local-market';
import {
  beginJobMatchingSession,
  isJobMatchingSessionValid,
  stepDailyJobSwitch,
  stepEducationAdvance,
  stepJobMatchingAssignSlice,
  stepJobMatchingTierPath,
  stepPopulationMoveInOut,
} from './population-sim';
import type { JobMatchingSession } from './population-sim';
import {
  advanceServiceGraceOnlineHour,
  recomputeResidentialSatisfactionSlice,
} from './satisfaction-sim';
import type { SimStepHandler, SimTaskContext } from './scheduler';
import { ensureServiceCoverageFresh } from './service-coverage';
import { applyVacatingProgress, getBuildingDenseIndex } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { ensureTrafficExhaustFresh } from './traffic-exhaust';

/** 单个命名整点微步定义。 */
export interface HourlySimStepDefinition {
  readonly name: string;
  readonly run: SimStepHandler;
  /** 很长的一步还能再拆开做，全部拆完和 `run` 一次的结果相同；中途不能改这座城，也不能算别的城。 */
  readonly slices?: (ctx: SimTaskContext) => Generator<undefined, void>;
}

type RunStep = (ctx: SimTaskContext, config: BalanceConfig) => void;
type RunSlices = (ctx: SimTaskContext, config: BalanceConfig) => Generator<undefined, void>;

/** 找工作按住宅分成几片。 */
const JOB_ASSIGN_SLICES = 4;

/** 公共服务的在线等待期走一个小时；离线时不走。 */
export function advanceServiceGrace(state: CitySimState, deps: HourlySimPipelineDeps): void {
  const { cityLevel, config } = resolveCityParams(state, deps);
  const isOffline =
    typeof deps.isOffline === 'function' ? deps.isOffline(state) : deps.isOffline === true;
  advanceServiceGraceOnlineHour(state, isOffline, config, cityLevel);
}

/** 让每一步都用注入的配置；没有注入时用调度器给的。 */
function createStepFactory(
  deps: HourlySimPipelineDeps,
): (name: string, run: RunStep) => HourlySimStepDefinition {
  return (name, run) => ({
    name,
    run: (ctx) => {
      run(ctx, deps.config ?? ctx.config);
    },
  });
}

/** 能再拆开的一步；`run` 把拆开的部分接着做完。 */
function createSlicedStepFactory(
  deps: HourlySimPipelineDeps,
): (name: string, runSlices: RunSlices) => HourlySimStepDefinition {
  return (name, runSlices) => {
    const slices = (ctx: SimTaskContext): Generator<undefined, void> =>
      runSlices(ctx, deps.config ?? ctx.config);
    const run = (ctx: SimTaskContext): void => {
      const steps = slices(ctx);
      while (!steps.next().done);
    };
    return { name, run, slices };
  };
}

/**
 * 标脏的重算：供应、公共服务覆盖、环境和就近商场；没有标脏的直接跳过。
 *
 * 每一层都要扫整张地图，满城时一层要好几毫秒，所以能再拆开。
 * `onCoverageFresh` 在公共服务覆盖更新以后马上调用。
 */
export function createRefreshSteps(
  deps: HourlySimPipelineDeps,
  onCoverageFresh?: (state: CitySimState) => void,
): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  const slicedStep = createSlicedStepFactory(deps);
  return [
    slicedStep('hourly_utilities', function* ({ state, simNowMs }, config) {
      applyVacatingProgress(state, simNowMs, config);
      getBuildingDenseIndex(state);
      yield;
      yield* refreshUtilitiesInSteps(state, config);
      yield;
      ensureServiceCoverageFresh(state, config);
      onCoverageFresh?.(state);
    }),
    slicedStep('hourly_env_terrain', ({ state }, config) =>
      refreshEnvTerrainInSteps(state, deps.terrain, config),
    ),
    slicedStep('hourly_env_dynamic', function* ({ state }, config) {
      // 拥堵尾气是环境分的一种来源，先对到最近一次发布的车流
      ensureTrafficExhaustFresh(state, config);
      yield;
      yield* refreshEnvDynamicInSteps(state, deps.terrain, config);
    }),
    step('hourly_nearby_mall', ({ state }, config) => {
      ensureNearbyMallFresh(state, config);
    }),
  ];
}

/** 找工作：准备、四档最短路、分片分配。 */
export function createJobMatchingSteps(deps: HourlySimPipelineDeps): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  let session: JobMatchingSession | null = null;
  const runTier =
    (tier: number): RunStep =>
    ({ state }) => {
      if (session?.state !== state || !isJobMatchingSessionValid(session)) {
        session = null;
        return;
      }
      stepJobMatchingTierPath(session, tier);
    };
  const runAssignSlice =
    (slice: number): RunStep =>
    ({ state }) => {
      if (session?.state !== state) {
        session = null;
        return;
      }
      stepJobMatchingAssignSlice(session, slice, JOB_ASSIGN_SLICES);
      if (slice === JOB_ASSIGN_SLICES - 1 || session.aborted) session = null;
    };
  return [
    step('hourly_job_match_prep', ({ state }, config) => {
      session = beginJobMatchingSession(state, config, true).session;
    }),
    ...[0, 1, 2, 3].map((tier) => step(`hourly_job_match_tier_${String(tier)}`, runTier(tier))),
    ...Array.from({ length: JOB_ASSIGN_SLICES }, (_, slice) =>
      step(`hourly_job_match_assign_${String(slice)}`, runAssignSlice(slice)),
    ),
  ];
}

/** 补算时的市场步：按固定的售出率给每栋楼定星级。 */
export function createFrozenMarketSteps(deps: CatchUpStepDeps): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  return [
    step('hourly_local_market_frozen', ({ state }, config) => {
      applyFrozenSaleRates(state, deps.frozenSaleRates, config);
    }),
  ];
}

/** 在线时的市场步：匹配供需，再收税、扣维护费、记账；`recordIncome` 收到这个小时能换经验的收入。 */
function createLocalMarketSteps(
  deps: HourlySimPipelineDeps,
  recordIncome: (cents: number) => void,
): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  let session: HourlyLocalMarketSession | null = null;
  return [
    step('hourly_local_market_supply', ({ state, simNowMs }, config) => {
      const external = resolveExternalInput(state, simNowMs, deps);
      session = beginHourlyLocalMarketPhase(state, config, external);
    }),
    step('hourly_local_market_tax', ({ state, gameHour }, config) => {
      const active = session?.state === state ? session : null;
      session = null;
      if (!active) {
        recordIncome(0);
        return;
      }
      const market = finishHourlyLocalMarketPhase(active);
      recordIncome(settleHour(state, gameHour, market, deps, config).eligibleIncomeCents);
    }),
  ];
}

function createSatisfactionSteps(deps: HourlySimPipelineDeps): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  return [0, 1].map((slice) =>
    step(`hourly_satisfaction_${String(slice)}`, ({ state }, config) => {
      recomputeResidentialSatisfactionSlice(state, slice, 2, config);
    }),
  );
}

/** 长楼、换岗和升降判定，都按这个小时的量做；`finishHour` 在判定以后收尾。 */
function createBuildingSteps(
  deps: HourlySimPipelineDeps,
  finishHour?: RunStep,
): HourlySimStepDefinition[] {
  const step = createStepFactory(deps);
  return [
    step('hourly_growth', ({ state, simNowMs }, config) => {
      const growth = { ...growthContextOf(state, simNowMs, deps), config };
      state.simHourCount += 1;
      computeDemandBars(state, deps.terrain, growth.cityLevel, config);
      stepBuildingGrowth(state, growth);
    }),
    step('hourly_job_switch', ({ state, gameHour }, config) => {
      stepDailyJobSwitch(state, hourSlotOf(gameHour, config), config);
    }),
    step('hourly_daily_eval', (ctx, config) => {
      const { state, simNowMs, gameHour } = ctx;
      const evaluation = evaluationContextOf(state, simNowMs, gameHour, deps);
      stepDailyBuildingEvaluation(state, { ...evaluation, config });
      finishHour?.(ctx, config);
    }),
  ];
}

/**
 * 一个游戏小时的全部小步（水电燃气 → 公共服务覆盖与等待期 → 地形环境 → 动态环境 → 就近商场 →
 * 本城市场与税收 → 小时维护费与账本 → 搬进搬出 → 升学 → 找工作分档最短路与分配 → 满意度 →
 * 需求与长楼 → 轮转换岗与升降判定 → 小时经验）。
 */
export function createHourlySteps(deps: HourlyStepDeps): readonly HourlySimStepDefinition[] {
  const { frozenSaleRates } = deps;
  const step = createStepFactory(deps);
  const moveInOut = step('hourly_move_in_out', ({ state }, config) => {
    stepPopulationMoveInOut(state, resolveCityParams(state, deps).cityLevel, config);
  });
  if (frozenSaleRates) {
    return [
      ...createRefreshSteps(deps),
      ...createFrozenMarketSteps({ ...deps, frozenSaleRates }),
      moveInOut,
      ...createJobMatchingSteps(deps),
      ...createBuildingSteps(deps),
    ];
  }

  let eligibleIncomeCents = 0;
  return [
    ...createRefreshSteps(deps, (state) => {
      advanceServiceGrace(state, deps);
    }),
    ...createLocalMarketSteps(deps, (cents) => {
      eligibleIncomeCents = cents;
    }),
    moveInOut,
    step('hourly_education', ({ state }, config) => {
      stepEducationAdvance(state, config);
    }),
    ...createJobMatchingSteps(deps),
    ...createSatisfactionSteps(deps),
    ...createBuildingSteps(deps, ({ state, simNowMs }, config) => {
      const { cityLevel } = resolveCityParams(state, deps);
      applyHourlyXpGain(state, { cityLevel, simNowMs, eligibleIncomeCents, config }, deps);
      eligibleIncomeCents = 0;
    }),
  ];
}
