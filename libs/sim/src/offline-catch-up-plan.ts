/** 离线补算怎么分步：离开多少小时要走几个日步、细算几个小时，进度怎么算，太慢时怎么缩短。 */

import type { BalanceConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';

/** 做完这么多个日步以后，推算一次总耗时。 */
export const PACE_CHECK_DAY_STEPS = 3;

/** 推算的总耗时超过这么多毫秒就缩短细算。 */
const SLOW_CATCH_UP_MS = 10_000;

/** 每一种步骤算多少进度。 */
const STEP_WEIGHTS = { education: 1, dayStep: 3, detailHour: 1, traffic: 30 } as const;

/** 一次补算要走的步骤。 */
export interface CatchUpPlan {
  /** 离开的小时数；升学按它算，不受补算天数上限约束。 */
  readonly awayHours: number;
  /** 超出补算天数上限、跳过不补的小时数，在最前面。 */
  readonly skippedHours: number;
  /** 每个日步有几个小时，按先后排。 */
  readonly dayStepHours: readonly number[];
  /** 最后逐小时细算的小时数。 */
  readonly detailHours: number;
}

/** 已经做完的步骤。 */
export interface CatchUpDone {
  readonly education: boolean;
  readonly daySteps: number;
  readonly detailHours: number;
  /** 交通分配做完了多少（万分比）。 */
  readonly trafficBps: number;
}

/** 离开 `awayHours` 个小时怎么补：零头的日步在最前面，最后一步落在现在。 */
export function planOfflineCatchUp(awayHours: number, { time }: BalanceConfig): CatchUpPlan {
  const { gameHoursPerDay } = time.calendar;
  const simulatedHours = Math.min(awayHours, time.offlineSimMaxGameDays * gameHoursPerDay);
  const detailHours = Math.min(simulatedHours, time.offlineDetailGameHours);
  const hoursByDay = simulatedHours - detailHours;
  const fullDays = floorDiv(hoursByDay, gameHoursPerDay);
  const partialHours = hoursByDay - fullDays * gameHoursPerDay;
  const fullDaySteps = new Array<number>(fullDays).fill(gameHoursPerDay);
  return {
    awayHours,
    skippedHours: awayHours - simulatedHours,
    dayStepHours: partialHours > 0 ? [partialHours, ...fullDaySteps] : fullDaySteps,
    detailHours,
  };
}

/** 把细算缩短到退路的小时数，省下来的小时合成最后一个日步。 */
export function shortenCatchUpDetail(plan: CatchUpPlan, { time }: BalanceConfig): CatchUpPlan {
  const detailHours = Math.min(plan.detailHours, time.offlineDetailDegradedGameHours);
  const savedHours = plan.detailHours - detailHours;
  if (savedHours === 0) return plan;
  return { ...plan, dayStepHours: [...plan.dayStepHours, savedHours], detailHours };
}

function sumWeights({ education, daySteps, detailHours, trafficBps }: CatchUpDone): number {
  return (
    (education ? STEP_WEIGHTS.education : 0) +
    daySteps * STEP_WEIGHTS.dayStep +
    detailHours * STEP_WEIGHTS.detailHour +
    mulDivFloor(trafficBps, STEP_WEIGHTS.traffic, 10_000)
  );
}

/** 这份计划全部做完时的样子。 */
function allDone({ dayStepHours, detailHours }: CatchUpPlan): CatchUpDone {
  return { education: true, daySteps: dayStepHours.length, detailHours, trafficBps: 10_000 };
}

/** 做完了百分之几，0 到 100。 */
export function catchUpProgressPercent(plan: CatchUpPlan, done: CatchUpDone): number {
  return clampInt(mulDivFloor(sumWeights(done), 100, sumWeights(allDone(plan))), 0, 100);
}

/** 按已经用掉的毫秒数推算补完一共要多久；一步都没做完时按还没开始算，返回 0。 */
export function estimateCatchUpTotalMs(
  plan: CatchUpPlan,
  done: CatchUpDone,
  elapsedMs: number,
): number {
  const doneWeight = sumWeights(done);
  if (doneWeight === 0) return 0;
  return mulDivFloor(Math.max(0, Math.trunc(elapsedMs)), sumWeights(allDone(plan)), doneWeight);
}

/** 按这个速度补完要不要太久。 */
export function isCatchUpTooSlow(plan: CatchUpPlan, done: CatchUpDone, elapsedMs: number): boolean {
  return estimateCatchUpTotalMs(plan, done, elapsedMs) > SLOW_CATCH_UP_MS;
}
