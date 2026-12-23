/**
 * 选中一栋楼、一段路或一个路口时，和它有关的车从哪来、到哪去。
 *
 * 按当天的出行和上一次发布的通行时间重新找路，只供画线，不改状态。楼只要找一次路；
 * 路段和路口要把各起点的路都找一遍，所以和分配一样分成小步做。
 */

import type { BalanceConfig } from './config/types';
import { addToGroup } from './grouping';
import { i32At, u16At } from './sim-helpers';
import type { CitySimState } from './sim-state';
import { getPublishedCosts } from './traffic-commuters';
import { prepareDayContext } from './traffic-day-context';
import { CityVersions } from './traffic-inputs';
import type { ExternalTrip } from './traffic-inputs';
import type { TrafficNetwork } from './traffic-network';
import { listObjectTrips } from './traffic-object-trips';
import type { TrafficDoor } from './traffic-places';
import { listSelectedArcs, selectRoad, traceTiles } from './traffic-road-selection';
import type { RoadSelection, TrafficFlowTarget } from './traffic-road-selection';
import { TrafficRouter } from './traffic-router';
import type { TrafficSearch } from './traffic-search';
import type { TrafficDayProgress } from './traffic-state';
import { forEachInSteps, repeatUntilCurrent } from './traffic-steps';
import type { TrafficSteps } from './traffic-steps';
import { getFlowTier } from './traffic-views';
import type { FlowTier } from './traffic-views';
import type { TrafficFrame } from './traffic-workspace';
import { prepareZoneAccess, takeShare } from './traffic-zone-access';
import type { ZoneAccess } from './traffic-zone-access';

/** 一次最多画多少条线。 */
export const MAX_FLOW_LINES = 64;

const FLOWS_PER_STEP = 32;
/** 横穿全城的一条线有几百格，展开比找路慢。 */
const LINES_PER_STEP = 8;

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
  readonly door: TrafficDoor;
  readonly trips: number;
}

/** 还没展开成格子的一条线。 */
interface RoutedFlow {
  readonly fromTile: number;
  readonly toTile: number;
  readonly arcCodes: readonly number[];
  trips: number;
}

const flowKey = ({ fromTile, toTile }: RoutedFlow): number => fromTile * 0x1_0000 + toTile;

/** 从粗到细，车次相同的按起点和终点排。 */
const compareFlows = (a: RoutedFlow, b: RoutedFlow): number =>
  b.trips - a.trips || flowKey(a) - flowKey(b);

/** 收集线条，起点和终点相同的合在一起。 */
class FlowCollector {
  private readonly network: TrafficNetwork;
  private readonly flows = new Map<number, RoutedFlow>();

  constructor(network: TrafficNetwork) {
    this.network = network;
  }

  add(flow: RoutedFlow): void {
    if (flow.trips <= 0) return;
    const key = flowKey(flow);
    const known = this.flows.get(key);
    if (known) known.trips += flow.trips;
    else this.flows.set(key, flow);
  }

  /** 挑出最粗的若干条，再展开成格子。 */
  *listThickest(): TrafficSteps<TrafficFlowLine[]> {
    const flows = [...this.flows.values()];
    const thickest: RoutedFlow[] = [];
    const consider = (i: number): void => {
      const flow = flows[i];
      if (!flow) return;
      const last = thickest[MAX_FLOW_LINES - 1];
      if (last && compareFlows(last, flow) < 0) return;
      const position = thickest.findIndex((other) => compareFlows(flow, other) < 0);
      thickest.splice(position < 0 ? thickest.length : position, 0, flow);
      if (thickest.length > MAX_FLOW_LINES) thickest.pop();
    };
    yield* forEachInSteps(flows.length, consider, FLOWS_PER_STEP);
    yield;
    const peak = thickest[0]?.trips ?? 0;
    const lines: TrafficFlowLine[] = [];
    const draw = (i: number): void => {
      const flow = thickest[i];
      if (!flow) return;
      const { arcCodes, fromTile, toTile, trips } = flow;
      const tiles = traceTiles(this.network, arcCodes, fromTile, toTile);
      lines.push({ tiles, trips, tier: getFlowTier(trips, peak) });
    };
    yield* forEachInSteps(thickest.length, draw, LINES_PER_STEP);
    return lines;
  }
}

/** 同一段路上的门口合成一条线，画到车次最多的那个门口。 */
function mergeByLink(flows: readonly DoorFlow[]): DoorFlow[] {
  const groups = new Map<number, DoorFlow[]>();
  for (const flow of flows) {
    if (flow.door.link >= 0 && flow.trips > 0) addToGroup(groups, flow.door.link, flow);
  }
  return [...groups.values()].map((group) => ({
    door: group.reduce((a, b) => (b.trips > a.trips ? b : a)).door,
    trips: group.reduce((sum, { trips }) => sum + trips, 0),
  }));
}

/** 查选中的路时，一个大区里从代表节点出发的线条。 */
class ZoneFlows {
  private readonly search: TrafficSearch;
  private readonly road: RoadSelection;
  private readonly collector: FlowCollector;
  private readonly access: ZoneAccess;
  private readonly fromTile: number;
  /** 代表节点之间的车每天经过选中的各段路多少次，按离开和开回代表节点的方向分开。 */
  private readonly trunkTrips = new Map<number, { away: number; back: number }>();

  constructor(
    search: TrafficSearch,
    center: number,
    road: RoadSelection,
    collector: FlowCollector,
    access: ZoneAccess,
  ) {
    this.search = search;
    this.road = road;
    this.collector = collector;
    this.access = access;
    this.fromTile = u16At(search.costs.network.graph.nodeTile, center);
  }

  /** 和另一个大区之间的车；`isListed` 为 false 时只统计，线条由另一头的大区画。 */
  addTrunk(
    toTile: number,
    { away, back }: { readonly away: number; readonly back: number },
    to: ZoneAccess,
    isListed: boolean,
  ): void {
    const arcCodes = this.search.routeTo(toTile)?.arcCodes ?? [];
    let trips = 0;
    for (const arcCode of this.selectArcs(arcCodes, toTile)) {
      const far = to.at(arcCode ^ 1);
      const near = this.access.at(arcCode);
      const passing = {
        away: away - takeShare(away, far.beyondInbound, to.inbound),
        back: back - takeShare(back, far.beyondOutbound, to.outbound),
      };
      const totals = this.trunkTrips.get(arcCode) ?? { away: 0, back: 0 };
      totals.away += passing.away;
      totals.back += passing.back;
      this.trunkTrips.set(arcCode, totals);
      const turned =
        takeShare(passing.away, near.beyondOutbound, this.access.outbound) +
        takeShare(passing.back, near.beyondInbound, this.access.inbound);
      trips = Math.max(trips, passing.away + passing.back - turned);
    }
    if (isListed) this.collector.add({ fromTile: this.fromTile, toTile, arcCodes, trips });
  }

  /** 本区一个门口和代表节点之间的车，去掉在选中的路上来回走的部分；要等各大区都加过以后才能算。 */
  addDoor(toTile: number, outbound: number, inbound: number): void {
    const arcCodes = this.search.routeTo(toTile)?.arcCodes ?? [];
    let trips = 0;
    for (const arcCode of this.selectArcs(arcCodes, toTile)) {
      const { away, back } = this.trunkTrips.get(arcCode) ?? { away: 0, back: 0 };
      const turned =
        takeShare(outbound, Math.min(away, this.access.outbound), this.access.outbound) +
        takeShare(inbound, Math.min(back, this.access.inbound), this.access.inbound);
      trips = Math.max(trips, outbound + inbound - turned);
    }
    this.collector.add({ fromTile: this.fromTile, toTile, arcCodes, trips });
  }

  private selectArcs(arcCodes: readonly number[], toTile: number): readonly number[] {
    const { network } = this.search.costs;
    return listSelectedArcs(this.road, arcCodes, () =>
      traceTiles(network, arcCodes, this.fromTile, toTile),
    );
  }
}

/** 一次查询用到的表、找路的对象和收集到的线。 */
interface QueryFrame extends TrafficFrame {
  readonly collector: FlowCollector;
}

function* traceObject(
  { context, router, collector }: QueryFrame,
  objectId: number,
  config: BalanceConfig,
): TrafficSteps {
  const found = yield* listObjectTrips(context, objectId, config);
  const fromTile = found?.door.tile ?? -1;
  if (!found || fromTile < 0) return;
  const search = yield* router.searchFromTile(fromTile);
  const flows = mergeByLink(
    found.trips.map(({ door, roundTrips }) => ({ door, trips: roundTrips * 2 })),
  );
  yield;
  const collect = (i: number): void => {
    const flow = flows[i];
    if (!flow) return;
    const toTile = flow.door.tile;
    const arcCodes = search.routeTo(toTile)?.arcCodes;
    if (arcCodes) collector.add({ fromTile, toTile, arcCodes, trips: flow.trips });
  };
  yield* forEachInSteps(flows.length, collect, FLOWS_PER_STEP);
}

/** 按大区汇总的车：每个大区从代表节点找一次路。 */
function* traceZones(
  { context, router, collector }: QueryFrame,
  road: RoadSelection,
): TrafficSteps {
  const { centers, doorsByZone } = context;
  const { nodeTile } = router.costs.network.graph;
  const access = yield* prepareZoneAccess(context, router);
  for (const [zone, zoneAccess] of access.entries()) {
    const center = i32At(centers.node, zone);
    if (center < 0) continue;
    const search = yield* router.searchFromNode(center);
    const flows = new ZoneFlows(search, center, road, collector, zoneAccess);
    const addTarget = (target: number): void => {
      const to = access[target];
      const node = i32At(centers.node, target);
      if (!to || node < 0 || target === zone) return;
      const trips = {
        away: context.tripsBetween(zone, target),
        back: context.tripsBetween(target, zone),
      };
      if (trips.away + trips.back === 0) return;
      flows.addTrunk(u16At(nodeTile, node), trips, to, target > zone);
    };
    yield* forEachInSteps(access.length, addTarget, FLOWS_PER_STEP);
    const doors = doorsByZone[zone] ?? [];
    const addDoor = (i: number): void => {
      const zoneDoor = doors[i];
      if (zoneDoor) flows.addDoor(zoneDoor.door.tile, zoneDoor.outbound, zoneDoor.inbound);
    };
    yield* forEachInSteps(doors.length, addDoor, FLOWS_PER_STEP);
    yield;
  }
}

/** 从一个门口出发、从门口到门口找路的车里，经过选中的路的那些。 */
function* traceDoor(
  { router, collector }: QueryFrame,
  road: RoadSelection,
  from: TrafficDoor,
  flows: readonly DoorFlow[],
): TrafficSteps {
  const merged = mergeByLink(flows);
  if (merged.length === 0) return;
  const doors = merged.map(({ door }) => door);
  const routes = yield* router.findRoutes(from, doors);
  const { network } = router.costs;
  merged.forEach(({ door, trips }, i) => {
    const arcCodes = routes[i]?.arcCodes ?? [];
    const trace = (): number[] => traceTiles(network, arcCodes, from.tile, door.tile);
    if (listSelectedArcs(road, arcCodes, trace).length === 0) return;
    collector.add({ fromTile: from.tile, toTile: door.tile, arcCodes, trips });
  });
}

/** 分大区时从门口到门口找路的车几乎都不出本区，只看选中的路所在的大区；不分大区时要看全城。 */
function* traceDoors(
  frame: QueryFrame,
  road: RoadSelection,
  { isDoorToDoor }: TrafficDayProgress,
): TrafficSteps {
  const { context } = frame;
  const { residentialSlots } = context.inputs.places.index;
  const isRelevant = ({ tile, zone }: TrafficDoor): boolean =>
    tile >= 0 && (isDoorToDoor || road.zones.has(zone));
  const slots: number[] = [];
  yield* forEachInSteps(residentialSlots.length, (i) => {
    const slot = i32At(residentialSlots, i);
    if (isRelevant(context.inputs.placeAt(slot).door)) slots.push(slot);
  });
  for (const slot of slots) {
    const flows = context
      .listDirectTrips(slot)
      .map(({ door, roundTrips }) => ({ door, trips: roundTrips * 2 }));
    yield* traceDoor(frame, road, context.inputs.placeAt(slot).door, flows);
    yield;
  }
  for (const { from, targets } of context.listExternalDepartures()) {
    if (isRelevant(from)) yield* traceDoor(frame, road, from, targets);
    yield;
  }
}

function* analyze(
  state: CitySimState,
  target: TrafficFlowTarget,
  config: BalanceConfig,
  externalTrips: readonly ExternalTrip[],
): TrafficSteps<readonly TrafficFlowLine[]> {
  const { day } = state.traffic;
  if (!day) return [];
  const context = yield* prepareDayContext(state, day, externalTrips, config);
  const router = new TrafficRouter(getPublishedCosts(state, config));
  yield;
  const { network } = context.inputs.places;
  const collector = new FlowCollector(network);
  const frame = { context, router, collector };
  const road = yield* selectRoad(state, network, target);
  if (road) {
    yield* traceZones(frame, road);
    yield* traceDoors(frame, road, day);
  } else if (target.kind === 'object') {
    yield* traceObject(frame, target.objectId, config);
  }
  return yield* collector.listThickest();
}

/** 分析一个对象的车流去向；反复调用 `run` 直到返回 true，再取 `getLines`。 */
export class TrafficFlowQuery {
  private readonly steps: TrafficSteps<readonly TrafficFlowLine[]>;
  private lines: readonly TrafficFlowLine[] | null = null;

  constructor(
    state: CitySimState,
    target: TrafficFlowTarget,
    config: BalanceConfig,
    externalTrips: readonly ExternalTrip[] = [],
  ) {
    this.steps = repeatUntilCurrent(() => ({
      steps: analyze(state, target, config, externalTrips),
      isCurrent: new CityVersions(state, config).isCurrent,
    }));
  }

  /** 接着分析，没有时间就停下；返回是否已做完。中途城里有变化时从头再来。 */
  run(hasTime: () => boolean): boolean {
    while (!this.lines) {
      const step = this.steps.next();
      if (step.done) this.lines = step.value;
      else if (!hasTime()) return false;
    }
    return true;
  }

  /** 最粗的若干条线，从粗到细；还没做完时为空。 */
  getLines(): readonly TrafficFlowLine[] {
    return this.lines ?? [];
  }
}
