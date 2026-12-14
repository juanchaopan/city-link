import type {
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
  SyncRoadSegment,
  ZonePatch,
} from '@city-link/protocol';
import {
  type ActionFailure,
  type CitySimState,
  type DemolishPreview,
  type SimSyncDelta,
  SIM_MAP_SIZE,
  SIM_TILE_COUNT,
  tileIndexOf,
  tileXOf,
  tileYOf,
  type ZoneActionFailure,
  type ZoneBrushPreview,
  type ZoneDemolishUndoHandle,
  type ZoneOrBuildingDemolishPreview,
  type ZoneSyncDelta,
  type ZoneUndoHandle,
} from '@city-link/sim';
import { collectTilesForRect } from './city-sim-bridge';

const MAX_CONTIGUOUS_EMPTY_ZONE_TILES = 1_024;
const ORTHO_DIRS: readonly (readonly [number, number])[] = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

/** 可入队的模拟增量联合类型（兼容道路/清森林/拆除与分区画刷/分区拆除）。 */
export type AnySimSyncDelta = SimSyncDelta | ZoneSyncDelta;

/** 与 `SyncController` 结构兼容的增量同步通道入参。 */
export interface BuildSyncBatchInput {
  readonly moneyDelta?: number;
  readonly expenseReported?: number;
  readonly changes?: Partial<SyncChanges>;
  readonly flushImmediately?: boolean;
  readonly rolledBackForestTiles?: number;
}

function isZoneSyncDelta(delta: AnySimSyncDelta): delta is ZoneSyncDelta {
  return 'zonePatches' in delta;
}

/** 将 `SimSyncDelta` 或 `ZoneSyncDelta` 转换为 `SyncController.enqueueLocalChanges` 入参。 */
export function anySimSyncDeltaToBatchInput(
  delta: AnySimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): BuildSyncBatchInput {
  if (isZoneSyncDelta(delta)) {
    return {
      moneyDelta: delta.moneyDelta,
      expenseReported: delta.expenseReported,
      changes: {
        zonePatches: delta.zonePatches,
        buildingsUpsert: delta.buildingsUpsert,
        constructionsUpsert: delta.constructionsUpsert,
        constructionsCancel: {
          cancelledIds: delta.cancelledConstructionIds,
          clientCancelledBorderConstructionIds: [],
        },
        // 划区预付清森林费由服务端根据 zonePatches 核对，绝不重复上报 clearedForestTiles。
        clearedForestTiles: 0,
      },
      ...(options?.flushImmediately ? { flushImmediately: true } : {}),
    };
  }
  return {
    moneyDelta: delta.moneyDelta,
    expenseReported: delta.expenseReported,
    changes: {
      roadsUpsert: delta.roadsUpsert,
      roadsRemove: delta.roadsRemove,
      objectsUpsert: delta.objectsUpsert,
      objectsRemove: delta.objectsRemove,
      buildingsUpsert: delta.buildingsUpsert,
      buildingsRemove: delta.buildingsRemove,
      constructionsUpsert: delta.constructionsUpsert,
      constructionsCancel: {
        cancelledIds: delta.cancelledConstructionIds,
        clientCancelledBorderConstructionIds: [],
      },
      clearedForestTiles: delta.clearedForestTiles,
    },
    ...(delta.rolledBackForestTiles !== undefined
      ? { rolledBackForestTiles: delta.rolledBackForestTiles }
      : {}),
    ...(options?.flushImmediately ? { flushImmediately: true } : {}),
  };
}

/** 合并道路/设施拆除增量与分区/楼宇拆除增量为单一同步入参。 */
export function mergeDemolishSyncBatchInput(
  roadDelta: SimSyncDelta,
  zoneDelta: ZoneSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): BuildSyncBatchInput {
  const buildingsUpsert: SyncBuilding[] = [
    ...roadDelta.buildingsUpsert,
    ...zoneDelta.buildingsUpsert,
  ];
  const constructionsUpsert: SyncConstruction[] = [
    ...roadDelta.constructionsUpsert,
    ...zoneDelta.constructionsUpsert,
  ];
  const cancelledIds: number[] = [
    ...roadDelta.cancelledConstructionIds,
    ...zoneDelta.cancelledConstructionIds,
  ];
  const roadsUpsert: SyncRoadSegment[] = [...roadDelta.roadsUpsert];
  const objectsUpsert: SyncFacilityObject[] = [...roadDelta.objectsUpsert];
  const zonePatches: ZonePatch[] = [...zoneDelta.zonePatches];
  return {
    moneyDelta: roadDelta.moneyDelta + zoneDelta.moneyDelta,
    expenseReported: roadDelta.expenseReported + zoneDelta.expenseReported,
    changes: {
      zonePatches,
      roadsUpsert,
      roadsRemove: roadDelta.roadsRemove,
      objectsUpsert,
      objectsRemove: roadDelta.objectsRemove,
      buildingsUpsert,
      buildingsRemove: roadDelta.buildingsRemove,
      constructionsUpsert,
      constructionsCancel: { cancelledIds, clientCancelledBorderConstructionIds: [] },
      clearedForestTiles: roadDelta.clearedForestTiles,
    },
    ...(options?.flushImmediately ? { flushImmediately: true } : {}),
  };
}

/** 将 `ZoneActionFailure` 归一化为控制器对外统一的 `ActionFailure`。 */
export function mapZoneFailureToActionFailure(failure: ZoneActionFailure): ActionFailure {
  if (failure.errorCode === 'LEVEL_LOCKED') {
    return { ok: false, errorCode: 'LEVEL_LOCKED' };
  }
  if (failure.errorCode === 'INSUFFICIENT_FUNDS') {
    return {
      ok: false,
      errorCode: 'INSUFFICIENT_FUNDS',
      requiredMoney: failure.requiredMoney,
      shortfall: failure.shortfall,
    };
  }
  if (failure.errorCode === 'UNDO_EXPIRED') {
    return { ok: false, errorCode: 'UNDO_EXPIRED' };
  }
  if (failure.errorCode === 'UNDO_NOT_APPLICABLE') {
    return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  }
  return { ok: false, errorCode: 'INVALID_PLAN' };
}

/** 收集分区画刷变更与征收楼宇涉及的所有需要标脏的格索引。 */
export function collectZoneBrushDirtyTiles(
  state: CitySimState,
  preview: ZoneBrushPreview,
): number[] {
  const tiles = [...preview.tileIndices];
  for (const bId of preview.expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 收集分区撤销句柄涉及的全部标脏格索引。 */
export function collectZoneUndoDirtyTiles(state: CitySimState, handle: ZoneUndoHandle): number[] {
  const tiles: number[] = [];
  for (const snap of handle.tileSnapshots) {
    tiles.push(snap.tileIndex);
  }
  for (const snap of handle.buildingSnapshots) {
    const b = state.buildings.get(snap.id);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 收集分区+楼拆除预览或撤销句柄涉及的全部标脏格索引。 */
export function collectZoneDemolishDirtyTiles(
  state: CitySimState,
  target: Pick<ZoneOrBuildingDemolishPreview, 'buildingIds' | 'zoneTiles'>,
): number[] {
  const tiles: number[] = [...target.zoneTiles];
  for (const bId of target.buildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 收集分区+楼拆除撤销句柄涉及的全部标脏格索引。 */
export function collectZoneDemolishUndoDirtyTiles(
  state: CitySimState,
  handle: ZoneDemolishUndoHandle,
): number[] {
  const tiles: number[] = [...handle.zoneTiles];
  for (const snap of handle.buildingSnapshots) {
    const b = state.buildings.get(snap.id);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

/** 将纯“分区 + 楼”拆除预览包装为兼容 `DemolishPreview` 形状的对象。 */
export function wrapZoneDemolishAsDemolishPreview(
  zonePreview: ZoneOrBuildingDemolishPreview,
): DemolishPreview {
  return {
    valid: zonePreview.valid,
    canAfford: true,
    canConfirm: zonePreview.canConfirm,
    shortfall: 0,
    roadSegmentIds: [],
    facilityIds: [],
    buildingIds: [...zonePreview.buildingIds],
    disconnectedBuildingIds: [],
    disconnectedBuildingCount: 0,
    disconnectedPopulation: 0,
    demolishedBuildingPopulation: zonePreview.affectedCount,
    totalAffectedPopulation: zonePreview.affectedCount,
    totalCost: 0,
    undoWindowSec: zonePreview.undoWindowSec,
  };
}

function isEmptyZoneMatch(state: CitySimState, idx: number, zoneCode: number): boolean {
  return (
    (state.zoneGrid[idx] ?? 0) === zoneCode &&
    (state.buildingGrid[idx] ?? 0) === 0 &&
    (state.facilityGrid[idx] ?? 0) === 0 &&
    (state.railGrid[idx] ?? 0) === 0
  );
}

function enqueueEmptyZoneNeighbors(
  state: CitySimState,
  cur: number,
  zoneCode: number,
  visited: Set<number>,
  queue: number[],
): void {
  const cx = tileXOf(cur, SIM_MAP_SIZE);
  const cy = tileYOf(cur, SIM_MAP_SIZE);
  for (const [dx, dy] of ORTHO_DIRS) {
    const nx = cx + dx;
    const ny = cy + dy;
    if (nx < 0 || ny < 0 || nx >= SIM_MAP_SIZE || ny >= SIM_MAP_SIZE) continue;
    const nIdx = tileIndexOf(nx, ny, SIM_MAP_SIZE);
    if (visited.has(nIdx) || !isEmptyZoneMatch(state, nIdx, zoneCode)) continue;
    visited.add(nIdx);
    queue.push(nIdx);
  }
}

/** 沿四邻域收集与目标空分区格同类的整片连续空分区轮廓格集（用于 E12 高亮）。 */
export function collectContiguousEmptyZoneTiles(state: CitySimState, startTile: number): number[] {
  if (startTile < 0 || startTile >= SIM_TILE_COUNT) return [];
  const zoneCode = state.zoneGrid[startTile] ?? 0;
  if (zoneCode === 0 || !isEmptyZoneMatch(state, startTile, zoneCode)) return [];

  const visited = new Set<number>([startTile]);
  const queue: number[] = [startTile];
  let head = 0;

  while (head < queue.length && visited.size < MAX_CONTIGUOUS_EMPTY_ZONE_TILES) {
    const cur = queue[head] ?? -1;
    head += 1;
    enqueueEmptyZoneNeighbors(state, cur, zoneCode, visited, queue);
  }
  return Array.from(visited).sort((a, b) => a - b);
}
