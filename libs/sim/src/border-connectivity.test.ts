import { describe, expect, it } from 'vitest';
import {
  evaluateBorderPortMatch,
  evaluateSplitStrikes,
  findMainRoadComponents,
  findMainRoadComponentsFromState,
  isBorderUpgradeNotDemolish,
} from './border-connectivity';
import type {
  BorderBuildingInput,
  BorderFacilityInput,
  BorderRoadSegmentInput,
} from './border-connectivity';
import {
  addRoadSegment,
  createCitySimState,
  listRailSegments,
  listRoadSegments,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { tileIndexOf } from './terrain-view';

function resBuilding(
  anchorX: number,
  anchorY: number,
  residents: number,
  doorRoadId = 0,
  status: BorderBuildingInput['status'] = 'active',
): BorderBuildingInput {
  return {
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId,
    residentsByEdu: [residents, 0, 0, 0],
    status,
  };
}

function transportFac(
  id: number,
  subtype: string,
  rect: readonly [number, number, number, number],
  status: BorderFacilityInput['status'] = 'active',
): BorderFacilityInput {
  const [anchorX, anchorY, width, depth] = rect;
  return { id, kind: 'transport_facility', subtype, anchorX, anchorY, width, depth, status };
}

describe('border-connectivity: 主路网连通分量与人口主片判定', () => {
  it('按 8 方向邻接合并普通道路，排除 demolishing 与高速，准确处理 0 人口与并列主片', () => {
    const roadA: BorderRoadSegmentInput = {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10)],
      status: 'active',
    };
    const roadADiag: BorderRoadSegmentInput = {
      id: 2,
      grade: 'four_lane',
      elevated: false,
      tiles: [tileIndexOf(12, 11), tileIndexOf(13, 11)], // 与 (11,10) 斜向 8 邻接，属于同一片
      status: 'active',
    };
    const roadB: BorderRoadSegmentInput = {
      id: 3,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(50, 50), tileIndexOf(51, 50)],
      status: 'active',
    };
    const roadDemolishing: BorderRoadSegmentInput = {
      id: 4,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(90, 90)],
      status: 'demolishing',
    };
    const highway: BorderRoadSegmentInput = {
      id: 5,
      grade: 'highway',
      elevated: false,
      tiles: [tileIndexOf(11, 11), tileIndexOf(11, 12)],
      status: 'active',
    };

    // 全城 0 人口 → 所有非空普通路网片均为主片
    const zeroPop = findMainRoadComponents({
      roads: [roadA, roadADiag, roadB, roadDemolishing, highway],
      buildings: [],
    });
    expect(zeroPop.totalPopulation).toBe(0);
    expect(zeroPop.mainComponentIds.size).toBe(2);
    expect(zeroPop.componentByRoadId.get(1)).toBe(zeroPop.componentByRoadId.get(2));
    expect(zeroPop.componentByRoadId.has(4)).toBe(false);
    expect(zeroPop.componentByRoadId.has(5)).toBe(false);
    expect(zeroPop.mainComponentTiles).toHaveLength(6);

    // 并列主片（两片各 50 人）→ 两片都为主片
    const tied = findMainRoadComponents({
      roads: [roadA, roadADiag, roadB],
      buildings: [
        resBuilding(10, 8, 50, 1),
        resBuilding(50, 51, 50, 0), // doorRoadId=0 时按门口邻接路格识别
      ],
    });
    expect(tied.maxPopulation).toBe(50);
    expect(tied.mainComponentIds.size).toBe(2);

    // 单一主片（A 片 80 人 vs B 片 50 人）
    const singleMain = findMainRoadComponents({
      roads: [roadA, roadADiag, roadB],
      buildings: [resBuilding(10, 8, 80, 1), resBuilding(50, 51, 50, 3)],
    });
    const compA = singleMain.componentByRoadId.get(1);
    expect(singleMain.maxPopulation).toBe(80);
    expect(Array.from(singleMain.mainComponentIds)).toEqual([compA]);
    expect(singleMain.mainComponentTiles).toEqual([
      tileIndexOf(10, 10),
      tileIndexOf(11, 10),
      tileIndexOf(12, 11),
      tileIndexOf(13, 11),
    ]);
  });

  it('支持直接从 CitySimState 构造主片与接口连通判定', () => {
    const state = createCitySimState({ level: 7, money: 10_000_000 });
    addRoadSegment(state, {
      id: 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [tileIndexOf(20, 2), tileIndexOf(21, 2)],
      status: 'active',
    });
    upsertBuilding(state, {
      id: 10,
      type: 'residential',
      anchorX: 20,
      anchorY: 3,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'res_low',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [32, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 0,
    });
    upsertFacility(state, {
      id: 20,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 20,
      anchorY: 1,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });

    const comps = findMainRoadComponentsFromState(state);
    expect(comps.totalPopulation).toBe(32);
    const match = evaluateBorderPortMatch({
      roads: listRoadSegments(state),
      rails: listRailSegments(state),
      objects: Array.from(state.facilities.values()),
      buildings: Array.from(state.buildings.values()),
      mainRoadComponents: comps,
      ports: [
        {
          pairId: 'p1',
          edge: 'N',
          cell: 20,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
      ],
    });
    expect(match.ports[0]?.detectedHead).toBe('ramp');
    expect(match.ports[0]?.matched).toBe(true);
    expect(match.ports[0]?.matchReason).toBe('main_net');
  });
});

describe('border-connectivity: 高速/铁路接好判定、纯穿城走廊与跨层立交', () => {
  it('高速经匝道/立交连主片算接好，未建匝道或仅连小片不算直接连主片', () => {
    const res = evaluateBorderPortMatch({
      roads: [
        {
          id: 1,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(20, 10), tileIndexOf(21, 10)],
        },
        {
          id: 2,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(60, 10), tileIndexOf(61, 10)],
        },
        // N:20 地面高速 → 高架高速（端对端相接）→ 经匝道连主片
        {
          id: 3,
          grade: 'highway',
          elevated: false,
          tiles: [tileIndexOf(20, 0), tileIndexOf(20, 1), tileIndexOf(20, 2)],
        },
        {
          id: 4,
          grade: 'highway',
          elevated: true,
          tiles: [
            tileIndexOf(20, 3),
            tileIndexOf(20, 4),
            tileIndexOf(20, 5),
            tileIndexOf(20, 6),
            tileIndexOf(20, 7),
            tileIndexOf(20, 8),
          ],
        },
        // N:60 高速仅连小片普通路
        {
          id: 5,
          grade: 'highway',
          elevated: false,
          tiles: [tileIndexOf(60, 0), tileIndexOf(60, 1), tileIndexOf(60, 8)],
        },
        // N:90 高速无匝道，且被高架高速无立交跨越（不应连通！）
        {
          id: 6,
          grade: 'highway',
          elevated: false,
          tiles: [
            tileIndexOf(90, 0),
            tileIndexOf(90, 1),
            tileIndexOf(90, 2),
            tileIndexOf(90, 3),
            tileIndexOf(90, 4),
          ],
        },
        {
          id: 7,
          grade: 'highway',
          elevated: true,
          tiles: [
            tileIndexOf(88, 2),
            tileIndexOf(89, 2),
            tileIndexOf(90, 2),
            tileIndexOf(91, 2),
            tileIndexOf(92, 2),
          ],
        },
      ],
      rails: [],
      objects: [
        transportFac(10, 'ramp', [20, 9, 1, 1]),
        transportFac(11, 'ramp', [60, 9, 1, 1]),
        // 给高架高速 7 加一个连主片的匝道验证地面高速 6 不会无立交跳到高架 7
        transportFac(12, 'ramp', [92, 3, 1, 1]),
      ],
      buildings: [resBuilding(20, 11, 100, 1), resBuilding(60, 11, 20, 2)],
      ports: [
        {
          pairId: 'p_main',
          edge: 'N',
          cell: 20,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'p_small',
          edge: 'N',
          cell: 60,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'p_cross_no_ic',
          edge: 'N',
          cell: 90,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
      ],
    });

    expect(res.ports[0]?.matched).toBe(true);
    expect(res.ports[0]?.matchReason).toBe('main_net');
    expect(res.ports[1]?.matched).toBe(false);
    expect(res.ports[1]?.connectedNormalComponentIds).toHaveLength(1);
    expect(res.ports[2]?.matched).toBe(false);
  });

  it('立交桥把垂直跨越的地面高速与高架高速连成同一张网', () => {
    const res = evaluateBorderPortMatch({
      roads: [
        {
          id: 1,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(92, 4), tileIndexOf(93, 4)],
        },
        {
          id: 2,
          grade: 'highway',
          elevated: false,
          tiles: [
            tileIndexOf(90, 0),
            tileIndexOf(90, 1),
            tileIndexOf(90, 2),
            tileIndexOf(90, 3),
            tileIndexOf(90, 4),
          ],
        },
        {
          id: 3,
          grade: 'highway',
          elevated: true,
          tiles: [
            tileIndexOf(88, 2),
            tileIndexOf(89, 2),
            tileIndexOf(90, 2),
            tileIndexOf(91, 2),
            tileIndexOf(92, 2),
          ],
        },
      ],
      rails: [],
      objects: [
        transportFac(10, 'interchange', [89, 1, 3, 3]),
        transportFac(11, 'ramp', [92, 3, 1, 1]),
      ],
      buildings: [resBuilding(92, 5, 50, 1)],
      ports: [
        {
          pairId: 'p_ic',
          edge: 'N',
          cell: 90,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
      ],
    });
    expect(res.ports[0]?.matched).toBe(true);
    expect(res.ports[0]?.matchReason).toBe('main_net');
  });

  it('纯穿城走廊：两对侧已接好接口由干线直通均判接好；两孤立未接好接口绝不互相算接好', () => {
    const corrTiles = Array.from({ length: 256 }, (_, y) => tileIndexOf(50, y));
    const isoTiles = Array.from({ length: 256 }, (_, y) => tileIndexOf(100, y));
    const railCorrTiles = Array.from({ length: 256 }, (_, x) => tileIndexOf(x, 80));

    const res = evaluateBorderPortMatch({
      roads: [
        { id: 1, grade: 'highway', elevated: false, tiles: corrTiles },
        { id: 2, grade: 'highway', elevated: false, tiles: isoTiles },
      ],
      rails: [{ id: 3, tiles: railCorrTiles }],
      objects: [],
      buildings: [],
      ports: [
        // 有效高速穿城走廊（双方邻居都已接好）
        {
          pairId: 'hw_n',
          edge: 'N',
          cell: 50,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'hw_s',
          edge: 'S',
          cell: 50,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: true,
        },
        // 孤立双口（两边邻居均未接好，绝不能互相抬轿）
        {
          pairId: 'iso_n',
          edge: 'N',
          cell: 100,
          kind: 'highway',
          neighborHasHead: true,
          neighborMatched: false,
        },
        {
          pairId: 'iso_s',
          edge: 'S',
          cell: 100,
          kind: 'highway',
          neighborHasHead: false,
          neighborMatched: false,
        },
        // 单边已接好铁路走廊（W 侧邻居已接好，E 侧邻居未接好：E 可达 W，但 W 无法经未接好的 E 算穿城）
        {
          pairId: 'rail_w',
          edge: 'W',
          cell: 80,
          kind: 'rail',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'rail_e',
          edge: 'E',
          cell: 80,
          kind: 'rail',
          neighborHasHead: true,
          neighborMatched: false,
        },
      ],
    });

    expect(res.ports[0]).toMatchObject({
      matched: true,
      connectedViaCorridor: true,
      matchReason: 'through_corridor',
    });
    expect(res.ports[1]).toMatchObject({
      matched: true,
      connectedViaCorridor: true,
      matchReason: 'through_corridor',
    });
    expect(res.ports[2]).toMatchObject({
      matched: false,
      connectedViaCorridor: false,
      matchReason: 'none',
    });
    expect(res.ports[3]).toMatchObject({
      matched: false,
      connectedViaCorridor: false,
      matchReason: 'none',
    });
    // rail_w 只有邻居未接好的 rail_e，无法靠未接好的对侧算穿城；rail_e 连接到对侧已接好的 rail_w 可算穿城
    expect(res.ports[4]).toMatchObject({ matched: false, matchReason: 'none' });
    expect(res.ports[5]).toMatchObject({ matched: true, matchReason: 'through_corridor' });
  });

  it('铁路接口：经贴主路网货运站或边界旁直接放贴路 4×2 货运站均算接好，未贴路货运站不算', () => {
    const res = evaluateBorderPortMatch({
      roads: [
        {
          id: 1,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(20, 2), tileIndexOf(21, 2), tileIndexOf(22, 2)],
        },
        {
          id: 2,
          grade: 'two_lane',
          elevated: false,
          tiles: [tileIndexOf(60, 12), tileIndexOf(61, 12)],
        },
      ],
      rails: [
        { id: 10, tiles: Array.from({ length: 11 }, (_, y) => tileIndexOf(60, y)) },
        { id: 11, tiles: Array.from({ length: 11 }, (_, y) => tileIndexOf(100, y)) },
      ],
      objects: [
        // N:21 边界旁直接放 4×2 贴路货运站（无城内铁路段）
        transportFac(20, 'rail_freight_station', [20, 0, 4, 2]),
        // N:60 铁路线连到贴路货运站
        transportFac(21, 'rail_freight_station', [60, 10, 4, 2]),
        // N:100 铁路线连到未贴路货运站
        transportFac(22, 'rail_freight_station', [100, 10, 4, 2]),
      ],
      buildings: [resBuilding(20, 3, 50, 1), resBuilding(60, 13, 50, 2)],
      ports: [
        {
          pairId: 'r_border_station',
          edge: 'N',
          cell: 21,
          kind: 'rail',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'r_line_station',
          edge: 'N',
          cell: 60,
          kind: 'rail',
          neighborHasHead: true,
          neighborMatched: true,
        },
        {
          pairId: 'r_no_road_station',
          edge: 'N',
          cell: 100,
          kind: 'rail',
          neighborHasHead: true,
          neighborMatched: true,
        },
      ],
    });

    expect(res.ports[0]).toMatchObject({
      detectedHead: 'freight_station',
      matched: true,
      matchReason: 'main_net',
    });
    expect(res.ports[1]).toMatchObject({
      detectedHead: 'rail',
      matched: true,
      matchReason: 'main_net',
    });
    expect(res.ports[2]).toMatchObject({
      detectedHead: 'rail',
      matched: false,
      matchReason: 'none',
    });
  });

  it('升级不算拆：ramp→highway、freight_station→rail 与同类换级保持接好，降级或拆除返回 false', () => {
    expect(isBorderUpgradeNotDemolish('ramp', 'highway')).toBe(true);
    expect(isBorderUpgradeNotDemolish('freight_station', 'rail')).toBe(true);
    expect(isBorderUpgradeNotDemolish('highway', 'highway')).toBe(true);
    expect(isBorderUpgradeNotDemolish('rail', 'rail')).toBe(true);
    expect(isBorderUpgradeNotDemolish('ramp', 'ramp')).toBe(true);
    expect(isBorderUpgradeNotDemolish('freight_station', 'freight_station')).toBe(true);

    expect(isBorderUpgradeNotDemolish('highway', 'ramp')).toBe(false);
    expect(isBorderUpgradeNotDemolish('rail', 'freight_station')).toBe(false);
    expect(isBorderUpgradeNotDemolish('highway', 'none')).toBe(false);
    expect(isBorderUpgradeNotDemolish('none', 'highway')).toBe(false);
  });
});

describe('border-connectivity: 人口换片两连击（> 20% 连续两次）', () => {
  it('差距恰好 20% 不触发，严格超过 20% 第 1 次保真、第 2 次断开，期间回落清零，拆断立即断开', () => {
    // 120 vs 100 → 恰好 20%（不严格超过）→ 不扣 strike 且清零
    expect(
      evaluateSplitStrikes({
        prevMatched: true,
        prevSplitStrikes: 1,
        currentlyMatched: false,
        connectedNormalComponentIds: [1],
        componentPopulation: new Map([
          [1, 100],
          [2, 120],
        ]),
        maxPopulation: 120,
      }),
    ).toEqual({ matched: true, splitStrikes: 0, populationSplitDetected: false });

    // 121 vs 100 → 严格超过 20%：第 1 次仍 matched=true, strikes=1
    const strike1 = evaluateSplitStrikes({
      prevMatched: true,
      prevSplitStrikes: 0,
      currentlyMatched: false,
      connectedNormalComponentIds: [1],
      componentPopulation: new Map([
        [1, 100],
        [2, 121],
      ]),
      maxPopulation: 121,
    });
    expect(strike1).toEqual({ matched: true, splitStrikes: 1, populationSplitDetected: true });

    // 连续第 2 次 → matched=false, strikes=2
    const strike2 = evaluateSplitStrikes({
      prevMatched: strike1.matched,
      prevSplitStrikes: strike1.splitStrikes,
      currentlyMatched: false,
      connectedNormalComponentIds: [1],
      componentPopulation: new Map([
        [1, 100],
        [2, 121],
      ]),
      maxPopulation: 121,
    });
    expect(strike2).toEqual({ matched: false, splitStrikes: 2, populationSplitDetected: true });

    // 恢复连到主片 → 清零
    expect(
      evaluateSplitStrikes({
        prevMatched: true,
        prevSplitStrikes: 1,
        currentlyMatched: true,
        connectedNormalComponentIds: [2],
        componentPopulation: new Map([
          [1, 100],
          [2, 121],
        ]),
        maxPopulation: 121,
      }),
    ).toEqual({ matched: true, splitStrikes: 0, populationSplitDetected: false });

    // 直接物理拆断（connectedNormalComponentIds 为空）→ 立即 matched=false, strikes=0
    expect(
      evaluateSplitStrikes({
        prevMatched: true,
        prevSplitStrikes: 0,
        currentlyMatched: false,
        connectedNormalComponentIds: [],
        componentPopulation: new Map([[2, 121]]),
        maxPopulation: 121,
      }),
    ).toEqual({ matched: false, splitStrikes: 0, populationSplitDetected: false });

    // 原本就未接好 → 维持 false
    expect(
      evaluateSplitStrikes({
        prevMatched: false,
        prevSplitStrikes: 0,
        currentlyMatched: false,
        connectedNormalComponentIds: [1],
        componentPopulation: new Map([
          [1, 100],
          [2, 110],
        ]),
        maxPopulation: 110,
      }),
    ).toEqual({ matched: false, splitStrikes: 0, populationSplitDetected: false });
  });
});
