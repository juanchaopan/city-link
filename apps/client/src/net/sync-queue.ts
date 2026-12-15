import {
  type BaselineRebuild,
  type BudgetByService,
  type CitySyncResult,
  type ImmediateOp,
  MAX_SYNC_REQUEST_BYTES,
  PROTOCOL_VERSION,
  type SaveHeader,
  type SyncBuilding,
  type SyncChanges,
  type SyncSummaryReport,
  type TaxByClass,
} from '@city-link/protocol';
import type { KeyValueStorage } from '../platform/types';
import { type GameClient, GameClientError, type SyncCityInput } from './game-client';
import { coalesceCancelDraftWithQueue } from './sync-queue-coalesce';

/** 同步退避初始等待时间（2 秒）。 */
export const SYNC_RETRY_BASE_MS = 2_000;

/** 同步退避封顶等待时间（60 秒）。 */
export const SYNC_RETRY_MAX_MS = 60_000;

const MAX_BATCH_ID_LENGTH = 64;
const SAMPLE_SESSION_ID = 's'.repeat(64);
const WORST_CASE_PART_NUM = 999;
const WORST_CASE_CREDITS_APPLIED = 9_999_999_999;
const WORST_CASE_MONEY_MAGNITUDE = 999_999_999_999;
const ZERO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

type TopLevelArrayKey =
  | 'buildingsRemove'
  | 'roadsRemove'
  | 'railsRemove'
  | 'objectsRemove'
  | 'zonePatches'
  | 'roadsUpsert'
  | 'railsUpsert'
  | 'objectsUpsert'
  | 'constructionsUpsert'
  | 'buildingsUpsert';

type CancelArrayKey = 'cancelledIds' | 'clientCancelledBorderConstructionIds';

const BUILDING_UPSERT_MAX_ITEMS = 2_000;

const TOP_LEVEL_ARRAY_SPECS: readonly { key: TopLevelArrayKey; maxItems: number }[] = [
  { key: 'buildingsRemove', maxItems: 2_000 },
  { key: 'roadsRemove', maxItems: 2_000 },
  { key: 'railsRemove', maxItems: 2_000 },
  { key: 'objectsRemove', maxItems: 1_000 },
  { key: 'zonePatches', maxItems: 2_048 },
  { key: 'roadsUpsert', maxItems: 2_000 },
  { key: 'railsUpsert', maxItems: 2_000 },
  { key: 'objectsUpsert', maxItems: 1_000 },
  { key: 'constructionsUpsert', maxItems: 500 },
  { key: 'buildingsUpsert', maxItems: BUILDING_UPSERT_MAX_ITEMS },
];

const CANCEL_ARRAY_SPECS: readonly { key: CancelArrayKey; maxItems: number }[] = [
  { key: 'cancelledIds', maxItems: 500 },
  { key: 'clientCancelledBorderConstructionIds', maxItems: 500 },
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
  budgetByService?: BudgetByService;
  saveHeader?: SaveHeader;
  baselineRebuild?: BaselineRebuild;
  immediateOps?: ImmediateOp[];
  /** 本次取消/撤销实际回滚的精确森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  rolledBackForestTiles?: number;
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
  readonly budgetByService?: BudgetByService;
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
  readonly estimateChangesBuildCost?: (changes: SyncChanges) => number;
  readonly clearForestPerTile?: number;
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
  attachTaxToHeadBatch(tax: {
    readonly moneyDelta: number;
    readonly taxReportedByClass: TaxByClass;
    readonly expenseReported?: number;
    readonly budgetByService?: BudgetByService;
  }): boolean;
  flush(): Promise<void>;
  resetBackoffAndFlush(): Promise<void>;
  getPendingBatches(): readonly QueuedSyncBatch[];
  getState(): SyncQueueState;
  cancelRetry(): void;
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
  const worstBatchId =
    batch.batchId.length >= MAX_BATCH_ID_LENGTH ? batch.batchId : 'p'.repeat(MAX_BATCH_ID_LENGTH);
  const envelope = {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId,
    sessionId: SAMPLE_SESSION_ID,
    syncSeq: 999_999_999,
    ...batch,
    batchId: worstBatchId,
    partIndex: Math.max(batch.partIndex, WORST_CASE_PART_NUM),
    partCount: Math.max(batch.partCount, WORST_CASE_PART_NUM),
    creditsApplied: Math.max(batch.creditsApplied, WORST_CASE_CREDITS_APPLIED),
  };
  return utf8ByteLength(JSON.stringify(envelope));
}

function attachTailChangeScalars(changes: SyncChanges, source: SyncChanges): SyncChanges {
  return {
    ...changes,
    clearedForestTiles: source.clearedForestTiles,
    opLogCount: source.opLogCount,
    opLogDigest: source.opLogDigest,
  };
}

function buildTailBatch(
  draft: SyncBatchDraft,
  changes: SyncChanges,
  baseBatchId: string,
  sentAt: number,
  options?: { baselineRebuild?: BaselineRebuild; includeChangesScalars?: boolean },
): QueuedSyncBatch {
  const effectiveChanges =
    options?.includeChangesScalars === false
      ? changes
      : attachTailChangeScalars(changes, draft.changes);
  const baselineRebuild =
    options && 'baselineRebuild' in options ? options.baselineRebuild : draft.baselineRebuild;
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
    changes: effectiveChanges,
    summaryReport: draft.summaryReport,
    ...(draft.budgetByService ? { budgetByService: { ...draft.budgetByService } } : {}),
    ...(draft.saveHeader ? { saveHeader: draft.saveHeader } : {}),
    ...(baselineRebuild ? { baselineRebuild } : {}),
    ...(draft.immediateOps ? { immediateOps: draft.immediateOps } : {}),
  };
}

function buildIntermediateBatch(
  draft: SyncBatchDraft,
  changes: SyncChanges,
  sentAt: number,
  baselineRebuild?: BaselineRebuild,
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
    ...(baselineRebuild ? { baselineRebuild } : {}),
  };
}

function hasChunkItems(changes: SyncChanges): boolean {
  for (const spec of TOP_LEVEL_ARRAY_SPECS) {
    if (changes[spec.key].length > 0) return true;
  }
  for (const spec of CANCEL_ARRAY_SPECS) {
    if (changes.constructionsCancel[spec.key].length > 0) return true;
  }
  return false;
}

function exceedsProtocolArrayLimits(changes: SyncChanges): boolean {
  for (const spec of TOP_LEVEL_ARRAY_SPECS) {
    if (changes[spec.key].length > spec.maxItems) return true;
  }
  for (const spec of CANCEL_ARRAY_SPECS) {
    if (changes.constructionsCancel[spec.key].length > spec.maxItems) return true;
  }
  return false;
}

interface ChunkAccumulator {
  chunks: SyncChanges[];
  current: SyncChanges;
  currentBytes: number;
  readonly baseBytes: number;
  readonly maxBytes: number;
}

function appendArrayItems(
  acc: ChunkAccumulator,
  items: readonly unknown[],
  maxItems: number,
  getTargetArray: (chunk: SyncChanges) => unknown[],
): void {
  for (const item of items) {
    const itemBytes = utf8ByteLength(JSON.stringify(item)) + 1;
    const targetArr = getTargetArray(acc.current);
    const overBytes = hasChunkItems(acc.current) && acc.currentBytes + itemBytes > acc.maxBytes;
    const overCount = targetArr.length >= maxItems;
    if (overBytes || overCount) {
      acc.chunks.push(acc.current);
      acc.current = createEmptySyncChanges();
      acc.currentBytes = acc.baseBytes;
    }
    getTargetArray(acc.current).push(item);
    acc.currentBytes += itemBytes;
  }
}

function splitChangesPayload(
  source: SyncChanges,
  baseBytes: number,
  maxBytes: number,
): SyncChanges[] {
  const acc: ChunkAccumulator = {
    chunks: [],
    current: createEmptySyncChanges(),
    currentBytes: baseBytes,
    baseBytes,
    maxBytes,
  };

  for (const spec of TOP_LEVEL_ARRAY_SPECS) {
    const items = source[spec.key];
    appendArrayItems(acc, items, spec.maxItems, (chunk) => chunk[spec.key]);
  }
  for (const spec of CANCEL_ARRAY_SPECS) {
    const items = source.constructionsCancel[spec.key];
    appendArrayItems(acc, items, spec.maxItems, (chunk) => chunk.constructionsCancel[spec.key]);
  }
  if (hasChunkItems(acc.current) || acc.chunks.length === 0) {
    acc.chunks.push(acc.current);
  }
  return acc.chunks;
}

function estimateWorstIntermediateBytes(
  cityId: string,
  draft: SyncBatchDraft,
  sentAt: number,
  baselineRebuild?: BaselineRebuild,
): number {
  const sample = buildIntermediateBatch(draft, createEmptySyncChanges(), sentAt, baselineRebuild);
  return estimateBatchRequestBytes(cityId, {
    ...sample,
    moneyDelta: -WORST_CASE_MONEY_MAGNITUDE,
    expenseReported: WORST_CASE_MONEY_MAGNITUDE,
  });
}

function packBuildingsForHeadPart(
  buildings: readonly SyncBuilding[],
  initialBytes: number,
  maxBytes: number,
): { headBuildings: SyncBuilding[]; overflowBuildings: SyncBuilding[] } {
  const headBuildings: SyncBuilding[] = [];
  let currentBytes = initialBytes;
  for (const building of buildings) {
    if (headBuildings.length >= BUILDING_UPSERT_MAX_ITEMS) break;
    const itemBytes = utf8ByteLength(JSON.stringify(building)) + 1;
    if (currentBytes + itemBytes > maxBytes) break;
    headBuildings.push(building);
    currentBytes += itemBytes;
  }
  return { headBuildings, overflowBuildings: buildings.slice(headBuildings.length) };
}

function splitBaselineRebuildParts(params: {
  cityId: string;
  draft: SyncBatchDraft;
  sentAt: number;
  changeBaseBytes: number;
  maxBytes: number;
  rebuild: BaselineRebuild;
}): { headPart: QueuedSyncBatch; overflowChanges: SyncChanges[]; fallbackToCloudSave: boolean } {
  const { cityId, draft, sentAt, changeBaseBytes, maxBytes, rebuild } = params;
  const nonBuildingFull: SyncChanges = { ...rebuild.fullChanges, buildingsUpsert: [] };
  const headWithoutBuildings = buildIntermediateBatch(draft, createEmptySyncChanges(), sentAt, {
    saveHash: rebuild.saveHash,
    creditsApplied: rebuild.creditsApplied,
    fullChanges: nonBuildingFull,
  });
  const headBaseBytes = estimateBatchRequestBytes(cityId, {
    ...headWithoutBuildings,
    moneyDelta: -WORST_CASE_MONEY_MAGNITUDE,
    expenseReported: WORST_CASE_MONEY_MAGNITUDE,
  });

  if (exceedsProtocolArrayLimits(nonBuildingFull) || headBaseBytes > maxBytes) {
    const emptyHeadPart = buildIntermediateBatch(draft, createEmptySyncChanges(), sentAt, {
      saveHash: rebuild.saveHash,
      creditsApplied: rebuild.creditsApplied,
      fullChanges: createEmptySyncChanges(),
    });
    return { headPart: emptyHeadPart, overflowChanges: [], fallbackToCloudSave: true };
  }

  const { headBuildings, overflowBuildings } = packBuildingsForHeadPart(
    rebuild.fullChanges.buildingsUpsert,
    headBaseBytes,
    maxBytes,
  );
  const headPart = buildIntermediateBatch(draft, createEmptySyncChanges(), sentAt, {
    saveHash: rebuild.saveHash,
    creditsApplied: rebuild.creditsApplied,
    fullChanges: { ...nonBuildingFull, buildingsUpsert: headBuildings },
  });
  const overflowChanges =
    overflowBuildings.length > 0
      ? splitChangesPayload(
          { ...createEmptySyncChanges(), buildingsUpsert: overflowBuildings },
          changeBaseBytes,
          maxBytes,
        )
      : [];
  return { headPart, overflowChanges, fallbackToCloudSave: false };
}

function appendTailChangePart(params: {
  parts: QueuedSyncBatch[];
  cityId: string;
  draft: SyncBatchDraft;
  lastChunk: SyncChanges;
  baseBatchId: string;
  sentAt: number;
  maxBytes: number;
  includeChangesScalars: boolean;
}): void {
  const { parts, cityId, draft, lastChunk, baseBatchId, sentAt, maxBytes, includeChangesScalars } =
    params;
  const mergedTail = buildTailBatch(draft, lastChunk, 'p'.repeat(MAX_BATCH_ID_LENGTH), sentAt, {
    baselineRebuild: undefined,
    includeChangesScalars,
  });
  if (hasChunkItems(lastChunk) && estimateBatchRequestBytes(cityId, mergedTail) > maxBytes) {
    parts.push(buildIntermediateBatch(draft, lastChunk, sentAt));
    parts.push(
      buildTailBatch(draft, createEmptySyncChanges(), baseBatchId, sentAt, {
        baselineRebuild: undefined,
        includeChangesScalars,
      }),
    );
    return;
  }
  parts.push(mergedTail);
}

function applyPartCostAllocation(
  parts: QueuedSyncBatch[],
  draft: SyncBatchDraft,
  estimateChangesBuildCost?: (changes: SyncChanges) => number,
): QueuedSyncBatch[] {
  if (parts.length <= 1 || !estimateChangesBuildCost) return parts;

  let remainingExpense = Math.max(0, draft.expenseReported);
  let allocatedExpense = 0;
  const lastIdx = parts.length - 1;

  return parts.map((part, idx) => {
    if (idx < lastIdx) {
      if (!hasChunkItems(part.changes)) return part;
      const estimated = Math.max(0, Math.floor(estimateChangesBuildCost(part.changes)));
      const partCost = Math.min(remainingExpense, estimated);
      remainingExpense -= partCost;
      allocatedExpense += partCost;
      return {
        ...part,
        moneyDelta: -partCost,
        expenseReported: partCost,
        taxReportedByClass: { ...ZERO_TAX },
        xpDelta: 0,
      };
    }
    return {
      ...part,
      moneyDelta: draft.moneyDelta + allocatedExpense,
      expenseReported: draft.expenseReported - allocatedExpense,
    };
  });
}

function canSendAsSingleBatch(
  cityId: string,
  draft: SyncBatchDraft,
  whole: QueuedSyncBatch,
  maxBytes: number,
): boolean {
  if (exceedsProtocolArrayLimits(draft.changes)) return false;
  if (draft.baselineRebuild && exceedsProtocolArrayLimits(draft.baselineRebuild.fullChanges)) {
    return false;
  }
  return estimateBatchRequestBytes(cityId, whole) <= maxBytes;
}

function tryBuildCloudFallbackBatch(params: {
  cityId: string;
  draft: SyncBatchDraft;
  baseBatchId: string;
  sentAt: number;
  maxBytes: number;
  rebuild: BaselineRebuild;
}): QueuedSyncBatch | null {
  const { cityId, draft, baseBatchId, sentAt, maxBytes, rebuild } = params;
  const singleFallback = buildTailBatch(
    draft,
    createEmptySyncChanges(),
    formatPartBatchId(baseBatchId, 1, 1),
    sentAt,
    {
      baselineRebuild: {
        saveHash: rebuild.saveHash,
        creditsApplied: rebuild.creditsApplied,
        fullChanges: createEmptySyncChanges(),
      },
      includeChangesScalars: false,
    },
  );
  return estimateBatchRequestBytes(cityId, singleFallback) <= maxBytes ? singleFallback : null;
}

function appendChangeChunksToParts(params: {
  parts: QueuedSyncBatch[];
  cityId: string;
  draft: SyncBatchDraft;
  overflowChanges: readonly SyncChanges[];
  hasDraftChanges: boolean;
  changeBaseBytes: number;
  baseBatchId: string;
  sentAt: number;
  maxBytes: number;
}): void {
  const { parts, cityId, draft, overflowChanges, hasDraftChanges, changeBaseBytes } = params;
  const draftChunks = hasDraftChanges
    ? splitChangesPayload(draft.changes, changeBaseBytes, params.maxBytes)
    : [];
  const allChangeChunks = [...overflowChanges, ...draftChunks];
  for (let i = 0; i < allChangeChunks.length - 1; i += 1) {
    const chunk = allChangeChunks[i];
    if (chunk) parts.push(buildIntermediateBatch(draft, chunk, params.sentAt));
  }
  const lastChunk = allChangeChunks[allChangeChunks.length - 1] ?? createEmptySyncChanges();
  appendTailChangePart({
    parts,
    cityId,
    draft,
    lastChunk,
    baseBatchId: params.baseBatchId,
    sentAt: params.sentAt,
    maxBytes: params.maxBytes,
    includeChangesScalars: hasDraftChanges || !draft.baselineRebuild,
  });
}

function finalizeSplitParts(
  parts: QueuedSyncBatch[],
  draft: SyncBatchDraft,
  baseBatchId: string,
  estimateChangesBuildCost?: (changes: SyncChanges) => number,
): QueuedSyncBatch[] {
  const allocated = applyPartCostAllocation(parts, draft, estimateChangesBuildCost);
  const total = allocated.length;
  return allocated.map((part, idx) => ({
    ...part,
    batchId: formatPartBatchId(baseBatchId, idx + 1, total),
    partIndex: idx + 1,
    partCount: total,
  }));
}

/** 将单次同步草稿按 MAX_SYNC_REQUEST_BYTES（256 KB）自动拆分为多个有序幂等分批。 */
export function splitSyncBatch(params: {
  cityId: string;
  draft: SyncBatchDraft;
  baseBatchId: string;
  sentAt: number;
  maxRequestBytes?: number;
  estimateChangesBuildCost?: (changes: SyncChanges) => number;
}): QueuedSyncBatch[] {
  const { cityId, draft, baseBatchId, sentAt, estimateChangesBuildCost } = params;
  const maxBytes = params.maxRequestBytes ?? MAX_SYNC_REQUEST_BYTES;

  const whole = buildTailBatch(draft, draft.changes, formatPartBatchId(baseBatchId, 1, 1), sentAt);
  if (canSendAsSingleBatch(cityId, draft, whole, maxBytes)) {
    return [whole];
  }

  const parts: QueuedSyncBatch[] = [];
  const hasDraftChanges = hasChunkItems(draft.changes);
  const changeBaseBytes = estimateWorstIntermediateBytes(cityId, draft, sentAt);
  let overflowChanges: SyncChanges[] = [];
  if (draft.baselineRebuild) {
    const rebuildSplit = splitBaselineRebuildParts({
      cityId,
      draft,
      sentAt,
      changeBaseBytes,
      maxBytes,
      rebuild: draft.baselineRebuild,
    });
    if (rebuildSplit.fallbackToCloudSave && !hasDraftChanges) {
      const single = tryBuildCloudFallbackBatch({
        cityId,
        draft,
        baseBatchId,
        sentAt,
        maxBytes,
        rebuild: draft.baselineRebuild,
      });
      if (single) return [single];
    }
    parts.push(rebuildSplit.headPart);
    overflowChanges = rebuildSplit.overflowChanges;
  }

  appendChangeChunksToParts({
    parts,
    cityId,
    draft,
    overflowChanges,
    hasDraftChanges,
    changeBaseBytes,
    baseBatchId,
    sentAt,
    maxBytes,
  });
  return finalizeSplitParts(parts, draft, baseBatchId, estimateChangesBuildCost);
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
    ...(batch.budgetByService ? { budgetByService: batch.budgetByService } : {}),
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
  inFlightBatchId: string | null;
  readonly attemptedBatchIds: Set<string>;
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
  rt.attemptedBatchIds.delete(head.batchId);
  if (rt.queue[0]?.batchId === head.batchId) {
    rt.queue = rt.queue.slice(1);
    persistQueue(rt.options.storage, rt.storageKey, rt.queue);
  }
  rt.retryAttempt = 0;
  clearQueueRetryTimer(rt);
  rt.options.onBatchSuccess?.(result, head);
  emitQueueState(rt);
}

function isBatchSafeForTaxAttach(rt: SyncQueueRuntime, batch: QueuedSyncBatch): boolean {
  return (
    batch.partIndex === batch.partCount &&
    batch.batchId !== rt.inFlightBatchId &&
    !rt.attemptedBatchIds.has(batch.batchId) &&
    !batch.baselineRebuild
  );
}

function findLastSafeTaxBatchIndex(rt: SyncQueueRuntime): number {
  for (let i = rt.queue.length - 1; i >= 0; i -= 1) {
    const batch = rt.queue[i];
    if (batch && isBatchSafeForTaxAttach(rt, batch)) return i;
  }
  return -1;
}

function hasTrailingBudgetAfter(queue: readonly QueuedSyncBatch[], tailIdx: number): boolean {
  for (let j = tailIdx + 1; j < queue.length; j += 1) {
    if (queue[j]?.budgetByService) return true;
  }
  return false;
}

function applyBudgetToQueueTail(
  rt: SyncQueueRuntime,
  nextQueue: QueuedSyncBatch[],
  tailIdx: number,
  budget: BudgetByService,
): void {
  for (let i = 0; i < tailIdx; i += 1) {
    const b = nextQueue[i];
    if (b?.budgetByService && isBatchSafeForTaxAttach(rt, b)) {
      nextQueue[i] = { ...b, budgetByService: { ...budget } };
    }
  }
  const tail = nextQueue[tailIdx];
  if (tail) {
    nextQueue[tailIdx] = { ...tail, budgetByService: { ...budget } };
  }
}

function attachTaxToHeadBatchInRuntime(
  rt: SyncQueueRuntime,
  tax: {
    readonly moneyDelta: number;
    readonly taxReportedByClass: TaxByClass;
    readonly expenseReported?: number;
    readonly budgetByService?: BudgetByService;
  },
): boolean {
  if (rt.disposed || rt.queue.length === 0) return false;
  const headIdx = rt.queue.findIndex((batch) => isBatchSafeForTaxAttach(rt, batch));
  const tailIdx = findLastSafeTaxBatchIndex(rt);
  if (headIdx < 0 || tailIdx < 0) return false;
  if (tax.budgetByService && hasTrailingBudgetAfter(rt.queue, tailIdx)) return false;

  const headTarget = rt.queue[headIdx];
  if (!headTarget) return false;
  const nextQueue = rt.queue.slice();
  nextQueue[headIdx] = {
    ...headTarget,
    moneyDelta: headTarget.moneyDelta + tax.moneyDelta,
    expenseReported: headTarget.expenseReported + (tax.expenseReported ?? 0),
    taxReportedByClass: {
      residential: headTarget.taxReportedByClass.residential + tax.taxReportedByClass.residential,
      commercial: headTarget.taxReportedByClass.commercial + tax.taxReportedByClass.commercial,
      industrial: headTarget.taxReportedByClass.industrial + tax.taxReportedByClass.industrial,
      agricultural:
        headTarget.taxReportedByClass.agricultural + tax.taxReportedByClass.agricultural,
    },
  };
  if (tax.budgetByService) {
    applyBudgetToQueueTail(rt, nextQueue, tailIdx, tax.budgetByService);
  }
  rt.queue = nextQueue;
  persistQueue(rt.options.storage, rt.storageKey, rt.queue);
  return true;
}

async function drainSyncQueue(rt: SyncQueueRuntime, onTriggerFlush: () => void): Promise<void> {
  while (!isQueueDisposed(rt) && rt.queue.length > 0) {
    const ctx = rt.options.getContext();
    const head = ctx.sessionId ? rt.queue[0] : undefined;
    if (!head) return;
    const batchGeneration = rt.generation;

    try {
      rt.inFlightBatchId = head.batchId;
      rt.attemptedBatchIds.add(head.batchId);
      const result = await rt.options.client.syncCity(buildSyncInput(rt.options.cityId, head, ctx));
      rt.inFlightBatchId = null;
      if (isQueueDisposed(rt)) return;
      if (rt.generation !== batchGeneration) continue;
      completeHeadBatch(rt, head, result);
    } catch (rawError) {
      rt.inFlightBatchId = null;
      if (isQueueDisposed(rt)) return;
      if (rt.generation !== batchGeneration) continue;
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
    inFlightBatchId: null,
    attemptedBatchIds: new Set<string>(),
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
    enqueue: (draft) => enqueueDraftToRuntime(rt, draft),
    attachTaxToHeadBatch: (tax) => attachTaxToHeadBatchInRuntime(rt, tax),
    flush,
    resetBackoffAndFlush() {
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
      return flush();
    },
    getPendingBatches: () => rt.queue.slice(),
    getState: () => getQueueState(rt),
    cancelRetry() {
      clearQueueRetryTimer(rt);
    },
    clear() {
      rt.generation += 1;
      clearQueueRetryTimer(rt);
      rt.retryAttempt = 0;
      rt.attemptedBatchIds.clear();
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
