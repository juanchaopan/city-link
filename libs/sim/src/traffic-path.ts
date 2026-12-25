/** 把一串相邻的路面格对到交通分配用的路段上，公交的坐车时间和车流都按它算。 */

import { i32At, u16At, u32At, u8At } from './sim-helpers';
import { ROAD_LAYER_KIND } from './sim-state';
import { linkStub } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';

/** 走一格：在哪段路上往哪边走，走完进到哪个节点。 */
export interface RoadStep {
  /** 含义同 `TrafficNetwork.arcCode`。 */
  readonly arcCode: number;
  /** 走完这一格正好到路段的一头时是那个节点，否则为 -1。 */
  readonly enteredNode: number;
}

/** 按起头的两格找地面路段；键按顺序排好，用二分查找。 */
function findLinkByHead(network: TrafficNetwork, head: number): number {
  const { keys } = network;
  let low = 0;
  let high = network.linkCount;
  while (low < high) {
    const middle = (low + high) >> 1;
    const isBefore =
      u8At(keys.layer, middle) === ROAD_LAYER_KIND.GROUND_NORMAL && u32At(keys.head, middle) < head;
    if (isBefore) low = middle + 1;
    else high = middle;
  }
  const isMatch =
    low < network.linkCount &&
    u8At(keys.layer, low) === ROAD_LAYER_KIND.GROUND_NORMAL &&
    u32At(keys.head, low) === head;
  return isMatch ? low : -1;
}

/** 从一格出发，看它所在的路段上前后哪一格是 `next`；返回走法，找不到时返回 undefined。 */
function stepAlongLinkOf(
  network: TrafficNetwork,
  tile: number,
  next: number,
): { readonly link: number; readonly position: number; readonly direction: 1 | -1 } | undefined {
  const link = u32At(network.tileLink, tile) - 1;
  if (link < 0) return undefined;
  const position = u16At(network.tilePosition, tile);
  const base = u32At(network.tileStart, link) + position;
  const length = u16At(network.linkLength, link);
  if (position < length && u16At(network.tilePool, base + 1) === next) {
    return { link, position: position + 1, direction: 1 };
  }
  if (position > 0 && u16At(network.tilePool, base - 1) === next) {
    return { link, position: position - 1, direction: -1 };
  }
  return undefined;
}

function makeStep(
  network: TrafficNetwork,
  link: number,
  isForward: boolean,
  reachedPosition: number,
): RoadStep {
  const length = u16At(network.linkLength, link);
  const node = isForward ? network.linkTo : network.linkFrom;
  const isAtEnd = reachedPosition === (isForward ? length : 0);
  return {
    arcCode: link * 2 + (isForward ? 0 : 1),
    enteredNode: isAtEnd ? i32At(node, link) : -1,
  };
}

/** 从一格走到相邻的一格；两格都在同一个路口里、没有路段连着时返回 undefined。 */
export function findRoadStep(
  network: TrafficNetwork,
  from: number,
  to: number,
): RoadStep | undefined {
  const ahead = stepAlongLinkOf(network, from, to);
  if (ahead) return makeStep(network, ahead.link, ahead.direction === 1, ahead.position);
  const behind = stepAlongLinkOf(network, to, from);
  if (behind) {
    // 从 `to` 往回看到 `from`，实际的方向相反
    const isForward = behind.direction === -1;
    return makeStep(network, behind.link, isForward, behind.position - behind.direction);
  }
  const start = linkStub(from, to);
  const end = linkStub(to, from);
  const link = findLinkByHead(network, Math.min(start, end));
  if (link < 0) return undefined;
  const isForward = start < end;
  return makeStep(network, link, isForward, isForward ? 1 : 0);
}
