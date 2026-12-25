/** 路中心线：过一格时怎么走，和从路口出去一直走到下一个路口或断头的路线。 */

import {
  measureSurfacePath,
  offsetPoint,
  type PathRange,
  type SurfacePath,
  type SurfacePoint,
  traceCurve,
} from './plane-geometry';
import { findOnward, levelAlong, reverseOf, type RoadLeg, turnStepsBetween } from './road-network';
import { BEND_REACH } from './road-spec';

const CURVE_STEPS = 6;
const STRAIGHT_STEPS = 4;
/** 顺着路找路口只看这么远；停车线退得再远也不超过这个数的一半。 */
const ROUTE_REACH = 6;

/** 沿一条腿走 `distance` 的路中心点。 */
export function pointAlong(leg: RoadLeg, distance: number): SurfacePoint {
  return { ...offsetPoint(leg.from, leg.unit, distance), z: levelAlong(leg, distance) };
}

export function isStraightThrough(entry: RoadLeg, exit: RoadLeg): boolean {
  return turnStepsBetween(entry, exit) === STRAIGHT_STEPS;
}

/** 从 `entry` 的中点经过它们共同的一格，走到 `exit` 的中点；弯道是圆滑的曲线。 */
export function traceThroughNode(entry: RoadLeg, exit: RoadLeg): SurfacePoint[] {
  const start = pointAlong(entry, entry.length / 2);
  const end = pointAlong(exit, exit.length / 2);
  if (isStraightThrough(entry, exit)) return [start, entry.from, end];
  const curve = traceCurve(
    pointAlong(entry, BEND_REACH),
    entry.from,
    pointAlong(exit, BEND_REACH),
    CURVE_STEPS,
  );
  return [start, ...curve, end];
}

/** 前面最近的路口。 */
export interface JunctionAhead {
  /** 从那个路口朝这边来的腿。 */
  readonly exit: RoadLeg;
  /** 从出发的那一格到路口，各条腿加起来多长。 */
  readonly distance: number;
}

/** 顺着 `first` 走到前面最近的路口；太远或者没有路口时没有。 */
export function findJunctionAhead(first: RoadLeg): JunctionAhead | undefined {
  let last = first;
  let distance = first.length;
  let onward = findOnward(first);
  while (onward && distance <= ROUTE_REACH) {
    last = onward;
    distance += last.length;
    onward = findOnward(last);
  }
  return last.to.junction ? { exit: reverseOf(last), distance } : undefined;
}

/** 路线经过的一格：从 `entry` 的中点进来，在路线上占哪一段。 */
export interface RouteSpan {
  readonly entry: RoadLeg;
  readonly range: PathRange;
  readonly isBend: boolean;
}

/** 从路口的一条腿出去的路线。 */
export interface RoadRoute {
  readonly path: SurfacePath;
  /** 离开起点那半条腿以后，依次经过的格子；尽头是断头时最后一项是断头那一格。 */
  readonly spans: readonly RouteSpan[];
  /** 尽头是另一个路口时，那个路口朝这边来的腿。 */
  readonly farJunctionLeg: RoadLeg | null;
  readonly isDeadEnd: boolean;
}

/** 顺着一条腿往外走，走到路口、断头或看够 `ROUTE_REACH` 为止。 */
export function traceRoute(first: RoadLeg): RoadRoute {
  const points: SurfacePoint[] = [first.from, pointAlong(first, first.length / 2)];
  const spans: RouteSpan[] = [];
  let length = first.length / 2;
  let leg = first;
  let onward = findOnward(leg);
  while (onward && length < ROUTE_REACH) {
    const entry = reverseOf(leg);
    const through = traceThroughNode(entry, onward);
    const start = length;
    length += measureSurfacePath(through).length;
    points.push(...through.slice(1));
    spans.push({ entry, range: [start, length], isBend: !isStraightThrough(entry, onward) });
    leg = onward;
    onward = findOnward(leg);
  }
  const isOpen = onward !== undefined;
  const isDeadEnd = !isOpen && leg.to.junction === null;
  if (!isOpen) points.push(leg.to);
  if (isDeadEnd) {
    const range: PathRange = [length, length + leg.length / 2];
    spans.push({ entry: reverseOf(leg), range, isBend: false });
  }
  return {
    path: measureSurfacePath(points),
    spans,
    farJunctionLeg: isOpen || isDeadEnd ? null : reverseOf(leg),
    isDeadEnd,
  };
}
