/** 把模拟层一次操作的增量转成同步通道的入参。 */

import type { BudgetByService, SyncChanges, TaxByClass } from '@city-link/protocol';
import type { KeptTileCharge, SimSyncDelta, ZoneSyncDelta } from '@city-link/sim';

/** 可入队的模拟增量联合类型（兼容道路/铁路/线路/清森林/拆除与分区画刷/分区拆除）。 */
export type AnySimSyncDelta = SimSyncDelta | ZoneSyncDelta;

/** 与 `SyncController` 结构兼容的增量同步通道入参。 */
export interface BuildSyncBatchInput {
  readonly moneyDelta?: number;
  readonly taxReportedByClass?: TaxByClass;
  readonly expenseReported?: number;
  readonly xpDelta?: number;
  readonly changes?: Partial<SyncChanges>;
  readonly budgetByService?: BudgetByService;
  readonly flushImmediately?: boolean;
  readonly rolledBackForestTiles?: number;
  readonly keptCharges?: readonly KeptTileCharge[];
}

interface BatchInputOptions {
  readonly flushImmediately?: boolean;
}

function isZoneSyncDelta(delta: AnySimSyncDelta): delta is ZoneSyncDelta {
  return 'zonePatches' in delta;
}

/** 两种增量都有的部分：楼和工程。 */
function toCommonChanges(delta: AnySimSyncDelta) {
  return {
    buildingsUpsert: [...delta.buildingsUpsert],
    buildingsRemove: [...delta.buildingsRemove],
    constructionsUpsert: [...delta.constructionsUpsert],
    constructionsCancel: {
      cancelledIds: [...delta.cancelledConstructionIds],
      clientCancelledBorderConstructionIds: [],
    },
  };
}

/** 道路、铁轨、设施和线路；没有铁轨和线路变化时不带这几个字段。 */
function toTransportChanges(delta: SimSyncDelta): Partial<SyncChanges> {
  return {
    roadsUpsert: [...delta.roadsUpsert],
    roadsRemove: [...delta.roadsRemove],
    objectsUpsert: [...delta.objectsUpsert],
    objectsRemove: [...delta.objectsRemove],
    ...(delta.railsUpsert?.length ? { railsUpsert: [...delta.railsUpsert] } : {}),
    ...(delta.railsRemove?.length ? { railsRemove: [...delta.railsRemove] } : {}),
    ...(delta.transitLinesUpsert?.length
      ? { transitLinesUpsert: [...delta.transitLinesUpsert] }
      : {}),
    ...(delta.transitLinesRemove?.length
      ? { transitLinesRemove: [...delta.transitLinesRemove] }
      : {}),
  };
}

function toFlushOption(options?: BatchInputOptions): BatchInputOptions {
  return options?.flushImmediately ? { flushImmediately: true } : {};
}

/** 撤销和取消附带的、只在本地合并队列时用的明细。 */
function toRollbackDetails({
  rolledBackForestTiles,
  keptCharges,
}: SimSyncDelta): Pick<BuildSyncBatchInput, 'rolledBackForestTiles' | 'keptCharges'> {
  return {
    ...(rolledBackForestTiles === undefined ? {} : { rolledBackForestTiles }),
    ...(keptCharges?.length ? { keptCharges } : {}),
  };
}

/** 将 `SimSyncDelta` 或 `ZoneSyncDelta` 转换为 `SyncController.enqueueLocalChanges` 入参。 */
export function anySimSyncDeltaToBatchInput(
  delta: AnySimSyncDelta,
  options?: BatchInputOptions,
): BuildSyncBatchInput {
  const { moneyDelta, expenseReported } = delta;
  if (isZoneSyncDelta(delta)) {
    return {
      moneyDelta,
      expenseReported,
      changes: {
        zonePatches: delta.zonePatches,
        ...toCommonChanges(delta),
        // 划区预付清森林费由服务端根据 zonePatches 核对，绝不重复上报 clearedForestTiles。
        clearedForestTiles: 0,
      },
      ...toFlushOption(options),
    };
  }
  return {
    moneyDelta,
    expenseReported,
    changes: {
      ...toTransportChanges(delta),
      ...toCommonChanges(delta),
      clearedForestTiles: delta.clearedForestTiles,
    },
    ...toRollbackDetails(delta),
    ...toFlushOption(options),
  };
}

/** 合并道路/铁轨/线路/设施拆除增量与分区/楼宇拆除增量为单一同步入参。 */
export function mergeDemolishSyncBatchInput(
  objectDelta: SimSyncDelta,
  zoneDelta: ZoneSyncDelta,
  options?: BatchInputOptions,
): BuildSyncBatchInput {
  const objects = toCommonChanges(objectDelta);
  const zones = toCommonChanges(zoneDelta);
  return {
    moneyDelta: objectDelta.moneyDelta + zoneDelta.moneyDelta,
    expenseReported: objectDelta.expenseReported + zoneDelta.expenseReported,
    changes: {
      zonePatches: [...zoneDelta.zonePatches],
      ...toTransportChanges(objectDelta),
      buildingsUpsert: [...objects.buildingsUpsert, ...zones.buildingsUpsert],
      buildingsRemove: [...objects.buildingsRemove, ...zones.buildingsRemove],
      constructionsUpsert: [...objects.constructionsUpsert, ...zones.constructionsUpsert],
      constructionsCancel: {
        cancelledIds: [
          ...objects.constructionsCancel.cancelledIds,
          ...zones.constructionsCancel.cancelledIds,
        ],
        clientCancelledBorderConstructionIds: [],
      },
      clearedForestTiles: objectDelta.clearedForestTiles,
    },
    ...toFlushOption(options),
  };
}

function concatBatchArrays<K extends keyof SyncChanges>(
  batches: readonly BuildSyncBatchInput[],
  key: K,
): NonNullable<SyncChanges[K]> extends readonly (infer T)[] ? T[] : never {
  const out: unknown[] = [];
  for (const batch of batches) {
    const arr = batch.changes?.[key];
    if (Array.isArray(arr)) {
      for (const item of arr) out.push(item);
    }
  }
  return out as NonNullable<SyncChanges[K]> extends readonly (infer T)[] ? T[] : never;
}

function mergeCancelledLists(batches: readonly BuildSyncBatchInput[]) {
  const cancelledIds: number[] = [];
  const clientCancelledBorderConstructionIds: number[] = [];
  for (const batch of batches) {
    const cancel = batch.changes?.constructionsCancel;
    if (!cancel) continue;
    cancelledIds.push(...cancel.cancelledIds);
    clientCancelledBorderConstructionIds.push(...cancel.clientCancelledBorderConstructionIds);
  }
  return { cancelledIds, clientCancelledBorderConstructionIds };
}

function mergeMultiBatchChanges(batches: readonly BuildSyncBatchInput[]): Partial<SyncChanges> {
  const railsUpsert = concatBatchArrays(batches, 'railsUpsert');
  const railsRemove = concatBatchArrays(batches, 'railsRemove');
  const transitLinesUpsert = concatBatchArrays(batches, 'transitLinesUpsert');
  const transitLinesRemove = concatBatchArrays(batches, 'transitLinesRemove');
  const zonePatches = concatBatchArrays(batches, 'zonePatches');
  return {
    roadsUpsert: concatBatchArrays(batches, 'roadsUpsert'),
    roadsRemove: concatBatchArrays(batches, 'roadsRemove'),
    ...(railsUpsert.length ? { railsUpsert } : {}),
    ...(railsRemove.length ? { railsRemove } : {}),
    objectsUpsert: concatBatchArrays(batches, 'objectsUpsert'),
    objectsRemove: concatBatchArrays(batches, 'objectsRemove'),
    buildingsUpsert: concatBatchArrays(batches, 'buildingsUpsert'),
    buildingsRemove: concatBatchArrays(batches, 'buildingsRemove'),
    ...(transitLinesUpsert.length ? { transitLinesUpsert } : {}),
    ...(transitLinesRemove.length ? { transitLinesRemove } : {}),
    ...(zonePatches.length ? { zonePatches } : {}),
    constructionsUpsert: concatBatchArrays(batches, 'constructionsUpsert'),
    constructionsCancel: mergeCancelledLists(batches),
    clearedForestTiles: batches.reduce((s, b) => s + (b.changes?.clearedForestTiles ?? 0), 0),
  };
}

/** 合并同一次边界当场确认操作截留的一或多笔本地增量，供原子 `city.sync` 随 `immediateOps` 一同上送。 */
export function mergeCapturedBuildSyncBatches(batches: readonly BuildSyncBatchInput[]): {
  readonly changes?: Partial<SyncChanges>;
  readonly moneyDelta?: number;
  readonly expenseReported?: number;
} {
  if (batches.length === 0) return {};
  if (batches.length === 1) {
    const [single] = batches;
    if (!single) return {};
    return {
      ...(single.changes ? { changes: single.changes } : {}),
      ...(single.moneyDelta !== undefined ? { moneyDelta: single.moneyDelta } : {}),
      ...(single.expenseReported !== undefined ? { expenseReported: single.expenseReported } : {}),
    };
  }
  return {
    moneyDelta: batches.reduce((s, b) => s + (b.moneyDelta ?? 0), 0),
    expenseReported: batches.reduce((s, b) => s + (b.expenseReported ?? 0), 0),
    changes: mergeMultiBatchChanges(batches),
  };
}
