import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { registerHourlySimPipeline, runFullHourlyTick } from './hourly-pipeline';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  decodeCitySave,
  encodeCitySave,
  exportCitySave,
  loadCitySaveIntoState,
} from './save-codec';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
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

function makeRoadTiles(x0: number, y0: number, len: number): number[] {
  return Array.from({ length: len }, (_, i) => tileIndexOf(x0 + i, y0));
}

function makeUtilityPlant(id: number, subtype: string, x: number, y: number): SyncFacilityObject {
  return {
    id,
    kind: 'utility_plant',
    subtype,
    level: 1,
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  };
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
    upsertFacility(state, makeUtilityPlant(2, 'waterPlant', 10, 21));
    upsertFacility(state, makeUtilityPlant(3, 'thermalPowerPlant', 13, 21));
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

  it('整点流程按顺序写入 24h 环形账本并累加经验与里程碑', () => {
    const terrain = makeFlatTerrain();
    const state = createCitySimState({ level: 1, money: 5_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: makeRoadTiles(10, 20, 20),
    });
    upsertFacility(state, makeUtilityPlant(2, 'waterPlant', 10, 21));
    upsertFacility(state, makeUtilityPlant(3, 'thermalPowerPlant', 13, 21));
    rebuildRoadGridAndGraph(state);
    upsertBuilding(state, {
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
      residentsByEdu: [400, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertBuilding(state, {
      id: 11,
      type: 'industrial',
      anchorX: 14,
      anchorY: 18,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'mineral',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [400, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    state.jobAssignments = [
      {
        residentialId: 10,
        employerId: 11,
        edu: 0,
        count: 400,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];

    for (let h = 1; h <= 26; h++) {
      const tick = runFullHourlyTick(
        state,
        h * 60_000,
        { terrain, debitHourlyMaintenance: true },
        h,
      );
      expect(tick.ledgerEntry).not.toBeNull();
      expect(tick.xpGain.totalXp).toBeGreaterThan(0);
    }

    expect(state.recentHourlyLedger).toHaveLength(24);
    expect(state.recentHourlyLedger[0]?.gameHour).toBe(3);
    expect(state.recentHourlyLedger[23]?.gameHour).toBe(26);
    expect(state.xpTotal).toBeGreaterThanOrEqual(110);
    expect(state.xp).toBeGreaterThanOrEqual(110);
    expect(state.xpLevelAt[1]).toBeGreaterThan(0);
    // creditTax 不提前置位 firstTaxReported，仅在调用方上报完成后置位并随 CTSV v7 持久化
    expect(state.firstTaxReported).toBe(false);

    state.firstTaxReported = true;
    const encoded = encodeCitySave(exportCitySave(state));
    const reloaded = loadCitySaveIntoState(decodeCitySave(encoded.bytes), BALANCE_CONFIG_V1, 1);
    expect(reloaded.firstTaxReported).toBe(true);
  });
});
