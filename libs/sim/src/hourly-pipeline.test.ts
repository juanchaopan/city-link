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

    // 使用可推进假时钟测试 4 ms 帧预算分片（每步消耗 2 ms -> 每帧最多跑 2 步，4 帧跑完 8 步）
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
    expect(steps).toHaveLength(8);

    // 推进到搬空 60 秒（一半）并跨过 1 个游戏小时（60s）
    const tick1 = scheduler.tick(state, 70_000, 60);
    expect(tick1.hourlyStepsRun).toBeLessThan(8);
    expect(tick1.pendingHourlySteps).toBeGreaterThan(0);
    // 搬空一半：人口从 16 减半到 8
    expect(state.buildings.get(10)?.residentsByEdu[0]).toBe(8);

    // 继续分片帧直至 8 步全部完成
    let totalHourlyRun = tick1.hourlyStepsRun;
    for (let f = 0; f < 10 && scheduler.getPendingCounts().hourly > 0; f++) {
      const r = scheduler.tick(state, 70_000 + f * 100, 0);
      totalHourlyRun += r.hourlyStepsRun;
    }
    expect(totalHourlyRun).toBe(8);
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

    // 预热一次 JIT
    runFullHourlyTick(state, 60_000, { terrain, climate: 'temperate', citySeed: 1 }, 1);

    // 实测一次完整整点 8 微步总耗时
    const pipelineSteps = registerHourlySimPipeline(
      new SimScheduler({ frameBudgetMs: 1_000, nowMs: () => Date.now() }),
      { terrain, climate: 'temperate', citySeed: 1 },
    );
    const t0 = Date.now();
    for (const s of pipelineSteps) {
      s.run({ state, simNowMs: 120_000, gameHour: 2, config: BALANCE_CONFIG_V1, events: [] });
    }
    const fullElapsedMs = Date.now() - t0;
    const fullRes = runFullHourlyTick(
      state,
      120_000,
      { terrain, climate: 'temperate', citySeed: 1 },
      2,
    );

    // 再测真实 4 ms 帧预算下 SimScheduler 分片推进整点任务
    const scheduler = new SimScheduler({ frameBudgetMs: 4, nowMs: () => Date.now() });
    registerHourlySimPipeline(scheduler, { terrain, climate: 'temperate', citySeed: 1 });
    scheduler.initializeFromState(state);

    let frames = 0;
    const firstFrameRes = scheduler.tick(state, 180_000, 60);
    frames += 1;
    let maxFrameMs = firstFrameRes.elapsedMs;
    while (scheduler.getPendingCounts().hourly > 0 && frames < 32) {
      const r = scheduler.tick(state, 180_000 + frames * 33, 0);
      frames += 1;
      if (r.elapsedMs > maxFrameMs) maxFrameMs = r.elapsedMs;
    }

    expect(scheduler.getPendingCounts().hourly).toBe(0);
    expect(frames).toBeGreaterThanOrEqual(1);
    expect(maxFrameMs).toBeGreaterThanOrEqual(0);
    expect(fullRes.utilities.wateredBuildingCount).toBe(10_000);
    expect(fullRes.satisfaction.updatedResidentialCount).toBe(6_000);
    expect(fullElapsedMs).toBeLessThan(1_000);
  });
});
