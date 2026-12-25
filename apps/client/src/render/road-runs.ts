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
import { isStraightThrough, traceThroughNode } from './road-center-line';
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

/** 停车线压到的几格，接头不设在这里。 */
function collectStopZones({ approaches }: RoadPlan): Set<RoadNode> {
  const covered = new Set<RoadNode>();
  for (const { leg, stop } of approaches.values()) {
    let distance = leg.length;
    for (let next: RoadLeg | undefined = leg; next; next = findOnward(next)) {
      if (distance > stop + JOINT_HALF + JOINT_CLEARANCE) break;
      covered.add(next.to);
      distance += findOnward(next)?.length ?? 0;
    }
  }
  return covered;
}

function changesKind({ legs: [a, b] }: RoadNode): boolean {
  return a !== undefined && b !== undefined && a.kind !== b.kind;
}

/** 找出接头：接匝道的格子，和两车道变四车道的格子。 */
function findJointNodes(plan: RoadPlan, portTiles: ReadonlySet<number>): Set<RoadNode> {
  const stopZones = collectStopZones(plan);
  const joints = new Set<RoadNode>();
  for (const node of plan.network.nodes.values()) {
    if (node.junction || stopZones.has(node)) continue;
    const isJoint = portTiles.has(node.key) || (node.legs.length === 2 && changesKind(node));
    if (isJoint) joints.add(node);
  }
  return joints;
}

/** 从 `leg` 的起点出去的路，在起点让出多长；停车线放不下的断头路没有车。 */
function resolveTrim(plan: RoadPlan, joints: ReadonlySet<RoadNode>, leg: RoadLeg): number | null {
  if (leg.from.junction) return plan.approaches.get(leg)?.stop ?? null;
  return joints.has(leg.from) ? JOINT_HALF : 0;
}

function collectLegs(first: RoadLeg, joints: ReadonlySet<RoadNode>): RoadLeg[] {
  const legs = [first];
  let onward = joints.has(first.to) ? undefined : findOnward(first);
  while (onward && onward !== first) {
    legs.push(onward);
    onward = joints.has(onward.to) ? undefined : findOnward(onward);
  }
  return legs;
}

/** 首尾相接、中间没有路口的一圈，在编号最小的一格上设接头。 */
function addLoopJoints(plan: RoadPlan, joints: Set<RoadNode>): void {
  const reached = new Set<RoadNode>();
  const walk = (node: RoadNode): void => {
    for (const leg of node.legs) for (const { to } of collectLegs(leg, joints)) reached.add(to);
  };
  const nodes = [...plan.network.nodes.values()].sort((a, b) => a.key - b.key);
  for (const node of nodes) if (node.legs.length !== 2 || joints.has(node)) walk(node);
  for (const node of nodes) {
    if (node.legs.length !== 2 || joints.has(node) || reached.has(node)) continue;
    joints.add(node);
    walk(node);
  }
}

/** 全部有方向的路；`portTiles` 是接匝道的格子。 */
export function traceRoadRuns(plan: RoadPlan, portTiles: ReadonlySet<number>): RoadRunShape[] {
  const joints = findJointNodes(plan, portTiles);
  addLoopJoints(plan, joints);
  const shapes: RoadRunShape[] = [];
  for (const node of plan.network.nodes.values()) {
    if (node.legs.length === 2 && !joints.has(node)) continue;
    for (const first of node.legs) {
      if (plan.network.innerLegs.has(first)) continue;
      const legs = collectLegs(first, joints);
      const last = legs[legs.length - 1] ?? first;
      const startTrim = resolveTrim(plan, joints, first);
      const endTrim = resolveTrim(plan, joints, reverseOf(last));
      if (startTrim === null || endTrim === null) continue;
      const length = legs.reduce((sum, leg) => sum + leg.length, 0);
      if (length > startTrim + endTrim) shapes.push({ legs, first, last, startTrim, endTrim });
    }
  }
  return shapes;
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
