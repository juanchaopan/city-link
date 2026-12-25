/** 每条进路的斑马线和停车线在哪里，以及它们让出来以后车道线从哪里开始。 */

import type { PathRange, SurfacePath } from './plane-geometry';
import { type RoadRoute, traceRoute } from './road-center-line';
import {
  buildRoadNetwork,
  isRoundabout,
  type RoadJunction,
  type RoadLeg,
  type RoadNetwork,
  type RoadNetworkInput,
  turnStepsBetween,
} from './road-network';
import {
  BEND_REACH,
  CORNER_FILLET,
  CROSSING_WIDTH,
  MIN_CROSSING_START,
  RING_CROSSING_START,
  ROAD_SECTION,
  STOP_LINE_GAP,
  STOP_LINE_WIDTH,
} from './road-spec';

/** 路口的一条进路。距离都从路口中心沿 `path` 往外量，车从远处朝中心开。 */
export interface RoadApproach {
  readonly junction: RoadJunction;
  readonly leg: RoadLeg;
  /** 从路口中心往外的路中心线，往外看右手边是出口车道，左手边是进口车道。 */
  readonly path: SurfacePath;
  /** 斑马线占的一段；放不下时为 null。 */
  readonly crossing: PathRange | null;
  /** 停车线中心的位置。 */
  readonly stop: number;
  /** 路的尽头离路口中心多远；断头时算到路头，太远看不到头时是看到的最远处。 */
  readonly end: number;
}

/** 普通路的图，加上每条进路和车道线让出来的部分。 */
export interface RoadPlan {
  readonly network: RoadNetwork;
  /** 按从路口出去的腿索引；连接段没有进路。 */
  readonly approaches: ReadonlyMap<RoadLeg, RoadApproach>;
  /**
   * 车道线从多远开始画。
   *
   * 路口出去的腿从路口中心量；其余的格子按走进来的腿索引，从那条腿的中点往里量。
   */
  readonly markStarts: ReadonlyMap<RoadLeg, number>;
}

const STEP_ANGLE = Math.PI / 4;
const HALF_TURN_STEPS = 4;
/** 斑马线的起点到停车线中心。 */
const STOP_OFFSET = CROSSING_WIDTH + STOP_LINE_GAP;
/** 停车线后面留出立灯杆的地方，不能正好在弯道里。 */
const POLE_ALLOWANCE = 0.04;
/** 车道线离停车线中心这么远开始。 */
const MARK_GAP = STOP_LINE_WIDTH / 2 + 0.022;
/** 断头路上停车线离路头至少这么远。 */
const DEAD_END_MARGIN = 0.06;
const EPSILON = 1e-6;

/** 两条腿朝着彼此的边线，交在 `leg` 上离路口中心多远的地方。 */
export function edgeMeetingDistance(steps: number, ownHalf: number, otherHalf: number): number {
  const angle = steps * STEP_ANGLE;
  return (otherHalf + ownHalf * Math.cos(angle)) / Math.sin(angle);
}

/** 斑马线从哪里开始才在转角外面。 */
function findCornerClearance(leg: RoadLeg): number {
  if (isRoundabout(leg.from)) return RING_CROSSING_START;
  const { deckHalf } = ROAD_SECTION[leg.kind];
  return leg.from.legs.reduce((start, other) => {
    const clockwise = turnStepsBetween(leg, other);
    const steps = Math.min(clockwise, 2 * HALF_TURN_STEPS - clockwise);
    if (steps === 0 || steps >= HALF_TURN_STEPS) return start;
    const meeting = edgeMeetingDistance(steps, deckHalf, ROAD_SECTION[other.kind].deckHalf);
    return Math.max(start, meeting + CORNER_FILLET);
  }, MIN_CROSSING_START);
}

/** 斑马线和停车线碰到弯道时，整个挪到弯道外面。 */
function findCrossingStart(leg: RoadLeg, { spans }: RoadRoute): number {
  let start = findCornerClearance(leg);
  for (const { entry, range, isBend } of spans) {
    if (!isBend) continue;
    const bendStart = range[0] + entry.length / 2 - BEND_REACH;
    const reach = start + STOP_OFFSET + POLE_ALLOWANCE;
    // 曲线两头对称，弯道结束的地方离这一格的出口和开始的地方离入口一样远
    const exitHalf = entry.from.legs.find((other) => other !== entry)?.length ?? entry.length;
    const bendEnd = range[1] - exitHalf / 2 + BEND_REACH;
    if (reach > bendStart && start < bendEnd) start = bendEnd;
  }
  return start;
}

interface RoutedLeg {
  readonly route: RoadRoute;
  readonly start: number;
}

function resolveEnd(leg: RoadLeg, { path, isDeadEnd }: RoadRoute): number {
  return path.length + (isDeadEnd ? ROAD_SECTION[leg.kind].deckHalf : 0);
}

/** 停车线放不下就退到中点，断头路上停在路头里面；斑马线再放不下就不画。 */
function resolveApproach(
  junction: RoadJunction,
  leg: RoadLeg,
  { route, start }: RoutedLeg,
  routed: ReadonlyMap<RoadLeg, RoutedLeg>,
): RoadApproach | null {
  const { path, farJunctionLeg, isDeadEnd } = route;
  const end = resolveEnd(leg, route);
  let stop = start + STOP_OFFSET;
  if (isDeadEnd && stop > end - DEAD_END_MARGIN) {
    if (junction.kind === 'roundabout') return null;
    stop = end - DEAD_END_MARGIN;
  }
  const far = farJunctionLeg && routed.get(farJunctionLeg);
  if (far && stop + far.start + STOP_OFFSET > path.length) stop = path.length / 2;
  const hasCrossing = start + STOP_OFFSET <= stop + EPSILON;
  const crossing: PathRange | null = hasCrossing ? [start, start + CROSSING_WIDTH] : null;
  return { junction, leg, path, crossing, stop, end };
}

/** 停车线可能退到后面几格里，沿路把每一格的车道线都让开。 */
function clearMarksBehindStop(
  markStarts: Map<RoadLeg, number>,
  leg: RoadLeg,
  { spans }: RoadRoute,
  markStart: number,
): void {
  markStarts.set(leg, markStart);
  for (const { entry, range } of spans) {
    if (markStart <= range[0]) return;
    markStarts.set(entry, markStart - range[0]);
  }
}

export function planRoads(input: RoadNetworkInput): RoadPlan {
  const network = buildRoadNetwork(input);
  const routed = new Map<RoadLeg, RoutedLeg>();
  for (const leg of network.junctions.flatMap(({ nodes }) => nodes.flatMap(({ legs }) => legs))) {
    if (network.innerLegs.has(leg)) continue;
    const route = traceRoute(leg);
    routed.set(leg, { route, start: findCrossingStart(leg, route) });
  }
  const approaches = new Map<RoadLeg, RoadApproach>();
  const markStarts = new Map<RoadLeg, number>();
  for (const [leg, routedLeg] of routed) {
    const { junction } = leg.from;
    const approach = junction && resolveApproach(junction, leg, routedLeg, routed);
    if (approach) approaches.set(leg, approach);
    // 太短的断头路整条都在环岛里面，上面什么线都不画
    const markStart = approach ? approach.stop + MARK_GAP : Number.POSITIVE_INFINITY;
    clearMarksBehindStop(markStarts, leg, routedLeg.route, markStart);
  }
  return { network, approaches, markStarts };
}

/** 一个路口的全部进路，按点和方向的顺序。 */
export function listApproaches(plan: RoadPlan, { nodes }: RoadJunction): RoadApproach[] {
  return nodes
    .flatMap(({ legs }) => legs)
    .map((leg) => plan.approaches.get(leg))
    .filter((approach) => approach !== undefined);
}
