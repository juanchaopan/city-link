/** 由负荷算拥堵系数和通行时间，全部用整数。 */

import type { BalanceConfig, CongestionConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { getStateRewardMultiplyBps, i32At, u16At, u32At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { prepareAlignedLoads, sumNodeLoads } from './traffic-loads';
import type { TrafficNetwork } from './traffic-network';
import type { LinkLoads } from './traffic-state';
import type { TrafficSteps } from './traffic-steps';

const BPS = 10_000;

/** 负荷超过容量这么多倍就直接算到顶，避免平方溢出。 */
const MAX_LOAD_RATIO = 8;

/** 一组负荷之下，每段路和每个路口的拥堵系数和通行时间。 */
export interface TrafficCosts {
  readonly network: TrafficNetwork;
  /** 对到当前路网上的负荷。 */
  readonly loads: LinkLoads;
  /** 路口计入交通指挥中心加成后的容量，端点为 0。 */
  readonly nodeCapacity: Uint32Array;
  readonly linkCongestionBps: Uint32Array;
  /** 端点没有容量，系数取下限。 */
  readonly nodeCongestionBps: Uint32Array;
  /** 进入路口的延误（0.01 游戏分）。 */
  readonly nodeDelay: Int32Array;
  /** 和 `TrafficNetwork.arcCode` 对应：走完这段路并进入另一头路口的时间。 */
  readonly arcTime: Int32Array;
}

/** 拥堵系数：`下限 + 平方系数 × (负荷 ÷ 容量)²`，夹在上下限之间。 */
export function computeCongestionBps(
  load: number,
  capacity: number,
  { minBps, maxBps, loadSquareFactorBps }: CongestionConfig,
): number {
  if (capacity <= 0) return minBps;
  if (load >= capacity * MAX_LOAD_RATIO) return maxBps;
  const extra = floorDiv(loadSquareFactorBps * load * load, capacity * capacity);
  return clampInt(minBps + extra, minBps, maxBps);
}

/** 在一段路上开过若干格的时间（0.01 游戏分）。 */
export function getLinkTime(
  { network, linkCongestionBps }: Pick<TrafficCosts, 'network' | 'linkCongestionBps'>,
  link: number,
  tiles: number,
): number {
  return floorDiv(u16At(network.linkStepTime, link) * tiles * u32At(linkCongestionBps, link), BPS);
}

/** 逐项算出一列整数；`Int32Array.from` 带映射函数时要逐项走迭代器，几千项就明显变慢。 */
function computeColumn(length: number, compute: (index: number) => number): Int32Array {
  const column = new Int32Array(length);
  for (let i = 0; i < length; i++) column[i] = compute(i);
  return column;
}

/** 路口、路段、每个走向的通行时间依次算，每算一两列停一次。 */
function* buildTrafficCosts(
  network: TrafficNetwork,
  loads: LinkLoads,
  intersectionCapacityBps: number,
  config: BalanceConfig,
): TrafficSteps<TrafficCosts> {
  const { congestion } = config.traffic;
  const nodeLoads = sumNodeLoads(network, loads);
  yield;
  const nodeCapacity = network.nodeCapacity.map((capacity) =>
    mulDivFloor(capacity, intersectionCapacityBps, BPS),
  );
  const nodeCongestionBps = nodeCapacity.map((capacity, node) =>
    computeCongestionBps(u32At(nodeLoads, node), capacity, congestion),
  );
  yield;
  const nodeDelay = computeColumn(network.nodeDelay.length, (node) =>
    mulDivFloor(network.nodeDelay[node] ?? 0, u32At(nodeCongestionBps, node), BPS),
  );
  const linkCongestionBps = network.linkCapacity.map((capacity, link) => {
    const load = u32At(loads.forward, link) + u32At(loads.backward, link);
    return computeCongestionBps(load, capacity, congestion);
  });
  yield;
  const costs = { network, loads, nodeCapacity, nodeCongestionBps, linkCongestionBps, nodeDelay };
  const linkTime = computeColumn(network.linkCount, (link) =>
    getLinkTime(costs, link, u16At(network.linkLength, link)),
  );
  yield;
  const arcTime = computeColumn(
    network.arcCode.length,
    (arc) =>
      i32At(linkTime, u32At(network.arcCode, arc) >> 1) +
      i32At(nodeDelay, u32At(network.arcTarget, arc)),
  );
  return { ...costs, arcTime };
}

interface CostsCacheEntry {
  readonly intersectionCapacityBps: number;
  readonly costs: TrafficCosts;
}

const COSTS_CACHE = new WeakMap<LinkLoads, CostsCacheEntry>();

/** 逐步算一组负荷在当前路网上的通行时间；负荷、路网和路口加成都没变时复用上次的结果。`loads` 不能再被修改。 */
export function* prepareTrafficCosts(
  state: CitySimState,
  network: TrafficNetwork,
  loads: LinkLoads,
  config: BalanceConfig,
): TrafficSteps<TrafficCosts> {
  const intersectionCapacityBps = getStateRewardMultiplyBps(state, 'intersection_capacity', config);
  const cached = COSTS_CACHE.get(loads);
  if (
    cached?.costs.network === network &&
    cached.intersectionCapacityBps === intersectionCapacityBps
  ) {
    return cached.costs;
  }
  const aligned = yield* prepareAlignedLoads(loads, network);
  const costs = yield* buildTrafficCosts(network, aligned, intersectionCapacityBps, config);
  COSTS_CACHE.set(loads, { intersectionCapacityBps, costs });
  return costs;
}
