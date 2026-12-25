/** 每条进路的斑马线和停车线在哪里，以及它们让出来以后车道线从哪里开始。 */

import { ComputedMap } from './computed-map';
import { CHUNK_TILES, CHUNKS_PER_AXIS, MAP_SIZE, TOTAL_CHUNKS } from './map-camera';
import type { PathRange, SurfacePath } from './plane-geometry';
import { type RoadRoute, ROUTE_REACH, traceRoute } from './road-center-line';
import { RoadGraph } from './road-graph';
import {
  findOnward,
  isRoundabout,
  reverseOf,
  type RoadJunction,
  type RoadLeg,
  type RoadNetwork,
  type RoadNetworkInput,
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

/** 普通路的图，加上每条进路和车道线让出来的部分；后两样查到哪条腿才算哪条。 */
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
  /** 每个分块里的路最近在第几次改动时可能变过；之后没变过的分块里，算过的都还有效。 */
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
  far: RoutedLeg | undefined,
): RoadApproach | undefined {
  const { path, isDeadEnd } = route;
  const end = resolveEnd(leg, route);
  let stop = start + STOP_OFFSET;
  if (isDeadEnd && stop > end - DEAD_END_MARGIN) {
    if (junction.kind === 'roundabout') return undefined;
    stop = end - DEAD_END_MARGIN;
  }
  if (far && stop + far.start + STOP_OFFSET > path.length) stop = path.length / 2;
  const hasCrossing = start + STOP_OFFSET <= stop + EPSILON;
  const crossing: PathRange | null = hasCrossing ? [start, start + CROSSING_WIDTH] : null;
  return { junction, leg, path, crossing, stop, end };
}

/** 顺着 `leg` 走到前面最近的路口，返回从那个路口朝这边来的腿；太远或者没有路口时没有。 */
function findExitAhead(leg: RoadLeg): RoadLeg | undefined {
  let last = leg;
  let distance = leg.length;
  let onward = findOnward(leg);
  while (onward && distance <= ROUTE_REACH) {
    last = onward;
    distance += last.length;
    onward = findOnward(last);
  }
  return last.to.junction ? reverseOf(last) : undefined;
}

/** 一个分块里变了的格子占的范围。 */
interface TileBox {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

const chunkAxisOf = (at: number): number =>
  Math.min(CHUNKS_PER_AXIS - 1, Math.max(0, Math.floor(at / CHUNK_TILES)));

/** 这些格往四周 `CHANGE_REACH` 格以内的分块，按编号升序。 */
function listChunksNear(tiles: readonly number[]): number[] {
  const boxes = new Map<number, TileBox>();
  for (const tile of tiles) {
    const x = tile % MAP_SIZE;
    const y = (tile - x) / MAP_SIZE;
    const chunk = chunkIndexOfTile(tile);
    const box = boxes.get(chunk) ?? { minX: x, maxX: x, minY: y, maxY: y };
    boxes.set(chunk, box);
    box.minX = Math.min(box.minX, x);
    box.maxX = Math.max(box.maxX, x);
    box.minY = Math.min(box.minY, y);
    box.maxY = Math.max(box.maxY, y);
  }
  const near = new Set<number>();
  for (const { minX, maxX, minY, maxY } of boxes.values()) {
    for (let cy = chunkAxisOf(minY - CHANGE_REACH); cy <= chunkAxisOf(maxY + CHANGE_REACH); cy += 1)
      for (
        let cx = chunkAxisOf(minX - CHANGE_REACH);
        cx <= chunkAxisOf(maxX + CHANGE_REACH);
        cx += 1
      )
        near.add(cy * CHUNKS_PER_AXIS + cx);
  }
  return [...near].sort((a, b) => a - b);
}

/** 按腿记住算过的结果，腿所在的分块变过以后重算。 */
class LegMemo<T> {
  private readonly known = new WeakMap<RoadLeg, { readonly value: T; readonly revision: number }>();
  private readonly chunkRevisions: readonly number[];
  private readonly compute: (leg: RoadLeg) => T;

  constructor(chunkRevisions: readonly number[], compute: (leg: RoadLeg) => T) {
    this.chunkRevisions = chunkRevisions;
    this.compute = compute;
  }

  get(leg: RoadLeg): T {
    const revision = this.chunkRevisions[chunkIndexOfTile(leg.from.tile)] ?? 0;
    const known = this.known.get(leg);
    if (known?.revision === revision) return known.value;
    const value = this.compute(leg);
    this.known.set(leg, { value, revision });
    return value;
  }
}

/**
 * 随道路变化更新普通路的几何：图马上改好，进路和车道线等用到时才算，算过的留到附近的路变了为止。
 *
 * 每次更新给出新的 `plan`，没变的点、腿和进路还是原来的对象。
 */
export class RoadPlanner {
  private readonly graph: RoadGraph;
  private readonly chunkRevisions = new Array<number>(TOTAL_CHUNKS).fill(0);
  private readonly routed = new LegMemo(this.chunkRevisions, (leg) => this.routeExit(leg));
  private readonly resolved = new LegMemo(this.chunkRevisions, (leg) => this.resolveExit(leg));
  private readonly marked = new LegMemo(this.chunkRevisions, (leg) => this.findMarkStart(leg));
  private readonly approaches = new ComputedMap(
    (leg: RoadLeg) => this.resolved.get(leg),
    () => this.listLegs(),
  );
  private readonly markStarts = new ComputedMap(
    (leg: RoadLeg) => this.marked.get(leg),
    () => this.listLegs(),
  );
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
    const chunks = listChunksNear(this.graph.update(input));
    if (chunks.length === 0) return this.current;
    this.revision += 1;
    for (const chunk of chunks) this.chunkRevisions[chunk] = this.revision;
    this.current = this.publish();
    return this.current;
  }

  private publish(): RoadPlan {
    const { approaches, markStarts, revision, chunkRevisions } = this;
    return { network: this.graph.network, approaches, markStarts, revision, chunkRevisions };
  }

  private listLegs(): RoadLeg[] {
    return [...this.current.network.nodes.values()].flatMap(({ legs }) => legs);
  }

  /** 从路口出去的腿才有路线，连接段没有。 */
  private routeExit(leg: RoadLeg): RoutedLeg | undefined {
    if (!leg.from.junction || this.current.network.innerLegs.has(leg)) return undefined;
    const route = traceRoute(leg);
    return { route, start: findCrossingStart(leg, route) };
  }

  private resolveExit(leg: RoadLeg): RoadApproach | undefined {
    const { junction } = leg.from;
    const routed = this.routed.get(leg);
    if (!junction || !routed) return undefined;
    const { farJunctionLeg } = routed.route;
    const far = farJunctionLeg ? this.routed.get(farJunctionLeg) : undefined;
    return resolveApproach(junction, leg, routed, far);
  }

  /** 从路口出去的腿自己让开；停车线可能退到后面几格里，那几格也让开。 */
  private findMarkStart(leg: RoadLeg): number | undefined {
    if (leg.from.junction) return this.measureClearance(leg);
    const exit = findExitAhead(leg);
    const clearance = exit && this.measureClearance(exit);
    if (!exit || clearance === undefined) return undefined;
    const span = this.routed.get(exit)?.route.spans.find(({ entry }) => entry === leg);
    return span && clearance > span.range[0] ? clearance - span.range[0] : undefined;
  }

  /** 从路口中心往外多远以内没有车道线。 */
  private measureClearance(exit: RoadLeg): number | undefined {
    if (!this.routed.get(exit)) return undefined;
    const approach = this.approaches.get(exit);
    // 太短的断头路整条都在环岛里面，上面什么线都不画
    return approach ? approach.stop + MARK_GAP : Number.POSITIVE_INFINITY;
  }
}

/** 从头算一份普通路的几何。 */
export function planRoads({ levelOf, ...input }: RoadNetworkInput): RoadPlan {
  return new RoadPlanner(levelOf).update(input);
}
