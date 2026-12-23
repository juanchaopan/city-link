/** 道路规划遇到已有铁轨时的处理：道口、跨线桥，以及压到铁轨的匝道和立交。 */

import type { RoadGrade } from '@city-link/protocol';
import { analyzeRoadPlanCrossings, withOverpassTiles } from './rail-crossing';
import { getAllRailLayout } from './rail-network';
import type { RailLayout } from './rail-network';
import { createRoadOccupancyFromState } from './road-geometry';
import type { RoadOccupancyLookup } from './road-geometry';
import { collectHighwayContinuationMatches } from './road-templates';
import type {
  PlannedInterchangeItem,
  PlannedIntersectionItem,
  PlannedRampItem,
} from './road-templates';
import type { CitySimState } from './sim-state';
import { tileIndexOf } from './terrain-view';
import type { SimTerrainView } from './terrain-view';

/** 规划路径与已有铁轨的关系。 */
export interface RoadRailContext {
  /** 每处相交是否都能修成道口或跨线桥。 */
  readonly crossingsValid: boolean;
  /** 已有道路占位；地面高速要架桥跨过铁轨的格子按跨普通道路计价。 */
  readonly existingRoads: RoadOccupancyLookup;
  /** 全部已有铁轨（含在建）。 */
  readonly rail: RailLayout;
}

/** 规划的地面高速沿用旧地面高速的格子。 */
function collectReusedHighwayTiles(
  state: CitySimState,
  pathTiles: readonly number[],
): ReadonlySet<number> {
  const matches = collectHighwayContinuationMatches(state, pathTiles, false);
  return new Set(pathTiles.filter((_, i) => matches[i]?.elevated === false));
}

/** 检查道路规划路径与已有铁轨的相交，并给出计价用的占位查询。 */
export function resolveRoadRailContext(
  state: CitySimState,
  terrain: SimTerrainView,
  plan: {
    readonly grade: RoadGrade;
    readonly elevated: boolean;
    readonly pathTiles: readonly number[];
    readonly intersections: readonly PlannedIntersectionItem[];
  },
): RoadRailContext {
  const rail = getAllRailLayout(state);
  const existingRoads = createRoadOccupancyFromState(state);
  if (plan.elevated || rail.dirMasks.size === 0) {
    return { crossingsValid: true, existingRoads, rail };
  }
  const { pathTiles } = plan;
  const isHighway = plan.grade === 'highway';
  const reused = isHighway ? collectReusedHighwayTiles(state, pathTiles) : new Set<number>();
  const { valid, overpassTiles } = analyzeRoadPlanCrossings(state, terrain, rail, {
    planTiles: pathTiles,
    layer: isHighway ? 'highway' : 'normal',
    plannedIntersectionTiles: new Set(plan.intersections.flatMap((item) => item.mergedTiles)),
    isLaid: (tile) => reused.has(tile),
  });
  return {
    crossingsValid: valid,
    existingRoads: withOverpassTiles(existingRoads, overpassTiles),
    rail,
  };
}

function hasRailInRect(
  rail: RailLayout,
  rect: Pick<PlannedRampItem, 'anchorX' | 'anchorY' | 'width' | 'depth'>,
  mapSize: number,
): boolean {
  for (let dy = 0; dy < rect.depth; dy++) {
    for (let dx = 0; dx < rect.width; dx++) {
      const tile = tileIndexOf(rect.anchorX + dx, rect.anchorY + dy, mapSize);
      if (rail.dirMasks.has(tile)) return true;
    }
  }
  return false;
}

/** 匝道和立交是地面上的整块占地，压到铁轨时放不下。 */
export function rejectHighwayFacilitiesOnRail(
  rail: RailLayout,
  mapSize: number,
  planned: {
    readonly ramps: readonly PlannedRampItem[];
    readonly interchanges: readonly PlannedInterchangeItem[];
  },
): { ramps: PlannedRampItem[]; interchanges: PlannedInterchangeItem[] } {
  return {
    ramps: planned.ramps.map((ramp) =>
      hasRailInRect(rail, ramp, mapSize)
        ? { ...ramp, status: 'invalid', errorCode: 'RAMP_TERRAIN_INVALID' }
        : ramp,
    ),
    interchanges: planned.interchanges.map((interchange) =>
      hasRailInRect(rail, interchange, mapSize)
        ? { ...interchange, status: 'invalid', errorCode: 'INTERCHANGE_TERRAIN_INVALID' }
        : interchange,
    ),
  };
}
