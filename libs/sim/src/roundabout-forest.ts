/**
 * 环岛占地里的森林怎么清掉、怎么跟着修路取消。
 *
 * 环岛建成时，占地里的森林全部清掉，和修路清掉的一样，环岛没了也不恢复。建成以后换环岛，造价已经
 * 包含清林；修路时选的环岛，还没清过也没预付过清林费的格子按清林收钱，每个环岛单独记一个清林工程。
 */

import type { SyncConstruction } from '@city-link/protocol';
import { clearForestListInState, recordConstruction } from './action-helpers';
import type { ActionContext } from './action-helpers';
import { listAbandonedRoundabouts, listTilesOfIntersectionWork } from './intersection-works';
import type { PlannedIntersectionItem } from './road-intersections';
import { listRoundaboutTiles } from './roundabout-footprint';
import { listPlannedRoundabouts } from './roundabout-forest-plan';
import { allocateObjectId, isForestCleared, isZoneForestPaid, listRoadSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';

/** 清掉一个环岛占地里还在的森林，返回清掉的格子。 */
function clearRoundaboutForest(
  state: CitySimState,
  terrain: SimTerrainView,
  center: number,
): number[] {
  return clearForestListInState(state, terrain, listRoundaboutTiles(center));
}

/**
 * 换路口的工程完工，换成环岛的清掉占地里的森林，返回清掉的格子；在工程记录去掉以前调用。
 *
 * 只由换法触发：造价里包含的清林只有这一次。修路定下的环岛在确认时已经清过，那条路取消时退了
 * 清林费、恢复成森林的格子，不能再白清一次。
 */
export function clearConvertedForest(
  state: CitySimState,
  terrain: SimTerrainView,
  constructionId: number,
): number[] {
  return listTilesOfIntersectionWork(state.intersectionWorks, constructionId)
    .filter((center) => state.intersectionOverrides.get(center) === 'roundabout')
    .flatMap((center) => clearRoundaboutForest(state, terrain, center));
}

/**
 * 修路落盘时清掉新环岛占地里的森林，返回清掉的格子。
 *
 * 在路和匝道清过林以后、环岛生效以前调用。要付钱的格子记成清林工程，取消修路时据此退钱和恢复。
 */
export function commitPlannedRoundaboutForest(
  ctx: ActionContext,
  terrain: SimTerrainView,
  intersections: readonly PlannedIntersectionItem[],
): number[] {
  const { state, config, syncDelta } = ctx;
  return listPlannedRoundabouts(state, intersections).flatMap((center) => {
    const cleared = clearRoundaboutForest(state, terrain, center);
    const payable = cleared.filter((tile) => !isZoneForestPaid(state, tile));
    if (payable.length > 0) {
      const constructionId = recordConstruction(ctx, {
        objectId: allocateObjectId(state),
        kind: 'build',
        fromLevel: 0,
        toLevel: 0,
        paid: payable.length * config.money.clearForestPerTile,
        durationSec: payable.length * config.time.constructionSec.clearForestPerTile,
      });
      state.clearForestConstructionTiles.set(constructionId, payable);
      syncDelta.clearedForestTiles += payable.length;
    }
    return cleared;
  });
}

/**
 * 清过的格子都还空着，没有修上别的东西。
 *
 * 路要逐条看：路面的格子表到重建路网时才更新，刚修的路还不在里面。
 */
function isStillVacant(state: CitySimState, tiles: readonly number[]): boolean {
  const { facilityGrid, railGrid } = state;
  const isBare = (tile: number): boolean =>
    isForestCleared(state, tile) && !facilityGrid[tile] && !railGrid[tile];
  const clearedTiles = new Set(tiles);
  return (
    tiles.every(isBare) &&
    !listRoadSegments(state).some((road) => road.tiles.some((tile) => clearedTiles.has(tile)))
  );
}

/**
 * 取消这个修路工程时要一起取消的清林工程：它定下的环岛会跟着消失，占地里清过的格子也都还空着。
 *
 * 有格子已经修上别的路时，整笔清林照常做完，免得两端对恢复哪几格森林有分歧。
 */
export function listLinkedClearings(
  state: CitySimState,
  { id, startedAt }: Pick<SyncConstruction, 'id' | 'startedAt'>,
): SyncConstruction[] {
  const footprints = listAbandonedRoundabouts(state.intersectionWorks, id).map(
    (center) => new Set(listRoundaboutTiles(center)),
  );
  if (footprints.length === 0) return [];
  return [...state.clearForestConstructionTiles].flatMap(([constructionId, tiles]) => {
    const work = state.constructions.get(constructionId);
    const isLinked =
      work?.startedAt === startedAt &&
      work.kind === 'build' &&
      footprints.some((footprint) => tiles.every((tile) => footprint.has(tile))) &&
      isStillVacant(state, tiles);
    return isLinked ? [work] : [];
  });
}
