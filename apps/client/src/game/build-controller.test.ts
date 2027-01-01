import {
  addRoadSegment,
  decodeCitySave,
  encodeCitySave,
  rebuildRoadGridAndGraph,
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
import { type BuildSyncBatchInput, createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';

function makeTestTerrain(options: { climate?: Climate; forestTiles?: number[] } = {}): TerrainData {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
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
      seed: 77,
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

function makeMockSync() {
  const batches: BuildSyncBatchInput[] = [];
  const markDirty = vi.fn();
  return {
    batches,
    markDirty,
    sink: {
      enqueueLocalChanges: vi.fn((input: BuildSyncBatchInput) => {
        batches.push(input);
      }),
      saveManager: { markDirty },
    },
  };
}

describe('build-controller 建造、清森林、拆除、撤销与检查状态机', () => {
  it('画路八方向吸附→松手蓝色把手微调→端点续画折线→双指取消清空虚影', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const controller = createBuildController({ session, nowMs: () => 10_000 });

    expect(controller.selectTool('two_lane')).toEqual({ ok: true, tool: 'two_lane' });
    controller.beginStroke(10, 10);
    // (15, 11) 偏斜较小应吸附为正东 (15, 10)
    controller.updateStroke(15, 11);
    let snap = controller.getSnapshot(10_000);
    expect(snap.isDrawingStroke).toBe(true);
    expect(snap.handles).toHaveLength(0); // 画线中尚未松手，不显示把手
    expect(snap.roadPreview?.pathTiles).toHaveLength(6);
    expect(snap.roadPreview?.totalCost).toBe(6 * 4_000);

    // 松手后出现起点与终点蓝色把手。
    controller.endStroke();
    snap = controller.getSnapshot(10_000);
    expect(snap.isDrawingStroke).toBe(false);
    expect(snap.handles.map((h) => ({ role: h.role, x: h.x, y: h.y }))).toEqual([
      { role: 'start', x: 10, y: 10 },
      { role: 'end', x: 15, y: 10 },
    ]);

    // 拖动终点把手缩短至 (13, 10)（共 4 格）。
    const resized = controller.dragHandle(1, 13, 10);
    expect(resized?.pathTiles).toHaveLength(4);
    expect(resized?.totalCost).toBe(4 * 4_000);

    // 从终点续画垂直折线段至 (13, 13)，一起计价（4 + 3 = 7 格）。
    const extended = controller.appendSegmentFromEndpoint('end', 13, 13);
    expect(extended?.pathTiles).toHaveLength(7);
    expect(extended?.totalCost).toBe(7 * 4_000);
    expect(controller.getSnapshot(10_000).handles).toHaveLength(3);

    // 画到一半双指落下：cancelActiveStroke 立即清空笔画与虚影。
    controller.beginStroke(20, 20);
    controller.updateStroke(25, 20);
    controller.cancelActiveStroke();
    const afterCancel = controller.getSnapshot(10_000);
    expect(afterCancel.isDrawingStroke).toBe(false);
    expect(afterCancel.roadPreview).toBeNull();
    expect(afterCancel.waypoints).toHaveLength(0);
  });

  it('高速地面/高架切换、立交喇叭/苜蓿叶切换及未解锁工具拦截', () => {
    const terrain = makeTestTerrain();
    const lowLvSession = createCitySimSession({ terrain, money: 50_000_000, level: 1 });
    const lowCtrl = createBuildController({ session: lowLvSession });
    expect(lowCtrl.selectTool('four_lane')).toEqual({
      ok: false,
      errorCode: 'LEVEL_LOCKED',
      requiredLevel: 2,
    });
    expect(lowCtrl.selectTool('highway')).toEqual({
      ok: false,
      errorCode: 'LEVEL_LOCKED',
      requiredLevel: 7,
    });

    // Lv7 解锁高速公路：先修一条东西向地面高速，再拉南北向高速交叉触发立交模板切换。
    const session = createCitySimSession({ terrain, money: 50_000_000, level: 7 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: Array.from({ length: 15 }, (_, i) => tileIndexOf(30 + i, 40, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session });
    expect(ctrl.selectTool('highway')).toEqual({ ok: true, tool: 'highway' });
    ctrl.beginStroke(37, 34);
    ctrl.updateStroke(37, 46);
    ctrl.endStroke();

    const groundPrev = ctrl.getSnapshot().roadPreview;
    expect(groundPrev).toMatchObject({
      elevated: false,
      interchanges: [{ template: 'trumpet' }],
    });

    // 切换立交模板为苜蓿叶（7×7）。
    const cloverPrev = ctrl.setInterchangeTemplate('cloverleaf');
    expect(cloverPrev).toMatchObject({
      interchanges: [{ template: 'cloverleaf', width: 7 }],
    });

    // 切换高架高速（单格由 35,000 升至 85,000）。
    const elevPrev = ctrl.setHighwayElevated(true);
    expect(elevPrev).toMatchObject({ elevated: true });
    expect(elevPrev ? elevPrev.roadCost : 0).toBeGreaterThan(groundPrev ? groundPrev.roadCost : 0);
    expect(ctrl.getSnapshot().activeToolName).toBe('高架高速');
  });

  it('资金不足硬拒绝不扣款，拖把手缩短至余额内后确认扣款入同步队列，并留在建造模式', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 16_000, level: 1 });
    const mockSync = makeMockSync();
    const ctrl = createBuildController({
      session,
      syncController: mockSync.sink,
      nowMs: () => 5_000,
    });

    ctrl.selectTool('two_lane');
    ctrl.beginStroke(10, 10);
    ctrl.updateStroke(15, 10); // 6 格 = 24,000 > 16,000
    ctrl.endStroke();

    const preview = ctrl.getSnapshot(5_000).roadPreview;
    expect(preview?.canAfford).toBe(false);
    expect(preview?.shortfall).toBe(8_000);

    const fail = ctrl.confirmPreview(5_000);
    expect(fail).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: 24_000,
      shortfall: 8_000,
    });
    expect(session.getState().money).toBe(16_000);
    expect(mockSync.batches).toHaveLength(0);

    // 拖把手缩短为 4 格（16,000 <= 16,000）后确认成功。
    ctrl.dragHandle(1, 13, 10);
    const ok = ctrl.confirmPreview(5_000);
    expect(ok.ok).toBe(true);
    expect(session.getState().money).toBe(0);
    expect(mockSync.batches).toHaveLength(1);
    expect(mockSync.batches[0]?.moneyDelta).toBe(-16_000);
    expect(mockSync.batches[0]?.changes?.roadsUpsert).toHaveLength(1);
    expect(mockSync.markDirty).toHaveBeenCalled();

    // 确认后留在建造模式可接着画，且退出建造模式后 10 秒撤销仍保留。
    expect(ctrl.getSnapshot(5_000).mode).toBe('build');
    expect(ctrl.getSnapshot(5_000).activeTool).toBe('two_lane');
    expect(ctrl.getUndoRemainingMs(7_000)).toBe(8_000);
    ctrl.exitBuildMode();
    expect(ctrl.getSnapshot(7_000).mode).toBe('idle');
    expect(ctrl.getActiveUndo(7_000)?.paid).toBe(16_000);
  });

  it('10 秒撤销 9.9 s 成功全额退款并恢复、10.1 s 拒绝；超过 10 秒可按剩余工期比例取消工地', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const mockSync = makeMockSync();
    const ctrl = createBuildController({
      session,
      syncController: mockSync.sink,
      nowMs: () => 1_000,
    });

    // 第一笔：9.9 s 内撤销成功并全额退。
    ctrl.selectTool('four_lane'); // 30s 工期，10,000/格
    ctrl.beginStroke(10, 10);
    ctrl.updateStroke(13, 10); // 4 格 = 40,000
    ctrl.endStroke();
    const c1 = ctrl.confirmPreview(1_000);
    expect(c1.ok).toBe(true);
    expect(session.getState().money).toBe(460_000);

    const undoOk = ctrl.undoLast(1_000 + 9_900);
    expect(undoOk.ok).toBe(true);
    if (undoOk.ok) expect(undoOk.refunded).toBe(40_000);
    expect(session.getState().money).toBe(500_000);
    expect(session.getRenderSnapshot(10_900).roads).toHaveLength(0);
    expect(mockSync.batches[mockSync.batches.length - 1]?.moneyDelta).toBe(40_000);

    // 第二笔：10.1 s 时撤销被拒，随后在 15 s 处取消工地退回 50% 费用（20,000）。
    ctrl.beginStroke(20, 20);
    ctrl.updateStroke(23, 20);
    ctrl.endStroke();
    const c2 = ctrl.confirmPreview(20_000);
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;

    const undoExpired = ctrl.undoLast(20_000 + 10_100);
    expect(undoExpired).toEqual({ ok: false, errorCode: 'UNDO_EXPIRED' });

    const cId = c2.createdConstructionIds[0] ?? 0;
    const cancelRes = ctrl.cancelConstructionSite(cId, 20_000 + 15_000);
    expect(cancelRes.ok).toBe(true);
    if (cancelRes.ok) {
      expect(cancelRes.fullRefund).toBe(false);
      expect(cancelRes.refunded).toBe(20_000);
    }
    expect(session.getState().money).toBe(480_000);
    expect(session.getRenderSnapshot(35_000).roads).toHaveLength(0);
  });

  it('拆除模式（D9/D9b）：点选单段/框选多段与失路楼预览、负资金免费拆除及 10 秒撤销恢复', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: -50_000, level: 2 });
    const state = session.getState();

    const road1 = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 10, SIM_MAP_SIZE),
        tileIndexOf(11, 10, SIM_MAP_SIZE),
        tileIndexOf(12, 10, SIM_MAP_SIZE),
      ],
    });
    const road2 = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [
        tileIndexOf(10, 14, SIM_MAP_SIZE),
        tileIndexOf(11, 14, SIM_MAP_SIZE),
        tileIndexOf(12, 14, SIM_MAP_SIZE),
      ],
    });
    upsertBuilding(state, {
      id: 700,
      type: 'residential',
      anchorX: 10,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: road1,
      category: 'res',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [24, 6, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    rebuildRoadGridAndGraph(state);

    const mockSync = makeMockSync();
    const ctrl = createBuildController({
      session,
      syncController: mockSync.sink,
      nowMs: () => 1_000,
    });
    expect(ctrl.selectTool('demolish')).toEqual({ ok: true, tool: 'demolish' });

    // 点选 road1 一格选中整段，并预览唯一贴路楼 700 失路（30 人）。
    const tapPrev = ctrl.tapDemolishTile(11, 10);
    expect(tapPrev.roadSegmentIds).toEqual([road1]);
    expect(tapPrev.disconnectedBuildingCount).toBe(1);
    expect(tapPrev.disconnectedPopulation).toBe(30);

    // 框选包含 road1 与 road2 两条路。
    const boxPrev = ctrl.selectDemolishRect({ x0: 10, y0: 10, x1: 12, y1: 14 });
    expect(boxPrev.roadSegmentIds).toEqual([road1, road2]);
    expect(boxPrev.buildingIds).toEqual([700]);

    // 负资金依然允许免费拆除。
    const demRes = ctrl.confirmDemolish(1_000);
    expect(demRes.ok).toBe(true);
    expect(session.getState().money).toBe(-50_000);
    expect(session.getRenderSnapshot(1_000).roads.every((r) => r.status === 'demolishing')).toBe(
      true,
    );

    // 10 秒内撤销全部恢复为 active。
    const undoRes = ctrl.undoLast(5_000);
    expect(undoRes.ok).toBe(true);
    expect(session.getRenderSnapshot(5_000).roads.every((r) => r.status === 'active')).toBe(true);
  });

  it('新路口 D3 免费切换、建成路口 E8 付费 ¥100 切换及点地图检查优先级（工地>设施>路口>路段）', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const state = session.getState();

    // 先建一条东西向两车道（已建成）。
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 7 }, (_, i) => tileIndexOf(20 + i, 23, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => 1_000 });
    ctrl.selectTool('two_lane');
    ctrl.beginStroke(23, 20);
    ctrl.updateStroke(23, 26);
    ctrl.endStroke();

    const crossTile = tileIndexOf(23, 23, SIM_MAP_SIZE);
    const previewInter = ctrl
      .getSnapshot()
      .roadPreview?.intersections.find((i) => i.tileIndex === crossTile);
    expect(previewInter?.kind).toBe('signal');

    // D3 确认前免费切换为环岛。
    expect(ctrl.togglePreviewIntersectionKind(crossTile)).toEqual({
      kind: 'changed',
      nextKind: 'roundabout',
    });
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);

    // 施工期间点击交叉格：优先级 工地 > 路口。
    const duringSite = ctrl.inspectTile(crossTile, 2_000);
    expect(duringSite?.kind).toBe('construction');

    // 完工后（+5s）点击交叉格：命中路口（roundabout），再执行 E8 付费 ¥100 切回 signal。
    session.stepFrame(7_000);
    const afterDone = ctrl.inspectTile(crossTile, 7_000);
    expect(afterDone).toMatchObject({
      kind: 'intersection',
      conversion: { currentKind: 'roundabout', nextKind: 'signal', cost: 10_000 },
    });

    const moneyBefore = session.getState().money;
    const toggleRes = ctrl.toggleBuiltIntersectionKind(crossTile, 7_500);
    expect(toggleRes).toMatchObject({ ok: true, nextKind: 'signal', cost: 10_000 });
    expect(session.getState().money).toBe(moneyBefore - 10_000);

    // 点击普通路段格：命中 road。
    const roadTile = tileIndexOf(21, 23, SIM_MAP_SIZE);
    expect(ctrl.inspectTile(roadTile, 7_500)).toMatchObject({ kind: 'road', lanes: 2 });

    // 叠加一个已建成设施后：优先级 设施 > 路段。
    upsertFacility(state, {
      id: 888,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 21,
      anchorY: 23,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    expect(ctrl.inspectTile(roadTile, 7_500)?.kind).toBe('facility');
  });

  it('托盘目录、气候奖励建筑状态、seenNewTags 消退、清森林与 CTSV v2 保存重载闭环', () => {
    const f1 = tileIndexOf(5, 5, SIM_MAP_SIZE);
    const f2 = tileIndexOf(6, 5, SIM_MAP_SIZE);
    const terrain = makeTestTerrain({ climate: 'cold', forestTiles: [f1, f2] });
    const session = createCitySimSession({ terrain, money: 500_000, level: 6 });
    const state = session.getState();

    // 放入一座已建市政厅与一座在建环保中心。
    upsertFacility(state, {
      id: 601,
      kind: 'reward_building',
      subtype: 'city_hall',
      level: 1,
      anchorX: 50,
      anchorY: 50,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 602,
      kind: 'reward_building',
      subtype: 'eco_center',
      level: 1,
      anchorX: 60,
      anchorY: 60,
      width: 2,
      depth: 2,
      status: 'constructing',
      startedAt: 1_000,
      finishAt: 601_000,
    });
    upsertConstruction(state, {
      id: 603,
      objectId: 602,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 800_000,
      startedAt: 1_000,
      finishAt: 601_000,
      undoUntil: 11_000,
    });

    const ctrl = createBuildController({ session, nowMs: () => 301_000 });
    const snap = ctrl.getSnapshot(301_000);
    expect(snap.categories).toHaveLength(8);
    expect(ctrl.hasAnyNewTag()).toBe(true);
    expect(ctrl.categoryHasNewTag('rewards')).toBe(true);

    const rewards = snap.catalogByCategory.rewards;
    // 寒冷气候有冰雪大世界，无热带植物园/花海公园。
    expect(rewards.some((r) => r.id === 'ice_world')).toBe(true);
    expect(rewards.some((r) => r.id === 'tropical_garden')).toBe(false);
    expect(rewards.find((r) => r.id === 'city_hall')?.rewardStatus).toBe('built');
    expect(rewards.find((r) => r.id === 'eco_center')?.rewardStatus).toBe('constructing');
    expect(rewards.find((r) => r.id === 'eco_center')?.constructionProgress).toBeCloseTo(0.5, 2);
    expect(rewards.find((r) => r.id === 'alpine_ski_resort')?.rewardStatus).toBe('locked');

    // 消退所有已解锁卡片的“新”标签后，hasAnyNewTag 变为 false。
    for (const item of snap.catalogItems) {
      if (item.unlocked) ctrl.markToolSeen(item.newTag);
    }
    expect(ctrl.hasAnyNewTag()).toBe(false);
    expect(ctrl.categoryHasNewTag('roads')).toBe(false);

    // 清森林刷子清除 (5,5)-(6,5) 两格（3,000 分），随后 CTSV v2 保存并重载，验证全部状态一致。
    expect(ctrl.selectTool('clear_forest')).toEqual({ ok: true, tool: 'clear_forest' });
    ctrl.beginStroke(5, 5);
    ctrl.updateStroke(6, 5);
    ctrl.endStroke();
    expect(ctrl.getSnapshot().clearForestPreview?.tileCount).toBe(2);
    expect(ctrl.confirmPreview(301_000).ok).toBe(true);

    const encoded = encodeCitySave(session.exportSave(12));
    const reloadedSession = createCitySimSession({
      terrain,
      initialSave: decodeCitySave(encoded.bytes),
      level: 6,
    });
    const reloadedCtrl = createBuildController({ session: reloadedSession, nowMs: () => 301_000 });
    expect(reloadedCtrl.hasAnyNewTag()).toBe(false);
    expect(reloadedSession.getRenderSnapshot().clearedForestTiles).toBe(2);
  });

  it('托盘解锁等级严格对齐 10 级解锁表、同格微移去重不重复通知、且先落盘版本再分发同步增量', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 5_000_000, level: 10 });

    const seenVersionsDuringSync: number[] = [];
    const ctrl = createBuildController({
      session,
      syncController: {
        enqueueLocalChanges: () => {
          seenVersionsDuringSync.push(session.getVersion());
        },
      },
      nowMs: () => 1_000,
    });

    const items = new Map(
      ctrl.getSnapshot(1_000).catalogItems.map((it) => [it.id, it.unlockLevel]),
    );
    expect(items.get('rail_passenger_station')).toBe(3);
    expect(items.get('zone_agriculture')).toBe(2);
    expect(items.get('fire_station')).toBe(3);
    expect(items.get('hospital')).toBe(4);
    expect(items.get('groundwater_plant')).toBe(1);
    expect(items.get('wind_power_plant')).toBe(5);
    expect(items.get('solar_power_plant')).toBe(5);
    expect(items.get('domestic_airport')).toBe(8);
    expect(items.get('park')).toBe(4);

    // 同格拖动去重：重复传入相同吸附终点不触发多余回调
    expect(ctrl.getMode()).toBe('idle');
    ctrl.selectTool('two_lane');
    expect(ctrl.getMode()).toBe('build');
    const listener = vi.fn();
    const unsub = ctrl.subscribe(listener);
    ctrl.beginStroke(10, 10);
    ctrl.updateStroke(14, 10);
    const countAfterMove = listener.mock.calls.length;
    ctrl.updateStroke(14, 10);
    expect(listener.mock.calls.length).toBe(countAfterMove);
    ctrl.endStroke();

    const countAfterEnd = listener.mock.calls.length;
    ctrl.dragHandle(1, 14, 10);
    expect(listener.mock.calls.length).toBe(countAfterEnd);

    // 确认建造时先完成 finalizeMutation（session.version 已递增）再调用 enqueueLocalChanges
    const verBeforeCommit = session.getVersion();
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);
    expect(seenVersionsDuringSync).toEqual([verBeforeCommit + 1]);
    unsub();
  });

  it('10 秒撤销与 D8 工地取消向同步层标记 flushImmediately=true，常规建造不触发即时同步', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 4 });
    const mockSync = makeMockSync();
    const ctrl = createBuildController({
      session,
      syncController: mockSync.sink,
      nowMs: () => 1_000,
    });

    ctrl.selectTool('four_lane');
    ctrl.beginStroke(10, 10);
    ctrl.updateStroke(13, 10);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);
    expect(mockSync.batches[0]?.flushImmediately).toBeUndefined();

    expect(ctrl.undoLast(4_000).ok).toBe(true);
    expect(mockSync.batches[1]?.flushImmediately).toBe(true);

    ctrl.beginStroke(20, 20);
    ctrl.updateStroke(23, 20);
    ctrl.endStroke();
    const built = ctrl.confirmPreview(10_000);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(mockSync.batches[2]?.flushImmediately).toBeUndefined();

    expect(ctrl.cancelConstructionSite(built.createdConstructionIds[0] ?? 0, 25_000).ok).toBe(true);
    expect(mockSync.batches[3]?.flushImmediately).toBe(true);
  });

  it('分区刷：四卡启用、密度锁（Lv3/Lv6）、农业 Lv2 锁、水面过滤/坡格/清林预付、资金不足与 10 秒撤销', () => {
    const f1 = tileIndexOf(22, 21, SIM_MAP_SIZE);
    const terrain = makeTestTerrain({ forestTiles: [f1] });
    terrain.surface[tileIndexOf(20, 21, SIM_MAP_SIZE)] = encodeSurfaceByte(
      WATER_RIVER,
      false,
      MINERAL_NONE,
    );
    const stride = SIM_MAP_SIZE + 1;
    terrain.heights[21 * stride + 24] = 1;
    terrain.heights[22 * stride + 24] = 1;

    const lv1Ctrl = createBuildController({
      session: createCitySimSession({ terrain, money: 500_000, level: 1 }),
      nowMs: () => 1_000,
    });
    expect(
      lv1Ctrl
        .getSnapshot(1_000)
        .catalogByCategory.zones.every((c) => c.implemented && c.activeTool),
    ).toBe(true);
    expect(lv1Ctrl.selectTool('zone_agriculture')).toEqual({
      ok: false,
      errorCode: 'LEVEL_LOCKED',
      requiredLevel: 2,
    });
    expect(lv1Ctrl.setZoneDensityCap('medium')).toEqual({
      ok: false,
      locked: true,
      unlockLevel: 3,
    });
    expect(lv1Ctrl.setZoneDensityCap('high')).toEqual({ ok: false, locked: true, unlockLevel: 6 });

    const session = createCitySimSession({ terrain, money: 3_000, level: 3 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(19 + i, 20, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const mockSync = makeMockSync();
    const ctrl = createBuildController({
      session,
      syncController: mockSync.sink,
      nowMs: () => 10_000,
    });
    expect(ctrl.setZoneDensityCap('medium')).toEqual({
      ok: true,
      locked: false,
      densityCap: 'medium',
    });
    expect(ctrl.selectTool('zone_residential')).toEqual({ ok: true, tool: 'zone_residential' });

    ctrl.beginStroke(20, 21);
    ctrl.updateStroke(23, 21);
    ctrl.endStroke();

    const preview = ctrl.getSnapshot(10_000).zonePreview;
    expect(preview).toMatchObject({
      canConfirm: false,
      forestPrepayTiles: [f1],
    });
    expect(preview?.excludedWaterTiles).toContain(tileIndexOf(20, 21, SIM_MAP_SIZE));
    expect(preview?.tileIndices).toHaveLength(3);
    expect(preview?.slopeTiles).toContain(tileIndexOf(23, 21, SIM_MAP_SIZE));
    expect(ctrl.confirmPreview(10_000)).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
    });

    ctrl.cancelActiveStroke();
    expect(ctrl.getSnapshot(10_000).zonePreview).toBeNull();

    session.setMoney(500_000);
    ctrl.beginStroke(20, 21);
    ctrl.updateStroke(23, 21);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(10_000).ok).toBe(true);
    expect(mockSync.batches[0]?.changes?.clearedForestTiles).toBe(0);

    expect(ctrl.undoLast(19_900).ok).toBe(true);
    expect(session.getState().money).toBe(500_000);
    expect(session.getState().zoneGrid[tileIndexOf(21, 21, SIM_MAP_SIZE)]).toBe(0);

    ctrl.beginStroke(21, 21);
    ctrl.updateStroke(22, 21);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(20_000).ok).toBe(true);
    expect(ctrl.undoLast(30_100)).toEqual({ ok: false, errorCode: 'UNDO_EXPIRED' });
  });

  it('分区重刷三情形（同密0费/升密差价/降密不退款）与换类征收', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 1_000_000, level: 6 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(10 + i, 10, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => 1_000 });
    ctrl.selectTool('zone_residential');
    ctrl.setZoneDensityCap('low');
    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);

    // 同类同密重刷：0 费、无变更
    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.getSnapshot(2_000).zonePreview).toMatchObject({
      changedTileCount: 0,
      totalCost: 0,
    });

    // 同类升密：仅收差价
    ctrl.setZoneDensityCap('medium');
    expect(ctrl.getSnapshot(2_000).zonePreview).toMatchObject({ changedTileCount: 4 });
    expect(ctrl.confirmPreview(2_000).ok).toBe(true);

    // 同类降密：0 费、不退款
    ctrl.setZoneDensityCap('low');
    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.getSnapshot(3_000).zonePreview).toMatchObject({
      totalCost: 0,
      hasDowngradeNoRefund: true,
    });
    expect(ctrl.confirmPreview(3_000).ok).toBe(true);

    // 换类分区征收旧住宅楼
    upsertBuilding(state, {
      id: 710,
      type: 'residential',
      anchorX: 11,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 3,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 6, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    session.notifyStateMutated();

    ctrl.selectTool('zone_commercial');
    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.getSnapshot(4_000).zonePreview).toMatchObject({
      expropriatedBuildingIds: [710],
      expropriatedBuildingCount: 1,
      expropriatedAffectedCount: 16,
    });
    expect(ctrl.confirmPreview(4_000).ok).toBe(true);
    expect(state.buildings.get(710)?.status).toBe('vacating');

    expect(ctrl.undoLast(5_000).ok).toBe(true);
    expect(state.buildings.get(710)?.status).toBe('active');
  });

  it('推土机拆“分区 + 楼”：点选单栋楼与矩形框选、负资金免费可用、10 秒撤销与到期清分区', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 1_000_000, level: 4 });
    const state = session.getState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 8 }, (_, i) => tileIndexOf(10 + i, 10, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => 1_000 });
    ctrl.selectTool('zone_residential');
    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);

    upsertBuilding(state, {
      id: 711,
      type: 'residential',
      anchorX: 11,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 3,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 6, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    session.notifyStateMutated();

    session.setMoney(-80_000);
    ctrl.selectTool('demolish');
    ctrl.tapDemolishTile(11, 11);
    expect(ctrl.getSnapshot(6_000).zoneDemolishPreview).toMatchObject({
      buildingIds: [711],
      canAfford: true,
      totalCost: 0,
    });
    expect(ctrl.confirmDemolish(6_000).ok).toBe(true);
    expect(state.buildings.get(711)?.status).toBe('demolishing');
    expect(ctrl.undoLast(9_000).ok).toBe(true);
    expect(state.buildings.get(711)?.status).toBe('active');

    ctrl.beginStroke(11, 11);
    ctrl.updateStroke(12, 12);
    ctrl.endStroke();
    expect(ctrl.confirmDemolish(10_000).ok).toBe(true);
    const stepFinal = session.stepFrame(20_200);
    expect(stepFinal.syncChanges?.buildingsRemove).toContain(711);
    expect(state.buildings.has(711)).toBe(false);
    expect(state.zoneGrid[tileIndexOf(11, 11, SIM_MAP_SIZE)]).toBe(0);
  });

  it('点选优先级（工地>设施>楼>路口>路段>空分区格）与 E1/E2/E6/E12 完整输出', () => {
    const terrain = makeTestTerrain();
    const session = createCitySimSession({ terrain, money: 500_000, level: 4 });
    const state = session.getState();

    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: Array.from({ length: 12 }, (_, i) => tileIndexOf(10 + i, 10, SIM_MAP_SIZE)),
    });
    rebuildRoadGridAndGraph(state);

    const ctrl = createBuildController({ session, nowMs: () => 1_000 });
    ctrl.selectTool('zone_residential');
    ctrl.beginStroke(10, 11);
    ctrl.updateStroke(12, 11);
    ctrl.endStroke();
    expect(ctrl.confirmPreview(1_000).ok).toBe(true);

    const e12 = ctrl.inspectTile(tileIndexOf(11, 11, SIM_MAP_SIZE), 2_000);
    expect(e12).toMatchObject({
      kind: 'empty_zone',
      diagnosis: { zone: 'residential', missingWater: true },
    });
    expect(e12?.kind === 'empty_zone' ? e12.contiguousTiles.length : 0).toBe(3);

    upsertBuilding(state, {
      id: 801,
      type: 'residential',
      anchorX: 14,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [8, 4, 2, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertBuilding(state, {
      id: 802,
      type: 'industrial',
      anchorX: 16,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'buildingMaterial',
      variant: 0,
      styleSeed: 2,
      growthCount: 1,
      density: 'low',
      stars: 2,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [10, 6, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertBuilding(state, {
      id: 803,
      type: 'agricultural',
      anchorX: 18,
      anchorY: 11,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'grain',
      variant: 0,
      styleSeed: 3,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [4, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    session.notifyStateMutated();

    expect(ctrl.inspectTile(tileIndexOf(14, 11, SIM_MAP_SIZE), 2_000)).toMatchObject({
      kind: 'building',
      building: { type: 'residential', totalResidents: 14 },
    });
    expect(ctrl.inspectTile(tileIndexOf(16, 11, SIM_MAP_SIZE), 2_000)).toMatchObject({
      kind: 'building',
      building: {
        type: 'industrial',
        missingChannel: 'riverPort',
        sellDestinationText: '销往本城',
      },
    });
    expect(ctrl.inspectTile(tileIndexOf(18, 11, SIM_MAP_SIZE), 2_000)).toMatchObject({
      kind: 'farm',
      building: { category: 'grain' },
    });

    upsertFacility(state, {
      id: 950,
      kind: 'public_service',
      subtype: 'police_station',
      level: 1,
      anchorX: 14,
      anchorY: 11,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    expect(ctrl.inspectTile(tileIndexOf(14, 11, SIM_MAP_SIZE), 2_000)?.kind).toBe('facility');

    upsertConstruction(state, {
      id: 951,
      objectId: 950,
      kind: 'build',
      fromLevel: 0,
      toLevel: 1,
      paid: 10_000,
      startedAt: 1_000,
      finishAt: 20_000,
      undoUntil: 11_000,
    });
    expect(ctrl.inspectTile(tileIndexOf(14, 11, SIM_MAP_SIZE), 2_000)?.kind).toBe('construction');
  });

  it('2 级解锁且仪式不展示的内河码头（river_port）带“新”角标并点亮建造按钮，点击选择后消退', () => {
    const terrain = makeTestTerrain({ climate: 'temperate' });
    const session = createCitySimSession({ terrain, money: 500_000, level: 2 });
    const ctrl = createBuildController({ session, nowMs: () => 1_000 });

    const snapBefore = ctrl.getSnapshot(1_000);
    const riverPortCard = snapBefore.catalogByCategory.hubs.find((i) => i.id === 'river_port');
    const fourLaneCard = snapBefore.catalogByCategory.roads.find((i) => i.id === 'four_lane');
    expect(riverPortCard?.unlocked).toBe(true);
    expect(riverPortCard?.isNew).toBe(true);
    expect(fourLaneCard?.unlocked).toBe(true);
    expect(fourLaneCard?.isNew).toBe(false);
    expect(ctrl.categoryHasNewTag('hubs')).toBe(true);
    expect(ctrl.hasAnyNewTag()).toBe(true);

    // 点击选择内河码头后写入 seenNewTags 消退角标
    expect(ctrl.selectTool('river_port')).toEqual({ ok: true, tool: 'river_port' });
    expect(session.getState().seenNewTags.has('river_port')).toBe(true);
    const snapAfter = ctrl.getSnapshot(1_000);
    expect(snapAfter.catalogByCategory.hubs.find((i) => i.id === 'river_port')?.isNew).toBe(false);
    expect(ctrl.categoryHasNewTag('hubs')).toBe(false);
    expect(ctrl.hasAnyNewTag()).toBe(false);
  });
});
