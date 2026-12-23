/** 把一次逻辑同步拆成若干个不超过请求上限、按顺序发送的分批。 */

import {
  type BaselineRebuild,
  type BudgetByService,
  type ImmediateOp,
  MAX_SYNC_REQUEST_BYTES,
  PROTOCOL_VERSION,
  type SaveHeader,
  type SyncBuilding,
  type SyncChanges,
  type SyncSummaryReport,
  type TaxByClass,
} from '@city-link/protocol';
import { type ChangeArrayKey, countChangeItems, createEmptySyncChanges } from './sync-changes';

const MAX_BATCH_ID_LENGTH = 64;
const SAMPLE_SESSION_ID = 's'.repeat(64);
const WORST_CASE_PART_NUM = 999;
const WORST_CASE_CREDITS_APPLIED = 9_999_999_999;
const WORST_CASE_MONEY_MAGNITUDE = 999_999_999_999;
const ZERO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

type CancelArrayKey = 'cancelledIds' | 'clientCancelledBorderConstructionIds';

/** 一个数组字段，以及协议允许每批带的项数。 */
interface ArraySpec {
  readonly key: ChangeArrayKey;
  readonly maxItems: number;
}

const BUILDING_UPSERT_MAX_ITEMS = 2_000;

/**
 * 分批时写入各数组的顺序，每一组尽量放在同一批里。
 *
 * 路和铁轨整理时，消失的段和替换它们的段要在同一批到达，服务端才能用消失的格子抵扣造价；
 * 线路排在路和站后面，到达时它要停靠的路和站都已经在了。
 */
const ARRAY_GROUPS: readonly (readonly ArraySpec[])[] = [
  [{ key: 'buildingsRemove', maxItems: 2_000 }],
  [{ key: 'transitLinesRemove', maxItems: 48 }],
  [{ key: 'objectsRemove', maxItems: 1_000 }],
  [{ key: 'zonePatches', maxItems: 2_048 }],
  [
    { key: 'roadsRemove', maxItems: 2_000 },
    { key: 'roadsUpsert', maxItems: 2_000 },
  ],
  [
    { key: 'railsRemove', maxItems: 2_000 },
    { key: 'railsUpsert', maxItems: 2_000 },
  ],
  [{ key: 'objectsUpsert', maxItems: 1_000 }],
  [{ key: 'transitLinesUpsert', maxItems: 48 }],
  [{ key: 'constructionsUpsert', maxItems: 500 }],
  [{ key: 'buildingsUpsert', maxItems: BUILDING_UPSERT_MAX_ITEMS }],
];

const ARRAY_SPECS = ARRAY_GROUPS.flat();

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
  return (
    ARRAY_SPECS.some(({ key }) => countChangeItems(changes, key) > 0) ||
    CANCEL_ARRAY_SPECS.some(({ key }) => changes.constructionsCancel[key].length > 0)
  );
}

function exceedsProtocolArrayLimits(changes: SyncChanges): boolean {
  return (
    ARRAY_SPECS.some(({ key, maxItems }) => countChangeItems(changes, key) > maxItems) ||
    CANCEL_ARRAY_SPECS.some(
      ({ key, maxItems }) => changes.constructionsCancel[key].length > maxItems,
    )
  );
}

interface ChunkAccumulator {
  chunks: SyncChanges[];
  current: SyncChanges;
  currentBytes: number;
  readonly baseBytes: number;
  readonly maxBytes: number;
}

function startNextChunk(acc: ChunkAccumulator): void {
  acc.chunks.push(acc.current);
  acc.current = createEmptySyncChanges();
  acc.currentBytes = acc.baseBytes;
}

function estimateItemBytes(item: unknown): number {
  return utf8ByteLength(JSON.stringify(item)) + 1;
}

function appendArrayItems(
  acc: ChunkAccumulator,
  items: readonly unknown[],
  maxItems: number,
  getTargetArray: (chunk: SyncChanges) => unknown[],
): void {
  for (const item of items) {
    const itemBytes = estimateItemBytes(item);
    const overBytes = hasChunkItems(acc.current) && acc.currentBytes + itemBytes > acc.maxBytes;
    if (overBytes || getTargetArray(acc.current).length >= maxItems) startNextChunk(acc);
    getTargetArray(acc.current).push(item);
    acc.currentBytes += itemBytes;
  }
}

/** 一组数组放不进当前批剩下的地方、但单独一批放得下时，先另起一批，让这一组不被切开。 */
function reserveChunkForGroup(
  acc: ChunkAccumulator,
  source: SyncChanges,
  group: readonly ArraySpec[],
): void {
  if (group.some(({ key }) => countChangeItems(source, key) === 0)) return;
  if (group.some(({ key, maxItems }) => countChangeItems(source, key) > maxItems)) return;
  const groupBytes = group
    .flatMap(({ key }): readonly unknown[] => source[key] ?? [])
    .reduce<number>((sum, item) => sum + estimateItemBytes(item), 0);
  const fitsCurrent = acc.currentBytes + groupBytes <= acc.maxBytes;
  const fitsEmpty = acc.baseBytes + groupBytes <= acc.maxBytes;
  if (!fitsCurrent && fitsEmpty && hasChunkItems(acc.current)) startNextChunk(acc);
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

  for (const group of ARRAY_GROUPS) {
    if (group.length > 1) reserveChunkForGroup(acc, source, group);
    for (const { key, maxItems } of group) {
      appendArrayItems(acc, source[key] ?? [], maxItems, (chunk) => (chunk[key] ??= []));
    }
  }
  for (const { key, maxItems } of CANCEL_ARRAY_SPECS) {
    const items = source.constructionsCancel[key];
    appendArrayItems(acc, items, maxItems, (chunk) => chunk.constructionsCancel[key]);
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
    const itemBytes = estimateItemBytes(building);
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
  const buildHead = (fullChanges: SyncChanges): QueuedSyncBatch =>
    buildIntermediateBatch(draft, createEmptySyncChanges(), sentAt, {
      saveHash: rebuild.saveHash,
      creditsApplied: rebuild.creditsApplied,
      fullChanges,
    });
  const headBaseBytes = estimateWorstIntermediateBytes(cityId, draft, sentAt, {
    saveHash: rebuild.saveHash,
    creditsApplied: rebuild.creditsApplied,
    fullChanges: nonBuildingFull,
  });

  if (exceedsProtocolArrayLimits(nonBuildingFull) || headBaseBytes > maxBytes) {
    return {
      headPart: buildHead(createEmptySyncChanges()),
      overflowChanges: [],
      fallbackToCloudSave: true,
    };
  }

  const { headBuildings, overflowBuildings } = packBuildingsForHeadPart(
    rebuild.fullChanges.buildingsUpsert,
    headBaseBytes,
    maxBytes,
  );
  const overflowChanges =
    overflowBuildings.length > 0
      ? splitChangesPayload(
          { ...createEmptySyncChanges(), buildingsUpsert: overflowBuildings },
          changeBaseBytes,
          maxBytes,
        )
      : [];
  return {
    headPart: buildHead({ ...nonBuildingFull, buildingsUpsert: headBuildings }),
    overflowChanges,
    fallbackToCloudSave: false,
  };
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
  for (const chunk of allChangeChunks.slice(0, -1)) {
    parts.push(buildIntermediateBatch(draft, chunk, params.sentAt));
  }
  appendTailChangePart({
    parts,
    cityId,
    draft,
    lastChunk: allChangeChunks[allChangeChunks.length - 1] ?? createEmptySyncChanges(),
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
    const common = { cityId, draft, sentAt, maxBytes, rebuild: draft.baselineRebuild };
    const rebuildSplit = splitBaselineRebuildParts({ ...common, changeBaseBytes });
    if (rebuildSplit.fallbackToCloudSave && !hasDraftChanges) {
      const single = tryBuildCloudFallbackBatch({ ...common, baseBatchId });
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
