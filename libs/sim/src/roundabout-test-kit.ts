/** 环岛测试共用的路口、住宅、修路和占住占地的帮手。 */

import type { SyncBuilding, SyncFacilityObject } from '@city-link/protocol';
import type { CommitActionSuccess } from './action-types';
import type { IntersectionKind } from './codec-sections';
import { commitRoadPlan } from './road-actions';
import { rebuildRoadGridAndGraph } from './road-graph';
import { previewRoadPlan } from './road-planner';
import type { RoadPlanPreview } from './road-planner';
import {
  getIntersectionAtTile,
  markRoadDerivedDirty,
  setIntersectionOverride,
  upsertBuilding,
  upsertFacility,
} from './sim-state';
import { tileIndexOf } from './terrain-view';
import { createTransitTestCity, layRoad } from './transit-test-kit';
import type { Point, TransitTestCity } from './transit-test-kit';

/** 测试里路口的中心。 */
export const CENTER: Point = [40, 40];
export const CENTER_TILE = tileIndexOf(...CENTER);

/** 测试里住宅的编号和住的人数。 */
export const HOUSE_ID = 500;
export const HOUSE_RESIDENTS = 24;

/** 修好一个十字路口，四条路各长 10 格。 */
export function layCross(city: TransitTestCity, [x, y]: Point): void {
  layRoad(city, [
    [x - 10, y],
    [x + 10, y],
  ]);
  layRoad(city, [
    [x, y - 10],
    [x, y + 10],
  ]);
}

/** 平地上只有一个十字路口的城市。 */
export function createCrossCity(): TransitTestCity {
  const city = createTransitTestCity();
  layCross(city, CENTER);
  rebuildRoadGridAndGraph(city.state);
  return city;
}

/** 让一个路口的环岛占住占地，并重建路网。 */
export function claimRoundabout(city: TransitTestCity, [x, y]: Point): void {
  setIntersectionOverride(city.state, tileIndexOf(x, y), 'roundabout');
  markRoadDerivedDirty(city.state);
  rebuildRoadGridAndGraph(city.state);
}

/** 十字路口已经是环岛的城市。 */
export function createRoundaboutCity(): TransitTestCity {
  const city = createCrossCity();
  claimRoundabout(city, CENTER);
  return city;
}

/** 放一栋 2×2 的住宅。 */
export function addHouse(city: TransitTestCity, [anchorX, anchorY]: Point): SyncBuilding {
  const house: SyncBuilding = {
    id: HOUSE_ID,
    type: 'residential',
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    doorRoadId: 0,
    category: 'res_low',
    variant: 1,
    styleSeed: 1,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [HOUSE_RESIDENTS, 0, 0, 0],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 0,
  };
  upsertBuilding(city.state, house);
  return house;
}

/** 放一座 2×2 的现成设施。 */
export function addFacility(
  city: TransitTestCity,
  [anchorX, anchorY]: Point,
  { id, kind, subtype }: Pick<SyncFacilityObject, 'id' | 'kind' | 'subtype'>,
): void {
  upsertFacility(city.state, {
    id,
    kind,
    subtype,
    level: 2,
    anchorX,
    anchorY,
    width: 2,
    depth: 2,
    status: 'active',
    startedAt: 0,
    finishAt: 0,
  });
}

/** 预览一条两车道；`picks` 是玩家在路口图标上点选的类型。 */
export function planRoad(
  city: TransitTestCity,
  points: readonly Point[],
  picks: Readonly<Record<number, IntersectionKind>> = {},
): RoadPlanPreview {
  return previewRoadPlan(city.state, city.terrain, {
    grade: 'two_lane',
    waypoints: points.map(([x, y]) => ({ x, y })),
    intersectionOverrides: picks,
  });
}

/** 按预览动工；不成功就抛错。 */
export function startRoad(city: TransitTestCity, plan: RoadPlanPreview): CommitActionSuccess {
  const result = commitRoadPlan(city.state, city.terrain, plan, city.now);
  if (!result.ok) throw new Error(`${result.errorCode}: ${plan.errorCodes.join(',')}`);
  return result;
}

/** 路网图里这个路口是什么类型；没有路口时是 undefined。 */
export function kindAt(city: TransitTestCity, [x, y]: Point): IntersectionKind | undefined {
  return getIntersectionAtTile(city.state, tileIndexOf(x, y))?.kind;
}
