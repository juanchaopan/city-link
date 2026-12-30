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
  type TaxRateByClass,
} from '@city-link/protocol';
import type { SyncAccrual } from './sync-accrual';
import { createEmptySyncChanges } from './sync-changes';
import {
  estimateItemBytes,
  exceedsItemLimits,
  hasChangeItems,
  MAX_BUILDINGS_PER_PART,
  packChanges,
  utf8ByteLength,
} from './sync-chunk-pack';
import type { KeptCharge } from './sync-coalesce-batch';
import { allocatePartMoney, type EstimateBuildCost } from './sync-part-cost';

export { utf8ByteLength } from './sync-chunk-pack';

const MAX_BATCH_ID_LENGTH = 64;
const SAMPLE_SESSION_ID = 's'.repeat(64);
const WORST_CASE_PART_NUM = 999;
const WORST_CASE_CREDITS_APPLIED = 9_999_999_999;
const WORST_CASE_MONEY_MAGNITUDE = 999_999_999_999;
const WORST_CASE_FOREST_TILES = 65_536;
const ZERO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

/** 待入队的单次逻辑同步草稿（超 256 KB 时自动拆为多个有序分批）。 */
export interface SyncBatchDraft {
  batchId?: string;
  configVersion: number;
  clientSentAt?: number;
  moneyDelta: number;
  taxReportedByClass: TaxByClass;
  expenseReported: number;
  /** `expenseReported` 里的每小时维护费。 */
  maintenanceReported?: number;
  xpDelta: number;
  creditsApplied: number;
  changes: SyncChanges;
  summaryReport: SyncSummaryReport;
  budgetByService?: BudgetByService;
  taxByClass?: TaxRateByClass;
  saveHeader?: SaveHeader;
  baselineRebuild?: BaselineRebuild;
  immediateOps?: ImmediateOp[];
  /** 本次取消/撤销实际回滚的精确森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  rolledBackForestTiles?: number;
  /** 本次取消没有退的钱留在哪些格子上（仅本地未发队列合并使用，不发往服务端）。 */
  keptCharges?: readonly KeptCharge[];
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
  /** `expenseReported` 里的每小时维护费；没有时按 0 算。 */
  readonly maintenanceReported?: number;
  readonly xpDelta: number;
  readonly creditsApplied: number;
  readonly changes: SyncChanges;
  readonly summaryReport: SyncSummaryReport;
  readonly budgetByService?: BudgetByService;
  readonly taxByClass?: TaxRateByClass;
  readonly saveHeader?: SaveHeader;
  readonly baselineRebuild?: BaselineRebuild;
  readonly immediateOps?: ImmediateOp[];
  /** 从已经抵消的工程接过来、算在这一批支出里的钱（仅本地合并使用，不发往服务端）。 */
  readonly carriedCharges?: readonly KeptCharge[];
  /** 可能已经发到服务端以后才并进来的自动收支（仅本地使用，不发往服务端）。 */
  readonly lateAccrual?: SyncAccrual;
  /** 是否已经尝试发往服务端过（持久化防重启后误当未发批次静默吞掉新并入收支，不发往服务端）。 */
  readonly attempted?: boolean;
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

function pickTailOptionalFields(
  draft: SyncBatchDraft,
  baselineRebuild?: BaselineRebuild,
): Pick<
  QueuedSyncBatch,
  'budgetByService' | 'taxByClass' | 'saveHeader' | 'baselineRebuild' | 'immediateOps'
> {
  return {
    ...(draft.budgetByService ? { budgetByService: { ...draft.budgetByService } } : {}),
    ...(draft.taxByClass ? { taxByClass: { ...draft.taxByClass } } : {}),
    ...(draft.saveHeader ? { saveHeader: draft.saveHeader } : {}),
    ...(baselineRebuild ? { baselineRebuild } : {}),
    ...(draft.immediateOps ? { immediateOps: draft.immediateOps } : {}),
  };
}

/** 只有最后一片带收支、经验和政策档位，维护费也在这里，服务端撤离线段的临时收支时才找得到。 */
function buildTailBatch(
  draft: SyncBatchDraft,
  changes: SyncChanges,
  baseBatchId: string,
  sentAt: number,
  options?: { baselineRebuild?: BaselineRebuild; includeOpLog?: boolean },
): QueuedSyncBatch {
  const { opLogCount, opLogDigest } = draft.changes;
  const effectiveChanges =
    options?.includeOpLog === false ? changes : { ...changes, opLogCount, opLogDigest };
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
    maintenanceReported: draft.maintenanceReported ?? 0,
    xpDelta: draft.xpDelta,
    creditsApplied: draft.creditsApplied,
    changes: effectiveChanges,
    summaryReport: draft.summaryReport,
    ...pickTailOptionalFields(draft, baselineRebuild),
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
    maintenanceReported: 0,
    xpDelta: 0,
    creditsApplied: draft.creditsApplied,
    changes,
    summaryReport: EMPTY_SUMMARY,
    ...(baselineRebuild ? { baselineRebuild } : {}),
  };
}

function estimateWorstIntermediateBytes(
  cityId: string,
  draft: SyncBatchDraft,
  sentAt: number,
  baselineRebuild?: BaselineRebuild,
): number {
  const emptyChanges: SyncChanges = {
    ...createEmptySyncChanges(),
    transitLinesUpsert: [],
    transitLinesRemove: [],
    clearedForestTiles: WORST_CASE_FOREST_TILES,
  };
  const sample = buildIntermediateBatch(draft, emptyChanges, sentAt, baselineRebuild);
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
    if (headBuildings.length >= MAX_BUILDINGS_PER_PART) break;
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
  changeCapacity: number;
  maxBytes: number;
  rebuild: BaselineRebuild;
}): { headPart: QueuedSyncBatch; overflowChanges: SyncChanges[]; fallbackToCloudSave: boolean } {
  const { cityId, draft, sentAt, changeCapacity, maxBytes, rebuild } = params;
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

  if (exceedsItemLimits(nonBuildingFull) || headBaseBytes > maxBytes) {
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
      ? packChanges(
          { ...createEmptySyncChanges(), buildingsUpsert: overflowBuildings },
          changeCapacity,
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
  includeOpLog: boolean;
}): void {
  const { parts, cityId, draft, lastChunk, baseBatchId, sentAt, maxBytes, includeOpLog } = params;
  const mergedTail = buildTailBatch(draft, lastChunk, 'p'.repeat(MAX_BATCH_ID_LENGTH), sentAt, {
    baselineRebuild: undefined,
    includeOpLog,
  });
  if (hasChangeItems(lastChunk) && estimateBatchRequestBytes(cityId, mergedTail) > maxBytes) {
    parts.push(buildIntermediateBatch(draft, lastChunk, sentAt));
    parts.push(
      buildTailBatch(draft, createEmptySyncChanges(), baseBatchId, sentAt, {
        baselineRebuild: undefined,
        includeOpLog,
      }),
    );
    return;
  }
  parts.push(mergedTail);
}

function canSendAsSingleBatch(
  cityId: string,
  draft: SyncBatchDraft,
  whole: QueuedSyncBatch,
  maxBytes: number,
): boolean {
  if (exceedsItemLimits(draft.changes)) return false;
  if (draft.baselineRebuild && exceedsItemLimits(draft.baselineRebuild.fullChanges)) return false;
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
      includeOpLog: false,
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
  changeCapacity: number;
  baseBatchId: string;
  sentAt: number;
  maxBytes: number;
}): void {
  const { parts, cityId, draft, overflowChanges, hasDraftChanges, changeCapacity } = params;
  const draftChunks = hasDraftChanges ? packChanges(draft.changes, changeCapacity) : [];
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
    includeOpLog: hasDraftChanges || !draft.baselineRebuild,
  });
}

function finalizeSplitParts(
  parts: QueuedSyncBatch[],
  draft: SyncBatchDraft,
  baseBatchId: string,
  estimateChangesBuildCost?: EstimateBuildCost,
): QueuedSyncBatch[] {
  const allocated = estimateChangesBuildCost
    ? allocatePartMoney(parts, draft, estimateChangesBuildCost)
    : parts;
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
  estimateChangesBuildCost?: EstimateBuildCost;
}): QueuedSyncBatch[] {
  const { cityId, draft, baseBatchId, sentAt, estimateChangesBuildCost } = params;
  const maxBytes = params.maxRequestBytes ?? MAX_SYNC_REQUEST_BYTES;

  const whole = buildTailBatch(draft, draft.changes, formatPartBatchId(baseBatchId, 1, 1), sentAt);
  if (canSendAsSingleBatch(cityId, draft, whole, maxBytes)) {
    return [whole];
  }

  const parts: QueuedSyncBatch[] = [];
  const hasDraftChanges = hasChangeItems(draft.changes);
  const changeCapacity = maxBytes - estimateWorstIntermediateBytes(cityId, draft, sentAt);
  let overflowChanges: SyncChanges[] = [];
  if (draft.baselineRebuild) {
    const common = { cityId, draft, sentAt, maxBytes, rebuild: draft.baselineRebuild };
    const rebuildSplit = splitBaselineRebuildParts({ ...common, changeCapacity });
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
    changeCapacity,
    baseBatchId,
    sentAt,
    maxBytes,
  });
  return finalizeSplitParts(parts, draft, baseBatchId, estimateChangesBuildCost);
}
