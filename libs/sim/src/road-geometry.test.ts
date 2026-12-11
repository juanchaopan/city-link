import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  buildSnappedPolyline,
  classifyRoadPath,
  computeRoadBaseDurationSec,
  computeRoadTileUnitCost,
  createRoadOccupancyFromState,
  isSegmentCollinearWithPlanAtTile,
  snapToEightDirections,
} from './road-geometry';
import { addRoadSegment, createCitySimState, SIM_MAP_SIZE } from './sim-state';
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

function setV(terrain: SimTerrainView, vx: number, vy: number, h: number): void {
  terrain.heights[vy * (terrain.size + 1) + vx] = h;
}

describe('road-geometry', () => {
  it('纯整数八方向吸附覆盖全部 8 个主轴方向并夹紧越界坐标', () => {
    const cases: readonly {
      endX: number;
      endY: number;
      dirX: number;
      dirY: number;
    }[] = [
      { endX: 30, endY: 22, dirX: 1, dirY: 0 }, // E
      { endX: 30, endY: 10, dirX: 1, dirY: -1 }, // NE
      { endX: 21, endY: 5, dirX: 0, dirY: -1 }, // N
      { endX: 10, endY: 11, dirX: -1, dirY: -1 }, // NW
      { endX: 5, endY: 21, dirX: -1, dirY: 0 }, // W
      { endX: 10, endY: 31, dirX: -1, dirY: 1 }, // SW
      { endX: 19, endY: 35, dirX: 0, dirY: 1 }, // S
      { endX: 30, endY: 29, dirX: 1, dirY: 1 }, // SE
    ];

    for (const c of cases) {
      const res = snapToEightDirections(20, 20, c.endX, c.endY);
      expect(res.dirX).toBe(c.dirX);
      expect(res.dirY).toBe(c.dirY);
      expect(res.tiles[0]).toBe(tileIndexOf(20, 20));
      expect(res.tiles.length).toBe(res.steps + 1);
    }

    // 越界夹紧到 0..255
    const clamped = snapToEightDirections(253, 10, 300, 14);
    expect(clamped.endX).toBeLessThanOrEqual(255);
    expect(clamped.endY).toBeLessThanOrEqual(255);
    expect(clamped.endX).toBeGreaterThanOrEqual(0);

    // 折线多段拼接不重复交点
    const poly = buildSnappedPolyline([
      { x: 10, y: 10 },
      { x: 14, y: 10 },
      { x: 14, y: 13 },
    ]);
    expect(poly.segments.length).toBe(2);
    expect(poly.tiles.length).toBe(8);
  });

  it('单格造价与基础工期公式严格匹配配置倍率', () => {
    expect(computeRoadTileUnitCost('two_lane', false, 'flat')).toBe(4_000);
    expect(computeRoadTileUnitCost('two_lane', false, 'slope')).toBe(6_000);
    expect(computeRoadTileUnitCost('two_lane', false, 'bridge')).toBe(10_000);
    expect(computeRoadTileUnitCost('two_lane', false, 'overpass')).toBe(10_000);
    expect(computeRoadTileUnitCost('four_lane', false, 'slope')).toBe(15_000);
    expect(computeRoadTileUnitCost('highway', false, 'flat')).toBe(35_000);
    expect(computeRoadTileUnitCost('highway', false, 'overpass')).toBe(87_500);
    expect(computeRoadTileUnitCost('highway', true, 'elevated_over')).toBe(85_000);
    expect(computeRoadTileUnitCost('highway', true, 'bridge')).toBe(212_500);

    expect(computeRoadBaseDurationSec('two_lane', false, 10)).toBe(
      BALANCE_CONFIG_V1.time.constructionSec.twoLaneRoad,
    );
    expect(computeRoadBaseDurationSec('four_lane', false, 10)).toBe(
      BALANCE_CONFIG_V1.time.constructionSec.fourLaneRoad,
    );
    expect(computeRoadBaseDurationSec('highway', false, 8)).toBe(60);
    expect(computeRoadBaseDurationSec('highway', false, 9)).toBe(120);
    expect(computeRoadBaseDurationSec('highway', true, 9)).toBe(720);
  });

  it('拒绝鞍形格、坡上转向与桥上转向，直坡 45° 斜路标记切坡路基', () => {
    const terrain = createFlatTerrain();
    // 高台 x>=21, y>=21（高度 2），(20, 22) 为东西向直坡
    for (let vy = 21; vy <= 30; vy++) {
      for (let vx = 21; vx <= 30; vx++) {
        setV(terrain, vx, vy, 2);
      }
    }
    // 鞍形格 (50, 50)
    setV(terrain, 50, 50, 2);
    setV(terrain, 51, 51, 2);

    // 鞍形拒绝
    const saddlePath = classifyRoadPath({
      tiles: [tileIndexOf(49, 50), tileIndexOf(50, 50), tileIndexOf(51, 50)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(saddlePath.valid).toBe(false);
    expect(saddlePath.errorCodes).toContain('SADDLE_TILE');

    // 直坡 45° 斜路直行通过并标记 cutSlope
    const diagSlope = classifyRoadPath({
      tiles: [tileIndexOf(19, 23), tileIndexOf(20, 24), tileIndexOf(21, 25)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(diagSlope.valid).toBe(true);
    expect(diagSlope.tiles[1]?.terrainKind).toBe('slope');
    expect(diagSlope.tiles[1]?.cutSlope).toBe(true);
    expect(diagSlope.tiles[1]?.unitCost).toBe(6_000);

    // 坡上转向直接拒绝
    const turnOnSlope = classifyRoadPath({
      tiles: [tileIndexOf(19, 24), tileIndexOf(20, 24), tileIndexOf(20, 25)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(turnOnSlope.valid).toBe(false);
    expect(turnOnSlope.errorCodes).toContain('TURN_ON_SLOPE');

    // 平地转向允许
    const turnOnFlat = classifyRoadPath({
      tiles: [tileIndexOf(5, 5), tileIndexOf(6, 5), tileIndexOf(6, 6)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(turnOnFlat.valid).toBe(true);
    expect(turnOnFlat.tiles[1]?.isTurn).toBe(true);
  });

  it('过河桥 8 格通过、9 格拒绝、两岸不等高拒绝、桥上转向拒绝、禁跨湖海', () => {
    const terrain = createFlatTerrain();
    // 8 格河 x=10..17, y=10
    for (let x = 10; x <= 17; x++) terrain.surface[tileIndexOf(x, 10)] = TERRAIN_SURFACE.RIVER;
    // 9 格河 x=10..18, y=15
    for (let x = 10; x <= 18; x++) terrain.surface[tileIndexOf(x, 15)] = TERRAIN_SURFACE.RIVER;
    // 湖 (30, 30) 与海 (35, 30)
    terrain.surface[tileIndexOf(30, 30)] = TERRAIN_SURFACE.LAKE;
    terrain.surface[tileIndexOf(35, 30)] = TERRAIN_SURFACE.SEA;

    const span8 = classifyRoadPath({
      tiles: snapToEightDirections(9, 10, 18, 10).tiles,
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(span8.valid).toBe(true);
    expect(span8.bridgeSpans).toHaveLength(1);
    expect(span8.bridgeSpans[0]?.length).toBe(8);
    expect(span8.tiles[1]?.terrainKind).toBe('bridge');
    expect(span8.tiles[1]?.unitCost).toBe(10_000);

    const span9 = classifyRoadPath({
      tiles: snapToEightDirections(9, 15, 19, 15).tiles,
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(span9.valid).toBe(false);
    expect(span9.errorCodes).toContain('BRIDGE_TOO_LONG');

    // 桥上转向拒绝
    terrain.surface[tileIndexOf(12, 11)] = TERRAIN_SURFACE.RIVER;
    const bridgeTurn = classifyRoadPath({
      tiles: [
        tileIndexOf(9, 10),
        tileIndexOf(10, 10),
        tileIndexOf(11, 10),
        tileIndexOf(12, 10),
        tileIndexOf(12, 11),
        tileIndexOf(12, 12),
      ],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(bridgeTurn.valid).toBe(false);
    expect(bridgeTurn.errorCodes).toContain('TURN_ON_BRIDGE');

    // 两岸不等高拒绝
    for (let x = 40; x <= 42; x++) terrain.surface[tileIndexOf(x, 40)] = TERRAIN_SURFACE.RIVER;
    for (let vy = 39; vy <= 42; vy++) {
      for (let vx = 43; vx <= 45; vx++) {
        setV(terrain, vx, vy, 2);
      }
    }
    const unevenBanks = classifyRoadPath({
      tiles: snapToEightDirections(39, 40, 43, 40).tiles,
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(unevenBanks.valid).toBe(false);
    expect(unevenBanks.errorCodes).toContain('BRIDGE_ENDS_INVALID');

    // 湖泊与海洋严禁架桥
    const lakePath = classifyRoadPath({
      tiles: [tileIndexOf(29, 30), tileIndexOf(30, 30), tileIndexOf(31, 30)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(lakePath.valid).toBe(false);
    expect(lakePath.errorCodes).toContain('WATER_LAKE_OR_SEA');

    const seaPath = classifyRoadPath({
      tiles: [tileIndexOf(34, 30), tileIndexOf(35, 30), tileIndexOf(36, 30)],
      grade: 'two_lane',
      elevated: false,
      terrain,
    });
    expect(seaPath.valid).toBe(false);
    expect(seaPath.errorCodes).toContain('WATER_LAKE_OR_SEA');
  });

  it('跨线桥按 2.5× 计费，高架高速跨普通路按 1.0×，高架同时过河按 2.5×', () => {
    const terrain = createFlatTerrain();
    terrain.surface[tileIndexOf(20, 12)] = TERRAIN_SURFACE.RIVER;
    const state = createCitySimState({ level: 8 });
    addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: snapToEightDirections(10, 5, 10, 15).tiles,
    });
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(16, 10, 24, 10).tiles,
    });
    const occ = createRoadOccupancyFromState(state);

    // 普通路穿过地面高速 -> overpass (2.5x)
    const normalCrossHw = classifyRoadPath({
      tiles: snapToEightDirections(8, 10, 12, 10).tiles,
      grade: 'two_lane',
      elevated: false,
      terrain,
      existingRoads: occ,
    });
    expect(normalCrossHw.valid).toBe(true);
    expect(normalCrossHw.tiles[2]).toMatchObject({
      terrainKind: 'overpass',
      isOverpass: true,
      unitCost: 10_000,
    });

    // 地面高速穿过普通路 -> overpass (2.5x)
    const groundHwCrossNormal = classifyRoadPath({
      tiles: snapToEightDirections(18, 8, 18, 12).tiles,
      grade: 'highway',
      elevated: false,
      terrain,
      existingRoads: occ,
    });
    expect(groundHwCrossNormal.valid).toBe(true);
    expect(groundHwCrossNormal.tiles[2]).toMatchObject({
      terrainKind: 'overpass',
      unitCost: 87_500,
    });

    // 高架高速穿过普通路 + 过河 -> 交叉格 elevated_over (1.0x)，河格 bridge (2.5x)
    const elevHw = classifyRoadPath({
      tiles: snapToEightDirections(20, 8, 20, 14).tiles,
      grade: 'highway',
      elevated: true,
      terrain,
      existingRoads: occ,
    });
    expect(elevHw.valid).toBe(true);
    expect(elevHw.tiles[2]).toMatchObject({
      terrainKind: 'elevated_over',
      isElevatedOver: true,
      unitCost: 85_000,
    });
    expect(elevHw.tiles[4]).toMatchObject({
      terrainKind: 'bridge',
      unitCost: 212_500,
    });
  });

  it('S2：高架高速跨坡地普通路必须保留 slope (1.5×) 而非覆盖为 elevated_over (1.0×)', () => {
    const terrain = createFlatTerrain();
    // 抬高 x >= 21, y in [18..25] 至高度 2，使 (20, 20) 为直坡
    for (let vy = 18; vy <= 25; vy++) {
      for (let vx = 21; vx <= 28; vx++) {
        setV(terrain, vx, vy, 2);
      }
    }
    const state = createCitySimState({ level: 8 });
    // 在坡地格 (20, 20) 已有地面普通路（东西向直行上坡）
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: snapToEightDirections(18, 20, 22, 20).tiles,
    });
    const occ = createRoadOccupancyFromState(state);

    // 高架高速南北向经过 (20, 20) 坡地普通路上方
    const elevOverSlope = classifyRoadPath({
      tiles: snapToEightDirections(20, 18, 20, 22).tiles,
      grade: 'highway',
      elevated: true,
      terrain,
      existingRoads: occ,
    });
    expect(elevOverSlope.valid).toBe(true);
    expect(elevOverSlope.tiles[2]).toMatchObject({
      terrainKind: 'slope',
      isElevatedOver: true,
      unitCost: 127_500, // 85,000 * 1.5
    });
  });

  it('C9：两笔普通路在坡地格首尾相接转向必须返回 TURN_ON_SLOPE，同向直行续接允许', () => {
    const terrain = createFlatTerrain();
    // 高台 x >= 21, y in [18..26]，使 (20, 22) 为东西向直坡
    for (let vy = 18; vy <= 26; vy++) {
      for (let vx = 21; vx <= 28; vx++) {
        setV(terrain, vx, vy, 2);
      }
    }
    const state = createCitySimState({ level: 2 });
    // 第一笔：从西向东画到坡地格 (20, 22) 停止
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(18, 22), tileIndexOf(19, 22), tileIndexOf(20, 22)],
    });
    const occ = createRoadOccupancyFromState(state);

    // 第二笔从坡地格 (20, 22) 向南拐弯 -> 必须拒绝 TURN_ON_SLOPE
    const turnStroke = classifyRoadPath({
      tiles: [tileIndexOf(20, 22), tileIndexOf(20, 23), tileIndexOf(20, 24)],
      grade: 'two_lane',
      elevated: false,
      terrain,
      existingRoads: occ,
    });
    expect(turnStroke.valid).toBe(false);
    expect(turnStroke.errorCodes).toContain('TURN_ON_SLOPE');

    // 第二笔从坡地格 (20, 22) 同向继续向东 -> 允许
    const straightStroke = classifyRoadPath({
      tiles: [tileIndexOf(20, 22), tileIndexOf(21, 22), tileIndexOf(22, 22)],
      grade: 'two_lane',
      elevated: false,
      terrain,
      existingRoads: occ,
    });
    expect(straightStroke.valid).toBe(true);
  });

  it('isSegmentCollinearWithPlanAtTile 准确判定普通路径、闭合规划路径与闭合既有路段的逐次局部共线关系', () => {
    const shared = tileIndexOf(10, 10);
    const segHorizontal = [tileIndexOf(8, 10), tileIndexOf(9, 10), shared];

    // 普通路径：共线续接为 true、正交拐弯为 false、未共享格为 false、单格路径/单格段为 true
    expect(
      isSegmentCollinearWithPlanAtTile(
        segHorizontal,
        [shared, tileIndexOf(11, 10), tileIndexOf(12, 10)],
        shared,
      ),
    ).toBe(true);
    expect(
      isSegmentCollinearWithPlanAtTile(
        segHorizontal,
        [shared, tileIndexOf(10, 11), tileIndexOf(10, 12)],
        shared,
      ),
    ).toBe(false);
    expect(
      isSegmentCollinearWithPlanAtTile(
        segHorizontal,
        [tileIndexOf(11, 10), tileIndexOf(12, 10)],
        shared,
      ),
    ).toBe(false);
    expect(isSegmentCollinearWithPlanAtTile([shared], [shared, tileIndexOf(10, 11)], shared)).toBe(
      true,
    );
    expect(isSegmentCollinearWithPlanAtTile(segHorizontal, [shared], shared)).toBe(true);

    // 闭合规划路径：正向首格水平、逆向末格水平均命中共线；双臂均非水平时返回 false
    const forwardSquare = buildSnappedPolyline([
      { x: 10, y: 10 },
      { x: 12, y: 10 },
      { x: 12, y: 12 },
      { x: 10, y: 12 },
      { x: 10, y: 10 },
    ]).tiles;
    const reverseSquare = buildSnappedPolyline([
      { x: 10, y: 10 },
      { x: 10, y: 12 },
      { x: 12, y: 12 },
      { x: 12, y: 10 },
      { x: 10, y: 10 },
    ]).tiles;
    const diagSquare = buildSnappedPolyline([
      { x: 10, y: 10 },
      { x: 11, y: 11 },
      { x: 10, y: 12 },
      { x: 9, y: 11 },
      { x: 10, y: 10 },
    ]).tiles;
    expect(isSegmentCollinearWithPlanAtTile(segHorizontal, forwardSquare, shared)).toBe(true);
    expect(isSegmentCollinearWithPlanAtTile(segHorizontal, reverseSquare, shared)).toBe(true);
    expect(isSegmentCollinearWithPlanAtTile(segHorizontal, diagSquare, shared)).toBe(false);

    // 闭合既有路段：首臂水平、尾臂垂直时分别独立判定，不把两臂混并导致 90° 拐角规划误判共线
    const closedSeg = forwardSquare;
    const rightAngleTurnPlan = [tileIndexOf(9, 10), shared, tileIndexOf(10, 9)];
    const straightHorizontalPlan = [tileIndexOf(9, 10), shared, tileIndexOf(11, 10)];
    const straightVerticalPlan = [tileIndexOf(10, 9), shared, tileIndexOf(10, 11)];
    expect(isSegmentCollinearWithPlanAtTile(closedSeg, rightAngleTurnPlan, shared)).toBe(false);
    expect(isSegmentCollinearWithPlanAtTile(closedSeg, straightHorizontalPlan, shared)).toBe(true);
    expect(isSegmentCollinearWithPlanAtTile(closedSeg, straightVerticalPlan, shared)).toBe(true);
  });
});
