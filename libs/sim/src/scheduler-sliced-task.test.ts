import { describe, expect, it } from 'vitest';
import { DEFAULT_FRAME_BUDGET_MS, SimScheduler } from './scheduler';
import { createCitySimState } from './sim-state';

const HOUR_SEC = 60;

interface TaskRunOptions {
  /** 每个小时的任务要做几片。 */
  readonly slices: number;
  readonly sliceMs?: number;
  /** 整点步骤用的时间。 */
  readonly stepMs?: number;
}

/** 一个要做很多片的任务和一个整点步骤，做完的先后都记下来。 */
function createTaskRun({ slices, sliceMs = 1, stepMs = 0 }: TaskRunOptions) {
  let clockMs = 0;
  const log: string[] = [];
  const scheduler = new SimScheduler({ nowMs: () => clockMs });
  const state = createCitySimState({ simTime: 0 });
  scheduler.registerHourlyStep('step', ({ gameHour }) => {
    clockMs += stepMs;
    log.push(`step:${String(gameHour)}`);
  });
  const done = new Map<number, number>();
  scheduler.registerHourlyTask('task', ({ gameHour }, hasTime) => {
    for (;;) {
      clockMs += sliceMs;
      const finished = (done.get(gameHour) ?? 0) + 1;
      done.set(gameHour, finished);
      if (finished >= slices) {
        log.push(`task:${String(gameHour)}`);
        return true;
      }
      if (!hasTime()) return false;
    }
  });
  let simSeconds = 0;
  const tick = (seconds: number) => {
    simSeconds += seconds;
    return scheduler.tick(state, simSeconds * 1_000, seconds);
  };
  return { log, tick };
}

describe('分片任务', () => {
  it('没做完时排在下一小时的步骤前面', () => {
    const { log, tick } = createTaskRun({ slices: 20 });
    // 第一帧补做当前小时的任务
    tick(0);
    expect(log).toEqual([]);
    tick(HOUR_SEC);
    tick(HOUR_SEC);
    for (let frame = 0; frame < 100; frame++) tick(0);
    expect(log).toEqual(['task:0', 'step:1', 'task:1', 'step:2', 'task:2']);
  });

  it('后面没有排队时每帧最多用 1 ms，排着下一小时时可以用完帧预算', () => {
    const { tick } = createTaskRun({ slices: 100 });
    tick(0);
    expect(tick(0).elapsedMs).toBe(1);
    tick(HOUR_SEC);
    expect(tick(0).elapsedMs).toBe(DEFAULT_FRAME_BUDGET_MS);
  });

  it('剩下的时间不够做一步时就停，不超过帧预算', () => {
    const { tick } = createTaskRun({ slices: 1_000, sliceMs: 0.3 });
    tick(0);
    tick(HOUR_SEC);
    const { elapsedMs } = tick(0);
    expect(elapsedMs).toBeGreaterThan(DEFAULT_FRAME_BUDGET_MS - 1);
    expect(elapsedMs).toBeLessThanOrEqual(DEFAULT_FRAME_BUDGET_MS);
  });

  it('整点步骤用了 1 ms 以上时，任务等下一帧再做；用得少就接着做', () => {
    const slow = createTaskRun({ slices: 1, stepMs: 1.5 });
    slow.tick(0);
    expect(slow.tick(HOUR_SEC)).toMatchObject({ elapsedMs: 1.5, budgetExhausted: true });
    expect(slow.log).toEqual(['task:0', 'step:1']);
    slow.tick(0);
    expect(slow.log).toEqual(['task:0', 'step:1', 'task:1']);

    const quick = createTaskRun({ slices: 1, stepMs: 0.5 });
    quick.tick(0);
    quick.tick(HOUR_SEC);
    expect(quick.log).toEqual(['task:0', 'step:1', 'task:1']);
  });

  it('任务用了 1 ms 以上才做完时，下一小时的步骤等下一帧再做', () => {
    const { log, tick } = createTaskRun({ slices: 3, stepMs: 1.5 });
    tick(0);
    tick(HOUR_SEC);
    expect(log).toEqual(['task:0']);
    tick(0);
    expect(log).toEqual(['task:0', 'step:1']);
  });

  it('任务不算进整点步骤的数目，没做完时计入排队', () => {
    const { tick } = createTaskRun({ slices: 3 });
    expect(tick(0)).toMatchObject({ hourlyStepsRun: 0, pendingHourlySteps: 1 });
    tick(0);
    expect(tick(0)).toMatchObject({ hourlyStepsRun: 0, pendingHourlySteps: 0 });
  });
});
