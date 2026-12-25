/** 路段负荷的规则：路网变化后怎样留住没变的部分，路口负荷怎样汇总，怎样按轮次分摊和放大。 */

import { floorDiv, mulDivFloor } from './fixed-math';
import { i32At, u16At, u32At, u8At } from './sim-helpers';
import type { TrafficNetwork } from './traffic-network';
import { createZeroLoads } from './traffic-state';
import type { IntersectionLoads, LinkKeys, LinkLoads } from './traffic-state';
import { forEachInSteps } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';

const LAYER_KEY_SPAN = 0x1_0000_0000;
const LINKS_PER_STEP = 512;

/** 一批车走的路，以及沿着这条路和反着走的车次。 */
export interface RouteTrips {
  /** 依次经过的路段，含义同 `TrafficNetwork.arcCode`；没有路时为空。 */
  readonly arcCodes: readonly number[];
  readonly along: number;
  readonly against: number;
}

/** 每个端头对应的行号 × 2，端头是这一行的 `tail` 时再加一。 */
function* indexStubs(keys: LinkKeys): TrafficSteps<Map<number, number>> {
  const rows = new Map<number, number>();
  const addRow = (row: number): void => {
    const base = u8At(keys.layer, row) * LAYER_KEY_SPAN;
    rows.set(base + u32At(keys.tail, row), row * 2 + 1);
    // 只有一格的路两头是同一个端头，按 `head` 认，方向才不会颠倒
    rows.set(base + u32At(keys.head, row), row * 2);
  };
  yield* forEachInSteps(keys.head.length, addRow, LINKS_PER_STEP);
  return rows;
}

const ALIGNED_CACHE = new WeakMap<LinkLoads, LinkLoads>();

/**
 * 逐步把负荷对到当前路网的路段上，返回一组新的负荷；键已经一致时原样返回。
 *
 * 一段路只要有一头的两格没变就沿用原来的负荷：接长、合并的路两头各对上一段，
 * 中间加了路口的路拆开后每一截也还留着一头。两头对上不同的两段时取大的。
 */
export function* prepareAlignedLoads(
  loads: LinkLoads,
  network: TrafficNetwork,
): TrafficSteps<LinkLoads> {
  const { keys } = network;
  if (loads.keys === keys) return loads;
  const cached = ALIGNED_CACHE.get(loads);
  if (cached?.keys === keys) return cached;
  const aligned = createZeroLoads(keys);
  const rows = yield* indexStubs(loads.keys);
  const take = (link: number, stub: number, isTail: boolean): void => {
    const match = rows.get(u8At(keys.layer, link) * LAYER_KEY_SPAN + stub);
    if (match === undefined) return;
    const row = match >> 1;
    const isReversed = ((match & 1) !== 0) !== isTail;
    const forward = u32At(isReversed ? loads.backward : loads.forward, row);
    const backward = u32At(isReversed ? loads.forward : loads.backward, row);
    aligned.forward[link] = Math.max(u32At(aligned.forward, link), forward);
    aligned.backward[link] = Math.max(u32At(aligned.backward, link), backward);
  };
  const alignLink = (link: number): void => {
    take(link, u32At(keys.head, link), false);
    if (u16At(network.linkLength, link) > 0) take(link, u32At(keys.tail, link), true);
  };
  yield* forEachInSteps(network.linkCount, alignLink, LINKS_PER_STEP);
  ALIGNED_CACHE.set(loads, aligned);
  return aligned;
}

/** 在一段路的一个方向上加车次，减到零为止；`arcCode` 的含义同 `TrafficNetwork.arcCode`。 */
function addArcLoad(loads: LinkLoads, arcCode: number, trips: number): void {
  const column = (arcCode & 1) === 0 ? loads.forward : loads.backward;
  column[arcCode >> 1] = Math.max(0, u32At(column, arcCode >> 1) + trips);
}

/** 把每段路每个方向要加减的车次一起加上去；下标的含义同 `TrafficNetwork.arcCode`。 */
export function addArcTrips(loads: LinkLoads, tripsByArc: Float64Array): void {
  for (let arcCode = 0; arcCode < tripsByArc.length; arcCode++) {
    const trips = tripsByArc[arcCode] ?? 0;
    if (trips !== 0) addArcLoad(loads, arcCode, trips);
  }
}

/** 把几批车沿各自的路放上去。 */
export function placeRoutes(loads: LinkLoads, routes: readonly RouteTrips[]): void {
  for (const { arcCodes, along, against } of routes) {
    for (const arcCode of arcCodes) {
      addArcLoad(loads, arcCode, along);
      addArcLoad(loads, arcCode ^ 1, against);
    }
  }
}

/** 各节点的负荷：开进这个节点的各路段负荷之和。 */
export function sumNodeLoads(network: TrafficNetwork, loads: LinkLoads): Uint32Array {
  const nodeLoads = new Uint32Array(network.graph.nodeCount);
  for (let link = 0; link < network.linkCount; link++) {
    const from = i32At(network.linkFrom, link);
    const to = i32At(network.linkTo, link);
    nodeLoads[to] = u32At(nodeLoads, to) + u32At(loads.forward, link);
    nodeLoads[from] = u32At(nodeLoads, from) + u32At(loads.backward, link);
  }
  return nodeLoads;
}

/** 按格索引升序列出有负荷的路口。 */
export function collectIntersectionLoads(
  network: TrafficNetwork,
  loads: LinkLoads,
): IntersectionLoads {
  const loadByTile = new Map<number, number>();
  sumNodeLoads(network, loads).forEach((load, node) => {
    if (load === 0 || u32At(network.nodeCapacity, node) === 0) return;
    const tile = u16At(network.graph.nodeTile, node);
    loadByTile.set(tile, (loadByTile.get(tile) ?? 0) + load);
  });
  const tiles = Uint16Array.from(loadByTile.keys()).sort();
  return { tiles, loads: Uint32Array.from(tiles, (tile) => loadByTile.get(tile) ?? 0) };
}

/** 一批车次在第 `round` 轮放多少：各轮平分，除不尽的放在最后一轮。 */
export function shareOfRound(total: number, round: number, rounds: number): number {
  const share = floorDiv(total, rounds);
  return round === rounds - 1 ? total - share * (rounds - 1) : share;
}

/** 按已做完的轮数把负荷放大成一整天的，作为下一轮通行时间的依据。 */
export function scaleToFullDay(
  loads: LinkLoads,
  completedRounds: number,
  rounds: number,
): LinkLoads {
  const scale = (load: number): number => mulDivFloor(load, rounds, completedRounds);
  return {
    keys: loads.keys,
    forward: loads.forward.map(scale),
    backward: loads.backward.map(scale),
  };
}
