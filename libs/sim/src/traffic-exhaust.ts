/** 拥堵的路段和路口排出的尾气：按上一次发布的负荷算，作为环境分的扣分来源。 */

import { setCongestionExhaustSources } from './city-utilities-env';
import type { CongestionExhaustSource } from './city-utilities-env';
import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import { u16At, u32At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { getPublishedCosts } from './traffic-commuters';
import type { TrafficCosts } from './traffic-costs';
import { getLinkTiles } from './traffic-network';

/**
 * 沿一段路每隔一个影响半径放一个来源。
 *
 * 来源的影响互相叠加，每格都放会把扣分放大好几倍，也让长路比短路更脏。
 */
function listLinkSourceTiles(tiles: Uint16Array, spacing: number): number[] {
  const count = Math.max(1, floorDiv(tiles.length + floorDiv(spacing, 2), spacing));
  return Array.from({ length: count }, (_, i) =>
    u16At(tiles, floorDiv((2 * i + 1) * tiles.length, 2 * count)),
  );
}

/** 列出全部尾气来源；不堵的路段和路口没有。 */
export function listExhaustSources(
  { network, linkCongestionBps, nodeCongestionBps }: TrafficCosts,
  config: BalanceConfig,
): CongestionExhaustSource[] {
  const { minBps } = config.traffic.congestion;
  const { radius } = config.growth.environment.sources.congestionExhaustMax;
  const sources: CongestionExhaustSource[] = [];
  linkCongestionBps.forEach((congestionBps, link) => {
    if (congestionBps <= minBps) return;
    for (const tileIndex of listLinkSourceTiles(getLinkTiles(network, link), radius)) {
      sources.push({ tileIndex, congestionBps });
    }
  });
  nodeCongestionBps.forEach((congestionBps, node) => {
    if (congestionBps <= minBps || u32At(network.nodeCapacity, node) === 0) return;
    sources.push({ tileIndex: u16At(network.graph.nodeTile, node), congestionBps });
  });
  return sources;
}

const APPLIED_COSTS = new WeakMap<CitySimState, TrafficCosts>();

/** 发布的负荷或路网变化后更新尾气来源；读档后第一次调用也会补上。 */
export function ensureTrafficExhaustFresh(state: CitySimState, config: BalanceConfig): void {
  const costs = getPublishedCosts(state, config);
  if (APPLIED_COSTS.get(state) === costs) return;
  const hasApplied = APPLIED_COSTS.has(state);
  APPLIED_COSTS.set(state, costs);
  const sources = listExhaustSources(costs, config);
  // 一直没有尾气时不用惊动环境分
  if (!hasApplied && sources.length === 0) return;
  setCongestionExhaustSources(state, sources);
}
