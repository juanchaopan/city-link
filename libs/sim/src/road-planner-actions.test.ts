import type { SyncBuilding } from '@city-link/protocol';
import { describe, expect, it } from 'vitest';
import {
  cancelConstruction,
  commitClearForest,
  commitDemolish,
  commitRoadPlan,
  toggleIntersectionKind,
  undoLastAction,
} from './road-actions';
import { buildSnappedPolyline, snapToEightDirections } from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewClearForest, previewDemolish, previewRoadPlan } from './road-planner';
import { collectHighwayContinuationMatches } from './road-templates';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  getIntersectionAtTile,
  getRoadSegment,
  isForestCleared,
  listRoadSegments,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  upsertBuilding,
} from './sim-state';
import { TERRAIN_SURFACE, tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

function createFlatTerrain(): SimTerrainView {
  const size = SIM_MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  heights.fill(1);
  surface.fill(TERRAIN_SURFACE.LAND);
  return { size, heights, surface };
}

function makeBuilding(
  id: number,
  anchorX: number,
  anchorY: number,
  residents: number,
): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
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

describe('road-planner & road-actions', () => {
  it('校验道路等级解锁与资金不足硬拒绝（含负资金）', () => {
    const terrain = createFlatTerrain();
    const lv1 = createCitySimState({ level: 1, money: 100_000 });
    const fourLaneLocked = previewRoadPlan(lv1, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(fourLaneLocked.valid).toBe(false);
    expect(fourLaneLocked.errorCodes).toContain('LEVEL_LOCKED');
    expect(commitRoadPlan(lv1, terrain, fourLaneLocked, 1_000)).toEqual({
      ok: false,
      errorCode: 'LEVEL_LOCKED',
    });

    const hwLocked = previewRoadPlan(createCitySimState({ level: 6, money: 5_000_000 }), terrain, {
      grade: 'highway',
      waypoints: [
        { x: 10, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    expect(hwLocked.errorCodes).toContain('LEVEL_LOCKED');

    // 资金不足（正数不足与负资金）
    const poor = createCitySimState({ level: 1, money: 10_000 });
    const plan = previewRoadPlan(poor, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 }, // 5 格 = 20,000
      ],
    });
    expect(plan.valid).toBe(true);
    expect(plan.canAfford).toBe(false);
    expect(plan.canConfirm).toBe(false);
    expect(plan.totalCost).toBe(20_000);
    expect(plan.shortfall).toBe(10_000);
    const rej = commitRoadPlan(poor, terrain, plan, 1_000);
    expect(rej).toEqual({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: 20_000,
      shortfall: 10_000,
    });
    expect(poor.money).toBe(10_000);
    expect(poor.roads.count).toBe(0);

    // 负资金场景
    const negative = createCitySimState({ level: 1, money: -5_000 });
    const negPlan = previewRoadPlan(negative, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 11, y: 10 }, // 2 格 = 8,000
      ],
    });
    expect(negPlan.canAfford).toBe(false);
    expect(negPlan.shortfall).toBe(13_000);
  });

  it('原处换等级：升级补差价与比例工期、施工中保留旧等级通车；降级差价为 0 不退款且按全工期', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4, money: 200_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const p1 = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 }, // 5 格 = 20,000
      ],
    });
    const c1 = commitRoadPlan(state, terrain, p1, 1_000);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    const roadId = c1.createdRoadIds[0] ?? 0;
    scheduler.tick(state, 10_000);
    expect(getRoadSegment(state, roadId)?.status).toBe('active');

    // 升级至四车道：5*(10000-4000)=30000，工期 ceil(30 * 30000 / 50000) = 18s
    const up = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(up.isUpgradeOnly).toBe(true);
    expect(up.totalCost).toBe(30_000);
    expect(up.roadDurationSec).toBe(18);
    const cUp = commitRoadPlan(state, terrain, up, 20_000);
    expect(cUp.ok).toBe(true);
    // 施工期间保留旧等级 two_lane 通车
    expect(getRoadSegment(state, roadId)?.grade).toBe('two_lane');
    expect(getRoadSegment(state, roadId)?.status).toBe('upgrading');

    // 完工后切换为 four_lane active
    scheduler.tick(state, 38_000);
    expect(getRoadSegment(state, roadId)?.grade).toBe('four_lane');
    expect(getRoadSegment(state, roadId)?.status).toBe('active');

    // 降级回两车道：差价 0 不退款、工期 5s
    const moneyBeforeDown = state.money;
    const down = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(down.isDowngradeOnly).toBe(true);
    expect(down.totalCost).toBe(0);
    expect(down.canAfford).toBe(true);
    expect(down.roadDurationSec).toBe(5);
    const cDown = commitRoadPlan(state, terrain, down, 40_000);
    expect(cDown.ok).toBe(true);
    expect(state.money).toBe(moneyBeforeDown);
    scheduler.tick(state, 46_000);
    expect(getRoadSegment(state, roadId)?.grade).toBe('two_lane');
  });

  it('清森林自动计入与独立刷子、高架压楼征收工期取 max(工期, 120s)', () => {
    const terrain = createFlatTerrain();
    terrain.surface[tileIndexOf(5, 5)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(6, 5)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(10, 20)] = TERRAIN_SURFACE.FOREST;
    terrain.surface[tileIndexOf(11, 20)] = TERRAIN_SURFACE.FOREST;

    const state = createCitySimState({ level: 8, money: 5_000_000 });
    const brush = previewClearForest(state, terrain, { x0: 5, y0: 5, x1: 7, y1: 5 });
    expect(brush.tileCount).toBe(2);
    expect(brush.totalCost).toBe(3_000);
    expect(brush.durationSec).toBe(6);

    const cBrush = commitClearForest(state, terrain, brush, 1_000);
    expect(cBrush.ok).toBe(true);
    expect(isForestCleared(state, tileIndexOf(5, 5))).toBe(true);
    if (cBrush.ok) {
      const undo = undoLastAction(state, cBrush.undoRecord, 5_000);
      expect(undo.ok).toBe(true);
      expect(isForestCleared(state, tileIndexOf(5, 5))).toBe(false);
    }

    // 高架高速压楼征收 + 自动清森林
    upsertBuilding(state, makeBuilding(301, 12, 20, 32));
    const plan = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 20 },
        { x: 14, y: 20 },
      ],
    });
    expect(plan.clearedForestTiles).toHaveLength(2);
    expect(plan.forestCost).toBe(3_000);
    expect(plan.forestDurationSec).toBe(6);
    expect(plan.expropriatedBuildingIds).toEqual([301]);
    expect(plan.expropriatedPopulation).toBe(32);
    expect(plan.buildDurationSec).toBe(11); // 5 + 6
    expect(plan.effectiveDurationSec).toBe(120); // max(11, 120)

    const cPlan = commitRoadPlan(state, terrain, plan, 10_000);
    expect(cPlan.ok).toBe(true);
    expect(state.buildings.get(301)?.status).toBe('vacating');
    expect(state.buildings.get(301)?.statusSince).toBe(10_000);
  });

  it('10 秒撤销边界（9.9s 通过 / 10.1s 拒绝）与工地按比例取消退款及 E8 路口切换', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4, money: 500_000 });
    const plan = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 13, y: 10 }, // 4 格 = 40,000, 工期 30s
      ],
    });

    // 9.9s 撤销全额退还
    const c1 = commitRoadPlan(state, terrain, plan, 1_000);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(state.money).toBe(460_000);
    const uOk = undoLastAction(state, c1.undoRecord, 10_900);
    expect(uOk.ok).toBe(true);
    expect(state.money).toBe(500_000);
    expect(state.roads.count).toBe(0);

    // 10.1s 撤销拒绝；15s 时取消工程退 50% (20,000)
    const c2 = commitRoadPlan(state, terrain, plan, 20_000);
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    expect(undoLastAction(state, c2.undoRecord, 30_100)).toEqual({
      ok: false,
      errorCode: 'UNDO_EXPIRED',
    });
    const cancelRes = cancelConstruction(state, c2.createdConstructionIds[0] ?? 0, 35_000);
    expect(cancelRes.ok).toBe(true);
    if (cancelRes.ok) {
      expect(cancelRes.fullRefund).toBe(false);
      expect(cancelRes.refunded).toBe(20_000);
    }
    expect(state.money).toBe(480_000);
    expect(state.roads.count).toBe(0);

    // E8 建成后切换路口红绿灯 <-> 环岛（收费 ¥100 = 10,000 分）
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(10, 30, 14, 30).tiles,
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(12, 28, 12, 32).tiles,
    });
    rebuildRoadGridAndGraph(state);
    const center = tileIndexOf(12, 30);
    expect(getIntersectionAtTile(state, center)?.kind).toBe('signal');

    const t1 = toggleIntersectionKind(state, terrain, center, 50_000);
    expect(t1.ok).toBe(true);
    if (t1.ok) {
      expect(t1.nextKind).toBe('roundabout');
      expect(t1.cost).toBe(10_000);
    }
    expect(state.money).toBe(470_000);
    expect(state.roadGraphDirty).toBe(true);

    // 资金不足时 E8 拒绝
    state.money = 5_000;
    expect(toggleIntersectionKind(state, terrain, center, 51_000)).toEqual({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: 10_000,
      shortfall: 5_000,
    });
  });

  it('拆除免费且负资金可用，精确识别失路楼（忽略高速），10 秒内恢复，到期后失路楼 120 秒搬空移除', () => {
    const state = createCitySimState({ level: 8, money: -20_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(10, 10, 14, 10).tiles,
    });
    // 旁边再建一条地面高速紧贴楼另一侧，高速不计为可开门道路
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 13, 14, 13).tiles,
    });
    rebuildRoadGridAndGraph(state);

    upsertBuilding(state, makeBuilding(401, 11, 11, 20)); // 北贴 two_lane，南贴 highway
    const preview = previewDemolish(state, { roadSegmentIds: [roadId] });
    expect(preview.valid).toBe(true);
    expect(preview.totalCost).toBe(0);
    expect(preview.disconnectedBuildingIds).toEqual([401]);
    expect(preview.disconnectedPopulation).toBe(20);

    // 负资金下允许提交拆除并在 9.9s 内撤销恢复
    const c1 = commitDemolish(state, preview, 1_000);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(getRoadSegment(state, roadId)?.status).toBe('demolishing');
    const u1 = undoLastAction(state, c1.undoRecord, 10_900);
    expect(u1.ok).toBe(true);
    expect(getRoadSegment(state, roadId)?.status).toBe('active');

    // 再次拆除，过 10 秒撤销期后调度器移除道路并将失路楼置为 vacating，再过 120 秒移除
    const c2 = commitDemolish(state, preview, 20_000);
    expect(c2.ok).toBe(true);
    scheduler.tick(state, 30_000); // 正好 10s 边界，仍在撤销窗口内
    expect(getRoadSegment(state, roadId)).toBeDefined();
    expect(state.buildings.get(401)?.status).toBe('active');

    scheduler.tick(state, 30_100); // 10.1s 正式移除道路
    expect(getRoadSegment(state, roadId)).toBeUndefined();
    expect(state.buildings.get(401)?.status).toBe('vacating');
    expect(state.buildings.get(401)?.statusSince).toBe(30_100);

    scheduler.tick(state, 150_100); // 搬空满 120s 移除
    expect(state.buildings.has(401)).toBe(false);
  });

  it('C1：短工期 5s 两车道在 6s 完工后，9.9s 撤销仍全额退还并删除路段', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4, money: 500_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const plan = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 }, // 3 格 = 12,000, 工期 5s
      ],
    });
    const cRoad = commitRoadPlan(state, terrain, plan, 1_000);
    expect(cRoad.ok).toBe(true);
    if (!cRoad.ok) return;
    scheduler.tick(state, 7_000); // 已过 5s 完工
    expect(getRoadSegment(state, cRoad.createdRoadIds[0] ?? 0)?.status).toBe('active');
    const u99 = undoLastAction(state, cRoad.undoRecord, 10_900); // 9.9s 仍在撤销窗内
    expect(u99.ok).toBe(true);
    expect(state.money).toBe(500_000);
    expect(state.roads.count).toBe(0);
  });

  it('C2：清森林工程 toLevel=0 支持撤销恢复位图与超时按比例取消；拆除 finishAt===startedAt；超时取消报 CONSTRUCTION_ALREADY_FINISHED', () => {
    const terrain = createFlatTerrain();
    for (let x = 2; x <= 6; x++) {
      terrain.surface[tileIndexOf(x, 2)] = TERRAIN_SURFACE.FOREST; // 5 格 = 15s 清森林工期
    }
    const state = createCitySimState({ level: 4, money: 500_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const brush = previewClearForest(state, terrain, { x0: 2, y0: 2, x1: 6, y1: 2 });
    const cForest1 = commitClearForest(state, terrain, brush, 20_000);
    expect(cForest1.ok).toBe(true);
    if (!cForest1.ok) return;
    expect(cForest1.syncDelta.constructionsUpsert[0]).toMatchObject({
      kind: 'build',
      fromLevel: 0,
      toLevel: 0,
    });
    const cancelWithinUndo = cancelConstruction(
      state,
      cForest1.createdConstructionIds[0] ?? 0,
      25_000,
    );
    expect(cancelWithinUndo).toMatchObject({
      ok: true,
      fullRefund: true,
      refunded: brush.totalCost,
    });
    expect(isForestCleared(state, tileIndexOf(2, 2))).toBe(false);

    // 超过 10s 但在 15s 工期内（+12s，剩 3/15 = 20%，退 1 格清林费）：按比例对称回滚 1 格，保留 4 格已清
    const cForest2 = commitClearForest(state, terrain, brush, 30_000);
    expect(cForest2.ok).toBe(true);
    if (!cForest2.ok) return;
    const cancelProrated = cancelConstruction(
      state,
      cForest2.createdConstructionIds[0] ?? 0,
      42_000,
    );
    expect(cancelProrated).toMatchObject({
      ok: true,
      fullRefund: false,
      refunded: Math.floor((brush.totalCost * 3) / 15),
    });
    expect(isForestCleared(state, tileIndexOf(2, 2))).toBe(false);
    expect(isForestCleared(state, tileIndexOf(3, 2))).toBe(true);
    expect(state.clearedForestTiles).toBe(4);

    // 拆除工程 finishAt === startedAt；普通工程超过 finishAt 且超过 undoUntil 取消报 CONSTRUCTION_ALREADY_FINISHED
    const plan = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 12, y: 10 },
      ],
    });
    const cRoad2 = commitRoadPlan(state, terrain, plan, 60_000);
    expect(cRoad2.ok).toBe(true);
    if (!cRoad2.ok) return;
    expect(cancelConstruction(state, cRoad2.createdConstructionIds[0] ?? 0, 75_000)).toEqual({
      ok: false,
      errorCode: 'CONSTRUCTION_ALREADY_FINISHED',
    });
    scheduler.tick(state, 75_000);
    const demoPrev = previewDemolish(state, { roadSegmentIds: [cRoad2.createdRoadIds[0] ?? 0] });
    const cDemo = commitDemolish(state, demoPrev, 80_000);
    expect(cDemo).toMatchObject({
      ok: true,
      syncDelta: {
        constructionsUpsert: [{ finishAt: 80_000, undoUntil: 90_000 }],
      },
    });
  });

  it('C3 & C8：拒绝同级重画 NO_CHANGES、拒绝触碰在建/升级/拆除中路段 ROAD_BUSY、局部换等级拆分旧段且升级开工保持旧等级', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4, money: 500_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    // 1) 新建 6 格两车道 (10..15, 20)
    const basePlan = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 10, y: 20 },
        { x: 15, y: 20 },
      ],
    });
    const cBase = commitRoadPlan(state, terrain, basePlan, 1_000);
    expect(cBase.ok).toBe(true);
    if (!cBase.ok) return;
    const baseId = cBase.createdRoadIds[0] ?? 0;

    // 施工期间禁止拆除，也禁止重叠换等级（ROAD_BUSY）
    expect(previewDemolish(state, { roadSegmentIds: [baseId] }).valid).toBe(false);
    const busyUp = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 11, y: 20 },
        { x: 13, y: 20 },
      ],
    });
    expect(busyUp.valid).toBe(false);
    expect(busyUp.errorCodes).toContain('ROAD_BUSY');

    // 完工后同级重画必须返回 NO_CHANGES
    scheduler.tick(state, 20_000);
    const sameRedraw = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 11, y: 20 },
        { x: 14, y: 20 },
      ],
    });
    expect(sameRedraw.valid).toBe(false);
    expect(sameRedraw.errorCodes).toContain('NO_CHANGES');

    // 2) 局部换等级：仅把中间 2 格 (12..13, 20) 升为四车道 -> 拆分裁剪旧段为 [10,11] 与 [14,15]，新段保持旧等级 two_lane 开工
    const partialUp = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 12, y: 20 },
        { x: 13, y: 20 },
      ],
    });
    expect(partialUp.valid).toBe(true);
    expect(partialUp.totalCost).toBe(12_000);
    const cPart = commitRoadPlan(state, terrain, partialUp, 30_000);
    expect(cPart.ok).toBe(true);
    if (!cPart.ok) return;

    // 旧段已被移除并拆成 2 个裁剪段 + 1 个升级段，绝无同层重叠格
    expect(cPart.syncDelta.roadsRemove).toEqual([baseId]);
    const allRoads = listRoadSegments(state);
    expect(allRoads).toHaveLength(3);
    const seenTiles = new Set<number>();
    for (const r of allRoads) {
      for (const t of r.tiles) {
        expect(seenTiles.has(t)).toBe(false);
        seenTiles.add(t);
      }
    }
    expect(seenTiles.size).toBe(6);
    // C8：升级开工 syncDelta.roadsUpsert 中保持旧等级 two_lane，工程记录携带 upgrade 1->2
    const upRoadId = cPart.createdRoadIds[0] ?? 0;
    expect(cPart.syncDelta.roadsUpsert.find((r) => r.id === upRoadId)?.grade).toBe('two_lane');
    expect(cPart.syncDelta.constructionsUpsert[0]).toMatchObject({
      objectId: upRoadId,
      kind: 'upgrade',
      fromLevel: 1,
      toLevel: 2,
      paid: 12_000,
    });

    // 撤销局部换等级后完整恢复原单段
    const uPart = undoLastAction(state, cPart.undoRecord, 35_000);
    expect(uPart.ok).toBe(true);
    expect(listRoadSegments(state)).toHaveLength(1);
    expect(getRoadSegment(state, baseId)?.tiles).toHaveLength(6);
  });

  it('C4 & C11 & C12：高速端点续修不重复计费；多工程批次单删后拒绝整批撤销防双退；接上新路和撤销都不动已有环岛的记录', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 8, money: 10_000_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    // C4：高速端点续修不弹立交且共享端点不重复计费
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 40, 15, 40).tiles,
    });
    const hwExt = previewRoadPlan(state, terrain, {
      grade: 'highway',
      elevated: false,
      waypoints: [
        { x: 15, y: 40 },
        { x: 18, y: 40 }, // 4 格，其中 (15,40) 为共享端点不收费，仅收 3 * 35_000
      ],
    });
    expect(hwExt.valid).toBe(true);
    expect(hwExt.interchanges).toHaveLength(0);
    expect(hwExt.roadCost).toBe(3 * 35_000);

    // C11：普通路 + 自动匝道形成 2 个工程，先单独取消匝道后整批撤销必须拒绝防双退
    const roadWithRamp = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 12, y: 45 },
        { x: 12, y: 41 },
      ],
    });
    expect(roadWithRamp.ramps).toHaveLength(1);
    const moneyBefore = state.money;
    const cMulti = commitRoadPlan(state, terrain, roadWithRamp, 10_000);
    expect(cMulti.ok).toBe(true);
    if (!cMulti.ok) return;
    expect(cMulti.createdConstructionIds).toHaveLength(2);
    // 5s 后路完工但保留至 10s，先单独取消匝道工程
    scheduler.tick(state, 16_000);
    const cancelRamp = cancelConstruction(state, cMulti.createdConstructionIds[1] ?? 0, 17_000);
    expect(cancelRamp.ok).toBe(true);
    // 再尝试整批撤销必须被拒绝（防止双倍退款）
    expect(undoLastAction(state, cMulti.undoRecord, 18_000)).toEqual({
      ok: false,
      errorCode: 'UNDO_NOT_APPLICABLE',
    });
    expect(state.money).toBeLessThan(moneyBefore);

    // C12：已有环岛接上新路时，预览里点选红绿灯不起作用，开工和撤销后记录都还在
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(30, 30, 36, 30).tiles,
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(33, 28, 33, 30).tiles,
    });
    const jTile = tileIndexOf(33, 30);
    setIntersectionOverride(state, jTile, 'roundabout');
    const fourthLeg = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 33, y: 30 },
        { x: 33, y: 33 },
      ],
      intersectionOverrides: { [jTile]: 'signal' },
    });
    const cFourthLeg = commitRoadPlan(state, terrain, fourthLeg, 50_000);
    expect(cFourthLeg.ok).toBe(true);
    if (!cFourthLeg.ok) return;
    expect(state.intersectionOverrides.get(jTile)).toBe('roundabout');
    expect(undoLastAction(state, cFourthLeg.undoRecord, 52_000).ok).toBe(true);
    expect(state.intersectionOverrides.get(jTile)).toBe('roundabout');
  });

  it('两车道与四车道混合升级延伸干净拆分子段且撤销完整恢复', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const stateA = createCitySimState({ level: 4, money: 500_000 });
    const baseA = commitRoadPlan(
      stateA,
      terrain,
      previewRoadPlan(stateA, terrain, {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 13, y: 10 },
        ],
      }),
      1_000,
    );
    expect(baseA.ok).toBe(true);
    if (!baseA.ok) return;
    const baseAId = baseA.createdRoadIds[0] ?? 0;
    scheduler.tick(stateA, 15_000);
    const moneyBeforeA = stateA.money;

    const mixedUpPreview = previewRoadPlan(stateA, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 12, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    expect(mixedUpPreview.totalCost).toBe(32_000);
    const commitA = commitRoadPlan(stateA, terrain, mixedUpPreview, 20_000);
    expect(commitA.ok).toBe(true);
    if (!commitA.ok) return;

    expect(commitA.syncDelta.roadsRemove).toEqual([baseAId]);
    expect(commitA.syncDelta.constructionsUpsert).toHaveLength(2);
    const upOrder = commitA.syncDelta.constructionsUpsert.find((c) => c.kind === 'upgrade');
    const buildOrder = commitA.syncDelta.constructionsUpsert.find((c) => c.kind === 'build');
    expect(upOrder).toMatchObject({ fromLevel: 1, toLevel: 2, paid: 12_000 });
    expect(buildOrder).toMatchObject({ fromLevel: 0, toLevel: 2, paid: 20_000 });
    expect(getRoadSegment(stateA, upOrder?.objectId ?? 0)).toMatchObject({
      grade: 'two_lane',
      status: 'upgrading',
      tiles: [tileIndexOf(12, 10), tileIndexOf(13, 10)],
    });
    expect(getRoadSegment(stateA, buildOrder?.objectId ?? 0)).toMatchObject({
      grade: 'four_lane',
      status: 'constructing',
      tiles: [tileIndexOf(14, 10), tileIndexOf(15, 10)],
    });
    expect(undoLastAction(stateA, commitA.undoRecord, 22_000).ok).toBe(true);
    expect(stateA.money).toBe(moneyBeforeA);
    expect(listRoadSegments(stateA)).toHaveLength(1);
    expect(getRoadSegment(stateA, baseAId)?.tiles).toEqual([
      tileIndexOf(10, 10),
      tileIndexOf(11, 10),
      tileIndexOf(12, 10),
      tileIndexOf(13, 10),
    ]);
  });

  it('同级续画覆盖保留原旧段不动仅建新格', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    const stateB = createCitySimState({ level: 4, money: 500_000 });
    const baseB = commitRoadPlan(
      stateB,
      terrain,
      previewRoadPlan(stateB, terrain, {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 13, y: 10 },
        ],
      }),
      1_000,
    );
    expect(baseB.ok).toBe(true);
    if (!baseB.ok) return;
    const baseBId = baseB.createdRoadIds[0] ?? 0;
    scheduler.tick(stateB, 15_000);

    const sameExtPreview = previewRoadPlan(stateB, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 12, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    expect(sameExtPreview.totalCost).toBe(8_000);
    const commitB = commitRoadPlan(stateB, terrain, sameExtPreview, 20_000);
    expect(commitB.ok).toBe(true);
    if (!commitB.ok) return;
    expect(commitB.syncDelta.roadsRemove).toEqual([]);
    expect(commitB.syncDelta.constructionsUpsert).toHaveLength(1);
    expect(commitB.syncDelta.constructionsUpsert[0]).toMatchObject({ kind: 'build', paid: 8_000 });
    expect(getRoadSegment(stateB, baseBId)?.tiles).toHaveLength(4);
    expect(getRoadSegment(stateB, commitB.createdRoadIds[0] ?? 0)?.tiles).toEqual([
      tileIndexOf(14, 10),
      tileIndexOf(15, 10),
    ]);
  });

  it('混合降级延伸原地降级保留旧高等级通车，新空地纯新建', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const stateC = createCitySimState({ level: 4, money: 500_000 });
    const baseC = commitRoadPlan(
      stateC,
      terrain,
      previewRoadPlan(stateC, terrain, {
        grade: 'four_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 13, y: 10 },
        ],
      }),
      1_000,
    );
    expect(baseC.ok).toBe(true);
    if (!baseC.ok) return;
    scheduler.tick(stateC, 40_000);

    const mixedDownPreview = previewRoadPlan(stateC, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 12, y: 10 },
        { x: 15, y: 10 },
      ],
    });
    expect(mixedDownPreview.totalCost).toBe(8_000);
    const commitC = commitRoadPlan(stateC, terrain, mixedDownPreview, 50_000);
    expect(commitC.ok).toBe(true);
    if (!commitC.ok) return;
    const downOrder = commitC.syncDelta.constructionsUpsert.find((c) => c.kind === 'upgrade');
    const newOrder = commitC.syncDelta.constructionsUpsert.find((c) => c.kind === 'build');
    expect(downOrder).toMatchObject({ fromLevel: 2, toLevel: 1, paid: 0 });
    expect(newOrder).toMatchObject({ fromLevel: 0, toLevel: 1, paid: 8_000 });
    expect(getRoadSegment(stateC, downOrder?.objectId ?? 0)).toMatchObject({
      grade: 'four_lane',
      status: 'upgrading',
      tiles: [tileIndexOf(12, 10), tileIndexOf(13, 10)],
    });
  });

  it('D8 取消带清森林道路按退款超纯路造价部分对称恢复 clearedForestBits，排除仍被占用格', () => {
    const terrain = createFlatTerrain();
    for (let x = 10; x <= 13; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    const state = createCitySimState({ level: 4, money: 500_000 });
    const plan = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 13, y: 10 }, // 4 格四车道 (40,000) + 4 格森林 (6,000) = 46,000
      ],
    });
    expect(plan.totalCost).toBe(46_000);
    expect(plan.clearedForestTiles).toHaveLength(4);

    // 1) 10 秒内 D8 cancelConstruction 全额退款：4 格森林全部恢复未清，同址重修正常重收 4 格清林费
    const c1 = commitRoadPlan(state, terrain, plan, 1_000);
    expect(c1.ok).toBe(true);
    if (!c1.ok) return;
    expect(state.clearedForestTiles).toBe(4);
    const cancel1 = cancelConstruction(state, c1.createdConstructionIds[0] ?? 0, 5_000);
    expect(cancel1).toMatchObject({ ok: true, fullRefund: true, refunded: 46_000 });
    expect(state.clearedForestTiles).toBe(0);
    for (let x = 10; x <= 13; x++) {
      expect(isForestCleared(state, tileIndexOf(x, 10))).toBe(false);
    }
    const replan1 = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 10, y: 10 },
        { x: 13, y: 10 },
      ],
    });
    expect(replan1.clearedForestTiles).toHaveLength(4);
    expect(replan1.totalCost).toBe(46_000);

    // 2) 非压楼 42s 工期在 21s 后 D8 取消（refund=23,000 <= roadOnlyCostFloor=40,000）：不回滚已清森林
    const c2 = commitRoadPlan(state, terrain, replan1, 20_000);
    expect(c2.ok).toBe(true);
    if (!c2.ok) return;
    const cancel2 = cancelConstruction(state, c2.createdConstructionIds[0] ?? 0, 41_000);
    expect(cancel2).toMatchObject({ ok: true, fullRefund: false, refunded: 23_000 });
    expect(state.clearedForestTiles).toBe(4);

    // 3) 压楼 120s 森林道路 15s 后取消（refund=floor(46,000*105/120)=40,250 > 40,000 -> 回滚 1 格）
    for (let x = 20; x <= 23; x++) {
      terrain.surface[tileIndexOf(x, 20)] = TERRAIN_SURFACE.FOREST;
    }
    upsertBuilding(state, makeBuilding(601, 22, 20, 10));
    const vacPlan = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 20, y: 20 },
        { x: 23, y: 20 },
      ],
    });
    expect(vacPlan.effectiveDurationSec).toBe(120);
    const c3 = commitRoadPlan(state, terrain, vacPlan, 100_000);
    expect(c3.ok).toBe(true);
    if (!c3.ok) return;
    const cancel3 = cancelConstruction(state, c3.createdConstructionIds[0] ?? 0, 115_000);
    expect(cancel3).toMatchObject({ ok: true, fullRefund: false, refunded: 40_250 });
    expect(isForestCleared(state, tileIndexOf(20, 20))).toBe(false);
    expect(isForestCleared(state, tileIndexOf(21, 20))).toBe(true);
    expect(isForestCleared(state, tileIndexOf(22, 20))).toBe(true);
    expect(isForestCleared(state, tileIndexOf(23, 20))).toBe(true);
  });

  it('混合升级延伸与同级共线续画完工后均保持单连通分量，平行相邻道路保持双分量', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });

    // 1) [10..13] 两车道 + [12..15] 四车道（混合升级延伸）完工后 componentCount === 1
    const stateMixed = createCitySimState({ level: 4, money: 500_000 });
    expect(
      commitRoadPlan(
        stateMixed,
        terrain,
        previewRoadPlan(stateMixed, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 10, y: 10 },
            { x: 13, y: 10 },
          ],
        }),
        1_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateMixed, 20_000);
    expect(
      commitRoadPlan(
        stateMixed,
        terrain,
        previewRoadPlan(stateMixed, terrain, {
          grade: 'four_lane',
          waypoints: [
            { x: 12, y: 10 },
            { x: 15, y: 10 },
          ],
        }),
        21_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateMixed, 120_000);
    const gMixed = rebuildRoadGridAndGraph(stateMixed);
    expect(gMixed.componentCount).toBe(1);

    // 2) [10..13] 两车道 + [12..15] 两车道（同级共线续画）完工后 componentCount === 1
    const stateCont = createCitySimState({ level: 4, money: 500_000 });
    expect(
      commitRoadPlan(
        stateCont,
        terrain,
        previewRoadPlan(stateCont, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 10, y: 10 },
            { x: 13, y: 10 },
          ],
        }),
        1_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateCont, 20_000);
    expect(
      commitRoadPlan(
        stateCont,
        terrain,
        previewRoadPlan(stateCont, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 12, y: 10 },
            { x: 15, y: 10 },
          ],
        }),
        21_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateCont, 120_000);
    const gCont = rebuildRoadGridAndGraph(stateCont);
    expect(gCont.componentCount).toBe(1);

    // 3) 平行相邻道路 y=10 与 y=11 完工后保持 componentCount === 2 绝不误连
    const stateParallel = createCitySimState({ level: 4, money: 500_000 });
    expect(
      commitRoadPlan(
        stateParallel,
        terrain,
        previewRoadPlan(stateParallel, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 10, y: 10 },
            { x: 13, y: 10 },
          ],
        }),
        1_000,
      ).ok,
    ).toBe(true);
    expect(
      commitRoadPlan(
        stateParallel,
        terrain,
        previewRoadPlan(stateParallel, terrain, {
          grade: 'two_lane',
          waypoints: [
            { x: 10, y: 11 },
            { x: 13, y: 11 },
          ],
        }),
        2_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateParallel, 30_000);
    const gParallel = rebuildRoadGridAndGraph(stateParallel);
    expect(gParallel.componentCount).toBe(2);
  });

  it('10 格独立清森林刷子第 12 秒 D8 按比例取消（退 9,000）精确恢复 6 格、保留 4 格并带出 rolledBackForestTiles', () => {
    const terrain = createFlatTerrain();
    for (let x = 10; x < 20; x++) {
      terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.FOREST;
    }
    const state = createCitySimState({ level: 4, money: 500_000 });
    const brush = previewClearForest(state, terrain, { x0: 10, y0: 10, x1: 19, y1: 10 });
    expect(brush.tileCount).toBe(10);
    expect(brush.totalCost).toBe(15_000);
    expect(brush.durationSec).toBe(30);

    const committed = commitClearForest(state, terrain, brush, 1_000);
    expect(committed.ok).toBe(true);
    if (!committed.ok) return;
    expect(state.clearedForestTiles).toBe(10);

    // 第 12 秒（剩 18/30 = 60% -> 退 9,000）D8 按比例取消 -> 精确回滚 6 格、保留 4 格
    const cancelled = cancelConstruction(state, committed.createdConstructionIds[0] ?? 0, 13_000);
    expect(cancelled).toMatchObject({ ok: true, fullRefund: false, refunded: 9_000 });
    if (!cancelled.ok) return;
    expect(cancelled.syncDelta.rolledBackForestTiles).toBe(6);
    expect(state.clearedForestTiles).toBe(4);
    for (let x = 10; x < 16; x++) {
      expect(isForestCleared(state, tileIndexOf(x, 10))).toBe(false);
    }
    for (let x = 16; x < 20; x++) {
      expect(isForestCleared(state, tileIndexOf(x, 10))).toBe(true);
    }
  });

  it('高速按高程分层判定续接与共线：跨高程非共线拐弯不互抵且弹立交，跨高程共线延长精确拆段', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const stateCross = createCitySimState({ level: 8, money: 20_000_000 });
    const baseRes = commitRoadPlan(
      stateCross,
      terrain,
      previewRoadPlan(stateCross, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      }),
      1_000,
    );
    expect(baseRes.ok).toBe(true);
    if (!baseRes.ok) return;
    const baseHwId = baseRes.createdRoadIds[0] ?? 0;
    scheduler.tick(stateCross, 120_000);

    const turn90Elev = previewRoadPlan(stateCross, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 12 },
      ],
    });
    expect(turn90Elev.roadCost).toBe(3 * 85_000);
    expect(turn90Elev.tiles[0]?.action).toBe('new');
    expect(turn90Elev.interchanges).toHaveLength(1);
    expect(turn90Elev.interchanges[0]?.centerTile).toBe(tileIndexOf(12, 10));

    const turn45Elev = previewRoadPlan(stateCross, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 12 },
      ],
    });
    expect(turn45Elev.roadCost).toBe(3 * 85_000);
    expect(turn45Elev.tiles[0]?.action).toBe('new');
    expect(turn45Elev.interchanges).toHaveLength(1);

    // 同高程地面高速端点 90° 拐弯：共享格 (12,10) 正常抵扣且不弹立交
    const turn90Same = previewRoadPlan(stateCross, terrain, {
      grade: 'highway',
      elevated: false,
      waypoints: [
        { x: 12, y: 10 },
        { x: 12, y: 12 },
      ],
    });
    expect(turn90Same.roadCost).toBe(2 * 35_000);
    expect(turn90Same.tiles[0]?.action).toBe('unchanged');
    expect(turn90Same.interchanges).toHaveLength(0);

    // 跨高程共线延长 (12,10)->(14,10)：(12,10) 按差价升级并拆分旧段，不弹立交
    const collinearElev = previewRoadPlan(stateCross, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(collinearElev.roadCost).toBe(50_000 + 2 * 85_000);
    expect(collinearElev.tiles[0]?.action).toBe('upgrade');
    expect(collinearElev.interchanges).toHaveLength(0);
    const colCommit = commitRoadPlan(stateCross, terrain, collinearElev, 130_000);
    expect(colCommit.ok).toBe(true);
    if (!colCommit.ok) return;
    expect(colCommit.syncDelta.roadsRemove).toEqual([baseHwId]);
    expect(colCommit.syncDelta.constructionsUpsert.find((c) => c.kind === 'upgrade')).toMatchObject(
      { fromLevel: 3, toLevel: 4, paid: 50_000 },
    );
  });

  it('单段 L 形地面高速拐角被对角高速穿过时不虚构 45° 切向，识别为非共线交叉并弹立交', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const stateL = createCitySimState({ level: 8, money: 20_000_000 });
    expect(
      commitRoadPlan(
        stateL,
        terrain,
        previewRoadPlan(stateL, terrain, {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 11, y: 10 },
            { x: 11, y: 11 },
          ],
        }),
        1_000,
      ).ok,
    ).toBe(true);
    scheduler.tick(stateL, 120_000);

    const diagCross = previewRoadPlan(stateL, terrain, {
      grade: 'highway',
      elevated: false,
      waypoints: [
        { x: 10, y: 9 },
        { x: 12, y: 11 },
      ],
    });
    expect(diagCross.roadCost).toBe(3 * 35_000);
    expect(diagCross.tiles[1]?.action).toBe('new');
    expect(diagCross.interchanges).toHaveLength(1);
    expect(diagCross.interchanges[0]?.centerTile).toBe(tileIndexOf(11, 10));
  });

  it('正交高速交叉格按段精确匹配共线方向：垂直在建高速不误挡水平段，升级后立交与南北段连通不断裂', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState({ level: 8, money: 50_000_000 });

    const ewCommit = commitRoadPlan(
      state,
      terrain,
      previewRoadPlan(state, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 14, y: 10 },
        ],
      }),
      1_000,
    );
    expect(ewCommit.ok).toBe(true);
    if (!ewCommit.ok) return;
    scheduler.tick(state, 200_000);

    // 新建垂直南北向地面高速（仍在建），不应误挡已完成水平段的同高程延长或高架升级
    const nsCommit = commitRoadPlan(
      state,
      terrain,
      previewRoadPlan(state, terrain, {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 8 },
          { x: 12, y: 12 },
        ],
      }),
      201_000,
    );
    expect(nsCommit.ok).toBe(true);
    if (!nsCommit.ok) return;
    const nsId = nsCommit.createdRoadIds[0] ?? 0;

    const ewUpgradeWhileNsBusy = previewRoadPlan(state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 10, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(ewUpgradeWhileNsBusy.valid).toBe(true);
    expect(ewUpgradeWhileNsBusy.errorCodes).not.toContain('ROAD_BUSY');

    // 而升级仍在建的南北段本身则准确拦截 ROAD_BUSY
    const nsUpgradeWhileNsBusy = previewRoadPlan(state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 12, y: 8 },
        { x: 12, y: 12 },
      ],
    });
    expect(nsUpgradeWhileNsBusy.valid).toBe(false);
    expect(nsUpgradeWhileNsBusy.errorCodes).toContain('ROAD_BUSY');

    // 提交水平段高架升级并待全部完工：南北段仍保持完整 5 格且全网经立交保持单连通分量
    const upCommit = commitRoadPlan(state, terrain, ewUpgradeWhileNsBusy, 202_000);
    expect(upCommit.ok).toBe(true);
    scheduler.tick(state, 3_000_000);
    expect(getRoadSegment(state, nsId)?.tiles).toHaveLength(5);
    expect(rebuildRoadGridAndGraph(state).componentCount).toBe(1);
  });

  const mustCommitRoad = (
    state: ReturnType<typeof createCitySimState>,
    terrain: SimTerrainView,
    input: Parameters<typeof previewRoadPlan>[2],
    nowMs: number,
  ) => {
    const plan = previewRoadPlan(state, terrain, input);
    const res = commitRoadPlan(state, terrain, plan, nowMs);
    if (!res.ok) throw new Error(`commitRoadPlan failed: ${res.errorCode}`);
    return { plan, res, roadId: res.createdRoadIds[0] ?? 0 };
  };

  it('双段共线端接地面高速先升后建段时裁剪邻段重叠端点，完工后普通路穿过不按跨线桥收费且二次升级无残骸', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState({ level: 8, money: 50_000_000 });

    const { roadId: segAId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      1_000,
    );
    scheduler.tick(state, 200_000);

    const { roadId: segBId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 12, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      201_000,
    );
    scheduler.tick(state, 400_000);

    // 若先建段 segA 处于拆除中（busy），尝试升级共线邻段 segB 必须拦截 ROAD_BUSY
    const demoA = commitDemolish(
      state,
      previewDemolish(state, { roadSegmentIds: [segAId] }),
      405_000,
    );
    if (!demoA.ok) throw new Error('demoA failed');
    const blockedUpB = previewRoadPlan(state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(blockedUpB.valid).toBe(false);
    expect(blockedUpB.errorCodes).toContain('ROAD_BUSY');
    expect(undoLastAction(state, demoA.undoRecord, 406_000).ok).toBe(true);

    // 1) 整段升级后建段 segB 为高架高速：segA 被裁为 [(10,10),(11,10)]，不残留地面高速于 (12,10)
    const upBInput = {
      grade: 'highway' as const,
      elevated: true,
      waypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 10 },
      ],
    };
    const { plan: upBPlan, res: upBCommit } = mustCommitRoad(state, terrain, upBInput, 410_000);
    expect(upBPlan.roadCost).toBe(3 * 50_000);
    expect(upBCommit.syncDelta.roadsRemove).toEqual([segAId, segBId]);

    const trimmedA = listRoadSegments(state).find(
      (r) => getRoadSegment(state, r.id)?.status === 'active' && !r.elevated,
    );
    expect(trimmedA?.tiles).toEqual([tileIndexOf(10, 10), tileIndexOf(11, 10)]);

    // 10 秒内撤销应完整恢复 segA 与 segB 各 3 格
    expect(undoLastAction(state, upBCommit.undoRecord, 415_000).ok).toBe(true);
    expect(getRoadSegment(state, segAId)?.tiles).toEqual([
      tileIndexOf(10, 10),
      tileIndexOf(11, 10),
      tileIndexOf(12, 10),
    ]);
    expect(getRoadSegment(state, segBId)?.tiles).toEqual([
      tileIndexOf(12, 10),
      tileIndexOf(13, 10),
      tileIndexOf(14, 10),
    ]);

    // 2) 重新提交升级并推进完工后，普通路穿过 (12,10) 按平地 1.0× 计费而非 2.5× 跨线桥
    mustCommitRoad(state, terrain, upBInput, 420_000);
    scheduler.tick(state, 900_000);

    const crossNormalPreview = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 12, y: 8 },
        { x: 12, y: 12 },
      ],
    });
    expect(crossNormalPreview.valid).toBe(true);
    const centerTile = crossNormalPreview.tiles.find((t) => t.tileIndex === tileIndexOf(12, 10));
    expect(centerTile).toMatchObject({ isOverpass: false, terrainKind: 'flat', unitCost: 4_000 });

    // 3) 再将 segA 从 (10,10) 到 (12,10) 升为高架：全网仅剩高架高速共 5 格，无任何地面高速残骸且单连通
    const { plan: upAPlan } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      910_000,
    );
    expect(upAPlan.roadCost).toBe(2 * 50_000);
    scheduler.tick(state, 1_500_000);

    const finalRoads = listRoadSegments(state);
    expect(finalRoads.every((r) => r.grade === 'highway' && r.elevated)).toBe(true);
    expect(finalRoads.reduce((sum, r) => sum + r.tiles.length, 0)).toBe(5);
    expect(rebuildRoadGridAndGraph(state).componentCount).toBe(1);
  });

  it('双段共线端接两车道普通路先升后建段、再升先建段无 1 格两车道残骸，且邻段在建/拆除中时准确拦截 ROAD_BUSY', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState({ level: 4, money: 500_000 });

    const { roadId: segAId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      1_000,
    );
    scheduler.tick(state, 20_000);

    const { roadId: segBId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 12, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      21_000,
    );
    scheduler.tick(state, 40_000);

    // 若先建段 segA 正在拆除（busy），尝试升级后建段 segB 为四车道必须拒绝 ROAD_BUSY
    const demoA = commitDemolish(
      state,
      previewDemolish(state, { roadSegmentIds: [segAId] }),
      42_000,
    );
    if (!demoA.ok) throw new Error('demoA failed');
    const busyPlan = previewRoadPlan(state, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 12, y: 10 },
        { x: 14, y: 10 },
      ],
    });
    expect(busyPlan.valid).toBe(false);
    expect(busyPlan.errorCodes).toContain('ROAD_BUSY');
    expect(undoLastAction(state, demoA.undoRecord, 43_000).ok).toBe(true);

    // 1) 升后建段 segB 为四车道：segA 被裁为 [(10,10),(11,10)]
    const { res: upBCommit } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'four_lane',
        waypoints: [
          { x: 12, y: 10 },
          { x: 14, y: 10 },
        ],
      },
      45_000,
    );
    expect(upBCommit.syncDelta.roadsRemove).toEqual([segAId, segBId]);
    scheduler.tick(state, 100_000);

    // 2) 再升先建段 segA（(10,10)->(12,10)）为四车道：完工后全为四车道且总格数精确为 5
    mustCommitRoad(
      state,
      terrain,
      {
        grade: 'four_lane',
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      105_000,
    );
    scheduler.tick(state, 160_000);

    const finalRoads = listRoadSegments(state);
    expect(finalRoads.every((r) => r.grade === 'four_lane')).toBe(true);
    expect(finalRoads.reduce((sum, r) => sum + r.tiles.length, 0)).toBe(5);
    expect(rebuildRoadGridAndGraph(state).componentCount).toBe(1);
  });

  it('独立单段与正交高速立交单臂整段升级走原地快速路径，保持原 segmentId 不拆段', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const state = createCitySimState({ level: 8, money: 50_000_000 });

    // 1) 独立单段两车道原地升级四车道
    const { roadId: singleId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 5, y: 5 },
          { x: 8, y: 5 },
        ],
      },
      1_000,
    );
    scheduler.tick(state, 20_000);

    const { res: singleUp } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'four_lane',
        waypoints: [
          { x: 5, y: 5 },
          { x: 8, y: 5 },
        ],
      },
      25_000,
    );
    expect(singleUp.syncDelta.roadsRemove).toEqual([]);
    expect(singleUp.syncDelta.constructionsUpsert[0]?.objectId).toBe(singleId);

    // 2) 正交地面高速立交：整段升级后建的南北臂为高架，仍走原地快速路径保留原 segmentId
    const { roadId: ewId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 20, y: 20 },
          { x: 24, y: 20 },
        ],
      },
      30_000,
    );
    scheduler.tick(state, 200_000);

    const { roadId: nsId } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 22, y: 18 },
          { x: 22, y: 22 },
        ],
      },
      205_000,
    );
    scheduler.tick(state, 2_500_000);

    const { res: nsUp } = mustCommitRoad(
      state,
      terrain,
      {
        grade: 'highway',
        elevated: true,
        waypoints: [
          { x: 22, y: 18 },
          { x: 22, y: 22 },
        ],
      },
      2_505_000,
    );
    expect(nsUp.syncDelta.roadsRemove).toEqual([]);
    expect(nsUp.syncDelta.constructionsUpsert[0]?.objectId).toBe(nsId);
    expect(getRoadSegment(state, ewId)?.tiles).toHaveLength(5);
    expect(getRoadSegment(state, nsId)?.status).toBe('upgrading');
  });

  it('闭合方块折线在正逆向均准确拦截共线忙碌邻段，活跃态提交后均裁剪邻段共享端点无旧等级残骸', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    const setupCollinearPair = (grade: 'two_lane' | 'highway') => {
      const level = grade === 'highway' ? 8 : 4;
      const money = grade === 'highway' ? 50_000_000 : 1_000_000;
      const buildMs = grade === 'highway' ? 200_000 : 20_000;
      const state = createCitySimState({ level, money });
      const { roadId: segAId } = mustCommitRoad(
        state,
        terrain,
        {
          grade,
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 1_000 + buildMs);
      const { roadId: segBId } = mustCommitRoad(
        state,
        terrain,
        {
          grade,
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 12, y: 10 },
          ],
        },
        2_000 + buildMs,
      );
      scheduler.tick(state, 2_000 + buildMs * 2);
      return { state, segAId, segBId, nowMs: 5_000 + buildMs * 2 };
    };

    // 1) 普通路：segA 处于 demolishing 时，正逆向闭合四车道方块折线均拦截 ROAD_BUSY
    const busyNorm = setupCollinearPair('two_lane');
    const demoNormA = commitDemolish(
      busyNorm.state,
      previewDemolish(busyNorm.state, { roadSegmentIds: [busyNorm.segAId] }),
      busyNorm.nowMs,
    );
    expect(demoNormA.ok).toBe(true);
    for (const waypoints of [forwardSquare, reverseSquare]) {
      const preview = previewRoadPlan(busyNorm.state, terrain, {
        grade: 'four_lane',
        waypoints,
      });
      expect(preview.valid).toBe(false);
      expect(preview.errorCodes).toContain('ROAD_BUSY');
    }

    // 2) 普通路：segA 处于 active 时，正逆向闭合四车道方块折线均裁剪 segA 为 [(8,10),(9,10)] 且完工无两车道残骸
    for (const waypoints of [forwardSquare, reverseSquare]) {
      const activeNorm = setupCollinearPair('two_lane');
      const { res } = mustCommitRoad(
        activeNorm.state,
        terrain,
        { grade: 'four_lane', waypoints },
        activeNorm.nowMs,
      );
      expect(res.syncDelta.roadsRemove).toEqual([activeNorm.segAId, activeNorm.segBId]);
      const trimmedA = listRoadSegments(activeNorm.state).find(
        (r) =>
          getRoadSegment(activeNorm.state, r.id)?.status === 'active' && r.grade === 'two_lane',
      );
      expect(trimmedA?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
      scheduler.tick(activeNorm.state, activeNorm.nowMs + 100_000);
      const remnantsAt10 = listRoadSegments(activeNorm.state).filter(
        (r) => r.grade === 'two_lane' && r.tiles.includes(tileIndexOf(10, 10)),
      );
      expect(remnantsAt10).toHaveLength(0);
      expect(rebuildRoadGridAndGraph(activeNorm.state).componentCount).toBe(1);
    }

    // 3) 地面高速：逆向闭合高架高速折线在 segA 忙碌时拦截 ROAD_BUSY，活跃态提交后正确裁剪 segA 为 [(8,10),(9,10)]
    const activeHw = setupCollinearPair('highway');
    const demoHwA = commitDemolish(
      activeHw.state,
      previewDemolish(activeHw.state, { roadSegmentIds: [activeHw.segAId] }),
      activeHw.nowMs,
    );
    if (!demoHwA.ok) throw new Error('demoHwA failed');
    const busyHwRev = previewRoadPlan(activeHw.state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: reverseSquare,
    });
    expect(busyHwRev.valid).toBe(false);
    expect(busyHwRev.errorCodes).toContain('ROAD_BUSY');
    expect(undoLastAction(activeHw.state, demoHwA.undoRecord, activeHw.nowMs + 1_000).ok).toBe(
      true,
    );

    const { res: hwCommit } = mustCommitRoad(
      activeHw.state,
      terrain,
      { grade: 'highway', elevated: true, waypoints: reverseSquare },
      activeHw.nowMs + 2_000,
    );
    expect(hwCommit.syncDelta.roadsRemove).toEqual([activeHw.segAId, activeHw.segBId]);
    const trimmedHwA = listRoadSegments(activeHw.state).find(
      (r) =>
        getRoadSegment(activeHw.state, r.id)?.status === 'active' &&
        !r.elevated &&
        r.tiles.includes(tileIndexOf(8, 10)),
    );
    expect(trimmedHwA?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
    scheduler.tick(activeHw.state, activeHw.nowMs + 3_000_000);
    const groundAt10 = listRoadSegments(activeHw.state).filter(
      (r) => r.grade === 'highway' && !r.elevated && r.tiles.includes(tileIndexOf(10, 10)),
    );
    expect(groundAt10).toHaveLength(0);
  });

  it('闭合既有普通路在起终点单格交叉时按去重格数判定：同级斜路保持完整、非共线升级不拆段且不误报忙碌', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const closedSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;

    // 1) 同级两车道斜路在 (10,10) 单格交叉闭合段：斜路保持完整 3 格，闭合段不拆段
    const stateDiag = createCitySimState({ level: 4, money: 1_000_000 });
    const { roadId: closedDiagId } = mustCommitRoad(
      stateDiag,
      terrain,
      { grade: 'two_lane', waypoints: closedSquare },
      1_000,
    );
    scheduler.tick(stateDiag, 25_000);

    const { res: diagCommit, roadId: diagId } = mustCommitRoad(
      stateDiag,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 9, y: 9 },
          { x: 11, y: 11 },
        ],
      },
      30_000,
    );
    expect(diagCommit.syncDelta.roadsRemove).toEqual([]);
    expect(diagCommit.createdRoadIds).toHaveLength(1);
    expect(getRoadSegment(stateDiag, diagId)?.tiles).toEqual([
      tileIndexOf(9, 9),
      tileIndexOf(10, 10),
      tileIndexOf(11, 11),
    ]);
    expect(getRoadSegment(stateDiag, closedDiagId)?.tiles).toHaveLength(9);

    // 2) 非共线四车道拐角在 (10,10) 单格交叉闭合段：闭合段不拆段
    const stateCorner = createCitySimState({ level: 4, money: 1_000_000 });
    const { roadId: closedCornerId } = mustCommitRoad(
      stateCorner,
      terrain,
      { grade: 'two_lane', waypoints: closedSquare },
      1_000,
    );
    scheduler.tick(stateCorner, 25_000);

    const { res: cornerCommit } = mustCommitRoad(
      stateCorner,
      terrain,
      {
        grade: 'four_lane',
        waypoints: [
          { x: 9, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 9 },
        ],
      },
      30_000,
    );
    expect(cornerCommit.syncDelta.roadsRemove).toEqual([]);
    expect(getRoadSegment(stateCorner, closedCornerId)?.tiles).toHaveLength(9);

    // 3) 闭合段拆除中且另有活跃两车道覆盖 (10,10) 时，非共线四车道不误报 ROAD_BUSY，水平共线四车道准确拦截
    const stateBusy = createCitySimState({ level: 4, money: 1_000_000 });
    const { roadId: busyClosedId } = mustCommitRoad(
      stateBusy,
      terrain,
      { grade: 'two_lane', waypoints: closedSquare },
      1_000,
    );
    scheduler.tick(stateBusy, 25_000);
    mustCommitRoad(
      stateBusy,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 9, y: 10 },
          { x: 10, y: 10 },
          { x: 10, y: 9 },
        ],
      },
      30_000,
    );
    scheduler.tick(stateBusy, 60_000);
    const demoClosed = commitDemolish(
      stateBusy,
      previewDemolish(stateBusy, { roadSegmentIds: [busyClosedId] }),
      65_000,
    );
    expect(demoClosed.ok).toBe(true);

    const nonCollinearPlan = previewRoadPlan(stateBusy, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 9, y: 10 },
        { x: 10, y: 10 },
        { x: 10, y: 9 },
      ],
    });
    expect(nonCollinearPlan.valid).toBe(true);
    expect(nonCollinearPlan.errorCodes).not.toContain('ROAD_BUSY');

    const collinearPlan = previewRoadPlan(stateBusy, terrain, {
      grade: 'four_lane',
      waypoints: [
        { x: 9, y: 10 },
        { x: 10, y: 10 },
        { x: 11, y: 10 },
      ],
    });
    expect(collinearPlan.valid).toBe(false);
    expect(collinearPlan.errorCodes).toContain('ROAD_BUSY');

    // 4) 闭合规划路径仅在起终点单格与忙碌普通路同级相交时不误报 ROAD_BUSY
    const stateTouch = createCitySimState({ level: 4, money: 1_000_000 });
    const { roadId: busyLineId } = mustCommitRoad(
      stateTouch,
      terrain,
      {
        grade: 'two_lane',
        waypoints: [
          { x: 8, y: 10 },
          { x: 10, y: 10 },
        ],
      },
      1_000,
    );
    scheduler.tick(stateTouch, 25_000);
    const demoLine = commitDemolish(
      stateTouch,
      previewDemolish(stateTouch, { roadSegmentIds: [busyLineId] }),
      30_000,
    );
    expect(demoLine.ok).toBe(true);
    const closedSameGrade = previewRoadPlan(stateTouch, terrain, {
      grade: 'two_lane',
      waypoints: closedSquare,
    });
    expect(closedSameGrade.valid).toBe(true);
    expect(closedSameGrade.errorCodes).not.toContain('ROAD_BUSY');
  });

  it('闭合既有地面高速按访问方向独立判定跨高程共线换级，且单格升级区分单闭合段与双段交叉歧义', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const closedSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;

    const setupClosedGroundHw = () => {
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: closedHwId } = mustCommitRoad(
        state,
        terrain,
        { grade: 'highway', elevated: false, waypoints: closedSquare },
        1_000,
      );
      scheduler.tick(state, 300_000);
      return { state, closedHwId };
    };

    // 1) 非共线高架拐角穿过 (10,10)：按全价 3×85,000 + 立交，不拆闭合地面高速
    const cornerCase = setupClosedGroundHw();
    const cornerPlan = previewRoadPlan(cornerCase.state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 9, y: 10 },
        { x: 10, y: 10 },
        { x: 10, y: 9 },
      ],
    });
    expect(cornerPlan.valid).toBe(true);
    expect(cornerPlan.roadCost).toBe(3 * 85_000);
    expect(cornerPlan.tiles.every((t) => t.action === 'new')).toBe(true);
    expect(cornerPlan.interchanges).toHaveLength(1);
    expect(cornerPlan.interchanges[0]?.centerTile).toBe(tileIndexOf(10, 10));
    const cornerCommit = commitRoadPlan(cornerCase.state, terrain, cornerPlan, 310_000);
    expect(cornerCommit.ok).toBe(true);
    if (!cornerCommit.ok) return;
    expect(cornerCommit.syncDelta.roadsRemove).toEqual([]);
    expect(getRoadSegment(cornerCase.state, cornerCase.closedHwId)?.tiles).toHaveLength(9);

    // 2) 水平共线高架高速穿过 (10,10)->(11,10)：命中跨高程共线换级并裁剪闭合地面高速
    const horizCase = setupClosedGroundHw();
    const horizPlan = previewRoadPlan(horizCase.state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [
        { x: 9, y: 10 },
        { x: 11, y: 10 },
      ],
    });
    expect(horizPlan.valid).toBe(true);
    expect(horizPlan.roadCost).toBe(85_000 + 2 * 50_000);
    expect(horizPlan.interchanges).toHaveLength(0);
    const horizCommit = commitRoadPlan(horizCase.state, terrain, horizPlan, 310_000);
    expect(horizCommit.ok).toBe(true);
    if (!horizCommit.ok) return;
    expect(horizCommit.syncDelta.roadsRemove).toEqual([horizCase.closedHwId]);
    const trimmedGround = listRoadSegments(horizCase.state).find(
      (r) =>
        getRoadSegment(horizCase.state, r.id)?.status === 'active' &&
        r.grade === 'highway' &&
        !r.elevated,
    );
    expect(trimmedGround?.tiles).toHaveLength(6);

    // 3) 单格高架升级单条闭合高速不误判歧义；两条不同地面高速交点仍拒绝单格跨高程歧义升级
    const singleClosed = setupClosedGroundHw();
    const singleTileClosed = previewRoadPlan(singleClosed.state, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [{ x: 10, y: 10 }],
    });
    expect(singleTileClosed.valid).toBe(true);
    expect(singleTileClosed.roadCost).toBe(50_000);
    expect(singleTileClosed.tiles[0]?.action).toBe('upgrade');
    expect(singleTileClosed.interchanges).toHaveLength(0);

    const dualCross = createCitySimState({ level: 8, money: 50_000_000 });
    mustCommitRoad(
      dualCross,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 8, y: 10 },
          { x: 12, y: 10 },
        ],
      },
      1_000,
    );
    scheduler.tick(dualCross, 300_000);
    mustCommitRoad(
      dualCross,
      terrain,
      {
        grade: 'highway',
        elevated: false,
        waypoints: [
          { x: 10, y: 8 },
          { x: 10, y: 12 },
        ],
      },
      310_000,
    );
    scheduler.tick(dualCross, 3_000_000);
    const ambiguousSingle = previewRoadPlan(dualCross, terrain, {
      grade: 'highway',
      elevated: true,
      waypoints: [{ x: 10, y: 10 }],
    });
    expect(ambiguousSingle.tiles[0]?.action).toBe('new');
    expect(ambiguousSingle.roadCost).toBe(85_000);
  });

  it('正交双地面高速一忙一闲共享端点时，闭合高架折线正逆向均拦截 ROAD_BUSY 且同高程优先一致', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    for (const busyTarget of ['segA', 'segC'] as const) {
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: segAId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 300_000);
      const { roadId: segCId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 10, y: 8 },
            { x: 10, y: 10 },
          ],
        },
        310_000,
      );
      scheduler.tick(state, 650_000);

      const busyId = busyTarget === 'segA' ? segAId : segCId;
      const demo = commitDemolish(
        state,
        previewDemolish(state, { roadSegmentIds: [busyId] }),
        660_000,
      );
      expect(demo.ok).toBe(true);

      for (const waypoints of [forwardSquare, reverseSquare]) {
        const plan = previewRoadPlan(state, terrain, {
          grade: 'highway',
          elevated: true,
          waypoints,
        });
        expect(plan.valid).toBe(false);
        expect(plan.errorCodes).toContain('ROAD_BUSY');
        const commitRes = commitRoadPlan(state, terrain, plan, 665_000);
        expect(commitRes.ok).toBe(false);
        expect(getRoadSegment(state, busyId)?.status).toBe('demolishing');
        expect(getRoadSegment(state, busyId)?.tiles).toHaveLength(3);
      }
    }

    // 同格一次命中跨高程、一次命中同高程时，按路径下标独立匹配且正逆向结果对称
    const mixedState = createCitySimState({ level: 8, money: 50_000_000 });
    const groundId = addRoadSegment(mixedState, {
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(8, 10), tileIndexOf(9, 10), tileIndexOf(10, 10)],
      status: 'active',
    });
    const elevId = addRoadSegment(mixedState, {
      grade: 'highway',
      elevated: true,
      tiles: [
        tileIndexOf(10, 8),
        tileIndexOf(10, 9),
        tileIndexOf(10, 10),
        tileIndexOf(10, 11),
        tileIndexOf(10, 12),
      ],
      status: 'active',
    });
    expect(groundId).toBeGreaterThan(0);
    const fwdTiles = buildSnappedPolyline(forwardSquare, SIM_MAP_SIZE).tiles;
    const revTiles = buildSnappedPolyline(reverseSquare, SIM_MAP_SIZE).tiles;
    const fwdMatches = collectHighwayContinuationMatches(mixedState, fwdTiles, true);
    const revMatches = collectHighwayContinuationMatches(mixedState, revTiles, true);
    expect(fwdMatches[0]).toMatchObject({ elevated: false, segmentId: groundId });
    expect(fwdMatches[8]).toMatchObject({ elevated: true, segmentId: elevId });
    expect(revMatches[0]).toMatchObject({ elevated: true, segmentId: elevId });
    expect(revMatches[8]).toMatchObject({ elevated: false, segmentId: groundId });
  });

  it('同格双高程混叠高速在正逆向闭合高架提交时分拆与费用完全对称', () => {
    const terrain = createFlatTerrain();
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    for (const waypoints of [forwardSquare, reverseSquare]) {
      const symState = createCitySimState({ level: 8, money: 50_000_000 });
      const gId = addRoadSegment(symState, {
        grade: 'highway',
        elevated: false,
        tiles: [tileIndexOf(8, 10), tileIndexOf(9, 10), tileIndexOf(10, 10)],
        status: 'active',
      });
      const eId = addRoadSegment(symState, {
        grade: 'highway',
        elevated: true,
        tiles: [
          tileIndexOf(10, 8),
          tileIndexOf(10, 9),
          tileIndexOf(10, 10),
          tileIndexOf(10, 11),
          tileIndexOf(10, 12),
        ],
        status: 'active',
      });
      const symPlan = previewRoadPlan(symState, terrain, {
        grade: 'highway',
        elevated: true,
        waypoints,
      });
      expect(symPlan.valid).toBe(true);
      expect(symPlan.roadCost).toBe(50_000 + 6 * 85_000);
      expect(symPlan.interchanges).toHaveLength(1);
      expect(symPlan.interchanges[0]?.centerTile).toBe(tileIndexOf(10, 12));
      const symCommit = commitRoadPlan(symState, terrain, symPlan, 700_000);
      if (!symCommit.ok) throw new Error('commit failed');
      expect(symCommit.syncDelta.roadsRemove).toEqual([gId]);
      expect(getRoadSegment(symState, eId)?.tiles).toHaveLength(5);
      const upOrders = symCommit.syncDelta.constructionsUpsert.filter((c) => c.kind === 'upgrade');
      const roadBuildOrders = symCommit.syncDelta.constructionsUpsert.filter(
        (c) => c.kind === 'build' && getRoadSegment(symState, c.objectId) !== undefined,
      );
      expect(upOrders).toHaveLength(1);
      expect(upOrders[0]?.paid).toBe(50_000);
      expect(roadBuildOrders).toHaveLength(1);
      expect(roadBuildOrders[0]?.paid).toBe(6 * 85_000);
    }
  });

  it('P 字形同高程高速在同格端点续接与垂直穿过分别按下标计费并生成 1 座立交', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const pWaypoints = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 9 },
    ] as const;

    for (const [elevated, unitCost] of [
      [true, 85_000],
      [false, 35_000],
    ] as const) {
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: segAId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 300_000);

      const plan = previewRoadPlan(state, terrain, {
        grade: 'highway',
        elevated,
        waypoints: pWaypoints,
      });
      expect(plan.valid).toBe(true);
      expect(plan.tiles).toHaveLength(10);
      expect(plan.tiles[0]).toMatchObject({ action: 'unchanged', tileCost: 0 });
      expect(plan.tiles[8]).toMatchObject({ action: 'new', tileCost: unitCost });
      expect(plan.roadCost).toBe(9 * unitCost);
      expect(plan.interchanges).toHaveLength(1);
      expect(plan.interchanges[0]?.centerTile).toBe(tileIndexOf(10, 10));

      const committed = commitRoadPlan(state, terrain, plan, 310_000);
      expect(committed.ok).toBe(true);
      if (!committed.ok) return;
      expect(committed.syncDelta.roadsRemove).toEqual([]);
      expect(getRoadSegment(state, segAId)?.tiles).toHaveLength(3);
      expect(committed.createdRoadIds).toHaveLength(1);
      expect(getRoadSegment(state, committed.createdRoadIds[0] ?? 0)?.tiles).toHaveLength(10);
    }
  });

  it('闭合高架单边共线接水平地面高速仅建 1 笔升级工地且无孤立立交', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const cases = [
      {
        label: 'forward',
        upgradeIdx: 0,
        newIdx: 8,
        waypoints: [
          { x: 10, y: 10 },
          { x: 12, y: 10 },
          { x: 12, y: 12 },
          { x: 10, y: 12 },
          { x: 10, y: 10 },
        ],
      },
      {
        label: 'reverse',
        upgradeIdx: 8,
        newIdx: 0,
        waypoints: [
          { x: 10, y: 10 },
          { x: 10, y: 12 },
          { x: 12, y: 12 },
          { x: 12, y: 10 },
          { x: 10, y: 10 },
        ],
      },
    ] as const;

    for (const tc of cases) {
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: segAId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 300_000);

      const plan = previewRoadPlan(state, terrain, {
        grade: 'highway',
        elevated: true,
        waypoints: tc.waypoints,
      });
      expect(plan.valid, tc.label).toBe(true);
      expect(plan.roadCost, tc.label).toBe(50_000 + 8 * 85_000);
      expect(plan.interchanges, tc.label).toHaveLength(0);
      expect(plan.tiles[tc.upgradeIdx]).toMatchObject({ action: 'upgrade', tileCost: 50_000 });
      expect(plan.tiles[tc.newIdx]).toMatchObject({ action: 'new', tileCost: 85_000 });

      const committed = commitRoadPlan(state, terrain, plan, 310_000);
      if (!committed.ok) throw new Error(`${tc.label} commit failed`);
      expect(committed.syncDelta.roadsRemove).toEqual([segAId]);
      const upOrder = committed.syncDelta.constructionsUpsert.find((c) => c.kind === 'upgrade');
      const buildOrder = committed.syncDelta.constructionsUpsert.find((c) => c.kind === 'build');
      expect(committed.syncDelta.constructionsUpsert).toHaveLength(2);
      expect(upOrder).toMatchObject({ paid: 50_000 });
      expect(buildOrder).toMatchObject({ paid: 8 * 85_000 });
      expect(upOrder && getRoadSegment(state, upOrder.objectId)?.tiles).toEqual([
        tileIndexOf(10, 10),
      ]);
      expect(buildOrder && getRoadSegment(state, buildOrder.objectId)?.tiles).toHaveLength(8);
      const trimmedA = listRoadSegments(state).find(
        (r) =>
          getRoadSegment(state, r.id)?.status === 'active' && r.grade === 'highway' && !r.elevated,
      );
      expect(trimmedA?.tiles).toEqual([tileIndexOf(8, 10), tileIndexOf(9, 10)]);
    }
  });

  it('闭合高架吸收共线水平地面高速后，同格另有未吸收对角地面高速时仍保留立交且不拆对角段', () => {
    const terrain = createFlatTerrain();
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const forwardSquare = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ] as const;
    const reverseSquare = [
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ] as const;

    for (const waypoints of [forwardSquare, reverseSquare]) {
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: segAId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 300_000);
      const { roadId: segDId } = mustCommitRoad(
        state,
        terrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 8 },
            { x: 10, y: 10 },
          ],
        },
        310_000,
      );
      scheduler.tick(state, 650_000);

      const plan = previewRoadPlan(state, terrain, {
        grade: 'highway',
        elevated: true,
        waypoints,
      });
      expect(plan.valid).toBe(true);
      expect(plan.roadCost).toBe(50_000 + 8 * 85_000);
      expect(plan.interchanges).toHaveLength(1);
      expect(plan.interchanges[0]?.centerTile).toBe(tileIndexOf(10, 10));

      const committed = commitRoadPlan(state, terrain, plan, 660_000);
      if (!committed.ok) throw new Error('commit failed');
      expect(committed.syncDelta.roadsRemove).toEqual([segAId]);
      expect(getRoadSegment(state, segDId)?.tiles).toEqual([
        tileIndexOf(8, 8),
        tileIndexOf(9, 9),
        tileIndexOf(10, 10),
      ]);
    }
  });

  it('三段弯折地面高速中未命中的 45° 对角段（活跃或在建、2 格或 4 格穿越）跨两处升级格时保持完好', () => {
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    const elevatedLoop = [
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 13 },
      { x: 11, y: 13 },
      { x: 11, y: 11 },
    ] as const;

    const setupTwoTileDiag = (
      state: ReturnType<typeof createCitySimState>,
      caseTerrain: SimTerrainView,
      keepDiagConstructing: boolean,
    ) => {
      const segDCommit = mustCommitRoad(
        state,
        caseTerrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 10, y: 10 },
            { x: 11, y: 11 },
          ],
        },
        310_000,
      );
      const segBCommit = mustCommitRoad(
        state,
        caseTerrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 11, y: 11 },
            { x: 11, y: 13 },
          ],
        },
        311_000,
      );
      const segBOrder = state.constructions.get(segBCommit.res.createdConstructionIds[0] ?? 0);
      const nowMs = keepDiagConstructing && segBOrder ? segBOrder.finishAt + 1_000 : 1_000_000;
      scheduler.tick(state, nowMs);
      return {
        segBId: segBCommit.roadId,
        segDId: segDCommit.roadId,
        segDOrderId: segDCommit.res.createdConstructionIds[0] ?? 0,
        nowMs: nowMs + 1_000,
      };
    };

    const setupFourTileDiag = (
      state: ReturnType<typeof createCitySimState>,
      caseTerrain: SimTerrainView,
      keepDiagConstructing: boolean,
    ) => {
      const segBCommit = mustCommitRoad(
        state,
        caseTerrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 11, y: 11 },
            { x: 11, y: 13 },
          ],
        },
        310_000,
      );
      scheduler.tick(state, 650_000);
      const segDCommit = mustCommitRoad(
        state,
        caseTerrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 9, y: 9 },
            { x: 12, y: 12 },
          ],
        },
        660_000,
      );
      if (!keepDiagConstructing) scheduler.tick(state, 1_000_000);
      return {
        segBId: segBCommit.roadId,
        segDId: segDCommit.roadId,
        segDOrderId: segDCommit.res.createdConstructionIds[0] ?? 0,
        nowMs: keepDiagConstructing ? 665_000 : 1_010_000,
      };
    };

    const assertLoopPreservesDiag = (args: {
      state: ReturnType<typeof createCitySimState>;
      caseTerrain: SimTerrainView;
      segAId: number;
      segBId: number;
      segDId: number;
      segDOrderId: number;
      nowMs: number;
      label: string;
      expectedDiagTiles: readonly number[];
      keepDiagConstructing: boolean;
    }) => {
      const { state, caseTerrain, segAId, segBId, segDId, segDOrderId, nowMs, label } = args;
      const plan = previewRoadPlan(state, caseTerrain, {
        grade: 'highway',
        elevated: true,
        waypoints: elevatedLoop,
      });
      expect(plan.valid, label).toBe(true);
      expect(plan.errorCodes, label).not.toContain('ROAD_BUSY');
      expect(plan.roadCost, label).toBe(3 * 50_000 + 6 * 85_000);
      expect(plan.tiles[0]?.existingMatchedSegmentIds, label).toEqual([segAId]);
      expect(plan.tiles[7]?.existingMatchedSegmentIds, label).toEqual([segBId]);
      expect(plan.tiles[8]?.existingMatchedSegmentIds, label).toEqual([segBId]);

      const committed = commitRoadPlan(state, caseTerrain, plan, nowMs);
      if (!committed.ok) throw new Error(`${label} commit failed`);
      expect(committed.syncDelta.roadsRemove, label).toEqual(
        [segAId, segBId].sort((a, b) => a - b),
      );

      const segD = getRoadSegment(state, segDId);
      expect(segD?.tiles, label).toEqual(args.expectedDiagTiles);
      expect(segD?.status, label).toBe(args.keepDiagConstructing ? 'constructing' : 'active');
      expect(state.constructions.has(segDOrderId), label).toBe(args.keepDiagConstructing);
    };

    const runScenario = (sc: {
      label: string;
      isTwoTile: boolean;
      expectedDiagTiles: readonly number[];
      keepDiagConstructing: boolean;
    }) => {
      const caseTerrain = createFlatTerrain();
      if (sc.keepDiagConstructing && sc.isTwoTile) {
        caseTerrain.surface[tileIndexOf(11, 11)] = TERRAIN_SURFACE.FOREST;
      }
      const state = createCitySimState({ level: 8, money: 50_000_000 });
      const { roadId: segAId } = mustCommitRoad(
        state,
        caseTerrain,
        {
          grade: 'highway',
          elevated: false,
          waypoints: [
            { x: 8, y: 10 },
            { x: 10, y: 10 },
          ],
        },
        1_000,
      );
      scheduler.tick(state, 300_000);
      const setup = sc.isTwoTile
        ? setupTwoTileDiag(state, caseTerrain, sc.keepDiagConstructing)
        : setupFourTileDiag(state, caseTerrain, sc.keepDiagConstructing);
      assertLoopPreservesDiag({ state, caseTerrain, segAId, ...setup, ...sc });
    };

    const twoTiles = [tileIndexOf(10, 10), tileIndexOf(11, 11)];
    const fourTiles = [
      tileIndexOf(9, 9),
      tileIndexOf(10, 10),
      tileIndexOf(11, 11),
      tileIndexOf(12, 12),
    ];
    runScenario({
      label: '2-tile-active',
      isTwoTile: true,
      expectedDiagTiles: twoTiles,
      keepDiagConstructing: false,
    });
    runScenario({
      label: '2-tile-constructing',
      isTwoTile: true,
      expectedDiagTiles: twoTiles,
      keepDiagConstructing: true,
    });
    runScenario({
      label: '4-tile-active',
      isTwoTile: false,
      expectedDiagTiles: fourTiles,
      keepDiagConstructing: false,
    });
    runScenario({
      label: '4-tile-constructing',
      isTwoTile: false,
      expectedDiagTiles: fourTiles,
      keepDiagConstructing: true,
    });
  });
});
