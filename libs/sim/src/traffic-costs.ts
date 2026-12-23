/** 由负荷算拥堵系数和通行时间，全部用整数。 */

import type { BalanceConfig, CongestionConfig } from './config/types';
import { clampInt, floorDiv, mulDivFloor } from './fixed-math';
import { getStateRewardMultiplyBps, i32At, u16At, u32At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { alignLoads, sumNodeLoads } from './traffic-loads';
import type { TrafficNetwork } from './traffic-network';
import type { LinkLoads } from './traffic-state';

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

function computeArcTimes(costs: Omit<TrafficCosts, 'arcTime'>): Int32Array {
  const { network, nodeDelay } = costs;
  const linkTime = Int32Array.from(network.linkLength, (length, link) =>
    getLinkTime(costs, link, length),
  );
  return Int32Array.from(
    network.arcCode,
    (code, arc) => i32At(linkTime, code >> 1) + i32At(nodeDelay, u32At(network.arcTarget, arc)),
  );
}

function buildTrafficCosts(
  network: TrafficNetwork,
  loads: LinkLoads,
  intersectionCapacityBps: number,
  config: BalanceConfig,
): TrafficCosts {
  const { congestion } = config.traffic;
  const nodeLoads = sumNodeLoads(network, loads);
  const nodeCapacity = network.nodeCapacity.map((capacity) =>
    mulDivFloor(capacity, intersectionCapacityBps, BPS),
  );
  const nodeCongestionBps = nodeCapacity.map((capacity, node) =>
    computeCongestionBps(u32At(nodeLoads, node), capacity, congestion),
  );
  const costs = {
    network,
    loads,
    nodeCapacity,
    nodeCongestionBps,
    linkCongestionBps: network.linkCapacity.map((capacity, link) =>
      computeCongestionBps(
        u32At(loads.forward, link) + u32At(loads.backward, link),
        capacity,
        congestion,
      ),
    ),
    nodeDelay: Int32Array.from(network.nodeDelay, (delay, node) =>
      mulDivFloor(delay, u32At(nodeCongestionBps, node), BPS),
    ),
  };
  return { ...costs, arcTime: computeArcTimes(costs) };
}

interface CostsCacheEntry {
  readonly intersectionCapacityBps: number;
  readonly costs: TrafficCosts;
}

const COSTS_CACHE = new WeakMap<LinkLoads, CostsCacheEntry>();

/** 一组负荷在当前路网上的通行时间；负荷、路网和路口加成都没变时复用上次的结果。`loads` 不能再被修改。 */
export function getTrafficCosts(
  state: CitySimState,
  network: TrafficNetwork,
  loads: LinkLoads,
  config: BalanceConfig,
): TrafficCosts {
  const intersectionCapacityBps = getStateRewardMultiplyBps(state, 'intersection_capacity', config);
  const cached = COSTS_CACHE.get(loads);
  if (
    cached?.costs.network === network &&
    cached.intersectionCapacityBps === intersectionCapacityBps
  ) {
    return cached.costs;
  }
  const costs = buildTrafficCosts(
    network,
    alignLoads(loads, network),
    intersectionCapacityBps,
    config,
  );
  COSTS_CACHE.set(loads, { intersectionCapacityBps, costs });
  return costs;
}
