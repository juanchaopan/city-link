/** 坡段的挡墙，过河桥的侧面、桥墩和水上的影子。只画朝镜头的一侧，每格画到自己那半条腿为止。 */

import { offsetPoint, type SurfacePoint, type SurfacePolygon } from './plane-geometry';
import { findStraightOn, isRoundabout, type RoadLeg, type RoadNode } from './road-network';
import { edgePoint } from './road-outline';
import { BRIDGE_LIFT, ROAD_COLOR, ROAD_SECTION } from './road-spec';

/** 路面以下的一块面。 */
export interface SideFace {
  readonly polygon: SurfacePolygon;
  readonly color: number;
  readonly alpha: number;
}

/** 路朝镜头的那一侧：右边是 1，左边是 -1；`isLit` 是朝画面左下、受光的面。 */
interface VisibleSide {
  readonly side: -1 | 1;
  readonly isLit: boolean;
}

/** 沿腿某处的面往下多深。 */
type FaceProfile = readonly (readonly [along: number, depth: number])[];

/** 相邻两格的路面差这么多像素才算坡。 */
const SLOPE_MIN_RISE = 0.5;
/** 挡墙高多少像素；在坡的两头用这么多格收到零。 */
const SLOPE_WALL_DEPTH = 4;
const SLOPE_TAPER = 0.4;
/** 桥身侧面多厚、桥墩沿路多宽。 */
const BRIDGE_FACE_DEPTH = 2.4;
const PIER_HALF_WIDTH = 0.07;
/** 影子落在水面上，比水面再低一点，从桥墩下面露出来。 */
const SHADOW_DROP = BRIDGE_LIFT + 2;
const SHADOW_ALPHA = 0.3;
const EPSILON = 1e-6;

function lower({ x, y, z }: SurfacePoint, depth: number): SurfacePoint {
  return { x, y, z: z - depth };
}

function isSlope({ from, to }: RoadLeg): boolean {
  return !from.isBridge && !to.isBridge && Math.abs(to.z - from.z) >= SLOPE_MIN_RISE;
}

/** 路在画面上竖着时两边都看不见，返回 null。 */
function findVisibleSide({ unit }: RoadLeg): VisibleSide | null {
  const facing = unit.x - unit.y;
  if (Math.abs(facing) < EPSILON) return null;
  const side = facing > 0 ? 1 : -1;
  // 面朝外的方向是 (-unit.y, unit.x) * side，偏南的在画面左下
  return { side, isLit: (unit.x + unit.y) * side > -EPSILON };
}

/** 从人行道的外边往下挂一块面。 */
function hangFace(leg: RoadLeg, side: -1 | 1, profile: FaceProfile): SurfacePolygon {
  const lateral = ROAD_SECTION[leg.kind].walkHalf * side;
  const top = profile.map(([along]) => edgePoint(leg, along, lateral));
  const bottom = profile.map(([along, depth]) => lower(edgePoint(leg, along, lateral), depth));
  return [...top, ...bottom.reverse()];
}

function buildSlopeWall(leg: RoadLeg, { side, isLit }: VisibleSide): SideFace {
  const behind = findStraightOn(leg);
  const depthAtNode = behind && isSlope(behind) ? SLOPE_WALL_DEPTH : 0;
  return {
    polygon: hangFace(leg, side, [
      [0, depthAtNode],
      [SLOPE_TAPER, SLOPE_WALL_DEPTH],
      [leg.length / 2, SLOPE_WALL_DEPTH],
    ]),
    color: isLit ? ROAD_COLOR.slopeWallLight : ROAD_COLOR.slopeWallDark,
    alpha: 1,
  };
}

/** 桥身侧面；引桥那一段从岸边的零开始加厚。 */
function buildBridgeFace(leg: RoadLeg, { side, isLit }: VisibleSide): SideFace {
  const depthAt = (node: RoadNode): number => (node.isBridge ? BRIDGE_FACE_DEPTH : 0);
  return {
    polygon: hangFace(leg, side, [
      [0, depthAt(leg.from)],
      [leg.length / 2, (depthAt(leg.from) + depthAt(leg.to)) / 2],
    ]),
    color: isLit ? ROAD_COLOR.bridgeFaceLight : ROAD_COLOR.bridgeFaceDark,
    alpha: 1,
  };
}

function buildPier(leg: RoadLeg, { side }: VisibleSide): SideFace {
  const polygon = hangFace(leg, side, [
    [-PIER_HALF_WIDTH, SHADOW_DROP],
    [PIER_HALF_WIDTH, SHADOW_DROP],
  ]);
  return { polygon, color: ROAD_COLOR.bridgePier, alpha: 1 };
}

/** 影子半透明，相邻两块只能挨着不能重叠；水面是平的，引桥抬高时影子不跟着抬。 */
function buildBridgeShadow({ from, unit, kind, length }: RoadLeg): SideFace {
  const water = lower(from, SHADOW_DROP);
  const half = ROAD_SECTION[kind].walkHalf;
  const polygon = [
    offsetPoint(water, unit, 0, -half),
    offsetPoint(water, unit, length / 2, -half),
    offsetPoint(water, unit, length / 2, half),
    offsetPoint(water, unit, 0, half),
  ];
  return { polygon, color: ROAD_COLOR.bridgeShadow, alpha: SHADOW_ALPHA };
}

/** 一格路面以下看得见的面，先画的在前；平地上的路没有。 */
export function buildSideFaces(node: RoadNode): SideFace[] {
  if (isRoundabout(node)) return [];
  const shadows = node.isBridge ? node.legs.map(buildBridgeShadow) : [];
  const piers: SideFace[] = [];
  const faces: SideFace[] = [];
  for (const leg of node.legs) {
    const visible = findVisibleSide(leg);
    if (!visible) continue;
    if (node.isBridge && piers.length === 0) piers.push(buildPier(leg, visible));
    if (node.isBridge || leg.to.isBridge) faces.push(buildBridgeFace(leg, visible));
    else if (isSlope(leg)) faces.push(buildSlopeWall(leg, visible));
  }
  return [...shadows, ...piers, ...faces];
}
