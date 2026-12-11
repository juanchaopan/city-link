import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import { rebuildRoadGridAndGraph } from './road-graph';
import {
  addRoadSegment,
  createCitySimState,
  getIntersectionAtTile,
  ROAD_NODE_KIND,
  setIntersectionOverride,
  SIM_MAP_SIZE,
  upsertFacility,
} from './sim-state';

function tile(x: number, y: number): number {
  return y * SIM_MAP_SIZE + x;
}

function lineTiles(x0: number, y0: number, dx: number, dy: number, steps: number): number[] {
  const out: number[] = [];
  for (let i = 0; i <= steps; i++) {
    out.push(tile(x0 + dx * i, y0 + dy * i));
  }
  return out;
}

function expectSymmetricCsr(graph: ReturnType<typeof rebuildRoadGridAndGraph>): void {
  for (let e = 0; e < graph.edgeCount; e++) {
    const u = graph.edgeFrom[e] ?? 0;
    const v = graph.edgeTo[e] ?? 0;
    const uNeighbors = Array.from(
      graph.adjNeighborNode.subarray(graph.adjOffset[u] ?? 0, graph.adjOffset[u + 1] ?? 0),
    );
    const vNeighbors = Array.from(
      graph.adjNeighborNode.subarray(graph.adjOffset[v] ?? 0, graph.adjOffset[v + 1] ?? 0),
    );
    expect(uNeighbors).toContain(v);
    expect(vNeighbors).toContain(u);
  }
}

describe('road-graph', () => {
  it('空城重建输出空路网图并清空脏标记', () => {
    const state = createCitySimState();
    state.roadGraphDirty = true;
    const graph = rebuildRoadGridAndGraph(state);

    expect(state.roadGraphDirty).toBe(false);
    expect(graph.nodeCount).toBe(0);
    expect(graph.edgeCount).toBe(0);
    expect(graph.componentCount).toBe(0);
    expect(graph.adjOffset).toEqual(new Uint32Array([0]));
  });

  it('自动识别 4 腿红绿灯路口与 5 腿环岛，支持用户覆写且精确计算 CSR 与容量', () => {
    const state = createCitySimState();
    // 十字路口中心 (10, 10)
    const ew = addRoadSegment(state, {
      grade: 'four_lane',
      elevated: false,
      tiles: lineTiles(8, 10, 1, 0, 4), // (8,10)..(12,10)
    });
    const ns = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: lineTiles(10, 8, 0, 1, 4), // (10,8)..(10,12)
    });

    const g1 = rebuildRoadGridAndGraph(state);
    const center = tile(10, 10);
    const inter1 = getIntersectionAtTile(state, center);
    expect(inter1).toMatchObject({
      kind: 'signal',
      userOverride: false,
      legCount: 4,
      capacityPcu: BALANCE_CONFIG_V1.traffic.intersections.fourLaneSignal.baseCapacityPcu,
    });
    expect(state.intersectionGrid[center]).toBe(inter1?.id);

    // 4 个端点 + 1 个中心路口 = 5 节点，4 条边，同一连通分量
    expect(g1.nodeCount).toBe(5);
    expect(g1.edgeCount).toBe(4);
    expect(g1.componentCount).toBe(1);
    expect(g1.segmentComponent.get(ew)).toBe(0);
    expect(g1.segmentComponent.get(ns)).toBe(0);

    expectSymmetricCsr(g1);

    // 接入第 5 条 45° 斜腿 -> 默认变为环岛
    addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: lineTiles(10, 10, 1, 1, 3),
    });
    rebuildRoadGridAndGraph(state);
    expect(getIntersectionAtTile(state, center)).toMatchObject({
      legCount: 5,
      kind: 'roundabout',
      capacityPcu: BALANCE_CONFIG_V1.traffic.intersections.roundabout.baseCapacityPcu,
    });

    // 用户覆写回红绿灯
    setIntersectionOverride(state, center, 'signal');
    rebuildRoadGridAndGraph(state);
    expect(getIntersectionAtTile(state, center)).toMatchObject({
      kind: 'signal',
      userOverride: true,
    });
  });

  it('地面/高架高速与普通路交叉不平交，经匝道或立交设施后合入同一连通分量', () => {
    const state = createCitySimState();
    const normalId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: lineTiles(5, 10, 1, 0, 10), // y=10, x=5..15
    });
    const groundHwId = addRoadSegment(state, {
      grade: 'highway',
      elevated: false,
      tiles: lineTiles(10, 5, 0, 1, 10), // x=10, y=5..15（在 (10,10) 跨线不平交）
    });
    const elevatedHwId = addRoadSegment(state, {
      grade: 'highway',
      elevated: true,
      tiles: lineTiles(15, 5, 0, 1, 10), // x=15, y=5..15（高架从普通路上方穿过）
    });
    const buildingRoadId = addRoadSegment(state, {
      grade: 'two_lane',
      elevated: false,
      tiles: lineTiles(30, 30, 1, 0, 4),
      status: 'constructing',
    });

    const g1 = rebuildRoadGridAndGraph(state);
    // 三条运行中道路互不平交，分为 3 个独立连通分量；在建路段不进通车路网图
    expect(g1.componentCount).toBe(3);
    expect(g1.segmentComponent.get(normalId)).not.toBe(g1.segmentComponent.get(groundHwId));
    expect(g1.segmentComponent.get(normalId)).not.toBe(g1.segmentComponent.get(elevatedHwId));
    expect(g1.segmentComponent.has(buildingRoadId)).toBe(false);
    expect(state.groundRoadGrid[tile(30, 30)]).toBe(buildingRoadId);
    expect(state.elevatedRoadGrid[tile(15, 10)]).toBe(elevatedHwId);
    expect(getIntersectionAtTile(state, tile(10, 10))).toBeUndefined();

    // 在 (10,10) 处建一座运行中匝道桥接普通路与地面高速
    upsertFacility(state, {
      id: 100,
      kind: 'transport_facility',
      subtype: 'ramp',
      level: 1,
      anchorX: 10,
      anchorY: 10,
      width: 1,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 30_000,
    });
    const g2 = rebuildRoadGridAndGraph(state);
    expect(g2.componentCount).toBe(2);
    expect(g2.segmentComponent.get(normalId)).toBe(g2.segmentComponent.get(groundHwId));
    expect(Array.from(g2.nodeKind)).toContain(ROAD_NODE_KIND.RAMP_JUNCTION);

    // 再建一座立交桥接两条高速（跨越 x=10..15 在 y=6）
    upsertFacility(state, {
      id: 101,
      kind: 'transport_facility',
      subtype: 'interchange',
      level: 1,
      anchorX: 10,
      anchorY: 6,
      width: 6,
      depth: 1,
      status: 'active',
      startedAt: 0,
      finishAt: 1_800_000,
    });
    const g3 = rebuildRoadGridAndGraph(state);
    expect(g3.componentCount).toBe(1);
    expect(g3.segmentComponent.get(normalId)).toBe(g3.segmentComponent.get(elevatedHwId));
    expect(Array.from(g3.nodeKind)).toContain(ROAD_NODE_KIND.INTERCHANGE);
  });

  it('256×256 含数千路段与路口的大路网全量重建耗时低于 10 ms', () => {
    const state = createCitySimState();
    // 构造 40×40 棋盘网格（步长 6 格）：40*39*2 = 3,120 条路段，1,600 个交叉点
    const gridN = 40;
    const step = 6;
    for (let gy = 0; gy < gridN; gy++) {
      for (let gx = 0; gx < gridN - 1; gx++) {
        addRoadSegment(state, {
          grade: gy % 4 === 0 ? 'four_lane' : 'two_lane',
          elevated: false,
          tiles: lineTiles(gx * step + 4, gy * step + 4, 1, 0, step),
        });
      }
    }
    for (let gx = 0; gx < gridN; gx++) {
      for (let gy = 0; gy < gridN - 1; gy++) {
        addRoadSegment(state, {
          grade: gx % 4 === 0 ? 'four_lane' : 'two_lane',
          elevated: false,
          tiles: lineTiles(gx * step + 4, gy * step + 4, 0, 1, step),
        });
      }
    }

    expect(state.roads.count).toBe(3_120);

    // 预热 JIT 后连续测量 5 次取中位数，避免并发测试线程抢占引入偶发抖动
    let warmup = rebuildRoadGridAndGraph(state);
    for (let i = 0; i < 2; i++) {
      warmup = rebuildRoadGridAndGraph(state);
    }
    expect(warmup.nodeCount).toBe(1_600);
    expect(warmup.edgeCount).toBe(3_120);
    expect(warmup.componentCount).toBe(1);
    expect(state.intersections.count).toBe(1_596); // 4 个角点仅 2 条腿

    const samples: number[] = [];
    for (let i = 0; i < 5; i++) {
      const startMs = Date.now();
      rebuildRoadGridAndGraph(state);
      samples.push(Date.now() - startMs);
    }
    samples.sort((a, b) => a - b);
    expect(samples[2] ?? 999).toBeLessThan(10);
  });
});
