/** 撤销和取消还没发出去的工程时，直接从离线队列里抵消，不让服务端先收到再退。 */

import type { SaveHeader, SyncChanges, SyncConstruction } from '@city-link/protocol';
import {
  countChangeItems,
  createEmptySyncChanges,
  ENTITY_ARRAY_KEYS,
  type EntityArrayKeys,
  listRemovedIds,
  listUpsertedIds,
  omitUpserts,
} from './sync-changes';
import {
  areZonePatchTileSetsEqual,
  canSafelyPruneAfterTarget,
  type CoalesceableBatchDraft,
  type CoalesceableQueuedBatch,
  collectBatchTouchedEntityIds,
  findSingleTargetBatchForCancels,
  hasNonZoneMutations,
  isCoalesceableCancelDraft,
  isEmptyBatchIgnoringBudget,
  isPureConstructionBatch,
  isPureZoneBrushBatch,
  normalizeZonePatchRanges,
  type SendProgress,
  type TileRange,
} from './sync-coalesce-batch';
import { type CoalesceCancelResult, finalizeCoalescedQueue } from './sync-coalesce-finalize';
import { moveKeptCharges } from './sync-coalesce-kept';

const DEFAULT_CLEAR_FOREST_PER_TILE = 1_500;

/** 新建时会一起登记的对象种类；楼由模拟自己长出来，不由工程新建。 */
const BUILT_KINDS = ENTITY_ARRAY_KEYS.filter(({ upsert }) => upsert !== 'buildingsUpsert');
const ROAD_KINDS = ENTITY_ARRAY_KEYS.filter(({ upsert }) => upsert === 'roadsUpsert');

export interface CoalesceCancelInput<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
> extends SendProgress {
  readonly queue: readonly TBatch[];
  readonly draft: TDraft;
  readonly clearForestPerTile?: number;
  readonly estimateChangesBuildCost?: (changes: SyncChanges) => number;
}

/** 找到的目标批次，以及草稿取消的是其中哪些工程。 */
interface CancelTarget<TBatch extends CoalesceableQueuedBatch> {
  readonly targetIdx: number;
  readonly target: TBatch;
  readonly matched: readonly SyncConstruction[];
}

function isClearForestOrder(c: SyncConstruction): boolean {
  return c.kind === 'build' && c.fromLevel === 0 && c.toLevel === 0;
}

function estimateRemovedObjectCost(
  target: CoalesceableQueuedBatch,
  removedIds: ReadonlySet<number>,
  estimateBuildCost?: (changes: SyncChanges) => number,
): number {
  if (removedIds.size === 0 || !estimateBuildCost) return 0;
  const { roadsUpsert, railsUpsert, objectsUpsert } = target.changes;
  const cost = estimateBuildCost({
    ...createEmptySyncChanges(),
    roadsUpsert: roadsUpsert.filter(({ id }) => removedIds.has(id)),
    railsUpsert: railsUpsert.filter(({ id }) => removedIds.has(id)),
    objectsUpsert: objectsUpsert.filter(({ id }) => removedIds.has(id)),
  });
  return Math.max(0, Math.floor(cost));
}

function computeNextClearedForestTiles(params: {
  target: CoalesceableQueuedBatch;
  cancelled: readonly SyncConstruction[];
  refund: number;
  nextExpenseReported: number;
  hasRemainingWork: boolean;
  clearForestPerTile: number;
  rolledBackForestTiles?: number;
  estimateBuildCost?: (changes: SyncChanges) => number;
}): number {
  const { target, cancelled, refund, clearForestPerTile } = params;
  const origCleared = target.changes.clearedForestTiles;
  if (origCleared <= 0 || clearForestPerTile <= 0) return origCleared;
  let nextCleared = origCleared;
  if (params.rolledBackForestTiles !== undefined) {
    nextCleared = Math.max(0, origCleared - Math.max(0, Math.floor(params.rolledBackForestTiles)));
  } else if (cancelled.some((c) => c.kind === 'build')) {
    const objCost = estimateRemovedObjectCost(
      target,
      collectBuiltObjectIds(cancelled),
      params.estimateBuildCost,
    );
    if (refund > objCost) {
      const rolledBack = Math.ceil((refund - objCost) / clearForestPerTile);
      nextCleared = Math.max(0, origCleared - rolledBack);
    }
  }
  if (!params.hasRemainingWork) {
    const affordable = Math.floor(params.nextExpenseReported / clearForestPerTile);
    nextCleared = Math.min(nextCleared, affordable);
  }
  return nextCleared;
}

function collectBuiltObjectIds(constructions: readonly SyncConstruction[]): Set<number> {
  return new Set(
    constructions
      .filter((c) => c.kind === 'build' && !isClearForestOrder(c))
      .map(({ objectId }) => objectId),
  );
}

function areAllIdsPresent(requiredIds: readonly number[], presentIds: readonly number[]): boolean {
  if (requiredIds.length === 0) return true;
  const present = new Set(presentIds);
  return requiredIds.every((id) => present.has(id));
}

/** 草稿移除的对象，都是目标批次新增或改动过的。 */
function areRemovedIdsSubsetOfTargetUpserts(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  return ENTITY_ARRAY_KEYS.every((kind) =>
    areAllIdsPresent(listRemovedIds(draft.changes, kind), listUpsertedIds(target.changes, kind)),
  );
}

/** 目标批次移除的对象，草稿都恢复了；楼的人数会跟着变，动过的楼也要全部恢复。 */
function restoresAllRemovedAndMutatedEntities(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  const mustRestore = (kind: EntityArrayKeys): readonly number[] =>
    kind.upsert === 'buildingsUpsert'
      ? [...listRemovedIds(target.changes, kind), ...listUpsertedIds(target.changes, kind)]
      : listRemovedIds(target.changes, kind);
  return (
    areRemovedIdsSubsetOfTargetUpserts(target, draft) &&
    ENTITY_ARRAY_KEYS.every((kind) =>
      areAllIdsPresent(mustRestore(kind), listUpsertedIds(draft.changes, kind)),
    )
  );
}

function hasDraftEntityRestorationsForPartialCancel(
  target: CoalesceableQueuedBatch,
  { changes }: CoalesceableBatchDraft,
): boolean {
  return (
    changes.zonePatches.length > 0 ||
    ENTITY_ARRAY_KEYS.some((kind) => countChangeItems(changes, kind.upsert) > 0) ||
    ENTITY_ARRAY_KEYS.some(
      (kind) =>
        !areAllIdsPresent(listRemovedIds(changes, kind), listUpsertedIds(target.changes, kind)),
    )
  );
}

function canCancelZoneBatchFully(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  if (!isPureZoneBrushBatch(target)) return false;
  if (draft.changes.zonePatches.length === 0) return false;
  if (target.expenseReported !== draft.moneyDelta) return false;
  if (hasNonZoneMutations(draft.changes)) return false;
  return areZonePatchTileSetsEqual(target.changes.zonePatches, draft.changes.zonePatches);
}

/** 草稿能不能整批抵消目标批次；能时返回涂过分区的格子段，不能时返回 null。 */
function matchFullUndoPair(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): TileRange[] | null {
  if (target.changes.zonePatches.length > 0) {
    return canCancelZoneBatchFully(target, draft)
      ? normalizeZonePatchRanges(target.changes.zonePatches)
      : null;
  }
  return draft.changes.zonePatches.length === 0 && isPureConstructionBatch(target) ? [] : null;
}

function buildHeaderOnlyBatch<TBatch extends CoalesceableQueuedBatch>(
  target: TBatch,
  saveHeader: SaveHeader,
): TBatch {
  return {
    ...target,
    moneyDelta: 0,
    expenseReported: 0,
    changes: createEmptySyncChanges(),
    saveHeader,
  };
}

function tryFullBatchUndoCoalesce<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(
  input: CoalesceCancelInput<TBatch, TDraft>,
  { targetIdx, target }: CancelTarget<TBatch>,
): CoalesceCancelResult<TBatch, TDraft> | null {
  const { queue, draft } = input;
  if (draft.moneyDelta < 0 || target.moneyDelta + draft.moneyDelta !== 0) return null;
  const targetZoneRanges = matchFullUndoPair(target, draft);
  if (!targetZoneRanges || !restoresAllRemovedAndMutatedEntities(target, draft)) return null;

  const touchedIds = collectBatchTouchedEntityIds(target);
  if (
    !canSafelyPruneAfterTarget({ queue, targetIdx, touchedIds, progress: input, targetZoneRanges })
  ) {
    return null;
  }

  const saveHeader = draft.saveHeader ?? target.saveHeader;
  const nextQueue = queue.flatMap((batch, idx) => {
    if (idx !== targetIdx) return [batch];
    return saveHeader ? [buildHeaderOnlyBatch(target, saveHeader)] : [];
  });
  return finalizeCoalescedQueue({
    queue: nextQueue,
    startIdx: saveHeader ? targetIdx + 1 : targetIdx,
    removedObjectIds: touchedIds,
    target,
    draft,
    targetRemoved: !saveHeader,
    progress: input,
  });
}

/** 取消以后不再改造的路；目标批次切开过旧路时，剩下的几段仍要上报。 */
function collectRevertedRoadIds(
  target: CoalesceableQueuedBatch,
  cancelled: readonly SyncConstruction[],
  remaining: readonly SyncConstruction[],
): Set<number> {
  if (target.changes.roadsRemove.length > 0) return new Set();
  const busyIds = new Set(remaining.map(({ objectId }) => objectId));
  return new Set(
    cancelled
      .filter((c) => c.kind === 'upgrade' && !busyIds.has(c.objectId))
      .map(({ objectId }) => objectId),
  );
}

/** 从目标批次里去掉取消的工程和随之消失的对象；地铁线取消时，跟着消失的站由草稿列出。 */
function removeCancelledWork(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
  cancelled: readonly SyncConstruction[],
): { readonly changes: SyncChanges; readonly prunedObjectIds: ReadonlySet<number> } {
  const cancelledIds = new Set(cancelled.map(({ id }) => id));
  const remaining = target.changes.constructionsUpsert.filter(({ id }) => !cancelledIds.has(id));
  const goneIds = new Set([
    ...collectBuiltObjectIds(cancelled),
    ...BUILT_KINDS.flatMap((kind) => listRemovedIds(draft.changes, kind)),
  ]);
  const withoutBuilt = omitUpserts(target.changes, BUILT_KINDS, goneIds);
  const revertedRoadIds = collectRevertedRoadIds(target, cancelled, remaining);
  return {
    changes: {
      ...omitUpserts(withoutBuilt, ROAD_KINDS, revertedRoadIds),
      constructionsUpsert: remaining,
    },
    prunedObjectIds: new Set([...cancelled.map(({ objectId }) => objectId), ...goneIds]),
  };
}

function hasRemainingWork(changes: SyncChanges): boolean {
  return (
    changes.constructionsUpsert.length > 0 ||
    BUILT_KINDS.some(
      ({ upsert, remove }) =>
        countChangeItems(changes, upsert) > 0 || countChangeItems(changes, remove) > 0,
    )
  );
}

function mergeOptionalBatchMeta(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): Pick<CoalesceableQueuedBatch, 'saveHeader' | 'budgetByService' | 'taxByClass'> {
  const saveHeader = draft.saveHeader ?? target.saveHeader;
  const budgetByService = draft.budgetByService ?? target.budgetByService;
  const taxByClass = draft.taxByClass ?? target.taxByClass;
  return {
    ...(saveHeader ? { saveHeader } : {}),
    ...(budgetByService ? { budgetByService: { ...budgetByService } } : {}),
    ...(taxByClass ? { taxByClass: { ...taxByClass } } : {}),
  };
}

function applyPartialCancelToTarget<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(
  input: CoalesceCancelInput<TBatch, TDraft>,
  { target, matched }: CancelTarget<TBatch>,
): { nextBatch: TBatch; prunedObjectIds: ReadonlySet<number> } | null {
  const { draft } = input;
  if (
    target.changes.zonePatches.length > 0 ||
    hasDraftEntityRestorationsForPartialCancel(target, draft)
  ) {
    return null;
  }
  const refund = draft.moneyDelta;
  const { changes, prunedObjectIds } = removeCancelledWork(target, draft, matched);
  const nextExpenseReported = Math.max(
    target.maintenanceReported ?? 0,
    target.expenseReported - refund,
  );
  const clearedForestTiles = computeNextClearedForestTiles({
    target,
    cancelled: matched,
    refund,
    nextExpenseReported,
    hasRemainingWork: hasRemainingWork(changes),
    clearForestPerTile: input.clearForestPerTile ?? DEFAULT_CLEAR_FOREST_PER_TILE,
    rolledBackForestTiles: draft.rolledBackForestTiles,
    estimateBuildCost: input.estimateChangesBuildCost,
  });
  const nextBatch: TBatch = {
    ...target,
    moneyDelta: target.moneyDelta + refund,
    expenseReported: nextExpenseReported,
    ...mergeOptionalBatchMeta(target, draft),
    changes: { ...changes, clearedForestTiles },
  };
  return { nextBatch, prunedObjectIds };
}

function tryPartialCancelCoalesce<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(
  input: CoalesceCancelInput<TBatch, TDraft>,
  found: CancelTarget<TBatch>,
): CoalesceCancelResult<TBatch, TDraft> | null {
  const { queue, draft } = input;
  const { targetIdx, target } = found;
  const partial = applyPartialCancelToTarget(input, found);
  if (!partial) return null;
  const { nextBatch, prunedObjectIds } = partial;
  if (
    !canSafelyPruneAfterTarget({ queue, targetIdx, touchedIds: prunedObjectIds, progress: input })
  ) {
    return null;
  }

  const moved = moveKeptCharges(
    queue.map((batch, idx) => (idx === targetIdx ? nextBatch : batch)),
    targetIdx,
    [...(target.carriedCharges ?? []), ...(draft.keptCharges ?? [])],
    input,
  );
  const settled = moved?.[targetIdx];
  if (!moved || !settled) return null;
  const targetRemoved = isEmptyBatchIgnoringBudget(settled);
  return finalizeCoalescedQueue({
    queue: moved.filter((_, idx) => idx !== targetIdx || !targetRemoved),
    startIdx: targetRemoved ? targetIdx : targetIdx + 1,
    removedObjectIds: prunedObjectIds,
    target,
    draft,
    targetRemoved,
    progress: input,
  });
}

/**
 * 尝试将待入队的撤销/取消草稿与未发送离线队列中对应的创建批次合并抵消。
 *
 * 严格跳过正在发送中的 `inFlight` 批次与无关操作，确保 120 秒周期同步前及离线场景下的
 * 10 秒撤销与 D8 按比例取消不把已取消工单延迟发往服务端触发超时拒退。
 */
export function coalesceCancelDraftWithQueue<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(input: CoalesceCancelInput<TBatch, TDraft>): CoalesceCancelResult<TBatch, TDraft> {
  const { queue, draft } = input;
  const passthrough: CoalesceCancelResult<TBatch, TDraft> = {
    coalesced: false,
    nextQueue: queue.slice(),
    remainingDraft: draft,
  };
  if (!isCoalesceableCancelDraft(draft)) return passthrough;

  const { cancelledIds } = draft.changes.constructionsCancel;
  const found = findSingleTargetBatchForCancels(queue, cancelledIds, input);
  if (!found) return passthrough;

  if (found.matched.length === found.target.changes.constructionsUpsert.length) {
    const fullUndo = tryFullBatchUndoCoalesce(input, found);
    if (fullUndo) return fullUndo;
  }
  return tryPartialCancelCoalesce(input, found) ?? passthrough;
}
