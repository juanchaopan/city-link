/** 每条进路的斑马线和停车线在哪里，以及它们让出来以后车道线从哪里开始。 */

import { MAP_SIZE, TOTAL_CHUNKS } from './map-camera';
import type { PathRange, SurfacePath } from './plane-geometry';
import { type RoadRoute, traceRoute } from './road-center-line';
import { RoadGraph } from './road-graph';
import {
  isRoundabout,
  listNodeKeysOfChunk,
  type RoadJunction,
  type RoadLeg,
  type RoadNetwork,
  type RoadNetworkInput,
  type RoadNode,
  type RoadSurfaceLevel,
  turnStepsBetween,
} from './road-network';
import { chunkIndexOfTile } from './road-projection';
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
  /** 第几次改动后的结果；每改一次加一。 */
  readonly revision: number;
  /** 每个分块里的路最近在第几次改动时重算过；没重算的分块里什么都没变。 */
  readonly chunkRevisions: readonly number[];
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
/**
 * 一格的路变了，最远影响多少格外的停车线；比路线看得到的距离多出几格，不超过一个分块。
 *
 * 停车线只看自己这条路到下一个路口为止，以及两头路口上别的腿。
 */
const CHANGE_REACH = 12;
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

/** 停车线可能退到后面几格里，沿路列出每一格的车道线从多远开始。 */
function listMarkStarts(
  leg: RoadLeg,
  { spans }: RoadRoute,
  markStart: number,
): (readonly [RoadLeg, number])[] {
  const cleared: (readonly [RoadLeg, number])[] = [[leg, markStart]];
  for (const { entry, range } of spans) {
    if (markStart <= range[0]) break;
    cleared.push([entry, markStart - range[0]]);
  }
  return cleared;
}

/** 这些格往四周 `CHANGE_REACH` 格以内的分块。 */
function listChunksNear(tiles: Iterable<number>): number[] {
  const isNear = new Array<boolean>(TOTAL_CHUNKS).fill(false);
  const offsets = [-CHANGE_REACH, 0, CHANGE_REACH];
  const corners = offsets.flatMap((dx) => offsets.map((dy) => ({ dx, dy })));
  for (const tile of tiles) {
    const tileX = tile % MAP_SIZE;
    const tileY = Math.floor(tile / MAP_SIZE);
    for (const { dx, dy } of corners) {
      const x = tileX + dx;
      const y = tileY + dy;
      const isInside = x >= 0 && y >= 0 && x < MAP_SIZE && y < MAP_SIZE;
      if (isInside) isNear[chunkIndexOfTile(y * MAP_SIZE + x)] = true;
    }
  }
  return isNear.flatMap((near, chunk) => (near ? [chunk] : []));
}

/**
 * 随道路变化更新普通路的几何，只重算变了的一片。
 *
 * 每次更新给出新的 `plan`，没变的点、腿和进路还是原来的对象。
 */
export class RoadPlanner {
  private readonly graph: RoadGraph;
  private readonly routed = new Map<RoadLeg, RoutedLeg>();
  private readonly approaches = new Map<RoadLeg, RoadApproach>();
  private readonly markStarts = new Map<RoadLeg, number>();
  /** 每条进路让开了哪些格的车道线，重算时先收回。 */
  private readonly cleared = new Map<RoadLeg, readonly RoadLeg[]>();
  private readonly chunkRevisions = new Array<number>(TOTAL_CHUNKS).fill(0);
  private revision = 0;
  private current: RoadPlan;

  constructor(levelOf: (tile: number) => RoadSurfaceLevel) {
    this.graph = new RoadGraph(levelOf);
    this.current = this.publish();
  }

  get plan(): RoadPlan {
    return this.current;
  }

  /** 按最新的道路更新；普通路没变时还是原来的 `plan`。 */
  update(input: Omit<RoadNetworkInput, 'levelOf'>): RoadPlan {
    const { tiles, droppedLegs } = this.graph.update(input);
    const chunks = listChunksNear(tiles);
    if (chunks.length === 0) return this.current;
    this.revision += 1;
    for (const chunk of chunks) this.chunkRevisions[chunk] = this.revision;
    for (const leg of droppedLegs) this.forget(leg);
    const { nodes } = this.graph.network;
    this.resolve(
      chunks.flatMap((chunk) => listNodeKeysOfChunk(chunk).flatMap((key) => nodes.get(key) ?? [])),
    );
    this.current = this.publish();
    return this.current;
  }

  private publish(): RoadPlan {
    const { approaches, markStarts, revision, chunkRevisions } = this;
    return { network: this.graph.network, approaches, markStarts, revision, chunkRevisions };
  }

  private forget(leg: RoadLeg): void {
    for (const entry of this.cleared.get(leg) ?? []) this.markStarts.delete(entry);
    this.cleared.delete(leg);
    this.routed.delete(leg);
    this.approaches.delete(leg);
  }

  private resolve(nodes: readonly RoadNode[]): void {
    const { innerLegs } = this.graph.network;
    const exits: RoadLeg[] = [];
    for (const { legs, junction } of nodes) {
      for (const leg of legs) {
        this.forget(leg);
        if (junction && !innerLegs.has(leg)) exits.push(leg);
      }
    }
    for (const leg of exits) {
      const route = traceRoute(leg);
      this.routed.set(leg, { route, start: findCrossingStart(leg, route) });
    }
    for (const leg of exits) this.resolveExit(leg);
  }

  private resolveExit(leg: RoadLeg): void {
    const routedLeg = this.routed.get(leg);
    const { junction } = leg.from;
    if (!routedLeg || !junction) return;
    const approach = resolveApproach(junction, leg, routedLeg, this.routed);
    if (approach) this.approaches.set(leg, approach);
    // 太短的断头路整条都在环岛里面，上面什么线都不画
    const markStart = approach ? approach.stop + MARK_GAP : Number.POSITIVE_INFINITY;
    const cleared = listMarkStarts(leg, routedLeg.route, markStart);
    for (const [entry, start] of cleared) this.markStarts.set(entry, start);
    this.cleared.set(
      leg,
      cleared.map(([entry]) => entry),
    );
  }
}

/** 从头算一份普通路的几何。 */
export function planRoads({ levelOf, ...input }: RoadNetworkInput): RoadPlan {
  return new RoadPlanner(levelOf).update(input);
}
