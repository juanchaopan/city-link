import { describe, expect, it } from 'vitest';
import { SimScheduler } from './scheduler';
import { createCitySimState } from './sim-state';

const HOUR_SEC = 60;

/** 一个每片用 1 ms、要做 `slices` 片的任务，和一个不花时间的整点步骤，都把经过记下来。 */
function createTaskRun(slices: number) {
  let clockMs = 0;
  const log: string[] = [];
  const scheduler = new SimScheduler({ nowMs: () => clockMs });
  const state = createCitySimState({ simTime: 0 });
  scheduler.registerHourlyStep('step', ({ gameHour }) => {
    log.push(`step:${String(gameHour)}`);
  });
  const done = new Map<number, number>();
  scheduler.registerHourlyTask('task', ({ gameHour }, hasTime) => {
    for (;;) {
      clockMs += 1;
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
  return { log, tick, getClockMs: () => clockMs };
}

describe('分片任务', () => {
  it('没做完时排在下一小时的步骤前面', () => {
    const { log, tick } = createTaskRun(20);
    // 第一帧补做当前小时的任务
    tick(0);
    expect(log).toEqual([]);
    tick(HOUR_SEC);
    tick(HOUR_SEC);
    for (let frame = 0; frame < 100; frame++) tick(0);
    expect(log).toEqual(['task:0', 'step:1', 'task:1', 'step:2', 'task:2']);
  });

  it('后面没有排队时每帧最多用 1 ms，排着下一小时时可以用完帧预算', () => {
    const { tick, getClockMs } = createTaskRun(100);
    tick(0);
    const idleStart = getClockMs();
    tick(0);
    expect(getClockMs() - idleStart).toBe(1);
    tick(HOUR_SEC);
    const busyStart = getClockMs();
    tick(0);
    expect(getClockMs() - busyStart).toBe(4);
  });

  it('任务不算进整点步骤的数目，没做完时计入排队', () => {
    const { tick } = createTaskRun(3);
    expect(tick(0)).toMatchObject({ hourlyStepsRun: 0, pendingHourlySteps: 1 });
    tick(0);
    expect(tick(0)).toMatchObject({ hourlyStepsRun: 0, pendingHourlySteps: 0 });
  });
});
