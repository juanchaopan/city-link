import type {
  BaselineRebuild,
  BudgetByService,
  ImmediateOp,
  SaveHeader,
  SyncBuilding,
  SyncChanges,
  SyncConstruction,
  TaxByClass,
  ZonePatch,
} from '@city-link/protocol';

const DEFAULT_CLEAR_FOREST_PER_TILE = 1_500;
const MAP_GRID_SIZE = 256;

/** 供离线队列取消合并逻辑消费的最小待发批次结构（避免与 `sync-queue.ts` 形成循环依赖）。 */
export interface CoalesceableQueuedBatch {
  readonly batchId: string;
  readonly partCount: number;
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported: number;
  readonly xpDelta: number;
  readonly changes: SyncChanges;
  readonly budgetByService?: BudgetByService;
  readonly saveHeader?: SaveHeader;
  readonly baselineRebuild?: BaselineRebuild;
  readonly immediateOps?: ImmediateOp[];
}

/** 供离线队列取消合并逻辑消费的最小入队草稿结构。 */
export interface CoalesceableBatchDraft {
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported: number;
  readonly xpDelta: number;
  readonly changes: SyncChanges;
  readonly budgetByService?: BudgetByService;
  readonly saveHeader?: SaveHeader;
  readonly baselineRebuild?: BaselineRebuild;
  readonly immediateOps?: ImmediateOp[];
  /** 本次取消/撤销实际回滚的精确森林格数（由模拟层按真实地形造价计算）。 */
  readonly rolledBackForestTiles?: number;
}

export interface CoalesceCancelInput<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
> {
  readonly queue: readonly TBatch[];
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
  readonly draft: TDraft;
  readonly clearForestPerTile?: number;
  readonly estimateChangesBuildCost?: (changes: SyncChanges) => number;
}

export interface CoalesceCancelResult<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
> {
  readonly coalesced: boolean;
  readonly nextQueue: TBatch[];
  readonly remainingDraft: TDraft | null;
}

function isZeroTax(tax: TaxByClass): boolean {
  return (
    tax.residential === 0 && tax.commercial === 0 && tax.industrial === 0 && tax.agricultural === 0
  );
}

const ALL_CHANGE_ARRAY_KEYS = [
  'zonePatches',
  'buildingsUpsert',
  'buildingsRemove',
  'roadsUpsert',
  'roadsRemove',
  'railsUpsert',
  'railsRemove',
  'objectsUpsert',
  'objectsRemove',
  'constructionsUpsert',
] as const;

const COMPLETION_FORBIDDEN_ARRAY_KEYS = [
  'zonePatches',
  'constructionsUpsert',
  'roadsRemove',
  'objectsRemove',
  'buildingsRemove',
  'railsUpsert',
  'railsRemove',
] as const;

function hasAnyCancelIds(changes: SyncChanges): boolean {
  const cancel = changes.constructionsCancel;
  return cancel.cancelledIds.length > 0 || cancel.clientCancelledBorderConstructionIds.length > 0;
}

function hasAnyArrayItems(
  changes: SyncChanges,
  keys: readonly (typeof ALL_CHANGE_ARRAY_KEYS)[number][],
): boolean {
  return keys.some((key) => changes[key].length > 0);
}

function hasAnyEntityChanges(changes: SyncChanges): boolean {
  return (
    changes.clearedForestTiles > 0 ||
    hasAnyCancelIds(changes) ||
    hasAnyArrayItems(changes, ALL_CHANGE_ARRAY_KEYS)
  );
}

function hasBlockingMetadata(batch: CoalesceableQueuedBatch): boolean {
  return Boolean(batch.baselineRebuild ?? batch.immediateOps?.length);
}

function hasCompletionBlockingMetadata(batch: CoalesceableQueuedBatch): boolean {
  return Boolean(batch.saveHeader ?? hasBlockingMetadata(batch));
}

function hasSpecialMetadata(batch: CoalesceableQueuedBatch): boolean {
  return Boolean(batch.saveHeader ?? batch.budgetByService ?? hasBlockingMetadata(batch));
}

function isEmptyBatchIgnoringBudget(batch: CoalesceableQueuedBatch): boolean {
  return (
    batch.moneyDelta === 0 &&
    batch.expenseReported === 0 &&
    batch.xpDelta === 0 &&
    isZeroTax(batch.taxReportedByClass) &&
    !hasCompletionBlockingMetadata(batch) &&
    !hasAnyEntityChanges(batch.changes)
  );
}

function isEmptyBatch(batch: CoalesceableQueuedBatch): boolean {
  return isEmptyBatchIgnoringBudget(batch) && !hasSpecialMetadata(batch);
}

const NON_ZONE_MUTATION_ARRAY_KEYS = [
  'roadsUpsert',
  'roadsRemove',
  'railsUpsert',
  'railsRemove',
  'objectsUpsert',
  'objectsRemove',
  'buildingsRemove',
] as const;

interface TileRange {
  readonly start: number;
  readonly end: number;
}

function normalizeZonePatchRanges(patches: readonly ZonePatch[]): TileRange[] {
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

function areZonePatchTileSetsEqual(a: readonly ZonePatch[], b: readonly ZonePatch[]): boolean {
  const ra = normalizeZonePatchRanges(a);
  const rb = normalizeZonePatchRanges(b);
  if (ra.length !== rb.length) return false;
  for (let i = 0; i < ra.length; i += 1) {
    if (ra[i]?.start !== rb[i]?.start || ra[i]?.end !== rb[i]?.end) return false;
  }
  return true;
}

function doZonePatchRangesOverlap(
  rangesA: readonly TileRange[],
  patchesB: readonly ZonePatch[],
): boolean {
  if (rangesA.length === 0 || patchesB.length === 0) return false;
  const rangesB = normalizeZonePatchRanges(patchesB);
  let i = 0;
  let j = 0;
  while (i < rangesA.length && j < rangesB.length) {
    const a = rangesA[i];
    const b = rangesB[j];
    if (!a || !b) break;
    if (a.end <= b.start) i += 1;
    else if (b.end <= a.start) j += 1;
    else return true;
  }
  return false;
}

function isCoalesceableCancelDraft(draft: CoalesceableBatchDraft): boolean {
  const cancel = draft.changes.constructionsCancel;
  if (cancel.cancelledIds.length === 0 || cancel.clientCancelledBorderConstructionIds.length > 0) {
    return false;
  }
  if (draft.baselineRebuild || draft.immediateOps?.length) return false;
  if (draft.xpDelta !== 0 || draft.expenseReported !== 0 || !isZeroTax(draft.taxReportedByClass)) {
    return false;
  }
  return draft.changes.clearedForestTiles === 0 && draft.changes.constructionsUpsert.length === 0;
}

function isEligibleTargetBatch(
  batch: CoalesceableQueuedBatch,
  inFlightBatchId: string | null,
  attemptedBatchIds?: ReadonlySet<string>,
): boolean {
  if (
    batch.batchId === inFlightBatchId ||
    attemptedBatchIds?.has(batch.batchId) ||
    batch.partCount > 1
  ) {
    return false;
  }
  if (batch.baselineRebuild || batch.immediateOps?.length) return false;
  return batch.changes.constructionsUpsert.length > 0;
}

function isSafeBudgetTargetBatch(
  batch: CoalesceableQueuedBatch,
  inFlightBatchId: string | null,
  attemptedBatchIds?: ReadonlySet<string>,
): boolean {
  return (
    batch.batchId !== inFlightBatchId &&
    !attemptedBatchIds?.has(batch.batchId) &&
    batch.partCount === 1 &&
    !batch.baselineRebuild
  );
}

function isPureZoneBrushBatch(batch: CoalesceableQueuedBatch): boolean {
  if (batch.xpDelta !== 0 || !isZeroTax(batch.taxReportedByClass) || hasBlockingMetadata(batch)) {
    return false;
  }
  const c = batch.changes;
  return (
    c.zonePatches.length > 0 &&
    c.clearedForestTiles === 0 &&
    !hasAnyCancelIds(c) &&
    !hasAnyArrayItems(c, NON_ZONE_MUTATION_ARRAY_KEYS)
  );
}

function isPureConstructionBatch(batch: CoalesceableQueuedBatch): boolean {
  if (batch.xpDelta !== 0 || !isZeroTax(batch.taxReportedByClass) || hasBlockingMetadata(batch)) {
    return false;
  }
  const c = batch.changes;
  return (
    !hasAnyCancelIds(c) &&
    c.zonePatches.length === 0 &&
    c.railsUpsert.length === 0 &&
    c.railsRemove.length === 0
  );
}

function isSingleUnsentBatch(
  batch: CoalesceableQueuedBatch,
  inFlightBatchId: string | null,
  attemptedBatchIds?: ReadonlySet<string>,
): boolean {
  return (
    batch.partCount === 1 &&
    batch.batchId !== inFlightBatchId &&
    !attemptedBatchIds?.has(batch.batchId)
  );
}

function isPureCompletionRefreshBatch(
  batch: CoalesceableQueuedBatch,
  inFlightBatchId: string | null,
  attemptedBatchIds?: ReadonlySet<string>,
): boolean {
  if (!isSingleUnsentBatch(batch, inFlightBatchId, attemptedBatchIds)) return false;
  if (
    batch.moneyDelta !== 0 ||
    batch.expenseReported !== 0 ||
    batch.xpDelta !== 0 ||
    !isZeroTax(batch.taxReportedByClass) ||
    hasCompletionBlockingMetadata(batch)
  ) {
    return false;
  }
  return (
    batch.changes.clearedForestTiles === 0 &&
    !hasAnyCancelIds(batch.changes) &&
    !hasAnyArrayItems(batch.changes, COMPLETION_FORBIDDEN_ARRAY_KEYS)
  );
}

function collectBatchTouchedEntityIds(batch: CoalesceableQueuedBatch): Set<number> {
  const ids = new Set<number>();
  const c = batch.changes;
  for (const r of c.roadsUpsert) ids.add(r.id);
  for (const id of c.roadsRemove) ids.add(id);
  for (const o of c.objectsUpsert) ids.add(o.id);
  for (const id of c.objectsRemove) ids.add(id);
  for (const b of c.buildingsUpsert) ids.add(b.id);
  for (const id of c.buildingsRemove) ids.add(id);
  for (const item of c.constructionsUpsert) ids.add(item.objectId);
  return ids;
}

function batchReferencesAnyId(batch: CoalesceableQueuedBatch, ids: ReadonlySet<number>): boolean {
  const c = batch.changes;
  return (
    c.roadsUpsert.some((r) => ids.has(r.id)) ||
    c.roadsRemove.some((id) => ids.has(id)) ||
    c.objectsUpsert.some((o) => ids.has(o.id)) ||
    c.objectsRemove.some((id) => ids.has(id)) ||
    c.buildingsUpsert.some((b) => ids.has(b.id)) ||
    c.buildingsRemove.some((id) => ids.has(id)) ||
    c.constructionsUpsert.some((item) => ids.has(item.objectId))
  );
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

function hasLaterBuildingOverlapWithZoneRanges(
  later: CoalesceableQueuedBatch,
  targetZoneRanges: readonly TileRange[],
): boolean {
  return later.changes.buildingsUpsert.some((b) =>
    doesBuildingOverlapZoneRanges(b, targetZoneRanges),
  );
}

function canSafelyPruneAfterTarget(params: {
  readonly queue: readonly CoalesceableQueuedBatch[];
  readonly targetIdx: number;
  readonly touchedIds: ReadonlySet<number>;
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
  readonly targetZoneRanges?: readonly TileRange[];
}): boolean {
  const { queue, targetIdx, touchedIds, inFlightBatchId, attemptedBatchIds } = params;
  const targetZoneRanges = params.targetZoneRanges ?? [];
  for (let j = targetIdx + 1; j < queue.length; j += 1) {
    const later = queue[j];
    if (!later) continue;
    if (
      targetZoneRanges.length > 0 &&
      (doZonePatchRangesOverlap(targetZoneRanges, later.changes.zonePatches) ||
        hasLaterBuildingOverlapWithZoneRanges(later, targetZoneRanges))
    ) {
      return false;
    }
    if (!batchReferencesAnyId(later, touchedIds)) continue;
    if (!isPureCompletionRefreshBatch(later, inFlightBatchId, attemptedBatchIds)) return false;
  }
  return true;
}

interface StripCompletionResult<TBatch extends CoalesceableQueuedBatch> {
  readonly queue: TBatch[];
  readonly latestStrippedBudget?: BudgetByService;
  readonly latestStrippedBudgetIdx: number;
  readonly latestKeptBudgetIdx: number;
}

function findLatestBudgetIndex(
  queue: readonly CoalesceableQueuedBatch[],
  startIdx: number,
): number {
  let latestIdx = -1;
  for (let i = startIdx; i < queue.length; i += 1) {
    if (queue[i]?.budgetByService) latestIdx = i;
  }
  return latestIdx;
}

function filterCompletionBatchObjects<TBatch extends CoalesceableQueuedBatch>(
  batch: TBatch,
  removedObjectIds: ReadonlySet<number>,
): TBatch {
  const nextChanges: SyncChanges = {
    ...batch.changes,
    roadsUpsert: batch.changes.roadsUpsert.filter((r) => !removedObjectIds.has(r.id)),
    objectsUpsert: batch.changes.objectsUpsert.filter((o) => !removedObjectIds.has(o.id)),
    buildingsUpsert: batch.changes.buildingsUpsert.filter((b) => !removedObjectIds.has(b.id)),
  };
  return { ...batch, changes: nextChanges };
}

interface StripLoopState<TBatch extends CoalesceableQueuedBatch> {
  readonly out: TBatch[];
  latestStrippedBudget?: BudgetByService;
  latestStrippedBudgetIdx: number;
  latestKeptBudgetIdx: number;
}

function processBatchForCompletionStrip<TBatch extends CoalesceableQueuedBatch>(
  batch: TBatch,
  idx: number,
  ctx: {
    readonly startIdx: number;
    readonly removedObjectIds: ReadonlySet<number>;
    readonly inFlightBatchId: string | null;
    readonly attemptedBatchIds?: ReadonlySet<string>;
  },
  acc: StripLoopState<TBatch>,
): void {
  const isTargetRefresh =
    idx >= ctx.startIdx &&
    isPureCompletionRefreshBatch(batch, ctx.inFlightBatchId, ctx.attemptedBatchIds);
  const candidate = isTargetRefresh
    ? filterCompletionBatchObjects(batch, ctx.removedObjectIds)
    : batch;
  if (isTargetRefresh && isEmptyBatchIgnoringBudget(candidate)) {
    if (batch.budgetByService) {
      acc.latestStrippedBudget = { ...batch.budgetByService };
      acc.latestStrippedBudgetIdx = idx;
    }
    return;
  }
  acc.out.push(candidate);
  if (idx >= ctx.startIdx && candidate.budgetByService) acc.latestKeptBudgetIdx = idx;
}

function stripObjectsFromCompletionBatches<TBatch extends CoalesceableQueuedBatch>(params: {
  readonly queue: TBatch[];
  readonly startIdx: number;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
}): StripCompletionResult<TBatch> {
  const { queue, startIdx, removedObjectIds, inFlightBatchId, attemptedBatchIds } = params;
  if (removedObjectIds.size === 0) {
    return {
      queue,
      latestStrippedBudgetIdx: -1,
      latestKeptBudgetIdx: findLatestBudgetIndex(queue, startIdx),
    };
  }
  const acc: StripLoopState<TBatch> = {
    out: [],
    latestStrippedBudgetIdx: -1,
    latestKeptBudgetIdx: -1,
  };
  const ctx = { startIdx, removedObjectIds, inFlightBatchId, attemptedBatchIds };
  for (let i = 0; i < queue.length; i += 1) {
    const batch = queue[i];
    if (batch) processBatchForCompletionStrip(batch, i, ctx, acc);
  }
  return {
    queue: acc.out,
    ...(acc.latestStrippedBudget ? { latestStrippedBudget: acc.latestStrippedBudget } : {}),
    latestStrippedBudgetIdx: acc.latestStrippedBudgetIdx,
    latestKeptBudgetIdx: acc.latestKeptBudgetIdx,
  };
}

function resolveBudgetToPreserve<TBatch extends CoalesceableQueuedBatch>(params: {
  readonly draftBudget?: BudgetByService;
  readonly targetBudget?: BudgetByService;
  readonly targetRemoved: boolean;
  readonly stripped: StripCompletionResult<TBatch>;
}): BudgetByService | undefined {
  if (params.draftBudget) return { ...params.draftBudget };
  const { latestStrippedBudget, latestStrippedBudgetIdx, latestKeptBudgetIdx } = params.stripped;
  if (latestStrippedBudget && latestStrippedBudgetIdx > latestKeptBudgetIdx) {
    return { ...latestStrippedBudget };
  }
  if (params.targetRemoved && params.targetBudget && latestKeptBudgetIdx < 0) {
    return { ...params.targetBudget };
  }
  return undefined;
}

function findSafeBudgetTailIndex(
  queue: readonly CoalesceableQueuedBatch[],
  inFlightBatchId: string | null,
  attemptedBatchIds?: ReadonlySet<string>,
): number {
  for (let i = queue.length - 1; i >= 0; i -= 1) {
    const b = queue[i];
    if (b && isSafeBudgetTargetBatch(b, inFlightBatchId, attemptedBatchIds)) return i;
  }
  return -1;
}

function hasTrailingBudgetEntry(
  queue: readonly CoalesceableQueuedBatch[],
  tailIdx: number,
): boolean {
  for (let j = tailIdx + 1; j < queue.length; j += 1) {
    if (queue[j]?.budgetByService) return true;
  }
  return false;
}

function applyBudgetToSafeTail<TBatch extends CoalesceableQueuedBatch>(params: {
  readonly queue: TBatch[];
  readonly budget: BudgetByService;
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
}): { readonly queue: TBatch[]; readonly attached: boolean } {
  const { queue, budget, inFlightBatchId, attemptedBatchIds } = params;
  const tailIdx = findSafeBudgetTailIndex(queue, inFlightBatchId, attemptedBatchIds);
  if (tailIdx < 0 || hasTrailingBudgetEntry(queue, tailIdx)) {
    return { queue, attached: false };
  }
  const next = queue.slice();
  for (let i = 0; i < tailIdx; i += 1) {
    const b = next[i];
    if (b?.budgetByService && isSafeBudgetTargetBatch(b, inFlightBatchId, attemptedBatchIds)) {
      next[i] = { ...b, budgetByService: { ...budget } };
    }
  }
  const tail = next[tailIdx];
  if (tail) next[tailIdx] = { ...tail, budgetByService: { ...budget } };
  return { queue: next, attached: true };
}

const STRIPPED_BUDGET_DRAFT_KEYS = new Set([
  'batchId',
  'saveHeader',
  'baselineRebuild',
  'immediateOps',
  'rolledBackForestTiles',
]);

function buildBudgetOnlyRemainingDraft<TDraft extends CoalesceableBatchDraft>(
  draft: TDraft,
  budget: BudgetByService,
): TDraft {
  const cleaned: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(draft)) {
    if (!STRIPPED_BUDGET_DRAFT_KEYS.has(key)) cleaned[key] = value;
  }
  cleaned.moneyDelta = 0;
  cleaned.expenseReported = 0;
  cleaned.xpDelta = 0;
  cleaned.taxReportedByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
  cleaned.changes = createEmptyChangesShell();
  cleaned.budgetByService = { ...budget };
  return cleaned as TDraft;
}

function preserveBudgetAfterCoalesce<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(params: {
  readonly queue: TBatch[];
  readonly target: TBatch;
  readonly draft: TDraft;
  readonly targetRemoved: boolean;
  readonly budget?: BudgetByService;
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
}): { readonly queue: TBatch[]; readonly remainingDraft: TDraft | null } {
  if (!params.budget) return { queue: params.queue, remainingDraft: null };
  const applied = applyBudgetToSafeTail({
    queue: params.queue,
    budget: params.budget,
    inFlightBatchId: params.inFlightBatchId,
    attemptedBatchIds: params.attemptedBatchIds,
  });
  if (applied.attached) return { queue: applied.queue, remainingDraft: null };
  if (!params.targetRemoved) {
    return {
      queue: params.queue,
      remainingDraft: buildBudgetOnlyRemainingDraft(params.draft, params.budget),
    };
  }
  const budgetOnlyBatch: TBatch = {
    ...params.target,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    changes: createEmptyChangesShell(),
    budgetByService: { ...params.budget },
  };
  return { queue: [...params.queue, budgetOnlyBatch], remainingDraft: null };
}

function finalizeCoalescedQueue<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(params: {
  readonly queue: TBatch[];
  readonly startIdx: number;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly target: TBatch;
  readonly draft: TDraft;
  readonly targetRemoved: boolean;
  readonly inFlightBatchId: string | null;
  readonly attemptedBatchIds?: ReadonlySet<string>;
}): CoalesceCancelResult<TBatch, TDraft> {
  const stripped = stripObjectsFromCompletionBatches({
    queue: params.queue,
    startIdx: params.startIdx,
    removedObjectIds: params.removedObjectIds,
    inFlightBatchId: params.inFlightBatchId,
    attemptedBatchIds: params.attemptedBatchIds,
  });
  const budget = resolveBudgetToPreserve({
    draftBudget: params.draft.budgetByService,
    targetBudget: params.target.budgetByService,
    targetRemoved: params.targetRemoved,
    stripped,
  });
  const preserved = preserveBudgetAfterCoalesce({
    queue: stripped.queue,
    target: params.target,
    draft: params.draft,
    targetRemoved: params.targetRemoved,
    budget,
    inFlightBatchId: params.inFlightBatchId,
    attemptedBatchIds: params.attemptedBatchIds,
  });
  return {
    coalesced: true,
    nextQueue: preserved.queue,
    remainingDraft: preserved.remainingDraft,
  };
}

function createEmptyChangesShell(): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
  };
}

function isClearForestOrder(c: SyncConstruction): boolean {
  return c.kind === 'build' && c.fromLevel === 0 && c.toLevel === 0;
}

function estimateRemovedObjectCost(
  target: CoalesceableQueuedBatch,
  cancelled: readonly SyncConstruction[],
  estimateBuildCost?: (changes: SyncChanges) => number,
): number {
  const buildObjIds = new Set<number>();
  for (const c of cancelled) {
    if (c.kind === 'build' && !isClearForestOrder(c)) {
      buildObjIds.add(c.objectId);
    }
  }
  if (buildObjIds.size === 0) return 0;
  const removedRoads = target.changes.roadsUpsert.filter((r) => buildObjIds.has(r.id));
  const removedObjects = target.changes.objectsUpsert.filter((o) => buildObjIds.has(o.id));
  if (estimateBuildCost) {
    return Math.max(
      0,
      Math.floor(
        estimateBuildCost({
          ...createEmptyChangesShell(),
          roadsUpsert: removedRoads,
          objectsUpsert: removedObjects,
        }),
      ),
    );
  }
  return 0;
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
  const origCleared = params.target.changes.clearedForestTiles;
  if (origCleared <= 0 || params.clearForestPerTile <= 0) return origCleared;
  let nextCleared = origCleared;
  if (params.rolledBackForestTiles !== undefined) {
    nextCleared = Math.max(0, origCleared - Math.max(0, Math.floor(params.rolledBackForestTiles)));
  } else if (params.cancelled.some((c) => c.kind === 'build')) {
    const objCost = estimateRemovedObjectCost(
      params.target,
      params.cancelled,
      params.estimateBuildCost,
    );
    if (params.refund > objCost) {
      const rolledBack = Math.ceil((params.refund - objCost) / params.clearForestPerTile);
      nextCleared = Math.max(0, origCleared - rolledBack);
    }
  }
  if (!params.hasRemainingWork) {
    const affordable = Math.floor(params.nextExpenseReported / params.clearForestPerTile);
    nextCleared = Math.min(nextCleared, affordable);
  }
  return nextCleared;
}

function areAllIdsPresent(
  requiredIds: readonly number[],
  presentIds: ReadonlySet<number>,
): boolean {
  return requiredIds.every((id) => presentIds.has(id));
}

function areRemovedIdsSubsetOfTargetUpserts(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  const targetRoadIds = new Set(target.changes.roadsUpsert.map((r) => r.id));
  const targetObjIds = new Set(target.changes.objectsUpsert.map((o) => o.id));
  const targetBldIds = new Set(target.changes.buildingsUpsert.map((b) => b.id));
  return (
    areAllIdsPresent(draft.changes.roadsRemove, targetRoadIds) &&
    areAllIdsPresent(draft.changes.objectsRemove, targetObjIds) &&
    areAllIdsPresent(draft.changes.buildingsRemove, targetBldIds) &&
    draft.changes.railsUpsert.length === 0 &&
    draft.changes.railsRemove.length === 0
  );
}

function restoresAllRemovedAndMutatedEntities(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  if (!areRemovedIdsSubsetOfTargetUpserts(target, draft)) return false;
  if (target.changes.roadsRemove.length > 0) {
    const restoredRoadIds = new Set(draft.changes.roadsUpsert.map((r) => r.id));
    if (!areAllIdsPresent(target.changes.roadsRemove, restoredRoadIds)) return false;
  }
  if (target.changes.objectsRemove.length > 0) {
    const restoredObjIds = new Set(draft.changes.objectsUpsert.map((o) => o.id));
    if (!areAllIdsPresent(target.changes.objectsRemove, restoredObjIds)) return false;
  }
  if (target.changes.buildingsUpsert.length > 0 || target.changes.buildingsRemove.length > 0) {
    const restoredBldIds = new Set(draft.changes.buildingsUpsert.map((b) => b.id));
    if (!target.changes.buildingsUpsert.every((b) => restoredBldIds.has(b.id))) return false;
    if (!areAllIdsPresent(target.changes.buildingsRemove, restoredBldIds)) return false;
  }
  return true;
}

function hasDraftEntityRestorationsForPartialCancel(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  const dc = draft.changes;
  if (
    dc.roadsUpsert.length > 0 ||
    dc.buildingsUpsert.length > 0 ||
    dc.objectsUpsert.length > 0 ||
    dc.railsUpsert.length > 0 ||
    dc.zonePatches.length > 0
  ) {
    return true;
  }
  return !areRemovedIdsSubsetOfTargetUpserts(target, draft);
}

function canCancelZoneBatchFully(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): boolean {
  if (!isPureZoneBrushBatch(target)) return false;
  if (draft.changes.zonePatches.length === 0) return false;
  if (target.expenseReported !== draft.moneyDelta) return false;
  if (hasAnyArrayItems(draft.changes, NON_ZONE_MUTATION_ARRAY_KEYS)) return false;
  return areZonePatchTileSetsEqual(target.changes.zonePatches, draft.changes.zonePatches);
}

function isMatchingFullUndoPair(
  target: CoalesceableQueuedBatch,
  draft: CoalesceableBatchDraft,
): { ok: boolean; zoneRanges: TileRange[] } {
  if (target.changes.zonePatches.length > 0) {
    return canCancelZoneBatchFully(target, draft)
      ? { ok: true, zoneRanges: normalizeZonePatchRanges(target.changes.zonePatches) }
      : { ok: false, zoneRanges: [] };
  }
  if (draft.changes.zonePatches.length > 0 || !isPureConstructionBatch(target)) {
    return { ok: false, zoneRanges: [] };
  }
  return { ok: true, zoneRanges: [] };
}

function buildHeaderOnlyBatch<TBatch extends CoalesceableQueuedBatch>(
  target: TBatch,
  saveHeader: SaveHeader,
): TBatch {
  return {
    ...target,
    moneyDelta: 0,
    expenseReported: 0,
    changes: createEmptyChangesShell(),
    saveHeader,
  };
}

function tryFullBatchUndoCoalesce<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(params: {
  queue: readonly TBatch[];
  targetIdx: number;
  target: TBatch;
  draft: TDraft;
  inFlightBatchId: string | null;
  attemptedBatchIds?: ReadonlySet<string>;
}): CoalesceCancelResult<TBatch, TDraft> | null {
  const { queue, targetIdx, target, draft, inFlightBatchId, attemptedBatchIds } = params;
  if (draft.moneyDelta < 0 || target.moneyDelta + draft.moneyDelta !== 0) return null;
  const pair = isMatchingFullUndoPair(target, draft);
  if (!pair.ok || !restoresAllRemovedAndMutatedEntities(target, draft)) return null;

  const touchedIds = collectBatchTouchedEntityIds(target);
  const pruneOk = canSafelyPruneAfterTarget({
    queue,
    targetIdx,
    touchedIds,
    inFlightBatchId,
    attemptedBatchIds,
    targetZoneRanges: pair.zoneRanges,
  });
  if (!pruneOk) return null;

  const effectiveSaveHeader = draft.saveHeader ?? target.saveHeader;
  const targetRemoved = !effectiveSaveHeader;
  const nextQueue = effectiveSaveHeader
    ? queue.map((b, idx) =>
        idx === targetIdx ? buildHeaderOnlyBatch(target, effectiveSaveHeader) : b,
      )
    : queue.filter((_, idx) => idx !== targetIdx);
  return finalizeCoalescedQueue({
    queue: nextQueue,
    startIdx: targetRemoved ? targetIdx : targetIdx + 1,
    removedObjectIds: touchedIds,
    target,
    draft,
    targetRemoved,
    inFlightBatchId,
    attemptedBatchIds,
  });
}

function shouldStripUpgradeRoadUpsert(
  target: CoalesceableQueuedBatch,
  remainingConstructions: readonly SyncConstruction[],
  objectId: number,
): boolean {
  if (target.changes.roadsRemove.length > 0) return false;
  return !remainingConstructions.some((item) => item.objectId === objectId);
}

function collectCancelRemovalSets(
  target: CoalesceableQueuedBatch,
  cancelled: readonly SyncConstruction[],
  remainingConstructions: readonly SyncConstruction[],
): { removedRoadIds: Set<number>; removedFacilityIds: Set<number>; prunedObjectIds: Set<number> } {
  const removedRoadIds = new Set<number>();
  const removedFacilityIds = new Set<number>();
  const prunedObjectIds = new Set<number>();
  for (const c of cancelled) {
    prunedObjectIds.add(c.objectId);
    if (c.kind === 'build' && !isClearForestOrder(c)) {
      removedRoadIds.add(c.objectId);
      removedFacilityIds.add(c.objectId);
    } else if (
      c.kind === 'upgrade' &&
      shouldStripUpgradeRoadUpsert(target, remainingConstructions, c.objectId)
    ) {
      removedRoadIds.add(c.objectId);
    }
  }
  return { removedRoadIds, removedFacilityIds, prunedObjectIds };
}

function hasRemainingWorkAfterCancel(
  target: CoalesceableQueuedBatch,
  remainingCount: number,
  roadsCount: number,
  objectsCount: number,
): boolean {
  return (
    remainingCount > 0 ||
    roadsCount > 0 ||
    objectsCount > 0 ||
    target.changes.roadsRemove.length > 0 ||
    target.changes.objectsRemove.length > 0
  );
}

function applyPartialCancelToTarget<TBatch extends CoalesceableQueuedBatch>(params: {
  target: TBatch;
  draft: CoalesceableBatchDraft;
  cancelled: readonly SyncConstruction[];
  cancelledIdSet: ReadonlySet<number>;
  clearForestPerTile: number;
  estimateBuildCost?: (changes: SyncChanges) => number;
}): { nextBatch: TBatch; prunedObjectIds: Set<number> } | null {
  const { target, draft, cancelled, cancelledIdSet } = params;
  if (
    target.changes.zonePatches.length > 0 ||
    hasDraftEntityRestorationsForPartialCancel(target, draft)
  ) {
    return null;
  }
  const refund = draft.moneyDelta;
  const remaining = target.changes.constructionsUpsert.filter((c) => !cancelledIdSet.has(c.id));
  const { removedRoadIds, removedFacilityIds, prunedObjectIds } = collectCancelRemovalSets(
    target,
    cancelled,
    remaining,
  );
  const nextRoadsUpsert = target.changes.roadsUpsert.filter((r) => !removedRoadIds.has(r.id));
  const nextObjectsUpsert = target.changes.objectsUpsert.filter(
    (o) => !removedFacilityIds.has(o.id),
  );
  const nextExpenseReported = Math.max(0, target.expenseReported - refund);
  const nextCleared = computeNextClearedForestTiles({
    target,
    cancelled,
    refund,
    nextExpenseReported,
    hasRemainingWork: hasRemainingWorkAfterCancel(
      target,
      remaining.length,
      nextRoadsUpsert.length,
      nextObjectsUpsert.length,
    ),
    clearForestPerTile: params.clearForestPerTile,
    rolledBackForestTiles: draft.rolledBackForestTiles,
    estimateBuildCost: params.estimateBuildCost,
  });
  const saveHeader = draft.saveHeader ?? target.saveHeader;
  const budgetByService = draft.budgetByService ?? target.budgetByService;
  const nextBatch: TBatch = {
    ...target,
    moneyDelta: target.moneyDelta + refund,
    expenseReported: nextExpenseReported,
    ...(saveHeader ? { saveHeader } : {}),
    ...(budgetByService ? { budgetByService: { ...budgetByService } } : {}),
    changes: {
      ...target.changes,
      roadsUpsert: nextRoadsUpsert,
      objectsUpsert: nextObjectsUpsert,
      constructionsUpsert: remaining,
      clearedForestTiles: nextCleared,
    },
  };
  return { nextBatch, prunedObjectIds };
}

function findSingleTargetBatchForCancels<TBatch extends CoalesceableQueuedBatch>(
  queue: readonly TBatch[],
  inFlightBatchId: string | null,
  cancelledIds: readonly number[],
  attemptedBatchIds?: ReadonlySet<string>,
): { targetIdx: number; target: TBatch; matched: SyncConstruction[] } | null {
  const cancelSet = new Set<number>(cancelledIds);
  let foundIdx = -1;
  let matched: SyncConstruction[] = [];

  for (let i = 0; i < queue.length; i += 1) {
    const batch = queue[i];
    if (!batch || !isEligibleTargetBatch(batch, inFlightBatchId, attemptedBatchIds)) continue;
    const hits = batch.changes.constructionsUpsert.filter((c) => cancelSet.has(c.id));
    if (hits.length === 0) continue;
    if (foundIdx !== -1) return null;
    foundIdx = i;
    matched = hits;
  }
  if (foundIdx < 0 || matched.length !== cancelSet.size) return null;
  const target = queue[foundIdx];
  return target ? { targetIdx: foundIdx, target, matched } : null;
}

function tryPartialCancelCoalesce<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(params: {
  readonly input: CoalesceCancelInput<TBatch, TDraft>;
  readonly targetIdx: number;
  readonly target: TBatch;
  readonly matched: readonly SyncConstruction[];
  readonly cancelledIds: readonly number[];
}): CoalesceCancelResult<TBatch, TDraft> | null {
  const { input, targetIdx, target, matched, cancelledIds } = params;
  const cancelledObjIds = new Set<number>(matched.map((c) => c.objectId));
  if (
    !canSafelyPruneAfterTarget({
      queue: input.queue,
      targetIdx,
      touchedIds: cancelledObjIds,
      inFlightBatchId: input.inFlightBatchId,
      attemptedBatchIds: input.attemptedBatchIds,
    })
  ) {
    return null;
  }

  const partial = applyPartialCancelToTarget({
    target,
    draft: input.draft,
    cancelled: matched,
    cancelledIdSet: new Set<number>(cancelledIds),
    clearForestPerTile: input.clearForestPerTile ?? DEFAULT_CLEAR_FOREST_PER_TILE,
    estimateBuildCost: input.estimateChangesBuildCost,
  });
  if (!partial) return null;

  const updatedQueue = input.queue.slice();
  const targetRemoved =
    isEmptyBatch(partial.nextBatch) || isEmptyBatchIgnoringBudget(partial.nextBatch);
  if (targetRemoved) updatedQueue.splice(targetIdx, 1);
  else updatedQueue[targetIdx] = partial.nextBatch;

  return finalizeCoalescedQueue({
    queue: updatedQueue,
    startIdx: targetRemoved ? targetIdx : targetIdx + 1,
    removedObjectIds: partial.prunedObjectIds,
    target,
    draft: input.draft,
    targetRemoved,
    inFlightBatchId: input.inFlightBatchId,
    attemptedBatchIds: input.attemptedBatchIds,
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
  const { queue, inFlightBatchId, attemptedBatchIds, draft } = input;
  const passthrough: CoalesceCancelResult<TBatch, TDraft> = {
    coalesced: false,
    nextQueue: queue.slice(),
    remainingDraft: draft,
  };
  if (!isCoalesceableCancelDraft(draft)) return passthrough;

  const cancelledIds = draft.changes.constructionsCancel.cancelledIds;
  const found = findSingleTargetBatchForCancels(
    queue,
    inFlightBatchId,
    cancelledIds,
    attemptedBatchIds,
  );
  if (!found) return passthrough;

  const { targetIdx, target, matched } = found;
  if (matched.length === target.changes.constructionsUpsert.length) {
    const fullUndo = tryFullBatchUndoCoalesce({
      queue,
      targetIdx,
      target,
      draft,
      inFlightBatchId,
      attemptedBatchIds,
    });
    if (fullUndo) return fullUndo;
  }

  return (
    tryPartialCancelCoalesce({ input, targetIdx, target, matched, cancelledIds }) ?? passthrough
  );
}
