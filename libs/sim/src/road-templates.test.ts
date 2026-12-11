import { describe, expect, it } from 'vitest';
import { snapToEightDirections } from './road-geometry';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  analyzePlannedIntersections,
  detectAutoInterchanges,
  detectAutoRamps,
} from './road-templates';
import {
  addRoadSegment,
  createCitySimState,
  getIntersectionAtTile,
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

describe('road-templates', () => {
  it('识别普通路十字/五岔路口、斜路 X 交叉吸附与隔 1 格路口合并', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 4 });

    // 主干道 y=20, x=10..24
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(10, 20, 24, 20).tiles,
    });
    // 第一条纵路 x=14
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(14, 16, 14, 24).tiles,
    });

    // 隔 1 格的第二条纵路 x=16（切比雪夫距离=2）自动合并为大路口（6 腿 -> 默认环岛）
    const mergeAnalysis = analyzePlannedIntersections(
      state,
      terrain,
      snapToEightDirections(16, 16, 16, 24).tiles,
    );
    expect(mergeAnalysis.valid).toBe(true);
    expect(mergeAnalysis.intersections).toHaveLength(1);
    const merged = mergeAnalysis.intersections[0];
    expect(merged?.mergedTiles).toEqual([tileIndexOf(14, 20), tileIndexOf(16, 20)]);
    expect(merged?.legCount).toBe(6);
    expect(merged?.defaultKind).toBe('roundabout');
    expect(mergeAnalysis.mergeMap[tileIndexOf(16, 20)]).toBe(tileIndexOf(14, 20));

    // 落盘后 road-graph 重建也合并为同一路口节点
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(16, 16, 16, 24).tiles,
    });
    rebuildRoadGridAndGraph(state);
    expect(getIntersectionAtTile(state, tileIndexOf(14, 20))?.id).toBe(
      getIntersectionAtTile(state, tileIndexOf(16, 20))?.id,
    );

    // 两条 45° 斜路在相邻对角格 X 交叉：(30,30)->(34,34) 与 (31,34)->(35,30)
    const diagAId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(30, 30, 34, 34).tiles,
    });
    const diagBPath = snapToEightDirections(31, 34, 35, 30).tiles;
    const diagInter = analyzePlannedIntersections(state, terrain, diagBPath);
    expect(diagInter.valid).toBe(true);
    expect(diagInter.intersections[0]?.snappedFromDiagonalCross).toBe(true);
    expect(diagInter.intersections[0]?.legCount).toBe(4);
    expect(diagInter.intersections[0]?.defaultKind).toBe('signal');

    const diagBId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: diagBPath,
    });
    const graph = rebuildRoadGridAndGraph(state);
    expect(graph.segmentComponent.get(diagAId)).toBe(graph.segmentComponent.get(diagBId));
  });

  it('非平地或水面交点拒绝建造', () => {
    const terrain = createFlatTerrain();
    terrain.surface[tileIndexOf(15, 15)] = TERRAIN_SURFACE.RIVER;
    const state = createCitySimState();
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(13, 15, 17, 15).tiles,
    });
    const res = analyzePlannedIntersections(
      state,
      terrain,
      snapToEightDirections(15, 13, 15, 17).tiles,
    );
    expect(res.valid).toBe(false);
    expect(res.errorCodes).toContain('INTERSECTION_NOT_FLAT');
  });

  it('自动匹配 4 种匝道模板，碰到水或陡坡变灰不弹出，命中建筑纳入征收清单', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 1 }); // Lv1 也允许接邻居高速建匝道

    // 地面水平高速 y=30, x=10..40
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 30, 40, 30).tiles,
    });
    // 高架水平高速 y=50, x=10..40
    addRoadSegment(state, {
      grade: 'highway',
      elevated: true,
      tiles: snapToEightDirections(10, 50, 40, 50).tiles,
    });

    // 1) 垂直地面匝道 + 压楼征收
    upsertBuilding(state, {
      id: 90,
      type: 'residential',
      anchorX: 20,
      anchorY: 28,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'res_low',
      variant: 0,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [12, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    const perpGround = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(20, 24, 20, 29).tiles,
    );
    expect(perpGround).toHaveLength(1);
    expect(perpGround[0]).toMatchObject({
      template: 'perpendicular_ground',
      status: 'valid',
      buildCost: 60_000,
      durationSec: 30,
      expropriatedBuildingIds: [90],
    });

    // 2) 顺向地面匝道
    const paraGround = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(12, 29, 16, 29).tiles,
    );
    expect(paraGround[0]).toMatchObject({ template: 'parallel_ground', status: 'valid' });

    // 3) 垂直高架匝道 & 顺向高架匝道
    const perpElev = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(20, 44, 20, 49).tiles,
    );
    expect(perpElev[0]).toMatchObject({ template: 'perpendicular_elevated', status: 'valid' });

    const paraElev = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(12, 49, 16, 49).tiles,
    );
    expect(paraElev[0]).toMatchObject({ template: 'parallel_elevated', status: 'valid' });

    // 4) 碰到水 -> status: 'invalid'（虚影变灰不弹出，不计价）
    terrain.surface[tileIndexOf(30, 29)] = TERRAIN_SURFACE.RIVER;
    const hitWater = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(30, 25, 30, 28).tiles,
    );
    expect(hitWater).toHaveLength(1);
    expect(hitWater[0]).toMatchObject({
      status: 'invalid',
      errorCode: 'RAMP_TERRAIN_INVALID',
      buildCost: 0,
    });

    // 5) 碰到坡地 -> status: 'invalid'
    terrain.heights[29 * (terrain.size + 1) + 35] = 2;
    const hitSlope = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(35, 25, 35, 28).tiles,
    );
    expect(hitSlope[0]).toMatchObject({ status: 'invalid' });
  });

  it('双高速相交支持喇叭型/苜蓿叶型模板切换与平地校验', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 8 });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(40, 60, 80, 60).tiles,
    });

    const crossPath = snapToEightDirections(60, 45, 60, 75).tiles;
    const trumpet = detectAutoInterchanges(state, terrain, 'highway', crossPath, {
      template: 'trumpet',
    });
    expect(trumpet).toHaveLength(1);
    expect(trumpet[0]).toMatchObject({
      template: 'trumpet',
      width: 5,
      depth: 5,
      status: 'valid',
      buildCost: 4_500_000,
      durationSec: 1_800,
    });

    const clover = detectAutoInterchanges(state, terrain, 'highway', crossPath, {
      template: 'cloverleaf',
    });
    expect(clover[0]).toMatchObject({
      template: 'cloverleaf',
      width: 7,
      depth: 7,
      status: 'valid',
    });

    // 距中心 3 格处放水面：喇叭（5x5，半径 2）合法，苜蓿叶（7x7，半径 3）非法
    terrain.surface[tileIndexOf(63, 60)] = TERRAIN_SURFACE.LAKE;
    const trumpetStillOk = detectAutoInterchanges(state, terrain, 'highway', crossPath, {
      template: 'trumpet',
    });
    const cloverBlocked = detectAutoInterchanges(state, terrain, 'highway', crossPath, {
      template: 'cloverleaf',
    });
    expect(trumpetStillOk[0]).toMatchObject({ status: 'valid' });
    expect(cloverBlocked[0]).toMatchObject({
      status: 'invalid',
      errorCode: 'INTERCHANGE_TERRAIN_INVALID',
    });
  });

  it('C4：高速端点续接与共线局部重合延长不误弹立交，非共线 T 字/十字交汇才弹出立交', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 8 });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 30, 20, 30).tiles,
    });

    // 1) 从端点 (20, 30) 同向续修至 (28, 30) -> 不弹立交
    const extendFromEnd = detectAutoInterchanges(
      state,
      terrain,
      'highway',
      snapToEightDirections(20, 30, 28, 30).tiles,
    );
    expect(extendFromEnd).toHaveLength(0);

    // 2) 与既有高速局部共线重合 (17..20, 30) 后向外延伸至 (26, 30) -> 不弹立交
    const overlapAndExtend = detectAutoInterchanges(
      state,
      terrain,
      'highway',
      snapToEightDirections(17, 30, 26, 30).tiles,
    );
    expect(overlapAndExtend).toHaveLength(0);

    // 3) 非端点 T 字垂直交汇于 (15, 30) -> 弹出立交
    const tJunction = detectAutoInterchanges(
      state,
      terrain,
      'highway',
      snapToEightDirections(15, 30, 15, 38).tiles,
    );
    expect(tJunction).toHaveLength(1);
    expect(tJunction[0]?.centerTile).toBe(tileIndexOf(15, 30));
  });

  it('C5 & C10：预览期不合并未连通隔 1 格路口且按直径 ≤ 2 封顶；平行高速短路仅生成 1 座匝道防重', () => {
    const terrain = createFlatTerrain();
    const state = createCitySimState({ level: 8 });
    // 两条不连通的水平路在 y=10 与 y=12，规划垂直支路只连接 y=10
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(8, 10, 14, 10).tiles,
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(8, 12, 14, 12).tiles,
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(11, 12, 11, 15).tiles,
    });
    const interAnalysis = analyzePlannedIntersections(
      state,
      terrain,
      snapToEightDirections(11, 7, 11, 10).tiles,
    );
    expect(interAnalysis.mergeMap[tileIndexOf(11, 10)]).toBe(tileIndexOf(11, 10));
    expect(interAnalysis.mergeMap[tileIndexOf(11, 12)]).toBe(tileIndexOf(11, 12));

    // C10：水平高速旁画 2 格短路 (y=41, x=20..21) 仅生成 1 座匝道
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 40, 35, 40).tiles,
    });
    const shortParallelRamps = detectAutoRamps(
      state,
      terrain,
      'two_lane',
      snapToEightDirections(20, 41, 21, 41).tiles,
    );
    expect(shortParallelRamps).toHaveLength(1);
  });
});
