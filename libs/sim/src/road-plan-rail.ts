/** 道路规划遇到已有铁轨和环岛时的处理：道口、跨线桥，以及压到铁轨或环岛占地的匝道和立交。 */

import type { RoadGrade } from '@city-link/protocol';
import type { FacilityFootprintRect } from './facility-catalog';
import { analyzeRoadPlanCrossings, withOverpassTiles } from './rail-crossing';
import { getAllRailLayout } from './rail-network';
import { createRoadOccupancyFromState } from './road-geometry';
import type { RoadOccupancyLookup } from './road-geometry';
import type { PlannedIntersectionItem } from './road-intersections';
import { collectHighwayContinuationMatches } from './road-templates';
import type { PlannedInterchangeItem, PlannedRampItem } from './road-templates';
import { hasRoundaboutOnTiles } from './roundabout-footprint';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';
import { listRectTiles } from './transit-lines';

/** 规划路径与已有铁轨的关系。 */
export interface RoadRailContext {
  /** 每处相交是否都能修成道口或跨线桥。 */
  readonly crossingsValid: boolean;
  /** 已有道路占位；地面高速要架桥跨过铁轨的格子按跨普通道路计价。 */
  readonly existingRoads: RoadOccupancyLookup;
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
  if (plan.elevated || rail.dirMasks.size === 0) return { crossingsValid: true, existingRoads };
  const { pathTiles } = plan;
  const isHighway = plan.grade === 'highway';
  const reused = isHighway ? collectReusedHighwayTiles(state, pathTiles) : new Set<number>();
  const { valid, overpassTiles } = analyzeRoadPlanCrossings(state, terrain, rail, {
    planTiles: pathTiles,
    layer: isHighway ? 'highway' : 'normal',
    plannedIntersectionTiles: new Set(plan.intersections.flatMap((item) => item.mergedTiles)),
    isLaid: (tile) => reused.has(tile),
  });
  return { crossingsValid: valid, existingRoads: withOverpassTiles(existingRoads, overpassTiles) };
}

/** 占地上挡着匝道和立交的东西；地形已经不合适的不再判断。 */
function findBlocker(
  state: CitySimState,
  item: FacilityFootprintRect & { readonly status: 'valid' | 'invalid' },
): 'roundabout' | 'rail' | undefined {
  if (item.status === 'invalid') return undefined;
  const tiles = listRectTiles(item);
  if (hasRoundaboutOnTiles(state, tiles)) return 'roundabout';
  return tiles.some((tile) => (state.railGrid[tile] ?? 0) !== 0) ? 'rail' : undefined;
}

/** 匝道和立交是地面上的整块占地，压到铁轨或环岛占地时放不下。 */
export function rejectBlockedHighwayFacilities(
  state: CitySimState,
  planned: {
    readonly ramps: readonly PlannedRampItem[];
    readonly interchanges: readonly PlannedInterchangeItem[];
  },
): { ramps: PlannedRampItem[]; interchanges: PlannedInterchangeItem[] } {
  return {
    ramps: planned.ramps.map((ramp) => {
      const blocker = findBlocker(state, ramp);
      if (!blocker) return ramp;
      const errorCode = blocker === 'rail' ? 'RAMP_TERRAIN_INVALID' : 'BLOCKED_BY_ROUNDABOUT';
      return { ...ramp, status: 'invalid', errorCode };
    }),
    interchanges: planned.interchanges.map((interchange) => {
      const blocker = findBlocker(state, interchange);
      if (!blocker) return interchange;
      const errorCode =
        blocker === 'rail' ? 'INTERCHANGE_TERRAIN_INVALID' : 'BLOCKED_BY_ROUNDABOUT';
      return { ...interchange, status: 'invalid', errorCode };
    }),
  };
}
