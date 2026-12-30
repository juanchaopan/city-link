import type { CitySyncResult, SyncChanges } from '@city-link/protocol';
import type { KeyValueStorage } from '../platform/types';
import {
  type GameClient,
  type GameClientError,
  type SyncCityInput,
  toGameClientError,
} from './game-client';
import {
  carriesMoney,
  gatherAccruals,
  mergeAccrual,
  mergeLateAccrual,
  type SyncAccrual,
} from './sync-accrual';
import { type QueuedSyncBatch, splitSyncBatch, type SyncBatchDraft } from './sync-batch-split';
import { applyPoliciesToSafeTail } from './sync-coalesce-finalize';
import { coalesceCancelDraftWithQueue } from './sync-queue-coalesce';

export {
  isLateAccrualIgnored,
  type LateAccrualCheckContext,
  sumTaxByClass,
  type SyncAccrual,
} from './sync-accrual';
export {
  type QueuedSyncBatch,
  splitSyncBatch,
  type SyncBatchDraft,
  utf8ByteLength,
} from './sync-batch-split';
export { createEmptySyncChanges } from './sync-changes';

/** 同步退避初始等待时间（2 秒）。 */
export const SYNC_RETRY_BASE_MS = 2_000;

/** 同步退避封顶等待时间（60 秒）。 */
export const SYNC_RETRY_MAX_MS = 60_000;

/** 发送批次时由上层提供的当前会话与序号上下文。 */
export interface SyncDispatchContext {
  readonly sessionId: string | null;
  readonly syncSeq: number;
  readonly creditsApplied: number;
}

export interface SyncQueueOptions {
  readonly cityId: string;
  readonly client: Pick<GameClient, 'syncCity'>;
  readonly storage: KeyValueStorage;
  readonly getContext: () => SyncDispatchContext;
  readonly maxRequestBytes?: number;
  readonly estimateChangesBuildCost?: (changes: SyncChanges) => number;
  readonly clearForestPerTile?: number;
  readonly now?: () => number;
  readonly generateBatchId?: () => string;
  readonly jitterMs?: (baseDelayMs: number, attempt: number) => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly onBatchSuccess?: (result: CitySyncResult, batch: QueuedSyncBatch) => void;
  readonly onRetryScheduled?: (error: GameClientError, delayMs: number, attempt: number) => void;
  readonly onRetryTrigger?: () => void;
  readonly onFatalError?: (error: GameClientError, batch: QueuedSyncBatch) => void;
  readonly onStateChange?: (state: SyncQueueState) => void;
}

export interface SyncQueueState {
  readonly pendingCount: number;
  readonly isSyncing: boolean;
  readonly retryAttempt: number;
}

export interface SyncQueue {
  enqueue(draft: SyncBatchDraft): readonly QueuedSyncBatch[];
  attachTaxToHeadBatch(
    tax: SyncAccrual,
    options?: { readonly allowMergeIntoAttempted?: boolean },
  ): boolean;
  gatherPendingAccruals(options?: { readonly allowMergeIntoAttempted?: boolean }): void;
  flush(): Promise<void>;
  resetBackoffAndFlush(): Promise<void>;
  getPendingBatches(): readonly QueuedSyncBatch[];
  getBatchFirstAttemptedAtMs(batchId: string): number | null;
  getState(): SyncQueueState;
  cancelRetry(): void;
  clear(): void;
  dispose(): void;
}

/** 构造按城市隔离的离线同步队列存储键。 */
export function buildSyncQueueStorageKey(cityId: string): string {
  return `city-link:sync-queue:${cityId}`;
}

/** 计算指数退避基础延时（2s → 4s → 8s → 16s → 32s → 60s 封顶）。 */
export function computeRetryBackoffMs(
  attempt: number,
  jitterMs?: (baseDelayMs: number, attempt: number) => number,
): number {
  const safeAttempt = Math.max(1, attempt);
  const exponent = Math.min(safeAttempt - 1, 10);
  const base = Math.min(SYNC_RETRY_MAX_MS, SYNC_RETRY_BASE_MS * 2 ** exponent);
  const jitter = jitterMs ? jitterMs(base, safeAttempt) : 0;
  return Math.max(0, base + Math.max(0, Math.floor(jitter)));
}

function isQueuedSyncBatch(value: unknown): value is QueuedSyncBatch {
  if (typeof value !== 'object' || value === null) return false;
  const rec = value as Record<string, unknown>;
  return (
    typeof rec.batchId === 'string' &&
    rec.batchId.length > 0 &&
    typeof rec.partIndex === 'number' &&
    typeof rec.partCount === 'number' &&
    typeof rec.configVersion === 'number' &&
    typeof rec.changes === 'object' &&
    rec.changes !== null
  );
}

function loadPersistedQueue(storage: KeyValueStorage, storageKey: string): QueuedSyncBatch[] {
  const raw = storage.get(storageKey);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isQueuedSyncBatch);
  } catch {
    return [];
  }
}

function persistQueue(
  storage: KeyValueStorage,
  storageKey: string,
  queue: readonly QueuedSyncBatch[],
): void {
  if (queue.length === 0) {
    storage.remove(storageKey);
    return;
  }
  storage.set(storageKey, JSON.stringify(queue));
}

function pickOptionalSyncFields(
  batch: QueuedSyncBatch,
): Partial<
  Pick<
    SyncCityInput,
    | 'maintenanceReported'
    | 'budgetByService'
    | 'taxByClass'
    | 'saveHeader'
    | 'baselineRebuild'
    | 'immediateOps'
  >
> {
  const rawMaint = batch.maintenanceReported ?? 0;
  const maintenanceReported = rawMaint > 0 ? Math.min(rawMaint, batch.expenseReported) : undefined;
  return {
    ...(maintenanceReported !== undefined ? { maintenanceReported } : {}),
    ...(batch.budgetByService ? { budgetByService: batch.budgetByService } : {}),
    ...(batch.taxByClass ? { taxByClass: batch.taxByClass } : {}),
    ...(batch.saveHeader ? { saveHeader: batch.saveHeader } : {}),
    ...(batch.baselineRebuild ? { baselineRebuild: batch.baselineRebuild } : {}),
    ...(batch.immediateOps ? { immediateOps: batch.immediateOps } : {}),
  };
}

export function buildSyncInput(
  cityId: string,
  batch: QueuedSyncBatch,
  ctx: SyncDispatchContext,
): SyncCityInput {
  return {
    cityId,
    batchId: batch.batchId,
    partIndex: batch.partIndex,
    partCount: batch.partCount,
    sessionId: ctx.sessionId ?? '',
    syncSeq: ctx.syncSeq,
    configVersion: batch.configVersion,
    clientSentAt: batch.clientSentAt,
    moneyDelta: batch.moneyDelta,
    taxReportedByClass: batch.taxReportedByClass,
    expenseReported: batch.expenseReported,
    xpDelta: batch.xpDelta,
    creditsApplied: batch.baselineRebuild
      ? batch.creditsApplied
      : Math.max(batch.creditsApplied, ctx.creditsApplied),
    changes: batch.changes,
    summaryReport: batch.summaryReport,
    ...pickOptionalSyncFields(batch),
  };
}

function defaultJitterMs(baseDelayMs: number): number {
  return Math.floor(Math.random() * Math.min(1_000, Math.floor(baseDelayMs / 4)));
}

interface SyncQueueRuntime {
  readonly options: SyncQueueOptions;
  readonly storageKey: string;
  readonly now: () => number;
  readonly scheduleTimeout: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout: (handle: unknown) => void;
  readonly jitterMs: (baseDelayMs: number, attempt: number) => number;
  readonly generateBatchId: () => string;
  queue: QueuedSyncBatch[];
  inFlightBatchId: string | null;
  readonly attemptedBatchIds: Set<string>;
  readonly sessionFirstAttemptAtMs: Map<string, number>;
  activeFlush: Promise<void> | null;
  retryTimer: unknown;
  retryAttempt: number;
  generation: number;
  disposed: boolean;
}

function getQueueState(rt: SyncQueueRuntime): SyncQueueState {
  return {
    pendingCount: rt.queue.length,
    isSyncing: rt.activeFlush !== null,
    retryAttempt: rt.retryAttempt,
  };
}

function emitQueueState(rt: SyncQueueRuntime): void {
  rt.options.onStateChange?.(getQueueState(rt));
}

function clearQueueRetryTimer(rt: SyncQueueRuntime): void {
  if (rt.retryTimer !== null) {
    rt.cancelTimeout(rt.retryTimer);
    rt.retryTimer = null;
  }
}

function handleQueueDispatchError(
  rt: SyncQueueRuntime,
  error: GameClientError,
  batch: QueuedSyncBatch,
  onTriggerFlush: () => void,
): void {
  if (!error.retryable) {
    clearQueueRetryTimer(rt);
    rt.retryAttempt = 0;
    if (error.code === 'CITY_ENDED') {
      rt.queue = [];
      persistQueue(rt.options.storage, rt.storageKey, rt.queue);
    }
    rt.options.onFatalError?.(error, batch);
    return;
  }
  if (rt.queue[0]?.batchId !== batch.batchId) {
    return;
  }
  rt.retryAttempt += 1;
  const delayMs = computeRetryBackoffMs(rt.retryAttempt, rt.jitterMs);
  clearQueueRetryTimer(rt);
  if (!rt.disposed) {
    rt.retryTimer = rt.scheduleTimeout(() => {
      rt.retryTimer = null;
      onTriggerFlush();
    }, delayMs);
  }
  rt.options.onRetryScheduled?.(error, delayMs, rt.retryAttempt);
}

function isQueueDisposed(rt: SyncQueueRuntime): boolean {
  return rt.disposed;
}

function completeHeadBatch(
  rt: SyncQueueRuntime,
  head: QueuedSyncBatch,
  result: CitySyncResult,
): void {
  const latestHead = rt.queue[0]?.batchId === head.batchId ? rt.queue[0] : head;
  rt.attemptedBatchIds.delete(latestHead.batchId);
  if (rt.queue[0]?.batchId === latestHead.batchId) {
    rt.queue = rt.queue.slice(1);
    persistQueue(rt.options.storage, rt.storageKey, rt.queue);
  }
  rt.retryAttempt = 0;
  clearQueueRetryTimer(rt);
  try {
    rt.options.onBatchSuccess?.(result, latestHead);
  } finally {
    rt.sessionFirstAttemptAtMs.delete(latestHead.batchId);
  }
  emitQueueState(rt);
}

function isBatchUnsent(rt: SyncQueueRuntime, batch: QueuedSyncBatch): boolean {
  return (
    batch.batchId !== rt.inFlightBatchId &&
    !batch.attempted &&
    !rt.attemptedBatchIds.has(batch.batchId)
  );
}

function markHeadBatchAttempted(rt: SyncQueueRuntime, head: QueuedSyncBatch): QueuedSyncBatch {
  if (!rt.sessionFirstAttemptAtMs.has(head.batchId)) {
    rt.sessionFirstAttemptAtMs.set(head.batchId, rt.now());
  }
  rt.attemptedBatchIds.add(head.batchId);
  if (head.attempted) return head;
  const marked: QueuedSyncBatch = { ...head, attempted: true };
  if (rt.queue[0]?.batchId === head.batchId) {
    rt.queue = [marked, ...rt.queue.slice(1)];
    persistQueue(rt.options.storage, rt.storageKey, rt.queue);
  }
  return marked;
}

function isBatchSafeForTaxAttach(rt: SyncQueueRuntime, batch: QueuedSyncBatch): boolean {
  return carriesMoney(batch) && isBatchUnsent(rt, batch);
}

function findAttachHeadIndex(
  rt: SyncQueueRuntime,
  isSafe: (batch: QueuedSyncBatch) => boolean,
  allowMergeIntoAttempted?: boolean,
): number {
  if (!allowMergeIntoAttempted) return rt.queue.findIndex(isSafe);
  return rt.queue.findIndex((batch) => carriesMoney(batch) && batch.batchId !== rt.inFlightBatchId);
}

function attachTaxToHeadBatchInRuntime(
  rt: SyncQueueRuntime,
  tax: SyncAccrual,
  options?: { readonly allowMergeIntoAttempted?: boolean },
): boolean {
  if (rt.disposed || rt.queue.length === 0) return false;
  const isSafe = (batch: QueuedSyncBatch): boolean => isBatchSafeForTaxAttach(rt, batch);
  const headIdx = findAttachHeadIndex(rt, isSafe, options?.allowMergeIntoAttempted);
  const headTarget = headIdx >= 0 ? rt.queue[headIdx] : undefined;
  if (!headTarget) return false;

  const nextQueue = rt.queue.slice();
  nextQueue[headIdx] = isBatchUnsent(rt, headTarget)
    ? mergeAccrual(headTarget, tax)
    : mergeLateAccrual(headTarget, tax);
  if (tax.budgetByService || tax.taxByClass) {
    const applied = applyPoliciesToSafeTail(nextQueue, tax, isSafe);
    if (!applied.attached) return false;
    rt.queue = applied.queue;
  } else {
    rt.queue = nextQueue;
  }
  persistQueue(rt.options.storage, rt.storageKey, rt.queue);
  return true;
}

function gatherPendingAccrualsInRuntime(
  rt: SyncQueueRuntime,
  options?: { readonly allowMergeIntoAttempted?: boolean },
): void {
  if (rt.disposed || rt.queue.length < 2) return;
  const gathered = gatherAccruals(rt.queue, (batch) => isBatchUnsent(rt, batch), {
    ...options,
    isInFlight: (batch) => batch.batchId === rt.inFlightBatchId,
  });
  const changed = gathered.some((batch, idx) => batch !== rt.queue[idx]);
  if (!changed) return;
  rt.queue = gathered;
  persistQueue(rt.options.storage, rt.storageKey, rt.queue);
}

async function drainSyncQueue(rt: SyncQueueRuntime, onTriggerFlush: () => void): Promise<void> {
  while (!isQueueDisposed(rt) && rt.queue.length > 0) {
    const ctx = rt.options.getContext();
    const head = ctx.sessionId ? rt.queue[0] : undefined;
    if (!head) return;
    const batchGeneration = rt.generation;

    try {
      rt.inFlightBatchId = head.batchId;
      const markedHead = markHeadBatchAttempted(rt, head);
      const result = await rt.options.client.syncCity(
        buildSyncInput(rt.options.cityId, markedHead, ctx),
      );
      rt.inFlightBatchId = null;
      if (isQueueDisposed(rt)) return;
      if (rt.generation !== batchGeneration) continue;
      completeHeadBatch(rt, markedHead, result);
    } catch (rawError) {
      rt.inFlightBatchId = null;
      if (isQueueDisposed(rt)) return;
      if (rt.generation !== batchGeneration) continue;
      handleQueueDispatchError(rt, toGameClientError(rawError), head, onTriggerFlush);
      return;
    }
  }
}

function createRuntime(options: SyncQueueOptions): SyncQueueRuntime {
  const storageKey = buildSyncQueueStorageKey(options.cityId);
  const now = options.now ?? (() => Date.now());
  let seqCounter = 0;
  const persistedQueue = loadPersistedQueue(options.storage, storageKey);
  const attemptedBatchIds = new Set(
    persistedQueue.filter((batch) => batch.attempted === true).map((batch) => batch.batchId),
  );

  return {
    options,
    storageKey,
    now,
    scheduleTimeout:
      options.scheduleTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms)),
    cancelTimeout:
      options.cancelTimeout ??
      ((handle: unknown) => {
        clearTimeout(handle as ReturnType<typeof setTimeout>);
      }),
    jitterMs: options.jitterMs ?? defaultJitterMs,
    generateBatchId:
      options.generateBatchId ??
      (() => {
        seqCounter += 1;
        return `b_${String(now())}_${String(seqCounter)}`;
      }),
    queue: persistedQueue,
    inFlightBatchId: null,
    attemptedBatchIds,
    sessionFirstAttemptAtMs: new Map<string, number>(),
    activeFlush: null,
    retryTimer: null,
    retryAttempt: 0,
    generation: 0,
    disposed: false,
  };
}

function enqueueDraftToRuntime(
  rt: SyncQueueRuntime,
  draft: SyncBatchDraft,
): readonly QueuedSyncBatch[] {
  if (rt.disposed) return [];
  const { options } = rt;
  const coalesced = coalesceCancelDraftWithQueue({
    queue: rt.queue,
    inFlightBatchId: rt.inFlightBatchId,
    attemptedBatchIds: rt.attemptedBatchIds,
    draft,
    clearForestPerTile: options.clearForestPerTile,
    estimateChangesBuildCost: options.estimateChangesBuildCost,
  });
  if (coalesced.coalesced) {
    rt.queue = coalesced.nextQueue;
    if (!coalesced.remainingDraft) {
      persistQueue(options.storage, rt.storageKey, rt.queue);
      emitQueueState(rt);
      return [];
    }
  }
  const effectiveDraft = coalesced.remainingDraft ?? draft;
  const parts = splitSyncBatch({
    cityId: options.cityId,
    draft: effectiveDraft,
    baseBatchId: effectiveDraft.batchId ?? rt.generateBatchId(),
    sentAt: effectiveDraft.clientSentAt ?? rt.now(),
    maxRequestBytes: options.maxRequestBytes,
    estimateChangesBuildCost: options.estimateChangesBuildCost,
  });
  rt.queue = [...rt.queue, ...parts];
  persistQueue(options.storage, rt.storageKey, rt.queue);
  emitQueueState(rt);
  return parts;
}

/** 创建单通道串行离线同步队列（持久化 + >256 KB 分批拆包 + 指数退避重试）。 */
export function createSyncQueue(options: SyncQueueOptions): SyncQueue {
  const rt = createRuntime(options);

  const flush = (): Promise<void> => {
    if (rt.disposed || rt.queue.length === 0) return Promise.resolve();
    if (rt.activeFlush) return rt.activeFlush;

    clearQueueRetryTimer(rt);
    const run = drainSyncQueue(rt, () => {
      if (options.onRetryTrigger) options.onRetryTrigger();
      else void flush();
    }).finally(() => {
      rt.activeFlush = null;
      emitQueueState(rt);
    });
    rt.activeFlush = run;
    emitQueueState(rt);
    return run;
  };

  return {
    enqueue: (draft) => enqueueDraftToRuntime(rt, draft),
    attachTaxToHeadBatch: (tax, opts) => attachTaxToHeadBatchInRuntime(rt, tax, opts),
    gatherPendingAccruals: (opts) => {
      gatherPendingAccrualsInRuntime(rt, opts);
    },
    flush,
    resetBackoffAndFlush() {
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
      return flush();
    },
    getPendingBatches: () => rt.queue.slice(),
    getBatchFirstAttemptedAtMs: (batchId) => rt.sessionFirstAttemptAtMs.get(batchId) ?? null,
    getState: () => getQueueState(rt),
    cancelRetry() {
      clearQueueRetryTimer(rt);
    },
    clear() {
      rt.generation += 1;
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
      rt.attemptedBatchIds.clear();
      rt.sessionFirstAttemptAtMs.clear();
      rt.queue = [];
      persistQueue(options.storage, rt.storageKey, rt.queue);
      emitQueueState(rt);
    },
    dispose() {
      rt.disposed = true;
      clearQueueRetryTimer(rt);
    },
  };
}
