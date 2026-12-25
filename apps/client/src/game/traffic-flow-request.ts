/** 看车流去向（E5）时选中的对象：标题写什么、向模拟层查什么、点亮哪些格子。 */

import type { SyncFacilityObject } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  ROAD_LAYER_KIND,
  type RoadSegmentView,
  type TrafficFlowTarget,
} from '@city-link/sim';
import { collectTilesForRect } from './city-building-changes';
import type { ReadonlyBuildingRenderItem } from './city-sim-helpers';
import { resolveCityFacilityName } from './transport-view';

export interface TrafficFlowRequest {
  readonly title: string;
  readonly target: TrafficFlowTarget;
  /** 选中的楼；选中的是路或设施时为 null。 */
  readonly buildingId: number | null;
  readonly tiles: readonly number[];
}

const OFFICE_CATEGORIES: ReadonlySet<string> = new Set(['businessService', 'fintech']);

function resolveBuildingNoun({ type, category }: ReadonlyBuildingRenderItem): string {
  if (type === 'residential') return '这栋住宅';
  if (type === 'industrial') return '这座工厂';
  if (OFFICE_CATEGORIES.has(category)) return '这栋办公楼';
  return category === 'retail' ? '这栋商场' : '这栋商业楼';
}

/** 从一栋楼出发和到达的车。 */
export function createBuildingFlowRequest(
  building: ReadonlyBuildingRenderItem,
  tiles: readonly number[],
): TrafficFlowRequest {
  return {
    title: `${resolveBuildingNoun(building)}的车`,
    target: { kind: 'object', objectId: building.id },
    buildingId: building.id,
    tiles,
  };
}

function resolveRoadLayer({ grade, elevated }: RoadSegmentView) {
  if (grade !== 'highway') return ROAD_LAYER_KIND.GROUND_NORMAL;
  return elevated ? ROAD_LAYER_KIND.ELEVATED_HIGHWAY : ROAD_LAYER_KIND.GROUND_HIGHWAY;
}

/** 经过一段路的车；高架和下面的路分开查。 */
export function createRoadFlowRequest(road: RoadSegmentView, tile: number): TrafficFlowRequest {
  return {
    title: road.elevated ? '这段高架的车' : '这段路的车',
    target: { kind: 'road', tile, layer: resolveRoadLayer(road) },
    buildingId: null,
    tiles: [tile],
  };
}

/** 经过一个匝道或立交的车。 */
export function createFacilityFlowRequest(facility: SyncFacilityObject): TrafficFlowRequest {
  return {
    title: `这个${resolveCityFacilityName(facility, BALANCE_CONFIG_V1)}的车`,
    target: { kind: 'object', objectId: facility.id },
    buildingId: null,
    tiles: collectTilesForRect(facility),
  };
}
