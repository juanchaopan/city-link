import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { registerHourlySimPipeline, runFullHourlyTick } from './hourly-pipeline';
import { rebuildRoadGridAndGraph } from './road-graph';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { encodeTerrainSurfaceByte, TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 一个游戏小时按 60 帧每秒有 3,600 帧，一小时的步骤和分片任务要在这么多帧里做完。 */
const MAX_FRAMES_PER_HOUR = 3_600;

function makeFlatTerrain(size = SIM_MAP_SIZE): SimTerrainView {
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  heights.fill(1);
  surface.fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function makeRoadTiles(x0: number, y0: number, len: number, dx = 1, dy = 0): number[] {
  const tiles: number[] = [];
  for (let i = 0; i < len; i++) tiles.push(tileIndexOf(x0 + i * dx, y0 + i * dy));
  return tiles;
}

function makeFacility(spec: {
  id: number;
  kind: SyncFacilityObject['kind'];
  subtype: string;
  x: number;
  y: number;
  level?: number;
}): SyncFacilityObject {
  return {
    id: spec.id,
    kind: spec.kind,
    subtype: spec.subtype,
    level: spec.level ?? 3,
    anchorX: spec.x,
    anchorY: spec.y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
}

function makeBenchBuilding(id: number, bx: number, by: number, mod: number): SyncBuilding {
  if (mod < 6) {
    return {
      id,
      type: 'residential',
      anchorX: bx,
      anchorY: by,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'residential',
      variant: 0,
      styleSeed: id,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 4, 2, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
  }
  if (mod < 8) {
    return {
      id,
      type: 'commercial',
      anchorX: bx,
      anchorY: by,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: mod === 6 ? 'retail' : 'businessService',
      variant: 0,
      styleSeed: id,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
  }
  return {
    id,
    type: 'industrial',
    anchorX: bx,
    anchorY: by,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'consumerGood',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [0, 0, 0, 0],
    jobsByStars: [12, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function buildBenchTerrain(): SimTerrainView {
  const terrain = makeFlatTerrain();
  for (let y = 0; y < SIM_MAP_SIZE; y++) {
    for (let x = 248; x <= 252; x++) {
      terrain.surface[tileIndexOf(x, y)] = TERRAIN_SURFACE.RIVER;
    }
    if (y >= 60) continue;
    for (let x = 220; x < 245; x++) {
      terrain.surface[tileIndexOf(x, y)] = encodeTerrainSurfaceByte(TERRAIN_SURFACE.LAND, true, 0);
    }
  }
  return terrain;
}

function populateBenchBuildings(
  state: ReturnType<typeof createCitySimState>,
  startId: number,
  targetCount: number,
): void {
  let nextId = startId;
  let count = 0;
  for (let row = 0; row < 49 && count < targetCount; row++) {
    const roadY = 2 + row * 5;
    for (const offsetY of [1, 3]) {
      const by = roadY + offsetY;
      if (by + 2 >= 255) continue;
      for (let bx = 4; bx <= 210 && count < targetCount; bx += 2) {
        upsertBuilding(state, makeBenchBuilding(nextId++, bx, by, count % 10));
        count += 1;
      }
    }
  }
}

function buildFull10kCity() {
  const terrain = buildBenchTerrain();
  const state = createCitySimState({ level: 8, money: 500_000_000 });
  let nextId = 1;
  for (let y = 2; y <= 247; y += 5) {
    addRoadSegment(state, {
      id: nextId++,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(2, y, 212, 1, 0),
    });
  }
  addRoadSegment(state, {
    id: nextId++,
    grade: 'four_lane',
    elevated: false,
    tiles: makeRoadTiles(2, 2, 246, 0, 1),
  });
  addRoadSegment(state, {
    id: nextId++,
    grade: 'four_lane',
    elevated: false,
    tiles: makeRoadTiles(213, 2, 246, 0, 1),
  });
  for (let i = 0; i < 10; i++) {
    upsertFacility(
      state,
      makeFacility({
        id: nextId++,
        kind: 'utility_plant',
        subtype: 'waterPlant',
        x: 214,
        y: 2 + i * 10,
      }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: nextId++,
        kind: 'utility_plant',
        subtype: 'solarPowerPlant',
        x: 214,
        y: 102 + i * 10,
      }),
    );
  }
  rebuildRoadGridAndGraph(state);
  populateBenchBuildings(state, nextId, 10_000);
  return { terrain, state };
}

function perfNow(): number {
  const perf = (globalThis as { performance?: { now: () => number } }).performance;
  return perf ? perf.now() : Date.now();
}

function logBenchInfo(msg: string): void {
  (globalThis as { console?: { info: (m: string) => void } }).console?.info(msg);
}

function runSchedulerHours(
  scheduler: SimScheduler,
  state: ReturnType<typeof createCitySimState>,
  startHour: number,
  hourCount: number,
): number[] {
  const frameTimes: number[] = [];
  for (let h = startHour; h < startHour + hourCount; h++) {
    const first = scheduler.tick(state, h * 60_000, 60);
    frameTimes.push(first.elapsedMs);
    let guard = 0;
    while (scheduler.getPendingCounts().hourly > 0 && guard < MAX_FRAMES_PER_HOUR) {
      guard += 1;
      frameTimes.push(scheduler.tick(state, h * 60_000 + guard * 16, 0).elapsedMs);
    }
  }
  return frameTimes;
}

describe('hourly-pipeline', () => {
  it('注册 8 个整点微步并按 4 ms 帧预算平滑跨帧执行，搬空期间人口与税线性减少且离线照常计时移除', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 3, money: 5_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    upsertFacility(
      state,
      makeFacility({ id: 2, kind: 'utility_plant', subtype: 'waterPlant', x: 10, y: 21, level: 1 }),
    );
    upsertFacility(
      state,
      makeFacility({
        id: 3,
        kind: 'utility_plant',
        subtype: 'thermalPowerPlant',
        x: 13,
        y: 21,
        level: 1,
      }),
    );
    rebuildRoadGridAndGraph(state);

    const house: SyncBuilding = {
      id: 10,
      type: 'residential',
      anchorX: 10,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [16, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'vacating',
      statusSince: 10_000,
    };
    const factory: SyncBuilding = {
      id: 11,
      type: 'industrial',
      anchorX: 14,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'mineral',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [16, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    };
    upsertBuilding(state, house);
    upsertBuilding(state, factory);
    state.jobAssignments = [
      {
        residentialId: 10,
        employerId: 11,
        edu: 0,
        count: 16,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];

    // 时钟每读一次前进 2 ms，一帧只够做一小步，要跨很多帧才做完
    let fakeClock = 0;
    const scheduler = new SimScheduler({
      frameBudgetMs: 4,
      nowMs: () => {
        fakeClock += 2;
        return fakeClock;
      },
    });
    const steps = registerHourlySimPipeline(scheduler, {
      terrain,
      climate: 'temperate',
      citySeed: 42,
    });
    expect(steps.length).toBeGreaterThanOrEqual(8);

    // 推进到搬空 60 秒（一半）并跨过 1 个游戏小时（60s）
    const tick1 = scheduler.tick(state, 70_000, 60);
    expect(tick1.hourlyStepsRun).toBeLessThan(steps.length);
    expect(tick1.pendingHourlySteps).toBeGreaterThan(0);
    // 搬空一半：人口从 16 减半到 8
    expect(state.buildings.get(10)?.residentsByEdu[0]).toBe(8);

    // 继续分片帧直至全部微步完成
    let totalHourlyRun = tick1.hourlyStepsRun;
    for (let f = 0; f < MAX_FRAMES_PER_HOUR && scheduler.getPendingCounts().hourly > 0; f++) {
      const r = scheduler.tick(state, 70_000 + f * 16, 0);
      totalHourlyRun += r.hourlyStepsRun;
    }
    expect(totalHourlyRun).toBe(steps.length);
    expect(scheduler.getPendingCounts().hourly).toBe(0);

    // 模拟离线跳过 120s 搬空到期（statusSince=10_000 -> 到期 130_000）
    const offlineTick = scheduler.tick(state, 131_000, 0);
    expect(offlineTick.events.some((e) => e.type === 'vacating_removed' && e.objectId === 10)).toBe(
      true,
    );
    expect(state.buildings.has(10)).toBe(false);
    expect(state.jobAssignments).toHaveLength(0);
  });

  it('256×256 满城（10,000 栋楼）整点管道与 4 ms 分片性能基准测试', () => {
    const { terrain, state } = buildFull10kCity();
    expect(state.buildings.size).toBe(10_000);

    // 首小时冷启动（完成初次水电/环境/商场与全城初次招工）
    const coldScheduler = new SimScheduler({ frameBudgetMs: 4, nowMs: perfNow });
    registerHourlySimPipeline(coldScheduler, { terrain, climate: 'temperate', citySeed: 1 });
    coldScheduler.initializeFromState(state);
    const coldFrames = runSchedulerHours(coldScheduler, state, 1, 1);
    const coldMaxFrameMs = Math.max(...coldFrames);
    expect(coldScheduler.getPendingCounts().hourly).toBe(0);

    // 预热 10 个稳态小时确保 V8 TurboFan 充分内联，消除首次编译尖峰
    const pipelineSteps = registerHourlySimPipeline(
      new SimScheduler({ frameBudgetMs: 1_000, nowMs: perfNow }),
      { terrain, climate: 'temperate', citySeed: 1 },
    );
    for (let w = 2; w <= 11; w++) {
      for (const s of pipelineSteps) {
        s.run({ state, simNowMs: w * 60_000, gameHour: w, config: BALANCE_CONFIG_V1, events: [] });
      }
    }

    // 连续实测 5 个稳态完整整点（取中位数并记录分步耗时）
    const steadyFullSamples: number[] = [];
    const lastStepTimings: Record<string, number> = {};
    for (let h = 12; h < 17; h++) {
      const t0 = perfNow();
      for (const s of pipelineSteps) {
        const st0 = perfNow();
        s.run({ state, simNowMs: h * 60_000, gameHour: h, config: BALANCE_CONFIG_V1, events: [] });
        lastStepTimings[s.name] = Number((perfNow() - st0).toFixed(3));
      }
      steadyFullSamples.push(perfNow() - t0);
    }
    steadyFullSamples.sort((a, b) => a - b);
    const steadyMedianMs = steadyFullSamples[2] ?? 999;

    // 连续 5 个稳态小时实测 4 ms 帧预算 SimScheduler 分片每帧耗时
    const scheduler = new SimScheduler({ frameBudgetMs: 4, nowMs: perfNow });
    registerHourlySimPipeline(scheduler, { terrain, climate: 'temperate', citySeed: 1 });
    scheduler.initializeFromState(state);
    const frameTimes = runSchedulerHours(scheduler, state, 17, 5);
    expect(scheduler.getPendingCounts().hourly).toBe(0);

    // 校验 runFullHourlyTick 业务指标完整正确
    const fullRes = runFullHourlyTick(
      state,
      22 * 60_000,
      { terrain, climate: 'temperate', citySeed: 1 },
      22,
    );

    const steadyMaxFrameMs = Math.max(...frameTimes);
    const steadyAvgFrameMs = frameTimes.reduce((acc, v) => acc + v, 0) / frameTimes.length;
    const sortedFrames = [...frameTimes].sort((a, b) => a - b);
    const mid = sortedFrames.length >> 1;
    const steadyMedianFrameMs =
      sortedFrames.length % 2 === 1
        ? (sortedFrames[mid] ?? 999)
        : ((sortedFrames[mid - 1] ?? 999) + (sortedFrames[mid] ?? 999)) / 2;

    logBenchInfo(
      `[10k-bench] steadySamples=${steadyFullSamples.map((x) => x.toFixed(2)).join(',')} ` +
        `steadyMedian=${steadyMedianMs.toFixed(2)}ms ` +
        `steadyMaxFrame=${steadyMaxFrameMs.toFixed(2)}ms ` +
        `steadyAvgFrame=${steadyAvgFrameMs.toFixed(2)}ms ` +
        `steadyMedianFrame=${steadyMedianFrameMs.toFixed(2)}ms ` +
        `coldMaxFrame=${coldMaxFrameMs.toFixed(2)}ms (frames=${String(coldFrames.length)})`,
    );
    logBenchInfo(`[10k-bench] steps: ${JSON.stringify(lastStepTimings)}`);

    expect(fullRes.utilities.wateredBuildingCount).toBe(10_000);
    expect(fullRes.satisfaction.updatedResidentialCount).toBe(6_000);
    expect(steadyMedianMs).toBeLessThan(10);
    expect(steadyMedianFrameMs).toBeLessThanOrEqual(4);
  });

  it('advanceServiceGraceOnlineHour 遵循 deps.getCityLevel 解锁高等级服务等待期', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 1, money: 5_000_000 });
    expect(state.serviceGrace.hospital.unlocked).toBe(false);
    expect(state.serviceGrace.police.unlocked).toBe(false);

    runFullHourlyTick(state, 60_000, { terrain, getCityLevel: () => 4 }, 1);
    expect(state.serviceGrace.police.unlocked).toBe(true);
    expect(state.serviceGrace.hospital.unlocked).toBe(true);
    expect(state.serviceGrace.hospital.remainingOnlineHours).toBe(
      BALANCE_CONFIG_V1.growth.satisfaction.newServiceGraceGameHours - 1,
    );
  });
});
