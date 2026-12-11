/**
 * 交通分配实测内核（对齐 sim-impl 第 5 节 + 100% 整数定点数确定性）。
 *
 * - 标准方案：16×16 = 256 交通小区，3 轮逐次平均法（768 次一到多 Dijkstra）。
 * - 退路 A：256 交通小区，2 轮逐次平均法（512 次 Dijkstra）。
 * - 退路 B：32×32 = 64 交通小区，3 轮逐次平均法（192 次 Dijkstra）。
 */

import { sha256Hex } from '@city-link/sim';
import type { FullCityFixture, RoadGraph } from './city-fixture';
import { ZONE_COUNT, ZONE_GRID } from './city-fixture';
import { IntPriorityQueue, round2, summarizeSamples } from './prng';
import type { SampleSummary } from './prng';

export interface TrafficAssignmentOutput {
  edgeLoad: Uint32Array;
  edgeTravelTime: Uint16Array;
  zoneTravelTime: Uint16Array;
  hash: string;
  totalMs: number;
  odBuildMs: number;
  dijkstraSummaryMs: SampleSummary;
  /** 分摊到 1 游戏日（24 现实分钟 @ 30fps = 43200 帧）的均摊每帧耗时。 */
  amortizedPerFrameMs: number;
  /** 单帧分片执行 1 个交通小区 Dijkstra 时的 P95 耗时（ms）。 */
  perZoneSliceP95Ms: number;
}

export interface TrafficBenchmarkReport {
  nodeCount: number;
  edgeCount: number;
  standard256x3: Omit<TrafficAssignmentOutput, 'edgeLoad' | 'edgeTravelTime' | 'zoneTravelTime'>;
  fallback256x2: { totalMs: number; hash: string };
  fallback64x3: { totalMs: number; hash: string };
  /** 仅用于存档与下游离线验证。 */
  standardEdgeLoad: Uint32Array;
  standardZoneTravelTime: Uint16Array;
}

/** 汇总 256×256 整数 OD 出行表（上下班 + 购物 + 货运 + 过境）。 */
export function buildOdMatrix(fixture: FullCityFixture): Int32Array {
  const od = new Int32Array(ZONE_COUNT * ZONE_COUNT);
  const { assignments, buildings } = fixture;
  const count = assignments.count;

  for (let i = 0; i < count; i++) {
    const r = assignments.resIndex[i]!;
    const b = assignments.bizIndex[i]!;
    const oz = buildings.zoneId[r]!;
    const dz = buildings.zoneId[b]!;
    const workers = assignments.workers[i]!;
    const carPermille = 1000 - assignments.transitPermille[i]!;
    // 往返两趟标准车次
    const trips = Math.floor((workers * carPermille * 2) / 1000);
    if (trips > 0) {
      od[oz * ZONE_COUNT + dz] = od[oz * ZONE_COUNT + dz]! + trips;
      od[dz * ZONE_COUNT + oz] = od[dz * ZONE_COUNT + oz]! + trips;
    }
  }

  // 叠加本城出货与跨区过境货（确定性固定流）
  for (let z = 0; z < ZONE_COUNT; z++) {
    const gateway = ((z * 17 + 5) & 15) * ZONE_GRID + ((z * 13 + 7) & 15);
    od[z * ZONE_COUNT + gateway] = od[z * ZONE_COUNT + gateway]! + 18;
  }

  return od;
}

/** 纯整数更新路段通行时间：t = freeFlow * (1 + clamp(load/cap, 0..4)^2 * 0.25) + 路口延误。 */
function updateTravelTimes(
  graph: RoadGraph,
  edgeLoad: Uint32Array,
  edgeTime: Uint16Array,
): void {
  const n = graph.edgeCount;
  const freeFlow = graph.freeFlowTime;
  const cap = graph.capacity;
  const intCap = graph.intersectionCap;

  for (let e = 0; e < n; e++) {
    const load = edgeLoad[e]!;
    const c = cap[e]!;
    // ratioQ8 = min(1024, floor(load * 256 / c))，对应 0..4.0 倍饱和度
    const ratioQ8 = load === 0 ? 0 : Math.min(1024, Math.floor((load * 256) / c));
    // 拥堵倍率（Q16）= 65536 + (ratioQ8 * ratioQ8) / 4 → 最大 5.0 倍
    const factorQ16 = 65_536 + ((ratioQ8 * ratioQ8) >> 2);
    const segTime = Math.floor((freeFlow[e]! * factorQ16) / 65_536);
    // 路口延误（十分之一秒）
    const intRatioQ8 = load === 0 ? 0 : Math.min(768, Math.floor((load * 256) / intCap[e]!));
    const intDelay = (intRatioQ8 * intRatioQ8) >> 12;
    const total = segTime + intDelay;
    edgeTime[e] = total > 65_535 ? 65_535 : total;
  }
}

/** 对给定路网执行整数逐次平均法交通分配。 */
export function runTrafficAssignment(
  graph: RoadGraph,
  odMatrix: Int32Array,
  zones: Uint16Array,
  rounds: number,
  nowMs: () => number,
): TrafficAssignmentOutput {
  const tStart = nowMs();
  const nodeCount = graph.nodeCount;
  const edgeCount = graph.edgeCount;
  const zoneCount = zones.length;
  const head = graph.head;
  const to = graph.to;

  const edgeLoad = new Uint32Array(edgeCount);
  const roundLoad = new Uint32Array(edgeCount);
  const edgeTime = new Uint16Array(graph.freeFlowTime);
  const zoneTravelTime = new Uint16Array(ZONE_COUNT * ZONE_COUNT);

  const dist = new Int32Array(nodeCount);
  const parentEdge = new Int32Array(nodeCount);
  const parentNode = new Int32Array(nodeCount);
  const pq = new IntPriorityQueue(edgeCount * 2 + nodeCount);
  const dijkstraSamples: number[] = [];

  const INF = 0x3fffffff;

  for (let round = 0; round < rounds; round++) {
    roundLoad.fill(0);

    for (let zi = 0; zi < zoneCount; zi++) {
      const originZone = zones[zi]!;
      const srcNode = graph.zoneCenterNode[originZone]!;
      const t0 = nowMs();

      dist.fill(INF);
      parentEdge.fill(-1);
      parentNode.fill(-1);
      pq.clear();
      dist[srcNode] = 0;
      pq.push(0, srcNode);

      while (pq.size > 0) {
        const u = pq.popNode();
        const du = dist[u]!;
        const start = head[u]!;
        const end = head[u + 1]!;
        for (let e = start; e < end; e++) {
          const v = to[e]!;
          const nd = du + edgeTime[e]!;
          if (nd < dist[v]!) {
            dist[v] = nd;
            parentNode[v] = u;
            parentEdge[v] = e;
            pq.push(nd, v);
          }
        }
      }

      // 将该出发小区到全部到达小区的车流沿最短路树累加
      const rowBase = originZone * ZONE_COUNT;
      for (let dz = 0; dz < ZONE_COUNT; dz++) {
        const dstNode = graph.zoneCenterNode[dz]!;
        const dTime = dist[dstNode]!;
        if (round === rounds - 1) {
          zoneTravelTime[rowBase + dz] = dTime >= INF ? 65_535 : Math.min(65_535, dTime);
        }
        const trips = odMatrix[rowBase + dz]!;
        if (trips <= 0 || dTime >= INF || originZone === dz) continue;
        let cur = dstNode;
        let guard = 0;
        while (cur !== srcNode && cur >= 0 && guard++ < 512) {
          const pe = parentEdge[cur]!;
          if (pe < 0) break;
          roundLoad[pe] = roundLoad[pe]! + trips;
          cur = parentNode[cur]!;
        }
      }

      dijkstraSamples.push(nowMs() - t0);
    }

    // 逐次平均法（MSA）整数融合：第 k 轮权重 1/(k+1)
    const inv = round + 1;
    if (round === 0) {
      edgeLoad.set(roundLoad);
    } else {
      for (let e = 0; e < edgeCount; e++) {
        const prev = edgeLoad[e]!;
        const curr = roundLoad[e]!;
        edgeLoad[e] = Math.floor((prev * round + curr) / inv);
      }
    }
    updateTravelTimes(graph, edgeLoad, edgeTime);
  }

  const totalMs = round2(nowMs() - tStart);

  // 对最终边负荷和小区时间表计算确定性 SHA-256
  const hashBuf = new Uint8Array(edgeLoad.byteLength + zoneTravelTime.byteLength);
  const dv = new DataView(hashBuf.buffer);
  let off = 0;
  for (let i = 0; i < edgeLoad.length; i++) {
    dv.setUint32(off, edgeLoad[i]!, true);
    off += 4;
  }
  for (let i = 0; i < zoneTravelTime.length; i++) {
    dv.setUint16(off, zoneTravelTime[i]!, true);
    off += 2;
  }
  const hash = sha256Hex(hashBuf);
  const dijkstraSummaryMs = summarizeSamples(dijkstraSamples);

  return {
    edgeLoad,
    edgeTravelTime: edgeTime,
    zoneTravelTime,
    hash,
    totalMs,
    odBuildMs: 0,
    dijkstraSummaryMs,
    amortizedPerFrameMs: round2(totalMs / (24 * 60 * 30)),
    perZoneSliceP95Ms: dijkstraSummaryMs.p95,
  };
}

/** 运行标准 256×3 及两个退路档位（256×2、64×3）的交通分配实测。 */
export function benchmarkTraffic(
  fixture: FullCityFixture,
  nowMs: () => number,
): TrafficBenchmarkReport {
  const tOd0 = nowMs();
  const od = buildOdMatrix(fixture);
  const odBuildMs = round2(nowMs() - tOd0);

  const allZones = new Uint16Array(ZONE_COUNT);
  for (let i = 0; i < ZONE_COUNT; i++) allZones[i] = i;

  // 退路 B：32×32 = 64 个大区（合并 2×2 小区车流）
  const zones64 = new Uint16Array(64);
  const od64 = new Int32Array(ZONE_COUNT * ZONE_COUNT);
  let idx64 = 0;
  for (let zy = 0; zy < ZONE_GRID; zy += 2) {
    for (let zx = 0; zx < ZONE_GRID; zx += 2) {
      zones64[idx64++] = zy * ZONE_GRID + zx;
    }
  }
  for (let oz = 0; oz < ZONE_COUNT; oz++) {
    const ozy = (oz >> 4) & ~1;
    const ozx = (oz & 15) & ~1;
    const mappedOz = ozy * ZONE_GRID + ozx;
    const rowBase = oz * ZONE_COUNT;
    const mappedBase = mappedOz * ZONE_COUNT;
    for (let dz = 0; dz < ZONE_COUNT; dz++) {
      const v = od[rowBase + dz]!;
      if (v === 0) continue;
      const dzy = (dz >> 4) & ~1;
      const dzx = (dz & 15) & ~1;
      const mappedDz = dzy * ZONE_GRID + dzx;
      od64[mappedBase + mappedDz] = od64[mappedBase + mappedDz]! + v;
    }
  }

  const std = runTrafficAssignment(fixture.roadGraph, od, allZones, 3, nowMs);
  std.odBuildMs = odBuildMs;

  const fb2 = runTrafficAssignment(fixture.roadGraph, od, allZones, 2, nowMs);
  const fb64 = runTrafficAssignment(fixture.roadGraph, od64, zones64, 3, nowMs);

  return {
    nodeCount: fixture.roadGraph.nodeCount,
    edgeCount: fixture.roadGraph.edgeCount,
    standard256x3: {
      hash: std.hash,
      totalMs: std.totalMs,
      odBuildMs: std.odBuildMs,
      dijkstraSummaryMs: std.dijkstraSummaryMs,
      amortizedPerFrameMs: std.amortizedPerFrameMs,
      perZoneSliceP95Ms: std.perZoneSliceP95Ms,
    },
    fallback256x2: { totalMs: fb2.totalMs, hash: fb2.hash },
    fallback64x3: { totalMs: fb64.totalMs, hash: fb64.hash },
    standardEdgeLoad: std.edgeLoad,
    standardZoneTravelTime: std.zoneTravelTime,
  };
}
