/** 在建工程清掉的森林怎么从城市状态收进存档、怎么放回去。 */

import { FOREST_WORK_KIND } from './codec-construction-forest';
import type { ConstructionForest } from './codec-construction-forest';
import type { CitySimState } from './sim-state';

/** 列出全部在建工程清掉的森林，按工程编号升序；没有清过森林的不列。 */
export function listConstructionForests(state: CitySimState): ConstructionForest[] {
  const clearings = Array.from(
    state.clearForestConstructionTiles,
    ([constructionId, tiles]): ConstructionForest => ({
      constructionId,
      kind: FOREST_WORK_KIND.CLEARING,
      costFloor: 0,
      tiles: [...tiles],
    }),
  );
  const routes = Array.from(
    state.roadConstructionForestMeta,
    ([constructionId, { roadOnlyCostFloor, clearedTiles }]): ConstructionForest => ({
      constructionId,
      kind: FOREST_WORK_KIND.ROUTE,
      costFloor: roadOnlyCostFloor,
      tiles: [...clearedTiles],
    }),
  );
  const facilities = Array.from(
    state.facilityConstructionForestMeta,
    ([constructionId, { facilityOnlyCostFloor, clearedTiles }]): ConstructionForest => ({
      constructionId,
      kind: FOREST_WORK_KIND.FACILITY,
      costFloor: facilityOnlyCostFloor,
      tiles: [...clearedTiles],
    }),
  );
  return [...clearings, ...routes, ...facilities]
    .filter(({ tiles }) => tiles.length > 0)
    .sort((a, b) => a.constructionId - b.constructionId || a.kind - b.kind);
}

/** 把一条记录放回城市状态，取消这个工程时据此退钱和恢复森林。 */
export function restoreConstructionForest(
  state: CitySimState,
  { constructionId, kind, costFloor, tiles }: ConstructionForest,
): void {
  const clearedTiles = [...tiles];
  switch (kind) {
    case FOREST_WORK_KIND.CLEARING:
      state.clearForestConstructionTiles.set(constructionId, clearedTiles);
      break;
    case FOREST_WORK_KIND.ROUTE:
      state.roadConstructionForestMeta.set(constructionId, {
        clearedTiles,
        roadOnlyCostFloor: costFloor,
      });
      break;
    case FOREST_WORK_KIND.FACILITY:
      state.facilityConstructionForestMeta.set(constructionId, {
        clearedTiles,
        facilityOnlyCostFloor: costFloor,
      });
      break;
  }
}
