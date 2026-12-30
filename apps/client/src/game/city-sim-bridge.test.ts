import {
  addRoadSegment,
  applyZoneBrush,
  commitDemolish,
  commitRoadPlan,
  computeHourlyXpGain,
  createInitialCitySave,
  decodeCitySave,
  encodeCitySave,
  getBankruptcyRedline,
  getCityAverageSatisfaction,
  isForestCleared,
  isZoneForestPaid,
  previewDemolish,
  previewRoadPlan,
  rebuildRoadGridAndGraph,
  recomputeUtilities,
  removeFacility,
  SAVE_SCHEMA_VERSION,
  setForestCleared,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import {
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import {
  collectChunksForTiles,
  COMPLETION_FLASH_DURATION_MS,
  createCitySimSession,
  STAR_UPGRADE_FLASH_DURATION_MS,
  toSimTerrainView,
} from './city-sim-bridge';
import { createSyncController } from './sync-controller';

function makeFlatTerrain(forestTiles: number[] = []): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  for (const t of forestTiles) {
    surface[t] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 42,
      salt: 0,
      terrainScore: 900,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(new Uint8Array(size * size)),
    edgeBuildableBits: new Uint8Array((size >> 3) * 4),
  };
}

function makeForestBlockTiles(x0: number, y0: number, x1: number, y1: number): number[] {
  const out: number[] = [];
  for (let y = y0; y <= y1; y += 1) {
    for (let x = x0; x <= x1; x += 1) {
      out.push(tileIndexOf(x, y, SIM_MAP_SIZE));
    }
  }
  return out;
}

function drainHourlyPipelineFrames(
  session: ReturnType<typeof createCitySimSession>,
  startMs: number,
): {
  frames: number;
  totalHourlySteps: number;
  sawBuildingUpsert: boolean;
  reportedClearedForestTiles: number;
  endMs: number;
} {
  let frames = 0;
  let totalHourlySteps = 0;
  let sawBuildingUpsert = false;
  let reportedClearedForestTiles = 0;
  let nowMs = startMs;
  while (frames < 30) {
    const res = session.stepFrame(nowMs);
    frames += 1;
    totalHourlySteps += res.tick.hourlyStepsRun;
    sawBuildingUpsert = sawBuildingUpsert || (res.syncChanges?.buildingsUpsert?.length ?? 0) > 0;
    reportedClearedForestTiles += res.syncChanges?.clearedForestTiles ?? 0;
    if (res.tick.pendingHourlySteps === 0) break;
    nowMs += 16;
  }
  return { frames, totalHourlySteps, sawBuildingUpsert, reportedClearedForestTiles, endMs: nowMs };
}

describe('city-sim-bridge 城市模拟桥接层', () => {
  it('每帧按 4 ms 预算分片推进整点/全天任务，超预算步骤留待下一帧续跑', () => {
    let perfClock = 0;
    const session = createCitySimSession({
      terrain: makeFlatTerrain(),
      clockOriginMs: 0,
      frameBudgetMs: 4,
      perfNow: () => perfClock,
      enableHourlyPipeline: false,
    });

    const ran: string[] = [];
    session.registerHourlyStep('h1', () => {
      ran.push('h1');
      perfClock += 3;
    });
    session.registerHourlyStep('h2', () => {
      ran.push('h2');
      perfClock += 3;
    });
    session.registerHourlyStep('h3', () => {
      ran.push('h3');
      perfClock += 1;
    });
    session.registerDailyStep(1, 'd1', () => {
      ran.push('d1');
    });

    // 推进 60 秒跨过第 1 游戏小时：h1 (0->3) 与 h2 (3->6 >= 4) 执行后预算耗尽，h3 与 d1 延后到下一帧。
    const step1 = session.stepFrame(60_000);
    expect(step1.tick.budgetExhausted).toBe(true);
    expect(step1.tick.hourlyStepsRun).toBe(2);
    expect(step1.tick.pendingHourlySteps).toBe(1);
    expect(step1.tick.pendingDailySteps).toBe(1);
    expect(ran).toEqual(['h1', 'h2']);

    // 下一帧续跑剩余整点与全天步骤。
    perfClock = 100;
    const step2 = session.stepFrame(60_016);
    expect(step2.tick.budgetExhausted).toBe(false);
    expect(step2.tick.pendingHourlySteps).toBe(0);
    expect(step2.tick.pendingDailySteps).toBe(0);
    expect(ran).toEqual(['h1', 'h2', 'h3', 'd1']);
    expect(session.getGameClock(60_000)).toMatchObject({
      year: 1,
      month: 1,
      day: 1,
      hour: 1,
      minute: 0,
    });
  });

  it('工程完工产出事件、400 ms 完工闪光及脏分块，拆除到期与搬空到期正确标脏移除前分块', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      money: 5_000_000,
      level: 3,
      clockOriginMs: 1_000,
    });
    const state = session.getState();

    // 1. 建造一条跨两个 16×16 分块（x=14..18, y=10）的两车道（工期 5s）。
    const plan = previewRoadPlan(state, toSimTerrainView(terrain), {
      grade: 'two_lane',
      waypoints: [
        { x: 14, y: 10 },
        { x: 18, y: 10 },
      ],
    });
    const commit = commitRoadPlan(state, toSimTerrainView(terrain), plan, 1_000);
    expect(commit.ok).toBe(true);
    if (!commit.ok) return;

    // 未到完工时刻：仍在建，无完工闪光。
    const mid = session.stepFrame(3_000, 10);
    expect(mid.completedFlashes).toHaveLength(0);
    expect(session.getRenderSnapshot(3_000).constructions).toHaveLength(1);

    // 到达完工时刻 6_000：产出 construction_completed、400 ms 闪光与两个脏分块 (0,0) 和 (1,0)。
    const done = session.stepFrame(6_000, 20);
    expect(done.events.some((e) => e.type === 'construction_completed')).toBe(true);
    expect(done.completedFlashes).toHaveLength(1);
    expect(done.hasActiveFlashes).toBe(true);
    expect(done.dirtyChunks.map((c) => `${String(c.cx)},${String(c.cy)}`)).toEqual(['0,0', '1,0']);

    // 闪光在 200 ms 后强度约 0.5，在 400 ms 后自动过期清除。
    const midFlash = session.getRenderSnapshot(6_200).completionFlashes;
    expect(midFlash).toHaveLength(1);
    expect(midFlash[0]?.intensity).toBeCloseTo(0.5, 2);

    const afterFlash = session.stepFrame(6_000 + COMPLETION_FLASH_DURATION_MS, 30);
    expect(afterFlash.hasActiveFlashes).toBe(false);
    expect(session.getRenderSnapshot(6_400).completionFlashes).toHaveLength(0);

    // 2. 拆除该路段并推进超过 10 秒：对象被移除，但 dirtyChunks 仍包含移除前占用的两个分块。
    session.consumeDirtyChunks();
    const roadId = commit.createdRoadIds[0] ?? 0;
    const demPrev = previewDemolish(state, { roadSegmentIds: [roadId] });
    const demRes = commitDemolish(state, demPrev, 10_000);
    expect(demRes.ok).toBe(true);

    const finalized = session.stepFrame(20_100, 40);
    expect(finalized.events.some((e) => e.type === 'demolition_finalized')).toBe(true);
    expect(finalized.dirtyChunks.map((c) => `${String(c.cx)},${String(c.cy)}`)).toEqual([
      '0,0',
      '1,0',
    ]);
    expect(session.getRenderSnapshot(20_100).roads).toHaveLength(0);

    // 3. 搬空楼到期移除也正确收集脏分块。
    upsertBuilding(state, {
      id: 900,
      type: 'residential',
      anchorX: 33,
      anchorY: 33,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'res',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'vacating',
      statusSince: 20_000,
    });
    const vacStep = session.stepFrame(140_500, 50);
    expect(vacStep.events.some((e) => e.type === 'vacating_removed')).toBe(true);
    expect(vacStep.dirtyChunks.map((c) => `${String(c.cx)},${String(c.cy)}`)).toEqual(['2,2']);
  });

  it('支持 CTSV v1 与 v2 存档加载、导出与路网图/已清森林/路口覆写往返一致', () => {
    const forestTile = tileIndexOf(20, 20, SIM_MAP_SIZE);
    const terrain = makeFlatTerrain([forestTile]);
    expect(terrain.surface[forestTile]).toBe(TERRAIN_SURFACE.FOREST);

    // CTSV v1 存档加载兼容。
    const v1Save = createInitialCitySave({ money: 2_000_000, saveSeq: 3 });
    v1Save.header.schemaVersion = 1;
    const session = createCitySimSession({ terrain, initialSave: v1Save, level: 4 });
    expect(session.getState().money).toBe(2_000_000);
    expect(session.getState().saveSeq).toBe(3);

    // 写入两条十字路口道路、路口覆写、已清森林、在建工地与设施，导出 CTSV v2 编码后再读回。
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 12, SIM_MAP_SIZE),
        tileIndexOf(11, 12, SIM_MAP_SIZE),
        tileIndexOf(12, 12, SIM_MAP_SIZE),
        tileIndexOf(13, 12, SIM_MAP_SIZE),
      ],
    });
    addRoadSegment(state, {
      grade: 'four_lane',
      elevated: false,
      tiles: [
        tileIndexOf(12, 10, SIM_MAP_SIZE),
        tileIndexOf(12, 11, SIM_MAP_SIZE),
        tileIndexOf(12, 12, SIM_MAP_SIZE),
        tileIndexOf(12, 13, SIM_MAP_SIZE),
      ],
    });
    const crossTile = tileIndexOf(12, 12, SIM_MAP_SIZE);
    setIntersectionOverride(state, crossTile, 'roundabout');
    setForestCleared(state, forestTile, true);
    upsertFacility(state, {
      id: 500,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 30,
      anchorY: 30,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: 1_000,
      finishAt: 31_000,
    });
    upsertConstruction(state, {
      id: 501,
      objectId: 500,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 60_000,
      startedAt: 1_000,
      finishAt: 31_000,
      undoUntil: 11_000,
    });
    rebuildRoadGridAndGraph(state);

    const exported = session.exportSave(9);
    expect(exported.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    expect(exported.header.saveSeq).toBe(9);
    const encoded = encodeCitySave(exported);
    const decoded = decodeCitySave(encoded.bytes);

    const session2 = createCitySimSession({ terrain, initialSave: decoded, level: 4 });
    const snap2 = session2.getRenderSnapshot(10_000);
    expect(snap2.roads).toHaveLength(2);
    expect(snap2.intersections.find((i) => i.tileIndex === crossTile)?.kind).toBe('roundabout');
    expect(snap2.clearedForestTiles).toBe(1);
    expect(snap2.facilities).toHaveLength(1);
    expect(snap2.facilities[0]?.construction?.constructionId).toBe(501);
    expect(collectChunksForTiles([crossTile, forestTile]).length).toBeGreaterThanOrEqual(2);
  });

  it('换等级完工与设施完工产出增量 syncChanges，静态对象按版本缓存复用', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      money: 5_000_000,
      level: 4,
      clockOriginMs: 0,
    });
    const state = session.getState();

    const p1 = previewRoadPlan(state, toSimTerrainView(terrain), {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    const c1 = commitRoadPlan(state, toSimTerrainView(terrain), p1, 1_000);
    expect(c1.ok).toBe(true);
    const stepBuildDone = session.stepFrame(6_000, 10);
    expect(stepBuildDone.syncChanges?.roadsUpsert?.[0]).toMatchObject({
      grade: 'two_lane',
      elevated: false,
    });

    const p2 = previewRoadPlan(state, toSimTerrainView(terrain), {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    expect(commitRoadPlan(state, toSimTerrainView(terrain), p2, 10_000).ok).toBe(true);
    const snapA = session.getRenderSnapshot(11_000);
    const snapB = session.getRenderSnapshot(12_000);
    expect(snapA.intersections).toBe(snapB.intersections);
    expect(snapA.buildings).toBe(snapB.buildings);
    const upA = snapA.constructions.find((c) => c.kind === 'upgrade');
    const upB = snapB.constructions.find((c) => c.kind === 'upgrade');
    expect(upB?.progress).toBeGreaterThan(upA?.progress ?? 0);

    upsertFacility(state, {
      id: 700,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 30,
      anchorY: 30,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: 10_000,
      finishAt: 40_000,
    });
    upsertConstruction(state, {
      id: 701,
      objectId: 700,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 60_000,
      startedAt: 10_000,
      finishAt: 40_000,
      undoUntil: 20_000,
    });

    const stepUpgradeDone = session.stepFrame(45_000, 20);
    expect(stepUpgradeDone.syncChanges?.roadsUpsert?.some((r) => r.grade === 'four_lane')).toBe(
      true,
    );
    expect(stepUpgradeDone.syncChanges?.objectsUpsert?.[0]).toMatchObject({
      id: 700,
      status: 'active',
    });

    const verBefore = session.getVersion();
    session.setMoney(state.money);
    expect(session.getVersion()).toBe(verBefore);
    session.setMoney(state.money + 500);
    expect(session.getVersion()).toBe(verBefore + 1);
  });

  it('拆除 10 秒生效同步上报 roadsRemove 与失路楼 vacating，满 120 秒搬空上报 buildingsRemove', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      money: 5_000_000,
      level: 4,
      clockOriginMs: 0,
    });
    const state = session.getState();

    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 10, SIM_MAP_SIZE),
        tileIndexOf(11, 10, SIM_MAP_SIZE),
        tileIndexOf(12, 10, SIM_MAP_SIZE),
      ],
    });
    upsertBuilding(state, {
      id: 800,
      type: 'commercial',
      anchorX: 11,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'com',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [20, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    rebuildRoadGridAndGraph(state);

    const demPrev = previewDemolish(state, { roadSegmentIds: [roadId] });
    expect(commitDemolish(state, demPrev, 50_000).ok).toBe(true);

    const stepDemDone = session.stepFrame(60_100, 30);
    expect(stepDemDone.syncChanges?.roadsRemove).toContain(roadId);
    expect(stepDemDone.syncChanges?.buildingsUpsert).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 800, status: 'vacating' })]),
    );
    expect(session.getRenderSnapshot(60_100).buildings[0]?.type).toBe('commercial');

    const stepVacDone = session.stepFrame(180_200, 40);
    expect(stepVacDone.syncChanges?.buildingsRemove).toContain(800);
  });

  it('默认挂载 22 步整点管道并在 4 ms 帧预算内分片长楼、更新需求条与人口汇总，且长楼清预付森林不报 clearedForestTiles', () => {
    const terrain = makeFlatTerrain(makeForestBlockTiles(20, 21, 25, 23));
    let perfClock = 0;
    const session = createCitySimSession({
      terrain,
      money: 5_000_000,
      level: 3,
      clockOriginMs: 0,
      frameBudgetMs: 4,
      perfNow: () => {
        perfClock += 1;
        return perfClock;
      },
    });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(18 + i, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 901,
      kind: 'utility_plant',
      subtype: 'water_plant',
      level: 1,
      anchorX: 18,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 902,
      kind: 'utility_plant',
      subtype: 'thermal_power_plant',
      level: 1,
      anchorX: 21,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state);
    recomputeUtilities(state);

    const brushRes = applyZoneBrush(
      state,
      toSimTerrainView(terrain),
      { zone: 'residential', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 25, y1: 23 } },
      1_000,
    );
    expect(brushRes.ok).toBe(true);
    expect(isZoneForestPaid(state, tileIndexOf(20, 21, SIM_MAP_SIZE))).toBe(true);
    session.notifyStateMutated(undefined, 1_000, { zoneChanged: true });

    const run = drainHourlyPipelineFrames(session, 60_000);
    expect(run.frames).toBeGreaterThan(1);
    expect(run.totalHourlySteps).toBe(22);
    expect(run.sawBuildingUpsert).toBe(true);
    // 严格遵守清森林费合同：长楼清掉预付森林格后，clearedForestBits 已置位但绝不报进 syncChanges.clearedForestTiles。
    expect(run.reportedClearedForestTiles).toBe(0);
    const snap = session.getRenderSnapshot(run.endMs);
    expect(snap.buildings.length).toBeGreaterThan(0);
    expect(snap.demandBars[0]).toBeGreaterThan(0);
    expect(snap.zoneVersion).toBeGreaterThan(1);
    const firstBld = snap.buildings[0];
    expect(firstBld).toBeDefined();
    const anchorIdx = tileIndexOf(firstBld?.anchorX ?? 0, firstBld?.anchorY ?? 0, SIM_MAP_SIZE);
    expect(isForestCleared(state, anchorIdx)).toBe(true);
    expect(isZoneForestPaid(state, anchorIdx)).toBe(false);
  });

  it('升星 600 ms 闪光、四类税率读写、CTSV v3 往返与旧 v2 兼容、exportSupply/unmetDemand 进同步批次', async () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      money: 800_000,
      level: 4,
      clockOriginMs: 0,
    });
    const state = session.getState();

    // 税率读写接口
    expect(session.getTaxRates()).toEqual({
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    });
    session.setTaxRate('residential', 'low');
    session.setTaxRate('industrial', 'high');
    expect(session.getTaxRates()).toEqual({
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'normal',
    });

    // 放入一栋工厂与一栋住宅，验证升星 600 ms 闪光淡出与协议 v6 摘要进入 city.sync。
    upsertBuilding(state, {
      id: 501,
      type: 'industrial',
      anchorX: 12,
      anchorY: 12,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'consumerGood',
      variant: 0,
      styleSeed: 7,
      growthCount: 1,
      density: 'low',
      stars: 2,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [8, 8, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    state.localMarketSnapshot.exportSupply = { 'consumerGood:2': 42 };
    state.localMarketSnapshot.unmetDemand = { agriculture: 15, mineral: 0 };
    session.notifyStateMutated(undefined, 10_000);

    session.triggerStarUpgradeFlashes([501], 10_000);
    const flashHalf = session.getRenderSnapshot(10_000 + STAR_UPGRADE_FLASH_DURATION_MS / 2);
    expect(flashHalf.starUpgradeFlashes).toHaveLength(1);
    expect(flashHalf.starUpgradeFlashes[0]?.intensity).toBeCloseTo(0.5, 2);
    const flashGone = session.getRenderSnapshot(10_000 + STAR_UPGRADE_FLASH_DURATION_MS);
    expect(flashGone.starUpgradeFlashes).toHaveLength(0);

    // 协议 v6 summaryReport 携带 exportSupply 与 unmetDemand 进入 SyncController。
    const capturedReports: unknown[] = [];
    const kv = new Map<string, string>();
    const syncCtrl = createSyncController({
      cityId: 'city_v6_summary',
      sessionId: 'sess_v6',
      syncSeq: 0,
      money: 800_000,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn(async (req: { readonly summaryReport: unknown }) => {
          capturedReports.push(req.summaryReport);
          return Promise.resolve({
            serverTime: 20_000,
            syncSeq: 1,
            adjustDelta: 0,
            adjustPending: 0,
            cityInbox: {
              creditSeq: 0,
              portsVersion: 0,
              mailVersion: 0,
              adjustFlag: false,
              tollPending: 0,
            },
            newCredits: [],
            adResults: [],
            immediateOpResults: [],
            syncIntervalSec: 120,
            freeGrantRemaining: {},
            gameDate: 1,
          });
        }),
        listCredits: vi.fn(),
      },
      kvStorage: {
        get: (k) => kv.get(k) ?? null,
        set: (k, v) => {
          kv.set(k, v);
        },
        remove: (k) => {
          kv.delete(k);
        },
      },
      getSummaryReport: () => session.buildSyncSummaryReport(),
    });
    await syncCtrl.syncNow();
    expect(capturedReports[0]).toEqual({
      exportSupply: { 'consumerGood:2': 42 },
      unmetDemand: { agriculture: 15, mineral: 0 },
      throughRouteCongestion: [],
    });
    syncCtrl.dispose();

    // CTSV v3 导出与重载保持税率、建筑与运行态一致。
    const exportedV3 = session.exportSave(3);
    expect(exportedV3.header.schemaVersion).toBe(SAVE_SCHEMA_VERSION);
    const encodedV3 = encodeCitySave(exportedV3);
    const sessionReload = createCitySimSession({
      terrain,
      initialSave: decodeCitySave(encodedV3.bytes),
    });
    expect(sessionReload.getTaxRates()).toEqual({
      residential: 'low',
      commercial: 'normal',
      industrial: 'high',
      agricultural: 'normal',
    });
    expect(sessionReload.getRenderSnapshot().buildings.map((b) => b.id)).toEqual([501]);

    // 向后兼容读取旧 CTSV v2 存档（无 buildingRuntime/jobAssignments/taxByClass）。
    const legacyV2 = createInitialCitySave({ money: 123_456, saveSeq: 2 });
    legacyV2.header.schemaVersion = 2;
    delete legacyV2.buildingRuntime;
    delete legacyV2.jobAssignments;
    delete legacyV2.localState.taxByClass;
    const fromV2 = createCitySimSession({ terrain, initialSave: legacyV2 });
    expect(fromV2.getState().money).toBe(123_456);
    expect(fromV2.getTaxRates().residential).toBe('normal');
  });

  it('新建空城不再自动预置演示水电厂与起手路，须由玩家自行造厂', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 1 });
    const snap = session.getRenderSnapshot();
    expect(snap.roads).toHaveLength(0);
    expect(snap.facilities).toHaveLength(0);
    expect(snap.buildings).toHaveLength(0);
    expect(session.getDisconnectedFacilityIds()).toEqual([]);
  });

  it('读档后立即刷新水电、环境与就近商场掩码，且仅推进模拟秒不重建建筑静态列表', () => {
    const terrain = makeFlatTerrain();
    const src = createCitySimSession({ terrain, money: 2_000_000, level: 3, clockOriginMs: 0 });
    const st = src.getState();
    addRoadSegment(st, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(30 + i, 30, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(st, {
      id: 201,
      kind: 'utility_plant',
      subtype: 'water_plant',
      level: 1,
      anchorX: 30,
      anchorY: 28,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(st, {
      id: 202,
      kind: 'utility_plant',
      subtype: 'thermal_power_plant',
      level: 1,
      anchorX: 33,
      anchorY: 28,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertBuilding(st, {
      id: 301,
      type: 'residential',
      anchorX: 30,
      anchorY: 31,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertBuilding(st, {
      id: 302,
      type: 'commercial',
      anchorX: 33,
      anchorY: 31,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'retail',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [10, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    const saved = src.exportSave(5);

    // 1. 首次 initialSave 载入后不跑整点步，水电与就近商场掩码立即为真
    const restored = createCitySimSession({ terrain, initialSave: saved, clockOriginMs: 0 });
    const resItem = restored.getRenderSnapshot(1_000).buildings.find((b) => b.id === 301);
    expect(resItem?.hasWater).toBe(true);
    expect(resItem?.hasPower).toBe(true);
    expect(resItem?.hasNearbyMall).toBe(true);

    // 2. loadSave 热换档同样立即刷新派生掩码
    const second = createCitySimSession({ terrain, clockOriginMs: 0 });
    second.loadSave(saved);
    const resItem2 = second.getRenderSnapshot(1_000).buildings.find((b) => b.id === 301);
    expect(resItem2?.hasWater).toBe(true);
    expect(resItem2?.hasPower).toBe(true);
    expect(resItem2?.hasNearbyMall).toBe(true);

    // 3. 仅推进模拟秒数（未跨整点、无事件）时，静态建筑列表缓存保持同一引用不重建
    const snapBefore = restored.getRenderSnapshot(1_000);
    restored.stepFrame(5_000);
    const snapAfter = restored.getRenderSnapshot(5_000);
    expect(snapAfter.simTime).toBe(5);
    expect(snapAfter.buildings).toBe(snapBefore.buildings);
  });

  it('缺陷 7：搬空 120 秒期间常规帧不逐秒入队 buildingsUpsert 且不重建静态建筑列表，到期时正常移除', () => {
    const terrain = makeFlatTerrain();
    const session = createCitySimSession({
      terrain,
      money: 2_000_000,
      level: 3,
      clockOriginMs: 0,
    });
    const st = session.getState();
    upsertBuilding(st, {
      id: 401,
      type: 'residential',
      anchorX: 10,
      anchorY: 10,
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
    });
    st.jobAssignments.push({
      residentialId: 401,
      employerId: 402,
      edu: 0,
      count: 16,
      transitRatioBps: 0,
      commuteMinutes: 5,
    });
    session.notifyStateMutated(undefined, 10_000);

    const initialSnap = session.getRenderSnapshot(10_000);
    // 10s..59s（未跨 60s 整点）逐秒推进 49 帧：绝不产出 syncChanges，静态列表引用全程复用
    for (let sec = 11; sec <= 59; sec += 1) {
      const nowMs = sec * 1_000;
      const step = session.stepFrame(nowMs);
      expect(step.syncChanges).toBeNull();
      const snap = session.getRenderSnapshot(nowMs);
      expect(snap.buildings).toBe(initialSnap.buildings);
    }

    // 130s（statusSince 10s + 120s 到期）：产出 vacating_removed 与 buildingsRemove: [401]
    const expired = session.stepFrame(130_000);
    expect(expired.events.some((e) => e.type === 'vacating_removed' && e.objectId === 401)).toBe(
      true,
    );
    expect(expired.syncChanges?.buildingsRemove).toEqual([401]);
    expect(st.buildings.has(401)).toBe(false);
  });

  it('旧档读档与 syncMeta 升级校准 serviceGrace；奖励建筑须连路生效；道路完工/拆除即时刷新动态环境', () => {
    const terrain = makeFlatTerrain();
    // 1. 构造不带 serviceGrace 的旧档（模拟 v1-v3 升级读档）
    const oldSave = createInitialCitySave({ money: 5_000_000 });
    delete oldSave.serviceGrace;

    const restoredLv4 = createCitySimSession({
      terrain,
      initialSave: oldSave,
      level: 4,
      clockOriginMs: 0,
    });
    expect(restoredLv4.getState().serviceGrace.police.unlocked).toBe(true);
    expect(restoredLv4.getState().serviceGrace.fire.unlocked).toBe(true);
    expect(restoredLv4.getState().serviceGrace.hospital.unlocked).toBe(true);
    expect(restoredLv4.getState().serviceGrace.gas.unlocked).toBe(true);

    // loadSave 传入更高城市等级同样校准 serviceGrace；syncMeta 升级时解锁对应等待期
    const lv1Session = createCitySimSession({ terrain, level: 1, clockOriginMs: 0 });
    expect(lv1Session.getState().serviceGrace.police.unlocked).toBe(false);
    lv1Session.syncMeta({ level: 3 });
    expect(lv1Session.getState().serviceGrace.police.unlocked).toBe(true);
    expect(lv1Session.getState().serviceGrace.fire.unlocked).toBe(true);
    expect(lv1Session.getState().serviceGrace.hospital.unlocked).toBe(false);
    lv1Session.loadSave(oldSave, { level: 4 });
    expect(lv1Session.getState().serviceGrace.hospital.unlocked).toBe(true);

    // 2. 农业科技园 / 职业技术学院未连路时不生效，连路后生效
    const rewSession = createCitySimSession({
      terrain,
      level: 8,
      money: 5_000_000,
      clockOriginMs: 0,
    });
    const rewSt = rewSession.getState();
    addRoadSegment(rewSt, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(10 + i, 10, SIM_MAP_SIZE)),
      status: 'active',
    });
    // 未连路的奖励建筑（远离道路）
    upsertFacility(rewSt, {
      id: 701,
      kind: 'reward_building',
      subtype: 'agri_tech_park',
      level: 1,
      anchorX: 40,
      anchorY: 40,
      width: 4,
      depth: 4,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(rewSt, {
      id: 702,
      kind: 'reward_building',
      subtype: 'vocational_college',
      level: 1,
      anchorX: 50,
      anchorY: 50,
      width: 4,
      depth: 4,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertBuilding(rewSt, {
      id: 710,
      type: 'agricultural',
      anchorX: 12,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'grainFarm',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 2,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [20, 20, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertBuilding(rewSt, {
      id: 711,
      type: 'industrial',
      anchorX: 15,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'heavyIndustry',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 3,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [0, 0, 20, 0],
      status: 'active',
      statusSince: 0,
    });
    rewSt.jobAssignments.push(
      {
        residentialId: 900,
        employerId: 710,
        edu: 1,
        count: 20,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
      {
        residentialId: 900,
        employerId: 711,
        edu: 0,
        count: 10,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    );
    rebuildRoadGridAndGraph(rewSt);
    rewSession.notifyStateMutated(undefined, 1_000, { refreshDerived: true });

    const farmDisconnected = rewSession
      .getRenderSnapshot(1_000)
      .buildings.find((b) => b.id === 710);
    const indBld = rewSt.buildings.get(711);
    if (!farmDisconnected || !indBld) throw new Error('expected buildings 710 and 711');
    const indDisconnected = rewSession.projectBuildingsForSync([indBld])[0];
    expect(indDisconnected?.jobsByStars).toEqual([0, 0, 0, 0]);

    // 将两座奖励建筑铺路连通后，农业产量 +35% 且职业技术学院溢出补位生效
    addRoadSegment(rewSt, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(39, 40, SIM_MAP_SIZE), tileIndexOf(39, 41, SIM_MAP_SIZE)],
      status: 'active',
    });
    addRoadSegment(rewSt, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(49, 50, SIM_MAP_SIZE), tileIndexOf(49, 51, SIM_MAP_SIZE)],
      status: 'active',
    });
    rebuildRoadGridAndGraph(rewSt);
    rewSession.notifyStateMutated(undefined, 2_000, { refreshDerived: true });
    const farmConnected = rewSession.getRenderSnapshot(2_000).buildings.find((b) => b.id === 710);
    const indConnected = rewSession.projectBuildingsForSync([indBld])[0];
    if (!farmConnected) throw new Error('expected farmConnected');
    expect(farmConnected.dailyOutput).toBeGreaterThan(farmDisconnected.dailyOutput);
    expect(indConnected?.jobsByStars).toEqual([0, 0, 10, 0]);

    // 3. 高速公路完工与拆除到期后，不等待整点即立刻刷新动态环境噪音场
    const hwSession = createCitySimSession({
      terrain,
      level: 8,
      money: 5_000_000,
      clockOriginMs: 0,
      enableHourlyPipeline: false,
    });
    const hwSt = hwSession.getState();
    const hwPlan = previewRoadPlan(hwSt, toSimTerrainView(terrain), {
      grade: 'highway',
      elevated: false,
      waypoints: [
        { x: 20, y: 20 },
        { x: 25, y: 20 },
      ],
    });
    const hwCommit = commitRoadPlan(hwSt, toSimTerrainView(terrain), hwPlan, 1_000);
    expect(hwCommit.ok).toBe(true);
    if (!hwCommit.ok) return;
    hwSession.notifyStateMutated(undefined, 1_000, { refreshDerived: true });
    const nearbyTile = tileIndexOf(22, 21, SIM_MAP_SIZE);
    expect(hwSession.getRenderSnapshot(1_000).envNoiseGrid[nearbyTile]).toBe(0);

    // 推进到高速完工（未跑任何整点步）→ 立即出现高速噪音
    const hwCid = hwCommit.createdConstructionIds[0];
    const hwConst = hwCid !== undefined ? hwSt.constructions.get(hwCid) : undefined;
    if (!hwConst) throw new Error('expected highway construction');
    hwSession.stepFrame(hwConst.finishAt + 100);
    expect(
      hwSession.getRenderSnapshot(hwConst.finishAt + 100).envNoiseGrid[nearbyTile],
    ).toBeLessThan(0);

    // 拆除该高速并推进过 10s 撤销窗 → 立即清空高速噪音
    const demPrev = previewDemolish(hwSt, { roadSegmentIds: hwCommit.createdRoadIds });
    const demRes = commitDemolish(hwSt, demPrev, hwConst.finishAt + 200);
    expect(demRes.ok).toBe(true);
    if (!demRes.ok) return;
    hwSession.stepFrame(hwConst.finishAt + 12_000);
    expect(hwSession.getRenderSnapshot(hwConst.finishAt + 12_000).envNoiseGrid[nearbyTile]).toBe(0);
  });

  it('仅 envTerrainDirty 置脏（清森林与撤销清森林）时立即重算并刷新 envScoreGrid', () => {
    const terrain = makeFlatTerrain();
    const forestTile = tileIndexOf(30, 30, SIM_MAP_SIZE);
    terrain.surface[forestTile] = TERRAIN_SURFACE.FOREST;

    const session = createCitySimSession({
      terrain,
      level: 3,
      money: 1_000_000,
      clockOriginMs: 0,
      enableHourlyPipeline: false,
    });
    const st = session.getState();
    const initialScore = session.getRenderSnapshot(1_000).envScoreGrid[forestTile] ?? 0;
    expect(initialScore).toBeGreaterThan(0);
    expect(st.envTerrainDirty).toBe(false);
    expect(st.envDynamicDirty).toBe(false);

    // 清森林仅置脏 envTerrainDirty（不置脏 envDynamicDirty/roadGraphDirty）
    expect(setForestCleared(st, forestTile, true)).toBe(true);
    expect(st.envTerrainDirty).toBe(true);
    expect(st.envDynamicDirty).toBe(false);

    const afterClearScore = session.getRenderSnapshot(1_000).envScoreGrid[forestTile] ?? 0;
    expect(afterClearScore).toBeLessThan(initialScore);
    expect(st.envTerrainDirty).toBe(false);

    // 撤销清森林再次置脏 envTerrainDirty -> envScoreGrid 立即恢复
    expect(setForestCleared(st, forestTile, false)).toBe(true);
    expect(st.envTerrainDirty).toBe(true);
    const afterRestoreScore = session.getRenderSnapshot(1_000).envScoreGrid[forestTile] ?? 0;
    expect(afterRestoreScore).toBe(initialScore);
  });

  it('回归 #9：离线/长后台跨度不扣减 24 分钟在线缓冲，且离线跨过 bankruptDeadline 转入在线缓冲而非本地误判 expired', () => {
    const terrain = makeFlatTerrain();
    const t0 = 1_700_000_000_000;
    const belowRedline = getBankruptcyRedline(2) - 100_000;

    // 场景 A：已在 24 分钟在线缓冲中，切后台 30 分钟（> 600s 离线门槛）不扣减缓冲；回城后在线 60 秒正常扣 60 秒
    const graceSession = createCitySimSession({
      terrain,
      level: 2,
      money: belowRedline,
      bankruptSince: t0 - 50_000_000,
      bankruptDeadline: t0 - 5_000_000,
      bankruptOnlineLeftSec: 1_440,
      clockOriginMs: t0,
      enableHourlyPipeline: false,
    });
    graceSession.stepFrame(t0);
    const afterBg = graceSession.stepFrame(t0 + 1_800_000);
    expect(afterBg.bankruptcyEvent).toBe('none');
    expect(graceSession.getState().bankruptOnlineLeftSec).toBe(1_440);

    const afterOnline = graceSession.stepFrame(t0 + 1_860_000);
    expect(afterOnline.bankruptcyEvent).toBe('none');
    expect(graceSession.getState().bankruptOnlineLeftSec).toBe(1_380);

    // 场景 B：处于 12h 破产保护期，切后台 20 分钟跨过 bankruptDeadline → 转入 24 分钟在线缓冲，不误判 expired
    const deadlineSession = createCitySimSession({
      terrain,
      level: 2,
      money: belowRedline,
      bankruptSince: t0 - 42_600_000,
      bankruptDeadline: t0 + 600_000,
      bankruptOnlineLeftSec: null,
      clockOriginMs: t0,
      enableHourlyPipeline: false,
    });
    deadlineSession.stepFrame(t0);
    const crossedOffline = deadlineSession.stepFrame(t0 + 1_200_000);
    expect(crossedOffline.bankruptcyEvent).toBe('entered_online_grace');
    expect(deadlineSession.getState().bankruptOnlineLeftSec).toBe(1_440);
  });

  it('回归 #10e：本城本地通知信写入（负资、破产保护、长工期完工）实时触发 onLocalMailsChanged 回调', () => {
    const terrain = makeFlatTerrain();
    const onLocalMailsChanged = vi.fn();
    const t0 = 1_700_000_000_000;
    const session = createCitySimSession({
      terrain,
      level: 2,
      money: 100_000,
      clockOriginMs: t0,
      enableHourlyPipeline: false,
      onLocalMailsChanged,
    });
    session.stepFrame(t0);
    expect(onLocalMailsChanged).not.toHaveBeenCalled();

    // 1) 首次资金为负触发 money_negative
    session.setMoney(-1_000);
    expect(onLocalMailsChanged).toHaveBeenCalledTimes(1);
    expect(session.getState().localMails.some((m) => m.kind === 'money_negative')).toBe(true);

    // 2) 跌破红线进入破产保护触发 bankruptcy_protection
    session.setMoney(-5_000_000);
    session.stepFrame(t0 + 1_000);
    expect(onLocalMailsChanged).toHaveBeenCalledTimes(2);
    expect(session.getState().localMails.some((m) => m.kind === 'bankruptcy_protection')).toBe(
      true,
    );

    // 3) 长工期（>10 分钟）工程完工触发 build_complete
    const st = session.getState();
    upsertFacility(st, {
      id: 700,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: t0 + 1_000,
      finishAt: t0 + 701_000,
    });
    upsertConstruction(st, {
      id: 701,
      objectId: 700,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 0,
      startedAt: t0 + 1_000,
      finishAt: t0 + 701_000,
      undoUntil: t0 + 11_000,
    });
    session.stepFrame(t0 + 701_000);
    expect(onLocalMailsChanged).toHaveBeenCalledTimes(3);
    expect(st.localMails.some((m) => m.kind === 'build_complete')).toBe(true);
  });

  it('回归 #19d：拆除或失活市政厅后自动将四类分税归并为统一 residential 档', () => {
    const terrain = makeFlatTerrain();
    const t0 = 1_700_000_000_000;
    const session = createCitySimSession({
      terrain,
      level: 3,
      money: 1_000_000,
      clockOriginMs: t0,
      enableHourlyPipeline: false,
      taxByClass: {
        residential: 'low',
        commercial: 'high',
        industrial: 'normal',
        agricultural: 'high',
      },
    });
    const st = session.getState();
    addRoadSegment(st, {
      id: 799,
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 9, SIM_MAP_SIZE),
        tileIndexOf(11, 9, SIM_MAP_SIZE),
        tileIndexOf(12, 9, SIM_MAP_SIZE),
      ],
      length: 3,
      status: 'active',
    });
    upsertFacility(st, {
      id: 800,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(st);
    // 市政厅在役且连路时保持分税
    session.stepFrame(t0 + 1_000);
    expect(session.getTaxRates()).toEqual({
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'high',
    });

    // 市政厅被拆除后，自动归并为统一 residential 档
    removeFacility(st, 800);
    session.notifyStateMutated(undefined, t0 + 2_000, { refreshDerived: true });
    expect(session.getTaxRates()).toEqual({
      residential: 'low',
      commercial: 'low',
      industrial: 'low',
      agricultural: 'low',
    });
  });

  it('回归 #38 C5/C15：离线待结算期按完成游戏小时扣额度、不折损人口经验，且剥离暂存税 moneyXp', () => {
    const terrain = makeFlatTerrain();
    const t0 = 1_700_000_000_000;
    const makeRichCity = (splitFrames = false) => {
      let perfClock = 0;
      const s = createCitySimSession({
        terrain,
        level: 6,
        money: 5_000_000,
        clockOriginMs: t0,
        frameBudgetMs: splitFrames ? 4 : 1_000,
        perfNow: () => {
          if (splitFrames) perfClock += 1;
          return perfClock;
        },
        taxByClass: {
          residential: 'high',
          commercial: 'high',
          industrial: 'high',
          agricultural: 'high',
        },
      });
      const st = s.getState();
      addRoadSegment(st, {
        id: 1,
        grade: 'two_lane',
        elevated: false,
        tiles: Array.from({ length: 30 }, (_, i) => tileIndexOf(10 + i, 9, SIM_MAP_SIZE)),
        length: 30,
        status: 'active',
      });
      for (let i = 0; i < 3; i += 1) {
        upsertFacility(st, {
          id: 2 + i * 2,
          kind: 'utility_plant',
          subtype: 'water_plant',
          level: 3,
          anchorX: 10 + i * 6,
          anchorY: 7,
          width: 2,
          depth: 2,
          status: 'active',
          startedAt: 0,
          finishAt: 0,
        });
        upsertFacility(st, {
          id: 3 + i * 2,
          kind: 'utility_plant',
          subtype: 'thermal_power_plant',
          level: 3,
          anchorX: 13 + i * 6,
          anchorY: 7,
          width: 2,
          depth: 2,
          status: 'active',
          startedAt: 0,
          finishAt: 0,
        });
      }
      for (let i = 0; i < 6; i += 1) {
        const resId = 10 + i * 2;
        const comId = 11 + i * 2;
        upsertBuilding(st, {
          id: resId,
          type: 'residential',
          anchorX: 10 + i * 4,
          anchorY: 10,
          width: 2,
          depth: 2,
          doorRoadId: 1,
          category: 'res_low',
          variant: 0,
          styleSeed: 1 + i,
          growthCount: 1,
          density: 'high',
          stars: 3,
          residentsByEdu: [400, 400, 400, 200],
          jobsByStars: [0, 0, 0, 0],
          status: 'active',
          statusSince: 0,
        });
        upsertBuilding(st, {
          id: comId,
          type: 'commercial',
          anchorX: 12 + i * 4,
          anchorY: 10,
          width: 2,
          depth: 2,
          doorRoadId: 1,
          category: 'mall',
          variant: 0,
          styleSeed: 20 + i,
          growthCount: 1,
          density: 'high',
          stars: 3,
          residentsByEdu: [0, 0, 0, 0],
          jobsByStars: [200, 200, 200, 0],
          status: 'active',
          statusSince: 0,
        });
        st.jobAssignments.push({
          residentialId: resId,
          employerId: comId,
          edu: 0,
          count: 400,
          transitRatioBps: 0,
          commuteMinutes: 10,
        });
      }
      rebuildRoadGridAndGraph(st);
      recomputeUtilities(st);
      return s;
    };
    const expectedStepXp = (
      s: ReturnType<typeof makeRichCity>,
      taxCents: number,
    ): { readonly popXp: number; readonly moneyXp: number } => {
      const avg = getCityAverageSatisfaction(s.getState(), s.getConfig());
      return computeHourlyXpGain({
        population: avg.totalPopulation,
        satisfactionTier: avg.tier,
        money: s.getState().money,
        eligibleIncomeCents: taxCents,
        config: s.getConfig(),
      });
    };

    // 对照组：正常在线跑 1 游戏小时（22 微步），产出 popXp + moneyXp
    const online = makeRichCity(false);
    const onlineStep = online.stepFrame(t0 + 60_000);
    const onlineTax = onlineStep.hourlyTaxDelta?.moneyDelta ?? 0;
    const onlineXp = expectedStepXp(online, onlineTax);
    expect(onlineStep.tick.hourlyStepsRun).toBe(22);
    expect(onlineXp.moneyXp).toBeGreaterThan(0);
    expect(onlineXp.popXp).toBeGreaterThan(0);
    expect(onlineStep.hourlyXpDelta).toBe(onlineXp.popXp + onlineXp.moneyXp);

    // 实验组 A：跨多帧跑完 1 游戏小时，验证跨帧也能准确扣 1 小时额度并剥离 moneyXp
    const splitOffline = makeRichCity(true);
    splitOffline.setOfflinePopXpHourCap(10);
    let splitXp = 0;
    let splitSteps = 0;
    let splitFrames = 0;
    for (let f = 0; f < 40; f += 1) {
      const res = splitOffline.stepFrame(t0 + 60_000);
      splitFrames += 1;
      splitSteps += res.tick.hourlyStepsRun;
      splitXp += res.hourlyXpDelta;
      if (res.tick.pendingHourlySteps === 0) break;
    }
    expect(splitFrames).toBeGreaterThan(1);
    expect(splitSteps).toBe(22);
    expect(splitXp).toBe(onlineXp.popXp);

    // 实验组 B：连续跑 10 个游戏小时（每小时都完整保留 popXp 且剥离 moneyXp），第 11 小时额度耗尽归零
    const offline = makeRichCity(false);
    offline.setOfflinePopXpHourCap(10);
    for (let h = 1; h <= 10; h += 1) {
      const step = offline.stepFrame(t0 + h * 60_000);
      const stepXp = expectedStepXp(offline, step.hourlyTaxDelta?.moneyDelta ?? 0);
      expect(stepXp.moneyXp).toBeGreaterThan(0);
      expect(step.hourlyXpDelta).toBe(stepXp.popXp);
    }
    const h11 = offline.stepFrame(t0 + 11 * 60_000);
    expect(h11.hourlyTaxDelta?.moneyDelta ?? 0).toBeGreaterThan(0);
    expect(h11.hourlyXpDelta).toBe(0);
  });
});
