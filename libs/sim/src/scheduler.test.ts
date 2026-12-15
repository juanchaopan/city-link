import { describe, expect, it } from 'vitest';
import { cancelFacilityConstruction } from './facility-actions';
import { DEFAULT_FRAME_BUDGET_MS, SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  getRoadSegment,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from './sim-state';

function tile(x: number, y: number): number {
  return y * SIM_MAP_SIZE + x;
}

describe('scheduler', () => {
  it('实时阶段推进工程完工（含 >10 分钟标志）、拆除 10 秒到期移除、搬空楼到期与脏路网重建', () => {
    let clockMs = 0;
    const scheduler = new SimScheduler({ nowMs: () => clockMs });
    const state = createCitySimState();

    // 1) 短工期道路（600 秒 = 正好 10 分钟，不触发 >10 分钟标志）
    const shortRoadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tile(1, 1), tile(2, 1), tile(3, 1)],
      status: 'constructing',
    });
    upsertConstruction(state, {
      id: 100,
      objectId: shortRoadId,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 12_000,
      startedAt: 1_000,
      finishAt: 601_000, // 600s
      undoUntil: 11_000,
    });

    // 2) 长工期道路（601 秒 > 10 分钟，触发 exceedsMailThreshold）
    const longRoadId = addRoadSegment(state, {
      grade: 'highway',
      elevated: true,
      tiles: [tile(1, 5), tile(2, 5), tile(3, 5)],
      status: 'constructing',
    });
    upsertConstruction(state, {
      id: 101,
      objectId: longRoadId,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 255_000,
      startedAt: 1_000,
      finishAt: 602_000, // 601s
      undoUntil: 11_000,
    });

    // 3) 拆除中道路（10 秒撤销期：1000..11000）
    const demoRoadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tile(10, 10), tile(11, 10)],
      status: 'demolishing',
    });
    upsertConstruction(state, {
      id: 102,
      objectId: demoRoadId,
      kind: 'demolish',
      fromLevel: 1,
      toLevel: 0,
      paid: 0,
      startedAt: 1_000,
      finishAt: 11_000,
      undoUntil: 11_000,
    });

    // 4) 搬空中建筑（2 分钟 = 120,000 ms）
    upsertBuilding(state, {
      id: 200,
      type: 'residential',
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      doorRoadId: demoRoadId,
      category: 'res_low',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [8, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'vacating',
      statusSince: 1_000,
    });

    // 在撤销截止点 11,000 ms 处，拆除尚未生效（undoUntil < simNowMs 才移除）
    const t1 = scheduler.tick(state, 11_000);
    expect(getRoadSegment(state, demoRoadId)).toBeDefined();
    expect(t1.events.some((e) => e.type === 'road_graph_rebuilt')).toBe(true);
    expect(state.roadGraph.segmentComponent.has(demoRoadId)).toBe(true);
    expect(state.roadGraph.segmentComponent.has(shortRoadId)).toBe(false);

    // 在 11,100 ms（10.1 秒），拆除生效并重建路网图
    const t2 = scheduler.tick(state, 11_100);
    expect(getRoadSegment(state, demoRoadId)).toBeUndefined();
    expect(state.constructions.has(102)).toBe(false);
    expect(t2.events).toContainEqual({
      type: 'demolition_finalized',
      constructionId: 102,
      objectId: demoRoadId,
      finalizedAt: 11_100,
    });
    expect(t2.events.some((e) => e.type === 'road_graph_rebuilt')).toBe(true);
    expect(state.buildings.has(200)).toBe(true);

    // 在 121,000 ms（搬空 120 秒满），搬空建筑被移除
    const t3 = scheduler.tick(state, 121_000);
    expect(state.buildings.has(200)).toBe(false);
    expect(t3.events).toContainEqual({
      type: 'vacating_removed',
      objectId: 200,
      removedAt: 121_000,
    });

    // 在 602,000 ms，两条在建道路同时完工并并入通车路网图
    clockMs = 10;
    const t4 = scheduler.tick(state, 602_000);
    expect(getRoadSegment(state, shortRoadId)?.status).toBe('active');
    expect(getRoadSegment(state, longRoadId)?.status).toBe('active');
    expect(state.constructions.size).toBe(0);
    expect(state.roadGraph.segmentComponent.has(shortRoadId)).toBe(true);
    expect(state.roadGraph.segmentComponent.has(longRoadId)).toBe(true);

    const completed = t4.events.filter((e) => e.type === 'construction_completed');
    expect(completed).toEqual([
      {
        type: 'construction_completed',
        constructionId: 100,
        objectId: shortRoadId,
        kind: 'build',
        startedAt: 1_000,
        finishAt: 601_000,
        durationSec: 600,
        exceedsMailThreshold: false,
      },
      {
        type: 'construction_completed',
        constructionId: 101,
        objectId: longRoadId,
        kind: 'build',
        startedAt: 1_000,
        finishAt: 602_000,
        durationSec: 601,
        exceedsMailThreshold: true,
      },
    ]);
  });

  it('严格遵守 4 ms 帧预算分片执行整点与 24 小时槽位全天任务并跨帧续跑', () => {
    expect(DEFAULT_FRAME_BUDGET_MS).toBe(4);
    let clockMs = 0;
    const scheduler = new SimScheduler({ nowMs: () => clockMs });
    const state = createCitySimState({ simTime: 0 });
    const log: string[] = [];

    for (let i = 1; i <= 5; i++) {
      scheduler.registerHourlyStep(`h${String(i)}`, (ctx) => {
        clockMs += 1.5;
        log.push(`hourly:${String(ctx.gameHour)}:h${String(i)}`);
      });
    }
    scheduler.registerDailyStep(1, 'daily_slot_1', (ctx) => {
      clockMs += 1;
      log.push(`daily:${String(ctx.gameHour)}:slot1`);
    });
    scheduler.registerDailyStep(2, 'daily_slot_2', (ctx) => {
      clockMs += 1;
      log.push(`daily:${String(ctx.gameHour)}:slot2`);
    });

    // 推进 59 秒未跨整点，不入队
    const beforeHour = scheduler.tick(state, 59_000, 59);
    expect(beforeHour.hourlyStepsRun).toBe(0);
    expect(beforeHour.pendingHourlySteps).toBe(0);

    // 再推进 1 秒跨过第 1 游戏小时：帧预算 4 ms，每步耗时 1.5 ms -> 第 1 帧跑 3 步（累计 4.5 ms >= 4 ms）后让出
    const frame1 = scheduler.tick(state, 60_000, 1);
    expect(frame1.hourlyStepsRun).toBe(3);
    expect(frame1.dailyStepsRun).toBe(0);
    expect(frame1.pendingHourlySteps).toBe(2);
    expect(frame1.pendingDailySteps).toBe(1);
    expect(frame1.budgetExhausted).toBe(true);

    // 第 2 帧续跑剩余 2 个整点步（3.0 ms）+ 1 个槽位 1 的全天步（+1.0 ms = 4.0 ms）
    const frame2 = scheduler.tick(state, 60_033, 0);
    expect(frame2.hourlyStepsRun).toBe(2);
    expect(frame2.dailyStepsRun).toBe(1);
    expect(frame2.pendingHourlySteps).toBe(0);
    expect(frame2.pendingDailySteps).toBe(0);
    expect(frame2.budgetExhausted).toBe(false);

    expect(log).toEqual([
      'hourly:1:h1',
      'hourly:1:h2',
      'hourly:1:h3',
      'hourly:1:h4',
      'hourly:1:h5',
      'daily:1:slot1',
    ]);

    // 读档初始化后不会补跑历史整点
    const loaded = createCitySimState({ simTime: 60 * 50 });
    scheduler.initializeFromState(loaded);
    const afterLoad = scheduler.tick(loaded, 100_000, 0);
    expect(afterLoad.hourlyStepsRun).toBe(0);
    expect(afterLoad.pendingHourlySteps).toBe(0);
  });

  it('C1：短工期工程（5s 两车道）完工后立即激活通车且仅发一次完工事件，但在 10s undoUntil 内保留记录至超窗再移除', () => {
    const clockMs = 0;
    const scheduler = new SimScheduler({ nowMs: () => clockMs });
    const state = createCitySimState();
    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tile(5, 5), tile(6, 5)],
      status: 'constructing',
    });
    upsertConstruction(state, {
      id: 300,
      objectId: roadId,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 8_000,
      startedAt: 1_000,
      finishAt: 6_000, // 5s 完工
      undoUntil: 11_000, // 10s 撤销窗
    });

    // t = 6s：道路立刻激活通车，发 1 次 construction_completed，但工程记录保留至 11s
    const t6 = scheduler.tick(state, 6_000);
    expect(getRoadSegment(state, roadId)?.status).toBe('active');
    expect(state.constructions.has(300)).toBe(true);
    expect(t6.events.filter((e) => e.type === 'construction_completed')).toHaveLength(1);

    // t = 9.9s：不再重复发 construction_completed，工程记录仍保留以支持 10 秒全额撤销
    const t99 = scheduler.tick(state, 10_900);
    expect(state.constructions.has(300)).toBe(true);
    expect(t99.events.filter((e) => e.type === 'construction_completed')).toHaveLength(0);

    // t = 10.1s：超过 undoUntil 后自动清理工程记录
    const t101 = scheduler.tick(state, 11_100);
    expect(state.constructions.has(300)).toBe(false);
    expect(t101.events.filter((e) => e.type === 'construction_completed')).toHaveLength(0);
  });

  it('推进自生长新楼（60s）与低/中/高密度重建楼（60s/180s/360s）完工转 active', () => {
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState();
    const base = {
      type: 'residential' as const,
      anchorY: 5,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      stars: 1,
      residentsByEdu: [0, 0, 0, 0] as [number, number, number, number],
      jobsByStars: [0, 0, 0, 0] as [number, number, number, number],
      statusSince: 10_000,
    };

    upsertBuilding(state, { ...base, id: 1, anchorX: 1, density: 'low', status: 'constructing' });
    upsertBuilding(state, { ...base, id: 2, anchorX: 4, density: 'low', status: 'rebuilding' });
    upsertBuilding(state, { ...base, id: 3, anchorX: 7, density: 'medium', status: 'rebuilding' });
    upsertBuilding(state, { ...base, id: 4, anchorX: 10, density: 'high', status: 'rebuilding' });

    // 59.9s：全部尚未完工
    scheduler.tick(state, 69_900);
    expect(state.buildings.get(1)?.status).toBe('constructing');
    expect(state.buildings.get(2)?.status).toBe('rebuilding');

    // 60s：自生长新楼与低密重建楼完工
    const r60 = scheduler.tick(state, 70_000);
    expect(state.buildings.get(1)?.status).toBe('active');
    expect(state.buildings.get(2)?.status).toBe('active');
    expect(state.buildings.get(3)?.status).toBe('rebuilding');
    expect(state.buildings.get(4)?.status).toBe('rebuilding');
    expect(r60.events.filter((e) => e.type === 'building_completed')).toHaveLength(2);

    // 180s：中密重建楼完工，高密仍在重建
    const r180 = scheduler.tick(state, 190_000);
    expect(state.buildings.get(3)?.status).toBe('active');
    expect(state.buildings.get(4)?.status).toBe('rebuilding');
    expect(r180.events.filter((e) => e.type === 'building_completed')).toHaveLength(1);

    // 360s：高密重建楼完工
    const r360 = scheduler.tick(state, 370_000);
    expect(state.buildings.get(4)?.status).toBe('active');
    expect(r360.events.filter((e) => e.type === 'building_completed')).toHaveLength(1);
  });

  it('推进设施新造完工、按 pendingFacilityUpgrades 切换新厂型/占地并清理记录，以及 10s 拆除到期移除与受影响统计', () => {
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState({ level: 6 });

    // 连路道路 + 覆盖内住宅（供拆除受影响统计）
    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tile(10, 12), tile(11, 12), tile(12, 12), tile(13, 12), tile(14, 12)],
    });
    upsertBuilding(state, {
      id: 50,
      type: 'residential',
      anchorX: 13,
      anchorY: 10,
      width: 2,
      depth: 2,
      doorRoadId: roadId,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [16, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });

    // 1) 新造派出所（30s）
    upsertFacility(state, {
      id: 600,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: 1_000,
      finishAt: 31_000,
    });
    upsertConstruction(state, {
      id: 601,
      objectId: 600,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 600_000,
      startedAt: 1_000,
      finishAt: 31_000,
      undoUntil: 11_000,
    });

    // 2) 火电厂 Lv1 (2×2) 换种类升级为风电场 Lv2 (3×3)
    upsertFacility(state, {
      id: 700,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 30,
      anchorY: 30,
      width: 2,
      depth: 2,
      status: 'upgrading',
      startedAt: 1_000,
      finishAt: 301_000,
    });
    upsertConstruction(state, {
      id: 701,
      objectId: 700,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      paid: 4_200_000,
      startedAt: 1_000,
      finishAt: 301_000,
      undoUntil: 11_000,
    });
    state.pendingFacilityUpgrades.set(701, {
      constructionId: 701,
      facilityId: 700,
      fromSubtype: 'thermalPowerPlant',
      fromLevel: 1,
      fromAnchorX: 30,
      fromAnchorY: 30,
      fromWidth: 2,
      fromDepth: 2,
      toSubtype: 'windPowerPlant',
      toLevel: 2,
      toAnchorX: 30,
      toAnchorY: 30,
      toWidth: 3,
      toDepth: 3,
    });

    // 完工前：700 仍为旧火电 Lv1 2×2
    state.serviceCoverageDirty = false;
    state.utilitiesDirty = false;
    state.envDynamicDirty = false;
    scheduler.tick(state, 31_000);
    expect(state.facilities.get(600)?.status).toBe('active');
    expect(state.serviceCoverageDirty).toBe(true);
    expect(state.facilities.get(700)?.subtype).toBe('thermalPowerPlant');
    expect(state.facilities.get(700)?.width).toBe(2);
    expect(state.facilityGrid[tile(32, 32)]).toBe(0);

    // 301s：700 切换为风电场 Lv2 3×3，更新 facilityGrid 并清理 pendingFacilityUpgrades
    scheduler.tick(state, 301_000);
    const upgraded = state.facilities.get(700);
    expect(upgraded?.status).toBe('active');
    expect(upgraded?.subtype).toBe('windPowerPlant');
    expect(upgraded?.level).toBe(2);
    expect(upgraded?.width).toBe(3);
    expect(upgraded?.depth).toBe(3);
    expect(state.facilityGrid[tile(32, 32)]).toBe(700);
    expect(state.pendingFacilityUpgrades.has(701)).toBe(false);

    // 3) 拆除派出所 600：10s 撤销期满移除并标脏 + 产出受影响统计
    const police = state.facilities.get(600);
    if (!police) throw new Error('expected police');
    police.status = 'demolishing';
    upsertConstruction(state, {
      id: 800,
      objectId: 600,
      kind: 'demolish',
      fromLevel: 1,
      toLevel: 0,
      paid: 0,
      startedAt: 400_000,
      finishAt: 410_000,
      undoUntil: 410_000,
    });
    state.serviceCoverageDirty = false;
    state.utilitiesDirty = false;
    state.envDynamicDirty = false;

    const demoTick = scheduler.tick(state, 410_100);
    expect(state.facilities.has(600)).toBe(false);
    expect(state.facilityGrid[tile(10, 10)]).toBe(0);
    expect(state.serviceCoverageDirty).toBe(true);
    expect(state.utilitiesDirty).toBe(true);
    expect(state.envDynamicDirty).toBe(true);
    expect(demoTick.events).toContainEqual({
      type: 'demolition_finalized',
      constructionId: 800,
      objectId: 600,
      finalizedAt: 410_100,
      facilityKind: 'public_service',
      facilitySubtype: 'policeStation',
      affectedBuildingCount: 1,
      affectedZoneTileCount: 0,
      affectedPopulation: 16,
    });
  });

  it('换厂在 10 秒撤销窗内加速完工后暂保留 pendingFacilityUpgrades，取消时退全款并还原旧厂规格', () => {
    const state = createCitySimState({ money: 1_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    upsertFacility(state, {
      id: 900,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 20,
      anchorY: 20,
      width: 2,
      depth: 2,
      status: 'upgrading',
      startedAt: 1_000,
      finishAt: 5_000,
    });
    upsertConstruction(state, {
      id: 901,
      objectId: 900,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      paid: 2_000_000,
      startedAt: 1_000,
      finishAt: 5_000,
      undoUntil: 11_000,
    });
    state.pendingFacilityUpgrades.set(901, {
      constructionId: 901,
      facilityId: 900,
      fromSubtype: 'thermalPowerPlant',
      fromLevel: 1,
      fromAnchorX: 20,
      fromAnchorY: 20,
      fromWidth: 2,
      fromDepth: 2,
      toSubtype: 'windPowerPlant',
      toLevel: 2,
      toAnchorX: 20,
      toAnchorY: 20,
      toWidth: 3,
      toDepth: 3,
    });

    scheduler.tick(state, 5_000);
    expect(state.facilities.get(900)).toMatchObject({
      subtype: 'windPowerPlant',
      level: 2,
      width: 3,
      depth: 3,
      status: 'active',
    });
    expect(state.pendingFacilityUpgrades.has(901)).toBe(true);

    const cancelRes = cancelFacilityConstruction(state, 901, 7_000);
    expect(cancelRes.ok).toBe(true);
    if (!cancelRes.ok) return;
    expect(cancelRes.refunded).toBe(2_000_000);
    expect(state.facilities.get(900)).toMatchObject({
      subtype: 'thermalPowerPlant',
      level: 1,
      width: 2,
      depth: 2,
      status: 'active',
    });
    expect(state.pendingFacilityUpgrades.has(901)).toBe(false);
  });
});
