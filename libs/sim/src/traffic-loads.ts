/** 路段负荷的规则：路网变化后怎样留住没变的部分，路口负荷怎样汇总，怎样按轮次分摊和放大。 */

import { floorDiv, mulDivFloor } from './fixed-math';
import { i32At, u16At, u32At, u8At } from './sim-helpers';
import type { TrafficNetwork } from './traffic-network';
import { createZeroLoads } from './traffic-state';
import type { IntersectionLoads, LinkKeys, LinkLoads } from './traffic-state';

const LAYER_KEY_SPAN = 0x1_0000_0000;

/** 每个端头对应的行号 × 2，端头是这一行的 `tail` 时再加一。 */
function indexStubs(keys: LinkKeys): Map<number, number> {
  const rows = new Map<number, number>();
  for (let row = 0; row < keys.head.length; row++) {
    const base = u8At(keys.layer, row) * LAYER_KEY_SPAN;
    rows.set(base + u32At(keys.tail, row), row * 2 + 1);
    // 只有一格的路两头是同一个端头，按 `head` 认，方向才不会颠倒
    rows.set(base + u32At(keys.head, row), row * 2);
  }
  return rows;
}

const ALIGNED_CACHE = new WeakMap<LinkLoads, LinkLoads>();

/**
 * 把负荷对到当前路网的路段上，返回一组新的负荷；键已经一致时原样返回。
 *
 * 一段路只要有一头的两格没变就沿用原来的负荷：接长、合并的路两头各对上一段，
 * 中间加了路口的路拆开后每一截也还留着一头。两头对上不同的两段时取大的。
 */
export function alignLoads(loads: LinkLoads, network: TrafficNetwork): LinkLoads {
  const { keys } = network;
  if (loads.keys === keys) return loads;
  const cached = ALIGNED_CACHE.get(loads);
  if (cached?.keys === keys) return cached;
  const aligned = createZeroLoads(keys);
  const rows = indexStubs(loads.keys);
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
  for (let link = 0; link < network.linkCount; link++) {
    take(link, u32At(keys.head, link), false);
    if (u16At(network.linkLength, link) > 0) take(link, u32At(keys.tail, link), true);
  }
  ALIGNED_CACHE.set(loads, aligned);
  return aligned;
}

/** 在一段路的一个方向上加车次；`arcCode` 的含义同 `TrafficNetwork.arcCode`。 */
export function addArcLoad(loads: LinkLoads, arcCode: number, trips: number): void {
  const column = (arcCode & 1) === 0 ? loads.forward : loads.backward;
  column[arcCode >> 1] = u32At(column, arcCode >> 1) + trips;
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
  const rows = [...loadByTile].sort((a, b) => a[0] - b[0]);
  return {
    tiles: Uint16Array.from(rows, ([tile]) => tile),
    loads: Uint32Array.from(rows, ([, load]) => load),
  };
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
