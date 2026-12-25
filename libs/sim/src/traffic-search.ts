/**
 * 可以分批做的最短路。
 *
 * 起点是一个路面格（或一个节点），从所在路段的两头出发；进度全在对象里，分几批做结果都相同。
 * 时间相同时先处理编号小的节点，先到的走法保留，所以结果和调用的时机无关。
 */

import { popMin, pushMin } from './int-heap';
import { i32At, u16At, u32At, u8At } from './sim-helpers';
import { getLinkTime } from './traffic-costs';
import type { TrafficCosts } from './traffic-costs';
import { trafficZoneOfTile } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';

const NODE_KEY_SPAN = 0x1_0000;
/** 取出键里的节点编号；键超过 32 位时，按位与照样只看最低的 16 位，比取余快。 */
const NODE_KEY_MASK = NODE_KEY_SPAN - 1;
const NO_NODE = -1;
const NO_ARC = -1;

/** 一批最多处理这么多个节点。 */
const NODES_PER_BATCH = 256;

/** 只找给定的几个节点时，每处理这么多个就看一次是否都走到了。 */
const NODES_PER_CHECK = 16;

/** 还没走到的节点的时间。 */
export const NOT_REACHED = 0x7fff_ffff;

/** 路上的一个位置：第几段路、离 `head` 一头几格。 */
interface RoadPosition {
  readonly link: number;
  readonly position: number;
}

/** 走到一个门口的最后一截。 */
export interface RoadApproach {
  /** 从起点算起的时间。 */
  readonly time: number;
  /** 从起点算起的格数。 */
  readonly tiles: number;
  /** 从哪个节点拐进门口所在的路段；-1 表示起点就在这一段上。 */
  readonly viaNode: number;
  /** 在门口所在的路段上往哪边走，含义同 `TrafficNetwork.arcCode`；门口就在节点上时为 -1。 */
  readonly arcCode: number;
}

/** 从起点到一个门口的整条路。 */
export interface RoadRoute extends RoadApproach {
  /** 依次经过的路段，含义同 `TrafficNetwork.arcCode`；至少有一段。 */
  readonly arcCodes: readonly number[];
}

function findRoadPosition(network: TrafficNetwork, tile: number): RoadPosition | undefined {
  const link = u32At(network.tileLink, tile) - 1;
  return link < 0 ? undefined : { link, position: u16At(network.tilePosition, tile) };
}

interface PositionEnd {
  readonly node: number;
  readonly tiles: number;
  /** 从这个节点走向门口时的方向。 */
  readonly inwardCode: number;
  /** 从门口走向这个节点时的方向。 */
  readonly outwardCode: number;
}

/** 门口所在路段的两头；门口就在节点上时，那一头不用再走这段路。 */
function listPositionEnds(
  network: TrafficNetwork,
  { link, position }: RoadPosition,
): readonly PositionEnd[] {
  const forward = link * 2;
  const backward = forward + 1;
  const end = (node: number, tiles: number, inward: number, outward: number): PositionEnd => ({
    node,
    tiles,
    inwardCode: tiles === 0 ? NO_ARC : inward,
    outwardCode: tiles === 0 ? NO_ARC : outward,
  });
  return [
    end(i32At(network.linkFrom, link), position, forward, backward),
    end(i32At(network.linkTo, link), u16At(network.linkLength, link) - position, backward, forward),
  ];
}

/** 一次最短路；对象反复使用，每次出发只清掉上次碰过的节点。 */
export class TrafficSearch {
  readonly costs: TrafficCosts;
  /** 起点到各节点的时间，含进入这个路口的延误。 */
  readonly time: Int32Array;
  /** 到各节点经过的格数，走到以后才有效。 */
  readonly tiles: Int32Array;
  /** 上一个节点；从起点直接走到的为 -1。 */
  readonly parentNode: Int32Array;
  /** 走进各节点的那一段，含义同 `TrafficNetwork.arcCode`；起点就在节点上时为 -1。 */
  readonly parentArcCode: Int32Array;
  /** 按走到的先后排列的节点，前 `settledCount` 个有效。 */
  readonly settled: Int32Array;
  settledCount = 0;

  private readonly nodeZone: Uint8Array;
  private readonly isSettled: Uint8Array;
  private readonly touched: number[] = [];
  private readonly heap: number[] = [];
  private origin: RoadPosition | undefined;
  private zoneLimit: number | null = null;

  constructor(costs: TrafficCosts) {
    const { nodeCount, nodeTile } = costs.network.graph;
    this.costs = costs;
    this.time = new Int32Array(nodeCount).fill(NOT_REACHED);
    this.tiles = new Int32Array(nodeCount);
    this.parentNode = new Int32Array(nodeCount).fill(NO_NODE);
    this.parentArcCode = new Int32Array(nodeCount).fill(NO_ARC);
    this.settled = new Int32Array(nodeCount);
    this.isSettled = new Uint8Array(nodeCount);
    this.nodeZone = Uint8Array.from(nodeTile, trafficZoneOfTile);
  }

  /** 从一个节点出发。 */
  beginAtNode(node: number): void {
    this.reset(undefined, null);
    this.reach(node, 0, 0);
  }

  /** 从一个路面格出发；`zoneLimit` 不为空时只走进这个大区里的节点。 */
  beginAtTile(tile: number, zoneLimit: number | null): void {
    const { network, nodeDelay } = this.costs;
    const origin = findRoadPosition(network, tile);
    this.reset(origin, zoneLimit);
    if (!origin) return;
    for (const { node, tiles, outwardCode } of listPositionEnds(network, origin)) {
      // 门口就在路口里时，出门不用再等这个路口
      const delay = tiles === 0 ? 0 : i32At(nodeDelay, node);
      const time = getLinkTime(this.costs, origin.link, tiles) + delay;
      if (time >= i32At(this.time, node)) continue;
      this.reach(node, time, tiles);
      this.parentArcCode[node] = outwardCode;
    }
  }

  /** 接着找一批节点；返回是否全部走完。 */
  runBatch(nodesPerBatch = NODES_PER_BATCH): boolean {
    const { heap, isSettled } = this;
    for (let visited = 0; visited < nodesPerBatch; visited++) {
      const key = popMin(heap);
      if (key === undefined) return true;
      const node = key & NODE_KEY_MASK;
      if (isSettled[node] === 0) this.settle(node);
    }
    return heap.length === 0;
  }

  /** 接着找一批节点，给定的节点都走到了就提前停下；返回是否不用再找。 */
  runBatchTowards(nodes: readonly number[]): boolean {
    const isDone = (node: number): boolean => u8At(this.isSettled, node) === 1;
    for (let visited = 0; visited < NODES_PER_BATCH; visited += NODES_PER_CHECK) {
      if (nodes.every(isDone) || this.runBatch(NODES_PER_CHECK)) return true;
    }
    return false;
  }

  /** 到一个门口最快的走法；走不到时返回 undefined。 */
  approach(tile: number): RoadApproach | undefined {
    const { network } = this.costs;
    const target = findRoadPosition(network, tile);
    if (!target) return undefined;
    let best = this.approachAlongOrigin(target);
    for (const { node, tiles, inwardCode } of listPositionEnds(network, target)) {
      const nodeTime = i32At(this.time, node);
      if (nodeTime === NOT_REACHED) continue;
      const time = nodeTime + getLinkTime(this.costs, target.link, tiles);
      if (best && best.time <= time) continue;
      best = { time, tiles: i32At(this.tiles, node) + tiles, viaNode: node, arcCode: inwardCode };
    }
    return best;
  }

  /**
   * 到一个门口的整条路；走不到时返回 undefined。
   *
   * 两个门口在同一个路口里时一段也不经过，仍算走了门口所在的那一段，保证每次出行都上路。
   */
  routeTo(tile: number): RoadRoute | undefined {
    const approach = this.approach(tile);
    if (!approach) return undefined;
    const arcCodes = approach.arcCode === NO_ARC ? [] : [approach.arcCode];
    for (let node = approach.viaNode; node !== NO_NODE; node = i32At(this.parentNode, node)) {
      const code = i32At(this.parentArcCode, node);
      if (code !== NO_ARC) arcCodes.push(code);
    }
    if (arcCodes.length === 0) arcCodes.push((u32At(this.costs.network.tileLink, tile) - 1) * 2);
    return { ...approach, arcCodes: arcCodes.reverse() };
  }

  private approachAlongOrigin({ link, position }: RoadPosition): RoadApproach | undefined {
    if (this.origin?.link !== link) return undefined;
    const tiles = Math.abs(this.origin.position - position);
    return {
      time: getLinkTime(this.costs, link, tiles),
      tiles,
      viaNode: NO_NODE,
      arcCode: link * 2 + (position < this.origin.position ? 1 : 0),
    };
  }

  private reset(origin: RoadPosition | undefined, zoneLimit: number | null): void {
    for (const node of this.touched) {
      this.time[node] = NOT_REACHED;
      this.isSettled[node] = 0;
      this.parentNode[node] = NO_NODE;
      this.parentArcCode[node] = NO_ARC;
    }
    this.touched.length = 0;
    this.heap.length = 0;
    this.settledCount = 0;
    this.origin = origin;
    this.zoneLimit = zoneLimit;
  }

  private reach(node: number, time: number, tiles: number): void {
    if (this.time[node] === NOT_REACHED) this.touched.push(node);
    this.time[node] = time;
    this.tiles[node] = tiles;
    pushMin(this.heap, time * NODE_KEY_SPAN + node);
  }

  private settle(node: number): void {
    const { arcOffset } = this.costs.network;
    this.isSettled[node] = 1;
    this.settled[this.settledCount] = node;
    this.settledCount += 1;
    const time = this.time[node] ?? 0;
    const tiles = this.tiles[node] ?? 0;
    const end = arcOffset[node + 1] ?? 0;
    for (let arc = arcOffset[node] ?? 0; arc < end; arc++) this.followArc(arc, node, time, tiles);
  }

  /** 从刚走到的节点沿一段路往前看；一天要看几百万次，直接读数组比经过取值函数快。 */
  private followArc(arc: number, node: number, nodeTime: number, nodeTiles: number): void {
    const { network, arcTime } = this.costs;
    const next = network.arcTarget[arc] ?? 0;
    const time = nodeTime + (arcTime[arc] ?? 0);
    if (time >= (this.time[next] ?? 0)) return;
    if (this.zoneLimit !== null && this.nodeZone[next] !== this.zoneLimit) return;
    const code = network.arcCode[arc] ?? 0;
    this.reach(next, time, nodeTiles + (network.linkLength[code >> 1] ?? 0));
    this.parentNode[next] = node;
    this.parentArcCode[next] = code;
  }
}
