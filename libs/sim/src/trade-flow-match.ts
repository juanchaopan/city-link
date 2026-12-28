/**
 * 一般二分图（含不可达异城对）的本地区无自售公平最大流与最小费用匹配引擎。
 *
 * 严格纯整数确定性运算，无浮点函数、无 Math.random、无 Date；
 * 仅对 `findBestRegionalPath(ctx, seller, buyer)` 真实存在的异城边建边，
 * 确保任意不可达城市对绝不虚卖，且所有可达卖家按最大最小公平比例分配可达需求。
 */

import { mulDivFloor } from './fixed-math';
import { findBestRegionalPath } from './trade-routing';
import type { FreightRoutingContext } from './trade-routing';

const FLOW_INF = 0x3fff_ffff;
const COST_INF = 0x3fff_ffff;

/** 本地区可达图上的单笔真实货流。 */
export interface MatchedRegionalFlow {
  readonly sellerIdx: number;
  readonly buyerIdx: number;
  readonly units: number;
}

/** 分量内异城可达性与最低运费矩阵。 */
export interface RegionalReachabilityMatrix {
  readonly reachable: readonly (readonly boolean[])[];
  readonly cost: readonly (readonly number[])[];
  readonly hasUnreachablePair: boolean;
}

interface FlowEdge {
  readonly to: number;
  readonly rev: number;
  cap: number;
  readonly cost: number;
}

function fillSellerReachabilityRow(
  sellerIdx: number,
  compIds: readonly string[],
  ctx: FreightRoutingContext,
  rRow: boolean[],
  cRow: number[],
): boolean {
  const sId = compIds[sellerIdx] ?? '';
  let hasUnreachable = false;
  for (let j = 0; j < compIds.length; j++) {
    if (j === sellerIdx) continue;
    const path = findBestRegionalPath(ctx, sId, compIds[j] ?? '');
    if (path) {
      rRow[j] = true;
      cRow[j] = path.totalCostBps;
    } else {
      hasUnreachable = true;
    }
  }
  return hasUnreachable;
}

/** 预计算分量内所有异城对的真实可达性与最低单位运费。 */
export function buildRegionalReachabilityMatrix(
  compIds: readonly string[],
  ctx: FreightRoutingContext,
): RegionalReachabilityMatrix {
  const n = compIds.length;
  const reachable: boolean[][] = Array.from({ length: n }, () => new Array<boolean>(n).fill(false));
  const cost: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(COST_INF));
  let hasUnreachablePair = false;
  for (let i = 0; i < n; i++) {
    const rRow = reachable[i];
    const cRow = cost[i];
    if (rRow && cRow && fillSellerReachabilityRow(i, compIds, ctx, rRow, cRow)) {
      hasUnreachablePair = true;
    }
  }
  return { reachable, cost, hasUnreachablePair };
}

function addFlowEdge(
  adj: FlowEdge[][],
  from: number,
  to: number,
  cap: number,
  cost: number,
): number {
  const fromList = adj[from];
  const toList = adj[to];
  if (!fromList || !toList) return -1;
  const idx = fromList.length;
  const revIdx = toList.length;
  fromList.push({ to, rev: revIdx, cap, cost });
  toList.push({ to: from, rev: idx, cap: 0, cost: -cost });
  return idx;
}

function buildMaxFlowNetwork(
  capS: readonly number[],
  dem: readonly number[],
  reachable: readonly (readonly boolean[])[],
): { readonly adj: FlowEdge[][]; readonly srcEdgeIdx: number[]; readonly snk: number } {
  const n = capS.length;
  const snk = 2 * n + 1;
  const adj: FlowEdge[][] = Array.from({ length: snk + 1 }, () => []);
  const srcEdgeIdx: number[] = new Array<number>(n).fill(-1);
  for (let i = 0; i < n; i++) {
    srcEdgeIdx[i] = addFlowEdge(adj, 0, i + 1, capS[i] ?? 0, 0);
  }
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) {
      if (reachable[i]?.[j]) addFlowEdge(adj, i + 1, n + 1 + j, FLOW_INF, 0);
    }
  }
  for (let j = 0; j < n; j++) {
    const d = dem[j] ?? 0;
    if (d > 0) addFlowEdge(adj, n + 1 + j, snk, d, 0);
  }
  return { adj, srcEdgeIdx, snk };
}

interface AugmentPathTrace {
  readonly src: number;
  readonly snk: number;
  readonly parentNode: Int32Array;
  readonly parentEdge: Int32Array;
}

function enqueueReachableNeighbors(
  adj: FlowEdge[][],
  u: number,
  trace: Pick<AugmentPathTrace, 'parentNode' | 'parentEdge'>,
  queue: number[],
): void {
  const edges = adj[u] ?? [];
  for (let ei = 0; ei < edges.length; ei++) {
    const e = edges[ei];
    if (!e || e.cap <= 0 || (trace.parentNode[e.to] ?? -1) >= 0) continue;
    trace.parentNode[e.to] = u;
    trace.parentEdge[e.to] = ei;
    queue.push(e.to);
  }
}

function augmentShortestPath(adj: FlowEdge[][], src: number, snk: number, limit: number): number {
  const vCount = adj.length;
  const parentNode = new Int32Array(vCount).fill(-1);
  const parentEdge = new Int32Array(vCount).fill(-1);
  const queue: number[] = [src];
  parentNode[src] = src;
  let head = 0;
  while (head < queue.length && (parentNode[snk] ?? -1) < 0) {
    enqueueReachableNeighbors(adj, queue[head++] ?? 0, { parentNode, parentEdge }, queue);
  }
  if ((parentNode[snk] ?? -1) < 0) return 0;
  return pushAugmentedFlow(adj, { src, snk, parentNode, parentEdge }, limit);
}

function findPathBottleneck(adj: FlowEdge[][], trace: AugmentPathTrace, limit: number): number {
  let flow = limit;
  let v = trace.snk;
  while (v !== trace.src) {
    const u = trace.parentNode[v] ?? trace.src;
    const e = adj[u]?.[trace.parentEdge[v] ?? 0];
    if (e && e.cap < flow) flow = e.cap;
    v = u;
  }
  return flow;
}

function pushAugmentedFlow(adj: FlowEdge[][], trace: AugmentPathTrace, limit: number): number {
  const flow = findPathBottleneck(adj, trace, limit);
  let v = trace.snk;
  while (v !== trace.src) {
    const u = trace.parentNode[v] ?? trace.src;
    const e = adj[u]?.[trace.parentEdge[v] ?? 0];
    const rev = e ? adj[v]?.[e.rev] : undefined;
    if (e && rev) {
      e.cap -= flow;
      rev.cap += flow;
    }
    v = u;
  }
  return flow;
}

function runMaxFlow(adj: FlowEdge[][], snk: number): number {
  let total = 0;
  let pushed = augmentShortestPath(adj, 0, snk, FLOW_INF);
  while (pushed > 0) {
    total += pushed;
    pushed = augmentShortestPath(adj, 0, snk, FLOW_INF);
  }
  return total;
}

function canReachSinkFromNode(adj: FlowEdge[][], start: number, snk: number): boolean {
  const visited = new Uint8Array(adj.length);
  const queue: number[] = [start];
  visited[start] = 1;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++] ?? 0;
    if (u === snk) return true;
    for (const e of adj[u] ?? []) {
      if (e.cap > 0 && (visited[e.to] ?? 0) === 0) {
        visited[e.to] = 1;
        queue.push(e.to);
      }
    }
  }
  return false;
}

function buildTrialCaps(
  fixed: readonly number[],
  frozen: readonly boolean[],
  sup: readonly number[],
  openSupSum: number,
  budget: number,
): number[] {
  const caps = new Array<number>(sup.length).fill(0);
  for (let i = 0; i < sup.length; i++) {
    if (frozen[i]) {
      caps[i] = fixed[i] ?? 0;
    } else {
      const s = sup[i] ?? 0;
      caps[i] = s > 0 && openSupSum > 0 ? Math.min(s, mulDivFloor(budget, s, openSupSum)) : 0;
    }
  }
  return caps;
}

function isBudgetFullyFeasible(
  caps: readonly number[],
  dem: readonly number[],
  reachable: readonly (readonly boolean[])[],
): boolean {
  const target = caps.reduce((a, b) => a + b, 0);
  if (target === 0) return true;
  const net = buildMaxFlowNetwork(caps, dem, reachable);
  return runMaxFlow(net.adj, net.snk) === target;
}

interface FairRoundContext {
  readonly sup: readonly number[];
  readonly dem: readonly number[];
  readonly reachable: readonly (readonly boolean[])[];
  readonly fixed: number[];
  readonly frozen: boolean[];
  readonly openIndices: readonly number[];
  readonly openSupSum: number;
}

function findMaxFeasibleOpenBudget(ctx: FairRoundContext, totalDem: number): number {
  const fixedSum = ctx.fixed.reduce((a, b) => a + b, 0);
  let low = 0;
  let high = Math.min(ctx.openSupSum, Math.max(0, totalDem - fixedSum));
  while (low < high) {
    const mid = low + ((high - low + 1) >> 1);
    const caps = buildTrialCaps(ctx.fixed, ctx.frozen, ctx.sup, ctx.openSupSum, mid);
    if (isBudgetFullyFeasible(caps, ctx.dem, ctx.reachable)) low = mid;
    else high = mid - 1;
  }
  return low;
}

function bumpRemainderOnResidual(
  ctx: FairRoundContext,
  caps: number[],
  baseBudget: number,
  net: { readonly adj: FlowEdge[][]; readonly srcEdgeIdx: readonly number[]; readonly snk: number },
): void {
  const order = [...ctx.openIndices].sort((a, b) => {
    const remA = ((baseBudget + 1) * (ctx.sup[a] ?? 0)) % ctx.openSupSum;
    const remB = ((baseBudget + 1) * (ctx.sup[b] ?? 0)) % ctx.openSupSum;
    return remB - remA || a - b;
  });
  for (const idx of order) {
    const capNow = caps[idx] ?? 0;
    if (capNow >= (ctx.sup[idx] ?? 0)) continue;
    const srcEdge = net.adj[0]?.[net.srcEdgeIdx[idx] ?? -1];
    if (!srcEdge) continue;
    srcEdge.cap += 1;
    if (augmentShortestPath(net.adj, 0, net.snk, 1) === 1) {
      caps[idx] = capNow + 1;
    } else {
      srcEdge.cap -= 1;
    }
  }
}

function freezeSaturatedOpenSellers(
  ctx: FairRoundContext,
  caps: readonly number[],
  net: { readonly adj: FlowEdge[][]; readonly snk: number },
): number {
  let newlyFrozen = 0;
  for (const idx of ctx.openIndices) {
    const capNow = caps[idx] ?? 0;
    if (capNow >= (ctx.sup[idx] ?? 0) || !canReachSinkFromNode(net.adj, idx + 1, net.snk)) {
      ctx.fixed[idx] = capNow;
      ctx.frozen[idx] = true;
      newlyFrozen += 1;
    }
  }
  return newlyFrozen;
}

function computeFairFeasibleSales(
  sup: readonly number[],
  dem: readonly number[],
  reachable: readonly (readonly boolean[])[],
): number[] {
  const n = sup.length;
  const totalDem = dem.reduce((a, b) => a + b, 0);
  const fixed = new Array<number>(n).fill(0);
  const frozen = sup.map((s) => s <= 0);

  for (let round = 0; round < n; round++) {
    const openIndices: number[] = [];
    let openSupSum = 0;
    for (let i = 0; i < n; i++) {
      if (!frozen[i]) {
        openIndices.push(i);
        openSupSum += sup[i] ?? 0;
      }
    }
    if (openIndices.length === 0 || openSupSum <= 0) break;
    const ctx: FairRoundContext = { sup, dem, reachable, fixed, frozen, openIndices, openSupSum };
    const bestB = findMaxFeasibleOpenBudget(ctx, totalDem);
    const caps = buildTrialCaps(fixed, frozen, sup, openSupSum, bestB);
    const net = buildMaxFlowNetwork(caps, dem, reachable);
    runMaxFlow(net.adj, net.snk);
    bumpRemainderOnResidual(ctx, caps, bestB, net);
    if (freezeSaturatedOpenSellers(ctx, caps, net) === 0) {
      for (const idx of openIndices) {
        fixed[idx] = caps[idx] ?? 0;
        frozen[idx] = true;
      }
      break;
    }
  }
  return fixed;
}

function addReachableMinCostEdges(
  adj: FlowEdge[][],
  n: number,
  matrix: RegionalReachabilityMatrix,
): void {
  for (let i = 0; i < n; i++) {
    const rRow = matrix.reachable[i];
    const cRow = matrix.cost[i];
    if (!rRow || !cRow) continue;
    for (let j = 0; j < n; j++) {
      if (rRow[j]) addFlowEdge(adj, i + 1, n + 1 + j, FLOW_INF, cRow[j] ?? COST_INF);
    }
  }
}

function buildMinCostNetwork(
  sales: readonly number[],
  dem: readonly number[],
  matrix: RegionalReachabilityMatrix,
): { readonly adj: FlowEdge[][]; readonly snk: number } {
  const n = sales.length;
  const snk = 2 * n + 1;
  const adj: FlowEdge[][] = Array.from({ length: snk + 1 }, () => []);
  for (let i = 0; i < n; i++) {
    const s = sales[i] ?? 0;
    if (s > 0) addFlowEdge(adj, 0, i + 1, s, 0);
    const d = dem[i] ?? 0;
    if (d > 0) addFlowEdge(adj, n + 1 + i, snk, d, 0);
  }
  addReachableMinCostEdges(adj, n, matrix);
  return { adj, snk };
}

function spfaMinCostAugment(adj: FlowEdge[][], snk: number): number {
  const vCount = adj.length;
  const dist = new Int32Array(vCount).fill(COST_INF);
  const inQueue = new Uint8Array(vCount);
  const parentNode = new Int32Array(vCount).fill(-1);
  const parentEdge = new Int32Array(vCount).fill(-1);
  const queue: number[] = [0];
  dist[0] = 0;
  inQueue[0] = 1;
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++] ?? 0;
    inQueue[u] = 0;
    relaxSpfaNode(adj, u, { dist, inQueue, parentNode, parentEdge, queue });
  }
  if ((dist[snk] ?? COST_INF) >= COST_INF) return 0;
  return pushAugmentedFlow(adj, { src: 0, snk, parentNode, parentEdge }, FLOW_INF);
}

function relaxSpfaNode(
  adj: FlowEdge[][],
  u: number,
  state: {
    readonly dist: Int32Array;
    readonly inQueue: Uint8Array;
    readonly parentNode: Int32Array;
    readonly parentEdge: Int32Array;
    readonly queue: number[];
  },
): void {
  const du = state.dist[u] ?? COST_INF;
  const edges = adj[u] ?? [];
  for (let ei = 0; ei < edges.length; ei++) {
    const e = edges[ei];
    if (!e || e.cap <= 0) continue;
    const nd = du + e.cost;
    if (nd < (state.dist[e.to] ?? COST_INF)) {
      state.dist[e.to] = nd;
      state.parentNode[e.to] = u;
      state.parentEdge[e.to] = ei;
      if ((state.inQueue[e.to] ?? 0) === 0) {
        state.inQueue[e.to] = 1;
        state.queue.push(e.to);
      }
    }
  }
}

function extractMatchedFlows(adj: FlowEdge[][], n: number): MatchedRegionalFlow[] {
  const flows: MatchedRegionalFlow[] = [];
  for (let i = 0; i < n; i++) {
    for (const e of adj[i + 1] ?? []) {
      const buyerIdx = e.to - (n + 1);
      if (buyerIdx < 0 || buyerIdx >= n) continue;
      const units = FLOW_INF - e.cap;
      if (units > 0) flows.push({ sellerIdx: i, buyerIdx, units });
    }
  }
  return flows;
}

/**
 * 对存在不可达异城对的分量，按最大最小公平比例求出各卖家可行销量，
 * 再以最低总运费匹配到真实可达的异城买家。
 */
export function matchGeneralRegionalFlows(
  sup: readonly number[],
  dem: readonly number[],
  matrix: RegionalReachabilityMatrix,
): MatchedRegionalFlow[] {
  const sales = computeFairFeasibleSales(sup, dem, matrix.reachable);
  const totalSales = sales.reduce((a, b) => a + b, 0);
  if (totalSales <= 0) return [];
  const { adj, snk } = buildMinCostNetwork(sales, dem, matrix);
  while (spfaMinCostAugment(adj, snk) > 0) {
    // 沿最短增广路推流直至所有可行销量匹配完毕
  }
  return extractMatchedFlows(adj, sup.length);
}
