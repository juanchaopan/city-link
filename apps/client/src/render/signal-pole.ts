/** 灯杆立在哪里：每条进路一根，在进路右侧的人行道上、停车线外面，不压任何车道。 */

import {
  distanceToPolygon,
  offsetPoint,
  type PlaneVector,
  sampleSurfacePath,
  type SurfacePoint,
  type SurfacePolygon,
} from './plane-geometry';
import type { RoadApproach, RoadPlan } from './road-approach';
import { isStraightThrough } from './road-center-line';
import { cornerNodeKey, type RoadNode } from './road-network';
import { buildNodeOutlines } from './road-outline';
import { RING_SPEC, ROAD_SECTION } from './road-spec';
import { MAP_SIZE } from './map-camera';

/** 一根灯杆。 */
export interface SignalPole {
  /** 杆脚。 */
  readonly base: SurfacePoint;
  /** 杆脚离路口中心沿路多远，总在停车线外面。 */
  readonly along: number;
  /** 杆脚离路中心多远；悬臂往路中心伸，减去车道中心的距离就是灯头伸出多长。 */
  readonly reach: number;
  /** 车朝路口开的方向。 */
  readonly travel: PlaneVector;
  /** 从杆脚指向车道上方的方向。 */
  readonly inward: PlaneVector;
}

/** 杆脚离停车线至少这么远。 */
const POLE_GAP = 0.04;
/** 杆脚离车道边至少这么远，正好容得下杆子的一半粗细。 */
const DECK_CLEARANCE = 0.02;
/** 站不下时每次往后退这么多，最多退这么远。 */
const RETREAT_STEP = 0.04;
const RETREAT_LIMIT = 1.4;
/** 路口的车道最远伸到这么多格外。 */
const NEARBY_TILES = 2;
/** 直着穿过一格的路，车道离这一格的中心不超过这么远：斜着走半格，再加半个路宽。 */
const STRAIGHT_REACH = 1;

const DECK_WIDTH = {
  halfWidthOf: (kind: RoadNode['kind']) => ROAD_SECTION[kind].deckHalf,
  ringHalfWidth: RING_SPEC.deckHalf,
};

/** 一格的车道会不会伸到这一点；直路的够不到时，轮廓就不用算。 */
function mayReach({ x, y, legs: [a, b, ...others] }: RoadNode, point: PlaneVector): boolean {
  const isStraight = a && b && others.length === 0 && isStraightThrough(a, b);
  return !isStraight || Math.hypot(point.x - x, point.y - y) < STRAIGHT_REACH + DECK_CLEARANCE;
}

/** 查一点是不是压着车道，或者离车道太近；每格的轮廓只算一次。 */
function createDeckProbe({ network }: RoadPlan): (point: PlaneVector) => boolean {
  const outlines = new Map<RoadNode, readonly SurfacePolygon[]>();
  const outlinesOf = (node: RoadNode): readonly SurfacePolygon[] => {
    const known = outlines.get(node) ?? buildNodeOutlines(node, DECK_WIDTH);
    outlines.set(node, known);
    return known;
  };
  const isNearNode = (key: number, point: PlaneVector): boolean => {
    const node = network.nodes.get(key);
    if (!node || !mayReach(node, point)) return false;
    return outlinesOf(node).some((polygon) => distanceToPolygon(point, polygon) < DECK_CLEARANCE);
  };
  return (point) => {
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    for (let ty = y - NEARBY_TILES; ty <= y + NEARBY_TILES; ty += 1) {
      for (let tx = x - NEARBY_TILES; tx <= x + NEARBY_TILES; tx += 1) {
        const tile = ty * MAP_SIZE + tx;
        if (isNearNode(tile, point) || isNearNode(cornerNodeKey(tile), point)) return true;
      }
    }
    return false;
  };
}

/** 人行道中间优先；挨着别的路时靠近自己的车道边。 */
function listLaterals({ leg }: RoadApproach): readonly number[] {
  const { deckHalf, walkHalf } = ROAD_SECTION[leg.kind];
  return [(deckHalf + walkHalf) / 2, deckHalf + DECK_CLEARANCE * 1.05];
}

function standAt({ path }: RoadApproach, along: number, reach: number): SignalPole {
  const { point, direction } = sampleSurfacePath(path, along);
  return {
    base: offsetPoint(point, direction, 0, -reach),
    along,
    reach,
    travel: { x: -direction.x, y: -direction.y },
    inward: { x: -direction.y, y: direction.x },
  };
}

/**
 * 返回查灯杆位置的函数，同一份路网查很多条进路时共用轮廓。
 *
 * 环岛没有红绿灯，返回 null；四周都是车道、哪里都站不下时也是 null。
 */
export function createPoleLocator(plan: RoadPlan): (approach: RoadApproach) => SignalPole | null {
  const isNearDeck = createDeckProbe(plan);
  return (approach) => {
    if (approach.junction.kind === 'roundabout') return null;
    const nearest = approach.stop + POLE_GAP;
    for (let retreat = 0; retreat <= RETREAT_LIMIT; retreat += RETREAT_STEP) {
      for (const lateral of listLaterals(approach)) {
        const pole = standAt(approach, nearest + retreat, lateral);
        if (!isNearDeck(pole.base)) return pole;
      }
    }
    return null;
  };
}
