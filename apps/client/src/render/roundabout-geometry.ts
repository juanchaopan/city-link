/** 环岛的几何：环道、喇叭口、绿岛、沿环道绕行的路线和占地的轮廓。 */

import {
  offsetPoint,
  type PlaneVector,
  type SurfacePoint,
  type SurfacePolygon,
  traceCurve,
} from './plane-geometry';
import type { RoadLeg, RoadNode } from './road-network';
import { RING_SPEC, type RoadKind } from './road-spec';

const FULL_TURN = Math.PI * 2;
const CIRCLE_SEGMENTS = 48;
const FLARE_STEPS = 8;
/** 喇叭口沿进路往外伸多长，沿环道往旁边张多大的角。 */
const FLARE_LENGTH = 0.3;
const FLARE_ANGLE = 0.2;
/** 喇叭口的多边形往环道里伸到这里，和环道连成一片。 */
const FLARE_ROOT = 1.1;
/** 环岛占地从中心到边的距离：5×5 格。 */
const FOOTPRINT_HALF = 2.5;
/** 绿岛上的树绕着中心种一圈。 */
const TREE_COUNT = 7;
const TREE_RING_RADIUS = 0.5;

export function traceCircle(center: SurfacePoint, radius: number): SurfacePolygon {
  return Array.from({ length: CIRCLE_SEGMENTS }, (_, i) =>
    pointAtAngle(center, radius, (i / CIRCLE_SEGMENTS) * FULL_TURN),
  );
}

function pointAtAngle(center: SurfacePoint, radius: number, angle: number): SurfacePoint {
  const toward: PlaneVector = { x: Math.cos(angle), y: Math.sin(angle) };
  return offsetPoint(center, toward, radius);
}

/** 只有一格长的断头路整条都在环道里面，不用开喇叭口。 */
function hasFlare({ to }: RoadLeg): boolean {
  return to.legs.length > 1;
}

function buildFlare(
  { from, unit }: RoadLeg,
  half: number,
  radius: number,
  side: -1 | 1,
): SurfacePolygon {
  const base = Math.sqrt(radius * radius - half * half);
  const angle = Math.asin(half / radius) + FLARE_ANGLE;
  const curve = traceCurve(
    offsetPoint(from, unit, base + FLARE_LENGTH, half * side),
    offsetPoint(from, unit, base, half * side),
    offsetPoint(from, unit, radius * Math.cos(angle), radius * Math.sin(angle) * side),
    FLARE_STEPS,
  );
  const root = offsetPoint(from, unit, FLARE_ROOT);
  return [...curve, root, offsetPoint(from, unit, base + FLARE_LENGTH)];
}

/** 环道一圈的路面和每条进路两侧的喇叭口；中间的绿岛另外盖上去。 */
export function buildRingSurface(
  center: RoadNode,
  {
    halfWidthOf,
    ringHalfWidth,
  }: { readonly halfWidthOf: (kind: RoadKind) => number; readonly ringHalfWidth: number },
): SurfacePolygon[] {
  const radius = RING_SPEC.laneRadius + ringHalfWidth;
  const flares = center.legs.filter(hasFlare).flatMap((leg) => {
    const half = halfWidthOf(leg.kind);
    return [buildFlare(leg, half, radius, -1), buildFlare(leg, half, radius, 1)];
  });
  return [traceCircle(center, radius), ...flares];
}

/** 绿岛上每棵树的位置，从远到近，前面的树盖住后面的。 */
export function listIslandTrees(center: SurfacePoint): SurfacePoint[] {
  return Array.from({ length: TREE_COUNT }, (_, i) =>
    pointAtAngle(center, TREE_RING_RADIUS, (i / TREE_COUNT) * FULL_TURN),
  ).sort((a, b) => a.x + a.y - (b.x + b.y));
}

/**
 * 沿环道中线从一条进路的方向绕到另一条的方向。
 *
 * 车靠右走，在画面上逆时针绕；从同一条路出去时绕一整圈。
 */
export function traceRingRoute(entry: RoadLeg, exit: RoadLeg): SurfacePoint[] {
  const start = Math.atan2(entry.unit.y, entry.unit.x);
  const end = Math.atan2(exit.unit.y, exit.unit.x);
  const isLoop = entry.direction === exit.direction;
  const sweep = isLoop ? FULL_TURN : (start - end + FULL_TURN) % FULL_TURN;
  const segments = Math.max(1, Math.ceil((sweep / FULL_TURN) * CIRCLE_SEGMENTS));
  return Array.from({ length: segments + 1 }, (_, i) =>
    pointAtAngle(entry.from, RING_SPEC.laneRadius, start - (sweep * i) / segments),
  );
}

/** 环岛占地 5×5 格的外框。 */
export function traceRoundaboutFootprint(center: SurfacePoint): SurfacePolygon {
  const half = FOOTPRINT_HALF;
  const east: PlaneVector = { x: 1, y: 0 };
  return [
    offsetPoint(center, east, -half, -half),
    offsetPoint(center, east, half, -half),
    offsetPoint(center, east, half, half),
    offsetPoint(center, east, -half, half),
  ];
}
