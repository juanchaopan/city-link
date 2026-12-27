/**
 * 穿城最短路基础代价（服务端）与穿城拥堵系数（客户端）单元测试。
 */

import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { rebuildRoadGridAndGraph } from './road-graph';
import { addRoadSegment, createCitySimState, upsertFacility } from './sim-state';
import { tileIndexOf } from './terrain-view';
import {
  computeClientThroughRouteCongestion,
  computeVerifiedThroughRoutes,
  formatBorderPortKey,
} from './through-routes';
import { getTrafficNetwork } from './traffic-network';

function horizontalTiles(x0: number, x1: number, y: number): number[] {
  const out: number[] = [];
  for (let x = x0; x <= x1; x++) out.push(tileIndexOf(x, y));
  return out;
}

describe('through-routes（服务端穿城基础代价 + 客户端拥堵系数）', () => {
  it('256 格全高速基础代价严格为 10,000 bps，全程高速明显低于下匝道走地面路', () => {
    const hwAll = horizontalTiles(0, 255, 100);
    const fullHighway = computeVerifiedThroughRoutes(
      {
        roads: [{ id: 1, grade: 'highway', elevated: false, tiles: hwAll }],
        rails: [],
        objects: [],
        buildings: [],
      },
      [
        { pairId: 'p_west', edge: 'W', cell: 100, kind: 'highway' },
        { pairId: 'p_east', edge: 'E', cell: 100, kind: 'highway' },
      ],
    );
    expect(fullHighway.routes).toEqual([
      {
        fromPairId: 'p_east',
        fromKind: 'highway',
        toPairId: 'p_west',
        toKind: 'highway',
        baseCostBps: 10_000,
      },
    ]);
    // 纯穿城走廊未连普通主路网，connectedPortKeys 应为空
    expect(fullHighway.connectedPortKeys).toEqual([]);

    const computeDetour = (surfaceGrade: 'four_lane' | 'two_lane') =>
      computeVerifiedThroughRoutes(
        {
          roads: [
            { id: 1, grade: 'highway', elevated: false, tiles: horizontalTiles(0, 20, 100) },
            { id: 2, grade: surfaceGrade, elevated: false, tiles: horizontalTiles(20, 235, 101) },
            { id: 3, grade: 'highway', elevated: false, tiles: horizontalTiles(235, 255, 100) },
          ],
          rails: [],
          objects: [
            {
              id: 10,
              kind: 'transport_facility',
              subtype: 'ramp',
              anchorX: 20,
              anchorY: 100,
              width: 1,
              depth: 1,
              status: 'active',
            },
            {
              id: 11,
              kind: 'transport_facility',
              subtype: 'ramp',
              anchorX: 235,
              anchorY: 100,
              width: 1,
              depth: 1,
              status: 'active',
            },
          ],
          buildings: [],
        },
        [
          { pairId: 'p_west', edge: 'W', cell: 100, kind: 'highway' },
          { pairId: 'p_east', edge: 'E', cell: 100, kind: 'highway' },
        ],
      );

    // 对比：中间下匝道走四车道与两车道
    const detourFour = computeDetour('four_lane');
    const detourTwo = computeDetour('two_lane');
    const hwCost = fullHighway.routes[0]?.baseCostBps ?? 0;
    const fourCost = detourFour.routes[0]?.baseCostBps ?? 0;
    const twoCost = detourTwo.routes[0]?.baseCostBps ?? 0;
    expect(hwCost).toBeLessThan(fourCost);
    expect(fourCost).toBeLessThan(twoCost);
    expect(detourFour.connectedPortKeys).toEqual([
      formatBorderPortKey('p_east', 'highway'),
      formatBorderPortKey('p_west', 'highway'),
    ]);
  });

  it('严格隔离公路网与铁路网（铁路进、公路出永不连通），同铁路网连通固定 10,000 bps', () => {
    const res = computeVerifiedThroughRoutes(
      {
        roads: [
          { id: 1, grade: 'highway', elevated: false, tiles: horizontalTiles(128, 255, 80) },
          { id: 2, grade: 'four_lane', elevated: false, tiles: horizontalTiles(120, 132, 81) },
        ],
        rails: [
          { id: 3, tiles: horizontalTiles(0, 128, 80) },
          { id: 4, tiles: horizontalTiles(0, 255, 120) },
        ],
        objects: [
          {
            id: 20,
            kind: 'transport_facility',
            subtype: 'rail_freight_station',
            anchorX: 124,
            anchorY: 80,
            width: 4,
            depth: 2,
            status: 'active',
          },
          {
            id: 21,
            kind: 'transport_facility',
            subtype: 'ramp',
            anchorX: 128,
            anchorY: 80,
            width: 1,
            depth: 1,
            status: 'active',
          },
        ],
        buildings: [],
      },
      [
        { pairId: 'rl_w_top', edge: 'W', cell: 80, kind: 'rail' },
        { pairId: 'hw_e_top', edge: 'E', cell: 80, kind: 'highway' },
        { pairId: 'rl_w_bot', edge: 'W', cell: 120, kind: 'rail' },
        { pairId: 'rl_e_bot', edge: 'E', cell: 120, kind: 'rail' },
      ],
    );
    // 只有底部同铁路网 (rl_w_bot <-> rl_e_bot) 连通，顶部铁路进公路出绝不连通
    expect(res.routes).toEqual([
      {
        fromPairId: 'rl_e_bot',
        fromKind: 'rail',
        toPairId: 'rl_w_bot',
        toKind: 'rail',
        baseCostBps: 10_000,
      },
    ]);
  });

  it('客户端穿城拥堵系数无负荷为 1000，重度拥堵高于 1000 并夹紧在 [1000, 5000]', () => {
    const state = createCitySimState({ level: 8 });
    addRoadSegment(state, {
      id: 1,
      grade: 'highway',
      elevated: false,
      tiles: horizontalTiles(0, 255, 60),
      status: 'active',
    });
    upsertFacility(state, {
      id: 2,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 100,
      anchorY: 60,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 0,
    });
    rebuildRoadGridAndGraph(state, BALANCE_CONFIG_V1);

    const ports = [
      { pairId: 'hw_w', edge: 'W' as const, cell: 60, kind: 'highway' as const },
      { pairId: 'hw_e', edge: 'E' as const, cell: 60, kind: 'highway' as const },
      { pairId: 'rl_w', edge: 'W' as const, cell: 90, kind: 'rail' as const },
    ];
    const free = computeClientThroughRouteCongestion(state, ports, BALANCE_CONFIG_V1);
    expect(free).toEqual([
      {
        fromPairId: 'hw_e',
        fromKind: 'highway',
        toPairId: 'hw_w',
        toKind: 'highway',
        factorMilli: 1_000,
      },
    ]);

    // 注入重度负荷验证拥堵系数上升并封顶 5000
    const network = getTrafficNetwork(state, BALANCE_CONFIG_V1);
    const forward = new Uint32Array(network.linkCount).fill(20_000);
    const backward = new Uint32Array(network.linkCount).fill(20_000);
    state.traffic.published = {
      ...state.traffic.published,
      loads: { keys: network.keys, forward, backward },
    };
    const congested = computeClientThroughRouteCongestion(state, ports, BALANCE_CONFIG_V1);
    expect(congested).toHaveLength(1);
    expect(congested[0]?.factorMilli).toBeGreaterThan(2_000);
    expect(congested[0]?.factorMilli).toBeLessThanOrEqual(5_000);
  });
});
