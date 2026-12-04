import {
  type BaselineRebuild,
  type CitySyncResult,
  type ImmediateOp,
  MAX_SYNC_REQUEST_BYTES,
  PROTOCOL_VERSION,
  type SaveHeader,
  type SyncChanges,
  type SyncSummaryReport,
  type TaxByClass,
} from '@city-link/protocol';
import type { KeyValueStorage } from '../platform/types';
import { type GameClient, GameClientError, type SyncCityInput } from './game-client';

/** 同步退避初始等待时间（2 秒）。 */
export const SYNC_RETRY_BASE_MS = 2_000;

/** 同步退避封顶等待时间（60 秒）。 */
export const SYNC_RETRY_MAX_MS = 60_000;

const MAX_BATCH_ID_LENGTH = 64;
const SAMPLE_SESSION_ID = 's'.repeat(48);
const ZERO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

type ChunkableArrayKey =
  | 'zonePatches'
  | 'buildingsUpsert'
  | 'roadsUpsert'
  | 'railsUpsert'
  | 'objectsUpsert'
  | 'constructionsUpsert';

const CHUNKABLE_ARRAY_KEYS: readonly ChunkableArrayKey[] = [
  'zonePatches',
  'buildingsUpsert',
  'roadsUpsert',
  'railsUpsert',
  'objectsUpsert',
  'constructionsUpsert',
];

/** 待入队的单次逻辑同步草稿（超 256 KB 时自动拆为多个有序分批）。 */
export interface SyncBatchDraft {
  batchId?: string;
  configVersion: number;
  clientSentAt?: number;
  moneyDelta: number;
  taxReportedByClass: TaxByClass;
  expenseReported: number;
  xpDelta: number;
  creditsApplied: number;
  changes: SyncChanges;
  summaryReport: SyncSummaryReport;
  saveHeader?: SaveHeader;
  baselineRebuild?: BaselineRebuild;
  immediateOps?: ImmediateOp[];
}

/** 持久化在离线队列中的单个可幂等重发批次。 */
export interface QueuedSyncBatch {
  readonly batchId: string;
  readonly partIndex: number;
  readonly partCount: number;
  readonly configVersion: number;
  readonly clientSentAt: number;
  readonly moneyDelta: number;
  readonly taxReportedByClass: TaxByClass;
  readonly expenseReported: number;
  readonly xpDelta: number;
  readonly creditsApplied: number;
  readonly changes: SyncChanges;
  readonly summaryReport: SyncSummaryReport;
  readonly saveHeader?: SaveHeader;
  readonly baselineRebuild?: BaselineRebuild;
  readonly immediateOps?: ImmediateOp[];
}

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
  readonly now?: () => number;
  readonly generateBatchId?: () => string;
  readonly jitterMs?: (baseDelayMs: number, attempt: number) => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly onBatchSuccess?: (result: CitySyncResult, batch: QueuedSyncBatch) => void;
  readonly onRetryScheduled?: (error: GameClientError, delayMs: number, attempt: number) => void;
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
  flush(): Promise<void>;
  resetBackoffAndFlush(): Promise<void>;
  getPendingBatches(): readonly QueuedSyncBatch[];
  getState(): SyncQueueState;
  clear(): void;
  dispose(): void;
}

/** 构造按城市隔离的离线同步队列存储键。 */
export function buildSyncQueueStorageKey(cityId: string): string {
  return `city-link:sync-queue:${cityId}`;
}

/** 构造空的增量变更对象。 */
export function createEmptySyncChanges(): SyncChanges {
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

function isSurrogatePairAt(text: string, idx: number, code: number): boolean {
  if (code < 0xd800 || code > 0xdbff || idx + 1 >= text.length) return false;
  const next = text.charCodeAt(idx + 1);
  return next >= 0xdc00 && next <= 0xdfff;
}

/** 纯 TypeScript UTF-8 字节长度估算（无 Node Buffer / DOM 依赖，两端与微信一致）。 */
export function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (isSurrogatePairAt(text, i, code)) {
      bytes += 4;
      i += 1;
    } else {
      bytes += 3;
    }
  }
  return bytes;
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

function formatPartBatchId(baseBatchId: string, partIndex: number, partCount: number): string {
  if (partCount <= 1) return baseBatchId.slice(0, MAX_BATCH_ID_LENGTH);
  const suffix = `:p${String(partIndex)}`;
  const prefixMax = Math.max(1, MAX_BATCH_ID_LENGTH - suffix.length);
  return `${baseBatchId.slice(0, prefixMax)}${suffix}`;
}

function estimateBatchRequestBytes(cityId: string, batch: QueuedSyncBatch): number {
  const envelope = {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId,
    sessionId: SAMPLE_SESSION_ID,
    syncSeq: 999_999_999,
    ...batch,
  };
  return utf8ByteLength(JSON.stringify(envelope));
}

function buildTailBatch(
  draft: SyncBatchDraft,
  changes: SyncChanges,
  baseBatchId: string,
  sentAt: number,
): QueuedSyncBatch {
  return {
    batchId: baseBatchId,
    partIndex: 1,
    partCount: 1,
    configVersion: draft.configVersion,
    clientSentAt: sentAt,
    moneyDelta: draft.moneyDelta,
    taxReportedByClass: { ...draft.taxReportedByClass },
    expenseReported: draft.expenseReported,
    xpDelta: draft.xpDelta,
    creditsApplied: draft.creditsApplied,
    changes: {
      ...changes,
      buildingsRemove: [...draft.changes.buildingsRemove],
      roadsRemove: [...draft.changes.roadsRemove],
      railsRemove: [...draft.changes.railsRemove],
      objectsRemove: [...draft.changes.objectsRemove],
      constructionsCancel: {
        cancelledIds: [...draft.changes.constructionsCancel.cancelledIds],
        clientCancelledBorderConstructionIds: [
          ...draft.changes.constructionsCancel.clientCancelledBorderConstructionIds,
        ],
      },
      clearedForestTiles: draft.changes.clearedForestTiles,
      opLogCount: draft.changes.opLogCount,
      opLogDigest: draft.changes.opLogDigest,
    },
    summaryReport: draft.summaryReport,
    ...(draft.saveHeader ? { saveHeader: draft.saveHeader } : {}),
    ...(draft.baselineRebuild ? { baselineRebuild: draft.baselineRebuild } : {}),
    ...(draft.immediateOps ? { immediateOps: draft.immediateOps } : {}),
  };
}

function buildIntermediateBatch(
  draft: SyncBatchDraft,
  changes: SyncChanges,
  sentAt: number,
): QueuedSyncBatch {
  return {
    batchId: 'p'.repeat(MAX_BATCH_ID_LENGTH),
    partIndex: 1,
    partCount: 1,
    configVersion: draft.configVersion,
    clientSentAt: sentAt,
    moneyDelta: 0,
    taxReportedByClass: { ...ZERO_TAX },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: draft.creditsApplied,
    changes,
    summaryReport: EMPTY_SUMMARY,
  };
}

function hasChunkItems(changes: SyncChanges): boolean {
  for (const key of CHUNKABLE_ARRAY_KEYS) {
    if (changes[key].length > 0) return true;
  }
  return false;
}

function splitChangesIntoChunks(
  draft: SyncBatchDraft,
  cityId: string,
  sentAt: number,
  maxBytes: number,
): SyncChanges[] {
  const chunks: SyncChanges[] = [];
  let current = createEmptySyncChanges();
  const baseBytes = estimateBatchRequestBytes(
    cityId,
    buildIntermediateBatch(draft, current, sentAt),
  );
  let currentBytes = baseBytes;

  for (const key of CHUNKABLE_ARRAY_KEYS) {
    const items = draft.changes[key] as readonly unknown[];
    for (const item of items) {
      const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
      if (hasChunkItems(current) && currentBytes + itemBytes > maxBytes) {
        chunks.push(current);
        current = createEmptySyncChanges();
        currentBytes = baseBytes;
      }
      (current[key] as unknown[]).push(item);
      currentBytes += itemBytes;
    }
  }
  if (hasChunkItems(current) || chunks.length === 0) {
    chunks.push(current);
  }
  return chunks;
}

/** 将单次同步草稿按 MAX_SYNC_REQUEST_BYTES（256 KB）自动拆分为多个有序幂等分批。 */
export function splitSyncBatch(params: {
  cityId: string;
  draft: SyncBatchDraft;
  baseBatchId: string;
  sentAt: number;
  maxRequestBytes?: number;
}): QueuedSyncBatch[] {
  const { cityId, draft, baseBatchId, sentAt } = params;
  const maxBytes = params.maxRequestBytes ?? MAX_SYNC_REQUEST_BYTES;

  const whole = buildTailBatch(draft, draft.changes, formatPartBatchId(baseBatchId, 1, 1), sentAt);
  if (estimateBatchRequestBytes(cityId, whole) <= maxBytes) {
    return [whole];
  }

  const chunks = splitChangesIntoChunks(draft, cityId, sentAt, maxBytes);
  const lastChunk = chunks[chunks.length - 1] ?? createEmptySyncChanges();
  const mergedTail = buildTailBatch(draft, lastChunk, 'p'.repeat(MAX_BATCH_ID_LENGTH), sentAt);
  const parts: QueuedSyncBatch[] = [];

  for (let i = 0; i < chunks.length - 1; i += 1) {
    const chunk = chunks[i];
    if (chunk) parts.push(buildIntermediateBatch(draft, chunk, sentAt));
  }

  if (hasChunkItems(lastChunk) && estimateBatchRequestBytes(cityId, mergedTail) > maxBytes) {
    parts.push(buildIntermediateBatch(draft, lastChunk, sentAt));
    parts.push(buildTailBatch(draft, createEmptySyncChanges(), baseBatchId, sentAt));
  } else {
    parts.push(mergedTail);
  }

  const total = parts.length;
  return parts.map((part, idx) => ({
    ...part,
    batchId: formatPartBatchId(baseBatchId, idx + 1, total),
    partIndex: idx + 1,
    partCount: total,
  }));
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

function toClientError(error: unknown): GameClientError {
  if (error instanceof GameClientError) return error;
  const message = error instanceof Error ? error.message : '网络请求失败';
  return new GameClientError({ kind: 'network', message, cause: error });
}

function buildSyncInput(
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
    ...(batch.saveHeader ? { saveHeader: batch.saveHeader } : {}),
    ...(batch.baselineRebuild ? { baselineRebuild: batch.baselineRebuild } : {}),
    ...(batch.immediateOps ? { immediateOps: batch.immediateOps } : {}),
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
  activeFlush: Promise<void> | null;
  retryTimer: unknown;
  retryAttempt: number;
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

async function drainSyncQueue(rt: SyncQueueRuntime, onTriggerFlush: () => void): Promise<void> {
  while (!isQueueDisposed(rt) && rt.queue.length > 0) {
    const ctx = rt.options.getContext();
    if (!ctx.sessionId) return;
    const head = rt.queue[0];
    if (!head) return;

    try {
      const result = await rt.options.client.syncCity(buildSyncInput(rt.options.cityId, head, ctx));
      if (isQueueDisposed(rt)) return;
      rt.queue = rt.queue.slice(1);
      rt.retryAttempt = 0;
      clearQueueRetryTimer(rt);
      persistQueue(rt.options.storage, rt.storageKey, rt.queue);
      rt.options.onBatchSuccess?.(result, head);
      emitQueueState(rt);
    } catch (rawError) {
      if (isQueueDisposed(rt)) return;
      handleQueueDispatchError(rt, toClientError(rawError), head, onTriggerFlush);
      return;
    }
  }
}

function createRuntime(options: SyncQueueOptions): SyncQueueRuntime {
  const storageKey = buildSyncQueueStorageKey(options.cityId);
  const now = options.now ?? (() => Date.now());
  let seqCounter = 0;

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
    queue: loadPersistedQueue(options.storage, storageKey),
    activeFlush: null,
    retryTimer: null,
    retryAttempt: 0,
    disposed: false,
  };
}

/** 创建单通道串行离线同步队列（持久化 + >256 KB 分批拆包 + 指数退避重试）。 */
export function createSyncQueue(options: SyncQueueOptions): SyncQueue {
  const rt = createRuntime(options);

  const flush = (): Promise<void> => {
    if (rt.disposed || rt.queue.length === 0) return Promise.resolve();
    if (rt.activeFlush) return rt.activeFlush;

    clearQueueRetryTimer(rt);
    const run = drainSyncQueue(rt, () => {
      void flush();
    }).finally(() => {
      rt.activeFlush = null;
      emitQueueState(rt);
    });
    rt.activeFlush = run;
    emitQueueState(rt);
    return run;
  };

  return {
    enqueue(draft) {
      const parts = splitSyncBatch({
        cityId: options.cityId,
        draft,
        baseBatchId: draft.batchId ?? rt.generateBatchId(),
        sentAt: draft.clientSentAt ?? rt.now(),
        maxRequestBytes: options.maxRequestBytes,
      });
      rt.queue = [...rt.queue, ...parts];
      persistQueue(options.storage, rt.storageKey, rt.queue);
      emitQueueState(rt);
      return parts;
    },
    flush,
    resetBackoffAndFlush() {
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
      return flush();
    },
    getPendingBatches: () => rt.queue.slice(),
    getState: () => getQueueState(rt),
    clear() {
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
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
