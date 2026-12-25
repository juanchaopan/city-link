/** 抵消一个待发批次以后的收尾：从完工刷新里剔掉消失的对象，并保住最新的预算档位。 */

import type { BudgetByService } from '@city-link/protocol';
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

interface StripCompletionResult<TBatch extends CoalesceableQueuedBatch> {
  readonly queue: TBatch[];
  readonly latestStrippedBudget?: BudgetByService;
  readonly latestStrippedBudgetIdx: number;
  readonly latestKeptBudgetIdx: number;
}

interface StripLoopState<TBatch extends CoalesceableQueuedBatch> {
  readonly out: TBatch[];
  latestStrippedBudget?: BudgetByService;
  latestStrippedBudgetIdx: number;
  latestKeptBudgetIdx: number;
}

interface StripContext {
  readonly startIdx: number;
  readonly removedObjectIds: ReadonlySet<number>;
  readonly progress: SendProgress;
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
    if (batch.budgetByService) {
      acc.latestStrippedBudget = { ...batch.budgetByService };
      acc.latestStrippedBudgetIdx = idx;
    }
    return;
  }
  acc.out.push(candidate);
  if (idx >= ctx.startIdx && candidate.budgetByService) acc.latestKeptBudgetIdx = idx;
}

function stripObjectsFromCompletionBatches<TBatch extends CoalesceableQueuedBatch>(
  queue: readonly TBatch[],
  ctx: StripContext,
): StripCompletionResult<TBatch> {
  const acc: StripLoopState<TBatch> = {
    out: [],
    latestStrippedBudgetIdx: -1,
    latestKeptBudgetIdx: -1,
  };
  queue.forEach((batch, i) => {
    processBatchForCompletionStrip(batch, i, ctx, acc);
  });
  const { out, ...budgets } = acc;
  return { queue: out, ...budgets };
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

function applyBudgetToSafeTail<TBatch extends CoalesceableQueuedBatch>(
  queue: TBatch[],
  budget: BudgetByService,
  progress: SendProgress,
): { readonly queue: TBatch[]; readonly attached: boolean } {
  const safeFlags = queue.map((batch) => isSafeBudgetTargetBatch(batch, progress));
  const tailIdx = safeFlags.lastIndexOf(true);
  if (tailIdx < 0 || queue.slice(tailIdx + 1).some((batch) => batch.budgetByService)) {
    return { queue, attached: false };
  }
  const next = queue.map((batch, i) => {
    const carriesBudget = i === tailIdx || (safeFlags[i] && batch.budgetByService);
    return carriesBudget ? { ...batch, budgetByService: { ...budget } } : batch;
  });
  return { queue: next, attached: true };
}

/** 只剩预算档位要发时，草稿里不再有意义的字段。 */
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

function buildBudgetOnlyRemainingDraft<TDraft extends CoalesceableBatchDraft>(
  draft: TDraft,
  budget: BudgetByService,
): TDraft {
  const cleaned = Object.fromEntries(
    Object.entries(draft).filter(([key]) => !STRIPPED_BUDGET_DRAFT_KEYS.has(key)),
  );
  return {
    ...cleaned,
    ...EMPTY_MONEY,
    changes: createEmptySyncChanges(),
    budgetByService: { ...budget },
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

function preserveBudget<
  TBatch extends CoalesceableQueuedBatch,
  TDraft extends CoalesceableBatchDraft,
>(
  input: FinalizeInput<TBatch, TDraft>,
  queue: TBatch[],
  budget: BudgetByService | undefined,
): { readonly queue: TBatch[]; readonly remainingDraft: TDraft | null } {
  if (!budget) return { queue, remainingDraft: null };
  const applied = applyBudgetToSafeTail(queue, budget, input.progress);
  if (applied.attached) return { queue: applied.queue, remainingDraft: null };
  if (!input.targetRemoved) {
    return { queue, remainingDraft: buildBudgetOnlyRemainingDraft(input.draft, budget) };
  }
  const budgetOnlyBatch: TBatch = {
    ...input.target,
    ...EMPTY_MONEY,
    changes: createEmptySyncChanges(),
    budgetByService: { ...budget },
  };
  return { queue: [...queue, budgetOnlyBatch], remainingDraft: null };
}

/** 目标批次抵消以后，整理它后面的批次和预算档位。 */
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
  const budget = resolveBudgetToPreserve({
    draftBudget: input.draft.budgetByService,
    targetBudget: input.target.budgetByService,
    targetRemoved: input.targetRemoved,
    stripped,
  });
  const preserved = preserveBudget(input, stripped.queue, budget);
  return {
    coalesced: true,
    nextQueue: preserved.queue,
    remainingDraft: preserved.remainingDraft,
  };
}
