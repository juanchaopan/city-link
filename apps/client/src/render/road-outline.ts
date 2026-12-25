/** 每一格路面的轮廓。人行道、路缘和车道用同一个形状，只是半宽不同，所以转角总是一起转。 */

import { traceEdgeFillet } from './edge-fillet';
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
  findOnward,
  isRoundabout,
  levelAlong,
  reverseOf,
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
  /** 圆角落在下一格的弯道里时另补的几块；这时轮廓在两条腿的接缝处就收口。 */
  readonly patches: readonly SurfacePolygon[];
}

/** 一条腿的哪条边线：往外看右边是 1，左边是 -1。 */
type Side = 1 | -1;

/** 沿腿走 `along`、往右手边偏 `lateral` 的点，高度跟着路面。 */
export function edgePoint(leg: RoadLeg, along: number, lateral: number): SurfacePoint {
  return { ...offsetPoint(leg.from, leg.unit, along, lateral), z: levelAlong(leg, along) };
}

const seamOf = (leg: RoadLeg): number => leg.length / 2 + SEAM_OVERLAP;

/** 两条腿正对着：同宽时边线直着过去，不同宽时斜着收放。 */
function traceStraightEdge(leg: RoadLeg, next: RoadLeg, a: number, b: number): Corner {
  const points =
    a === b
      ? [edgePoint(leg, 0, a)]
      : [edgePoint(leg, TAPER_REACH, a), edgePoint(next, TAPER_REACH, -b)];
  return { points, reachOnLeg: 0, reachOnNext: 0, patches: [] };
}

/** 下一格是弯道时，弯过去的那条腿。 */
function findBend(leg: RoadLeg): RoadLeg | null {
  const onward = findOnward(leg);
  return onward && !isStraightThrough(reverseOf(leg), onward) ? onward : null;
}

/** 一条腿直着走到多远。 */
const straightReachOf = (leg: RoadLeg): number =>
  findBend(leg) ? leg.length - BEND_REACH : Number.POSITIVE_INFINITY;

/** 圆角在一条腿上伸到多远。 */
function findFilletReach(leg: RoadLeg, meeting: number): number {
  if (leg.from.legs.length === 2) return Math.max(BEND_REACH, meeting + BEND_INNER_FILLET);
  return meeting + CORNER_FILLET;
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
  return { points, reachOnLeg, reachOnNext, patches: [] };
}

/** 一条边线从路口往外，跟着下一格的弯道拐过去。 */
function traceEdgeAhead(leg: RoadLeg, side: Side, width: LayerWidth): SurfacePoint[] {
  const lateral = side * width.halfWidthOf(leg.kind);
  const start = edgePoint(leg, 0, lateral);
  const onward = findBend(leg);
  if (!onward) return [start, edgePoint(leg, 2 * leg.length, lateral)];
  const back = reverseOf(leg);
  const bend =
    side === 1
      ? [...traceCorner(onward, back, width).points].reverse()
      : traceCorner(back, onward, width).points;
  return [start, ...bend, edgePoint(onward, onward.length, side * width.halfWidthOf(onward.kind))];
}

/** 两条腿在接缝处的横切线相交的地方；夹角 45° 时总在其中一条路的路面上。 */
function findSeamCorner(leg: RoadLeg, next: RoadLeg): SurfacePoint {
  const angle = turnStepsBetween(leg, next) * STEP_ANGLE;
  const seam = seamOf(leg);
  return edgePoint(leg, seam, (seamOf(next) - seam * Math.cos(angle)) / Math.sin(angle));
}

/** 一条腿朝着转角的半边，从路口画到弯道之前。 */
function buildInnerHalf(leg: RoadLeg, side: Side, { halfWidthOf }: LayerWidth): SurfacePolygon {
  const lateral = side * halfWidthOf(leg.kind);
  const end = Math.min(leg.length, straightReachOf(leg));
  return [
    leg.from,
    edgePoint(leg, end, 0),
    edgePoint(leg, end, lateral),
    edgePoint(leg, 0, lateral),
  ];
}

/**
 * 圆角伸到了下一格的弯道里：沿两条弯过去的边线找交点，在那里补一块圆角。
 *
 * 两条边线一直不相交时，两条路已经并在一起，中间没有要补的角。
 */
function traceBentFillet(leg: RoadLeg, next: RoadLeg, width: LayerWidth): Corner {
  const curve = traceEdgeFillet(
    traceEdgeAhead(leg, 1, width),
    traceEdgeAhead(next, -1, width),
    CORNER_FILLET,
  );
  const halves = [buildInnerHalf(leg, 1, width), buildInnerHalf(next, -1, width)];
  return {
    points: [findSeamCorner(leg, next)],
    reachOnLeg: 0,
    reachOnNext: 0,
    patches: curve ? [...halves, [leg.from, ...curve]] : halves,
  };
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
  return { points, reachOnLeg: 0, reachOnNext: 0, patches: [] };
}

function traceCorner(leg: RoadLeg, next: RoadLeg, width: LayerWidth): Corner {
  const [a, b] = [width.halfWidthOf(leg.kind), width.halfWidthOf(next.kind)];
  const steps = turnStepsBetween(leg, next);
  if (steps === HALF_TURN_STEPS) return traceStraightEdge(leg, next, a, b);
  const isBend = leg.from.legs.length === 2;
  if (steps > HALF_TURN_STEPS && (!isBend || steps >= SHARP_OUTER_STEPS)) {
    return traceOuterArc(leg, next, a, b);
  }
  const corner = traceFillet(leg, next, a, b);
  const isClear =
    corner.reachOnLeg <= straightReachOf(leg) && corner.reachOnNext <= straightReachOf(next);
  return isBend || isClear ? corner : traceBentFillet(leg, next, width);
}

/** 一条腿的一侧在接缝处的顶点；转角自己收口时不要。 */
function traceSeamPoints(
  leg: RoadLeg,
  lateral: number,
  reach: number,
  { patches }: Corner,
): SurfacePoint[] {
  return patches.length > 0 ? [] : [edgePoint(leg, Math.max(seamOf(leg), reach), lateral)];
}

/** 一圈腿围成的轮廓，后面跟着伸进下一格弯道的转角。 */
function buildConnectedOutlines(legs: readonly RoadLeg[], width: LayerWidth): SurfacePolygon[] {
  const corners = legs.map((leg, i) => {
    const next = legs[(i + 1) % legs.length] ?? leg;
    return { leg, next, corner: traceCorner(leg, next, width) };
  });
  const outline = corners.flatMap(({ leg, next, corner }) => [
    ...traceSeamPoints(leg, width.halfWidthOf(leg.kind), corner.reachOnLeg, corner),
    ...corner.points,
    ...traceSeamPoints(next, -width.halfWidthOf(next.kind), corner.reachOnNext, corner),
  ]);
  return [outline, ...corners.flatMap(({ corner }) => corner.patches)];
}

/** 断头：路面多伸出半个路宽，平着收口，人行道因此包住路头。 */
function buildDeadEndOutline(leg: RoadLeg, { halfWidthOf }: LayerWidth): SurfacePolygon {
  const half = halfWidthOf(leg.kind);
  const seam = seamOf(leg);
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
  return buildConnectedOutlines(node.legs, width);
}
