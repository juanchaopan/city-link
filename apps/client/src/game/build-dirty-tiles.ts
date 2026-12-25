/** 收集一次操作影响到、需要重画的格子。公交线和地铁线画在单独的图层上，不算在内。 */

import {
  type CitySimState,
  type DemolishPreview,
  getRailSegment,
  getRoadSegment,
  listRoundaboutTiles,
  listTilesOfIntersectionWork,
  type RailPlanPreview,
  type RailStationPreview,
  type RoadPlanPreview,
  type TransitLinePlan,
  type UndoRecord,
} from '@city-link/sim';
import { collectTilesForRect } from './city-building-changes';

function collectBuildingTiles(state: CitySimState, ids: Iterable<number>): number[] {
  return [...ids].flatMap((id) => {
    const building = state.buildings.get(id);
    return building ? collectTilesForRect(building) : [];
  });
}

function collectFacilityTiles(state: CitySimState, ids: Iterable<number>): number[] {
  return [...ids].flatMap((id) => {
    const facility = state.facilities.get(id);
    return facility ? collectTilesForRect(facility) : [];
  });
}

/** 编号是道路或铁轨时返回它的格子，都不是时为空。 */
function getTrackTiles(state: CitySimState, id: number): readonly number[] {
  return (getRoadSegment(state, id) ?? getRailSegment(state, id))?.tiles ?? [];
}

/** 一个工程改动的路口的格子；路口换类型时环岛的整块占地都要重画。 */
export function collectIntersectionWorkTiles(
  { intersectionWorks }: CitySimState,
  constructionId: number,
): number[] {
  return listTilesOfIntersectionWork(intersectionWorks, constructionId).flatMap((tile) =>
    listRoundaboutTiles(tile),
  );
}

/** 清掉的森林和征收的楼。 */
function collectClearanceTiles(
  state: CitySimState,
  plan: {
    readonly clearedForestTiles: readonly number[];
    readonly expropriatedBuildingIds: readonly number[];
  },
): number[] {
  return [...plan.clearedForestTiles, ...collectBuildingTiles(state, plan.expropriatedBuildingIds)];
}

/** 修路涉及的格子，含匝道、立交和环岛的整块占地；占地里的树在确认时就清掉。 */
export function collectRoadPlanTiles(state: CitySimState, plan: RoadPlanPreview): number[] {
  const structures = [...plan.ramps, ...plan.interchanges].filter(
    ({ status }) => status === 'valid',
  );
  const roundabouts = plan.intersections.filter(({ kind }) => kind === 'roundabout');
  return [
    ...plan.pathTiles,
    ...structures.flatMap((rect) => collectTilesForRect(rect)),
    ...roundabouts.flatMap(({ tileIndex }) => listRoundaboutTiles(tileIndex)),
    ...collectClearanceTiles(state, plan),
  ];
}

/** 修铁路涉及的格子。 */
export function collectRailPlanTiles(state: CitySimState, plan: RailPlanPreview): number[] {
  return [...plan.pathTiles, ...collectClearanceTiles(state, plan)];
}

/** 放火车站涉及的格子。 */
export function collectRailStationTiles(state: CitySimState, plan: RailStationPreview): number[] {
  return [...collectTilesForRect(plan.rect), ...collectClearanceTiles(state, plan)];
}

/** 造线涉及的地面格子，也就是新地铁站和它清掉的东西。 */
export function collectTransitPlanTiles(state: CitySimState, plan: TransitLinePlan): number[] {
  return [
    ...plan.newStationRects.flatMap((rect) => collectTilesForRect(rect)),
    ...collectClearanceTiles(state, plan),
  ];
}

/** 拆除涉及的格子。 */
export function collectDemolishTiles(state: CitySimState, preview: DemolishPreview): number[] {
  const railIds = (preview.railSections ?? []).map(({ railId }) => railId);
  const trackIds = new Set([...preview.roadSegmentIds, ...railIds]);
  return [
    ...[...trackIds].flatMap((id) => getTrackTiles(state, id)),
    ...collectFacilityTiles(state, preview.facilityIds),
    ...collectBuildingTiles(state, preview.buildingIds),
  ];
}

/**
 * 一次操作留下的撤销记录涉及的格子。
 *
 * 撤销时要在撤销之前收集，新建的对象和工程撤销以后就查不到了。
 */
export function collectUndoTiles(state: CitySimState, undo: UndoRecord): number[] {
  const facilityIds = undo.facilitySnapshots.map(({ id }) => id);
  const buildingIds = undo.buildingSnapshots.map(({ id }) => id);
  return [
    ...undo.clearedForestTiles,
    ...[...undo.roadSnapshots, ...undo.railSnapshots].flatMap(({ id, previous }) => [
      ...getTrackTiles(state, id),
      ...(previous?.tiles ?? []),
    ]),
    ...collectFacilityTiles(state, facilityIds),
    ...collectBuildingTiles(state, buildingIds),
    ...undo.createdConstructionIds.flatMap((id) => collectIntersectionWorkTiles(state, id)),
  ];
}

function collectPendingUpgradeTiles(state: CitySimState, constructionId: number): number[] {
  const upgrade = state.pendingFacilityUpgrades.get(constructionId);
  if (!upgrade) return [];
  return [
    ...collectTilesForRect({
      anchorX: upgrade.fromAnchorX,
      anchorY: upgrade.fromAnchorY,
      width: upgrade.fromWidth,
      depth: upgrade.fromDepth,
    }),
    ...collectTilesForRect({
      anchorX: upgrade.toAnchorX,
      anchorY: upgrade.toAnchorY,
      width: upgrade.toWidth,
      depth: upgrade.toDepth,
    }),
  ];
}

/** 一个工程清掉的森林。 */
function collectConstructionForest(state: CitySimState, constructionId: number): number[] {
  const metas = [
    state.facilityConstructionForestMeta.get(constructionId),
    state.roadConstructionForestMeta.get(constructionId),
  ];
  return [
    ...(state.clearForestConstructionTiles.get(constructionId) ?? []),
    ...metas.flatMap((meta) => (meta ? [...meta.clearedTiles] : [])),
  ];
}

/** 取消一个工程涉及的格子；线路的工程连着它要停的地铁站一起算。 */
export function collectConstructionTiles(state: CitySimState, constructionId: number): number[] {
  const construction = state.constructions.get(constructionId);
  if (!construction) return [];
  const { objectId } = construction;
  const stops = state.transitLines.get(objectId)?.stops ?? [];
  const stationIds = stops.map((stop) => state.facilityGrid[stop] ?? 0);
  return [
    ...getTrackTiles(state, objectId),
    ...collectFacilityTiles(state, [objectId, ...stationIds]),
    ...collectConstructionForest(state, constructionId),
    ...collectPendingUpgradeTiles(state, constructionId),
    ...collectIntersectionWorkTiles(state, constructionId),
  ];
}
