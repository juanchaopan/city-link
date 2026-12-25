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

const DECK_WIDTH = {
  halfWidthOf: (kind: RoadNode['kind']) => ROAD_SECTION[kind].deckHalf,
  ringHalfWidth: RING_SPEC.deckHalf,
};

/** 查一点离最近的车道有多远；每格的轮廓只算一次。 */
function createDeckProbe({ network }: RoadPlan): (point: PlaneVector) => number {
  const outlines = new Map<RoadNode, readonly SurfacePolygon[]>();
  const outlinesOf = (node: RoadNode): readonly SurfacePolygon[] => {
    const known = outlines.get(node) ?? buildNodeOutlines(node, DECK_WIDTH);
    outlines.set(node, known);
    return known;
  };
  return (point) => {
    const x = Math.round(point.x);
    const y = Math.round(point.y);
    let nearest = Number.POSITIVE_INFINITY;
    for (let ty = y - NEARBY_TILES; ty <= y + NEARBY_TILES; ty += 1) {
      for (let tx = x - NEARBY_TILES; tx <= x + NEARBY_TILES; tx += 1) {
        const tile = ty * MAP_SIZE + tx;
        for (const key of [tile, cornerNodeKey(tile)]) {
          const node = network.nodes.get(key);
          const polygons = node ? outlinesOf(node) : [];
          nearest = polygons.reduce((d, p) => Math.min(d, distanceToPolygon(point, p)), nearest);
        }
      }
    }
    return nearest;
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
  const distanceToDeck = createDeckProbe(plan);
  return (approach) => {
    if (approach.junction.kind === 'roundabout') return null;
    const nearest = approach.stop + POLE_GAP;
    for (let retreat = 0; retreat <= RETREAT_LIMIT; retreat += RETREAT_STEP) {
      for (const lateral of listLaterals(approach)) {
        const pole = standAt(approach, nearest + retreat, lateral);
        if (distanceToDeck(pole.base) >= DECK_CLEARANCE) return pole;
      }
    }
    return null;
  };
}
