import type { SyncBuilding } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { registerHourlySimPipeline, runFullHourlyTick } from './hourly-pipeline';
import type { HourlySimPipelineDeps } from './hourly-pipeline';
import { logInfo, nowMs } from './perf-test-kit';
import { rebuildRoadGridAndGraph } from './road-graph';
import { SimScheduler } from './scheduler';
import { allocateObjectId, SIM_MAP_SIZE, upsertBuilding, upsertFacility } from './sim-state';
import type { CitySimState } from './sim-state';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { TransitTestCity } from './transit-test-kit';

const BUILDING_COUNT = 10_000;
const FRAME_BUDGET_MS = 4;
/** 一个游戏小时按 60 帧每秒有 3,600 帧，一小时的步骤和分片任务要在这么多帧里做完。 */
const MAX_FRAMES_PER_HOUR = 3_600;
const HOURS_PER_DAY = 24;
/** 每个游戏日量同样的几个小时，各天做的事相同，取最快的一天。 */
const MEASURED_DAYS = 4;
const FULL_HOURS = { start: 12, end: 17 } as const;
const FRAME_HOURS = { start: 17, end: 22 } as const;

function addRiverAndForest(terrain: SimTerrainView): void {
  for (let y = 0; y < SIM_MAP_SIZE; y++) {
    for (let x = 248; x <= 252; x++) {
      terrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.RIVER;
    }
    if (y >= 60) continue;
    for (let x = 220; x < 245; x++) {
      terrain.surface[tileIndexOf(x, y)] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0);
    }
  }
}

function addUtilityPlant(
  state: CitySimState,
  subtype: 'waterPlant' | 'solarPowerPlant',
  y: number,
): void {
  upsertFacility(state, {
    id: allocateObjectId(state),
    kind: 'utility_plant',
    subtype,
    level: 3,
    anchorX: 214,
    anchorY: y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

/** 十栋楼里六栋住宅、一栋零售、一栋商务、两栋工业。 */
function makeBuilding(id: number, x: number, y: number, order: number): SyncBuilding {
  const isHome = order < 6;
  const isShop = order === 6 || order === 7;
  const type = isHome ? 'residential' : isShop ? 'commercial' : 'industrial';
  const shopCategory = order === 6 ? 'retail' : 'businessService';
  return {
    id,
    type,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: isHome ? 'residential' : isShop ? shopCategory : 'consumerGood',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: isHome ? [10, 4, 2, 0] : [0, 0, 0, 0],
    jobsByStars: isHome ? [0, 0, 0, 0] : [12, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function addBuildings(state: CitySimState): void {
  let count = 0;
  for (let roadY = 2; count < BUILDING_COUNT; roadY += 5) {
    for (const y of [roadY + 1, roadY + 3]) {
      for (let x = 4; x <= 210 && count < BUILDING_COUNT; x += 2) {
        upsertBuilding(state, makeBuilding(allocateObjectId(state), x, y, count % 10));
        count += 1;
      }
    }
  }
}

function createFullCity(): TransitTestCity {
  const city = createTransitTestCity();
  const { state, terrain } = city;
  addRiverAndForest(terrain);
  for (let y = 2; y <= 247; y += 5) {
    layRoad(city, [
      [2, y],
      [213, y],
    ]);
  }
  for (const x of [2, 213]) {
    const column = [
      [x, 2],
      [x, 247],
    ] as const;
    layRoad(city, column, 'four_lane');
  }
  for (let i = 0; i < 10; i++) {
    addUtilityPlant(state, 'waterPlant', 2 + i * 10);
    addUtilityPlant(state, 'solarPowerPlant', 102 + i * 10);
  }
  rebuildRoadGridAndGraph(state);
  addBuildings(state);
  return city;
}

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
    expect(state.buildings.size).toBe(BUILDING_COUNT);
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
    expect(result.utilities.wateredBuildingCount).toBe(BUILDING_COUNT);
    expect(result.satisfaction.updatedResidentialCount).toBe(6_000);
    expect(Math.min(...hourMedians)).toBeLessThan(10);
    expect(Math.min(...frameMedians)).toBeLessThanOrEqual(FRAME_BUDGET_MS);
  });
});
