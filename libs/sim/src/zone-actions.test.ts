import { describe, expect, it } from 'vitest';
import { decodeDensityTier, decodeZoneType } from './codec-sections';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { commitRoadPlan, undoLastAction } from './road-actions';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewRoadPlan } from './road-planner';
import { SimScheduler } from './scheduler';
import { applyVacatingProgress, hasAppliedVacatingProgress } from './sim-helpers';
import {
  addRoadSegment,
  createCitySimState,
  isForestCleared,
  isZoneForestPaid,
  SIM_MAP_SIZE,
  upsertBuilding,
  upsertFacility,
  upsertRailSegment,
} from './sim-state';
import {
  encodeTerrainSurfaceByte,
  TERRAIN_MINERAL,
  TERRAIN_SURFACE,
  tileIndexOf,
} from './terrain-view';
import type { SimTerrainView } from './terrain-view';
import {
  applyZoneBrush,
  applyZoneOrBuildingDemolish,
  diagnoseEmptyZoneTile,
  previewZoneBrush,
  previewZoneOrBuildingDemolish,
  undoZoneAction,
  undoZoneOrBuildingDemolish,
} from './zone-actions';

function createFlatTerrain(size = SIM_MAP_SIZE): SimTerrainView {
  return {
    size,
    heights: new Uint8Array((size + 1) * (size + 1)).fill(1),
    surface: new Uint8Array(size * size),
  };
}

function setVertexHeight(terrain: SimTerrainView, vx: number, vy: number, h: number): void {
  terrain.heights[vy * (terrain.size + 1) + vx] = h;
}

function makeGentleRampTile(terrain: SimTerrainView, x: number, y: number): void {
  // 东侧两角高 1 层 -> 单轴直坡
  setVertexHeight(terrain, x + 1, y, 2);
  setVertexHeight(terrain, x + 1, y + 1, 2);
}

function makeSaddleTile(terrain: SimTerrainView, x: number, y: number): void {
  // NW 与 SE 为 2，NE 与 SW 为 1 -> 鞍形
  setVertexHeight(terrain, x, y, 2);
  setVertexHeight(terrain, x + 1, y + 1, 2);
}

function t(x: number, y: number): number {
  return tileIndexOf(x, y, SIM_MAP_SIZE);
}

function assertOk<T extends { readonly ok: boolean }>(res: T): Extract<T, { readonly ok: true }> {
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error('expected ok result');
  return res as Extract<T, { readonly ok: true }>;
}

describe('zone-actions (画刷、重刷、征收、撤销、推土机拆分区+楼、E12 诊断)', () => {
  it('按最近可开门普通路（排除高速）的切比雪夫深度裁切四类分区，并排除水面/道路/铁路/设施/鞍形', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 6, money: 50_000_000 });

    // y = 10 上放两车道 (x=10..15)；y = 30 上放地面高速 (x=10..15)
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [t(10, 10), t(11, 10), t(12, 10), t(13, 10), t(14, 10), t(15, 10)],
    });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: [t(10, 30), t(11, 30), t(12, 30), t(13, 30), t(14, 30), t(15, 30)],
    });

    // 在住宅刷子区域内放水面、铁路、设施、缓坡与鞍形
    terrain.surface[t(11, 11)] = TERRAIN_SURFACE.RIVER;
    upsertRailSegment(state, { id: 90, tiles: [t(12, 11)], length: 1 });
    upsertFacility(state, {
      id: 91,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: 13,
      anchorY: 11,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 1_000,
    });
    makeGentleRampTile(terrain, 14, 12);
    makeSaddleTile(terrain, 10, 13);

    // 高速路旁无法划住宅区
    const nearHighway = previewZoneBrush(state, terrain, {
      zone: 'residential',
      densityCap: 'low',
      rect: { x0: 10, y0: 31, x1: 15, y1: 35 },
    });
    expect(nearHighway.tileIndices).toEqual([]);
    expect(nearHighway.valid).toBe(false);

    // 住宅深度 3：y = 10..15 只留 y = 11..13（y=10 道路占位、y=14/15 超深度）
    const resPreview = previewZoneBrush(state, terrain, {
      zone: 'residential',
      densityCap: 'low',
      rect: { x0: 10, y0: 10, x1: 15, y1: 15 },
    });
    expect(resPreview.brushDepth).toBe(3);
    expect(resPreview.tileIndices).not.toContain(t(10, 10));
    expect(resPreview.tileIndices).not.toContain(t(11, 11)); // 水面
    expect(resPreview.excludedWaterTiles).toContain(t(11, 11));
    expect(resPreview.tileIndices).not.toContain(t(12, 11)); // 铁路
    expect(resPreview.tileIndices).not.toContain(t(13, 11)); // 设施
    expect(resPreview.tileIndices).not.toContain(t(10, 13)); // 鞍形
    expect(resPreview.excludedSaddleTiles).toContain(t(10, 13));
    expect(resPreview.tileIndices).not.toContain(t(12, 14)); // 超出深度 3
    expect(resPreview.tileIndices).toContain(t(14, 12)); // 缓坡保留入区
    expect(resPreview.slopeTiles).toContain(t(14, 12)); // 非农业标记为不可长楼坡格

    // 工业深度 4（包含 y = 14，不含 y = 15）
    const indPreview = previewZoneBrush(state, terrain, {
      zone: 'industrial',
      densityCap: 'low',
      rect: { x0: 12, y0: 11, x1: 12, y1: 16 },
    });
    expect(indPreview.brushDepth).toBe(4);
    expect(indPreview.tileIndices).toContain(t(12, 14));
    expect(indPreview.tileIndices).not.toContain(t(12, 15));

    // 农业深度 8：允许缓坡（不进 slopeTiles）且排除鞍形
    const agrPreview = previewZoneBrush(state, terrain, {
      zone: 'agricultural',
      rect: { x0: 10, y0: 11, x1: 15, y1: 19 },
    });
    expect(agrPreview.brushDepth).toBe(8);
    expect(agrPreview.tileIndices).toContain(t(12, 18)); // 距路 8 格
    expect(agrPreview.tileIndices).not.toContain(t(12, 19)); // 距路 9 格
    expect(agrPreview.tileIndices).toContain(t(14, 12)); // 缓坡允许
    expect(agrPreview.gentleSlopeTiles).toContain(t(14, 12));
    expect(agrPreview.slopeTiles).toEqual([]); // 农业缓坡正常着色可长农田
    expect(agrPreview.tileIndices).not.toContain(t(10, 13)); // 鞍形仍排除
  });

  it('严格校验等级解锁（农业 Lv2、中密 Lv3、高密 Lv6）与资金余额/负资金硬拒绝', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 1, money: 50_000 });
    addRoadSegment(state, { grade: 'two_lane', elevated: false, tiles: [t(20, 20), t(21, 20)] });

    const agrLv1 = applyZoneBrush(
      state,
      terrain,
      { zone: 'agricultural', rect: { x0: 20, y0: 21, x1: 21, y1: 21 } },
      1_000,
    );
    expect(agrLv1).toEqual({ ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: 2 });

    state.level = 2;
    const medLv2 = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'medium', rect: { x0: 20, y0: 21, x1: 21, y1: 21 } },
      1_000,
    );
    expect(medLv2).toEqual({ ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: 3 });

    state.level = 5;
    const highLv5 = applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'high', rect: { x0: 20, y0: 21, x1: 21, y1: 21 } },
      1_000,
    );
    expect(highLv5).toEqual({ ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: 6 });

    // 余额不足或负资金硬拒绝
    state.level = 6;
    state.money = 1_000;
    const poor = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 21, y1: 21 } },
      1_000,
    );
    expect(poor).toMatchObject({
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: 5_000,
    });

    state.money = -100;
    const neg = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 20, y1: 21 } },
      1_000,
    );
    expect(neg).toMatchObject({ ok: false, errorCode: 'INSUFFICIENT_FUNDS' });
  });

  it('重刷三情形（同密免费/升密补差价/降密不退）、森林预付费防二次扣费、换类征收 2 分钟与 10 秒撤销（9.9s/10.1s）', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 6, money: 500_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    addRoadSegment(state, {
      grade: 'four_lane',
      elevated: false,
      tiles: [t(30, 30), t(31, 30), t(32, 30), t(33, 30)],
    });

    // (30,31) 与 (31,31) 为原生森林
    terrain.surface[t(30, 31)] = encodeTerrainSurfaceByte(
      TERRAIN_SURFACE.LAND,
      true,
      TERRAIN_MINERAL.NONE,
    );
    terrain.surface[t(31, 31)] = encodeTerrainSurfaceByte(
      TERRAIN_SURFACE.LAND,
      true,
      TERRAIN_MINERAL.NONE,
    );

    const rect2 = { x0: 30, y0: 31, x1: 31, y1: 31 };
    const lowResCost = BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.low; // 2500
    const medResCost = BALANCE_CONFIG_V1.money.zoning.residentialBuildCost.medium; // 7000
    const lowComCost = BALANCE_CONFIG_V1.money.zoning.commercialBuildCost.low; // 3000
    const forestFee = BALANCE_CONFIG_V1.money.clearForestPerTile; // 1500

    // 1) 新划 2 格低密住宅（踩 2 格森林）：收 2*2500 + 2*1500 = 8000，树暂不砍（clearedForestBits 为 0），paidZoneForestBits 置位
    const r1 = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'residential', densityCap: 'low', rect: rect2 },
        10_000,
      ),
    );
    expect(r1.preview.zoneCost).toBe(2 * lowResCost);
    expect(r1.preview.forestCost).toBe(2 * forestFee);
    expect(r1.preview.totalCost).toBe(8_000);
    expect(state.money).toBe(492_000);
    expect(isForestCleared(state, t(30, 31))).toBe(false);
    expect(isZoneForestPaid(state, t(30, 31))).toBe(true);

    // 2) 同类同密重刷：无变化拒绝
    const sameRes = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: rect2 },
      11_000,
    );
    expect(sameRes).toEqual({ ok: false, errorCode: 'NO_CHANGES' });

    // 3) 同类升密（低→中）：仅收差价 2*(7000-2500) = 9000，已预付清林费不二次扣费
    const upRes = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'residential', densityCap: 'medium', rect: rect2 },
        12_000,
      ),
    );
    expect(upRes.preview.zoneCost).toBe(2 * (medResCost - lowResCost));
    expect(upRes.preview.forestCost).toBe(0);
    expect(state.money).toBe(483_000);

    // 4) 同类降密（中→低）：不退款（0 元）
    const downRes = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'residential', densityCap: 'low', rect: rect2 },
        13_000,
      ),
    );
    expect(downRes.preview.hasDowngradeNoRefund).toBe(true);
    expect(downRes.preview.totalCost).toBe(0);
    expect(state.money).toBe(483_000);
    expect(decodeDensityTier(state.densityGrid[t(30, 31)] ?? 0)).toBe('low');

    // 5) 放一栋住宅楼（20 人），重刷为商业区触发换类征收（全价、征收免费、楼进 vacating），测试 9.9s 撤销与 10.1s 拒绝
    upsertBuilding(state, {
      id: 700,
      type: 'residential',
      anchorX: 30,
      anchorY: 31,
      width: 2,
      depth: 1,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 6, 4, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 5_000,
    });

    const rezone1 = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'commercial', densityCap: 'low', rect: rect2 },
        20_000,
      ),
    );
    expect(rezone1.preview.zoneCost).toBe(2 * lowComCost);
    expect(rezone1.preview.forestCost).toBe(0); // 已预付清林不重复收费
    expect(rezone1.preview.expropriatedBuildingIds).toEqual([700]);
    expect(rezone1.preview.expropriatedBuildingCount).toBe(1);
    expect(rezone1.preview.expropriatedAffectedCount).toBe(20);
    expect(state.buildings.get(700)?.status).toBe('vacating');
    expect(state.buildings.get(700)?.statusSince).toBe(20_000);

    // 9.9 秒撤销成功：全额退还、恢复住宅区与楼 active 状态
    const undoOk = assertOk(undoZoneAction(state, rezone1.undoHandle, 29_900));
    expect(undoOk.refunded).toBe(2 * lowComCost);
    expect(state.money).toBe(483_000);
    expect(decodeZoneType(state.zoneGrid[t(30, 31)] ?? 0)).toBe('residential');
    expect(state.buildings.get(700)?.status).toBe('active');
    expect(state.buildings.get(700)?.statusSince).toBe(5_000);

    // 再次换类并超过 10.1 秒：撤销被拒，满 120 秒由调度器移除搬空楼
    const rezone2 = assertOk(
      applyZoneBrush(
        state,
        terrain,
        { zone: 'commercial', densityCap: 'low', rect: rect2 },
        40_000,
      ),
    );
    expect(undoZoneAction(state, rezone2.undoHandle, 50_100)).toEqual({
      ok: false,
      errorCode: 'UNDO_EXPIRED',
    });

    // 119.9s 仍在搬空
    scheduler.tick(state, 159_900);
    expect(state.buildings.has(700)).toBe(true);
    // 120s 满移除
    scheduler.tick(state, 160_000);
    expect(state.buildings.has(700)).toBe(false);
  });

  it('推土机点单楼与框选矩形拆“分区 + 楼”：免费且负资金可用、10 秒 demolishing 可撤销、满 10 秒移除楼并清分区', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 3, money: 100_000 });
    const scheduler = new SimScheduler({ nowMs: () => 0 });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [t(40, 40), t(41, 40), t(42, 40), t(43, 40)],
    });

    applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 40, y0: 41, x1: 43, y1: 42 } },
      1_000,
    );
    upsertBuilding(state, {
      id: 801,
      type: 'commercial',
      anchorX: 40,
      anchorY: 41,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'retail',
      variant: 0,
      styleSeed: 11,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [12, 0, 0, 0],
      status: 'active',
      statusSince: 2_000,
    });

    // 负资金依然可以拆除
    state.money = -50_000;
    const singlePreview = previewZoneOrBuildingDemolish(state, { buildingId: 801 });
    expect(singlePreview.valid).toBe(true);
    expect(singlePreview.canAfford).toBe(true);
    expect(singlePreview.totalCost).toBe(0);
    expect(singlePreview.buildingIds).toEqual([801]);
    expect(singlePreview.zoneTiles).toHaveLength(4);
    expect(singlePreview.affectedCount).toBe(12);

    const d1 = applyZoneOrBuildingDemolish(state, { buildingId: 801 }, 10_000);
    expect(d1.ok).toBe(true);
    if (!d1.ok) throw new Error('expected ok');
    expect(state.buildings.get(801)?.status).toBe('demolishing');
    // 10 秒期间照旧存在
    scheduler.tick(state, 19_900);
    expect(state.buildings.has(801)).toBe(true);
    expect(decodeZoneType(state.zoneGrid[t(40, 41)] ?? 0)).toBe('commercial');

    // 9.9 秒撤销原样恢复
    const u1 = undoZoneOrBuildingDemolish(state, d1.undoHandle, 19_900);
    expect(u1.ok).toBe(true);
    expect(state.buildings.get(801)?.status).toBe('active');
    expect(state.buildings.get(801)?.statusSince).toBe(2_000);
    expect(state.constructions.size).toBe(0);

    // 矩形框选拆全部“分区 + 楼”（含空分区格 (42..43, 41..42)）
    const d2 = applyZoneOrBuildingDemolish(
      state,
      { rect: { x0: 40, y0: 41, x1: 43, y1: 42 } },
      30_000,
    );
    expect(d2.ok).toBe(true);
    if (!d2.ok) throw new Error('expected ok');
    expect(d2.zoneTiles).toHaveLength(8);
    expect(d2.buildingIds).toEqual([801]);

    // 10.1 秒后撤销被拒，调度器移除楼并清空全部 8 格分区
    expect(undoZoneOrBuildingDemolish(state, d2.undoHandle, 40_100)).toEqual({
      ok: false,
      errorCode: 'UNDO_EXPIRED',
    });
    const tickRes = scheduler.tick(state, 40_100);
    expect(state.buildings.has(801)).toBe(false);
    expect(decodeZoneType(state.zoneGrid[t(40, 41)] ?? 0)).toBe('none');
    expect(decodeZoneType(state.zoneGrid[t(43, 42)] ?? 0)).toBe('none');
    expect(state.zonePatches).toEqual([]);
    expect(tickRes.events.some((e) => e.type === 'zone_demolition_finalized')).toBe(true);
  });

  it('E12 空分区格诊断覆盖 missingRoad / missingWater / missingPower / lowDemand / onSlope / ready', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 3, money: 500_000 });
    const roadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [t(60, 60), t(61, 60), t(62, 60)],
    });

    // (61, 61) 缓坡格，(60, 61) 平地住宅格，(62, 61) 平地农业格
    makeGentleRampTile(terrain, 61, 61);
    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 60, y0: 61, x1: 61, y1: 61 } },
      1_000,
    );
    applyZoneBrush(
      state,
      terrain,
      { zone: 'agricultural', rect: { x0: 62, y0: 61, x1: 62, y1: 61 } },
      1_000,
    );

    // 1) 缺水、缺电、需求条为 0
    const dAllMissing = diagnoseEmptyZoneTile(state, terrain, t(60, 61));
    expect(dAllMissing.isEmptyZone).toBe(true);
    expect(dAllMissing.missingRoad).toBe(false);
    expect(dAllMissing.missingWater).toBe(true);
    expect(dAllMissing.missingPower).toBe(true);
    expect(dAllMissing.lowDemand).toBe(true);
    expect(dAllMissing.onSlope).toBe(false);
    expect(dAllMissing.ready).toBe(false);

    // 2) 补齐水电但需求仍为 0 -> lowDemand
    state.waterMask[t(60, 61)] = 1;
    state.powerMask[t(60, 61)] = 1;
    const dLowDemand = diagnoseEmptyZoneTile(state, terrain, t(60, 61));
    expect(dLowDemand.reasons).toEqual(['lowDemand']);
    expect(dLowDemand.primaryReason).toBe('lowDemand');

    // 3) 有需求后全部满足 -> ready
    state.demandBars[0] = 5_000;
    const dReady = diagnoseEmptyZoneTile(state, terrain, t(60, 61));
    expect(dReady.ready).toBe(true);
    expect(dReady.reasons).toEqual(['ready']);
    expect(dReady.primaryReason).toBe('ready');

    // 4) 非农业缓坡 -> onSlope
    state.waterMask[t(61, 61)] = 1;
    state.powerMask[t(61, 61)] = 1;
    const dSlope = diagnoseEmptyZoneTile(state, terrain, t(61, 61));
    expect(dSlope.onSlope).toBe(true);
    expect(dSlope.primaryReason).toBe('onSlope');

    // 5) 农业格只需水+需求，不缺电即可 ready
    state.waterMask[t(62, 61)] = 1;
    state.demandBars[3] = 4_000;
    const dAgriReady = diagnoseEmptyZoneTile(state, terrain, t(62, 61));
    expect(dAgriReady.missingPower).toBe(false);
    expect(dAgriReady.ready).toBe(true);

    // 6) 拆路后 -> missingRoad
    state.roads.status[state.roads.idToSlot.get(roadId) ?? 0] = 0; // constructing，非生效路
    const dNoRoad = diagnoseEmptyZoneTile(state, terrain, t(60, 61));
    expect(dNoRoad.missingRoad).toBe(true);
    expect(dNoRoad.primaryReason).toBe('missingRoad');
  });

  it('搬空 10 秒内撤销（划区与修路）完整恢复人口/岗位/就业分配并清理搬空基线', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4, money: 1_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(20, 20), t(21, 20), t(22, 20), t(23, 20), t(24, 20), t(25, 20)],
    });
    rebuildRoadGridAndGraph(state);

    applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 21, y1: 22 } },
      1_000,
    );
    upsertBuilding(state, {
      id: 901,
      type: 'residential',
      anchorX: 20,
      anchorY: 21,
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
      status: 'active',
      statusSince: 500,
    });
    upsertBuilding(state, {
      id: 902,
      type: 'industrial',
      anchorX: 23,
      anchorY: 21,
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
      jobsByStars: [16, 0, 0, 0],
      status: 'active',
      statusSince: 500,
    });
    state.jobAssignments = [
      {
        residentialId: 901,
        employerId: 902,
        edu: 0,
        count: 16,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ];

    // 改规划触发住宅 901 搬空，推进 6 秒后人口被线性缩减，9 秒内撤销必须原样恢复
    const rezone = applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 21, y1: 22 } },
      10_000,
    );
    expect(rezone.ok).toBe(true);
    if (!rezone.ok) return;
    applyVacatingProgress(state, 16_000);
    expect(state.buildings.get(901)?.residentsByEdu[0]).toBeLessThan(16);
    expect(hasAppliedVacatingProgress(state, 901)).toBe(true);

    const undone = undoZoneAction(state, rezone.undoHandle, 19_000);
    expect(undone.ok).toBe(true);
    expect(state.buildings.get(901)?.status).toBe('active');
    expect(state.buildings.get(901)?.residentsByEdu).toEqual([16, 0, 0, 0]);
    expect(state.jobAssignments).toEqual([
      {
        residentialId: 901,
        employerId: 902,
        edu: 0,
        count: 16,
        transitRatioBps: 0,
        commuteMinutes: 5,
      },
    ]);
    expect(hasAppliedVacatingProgress(state, 901)).toBe(false);

    // 修路压楼征收后推进 6 秒再 10 秒撤销，同样完整恢复人口/岗位/就业行
    const roadPrev = previewRoadPlan(state, terrain, {
      grade: 'two_lane',
      waypoints: [
        { x: 20, y: 21 },
        { x: 21, y: 21 },
      ],
    });
    const roadCommit = commitRoadPlan(state, terrain, roadPrev, 30_000);
    expect(roadCommit.ok).toBe(true);
    if (!roadCommit.ok) return;
    applyVacatingProgress(state, 36_000);
    expect(state.buildings.get(901)?.residentsByEdu[0]).toBeLessThan(16);
    const roadUndo = undoLastAction(state, roadCommit.undoRecord, 39_000);
    expect(roadUndo.ok).toBe(true);
    expect(state.buildings.get(901)?.residentsByEdu).toEqual([16, 0, 0, 0]);
    expect(state.jobAssignments[0]?.count).toBe(16);
  });

  it('排除高架高速格、E12 自动刷新脏水电与负资金 0 元降密可确认', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 6, money: 1_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(30, 30), t(31, 30), t(32, 30), t(33, 30)],
    });
    addRoadSegment(state, {
      id: 2,
      grade: 'highway',
      elevated: true,
      tiles: [t(31, 31), t(32, 31)],
    });
    upsertFacility(state, {
      id: 3,
      kind: 'utility_plant',
      subtype: 'waterPlant',
      level: 1,
      anchorX: 30,
      anchorY: 28,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    upsertFacility(state, {
      id: 4,
      kind: 'utility_plant',
      subtype: 'thermalPowerPlant',
      level: 1,
      anchorX: 32,
      anchorY: 28,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state);

    // 1. 高架高速格 (31, 31) 与 (32, 31) 被排除，不划入分区
    const prev = previewZoneBrush(state, terrain, {
      zone: 'residential',
      densityCap: 'medium',
      rect: { x0: 30, y0: 31, x1: 33, y1: 31 },
    });
    expect(prev.tileIndices).toEqual([t(30, 31), t(33, 31)]);
    const applied = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'medium', rect: { x0: 30, y0: 31, x1: 33, y1: 31 } },
      1_000,
    );
    expect(applied.ok).toBe(true);

    // 2. 即使此前未手动调 recomputeUtilities（utilitiesDirty === true），E12 诊断自动刷新水电掩码
    expect(state.utilitiesDirty).toBe(true);
    state.demandBars[0] = 5_000;
    const diag = diagnoseEmptyZoneTile(state, terrain, t(30, 31));
    expect(diag.ready).toBe(true);
    expect(diag.missingWater).toBe(false);
    expect(diag.missingPower).toBe(false);

    // 路面格与高架格不被误判为空分区格
    state.zoneGrid[t(30, 30)] = 1;
    state.zoneGrid[t(31, 31)] = 1;
    expect(diagnoseEmptyZoneTile(state, terrain, t(30, 30)).isEmptyZone).toBe(false);
    expect(diagnoseEmptyZoneTile(state, terrain, t(31, 31)).isEmptyZone).toBe(false);

    // 3. 负资金时 0 元同类降密允许预览确认并执行
    state.money = -10_000;
    const downPrev = previewZoneBrush(state, terrain, {
      zone: 'residential',
      densityCap: 'low',
      rect: { x0: 30, y0: 31, x1: 33, y1: 31 },
    });
    expect(downPrev.totalCost).toBe(0);
    expect(downPrev.canAfford).toBe(true);
    expect(downPrev.shortfall).toBe(0);
    expect(downPrev.canConfirm).toBe(true);
    const downRes = applyZoneBrush(
      state,
      terrain,
      { zone: 'residential', densityCap: 'low', rect: { x0: 30, y0: 31, x1: 33, y1: 31 } },
      2_000,
    );
    expect(downRes.ok).toBe(true);
    if (downRes.ok) {
      // 0 元降密仍生成划区撤销窗口凭证（paid = 0），保证 10 秒内撤销不误罚
      expect(downRes.undoHandle.undoConstructionId).toBeDefined();
      expect(downRes.syncDelta.constructionsUpsert).toHaveLength(1);
      expect(downRes.syncDelta.constructionsUpsert[0]?.paid).toBe(0);
    }
  });

  it('10 秒划区撤销期内新长出的楼随撤销一并清除并写入 buildingsRemove，同时保留原有建筑恢复', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 6, money: 1_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [t(20, 20), t(21, 20), t(22, 20), t(23, 20), t(24, 20), t(25, 20)],
    });
    rebuildRoadGridAndGraph(state);

    // 先在 (20..21, 21..22) 放置一栋原有住宅楼 100
    state.zoneGrid[t(20, 21)] = 1;
    state.zoneGrid[t(21, 21)] = 1;
    state.zoneGrid[t(20, 22)] = 1;
    state.zoneGrid[t(21, 22)] = 1;
    upsertBuilding(state, {
      id: 100,
      type: 'residential',
      anchorX: 20,
      anchorY: 21,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'residential',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [12, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 1_000,
    });

    // 改刷 (20..23, 21..22) 为商业区：旧楼 100 进入 vacating，(22..23, 21..22) 新划商业空地
    const brushed = applyZoneBrush(
      state,
      terrain,
      { zone: 'commercial', densityCap: 'low', rect: { x0: 20, y0: 21, x1: 23, y1: 22 } },
      5_000,
    );
    expect(brushed.ok).toBe(true);
    if (!brushed.ok) return;
    expect(state.buildings.get(100)?.status).toBe('vacating');

    // 模拟 10 秒撤销期内跨整点在 (22..23, 21..22) 长出一栋新的 constructing 商业楼 200
    upsertBuilding(state, {
      id: 200,
      type: 'commercial',
      anchorX: 22,
      anchorY: 21,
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
      jobsByStars: [12, 0, 0, 0],
      status: 'constructing',
      statusSince: 8_000,
    });

    // 第 9 秒撤销：新楼 200 必须被清理并进入 buildingsRemove，原有旧楼 100 恢复 active
    const undone = undoZoneAction(state, brushed.undoHandle, 9_000);
    expect(undone.ok).toBe(true);
    if (!undone.ok) return;
    expect(state.buildings.has(200)).toBe(false);
    expect(state.buildingGrid[t(22, 21)]).toBe(0);
    expect(undone.syncDelta.buildingsRemove).toEqual([200]);
    expect(state.buildings.get(100)?.status).toBe('active');
    expect(undone.syncDelta.buildingsUpsert.map((b) => b.id)).toEqual([100]);
  });
});
