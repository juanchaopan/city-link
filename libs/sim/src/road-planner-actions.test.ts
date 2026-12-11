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
import { snapToEightDirections } from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewClearForest, previewDemolish, previewRoadPlan } from './road-planner';
import { SimScheduler } from './scheduler';
import {
  addRoadSegment,
  createCitySimState,
  getIntersectionAtTile,
  getRoadSegment,
  isForestCleared,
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

    const t1 = toggleIntersectionKind(state, center, 50_000);
    expect(t1.ok).toBe(true);
    if (t1.ok) {
      expect(t1.nextKind).toBe('roundabout');
      expect(t1.cost).toBe(10_000);
    }
    expect(state.money).toBe(470_000);
    expect(state.roadGraphDirty).toBe(true);

    // 资金不足时 E8 拒绝
    state.money = 5_000;
    expect(toggleIntersectionKind(state, center, 51_000)).toEqual({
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
});
