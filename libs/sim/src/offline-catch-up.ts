/**
 * 离线补算：玩家回来以后，把离开的这段时间补上，城市接着在线时的样子往前走。
 *
 * 四个阶段依次是升学、按日推进、按小时细算和一次交通分配。钱、经验、账本由服务端的离线记录结算，
 * 这里一概不动；满意度和售出率保持离开时的值。整个过程拆成很多小步，每帧做几步，
 * 分几次做、每次做多少，都不影响结果。补算途中不能存档，不能让别的代码改这座城，也不能同时算别的城。
 */

import { computeDemandBars } from './building-demand';
import { beginBuildingEvaluation, runBuildingEvaluationSlice } from './building-evaluation';
import { beginBuildingGrowth, runBuildingGrowthSlice } from './building-growth';
import type { BalanceConfig } from './config/types';
import { floorDiv, mulDivFloor } from './fixed-math';
import {
  evaluationContextOf,
  growthContextOf,
  hourSlotOf,
  resolveCityParams,
  resolveExternalInput,
} from './hourly-deps';
import type { CatchUpStepDeps, HourlySimPipelineDeps } from './hourly-deps';
import { createTrafficAssigner } from './hourly-pipeline';
import {
  createFrozenMarketSteps,
  createHourlySteps,
  createJobMatchingSteps,
  createRefreshSteps,
} from './hourly-steps';
import type { HourlySimStepDefinition } from './hourly-steps';
import { freezeSaleRates } from './local-market';
import {
  catchUpProgressPercent,
  isCatchUpTooSlow,
  PACE_CHECK_DAY_STEPS,
  planOfflineCatchUp,
  shortenCatchUpDetail,
} from './offline-catch-up-plan';
import type { CatchUpDone, CatchUpPlan } from './offline-catch-up-plan';
import {
  beginDailyJobSwitch,
  runJobSwitchSlice,
  stepEducationAdvance,
  stepPopulationMoveInOut,
} from './population-sim';
import { SimScheduler } from './scheduler';
import type { SimSchedulerEvent, SimTaskContext } from './scheduler';
import type { CitySimState } from './sim-state';
import { refreshTransitLines } from './transit-refresh';

/** 一小步最多试几个长楼的候选格。 */
const GROWTH_TRIES_PER_STEP = 32;
/** 一小步最多判几栋楼、最多改几栋。 */
const EVALUATIONS_PER_STEP = 500;
const REBUILDS_PER_STEP = 50;
/** 一小步最多给几栋住宅换岗。 */
const SWITCH_HOUSES_PER_STEP = 250;

type CatchUpSteps = Generator<undefined, void>;

/** 补算到哪个时刻。 */
export interface OfflineCatchUpTarget {
  /** 补完以后的 `state.simTime`（秒）。 */
  readonly simTime: number;
  /** 同一时刻的服务端时间（毫秒）；中间每一步的时刻从它往回推。 */
  readonly serverMs: number;
}

/** 补算中新长出来或升了星、现在还在的楼，按编号升序。 */
export interface CatchUpBuildingChanges {
  readonly newBuildingIds: readonly number[];
  readonly starUpgradedIds: readonly number[];
}

/** 一步结束的时刻：城市里的第几个小时、第几秒，和对应的服务端时间。 */
interface StepMoment {
  readonly gameHour: number;
  readonly simTime: number;
  readonly simNowMs: number;
}

const NO_CHANGES: CatchUpBuildingChanges = { newBuildingIds: [], starUpgradedIds: [] };

/** 一次离线补算；调用方每帧调一次 `run`，直到 `isDone`。 */
export class OfflineCatchUp {
  /** 补算中发生的工程完工、拆除和搬空等事件，按先后排。 */
  readonly events: SimSchedulerEvent[] = [];

  private readonly state: CitySimState;
  private readonly deps: HourlySimPipelineDeps;
  private readonly config: BalanceConfig;
  private readonly target: OfflineCatchUpTarget;
  private readonly startHour: number;
  private readonly endHour: number;
  private readonly starsAtDeparture: ReadonlyMap<number, number>;
  private readonly realtime: SimScheduler;
  private readonly steps: CatchUpSteps;
  private plan: CatchUpPlan;
  private done: CatchUpDone = { education: false, daySteps: 0, detailHours: 0, trafficBps: 0 };
  private paceCheck: 'pending' | 'waiting' | 'closed' = 'pending';
  private percent = 0;
  private changes: CatchUpBuildingChanges | null = null;

  constructor(state: CitySimState, deps: HourlySimPipelineDeps, target: OfflineCatchUpTarget) {
    this.state = state;
    this.deps = deps;
    this.config = resolveCityParams(state, deps).config;
    this.target = target;
    this.startHour = this.hourOf(state.simTime);
    this.endHour = Math.max(this.startHour, this.hourOf(target.simTime));
    this.plan = planOfflineCatchUp(this.endHour - this.startHour, this.config);
    this.starsAtDeparture = new Map([...state.buildings.values()].map((b) => [b.id, b.stars]));
    this.realtime = this.createRealtimeScheduler();
    this.steps = this.runAll();
  }

  /** 做完了百分之几，0 到 100，只增不减。 */
  get progress(): number {
    return this.percent;
  }

  get isDone(): boolean {
    return this.changes !== null;
  }

  /** 已经做了几个日步，该用 `reportElapsed` 报一次用掉的时间了；不报也能接着补。 */
  get needsPaceCheck(): boolean {
    return this.paceCheck === 'waiting';
  }

  /** 新长出来或升了星的楼；补完才有。 */
  get buildingChanges(): CatchUpBuildingChanges {
    return this.changes ?? NO_CHANGES;
  }

  /**
   * 接着补，至少做一小步，做到 `hasTime` 返回 false 为止；返回有没有全部补完。
   *
   * 该报用掉的时间时会先停一次，让调用方来得及在细算开始前缩短它。
   */
  run(hasTime: () => boolean): boolean {
    const wasWaiting = this.needsPaceCheck;
    do {
      if (this.steps.next().done) return true;
      if (this.needsPaceCheck && !wasWaiting) return false;
    } while (hasTime());
    return false;
  }

  /** 报告从开始到现在一共用了多少毫秒；照这个速度太慢时，细算缩短，省下来的用一个日步补。 */
  reportElapsed(elapsedMs: number): void {
    if (!this.needsPaceCheck) return;
    this.paceCheck = 'closed';
    if (isCatchUpTooSlow(this.plan, this.done, elapsedMs)) {
      this.plan = shortenCatchUpDetail(this.plan, this.config);
    }
  }

  /** 时钟每看一次走一格，每一帧的预算只有一格，所以线路一次只更新一条。 */
  private createRealtimeScheduler(): SimScheduler {
    const { deps, config } = this;
    let reads = 0;
    const nowMs = (): number => {
      reads += 1;
      return reads;
    };
    return new SimScheduler({ nowMs, frameBudgetMs: 1, terrain: deps.terrain, config });
  }

  private *runAll(): CatchUpSteps {
    if (this.plan.awayHours > 0) {
      const stepDeps = yield* this.prepare();
      const hour = yield* this.runDaySteps(stepDeps);
      yield* this.runDetailHours(stepDeps, hour);
      yield* this.finishDueWork(this.momentAt(this.target.simTime));
      yield* this.assignTraffic();
    }
    this.state.simTime = this.target.simTime;
    this.changes = this.listBuildingChanges();
    this.percent = 100;
  }

  /** 按离开时的城市固定售出率，再一次升完离开这段时间的学。 */
  private *prepare(): Generator<undefined, CatchUpStepDeps> {
    const { state, config, deps, plan } = this;
    const departure = this.momentOfHour(this.startHour);
    yield* this.runSteps(createRefreshSteps(deps), departure);
    const external = resolveExternalInput(state, departure.simNowMs, deps);
    const frozenSaleRates = yield* freezeSaleRates(state, config, external);
    yield;
    stepEducationAdvance(state, config, plan.awayHours);
    state.simHourCount += plan.skippedHours;
    this.record({ education: true });
    yield;
    return { ...deps, frozenSaleRates };
  }

  /** 按日推进，返回推到了第几个小时。 */
  private *runDaySteps(deps: CatchUpStepDeps): Generator<undefined, number> {
    let hour = this.startHour + this.plan.skippedHours;
    // 缩短细算会在最后加一个日步，所以每次都看最新的计划
    for (let i = 0; i < this.plan.dayStepHours.length; i++) {
      const hours = this.plan.dayStepHours[i] ?? 0;
      hour += hours;
      yield* this.runDayStep(this.momentOfHour(hour), hours, deps);
      this.record({ daySteps: i + 1 });
      if (i + 1 === PACE_CHECK_DAY_STEPS) this.paceCheck = 'waiting';
      yield;
    }
    this.paceCheck = 'closed';
    return hour;
  }

  /** 从第 `fromHour` 个小时逐小时细算到最后。 */
  private *runDetailHours(deps: CatchUpStepDeps, fromHour: number): CatchUpSteps {
    const hourlySteps = createHourlySteps(deps);
    for (let hour = fromHour + 1; hour <= this.endHour; hour++) {
      const moment = this.momentOfHour(hour);
      yield* this.finishDueWork(moment);
      yield* this.runSteps(hourlySteps, moment);
      this.record({ detailHours: hour - fromHour });
    }
  }

  /** 一个日步：到期的先了结，再重算、搬家、找工作、长楼、判定、换岗，各按 `hours` 个小时的量。 */
  private *runDayStep(moment: StepMoment, hours: number, deps: CatchUpStepDeps): CatchUpSteps {
    const { state, config } = this;
    const { gameHour, simNowMs } = moment;
    const { cityLevel } = resolveCityParams(state, deps);
    yield* this.finishDueWork(moment);
    yield* this.runSteps([...createRefreshSteps(deps), ...createFrozenMarketSteps(deps)], moment);
    stepPopulationMoveInOut(state, cityLevel, config, hours);
    yield;
    yield* this.runSteps(createJobMatchingSteps(deps), moment);

    state.simHourCount += hours;
    computeDemandBars(state, deps.terrain, cityLevel, config);
    yield;
    const growth = beginBuildingGrowth(state, growthContextOf(state, simNowMs, deps), hours);
    while (growth && !runBuildingGrowthSlice(growth, GROWTH_TRIES_PER_STEP)) yield;
    yield;

    const context = evaluationContextOf(state, simNowMs, gameHour, deps);
    const evaluation = beginBuildingEvaluation(state, { ...context, hours });
    while (!runBuildingEvaluationSlice(evaluation, EVALUATIONS_PER_STEP, REBUILDS_PER_STEP)) {
      yield;
    }
    yield;

    const jobSwitch = beginDailyJobSwitch(state, hourSlotOf(gameHour, config), config, hours);
    while (jobSwitch && !runJobSwitchSlice(jobSwitch, SWITCH_HOUSES_PER_STEP)) yield;
  }

  /** 补完以后把前一天的交通按城里现在的样子做一遍；当天的等下一个第 0 小时再开始。 */
  private *assignTraffic(): CatchUpSteps {
    const { state, deps, config, endHour } = this;
    const { gameHoursPerDay } = config.time.calendar;
    const yesterday = floorDiv(endHour, gameHoursPerDay) - 1;
    const steps = createTrafficAssigner(deps, config).redoPastDay(state, yesterday);
    while (!steps.next().done) {
      const localHour = state.traffic.day?.localHour ?? 0;
      this.record({ trafficBps: mulDivFloor(localHour, 10_000, gameHoursPerDay) });
      yield;
    }
  }

  private hourOf(simTime: number): number {
    return floorDiv(Math.trunc(simTime), this.config.time.calendar.secPerGameHour);
  }

  private momentAt(simTime: number): StepMoment {
    const { target } = this;
    const simNowMs = Math.trunc(target.serverMs - (target.simTime - simTime) * 1_000);
    return { gameHour: this.hourOf(simTime), simTime, simNowMs };
  }

  private momentOfHour(gameHour: number): StepMoment {
    return this.momentAt(gameHour * this.config.time.calendar.secPerGameHour);
  }

  /** 把时刻推到这一步结束，了结到期的工程、拆除、搬空和长楼，并更新路网和线路。 */
  private *finishDueWork({ simTime, simNowMs }: StepMoment): CatchUpSteps {
    const { state, config, realtime, events } = this;
    state.simTime = simTime;
    events.push(...realtime.tick(state, simNowMs).events);
    yield;
    for (let left = state.transitLines.size; left > 0; left--) {
      const lineIds = refreshTransitLines(state, config, () => false);
      if (lineIds.length === 0) continue;
      const change = { lineIds, activatedStationIds: [], removedStationIds: [] };
      events.push({ type: 'transit_lines_changed', ...change });
      yield;
    }
  }

  /** 依次做每一步；能再拆的一片一片做。 */
  private *runSteps(
    steps: readonly HourlySimStepDefinition[],
    { gameHour, simNowMs }: StepMoment,
  ): CatchUpSteps {
    const { state, config, events } = this;
    const context: SimTaskContext = { state, simNowMs, gameHour, config, events };
    for (const { run, slices } of steps) {
      if (slices) yield* slices(context);
      else run(context);
      yield;
    }
  }

  /** 记下又做完了什么；缩短计划不会让进度往回走，没补完时最多 99。 */
  private record(change: Partial<CatchUpDone>): void {
    this.done = { ...this.done, ...change };
    const percent = Math.min(99, catchUpProgressPercent(this.plan, this.done));
    this.percent = Math.max(this.percent, percent);
  }

  private listBuildingChanges(): CatchUpBuildingChanges {
    const newBuildingIds: number[] = [];
    const starUpgradedIds: number[] = [];
    for (const { id, stars } of this.state.buildings.values()) {
      const before = this.starsAtDeparture.get(id);
      if (before === undefined) newBuildingIds.push(id);
      else if (stars > before) starUpgradedIds.push(id);
    }
    const ascending = (a: number, b: number): number => a - b;
    return {
      newBuildingIds: newBuildingIds.sort(ascending),
      starUpgradedIds: starUpgradedIds.sort(ascending),
    };
  }
}
