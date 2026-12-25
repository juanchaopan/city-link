/** 看一批上报的改动里有什么，决定核对时要准备哪些数据。 */

import type { SyncChanges } from '@city-link/protocol';

/** 完整改动里有没有城市内容；云存档读不到时，要靠它重建基线。 */
export function hasBaselineChangesData(changes: SyncChanges): boolean {
  const lists: readonly (readonly unknown[] | undefined)[] = [
    changes.zonePatches,
    changes.buildingsUpsert,
    changes.roadsUpsert,
    changes.railsUpsert,
    changes.objectsUpsert,
    changes.transitLinesUpsert,
    changes.constructionsUpsert,
  ];
  return lists.some((list) => list !== undefined && list.length > 0);
}

/**
 * 核对这批改动要不要地形：坡、桥和森林影响造价，拆除和取消影响森林的恢复。
 *
 * 只动线路时不用：公交线走在已核的路上，地铁线从地下过，地铁站随设施一起上报。
 */
export function changesNeedTerrain(changes: SyncChanges): boolean {
  const { cancelledIds, clientCancelledBorderConstructionIds } = changes.constructionsCancel;
  const lists: readonly (readonly unknown[])[] = [
    changes.zonePatches,
    changes.buildingsUpsert,
    changes.roadsUpsert,
    changes.roadsRemove,
    changes.railsUpsert,
    changes.railsRemove,
    changes.objectsUpsert,
    changes.objectsRemove,
    changes.constructionsUpsert,
    cancelledIds,
    clientCancelledBorderConstructionIds,
  ];
  return changes.clearedForestTiles > 0 || lists.some((list) => list.length > 0);
}
