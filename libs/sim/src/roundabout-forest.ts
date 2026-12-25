/**
 * 环岛占地里的森林怎么清掉、怎么跟着修路取消。
 *
 * 环岛建成时，占地里的森林全部清掉，和修路清掉的一样，环岛没了也不恢复。建成以后换环岛，造价已经
 * 包含清林；修路时选的环岛，还没清过也没预付过清林费的格子按清林收钱、加进这次修路的工期，
 * 每个环岛单独记一个清林工程，清完才建成环岛。
 */

import type { SyncConstruction } from '@city-link/protocol';
import { clearForestListInState, recordConstruction } from './action-helpers';
import type { ActionContext } from './action-helpers';
import { isClearingWork } from './intersection-work-state';
import { listAbandonedRoundabouts, listTilesOfIntersectionWork } from './intersection-works';
import type { PlannedIntersectionItem } from './road-intersections';
import { listRoundaboutTiles } from './roundabout-footprint';
import { listPlannedRoundabouts } from './roundabout-forest-plan';
import { allocateObjectId, isForestCleared, isZoneForestPaid, listRoadSegments } from './sim-state';
import type { CitySimState } from './sim-state';
import type { SimTerrainView } from './terrain-view';

/** 修路落盘时清掉的环岛占地里的森林。 */
export interface PlannedRoundaboutForest {
  /** 清掉的格子，含预付过清林费的。 */
  readonly clearedTiles: readonly number[];
  /** 按环岛中心格索引的清林工程编号；没有要付钱的格子的环岛不在里面。 */
  readonly clearingIds: ReadonlyMap<number, number>;
}

/** 清掉一个环岛占地里还在的森林，返回清掉的格子。 */
function clearRoundaboutForest(
  state: CitySimState,
  terrain: SimTerrainView,
  center: number,
): number[] {
  return clearForestListInState(state, terrain, listRoundaboutTiles(center));
}

/**
 * 换路口的工程完工，换成环岛的清掉占地里的森林；在工程记录去掉以前调用。
 *
 * 清掉的格子记在工程上，撤销和取消时据此恢复，工程记录去掉时一起去掉。
 *
 * 只由换法触发：造价里包含的清林只有这一次。修路定下的环岛在确认时已经清过，那条路取消时退了
 * 清林费、恢复成森林的格子，不能再白清一次。
 */
export function clearConvertedForest(
  state: CitySimState,
  terrain: SimTerrainView,
  constructionId: number,
): void {
  const cleared = listTilesOfIntersectionWork(state.intersectionWorks, constructionId)
    .filter((center) => state.intersectionOverrides.get(center) === 'roundabout')
    .flatMap((center) => clearRoundaboutForest(state, terrain, center));
  if (cleared.length > 0) state.clearForestConstructionTiles.set(constructionId, cleared);
}

/** 这次动工已经登记的工程里，最晚完工的要多少秒。 */
function computeLongestWorkSec({ state, createdConstructionIds, nowMs }: ActionContext): number {
  const finishTimes = createdConstructionIds.map(
    (id) => state.constructions.get(id)?.finishAt ?? nowMs,
  );
  return (Math.max(nowMs, ...finishTimes) - nowMs) / 1_000;
}

/**
 * 修路落盘时清掉新环岛占地里的森林。
 *
 * 在路和匝道清过林以后、环岛生效以前调用。要付钱的格子记成清林工程，取消修路时据此退钱和恢复。
 * 清林排在修路后面，几个环岛依次清，所以工期从 `roadWorkSec`（路和它压到的森林的工期）往上加，
 * 最后一个清完正好是预览给出的工期；同一笔里有更晚完工的工程时等到它完工。
 */
export function commitPlannedRoundaboutForest(
  ctx: ActionContext,
  terrain: SimTerrainView,
  intersections: readonly PlannedIntersectionItem[],
  roadWorkSec: number,
): PlannedRoundaboutForest {
  const { state, config, syncDelta } = ctx;
  const longestWorkSec = computeLongestWorkSec(ctx);
  const clearedTiles: number[] = [];
  const clearingIds = new Map<number, number>();
  let clearedAtSec = roadWorkSec;
  for (const center of listPlannedRoundabouts(state, intersections)) {
    const cleared = clearRoundaboutForest(state, terrain, center);
    clearedTiles.push(...cleared);
    const payable = cleared.filter((tile) => !isZoneForestPaid(state, tile));
    if (payable.length === 0) continue;
    clearedAtSec += payable.length * config.time.constructionSec.clearForestPerTile;
    const constructionId = recordConstruction(ctx, {
      objectId: allocateObjectId(state),
      kind: 'build',
      fromLevel: 0,
      toLevel: 0,
      paid: payable.length * config.money.clearForestPerTile,
      durationSec: Math.max(clearedAtSec, longestWorkSec),
    });
    state.clearForestConstructionTiles.set(constructionId, payable);
    syncDelta.clearedForestTiles += payable.length;
    clearingIds.set(center, constructionId);
  }
  return { clearedTiles, clearingIds };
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
  { id }: Pick<SyncConstruction, 'id'>,
): SyncConstruction[] {
  const { clearForestConstructionTiles, constructions, intersectionWorks } = state;
  const isClearing = (constructionId: number): boolean => isClearingWork(state, constructionId);
  return listAbandonedRoundabouts(intersectionWorks, id, isClearing)
    .flatMap((center) => intersectionWorks.get(center) ?? [])
    .flatMap(({ constructionId }) => {
      const work = constructions.get(constructionId);
      const tiles = clearForestConstructionTiles.get(constructionId);
      const isLinked = work && tiles && isClearing(constructionId) && isStillVacant(state, tiles);
      return isLinked ? [work] : [];
    });
}
