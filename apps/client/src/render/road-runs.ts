/** 把普通路拆成一条条有方向的路：从一个路口的停车线、接头或断头，开到下一个，并给出每条车道的走线。 */

import {
  measureSurfacePath,
  offsetPoint,
  type PathRange,
  sampleSurfaceBend,
  type SurfacePath,
  type SurfacePoint,
} from './plane-geometry';
import type { RoadPlan } from './road-approach';
import { isStraightThrough, ROUTE_REACH, traceThroughNode } from './road-center-line';
import { findOnward, levelAlong, reverseOf, type RoadLeg, type RoadNode } from './road-network';
import { BEND_REACH, ROAD_SECTION } from './road-spec';
import { surfaceToWorld } from './road-surface-draw';
import type { LaneSlot, LaneTrace } from './street-types';
import { createTrackPath } from './track-path';

/** 一条有方向的路；两头各让出一截给路口或接头。 */
export interface RoadRunShape {
  readonly legs: readonly RoadLeg[];
  readonly first: RoadLeg;
  readonly last: RoadLeg;
  readonly startTrim: number;
  readonly endTrim: number;
}

/** 接头两边各让出这么长（格），车在里面顺着曲线换到下一条路的车道上。 */
const JOINT_HALF = 0.3;
/** 停车线后面至少留这么长的路，才在那里设接头。 */
const JOINT_CLEARANCE = 0.4;
/** 两车道变四车道时，车道在格子中心前后这么远以内挪到位。 */
const TAPER_REACH = 0.3;
const TAPER_STATIONS: readonly number[] = [-1, -0.6, -0.2, 0.2, 0.6, 1];
const EPSILON = 1e-6;

/** 顺着 `first` 走到路口，路口的停车线压不压到出发的那一格。 */
function isUnderStopLine({ approaches }: RoadPlan, first: RoadLeg): boolean {
  let leg = first;
  let distance = leg.length;
  let onward = findOnward(leg);
  while (onward && distance < ROUTE_REACH) {
    leg = onward;
    distance += leg.length;
    onward = findOnward(leg);
  }
  const stop = leg.to.junction && approaches.get(reverseOf(leg))?.stop;
  return typeof stop === 'number' && distance <= stop + JOINT_HALF + JOINT_CLEARANCE;
}

function changesKind({ legs: [a, b] }: RoadNode): boolean {
  return a !== undefined && b !== undefined && a.kind !== b.kind;
}

/** 从几格出发，找出经过它们的全部有方向的路。 */
class RunTracer {
  readonly shapes: RoadRunShape[] = [];
  private readonly plan: RoadPlan;
  private readonly portTiles: ReadonlySet<number>;
  private readonly joints = new Map<RoadNode, boolean>();
  private readonly traced = new Set<RoadLeg>();

  constructor(plan: RoadPlan, portTiles: ReadonlySet<number>) {
    this.plan = plan;
    this.portTiles = portTiles;
  }

  traceThrough(node: RoadNode): void {
    if (this.isEnd(node)) {
      for (const leg of node.legs) {
        this.traceFrom(leg);
        this.traceFrom(reverseOf(this.collectLegs(leg).last));
      }
      return;
    }
    const [a, b] = node.legs;
    if (!a || !b) return;
    if (!this.traced.has(a)) this.traceInto(node, b);
    if (!this.traced.has(b)) this.traceInto(node, a);
  }

  /** 顺着 `back` 倒回去找到起点，再从起点走过 `node`。 */
  private traceInto(node: RoadNode, back: RoadLeg): void {
    const { legs, last } = this.collectLegs(back);
    if (this.isEnd(last.to)) {
      this.traceFrom(reverseOf(last));
      return;
    }
    // 首尾相接、中间没有路口的一圈，在编号最小的一格上设接头
    const start = legs.reduce((least, { to }) => (to.key < least.key ? to : least), node);
    this.joints.set(start, true);
    for (const leg of start.legs) this.traceFrom(leg);
  }

  /** 接头：接匝道的格子，和两车道变四车道的格子；停车线压到的几格不设。 */
  private isJoint(node: RoadNode): boolean {
    const known = this.joints.get(node);
    if (known !== undefined) return known;
    const isWanted =
      !node.junction &&
      (this.portTiles.has(node.key) || (node.legs.length === 2 && changesKind(node)));
    const isJoint = isWanted && !node.legs.some((leg) => isUnderStopLine(this.plan, leg));
    this.joints.set(node, isJoint);
    return isJoint;
  }

  private isEnd(node: RoadNode): boolean {
    return node.legs.length !== 2 || this.isJoint(node);
  }

  private collectLegs(first: RoadLeg): Pick<RoadRunShape, 'legs' | 'last'> {
    const legs = [first];
    let last = first;
    let onward = this.isEnd(first.to) ? undefined : findOnward(first);
    while (onward && onward !== first) {
      last = onward;
      legs.push(last);
      onward = this.isEnd(last.to) ? undefined : findOnward(last);
    }
    return { legs, last };
  }

  private traceFrom(first: RoadLeg): void {
    if (this.traced.has(first) || this.plan.network.innerLegs.has(first)) return;
    const { legs, last } = this.collectLegs(first);
    for (const leg of legs) this.traced.add(leg);
    const startTrim = this.resolveTrim(first);
    const endTrim = this.resolveTrim(reverseOf(last));
    if (startTrim === null || endTrim === null) return;
    const length = legs.reduce((sum, leg) => sum + leg.length, 0);
    if (length > startTrim + endTrim) {
      this.shapes.push({ legs, first, last, startTrim, endTrim });
    }
  }

  /** 从 `leg` 的起点出去的路，在起点让出多长；停车线放不下的断头路没有车。 */
  private resolveTrim(leg: RoadLeg): number | null {
    if (leg.from.junction) return this.plan.approaches.get(leg)?.stop ?? null;
    return this.isJoint(leg.from) ? JOINT_HALF : 0;
  }
}

/** 经过 `nodes` 的全部有方向的路；`portTiles` 是接匝道的格子。 */
export function traceRunsThrough(
  plan: RoadPlan,
  portTiles: ReadonlySet<number>,
  nodes: Iterable<RoadNode>,
): readonly RoadRunShape[] {
  const tracer = new RunTracer(plan, portTiles);
  for (const node of nodes) tracer.traceThrough(node);
  return tracer.shapes;
}

/** 整条都是四车道才分外侧和内侧，不然按一条车道开。 */
export function listLaneSlots({ legs }: RoadRunShape): readonly LaneSlot[] {
  return legs.every(({ kind }) => kind === 'four_lane') ? ['outer', 'inner'] : ['outer'];
}

/** 路中心线，和沿途要留意的地方。 */
interface RunCenter {
  readonly path: SurfacePath;
  /** 从哪里开始换成另一种宽度。 */
  readonly changes: readonly { readonly at: number; readonly to: RoadLeg }[];
  /** 每个弯从哪里到哪里。 */
  readonly bends: readonly PathRange[];
}

function traceCenter({ legs, first, last }: RoadRunShape): RunCenter {
  const middle = offsetPoint(first.from, first.unit, first.length / 2);
  const points: SurfacePoint[] = [
    first.from,
    { ...middle, z: levelAlong(first, first.length / 2) },
  ];
  const changes: { at: number; to: RoadLeg }[] = [];
  const bends: PathRange[] = [];
  let length = first.length / 2;
  legs.slice(1).forEach((leg, i) => {
    const entry = reverseOf(legs[i] ?? first);
    const through = traceThroughNode(entry, leg);
    const end = length + measureSurfacePath(through).length;
    if (entry.kind !== leg.kind) changes.push({ at: (length + end) / 2, to: leg });
    if (!isStraightThrough(entry, leg)) {
      bends.push([length + entry.length / 2 - BEND_REACH, end - leg.length / 2 + BEND_REACH]);
    }
    length = end;
    points.push(...through.slice(1));
  });
  points.push(last.to);
  return { path: measureSurfacePath(points), changes, bends };
}

function laneCenter({ kind }: RoadLeg, slot: LaneSlot): number {
  const [outer = 0, inner = outer] = ROAD_SECTION[kind].laneCenters;
  return slot === 'outer' ? outer : inner;
}

const smooth = (t: number): number => t * t * (3 - 2 * t);

/** 车道的走线，从起点让出来的地方画到终点让出来的地方。 */
export function traceRunLane(shape: RoadRunShape, slot: LaneSlot): LaneTrace {
  const { path, changes, bends } = traceCenter(shape);
  const from = shape.startTrim;
  const to = Math.max(from, path.length - shape.endTrim);
  const lateralAt = (at: number): number =>
    changes.reduce(
      (lateral, change) => {
        const t = Math.min(1, Math.max(0, (at - change.at) / (2 * TAPER_REACH) + 0.5));
        return lateral + (laneCenter(change.to, slot) - lateral) * smooth(t);
      },
      laneCenter(shape.first, slot),
    );
  const tapers = changes.flatMap(({ at }) => TAPER_STATIONS.map((t) => at + t * TAPER_REACH));
  const inner = [...path.distances, ...tapers]
    .filter((at) => at > from + EPSILON && at < to - EPSILON)
    .sort((a, b) => a - b);
  const stations = [from, ...inner, to];
  const points = stations.map((at) => {
    const { point, direction } = sampleSurfaceBend(path, at);
    return surfaceToWorld(offsetPoint(point, direction, 0, lateralAt(at)));
  });
  /** 中心线上的一处，在这条车道上离起点多远。 */
  const measureTo = (at: number): number => {
    const passed = points.filter((_, i) => (stations[i] ?? 0) <= at + EPSILON);
    return createTrackPath(passed).length;
  };
  return {
    path: createTrackPath(points),
    bends: bends.map(([start, end]) => [measureTo(start), measureTo(end)]),
  };
}
