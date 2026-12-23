/**
 * 选中一栋楼、一段路或一个路口时，和它有关的车从哪来、到哪去。
 *
 * 按当天的出行和上一次发布的通行时间重新找路，只供画线，不改状态。楼只要找一次路；
 * 路段和路口要把各大区的路都找一遍，所以和分配一样可以分片做。
 */

import type { SyncFacilityObject } from '@city-link/protocol';
import type { BalanceConfig } from './config/types';
import { addToGroup } from './grouping';
import { i32At, u16At, u32At, u8At } from './sim-helpers';
import { ROAD_LAYER_KIND } from './sim-state';
import type { CitySimState } from './sim-state';
import { tileXOf, tileYOf } from './terrain-view';
import { getPublishedCosts } from './traffic-commuters';
import { DayContext } from './traffic-day-context';
import { getLinkTiles, trafficZoneOfTile } from './traffic-network';
import type { TrafficNetwork } from './traffic-network';
import { listObjectTrips } from './traffic-object-trips';
import { TrafficSearch } from './traffic-search';
import { TRAFFIC_ZONE_COUNT } from './traffic-state';
import { getFlowTier } from './traffic-views';
import type { FlowTier } from './traffic-views';
import type { TrafficSteps } from './traffic-workspace';

/** 一次最多画多少条线。 */
export const MAX_FLOW_LINES = 64;

/** 选中的对象。 */
export type TrafficFlowTarget =
  /** 楼、奖励建筑，或者匝道和立交。 */
  | { readonly kind: 'object'; readonly objectId: number }
  /** 路段或路口上的任意一格；高架和高速要写明层（`ROAD_LAYER_KIND`），不写是地面普通道路。 */
  | { readonly kind: 'road'; readonly tile: number; readonly layer?: number };

/** 一条车流线。 */
export interface TrafficFlowLine {
  /** 从一头到另一头依次经过的路面格。 */
  readonly tiles: readonly number[];
  /** 每天的车次，两个方向合计。 */
  readonly trips: number;
  /** 和最粗的一条相比。 */
  readonly tier: FlowTier;
}

/** 去一个门口的车次，两个方向合计。 */
interface DoorFlow {
  readonly tile: number;
  readonly trips: number;
}

/** 选中的路：路口是一格，其余是若干段路。 */
interface RoadSelection {
  readonly links: ReadonlySet<number>;
  /** 选中的是路口时的那一格，否则为 -1。 */
  readonly intersectionTile: number;
}

function isTileInside(tile: number, rect: SyncFacilityObject): boolean {
  const x = tileXOf(tile) - rect.anchorX;
  const y = tileYOf(tile) - rect.anchorY;
  return x >= 0 && x < rect.width && y >= 0 && y < rect.depth;
}

function findLinks(
  network: TrafficNetwork,
  accepts: (link: number, tiles: Uint16Array) => boolean,
): Set<number> {
  const links = new Set<number>();
  for (let link = 0; link < network.linkCount; link++) {
    if (accepts(link, getLinkTiles(network, link))) links.add(link);
  }
  return links;
}

/** 找出选中的是哪几段路；选中的不是路、匝道或立交时返回 undefined。 */
function selectRoad(
  state: CitySimState,
  network: TrafficNetwork,
  target: TrafficFlowTarget,
): RoadSelection | undefined {
  if (target.kind === 'object') {
    const facility = state.facilities.get(target.objectId);
    if (facility?.kind !== 'transport_facility') return undefined;
    const links = findLinks(network, (_, tiles) =>
      tiles.some((tile) => isTileInside(tile, facility)),
    );
    return { links, intersectionTile: -1 };
  }
  const { tile, layer = ROAD_LAYER_KIND.GROUND_NORMAL } = target;
  const links = findLinks(
    network,
    (link, tiles) => u8At(network.keys.layer, link) === layer && tiles.includes(tile),
  );
  const isIntersection = network.graph.nodeTile.some(
    (nodeTile, node) =>
      nodeTile === tile &&
      u8At(network.graph.nodeLayer, node) === layer &&
      u32At(network.nodeCapacity, node) > 0,
  );
  return { links, intersectionTile: isIntersection ? tile : -1 };
}

/** 一条路是否经过选中的路段或路口。 */
function passesRoad(
  { links, intersectionTile }: RoadSelection,
  arcCodes: readonly number[],
  trace: () => readonly number[],
): boolean {
  if (!arcCodes.some((arcCode) => links.has(arcCode >> 1))) return false;
  return intersectionTile < 0 || trace().includes(intersectionTile);
}

/** 把一串路段展开成格子，两头截到起点和终点为止。 */
function traceTiles(
  network: TrafficNetwork,
  arcCodes: readonly number[],
  fromTile: number,
  toTile: number,
): number[] {
  const tiles: number[] = [];
  for (const arcCode of arcCodes) {
    const linkTiles = [...getLinkTiles(network, arcCode >> 1)];
    if ((arcCode & 1) !== 0) linkTiles.reverse();
    // 相邻两段共用路口那一格
    if (linkTiles[0] === tiles[tiles.length - 1]) linkTiles.shift();
    tiles.push(...linkTiles);
  }
  const start = Math.max(0, tiles.indexOf(fromTile));
  const end = tiles.lastIndexOf(toTile);
  return tiles.slice(start, end < start ? tiles.length : end + 1);
}

/** 同一段路上的门口合成一条线，画到车次最多的那个门口。 */
function mergeByLink(network: TrafficNetwork, flows: readonly DoorFlow[]): DoorFlow[] {
  const groups = new Map<number, DoorFlow[]>();
  for (const flow of flows) {
    const link = flow.tile < 0 ? 0 : u32At(network.tileLink, flow.tile);
    if (link > 0 && flow.trips > 0) addToGroup(groups, link, flow);
  }
  return [...groups.values()].map((group) => ({
    tile: group.reduce((a, b) => (b.trips > a.trips ? b : a)).tile,
    trips: group.reduce((sum, { trips }) => sum + trips, 0),
  }));
}

/** 从一个大区的代表节点开往其他大区的车，以及它和本区各门口之间的车。 */
function listZoneFlows(context: DayContext, network: TrafficNetwork, zone: number): DoorFlow[] {
  const flows = (context.doorsByZone[zone] ?? []).map(({ door, outbound, inbound }) => ({
    tile: door.tile,
    trips: outbound + inbound,
  }));
  context.centers.node.forEach((node, target) => {
    // 两个大区之间往返的车只在编号小的一头数一次
    if (node < 0 || target <= zone) return;
    const trips = context.tripsBetween(zone, target) + context.tripsBetween(target, zone);
    flows.push({ tile: u16At(network.graph.nodeTile, node), trips });
  });
  return flows;
}

/** 收集线条，起点和终点相同的合在一起。 */
class FlowCollector {
  private readonly flows = new Map<number, { readonly tiles: readonly number[]; trips: number }>();

  add(fromTile: number, toTile: number, trips: number, trace: () => readonly number[]): void {
    const key = fromTile * 0x1_0000 + toTile;
    const flow = this.flows.get(key) ?? { tiles: trace(), trips: 0 };
    flow.trips += trips;
    this.flows.set(key, flow);
  }

  /** 最粗的若干条，从粗到细；车次相同的按起点和终点排。 */
  listThickest(): TrafficFlowLine[] {
    const flows = [...this.flows]
      .sort(([keyA, a], [keyB, b]) => b.trips - a.trips || keyA - keyB)
      .slice(0, MAX_FLOW_LINES)
      .map(([, flow]) => flow);
    const peak = flows[0]?.trips ?? 0;
    return flows.map(({ tiles, trips }) => ({ tiles, trips, tier: getFlowTier(trips, peak) }));
  }
}

/** 分析一个对象的车流去向；反复调用 `run` 直到返回 true，再取 `getLines`。 */
export class TrafficFlowQuery {
  private readonly state: CitySimState;
  private readonly target: TrafficFlowTarget;
  private readonly config: BalanceConfig;
  private collector = new FlowCollector();
  private context: DayContext | null = null;
  private steps: TrafficSteps | null = null;

  constructor(state: CitySimState, target: TrafficFlowTarget, config: BalanceConfig) {
    this.state = state;
    this.target = target;
    this.config = config;
  }

  /** 接着分析，没有时间就停下；返回是否已做完。中途城里有变化时从头再来。 */
  run(hasTime: () => boolean): boolean {
    if (!this.steps || this.context?.isStale()) this.steps = this.analyze();
    do {
      if (this.steps.next().done) return true;
    } while (hasTime());
    return false;
  }

  /** 最粗的若干条线，从粗到细。 */
  getLines(): TrafficFlowLine[] {
    return this.collector.listThickest();
  }

  private *analyze(): TrafficSteps {
    const { state, config, target } = this;
    const { day } = state.traffic;
    this.collector = new FlowCollector();
    if (!day) return;
    const context = new DayContext(state, day, [], config);
    this.context = context;
    const search = new TrafficSearch(getPublishedCosts(state, config));
    const road = selectRoad(state, context.inputs.places.network, target);
    if (road) {
      yield* this.traceZones(context, search, road);
      yield* this.traceHomes(context, search, road);
    } else if (target.kind === 'object') {
      yield* this.traceObject(context, search, target.objectId);
    }
  }

  private *traceObject(context: DayContext, search: TrafficSearch, objectId: number): TrafficSteps {
    const found = listObjectTrips(context, objectId, this.config);
    if (!found || found.door.tile < 0) return;
    search.beginAtTile(found.door.tile, null);
    while (!search.runBatch()) yield;
    const flows = found.trips.map(({ door, roundTrips }) => ({
      tile: door.tile,
      trips: roundTrips * 2,
    }));
    this.collect(search, found.door.tile, flows);
  }

  private *traceZones(
    context: DayContext,
    search: TrafficSearch,
    road: RoadSelection,
  ): TrafficSteps {
    const { network } = context.inputs.places;
    for (let zone = 0; zone < TRAFFIC_ZONE_COUNT; zone++) {
      const node = i32At(context.centers.node, zone);
      if (node < 0) continue;
      search.beginAtNode(node);
      while (!search.runBatch()) yield;
      const flows = listZoneFlows(context, network, zone);
      this.collect(search, u16At(network.graph.nodeTile, node), flows, road);
      yield;
    }
  }

  /** 从门口到门口找路的车几乎都不出本区，所以只看选中的路所在的大区。 */
  private *traceHomes(
    context: DayContext,
    search: TrafficSearch,
    road: RoadSelection,
  ): TrafficSteps {
    const { network, index } = context.inputs.places;
    const roadTiles = [...road.links].flatMap((link) => [...getLinkTiles(network, link)]);
    const zones = new Set(roadTiles.map(trafficZoneOfTile));
    for (const slot of index.residentialSlots) {
      const { door } = context.inputs.placeAt(slot);
      if (door.tile < 0 || !zones.has(door.zone)) continue;
      const flows = context
        .listDirectTrips(slot)
        .map((trip) => ({ tile: trip.door.tile, trips: trip.roundTrips * 2 }));
      search.beginAtTile(door.tile, door.zone);
      search.runAll();
      this.collect(search, door.tile, flows, road);
      yield;
    }
  }

  /** 把从起点到各门口的线收下来；给了 `road` 时只收经过它的。 */
  private collect(
    search: TrafficSearch,
    fromTile: number,
    flows: readonly DoorFlow[],
    road?: RoadSelection,
  ): void {
    const { network } = search.costs;
    for (const { tile, trips } of mergeByLink(network, flows)) {
      const arcCodes = search.routeTo(tile)?.arcCodes;
      if (!arcCodes) continue;
      const trace = (): number[] => traceTiles(network, arcCodes, fromTile, tile);
      if (road && !passesRoad(road, arcCodes, trace)) continue;
      this.collector.add(fromTile, tile, trips, trace);
    }
  }
}
