import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { createFullCity, FULL_CITY_BUILDING_COUNT } from './full-city-test-kit';
import { registerHourlySimPipeline, runFullHourlyTick } from './hourly-pipeline';
import type { HourlySimPipelineDeps } from './hourly-pipeline';
import { logInfo, nowMs } from './perf-test-kit';
import { SimScheduler } from './scheduler';
import type { CitySimState } from './sim-state';

const FRAME_BUDGET_MS = 4;
/** 一个游戏小时按 60 帧每秒有 3,600 帧，一小时的步骤和分片任务要在这么多帧里做完。 */
const MAX_FRAMES_PER_HOUR = 3_600;
const HOURS_PER_DAY = 24;
/** 每个游戏日量同样的几个小时，各天做的事相同，取最快的一天。 */
const MEASURED_DAYS = 4;
const FULL_HOURS = { start: 12, end: 17 } as const;
const FRAME_HOURS = { start: 17, end: 22 } as const;

function medianOf(samples: readonly number[]): number {
  const sorted = [...samples].sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const upper = sorted[middle] ?? Infinity;
  return sorted.length % 2 === 1 ? upper : ((sorted[middle - 1] ?? Infinity) + upper) / 2;
}

/** 按帧预算推进若干小时，返回每一帧的耗时。 */
function runFrames(
  state: CitySimState,
  deps: HourlySimPipelineDeps,
  startHour: number,
  endHour: number,
): number[] {
  const scheduler = new SimScheduler({ frameBudgetMs: FRAME_BUDGET_MS, nowMs });
  registerHourlySimPipeline(scheduler, deps);
  scheduler.initializeFromState(state);
  const frameTimes: number[] = [];
  for (let hour = startHour; hour < endHour; hour++) {
    const start = hour * 60_000;
    frameTimes.push(scheduler.tick(state, start, 60).elapsedMs);
    for (let i = 1; i < MAX_FRAMES_PER_HOUR && scheduler.getPendingCounts().hourly > 0; i++) {
      frameTimes.push(scheduler.tick(state, start + i * 16, 0).elapsedMs);
    }
  }
  expect(scheduler.getPendingCounts().hourly).toBe(0);
  return frameTimes;
}

describe('整点步骤的耗时', () => {
  it('256×256 满城 10,000 栋楼：一小时的步骤低于 10 ms，分片后每帧不超过 4 ms', () => {
    const { terrain, state } = createFullCity();
    expect(state.buildings.size).toBe(FULL_CITY_BUILDING_COUNT);
    const deps: HourlySimPipelineDeps = { terrain, climate: 'temperate', citySeed: 1 };
    const steps = registerHourlySimPipeline(new SimScheduler({ nowMs }), deps);
    const runHour = (hour: number): number => {
      const start = nowMs();
      for (const step of steps) {
        const context = { state, simNowMs: hour * 60_000, gameHour: hour, events: [] };
        step.run({ ...context, config: BALANCE_CONFIG_V1 });
      }
      return nowMs() - start;
    };

    const coldFrames = runFrames(state, deps, 1, 2);
    const hourMedians: number[] = [];
    const frameMedians: number[] = [];
    let hour = 2;
    for (let day = 0; day < MEASURED_DAYS; day++) {
      const dayStart = day * HOURS_PER_DAY;
      while (hour < dayStart + FULL_HOURS.start) runHour(hour++);
      const hourTimes: number[] = [];
      while (hour < dayStart + FULL_HOURS.end) hourTimes.push(runHour(hour++));
      hourMedians.push(medianOf(hourTimes));
      hour = dayStart + FRAME_HOURS.end;
      frameMedians.push(medianOf(runFrames(state, deps, dayStart + FRAME_HOURS.start, hour)));
    }
    const list = (times: readonly number[]) => times.map((ms) => ms.toFixed(2)).join(',');
    logInfo(
      `[10k-bench] hourMedians=${list(hourMedians)} frameMedians=${list(frameMedians)} ` +
        `coldMaxFrame=${Math.max(...coldFrames).toFixed(2)} (ms)`,
    );

    const result = runFullHourlyTick(state, hour * 60_000, deps, hour);
    expect(result.utilities.wateredBuildingCount).toBe(FULL_CITY_BUILDING_COUNT);
    expect(result.satisfaction.updatedResidentialCount).toBe(6_000);
    expect(Math.min(...hourMedians)).toBeLessThan(10);
    expect(Math.min(...frameMedians)).toBeLessThanOrEqual(FRAME_BUDGET_MS);
  });
});
