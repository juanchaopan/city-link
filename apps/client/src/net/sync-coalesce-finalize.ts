/** 抵消一个待发批次以后的收尾：从完工刷新里剔掉消失的对象，并保住最新的预算档位。 */

import type { BudgetByService, TaxRateByClass } from '@city-link/protocol';
import { createEmptySyncChanges, ENTITY_ARRAY_KEYS, omitUpserts } from './sync-changes';
import {
  type CoalesceableBatchDraft,
  type CoalesceableQueuedBatch,
  isEmptyBatchIgnoringBudget,
  isPureCompletionRefreshBatch,
  isSafeBudgetTargetBatch,
  type SendProgress,
} from './sync-coalesce-batch';

/** 合并结果：是否抵消、新的队列，以及还要继续入队的草稿。 */
export interface CoalesceCancelResult<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
> {
  readonly coalesced: boolean;
  readonly nextQueue: TBatch[];
  readonly remainingDraft: TDraft | null;
}

export interface SyncPolicyFields {
  readonly budgetByService?: BudgetByService;
  readonly taxByClass?: TaxRateByClass;
}

interface StripCompletionResult<TBatch extends CoalesceableQueuedBatch> {
  readonly queue: TBatch[];
  readonly latestStrippedBudget?: BudgetByService;
  readonly latestStrippedBudgetIdx: number;
  readonly latestKeptBudgetIdx: number;
  readonly latestStrippedTax?: TaxRateByClass;
  readonly latestStrippedTaxIdx: number;
  readonly latestKeptTaxIdx: number;
}

interface StripLoopState<TBatch extends CoalesceableQueuedBatch> {
  readonly out: TBatch[];
  latestStrippedBudget?: BudgetByService;
  latestStrippedBudgetIdx: number;
  latestKeptBudgetIdx: number;
  latestStrippedTax?: TaxRateByClass;
  latestStrippedTaxIdx: number;
  latestKeptTaxIdx: number;
}

interface StripContext {
  readonly startIdx: number;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly progress: SendProgress;
}

function recordStrippedPolicies<TBatch extends CoalesceableQueuedBatch>(
  batch: TBatch,
  idx: number,
  acc: StripLoopState<TBatch>,
): void {
  if (batch.budgetByService) {
    acc.latestStrippedBudget = { ...batch.budgetByService };
    acc.latestStrippedBudgetIdx = idx;
  }
  if (batch.taxByClass) {
    acc.latestStrippedTax = { ...batch.taxByClass };
    acc.latestStrippedTaxIdx = idx;
  }
}

function processBatchForCompletionStrip<TBatch extends CoalesceableQueuedBatch>(
  batch: TBatch,
  idx: number,
  ctx: StripContext,
  acc: StripLoopState<TBatch>,
): void {
  const isTargetRefresh =
    ctx.removedObjectIds.size > 0 &&
    idx >= ctx.startIdx &&
    isPureCompletionRefreshBatch(batch, ctx.progress);
  const candidate = isTargetRefresh
    ? { ...batch, changes: omitUpserts(batch.changes, ENTITY_ARRAY_KEYS, ctx.removedObjectIds) }
    : batch;
  if (isTargetRefresh && isEmptyBatchIgnoringBudget(candidate)) {
    recordStrippedPolicies(batch, idx, acc);
    return;
  }
  acc.out.push(candidate);
  if (idx >= ctx.startIdx && candidate.budgetByService) acc.latestKeptBudgetIdx = idx;
  if (idx >= ctx.startIdx && candidate.taxByClass) acc.latestKeptTaxIdx = idx;
}

function stripObjectsFromCompletionBatches<TBatch extends CoalesceableQueuedBatch>(
  queue: readonly TBatch[],
  ctx: StripContext,
): StripCompletionResult<TBatch> {
  const acc: StripLoopState<TBatch> = {
    out: [],
    latestStrippedBudgetIdx: -1,
    latestKeptBudgetIdx: -1,
    latestStrippedTaxIdx: -1,
    latestKeptTaxIdx: -1,
  };
  queue.forEach((batch, i) => {
    processBatchForCompletionStrip(batch, i, ctx, acc);
  });
  const { out, ...policies } = acc;
  return { queue: out, ...policies };
}

function pickLatestPolicy<T extends object>(params: {
  readonly draftValue?: T;
  readonly targetValue?: T;
  readonly targetRemoved: boolean;
  readonly strippedValue?: T;
  readonly strippedIdx: number;
  readonly keptIdx: number;
}): T | undefined {
  if (params.draftValue) return { ...params.draftValue };
  if (params.strippedValue && params.strippedIdx > params.keptIdx) {
    return { ...params.strippedValue };
  }
  if (params.targetRemoved && params.targetValue && params.keptIdx < 0) {
    return { ...params.targetValue };
  }
  return undefined;
}

function resolvePoliciesToPreserve<TBatch extends CoalesceableQueuedBatch>(params: {
  readonly draft: SyncPolicyFields;
  readonly target: SyncPolicyFields;
  readonly targetRemoved: boolean;
  readonly stripped: StripCompletionResult<TBatch>;
}): SyncPolicyFields {
  const budgetByService = pickLatestPolicy({
    draftValue: params.draft.budgetByService,
    targetValue: params.target.budgetByService,
    targetRemoved: params.targetRemoved,
    strippedValue: params.stripped.latestStrippedBudget,
    strippedIdx: params.stripped.latestStrippedBudgetIdx,
    keptIdx: params.stripped.latestKeptBudgetIdx,
  });
  const taxByClass = pickLatestPolicy({
    draftValue: params.draft.taxByClass,
    targetValue: params.target.taxByClass,
    targetRemoved: params.targetRemoved,
    strippedValue: params.stripped.latestStrippedTax,
    strippedIdx: params.stripped.latestStrippedTaxIdx,
    keptIdx: params.stripped.latestKeptTaxIdx,
  });
  return {
    ...(budgetByService ? { budgetByService } : {}),
    ...(taxByClass ? { taxByClass } : {}),
  };
}

function shouldPatchPolicyField(
  incoming: object | undefined,
  existing: object | undefined,
  forceApply: boolean,
): boolean {
  if (!incoming) return false;
  return forceApply || existing !== undefined;
}

function patchBatchPolicies<TBatch extends SyncPolicyFields>(
  batch: TBatch,
  policies: SyncPolicyFields,
  isTail: boolean,
  isSafe: boolean,
): TBatch {
  const canApply = isTail || isSafe;
  if (!canApply) return batch;
  const nextBudget = shouldPatchPolicyField(policies.budgetByService, batch.budgetByService, isTail)
    ? policies.budgetByService
    : undefined;
  const nextTax = shouldPatchPolicyField(policies.taxByClass, batch.taxByClass, isTail)
    ? policies.taxByClass
    : undefined;
  if (!nextBudget && !nextTax) return batch;
  return {
    ...batch,
    ...(nextBudget ? { budgetByService: { ...nextBudget } } : {}),
    ...(nextTax ? { taxByClass: { ...nextTax } } : {}),
  };
}

/** 将最新的预算/税率档位挂载到队列最后一个可改批次，并覆盖其前方已携带对应字段的可改批次。 */
export function applyPoliciesToSafeTail<TBatch extends SyncPolicyFields>(
  queue: TBatch[],
  policies: SyncPolicyFields,
  isSafeBatch: (batch: TBatch) => boolean,
): { readonly queue: TBatch[]; readonly attached: boolean } {
  const safeFlags = queue.map(isSafeBatch);
  const tailIdx = safeFlags.lastIndexOf(true);
  const blockedByTrailing =
    tailIdx < 0 ||
    queue
      .slice(tailIdx + 1)
      .some(
        (batch) =>
          (Boolean(policies.budgetByService) && Boolean(batch.budgetByService)) ||
          (Boolean(policies.taxByClass) && Boolean(batch.taxByClass)),
      );
  if (blockedByTrailing) {
    return { queue, attached: false };
  }
  const next = queue.map((batch, i) =>
    patchBatchPolicies(batch, policies, i === tailIdx, Boolean(safeFlags[i])),
  );
  return { queue: next, attached: true };
}

/** 只剩政策档位要发时，草稿里不再有意义的字段。 */
const STRIPPED_BUDGET_DRAFT_KEYS = new Set([
  'batchId',
  'saveHeader',
  'baselineRebuild',
  'immediateOps',
  'rolledBackForestTiles',
  'keptCharges',
]);

const EMPTY_MONEY = {
  moneyDelta: 0,
  expenseReported: 0,
  xpDelta: 0,
  taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
} as const;

function buildPolicyOnlyRemainingDraft<TDraft extends CoalesceableBatchDraft>(
  draft: TDraft,
  policies: SyncPolicyFields,
): TDraft {
  const cleaned = Object.fromEntries(
    Object.entries(draft).filter(([key]) => !STRIPPED_BUDGET_DRAFT_KEYS.has(key)),
  );
  return {
    ...cleaned,
    ...EMPTY_MONEY,
    changes: createEmptySyncChanges(),
    ...(policies.budgetByService ? { budgetByService: { ...policies.budgetByService } } : {}),
    ...(policies.taxByClass ? { taxByClass: { ...policies.taxByClass } } : {}),
  } as TDraft;
}

interface FinalizeInput<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
> {
  readonly queue: TBatch[];
  readonly startIdx: number;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly target: TBatch;
  readonly draft: TDraft;
  readonly targetRemoved: boolean;
  readonly progress: SendProgress;
}

function preservePolicies<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(
  input: FinalizeInput<TBatch, TDraft>,
  queue: TBatch[],
  policies: SyncPolicyFields,
): { readonly queue: TBatch[]; readonly remainingDraft: TDraft | null } {
  if (!policies.budgetByService && !policies.taxByClass) {
    return { queue, remainingDraft: null };
  }
  const applied = applyPoliciesToSafeTail(queue, policies, (batch) =>
    isSafeBudgetTargetBatch(batch, input.progress),
  );
  if (applied.attached) return { queue: applied.queue, remainingDraft: null };
  if (!input.targetRemoved) {
    return { queue, remainingDraft: buildPolicyOnlyRemainingDraft(input.draft, policies) };
  }
  const policyOnlyBatch: TBatch = {
    ...input.target,
    ...EMPTY_MONEY,
    changes: createEmptySyncChanges(),
    ...(policies.budgetByService ? { budgetByService: { ...policies.budgetByService } } : {}),
    ...(policies.taxByClass ? { taxByClass: { ...policies.taxByClass } } : {}),
  };
  return { queue: [...queue, policyOnlyBatch], remainingDraft: null };
}

/** 目标批次抵消以后，整理它后面的批次和政策档位（预算与税率）。 */
export function finalizeCoalescedQueue<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(input: FinalizeInput<TBatch, TDraft>): CoalesceCancelResult<TBatch, TDraft> {
  const { startIdx, removedObjectIds, progress } = input;
  const stripped = stripObjectsFromCompletionBatches(input.queue, {
    startIdx,
    removedObjectIds,
    progress,
  });
  const policies = resolvePoliciesToPreserve({
    draft: input.draft,
    target: input.target,
    targetRemoved: input.targetRemoved,
    stripped,
  });
  const preserved = preservePolicies(input, stripped.queue, policies);
  return {
    coalesced: true,
    nextQueue: preserved.queue,
    remainingDraft: preserved.remainingDraft,
  };
}
