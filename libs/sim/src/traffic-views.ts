/**
 * 给界面读的交通结果：路段和路口的负荷、每条线和每个站坐车的人、每栋住宅的通勤。
 *
 * 都按上一次发布的结果算，用到时才算；负荷和客流在城里没变化时返回上次的同一个对象，
 * 界面按引用就能判断要不要重画。
 */

import type { BalanceConfig } from './config/types';
import { floorDiv } from './fixed-math';
import { u16At, u32At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { countDrivers, createTransitService, getPublishedCosts } from './traffic-commuters';
import type { TrafficCosts } from './traffic-costs';
import { sumNodeLoads } from './traffic-loads';
import { getLinkTiles } from './traffic-network';
import type { TransitMode } from './transit-lines';
import { getPeakSectionRiders, getTransitRidership } from './transit-ridership';
import type { TransitRidership } from './transit-ridership';

/** 线条的粗细：0 细、1 中、2 粗。 */
export type FlowTier = 0 | 1 | 2;

/** 两个路口或端点之间的一段路。 */
export interface TrafficLinkView {
  /** 从一头到另一头的全部格子。 */
  readonly tiles: Uint16Array;
  /** 沿 `tiles` 的先后开的负荷（PCU/游戏日）。 */
  readonly forward: number;
  /** 反方向的负荷。 */
  readonly backward: number;
  /** 两个方向合计的日容量，和两个方向负荷之和相比。 */
  readonly capacity: number;
  readonly congestionBps: number;
}

/** 一个路口。 */
export interface TrafficIntersectionView {
  readonly tile: number;
  readonly load: number;
  /** 已计入交通指挥中心的加成。 */
  readonly capacity: number;
  readonly congestionBps: number;
}

/** 全城的路段和路口。 */
export interface TrafficLoadView {
  readonly links: readonly TrafficLinkView[];
  readonly intersections: readonly TrafficIntersectionView[];
  /** 没有路可走的车次。 */
  readonly unroutedTrips: number;
}

/** 一条线每天坐车的人，来回算两次。 */
export interface TransitLineUsage {
  readonly lineId: number;
  readonly dailyRiders: number;
  /** 最挤一段每天的客流。 */
  readonly peakSectionRiders: number;
  /** 和坐的人最多的线相比。 */
  readonly tier: FlowTier;
}

/** 一个站每天上下车和换乘的人，几条线合用的站合在一起算。 */
export interface TransitStopUsage {
  readonly mode: TransitMode;
  /** 公交是站所在的路面格，地铁是站的锚点格。 */
  readonly tile: number;
  readonly dailyRiders: number;
}

/** 全城坐车的情况；暂停和没完工的线不列出。 */
export interface TransitUsageView {
  readonly lines: readonly TransitLineUsage[];
  readonly stops: readonly TransitStopUsage[];
}

/** 一栋住宅上班的人。 */
export interface HomeCommuteView {
  readonly residentialId: number;
  readonly commuters: number;
  /** 其中坐车的人。 */
  readonly riders: number;
  /** 按人数加权的平均通勤时间（游戏分）。 */
  readonly averageMinutes: number;
}

/** 和最大的一个相比分粗细：不到三分之一细，不到三分之二中，其余粗。 */
export function getFlowTier(value: number, peak: number): FlowTier {
  if (value * 3 >= peak * 2) return 2;
  return value * 3 >= peak ? 1 : 0;
}

/** 同一份来源只换算一次，之后返回同一个结果对象。 */
function readCached<TSource extends object, TView>(
  cache: WeakMap<TSource, TView>,
  source: TSource,
  build: () => TView,
): TView {
  const cached = cache.get(source);
  if (cached !== undefined) return cached;
  const view = build();
  cache.set(source, view);
  return view;
}

function buildLoadView(costs: TrafficCosts, unroutedTrips: number): TrafficLoadView {
  const { network, loads, linkCongestionBps, nodeCapacity, nodeCongestionBps } = costs;
  const nodeLoads = sumNodeLoads(network, loads);
  const links = Array.from({ length: network.linkCount }, (_, link) => ({
    tiles: getLinkTiles(network, link),
    forward: u32At(loads.forward, link),
    backward: u32At(loads.backward, link),
    capacity: u32At(network.linkCapacity, link),
    congestionBps: u32At(linkCongestionBps, link),
  }));
  const intersections: TrafficIntersectionView[] = [];
  nodeCapacity.forEach((capacity, node) => {
    if (capacity === 0) return;
    intersections.push({
      tile: u16At(network.graph.nodeTile, node),
      load: u32At(nodeLoads, node),
      capacity,
      congestionBps: u32At(nodeCongestionBps, node),
    });
  });
  return { links, intersections, unroutedTrips };
}

const LOAD_VIEW_CACHE = new WeakMap<TrafficCosts, TrafficLoadView>();

/** 全城路段和路口的负荷与容量。 */
export function getTrafficLoadView(state: CitySimState, config: BalanceConfig): TrafficLoadView {
  const costs = getPublishedCosts(state, config);
  return readCached(LOAD_VIEW_CACHE, costs, () =>
    buildLoadView(costs, state.traffic.published.unroutedTrips),
  );
}

function buildUsageView(ridership: TransitRidership): TransitUsageView {
  const { network, lineRiders, stopRiders } = ridership;
  const busiest = lineRiders.reduce((peak, riders) => Math.max(peak, riders), 1);
  return {
    lines: network.lines.map(({ id }, i) => ({
      lineId: id,
      dailyRiders: u32At(lineRiders, i),
      peakSectionRiders: getPeakSectionRiders(ridership, i),
      tier: getFlowTier(u32At(lineRiders, i), busiest),
    })),
    stops: network.stops.map(({ mode, tile }, i) => ({
      mode,
      tile,
      dailyRiders: u32At(stopRiders, i),
    })),
  };
}

const USAGE_VIEW_CACHE = new WeakMap<TransitRidership, TransitUsageView>();
const NO_TRANSIT_USAGE: TransitUsageView = { lines: [], stops: [] };

/** 每条线和每个站每天坐车的人。 */
export function getTransitUsageView(state: CitySimState, config: BalanceConfig): TransitUsageView {
  const ridership = getTransitRidership(state, config);
  if (!ridership) return NO_TRANSIT_USAGE;
  return readCached(USAGE_VIEW_CACHE, ridership, () => buildUsageView(ridership));
}

/** 每栋有人上班的住宅的通勤情况，按住宅编号升序。 */
export function listHomeCommutes(state: CitySimState, config: BalanceConfig): HomeCommuteView[] {
  const service = createTransitService(state, getPublishedCosts(state, config), config);
  const homes = new Map<number, { commuters: number; riders: number; minutes: number }>();
  for (const row of state.jobAssignments) {
    if (row.count <= 0) continue;
    const home = homes.get(row.residentialId) ?? { commuters: 0, riders: 0, minutes: 0 };
    home.commuters += row.count;
    home.riders += row.count - countDrivers(service, row);
    home.minutes += row.count * row.commuteMinutes;
    homes.set(row.residentialId, home);
  }
  return [...homes]
    .sort(([a], [b]) => a - b)
    .map(([residentialId, { commuters, riders, minutes }]) => ({
      residentialId,
      commuters,
      riders,
      averageMinutes: floorDiv(minutes, commuters),
    }));
}
