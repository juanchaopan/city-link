import type { BudgetByService, CitySyncResult, SyncBuilding } from '@city-link/protocol';
import {
  addRoadSegment,
  applyZoneBrush,
  BALANCE_CONFIG_V1,
  rebuildRoadGridAndGraph,
  recomputeEnvironmentField,
  recomputeServiceCoverage,
  recomputeUtilities,
  SIM_MAP_SIZE,
  tileIndexOf,
  upsertBuilding,
  upsertConstruction,
  upsertFacility,
} from '@city-link/sim';
import {
  type Climate,
  encodeSurfaceByte,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
  WATER_RIVER,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import type { SyncCityInput } from '../net/game-client';
import { type BuildSyncBatchInput, createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import { createSyncController } from './sync-controller';

const BASE_TIME = 1_730_000_000_000;

function makeFacilityTestTerrain(
  options: {
    climate?: Climate;
    riverColX?: number;
    hillRect?: { x0: number; y0: number; x1: number; y1: number };
    forestTiles?: number[];
  } = {},
): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  if (options.riverColX !== undefined) {
    for (let y = 0; y < size; y += 1) {
      surface[y * size + options.riverColX] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
    }
  }
  if (options.hillRect) {
    const r = options.hillRect;
    for (let vy = r.y0; vy <= r.y1 + 1; vy += 1) {
      for (let vx = r.x0; vx <= r.x1 + 1; vx += 1) {
        heights[vy * (size + 1) + vx] = 1;
      }
    }
  }
  for (const tile of options.forestTiles ?? []) {
    surface[tile] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
  }
  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: options.climate ?? 'temperate',
      seed: 320,
      salt: 0,
      terrainScore: 880,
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

function makeResidential(id: number, x: number, y: number, residents = 40): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: x,
    anchorY: y,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'residential',
    variant: 0,
    styleSeed: id,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [residents, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
}

function makeMockSyncResult(syncSeq = 1): CitySyncResult {
  return {
    serverTime: BASE_TIME + 5_000,
    syncSeq,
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
  };
}

function mustFindById<T extends { readonly id: string }>(list: readonly T[], id: string): T {
  const item = list.find((entry) => entry.id === id);
  if (!item) throw new Error(`missing catalog item: ${id}`);
  return item;
}

describe('Issue #32 工作单元 4：设施目录、D6/D15 建造换厂与刷子、D9 拆除提示与 E4 预算同步', () => {
  it('建造托盘完整开放公共服务、水电燃气 6×3 级、公园垃圾与本气候奖励建筑四态', () => {
    const terrain = makeFacilityTestTerrain({ climate: 'temperate' });
    const session = createCitySimSession({ terrain, level: 6, money: 50_000_000 });
    const state = session.getState();

    // 1 座活跃奖励建筑、1 座在建奖励建筑、1 座拆除中奖励建筑（均视为 built/constructing，不可重复建造）
    upsertFacility(state, {
      id: 101,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 102,
      kind: 'reward_building',
      subtype: 'eco_center',
      level: 1,
      anchorX: 16,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: BASE_TIME,
      finishAt: BASE_TIME + 200_000,
    });
    upsertConstruction(state, {
      id: 103,
      objectId: 102,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 250_000,
      startedAt: BASE_TIME,
      finishAt: BASE_TIME + 200_000,
      undoUntil: BASE_TIME + 10_000,
    });
    upsertFacility(state, {
      id: 104,
      kind: 'reward_building',
      subtype: 'library',
      level: 1,
      anchorX: 20,
      anchorY: 10,
      width: 2,
      depth: 2,
      status: 'demolishing',
      startedAt: 0,
      finishAt: 0,
    });
    session.notifyStateMutated(undefined, BASE_TIME + 100_000);

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME + 100_000 });
    const snap = ctrl.getSnapshot(BASE_TIME + 100_000);

    // 公共服务 5 项全开放并映射正确自动视图
    const services = snap.catalogByCategory.services;
    expect(services).toHaveLength(5);
    expect(services.every((item) => item.implemented && item.autoDataView === 'service')).toBe(
      true,
    );
    expect(mustFindById(services, 'police_station').autoServiceSubMode).toBe('police');
    expect(mustFindById(services, 'hospital').unlockLevel).toBe(4);
    expect(mustFindById(services, 'elementary_school').autoServiceSubMode).toBe('school');

    // 水电燃气 6 类 × 3 级 = 18 张卡，二三级分别 Lv5/Lv6
    const utilities = snap.catalogByCategory.utilities;
    expect(utilities).toHaveLength(18);
    expect(utilities.every((item) => item.implemented && item.autoDataView === 'utilities')).toBe(
      true,
    );
    expect(mustFindById(utilities, 'water_plant').unlockLevel).toBe(1);
    expect(mustFindById(utilities, 'water_plant_2').unlockLevel).toBe(5);
    expect(mustFindById(utilities, 'water_plant_3').unlockLevel).toBe(6);
    expect(mustFindById(utilities, 'gas_plant').unlockLevel).toBe(4);
    expect(mustFindById(utilities, 'wind_power_plant').unlockLevel).toBe(5);

    // 公园与垃圾 + 清森林全部开放
    const parks = snap.catalogByCategory.parks;
    expect(parks.map((p) => p.id)).toEqual(['park', 'waste_land', 'clear_forest']);
    expect(parks.every((p) => p.implemented)).toBe(true);
    expect(mustFindById(parks, 'park').autoDataView).toBe('environment');
    expect(mustFindById(parks, 'waste_land').autoServiceSubMode).toBe('waste');

    // 奖励建筑按温和气候过滤（<= 26 座）并正确派生四态
    const rewards = snap.catalogByCategory.rewards;
    expect(rewards.length).toBeLessThanOrEqual(26);
    expect(rewards.every((r) => r.implemented && r.activeTool === `reward:${r.id}`)).toBe(true);
    expect(rewards.some((r) => r.id === 'lakeside_old_town')).toBe(true);
    expect(rewards.some((r) => r.id === 'alpine_ski_resort')).toBe(false);
    expect(mustFindById(rewards, 'city_hall').rewardStatus).toBe('built');
    expect(mustFindById(rewards, 'library').rewardStatus).toBe('built');
    expect(mustFindById(rewards, 'eco_center').rewardStatus).toBe('constructing');
    expect(mustFindById(rewards, 'eco_center').constructionProgress).toBeCloseTo(0.5, 2);
    expect(mustFindById(rewards, 'stadium').rewardStatus).toBe('available');
    expect(mustFindById(rewards, 'lakeside_old_town').rewardStatus).toBe('locked');
  });

  it('D6 定点放置自动切换并恢复视图、采样特殊地形发亮格、处理征收与 10 秒撤销', () => {
    const forestTile = tileIndexOf(22, 22, SIM_MAP_SIZE);
    const terrain = makeFacilityTestTerrain({
      riverColX: 15,
      hillRect: { x0: 30, y0: 20, x1: 36, y1: 26 },
      forestTiles: [forestTile],
    });
    const session = createCitySimSession({ terrain, level: 6, money: 5_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 20 }, (_, i) => tileIndexOf(16 + i, 24, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertBuilding(state, makeResidential(501, 21, 22, 48));
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const batches: BuildSyncBatchInput[] = [];
    const ctrl = createBuildController({
      session,
      syncController: {
        enqueueLocalChanges: (b) => {
          batches.push(b);
        },
      },
      nowMs: () => BASE_TIME,
    });

    // 选中派出所自动切到 F2 警察视图；退出后恢复原视图
    session.setDataViewState('population');
    expect(ctrl.selectTool('police_station')).toEqual({ ok: true, tool: 'police_station' });
    expect(session.getDataViewState()).toEqual({ mode: 'service', serviceSubMode: 'police' });

    // 落在住宅楼 + 森林上：预览正确算出征收栋数/人数与清森林附加费
    const preview = ctrl.setFacilityPlacementAnchor(21, 22);
    expect(preview).not.toBeNull();
    if (!preview) throw new Error('expected preview');
    expect(preview.valid).toBe(true);
    expect(preview.expropriatedBuildingIds).toEqual([501]);
    expect(preview.expropriatedAffectedCount).toBe(48);
    expect(preview.clearedForestTiles).toEqual([forestTile]);
    expect(preview.forestCost).toBe(BALANCE_CONFIG_V1.money.clearForestPerTile);

    const moneyBefore = state.money;
    const confirmed = ctrl.confirmPreview(BASE_TIME);
    expect(confirmed.ok).toBe(true);
    expect(state.money).toBe(moneyBefore - preview.totalCost);
    expect(batches).toHaveLength(1);
    expect(batches[0]?.changes?.objectsUpsert).toHaveLength(1);

    // 10 秒内撤销全额退还资金并恢复建筑与森林
    const undone = ctrl.undoLast(BASE_TIME + 5_000);
    expect(undone.ok).toBe(true);
    expect(state.money).toBe(moneyBefore);
    expect(state.facilities.size).toBe(0);
    expect(state.buildings.get(501)?.status).toBe('active');

    // 特殊地形发亮格：水厂仅沿河格发亮；风电仅丘陵格发亮
    ctrl.selectTool('water_plant');
    expect(session.getDataViewState().mode).toBe('utilities');
    const waterHighlights = ctrl.setFacilityHighlightViewport({
      minX: 12,
      maxX: 24,
      minY: 18,
      maxY: 22,
    });
    expect(waterHighlights.length).toBeGreaterThan(0);
    // 远离河道 (22, 20) 不应发亮
    expect(waterHighlights).not.toContain(tileIndexOf(22, 20, SIM_MAP_SIZE));
    expect(waterHighlights).toContain(tileIndexOf(16, 20, SIM_MAP_SIZE));

    // 相同视口边界重复调用短路，不递增版本也不触发订阅通知
    let notifyCount = 0;
    const unsubscribe = ctrl.subscribe(() => {
      notifyCount += 1;
    });
    const versionBeforeSameBounds = ctrl.getSnapshot(BASE_TIME).version;
    const sameWaterHighlights = ctrl.setFacilityHighlightViewport({
      minX: 12,
      maxX: 24,
      minY: 18,
      maxY: 22,
    });
    expect(sameWaterHighlights).toBe(waterHighlights);
    expect(notifyCount).toBe(0);
    expect(ctrl.getSnapshot(BASE_TIME).version).toBe(versionBeforeSameBounds);
    unsubscribe();

    ctrl.selectTool('wind_power_plant');
    const windHighlights = ctrl.setFacilityHighlightViewport({
      minX: 25,
      maxX: 36,
      minY: 18,
      maxY: 26,
    });
    expect(windHighlights.length).toBeGreaterThan(0);
    expect(windHighlights).toContain(tileIndexOf(31, 21, SIM_MAP_SIZE));
    expect(windHighlights).not.toContain(tileIndexOf(26, 20, SIM_MAP_SIZE));

    // 退出建造模式恢复原有数据视图
    ctrl.exitBuildMode();
    expect(session.getDataViewState().mode).toBe('population');
  });

  it('D15 换等级（升补差价、负资金仍允许 0 元降级不退款）与换种类及工地取消精确还原旧厂', () => {
    const terrain = makeFacilityTestTerrain({
      hillRect: { x0: 20, y0: 20, x1: 30, y1: 30 },
    });
    const session = createCitySimSession({ terrain, level: 6, money: 5_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 12 }, (_, i) => tileIndexOf(20 + i, 26, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 201,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 22,
      anchorY: 22,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });

    // 1. 火电 1 级 → 火电 2 级：走换等级补差价
    ctrl.selectTool('thermal_power_plant_2');
    const upPrev = ctrl.setFacilityPlacementAnchor(22, 22);
    if (!upPrev) throw new Error('expected upPrev');
    expect(upPrev.valid).toBe(true);
    expect(upPrev.mode).toBe('upgrade_level');
    expect(upPrev.replacedFacilityId).toBe(201);
    const upRes = ctrl.confirmPreview(BASE_TIME);
    if (!upRes.ok) throw new Error('expected upgrade ok');
    expect(state.facilities.get(201)?.status).toBe('upgrading');

    // 取消升级工地精确还原旧厂为 active
    const cancelRes = ctrl.cancelConstructionSite(
      upRes.createdConstructionIds[0] ?? 0,
      BASE_TIME + 2_000,
    );
    expect(cancelRes.ok).toBe(true);
    expect(state.facilities.get(201)).toMatchObject({ status: 'active', level: 1 });

    // 2. 换种类：火电 1 级 → 风电 1 级（在丘陵上合法，按全价换种类）
    ctrl.selectTool('wind_power_plant');
    const repPrev = ctrl.setFacilityPlacementAnchor(22, 22);
    if (!repPrev) throw new Error('expected repPrev');
    expect(repPrev.valid).toBe(true);
    expect(repPrev.mode).toBe('replace_kind');
    expect(repPrev.facilityCost).toBe(
      BALANCE_CONFIG_V1.money.utilities.windPowerPlant[0].buildCost,
    );

    // 3. 负资金下允许 0 元降级（二级降一级写不退款），禁止花钱新造
    const fac = state.facilities.get(201);
    if (!fac) throw new Error('expected facility 201');
    fac.level = 2;
    session.setMoney(-50_000);
    ctrl.selectTool('thermal_power_plant');
    const downPrev = ctrl.setFacilityPlacementAnchor(22, 22);
    if (!downPrev) throw new Error('expected downPrev');
    expect(downPrev).toMatchObject({
      valid: true,
      mode: 'downgrade_level',
      isDowngradeNoRefund: true,
      totalCost: 0,
      canConfirm: true,
    });
    expect(ctrl.confirmPreview(BASE_TIME + 20_000).ok).toBe(true);
  });

  it('D15 公园与垃圾矩形刷子创建单源设施不写 zonePatches，支持 10 秒撤销', () => {
    const terrain = makeFacilityTestTerrain({ riverColX: 10 });
    const session = createCitySimSession({ terrain, level: 4, money: 5_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 10 }, (_, i) => tileIndexOf(11 + i, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const batches: BuildSyncBatchInput[] = [];
    const ctrl = createBuildController({
      session,
      syncController: {
        enqueueLocalChanges: (b) => {
          batches.push(b);
        },
      },
      nowMs: () => BASE_TIME,
    });

    // 公园刷子拖过河格 x=10 自动过滤河格，仅保留平地 (11..13, 21..22)
    expect(ctrl.selectTool('park')).toEqual({ ok: true, tool: 'park' });
    expect(session.getDataViewState().mode).toBe('environment');
    ctrl.beginStroke(10, 21);
    ctrl.updateStroke(13, 22);
    ctrl.endStroke();

    const snap = ctrl.getSnapshot(BASE_TIME);
    expect(snap.facilityBrushPreview?.valid).toBe(true);
    expect(snap.facilityBrushPreview?.excludedTiles).toHaveLength(2);
    expect(snap.facilityBrushPreview?.validTiles).toHaveLength(6);

    const confirmRes = ctrl.confirmPreview(BASE_TIME);
    expect(confirmRes.ok).toBe(true);
    expect(state.zonePatches).toHaveLength(0);
    expect(batches[0]?.changes?.objectsUpsert?.every((o) => o.kind === 'park')).toBe(true);
    expect(batches[0]?.changes?.zonePatches).toBeUndefined();

    // 10 秒内撤销删除所建公园
    expect(ctrl.undoLast(BASE_TIME + 4_000).ok).toBe(true);
    expect(state.facilities.size).toBe(0);
  });

  it('D9 拆除设施预览受影响楼宇，10 秒到期移除后立即重算覆盖并在 noticeStore 发出非阻塞提示', () => {
    const terrain = makeFacilityTestTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: 5_000_000,
      clockOriginMs: BASE_TIME,
      enableHourlyPipeline: false,
    });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 12 }, (_, i) => tileIndexOf(20 + i, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 301,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 22,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertBuilding(state, makeResidential(401, 22, 21, 50));
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);
    recomputeServiceCoverage(state, BALANCE_CONFIG_V1);
    recomputeUtilities(state, BALANCE_CONFIG_V1);
    recomputeEnvironmentField(state, session.getTerrainView(), BALANCE_CONFIG_V1);
    session.notifyStateMutated(undefined, BASE_TIME);

    // 查 E4 气泡详情
    const inspect = createBuildController({ session, nowMs: () => BASE_TIME }).inspectTile(
      tileIndexOf(22, 18, SIM_MAP_SIZE),
      BASE_TIME,
    );
    expect(inspect).toMatchObject({
      kind: 'facility',
      detail: { kind: 'public_service', coveredBuildingCount: 1, coveredPopulation: 50 },
    });

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    ctrl.selectTool('demolish');
    ctrl.tapDemolishTile(22, 18);
    expect(ctrl.getSnapshot(BASE_TIME).facilityDemolishPreview).toMatchObject({
      valid: true,
      impact: { affectedBuildingCount: 1 },
    });

    expect(ctrl.confirmDemolish(BASE_TIME).ok).toBe(true);
    expect(state.facilities.get(301)?.status).toBe('demolishing');

    // 10 秒撤销窗内设施仍生效、不发提示
    session.stepFrame(BASE_TIME + 5_000);
    expect(state.facilities.has(301)).toBe(true);
    expect(session.getNotices()).toHaveLength(0);

    // 超过 10 秒拆除落地：设施移除、覆盖立即清零、noticeStore 收到非阻塞提示
    const noticesReceived: string[] = [];
    const unsub = session.noticeStore.subscribe((list) => {
      const last = list[list.length - 1];
      if (last) noticesReceived.push(last.message);
    });
    const stepRes = session.stepFrame(BASE_TIME + 11_000);
    unsub();

    expect(state.facilities.has(301)).toBe(false);
    expect(stepRes.demolitionNotices).toHaveLength(1);
    expect(noticesReceived[0]).toContain('已拆除派出所');
    expect(noticesReceived[0]).toContain('1 栋');
    expect(session.getServiceCoverageSummary().coveredBuildingCountByService.policeStation).toBe(0);
  });

  it('E4 调预算在负资金下可用、触发 800ms 全城冒表情事件、并经协议 v7 budgetByService 同步与扣减小时维护费', async () => {
    const terrain = makeFacilityTestTerrain();
    const session = createCitySimSession({
      terrain,
      level: 4,
      money: -20_000,
      clockOriginMs: BASE_TIME,
      frameBudgetMs: 1_000,
    });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(20 + i, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    upsertFacility(state, {
      id: 310,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 22,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const captured: { budgetByService?: BudgetByService; expenseReported?: number }[] = [];
    const kv = new Map<string, string>();
    const syncCtrl = createSyncController({
      cityId: 'city_v7_budget',
      sessionId: 'sess_v7',
      syncSeq: 0,
      money: -20_000,
      creditsApplied: 0,
      client: {
        syncCity: vi.fn(async (req: SyncCityInput) => {
          captured.push({
            budgetByService: req.budgetByService,
            expenseReported: req.expenseReported,
          });
          return Promise.resolve(makeMockSyncResult(captured.length));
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
      getBudgetByService: () => session.getBudgetByService(),
    });

    const ctrl = createBuildController({
      session,
      syncController: syncCtrl,
      nowMs: () => BASE_TIME,
    });

    // 负资金下允许调高警察预算且不自动降档
    const budgetRes = ctrl.setPublicServiceBudget('police', 'high', BASE_TIME + 1_000);
    expect(budgetRes.changed).toBe(true);
    expect(session.getBudgetByService().police).toBe('high');

    // 800 ms 浮动表情事件在 1,400 ms 时仍有效，在 1,800 ms 时自动过期
    expect(session.getRenderSnapshot(BASE_TIME + 1_400).budgetEmojiEvents).toHaveLength(1);
    expect(session.getRenderSnapshot(BASE_TIME + 1_800).budgetEmojiEvents).toHaveLength(0);

    // 推进 1 个游戏小时（先锚定起始时钟，再前进 60s）：自动扣减小时维护费、不自动降档预算、并记入 SyncController 支出上报
    session.stepFrame(BASE_TIME);
    const moneyBeforeHour = state.money;
    const step = session.stepFrame(BASE_TIME + 60_000);
    expect(step.hourlyMaintenanceDelta).not.toBeNull();
    expect(step.hourlyMaintenanceDelta?.expenseReported).toBeGreaterThan(0);
    expect(state.money).toBe(moneyBeforeHour - (step.hourlyMaintenanceDelta?.expenseReported ?? 0));
    expect(session.getBudgetByService().police).toBe('high');

    if (step.hourlyMaintenanceDelta) {
      syncCtrl.recordLocalMaintenanceAccrual(step.hourlyMaintenanceDelta);
    }
    await syncCtrl.syncNow();
    expect(captured).toHaveLength(1);
    expect(captured[0]?.budgetByService).toEqual({
      police: 'high',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    });
    expect(captured[0]?.expenseReported).toBe(step.hourlyMaintenanceDelta?.expenseReported);
    syncCtrl.dispose();
  });

  it('建在原分区格上的设施用推土机单点优先走单设施拆除预览与确认；取消设施扩建标脏外圈恢复森林格', () => {
    // 1. 建在原分区格上的设施：单格点选推土机应命中单设施拆除而非被底层分区屏蔽
    // 选 (32,21) 放在相邻分块 cx=2, cy=1，与 2×2 原厂 (30,21) 所在的 cx=1, cy=1 分属不同分块，
    // 确保只有纳入 facilityConstructionForestMeta.clearedTiles 时 cx=2 才会被标脏！
    const forestTile = tileIndexOf(32, 21, SIM_MAP_SIZE);
    const terrain = makeFacilityTestTerrain({ forestTiles: [forestTile] });
    const session = createCitySimSession({ terrain, level: 8, money: 50_000_000 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 20 }, (_, i) => tileIndexOf(18 + i, 20, SIM_MAP_SIZE)),
      status: 'active',
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const zoneRes = applyZoneBrush(
      state,
      session.getTerrainView(),
      { zone: 'residential', densityCap: 'low', rect: { x0: 20, y0: 18, x1: 22, y1: 19 } },
      BASE_TIME,
      BALANCE_CONFIG_V1,
    );
    expect(zoneRes.ok).toBe(true);
    const facTile = tileIndexOf(20, 18, SIM_MAP_SIZE);
    expect(state.zoneGrid[facTile]).toBeGreaterThan(0);

    upsertFacility(state, {
      id: 410,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 20,
      anchorY: 18,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    session.notifyStateMutated(undefined, BASE_TIME, { refreshDerived: true });

    const ctrl = createBuildController({ session, nowMs: () => BASE_TIME });
    ctrl.selectTool('demolish');
    ctrl.tapDemolishTile(20, 18);
    const demSnap = ctrl.getSnapshot(BASE_TIME);
    expect(demSnap.facilityDemolishPreview?.valid).toBe(true);
    expect(demSnap.facilityDemolishPreview?.facility?.id).toBe(410);
    expect(demSnap.zoneDemolishPreview).toBeNull();

    const confirmDem = ctrl.confirmDemolish(BASE_TIME + 500);
    expect(confirmDem.ok).toBe(true);
    if (confirmDem.ok && 'kind' in confirmDem) {
      expect(confirmDem.kind).toBe('facility_demolish');
    }
    expect(state.zoneGrid[facTile]).toBeGreaterThan(0);

    // 2. 2×2 地下水厂 I (30,21) 升级为 3×3 地下水厂 II 清除跨分块外圈 (32,21) 森林后取消施工
    upsertFacility(state, {
      id: 420,
      kind: 'utility_plant',
      subtype: 'groundwaterPlant',
      level: 1,
      anchorX: 30,
      anchorY: 21,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    session.notifyStateMutated(undefined, BASE_TIME + 1_000, { refreshDerived: true });
    session.consumeDirtyChunks();

    ctrl.selectTool('groundwater_plant_2');
    ctrl.setFacilityPlacementAnchor(30, 21);
    const upgradeRes = ctrl.confirmPreview(BASE_TIME + 2_000);
    expect(upgradeRes.ok).toBe(true);
    if (!upgradeRes.ok) return;
    const upgradeCid = upgradeRes.createdConstructionIds[0];
    if (upgradeCid === undefined) throw new Error('expected upgrade construction id');
    expect(state.facilityConstructionForestMeta.get(upgradeCid)?.clearedTiles).toContain(
      forestTile,
    );

    session.consumeDirtyChunks();
    const cancelRes = ctrl.cancelConstructionSite(upgradeCid, BASE_TIME + 3_000);
    expect(cancelRes.ok).toBe(true);
    const dirtyChunks = session.consumeDirtyChunks();
    const forestChunkIdx = (21 >> 4) * 16 + (32 >> 4);
    expect(dirtyChunks.some((c) => c.index === forestChunkIdx)).toBe(true);
  });
});
