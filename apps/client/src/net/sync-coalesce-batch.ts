/** 离线队列合并时对单个批次的判断：带了什么、能不能动、碰到了哪些对象。 */

import type {
  BaselineRebuild,
  BudgetByService,
  ImmediateOp,
  SaveHeader,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  TaxByClass,
  TaxRateByClass,
  ZonePatch,
} from '@city-link/protocol';
import {
  type ChangeArrayKey,
  countChangeItems,
  ENTITY_ARRAY_KEYS,
  listRemovedIds,
  listUpsertedIds,
} from './sync-changes';

const MAP_GRID_SIZE = 256;

/** 取消工程时，因为别的线还在用而没有退的一格钱；清林费算在 `forest` 层。 */
export interface KeptCharge {
  readonly tile: number;
  readonly amount: number;
  readonly layer: 'normal_road' | 'ground_highway' | 'elevated_highway' | 'rail' | 'forest';
}

/** 批次和草稿共有的内容（避免与 `sync-queue.ts` 形成循环依赖）。 */
interface CoalesceablePayload {
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported: number;
  readonly maintenanceReported?: number;
  readonly xpDelta: number;
  readonly changes: SyncChanges;
  readonly budgetByService?: BudgetByService;
  readonly taxByClass?: TaxRateByClass;
  readonly saveHeader?: SaveHeader;
  readonly baselineRebuild?: BaselineRebuild;
  readonly immediateOps?: ImmediateOp[];
}

/** 供离线队列取消合并逻辑消费的最小待发批次结构。 */
export interface CoalesceableQueuedBatch extends CoalesceablePayload {
  readonly batchId: string;
  readonly partCount: number;
  /** 从已经抵消的工程接过来的钱，已经算在这一批的支出里。 */
  readonly carriedCharges?: readonly KeptCharge[];
}

/** 供离线队列取消合并逻辑消费的最小入队草稿结构。 */
export interface CoalesceableBatchDraft extends CoalesceablePayload {
  /** 本次取消/撤销实际回滚的精确森林格数（由模拟层按真实地形造价计算）。 */
  readonly rolledBackForestTiles?: number;
  /** 本次取消没有退的钱留在哪些格子上。 */
  readonly keptCharges?: readonly KeptCharge[];
}

/** 哪些批次已经发出或正在发，不能再动。 */
export interface SendProgress {
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
}

/** 一段连续格子，`end` 不含。 */
export interface TileRange {
  readonly start: number;
  readonly end: number;
}

const ENTITY_CHANGE_KEYS: readonly ChangeArrayKey[] = ENTITY_ARRAY_KEYS.flatMap(
  ({ upsert, remove }) => [upsert, remove],
);

const ALL_CHANGE_ARRAY_KEYS: readonly ChangeArrayKey[] = [
  'zonePatches',
  'constructionsUpsert',
  ...ENTITY_CHANGE_KEYS,
];

/** 完工刷新只会改已有的对象，不会移除，也不会动分区和工程。 */
const COMPLETION_FORBIDDEN_ARRAY_KEYS: readonly ChangeArrayKey[] = [
  'zonePatches',
  'constructionsUpsert',
  ...ENTITY_ARRAY_KEYS.map(({ remove }) => remove),
];

/** 划分区时，楼会跟着刷新；其他对象有变化就不是单纯的划分区。 */
const NON_ZONE_MUTATION_ARRAY_KEYS = ENTITY_CHANGE_KEYS.filter((key) => key !== 'buildingsUpsert');

function isZeroTax(tax: TaxByClass): boolean {
  return (
    tax.residential === 0 && tax.commercial === 0 && tax.industrial === 0 && tax.agricultural === 0
  );
}

function hasAnyCancelIds(changes: SyncChanges): boolean {
  const cancel = changes.constructionsCancel;
  return cancel.cancelledIds.length > 0 || cancel.clientCancelledBorderConstructionIds.length > 0;
}

function hasAnyArrayItems(changes: SyncChanges, keys: readonly ChangeArrayKey[]): boolean {
  return keys.some((key) => countChangeItems(changes, key) > 0);
}

/** 除划分区以外，有没有别的对象变化。 */
export function hasNonZoneMutations(changes: SyncChanges): boolean {
  return hasAnyArrayItems(changes, NON_ZONE_MUTATION_ARRAY_KEYS);
}

function hasBlockingMetadata(batch: CoalesceablePayload): boolean {
  return Boolean(batch.baselineRebuild ?? batch.immediateOps?.length);
}

function hasCompletionBlockingMetadata(batch: CoalesceablePayload): boolean {
  return Boolean(batch.saveHeader ?? hasBlockingMetadata(batch));
}

function hasZeroMoneyAndXp(batch: CoalesceablePayload): boolean {
  return (
    batch.moneyDelta === 0 &&
    batch.expenseReported === 0 &&
    (batch.maintenanceReported ?? 0) === 0 &&
    batch.xpDelta === 0 &&
    isZeroTax(batch.taxReportedByClass)
  );
}

/** 除了预算档位，批次里什么都没有。 */
export function isEmptyBatchIgnoringBudget(batch: CoalesceableQueuedBatch): boolean {
  return (
    hasZeroMoneyAndXp(batch) &&
    !hasCompletionBlockingMetadata(batch) &&
    batch.changes.clearedForestTiles <= 0 &&
    !hasAnyCancelIds(batch.changes) &&
    !hasAnyArrayItems(batch.changes, ALL_CHANGE_ARRAY_KEYS)
  );
}

/** 把分区涂改整理成升序、互不相接的格子段。 */
export function normalizeZonePatchRanges(patches: readonly ZonePatch[]): TileRange[] {
  const raw = patches
    .filter((p) => p.count > 0)
    .map((p) => ({ start: p.start, end: p.start + p.count }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: TileRange[] = [];
  for (const r of raw) {
    const prev = merged[merged.length - 1];
    if (prev && r.start <= prev.end) {
      merged[merged.length - 1] = { start: prev.start, end: Math.max(prev.end, r.end) };
    } else {
      merged.push(r);
    }
  }
  return merged;
}

/** 两份分区涂改盖住的格子是否完全相同。 */
export function areZonePatchTileSetsEqual(
  a: readonly ZonePatch[],
  b: readonly ZonePatch[],
): boolean {
  const ra = normalizeZonePatchRanges(a);
  const rb = normalizeZonePatchRanges(b);
  if (ra.length !== rb.length) return false;
  return ra.every((range, i) => range.start === rb[i]?.start && range.end === rb[i].end);
}

function doesRangeOverlapTileRanges(
  ranges: readonly TileRange[],
  rowStart: number,
  rowEnd: number,
): boolean {
  for (const r of ranges) {
    if (r.start >= rowEnd) break;
    if (r.end > rowStart) return true;
  }
  return false;
}

function doesBuildingOverlapZoneRanges(b: SyncBuilding, ranges: readonly TileRange[]): boolean {
  for (let dy = 0; dy < b.depth; dy += 1) {
    const rowStart = (b.anchorY + dy) * MAP_GRID_SIZE + b.anchorX;
    if (doesRangeOverlapTileRanges(ranges, rowStart, rowStart + b.width)) return true;
  }
  return false;
}

function touchesZoneRanges(changes: SyncChanges, ranges: readonly TileRange[]): boolean {
  if (ranges.length === 0) return false;
  return (
    normalizeZonePatchRanges(changes.zonePatches).some(({ start, end }) =>
      doesRangeOverlapTileRanges(ranges, start, end),
    ) || changes.buildingsUpsert.some((b) => doesBuildingOverlapZoneRanges(b, ranges))
  );
}

/** 草稿是不是一次单纯的撤销或取消，可以拿来和待发批次抵消。 */
export function isCoalesceableCancelDraft(draft: CoalesceableBatchDraft): boolean {
  const cancel = draft.changes.constructionsCancel;
  if (cancel.cancelledIds.length === 0 || cancel.clientCancelledBorderConstructionIds.length > 0) {
    return false;
  }
  if (hasBlockingMetadata(draft)) return false;
  if (
    draft.xpDelta !== 0 ||
    draft.expenseReported !== 0 ||
    (draft.maintenanceReported ?? 0) !== 0 ||
    !isZeroTax(draft.taxReportedByClass)
  ) {
    return false;
  }
  return draft.changes.clearedForestTiles === 0 && draft.changes.constructionsUpsert.length === 0;
}

/** 批次没有拆开，也还没有发出过，内容可以改。 */
export function isSingleUnsentBatch(
  batch: CoalesceableQueuedBatch,
  progress: SendProgress,
): boolean {
  return (
    batch.partCount === 1 &&
    batch.batchId !== progress.inFlightBatchId &&
    !progress.attemptedBatchIds?.has(batch.batchId)
  );
}

function isEligibleTargetBatch(batch: CoalesceableQueuedBatch, progress: SendProgress): boolean {
  return (
    isSingleUnsentBatch(batch, progress) &&
    !hasBlockingMetadata(batch) &&
    batch.changes.constructionsUpsert.length > 0
  );
}

/** 预算档位能不能写进这个批次。 */
export function isSafeBudgetTargetBatch(
  batch: CoalesceableQueuedBatch,
  progress: SendProgress,
): boolean {
  return isSingleUnsentBatch(batch, progress) && !batch.baselineRebuild;
}

function hasOnlyConstructionMoney(batch: CoalesceableQueuedBatch): boolean {
  return (
    batch.xpDelta === 0 &&
    (batch.maintenanceReported ?? 0) === 0 &&
    isZeroTax(batch.taxReportedByClass) &&
    !hasBlockingMetadata(batch)
  );
}

/** 批次里是不是只有一次划分区。 */
export function isPureZoneBrushBatch(batch: CoalesceableQueuedBatch): boolean {
  const c = batch.changes;
  return (
    hasOnlyConstructionMoney(batch) &&
    c.zonePatches.length > 0 &&
    c.clearedForestTiles === 0 &&
    !hasAnyCancelIds(c) &&
    !hasNonZoneMutations(c)
  );
}

/** 批次里是不是只有建造、改造或拆除，没有划分区和取消。 */
export function isPureConstructionBatch(batch: CoalesceableQueuedBatch): boolean {
  return (
    hasOnlyConstructionMoney(batch) &&
    !hasAnyCancelIds(batch.changes) &&
    batch.changes.zonePatches.length === 0
  );
}

/** 批次里是不是只有完工带来的对象刷新，撤销时可以从中剔掉对象。 */
export function isPureCompletionRefreshBatch(
  batch: CoalesceableQueuedBatch,
  progress: SendProgress,
): boolean {
  return (
    isSingleUnsentBatch(batch, progress) &&
    hasZeroMoneyAndXp(batch) &&
    !hasCompletionBlockingMetadata(batch) &&
    batch.changes.clearedForestTiles === 0 &&
    !hasAnyCancelIds(batch.changes) &&
    !hasAnyArrayItems(batch.changes, COMPLETION_FORBIDDEN_ARRAY_KEYS)
  );
}

/** 批次碰到的全部对象编号，工程算它的对象。 */
export function collectBatchTouchedEntityIds({ changes }: CoalesceableQueuedBatch): Set<number> {
  return new Set([
    ...ENTITY_ARRAY_KEYS.flatMap((kind) => [
      ...listUpsertedIds(changes, kind),
      ...listRemovedIds(changes, kind),
    ]),
    ...changes.constructionsUpsert.map(({ objectId }) => objectId),
  ]);
}

/** 目标批次之后的批次有没有依赖它；只有完工刷新可以剔掉对象后照发。 */
export function canSafelyPruneAfterTarget(params: {
  readonly queue: readonly CoalesceableQueuedBatch[];
  readonly targetIdx: number;
  readonly touchedIds: ReadonlySet<number>;
  readonly progress: SendProgress;
  readonly targetZoneRanges?: readonly TileRange[];
}): boolean {
  const { queue, targetIdx, touchedIds, progress, targetZoneRanges = [] } = params;
  return queue.slice(targetIdx + 1).every((later) => {
    if (touchesZoneRanges(later.changes, targetZoneRanges)) return false;
    const references = [...collectBatchTouchedEntityIds(later)].some((id) => touchedIds.has(id));
    return !references || isPureCompletionRefreshBatch(later, progress);
  });
}

/** 找出开工了这些工程的唯一一个待发批次；分散在几个批次或有的找不到时返回 null。 */
export function findSingleTargetBatchForCancels<TBatch extends CoalesceableQueuedBatch>(
  queue: readonly TBatch[],
  cancelledIds: readonly number[],
  progress: SendProgress,
): { targetIdx: number; target: TBatch; matched: SyncConstruction[] } | null {
  const cancelSet = new Set<number>(cancelledIds);
  const hits = queue.flatMap((target, targetIdx) => {
    if (!isEligibleTargetBatch(target, progress)) return [];
    const matched = target.changes.constructionsUpsert.filter((c) => cancelSet.has(c.id));
    return matched.length > 0 ? [{ targetIdx, target, matched }] : [];
  });
  const [hit] = hits;
  return hit && hits.length === 1 && hit.matched.length === cancelSet.size ? hit : null;
}
