/** 每一格路面的轮廓。人行道、路缘和车道用同一个形状，只是半宽不同，所以转角总是一起转。 */

import {
  offsetPoint,
  type PlaneVector,
  type SurfacePoint,
  type SurfacePolygon,
  traceCurve,
} from './plane-geometry';
import { edgeMeetingDistance } from './road-approach';
import { isStraightThrough } from './road-center-line';
import {
  isRoundabout,
  levelAlong,
  type RoadLeg,
  type RoadNode,
  turnStepsBetween,
} from './road-network';
import { BEND_REACH, CORNER_FILLET, type RoadKind } from './road-spec';
import { buildRingSurface } from './roundabout-geometry';

/** 一层路面的半宽。 */
export interface LayerWidth {
  readonly halfWidthOf: (kind: RoadKind) => number;
  readonly ringHalfWidth: number;
}

/** 相邻两格的轮廓在接缝处互相多盖这么一点，缝里不会露出草地。 */
const SEAM_OVERLAP = 0.02;
/** 弯道内侧的曲线至少从边线交点往外退这么远。 */
const BEND_INNER_FILLET = 0.04;
/** 两车道变四车道时，宽度在格子中心前后这么远以内变完。 */
const TAPER_REACH = 0.2;
const CURVE_STEPS = 6;
const HALF_TURN_STEPS = 4;
/** 弯道外侧空出的角到了这么多个 45°，就绕着中心转，不用一条曲线带过。 */
const SHARP_OUTER_STEPS = 7;
const STEP_ANGLE = Math.PI / 4;
const EAST: PlaneVector = { x: 1, y: 0 };

/** 顺时针相邻的两条腿之间的那段轮廓，和它在两条腿上各伸到多远。 */
interface Corner {
  readonly points: readonly SurfacePoint[];
  readonly reachOnLeg: number;
  readonly reachOnNext: number;
}

/** 沿腿走 `along`、往右手边偏 `lateral` 的点，高度跟着路面。 */
export function edgePoint(leg: RoadLeg, along: number, lateral: number): SurfacePoint {
  return { ...offsetPoint(leg.from, leg.unit, along, lateral), z: levelAlong(leg, along) };
}

/** 两条腿正对着：同宽时边线直着过去，不同宽时斜着收放。 */
function traceStraightEdge(leg: RoadLeg, next: RoadLeg, a: number, b: number): Corner {
  const points =
    a === b
      ? [edgePoint(leg, 0, a)]
      : [edgePoint(leg, TAPER_REACH, a), edgePoint(next, TAPER_REACH, -b)];
  return { points, reachOnLeg: 0, reachOnNext: 0 };
}

function endsAtBend({ to }: RoadLeg): boolean {
  const [a, b] = to.legs;
  return to.legs.length === 2 && a !== undefined && b !== undefined && !isStraightThrough(a, b);
}

/** 圆角在一条腿上伸到多远；下一格就转弯时圆角收小，不直着伸出弯道。 */
function findFilletReach(leg: RoadLeg, meeting: number): number {
  if (leg.from.legs.length === 2) return Math.max(BEND_REACH, meeting + BEND_INNER_FILLET);
  const reach = meeting + CORNER_FILLET;
  return endsAtBend(leg) ? Math.max(meeting, Math.min(reach, leg.length - BEND_REACH)) : reach;
}

/** 两条腿夹在里面的圆角，或者弯道外侧的大圆角。 */
function traceFillet(leg: RoadLeg, next: RoadLeg, a: number, b: number): Corner {
  const steps = turnStepsBetween(leg, next);
  const meeting = edgeMeetingDistance(steps, a, b);
  const reachOnLeg = findFilletReach(leg, meeting);
  const reachOnNext = findFilletReach(next, edgeMeetingDistance(steps, b, a));
  const points = traceCurve(
    edgePoint(leg, reachOnLeg, a),
    edgePoint(leg, meeting, a),
    edgePoint(next, reachOnNext, -b),
    CURVE_STEPS,
  );
  return { points, reachOnLeg, reachOnNext };
}

/** 路口外侧空着的大角，绕着中心转过去。 */
function traceOuterArc(leg: RoadLeg, next: RoadLeg, a: number, b: number): Corner {
  const sweep = (turnStepsBetween(leg, next) - HALF_TURN_STEPS) * STEP_ANGLE;
  const start = Math.atan2(leg.unit.x, -leg.unit.y);
  const segments = 2 * CURVE_STEPS;
  const points = Array.from({ length: segments + 1 }, (_, i) => {
    const t = i / segments;
    const angle = start + sweep * t;
    const toward: PlaneVector = { x: Math.cos(angle), y: Math.sin(angle) };
    return offsetPoint(leg.from, toward, a + (b - a) * t);
  });
  return { points, reachOnLeg: 0, reachOnNext: 0 };
}

function traceCorner(leg: RoadLeg, next: RoadLeg, { halfWidthOf }: LayerWidth): Corner {
  const [a, b] = [halfWidthOf(leg.kind), halfWidthOf(next.kind)];
  const steps = turnStepsBetween(leg, next);
  if (steps === HALF_TURN_STEPS) return traceStraightEdge(leg, next, a, b);
  const isWideBend = leg.from.legs.length === 2 && steps < SHARP_OUTER_STEPS;
  return steps < HALF_TURN_STEPS || isWideBend
    ? traceFillet(leg, next, a, b)
    : traceOuterArc(leg, next, a, b);
}

function buildConnectedOutline(legs: readonly RoadLeg[], width: LayerWidth): SurfacePolygon {
  const corners = legs.map((leg, i) => traceCorner(leg, legs[(i + 1) % legs.length] ?? leg, width));
  return legs.flatMap((leg, i) => {
    const previous = corners[(i + legs.length - 1) % legs.length];
    const next = corners[i];
    const half = width.halfWidthOf(leg.kind);
    const seam = leg.length / 2 + SEAM_OVERLAP;
    return [
      edgePoint(leg, Math.max(seam, previous?.reachOnNext ?? 0), -half),
      edgePoint(leg, Math.max(seam, next?.reachOnLeg ?? 0), half),
      ...(next?.points ?? []),
    ];
  });
}

/** 断头：路面多伸出半个路宽，平着收口，人行道因此包住路头。 */
function buildDeadEndOutline(leg: RoadLeg, { halfWidthOf }: LayerWidth): SurfacePolygon {
  const half = halfWidthOf(leg.kind);
  const seam = leg.length / 2 + SEAM_OVERLAP;
  return [
    edgePoint(leg, seam, -half),
    edgePoint(leg, seam, half),
    edgePoint(leg, 0, half),
    edgePoint(leg, -half, half),
    edgePoint(leg, -half, -half),
    edgePoint(leg, 0, -half),
  ];
}

/** 只有一格、谁也不接的路。 */
function buildLoneTileOutline(node: RoadNode, { halfWidthOf }: LayerWidth): SurfacePolygon {
  const half = halfWidthOf(node.kind);
  return [
    offsetPoint(node, EAST, half, -half),
    offsetPoint(node, EAST, half, half),
    offsetPoint(node, EAST, -half, half),
    offsetPoint(node, EAST, -half, -half),
  ];
}

/** 一格在某一层上的全部轮廓；环岛由环道和喇叭口几块拼成。 */
export function buildNodeOutlines(node: RoadNode, width: LayerWidth): SurfacePolygon[] {
  if (isRoundabout(node)) return buildRingSurface(node, width);
  const [first, second] = node.legs;
  if (!first) return [buildLoneTileOutline(node, width)];
  if (!second) return [buildDeadEndOutline(first, width)];
  return [buildConnectedOutline(node.legs, width)];
}
