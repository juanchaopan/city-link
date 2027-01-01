import type {
  BudgetByService,
  CitySyncResult,
  ErrorCode,
  ImmediateOp,
  MaintenanceStatus,
  OfflineClaimSummary,
  PendingCredit,
  SyncChanges,
  SyncSummaryReport,
  TaxByClass,
  TaxRateByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CitySaveData,
  CONFIG_VERSION,
  createInitialCitySave,
  estimateChangesBuildCostFloor,
  type KeptTileCharge,
} from '@city-link/sim';
import { type GameClient, GameClientError, toGameClientError } from '../net/game-client';
import {
  buildSyncInput,
  createEmptySyncChanges,
  createSyncQueue,
  type QueuedSyncBatch,
  type SyncAccrual,
  type SyncBatchDraft,
  type SyncQueue,
} from '../net/sync-queue';
import { createMoneySmoother, type MoneySmoother } from './money-smoother';
import {
  createSaveManager,
  type SaveBinaryStorage,
  type SaveCloudStorage,
  type SaveKvStorage,
  type SaveManager,
} from './save-manager';
import { createStore, type Store } from './store';
import {
  createBaselineRebuildDraft,
  EMPTY_SUMMARY,
  fetchAllUnappliedCredits,
  sumCreditsAfterBaseline,
  ZERO_TAX,
} from './sync-baseline';
import {
  createDisplayMoneyFreeze,
  type DisplayMoneyFreeze,
  extractIgnoredLateAccrual,
  isAllZeroOfflineClaimSummary,
} from './sync-offline-settle';

export type ConnectionStatus = 'online' | 'offline' | 'maintenance';
export type UpdatePromptMode = 'none' | 'optional' | 'required';
export type UpdateReason = 'app_update' | 'client_outdated' | 'config_outdated';

/** 面向界面与启动状态机的只读同步、网络、维护、更新与资金快照。 */
export interface SyncStatusSnapshot {
  readonly connectionStatus: ConnectionStatus;
  readonly maintenanceUntil?: string;
  readonly pendingBatchCount: number;
  readonly isSyncing: boolean;
  readonly updatePrompt: UpdatePromptMode;
  readonly updateReason?: UpdateReason;
  readonly lastErrorCode?: ErrorCode;
  readonly syncSeq: number;
  readonly creditsApplied: number;
  readonly money: number;
  readonly displayMoney: number;
  readonly displayMoneyFrozen: boolean;
  readonly syncIntervalSec: number;
}

/** 业务层提交一次本地增量同步的入参。 */
export interface LocalSyncInput {
  readonly batchId?: string;
  readonly moneyDelta?: number;
  readonly applyLocalMoneyDelta?: boolean;
  readonly taxReportedByClass?: TaxByClass;
  readonly expenseReported?: number;
  readonly maintenanceReported?: number;
  readonly xpDelta?: number;
  readonly changes?: Partial<SyncChanges>;
  readonly summaryReport?: SyncSummaryReport;
  readonly budgetByService?: BudgetByService;
  readonly taxByClass?: TaxRateByClass;
  readonly immediateOps?: ImmediateOp[];
  /** 若为 true 且本次入队未在本地待发队列中完全抵消，在线时立即调度一次同步（用于已同步工单的撤销/取消）。 */
  readonly flushImmediately?: boolean;
  /** 本次取消/撤销实际回滚的精确森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  readonly rolledBackForestTiles?: number;
  /** 本次取消没有退的钱留在哪些格子上（仅本地未发队列合并使用，不发往服务端）。 */
  readonly keptCharges?: readonly KeptTileCharge[];
}

export interface BaselineRebuildParams {
  readonly saveFile?: string;
  readonly saveMoney?: number;
  readonly initialPendingCredits?: readonly PendingCredit[];
}

export interface ResumeOnlineSessionParams {
  readonly sessionId: string;
  readonly syncSeq?: number;
  readonly syncIntervalSec?: number;
  readonly pendingCredits?: readonly PendingCredit[];
  readonly maintenance?: MaintenanceStatus;
  readonly needsBaselineRebuild?: boolean;
  readonly saveFile?: string;
  readonly saveMoney?: number;
  /** 由外层在检查离线补算后再决定是否刷队列时设为 true，避免抢跑结离线段。 */
  readonly deferFlush?: boolean;
}

export interface SyncControllerOptions {
  readonly cityId: string;
  readonly sessionId: string | null;
  readonly syncSeq: number;
  readonly money: number;
  readonly creditsApplied: number;
  readonly configVersion?: number;
  readonly syncIntervalSec?: number;
  readonly initialOffline?: boolean;
  readonly initialMaintenance?: MaintenanceStatus;
  readonly saveFile?: string;
  readonly saveSeq?: number;
  readonly saveMoney?: number;
  readonly needsBaselineRebuild?: boolean;
  readonly initialPendingCredits?: readonly PendingCredit[];
  readonly client: Pick<GameClient, 'syncCity' | 'listCredits'>;
  readonly kvStorage: SaveKvStorage;
  readonly binaryStorage?: SaveBinaryStorage;
  readonly cloudStorage?: SaveCloudStorage;
  readonly getSaveData?: () => CitySaveData;
  readonly getSummaryReport?: () => SyncSummaryReport;
  readonly getBudgetByService?: () => BudgetByService | undefined;
  readonly getTaxByClass?: () => TaxRateByClass | undefined;
  readonly now?: () => number;
  readonly jitterMs?: (baseDelayMs: number, attempt: number) => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly onSyncResult?: (
    result: CitySyncResult,
    batch: QueuedSyncBatch,
    newlyAppliedCredits: readonly PendingCredit[],
  ) => void;
  readonly shouldFreezeDisplayForOfflineClaim?: (claim: OfflineClaimSummary) => boolean;
  readonly onSessionExpired?: (error: GameClientError) => void;
  readonly onCityEnded?: (error: GameClientError) => void;
  readonly onFatalError?: (error: GameClientError) => void;
  /** 为 true 时重建基线加载完云档后暂缓入队与发送，由外层在补算完成后调用 `commitPendingBaselineRebuild`。 */
  readonly deferBaselineFlush?: boolean;
  readonly onBaselineLoaded?: (save: CitySaveData) => void;
  readonly onLocalTaxAccrual?: (delta: {
    readonly moneyDelta: number;
    readonly taxByClass: TaxByClass;
  }) => void;
}

export interface SyncController {
  readonly store: Store<SyncStatusSnapshot>;
  readonly saveManager: SaveManager;
  getStatus(): SyncStatusSnapshot;
  start(): void;
  stop(): void;
  dispose(): void;
  enqueueLocalChanges(input: LocalSyncInput): readonly QueuedSyncBatch[];
  recordLocalTaxAccrual(delta: {
    readonly moneyDelta: number;
    readonly taxByClass: TaxByClass;
  }): void;
  recordLocalMaintenanceAccrual(delta: {
    readonly moneyDelta: number;
    readonly expenseReported: number;
  }): void;
  recordBudgetByServiceChange(budget: BudgetByService): void;
  recordTaxByClassChange(taxByClass: TaxRateByClass): void;
  hasPendingTaxChange(): boolean;
  recordLocalXpAccrual(xpDelta: number): void;
  applyExternalCredit(credit: PendingCredit, smooth?: boolean): number;
  applyServerDirectMoneyDelta(delta: number, smooth?: boolean): void;
  setSyncPaused(paused: boolean): void;
  freezeDisplayMoney(money?: number): number;
  unfreezeDisplayMoney(options?: { readonly smooth?: boolean }): number;
  getFrozenDisplayMoney(): number | null;
  hasPendingBaselineRebuild(): boolean;
  commitPendingBaselineRebuild(options?: { readonly xpDelta?: number }): boolean;
  syncNow(
    input?: LocalSyncInput,
    options?: {
      readonly gatherForOfflineGap?: boolean;
      readonly gather?: boolean;
      readonly resetBackoff?: boolean;
    },
  ): Promise<void>;
  executeImmediateSync(input: LocalSyncInput): Promise<CitySyncResult>;
  queueCancelledBorderConstructionAck(constructionId: number): void;
  getPendingCancelledBorderConstructionIds(): readonly number[];
  onHide(): Promise<void>;
  onShow(): Promise<void>;
  onNetworkOnline(): Promise<void>;
  tick(nowMs: number): number;
  rebuildBaseline(params?: BaselineRebuildParams): Promise<boolean>;
  updateSession(
    sessionId: string | null,
    updates?: { syncSeq?: number; maintenance?: MaintenanceStatus; deferFlush?: boolean },
  ): void;
  resumeOnlineSession(params: ResumeOnlineSessionParams): Promise<void>;
  setExternalConnectionStatus(status: ConnectionStatus, maintenanceUntil?: string): void;
  notifyAppUpdateReady(): void;
  dismissOptionalUpdate(): void;
  setUpdateRequired(reason: 'client_outdated' | 'config_outdated'): void;
}

interface SyncControllerRuntime {
  readonly options: SyncControllerOptions;
  readonly now: () => number;
  readonly scheduleTimeout: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout: (handle: unknown) => void;
  readonly configVersion: number;
  readonly smoother: MoneySmoother;
  readonly displayFreeze: DisplayMoneyFreeze;
  readonly saveManager: SaveManager;
  readonly store: Store<SyncStatusSnapshot>;
  queue: SyncQueue;
  sessionId: string | null;
  syncSeq: number;
  /** 本地资金平滑器已计入服务端 `adjustDelta` 与离线维护费的最高同步序号（防重启重放重复扣款）。 */
  appliedServerSyncSeq: number;
  creditsApplied: number;
  readonly appliedOutOfOrderSeqs: Set<number>;
  readonly appliedOfflineClaimIds: Set<string>;
  readonly pendingCancelledBorderConstructionIds: Set<number>;
  immediateOpSeq: number;
  immediateInFlight: boolean;
  syncMutex: Promise<void> | null;
  fetchingCreditGap: boolean;
  syncIntervalSec: number;
  connectionStatus: ConnectionStatus;
  maintenanceUntil?: string;
  updatePrompt: UpdatePromptMode;
  updateReason?: UpdateReason;
  lastErrorCode?: ErrorCode;
  periodicTimer: unknown;
  lifecycleEpoch: number;
  running: boolean;
  syncPaused: boolean;
  disposed: boolean;
  rebuilding: boolean;
  pendingBaselineRebuild: {
    readonly save: CitySaveData;
    readonly saveHash: string;
    readonly creditsApplied: number;
  } | null;
  lastStampedAtMs: number | null;
  lastStampedServerTimeMs: number | null;
  pendingLocalTaxMoney: number;
  pendingLocalExpenseReported: number;
  pendingLocalMaintenanceReported: number;
  pendingLocalXpDelta: number;
  pendingBudgetByService: BudgetByService | null;
  pendingTaxByClass: TaxRateByClass | null;
  pendingLocalTaxByClass: {
    residential: number;
    commercial: number;
    industrial: number;
    agricultural: number;
  };
}

function createMemoryBinaryFallback(): SaveBinaryStorage {
  const map = new Map<string, Uint8Array>();
  return {
    readLocalBytes: (k) => map.get(k)?.slice() ?? null,
    writeLocalBytes: (k, bytes) => {
      map.set(k, bytes.slice());
    },
    removeLocalBytes: (k) => {
      map.delete(k);
    },
  };
}

function buildSnapshot(rt: SyncControllerRuntime): SyncStatusSnapshot {
  const qState = rt.queue.getState();
  return {
    connectionStatus: rt.connectionStatus,
    ...(rt.maintenanceUntil ? { maintenanceUntil: rt.maintenanceUntil } : {}),
    pendingBatchCount: qState.pendingCount,
    isSyncing: qState.isSyncing || rt.immediateInFlight,
    updatePrompt: rt.updatePrompt,
    ...(rt.updateReason ? { updateReason: rt.updateReason } : {}),
    ...(rt.lastErrorCode ? { lastErrorCode: rt.lastErrorCode } : {}),
    syncSeq: rt.syncSeq,
    creditsApplied: rt.creditsApplied,
    money: rt.smoother.getMoney(),
    displayMoney: rt.displayFreeze.getFrozenMoney() ?? rt.smoother.getDisplayMoney(),
    displayMoneyFrozen: rt.displayFreeze.isFrozen(),
    syncIntervalSec: rt.syncIntervalSec,
  };
}

const SNAPSHOT_COMPARE_KEYS: readonly (keyof SyncStatusSnapshot)[] = [
  'connectionStatus',
  'maintenanceUntil',
  'pendingBatchCount',
  'isSyncing',
  'updatePrompt',
  'updateReason',
  'lastErrorCode',
  'syncSeq',
  'creditsApplied',
  'money',
  'displayMoney',
  'displayMoneyFrozen',
  'syncIntervalSec',
];

function isSameSnapshot(a: SyncStatusSnapshot, b: SyncStatusSnapshot): boolean {
  for (const key of SNAPSHOT_COMPARE_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function publishSnapshot(rt: SyncControllerRuntime): void {
  const next = buildSnapshot(rt);
  if (isSameSnapshot(rt.store.get(), next)) return;
  rt.store.set(next);
}

function isControllerDisposed(rt: SyncControllerRuntime): boolean {
  return rt.disposed;
}

function isRunInvalidated(
  rt: SyncControllerRuntime,
  epoch: number,
  requireRunning: boolean,
): boolean {
  return isControllerDisposed(rt) || rt.lifecycleEpoch !== epoch || (requireRunning && !rt.running);
}

function clearPeriodicTimer(rt: SyncControllerRuntime): void {
  if (rt.periodicTimer !== null) {
    rt.cancelTimeout(rt.periodicTimer);
    rt.periodicTimer = null;
  }
}

function resolveSaveData(rt: SyncControllerRuntime): CitySaveData {
  if (rt.options.getSaveData) return rt.options.getSaveData();
  return createInitialCitySave({
    configVersion: rt.configVersion,
    saveSeq: rt.syncSeq,
    money: rt.smoother.getMoney(),
    creditsApplied: rt.creditsApplied,
  });
}

function mergeChanges(
  partial?: Partial<SyncChanges>,
  pendingBorderCancelIds?: ReadonlySet<number>,
): SyncChanges {
  const base = createEmptySyncChanges();
  const baseCancel = partial?.constructionsCancel ?? base.constructionsCancel;
  const mergedBorderIds =
    pendingBorderCancelIds && pendingBorderCancelIds.size > 0
      ? Array.from(
          new Set([...baseCancel.clientCancelledBorderConstructionIds, ...pendingBorderCancelIds]),
        )
      : baseCancel.clientCancelledBorderConstructionIds;
  return {
    ...base,
    ...partial,
    constructionsCancel: {
      cancelledIds: baseCancel.cancelledIds,
      clientCancelledBorderConstructionIds: mergedBorderIds,
    },
  };
}

function advanceContiguousCreditsWatermark(rt: SyncControllerRuntime): void {
  while (rt.appliedOutOfOrderSeqs.has(rt.creditsApplied + 1)) {
    rt.creditsApplied += 1;
    rt.appliedOutOfOrderSeqs.delete(rt.creditsApplied);
  }
}

async function fetchMissingCredits(rt: SyncControllerRuntime): Promise<void> {
  if (isControllerDisposed(rt) || rt.fetchingCreditGap || rt.rebuilding) return;
  if (rt.appliedOutOfOrderSeqs.size === 0) return;
  const epoch = rt.lifecycleEpoch;
  rt.fetchingCreditGap = true;
  try {
    const fetched = await fetchAllUnappliedCredits(
      rt.options.client,
      rt.options.cityId,
      rt.creditsApplied,
      [],
    );
    if (isControllerDisposed(rt) || rt.lifecycleEpoch !== epoch) return;
    const beforeSeq = rt.creditsApplied;
    const { totalAdded: added } = applyOrderedCredits(rt, fetched, true, false);
    if (added !== 0 || rt.creditsApplied !== beforeSeq) {
      rt.saveManager.markDirty();
      publishSnapshot(rt);
    }
  } catch {
    // 补拉失败时保留安全水位线，等待后续同步或再次入账补齐。
  } finally {
    rt.fetchingCreditGap = false;
  }
}

function applyOrderedCredits(
  rt: SyncControllerRuntime,
  credits: readonly PendingCredit[],
  smooth: boolean,
  triggerGapFill = true,
): { readonly totalAdded: number; readonly applied: PendingCredit[] } {
  const sorted = [...credits].sort((a, b) => a.seq - b.seq);
  const applied: PendingCredit[] = [];
  let totalAdded = 0;
  for (const credit of sorted) {
    if (credit.seq <= rt.creditsApplied || rt.appliedOutOfOrderSeqs.has(credit.seq)) continue;
    totalAdded += credit.amount;
    applied.push(credit);
    if (credit.seq === rt.creditsApplied + 1) {
      rt.creditsApplied = credit.seq;
      advanceContiguousCreditsWatermark(rt);
    } else {
      rt.appliedOutOfOrderSeqs.add(credit.seq);
    }
  }
  if (totalAdded !== 0) {
    rt.smoother.applyDelta(totalAdded, rt.now(), { smooth });
  }
  if (triggerGapFill && rt.appliedOutOfOrderSeqs.size > 0) {
    void fetchMissingCredits(rt);
  }
  return { totalAdded, applied };
}

function resolveSummaryReportForDraft(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
): SyncSummaryReport {
  return input.summaryReport ?? rt.options.getSummaryReport?.() ?? EMPTY_SUMMARY;
}

function resolveBudgetForDraft(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
): BudgetByService | undefined {
  return input.budgetByService ?? rt.pendingBudgetByService ?? rt.options.getBudgetByService?.();
}

function resolveTaxByClassForDraft(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
): TaxRateByClass | undefined {
  return input.taxByClass ?? rt.pendingTaxByClass ?? rt.options.getTaxByClass?.();
}

/** 只在本地合并未发队列时用的字段。 */
function pickRollbackDetails({
  rolledBackForestTiles,
  keptCharges,
}: LocalSyncInput): Pick<SyncBatchDraft, 'rolledBackForestTiles' | 'keptCharges'> {
  return {
    ...(rolledBackForestTiles === undefined ? {} : { rolledBackForestTiles }),
    ...(keptCharges ? { keptCharges } : {}),
  };
}

function pickDraftOptionalFields(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
): Partial<SyncBatchDraft> {
  const saveHeader = rt.saveManager.getPendingSaveHeader();
  const budgetByService = resolveBudgetForDraft(rt, input);
  const taxByClass = resolveTaxByClassForDraft(rt, input);
  return {
    ...(input.batchId ? { batchId: input.batchId } : {}),
    ...(budgetByService ? { budgetByService: { ...budgetByService } } : {}),
    ...(taxByClass ? { taxByClass: { ...taxByClass } } : {}),
    ...(saveHeader ? { saveHeader } : {}),
    ...(input.immediateOps ? { immediateOps: input.immediateOps } : {}),
    ...pickRollbackDetails(input),
  };
}

function buildDraftFromInput(rt: SyncControllerRuntime, input: LocalSyncInput): SyncBatchDraft {
  return {
    ...pickDraftOptionalFields(rt, input),
    configVersion: rt.configVersion,
    clientSentAt: rt.now(),
    moneyDelta: input.moneyDelta ?? 0,
    taxReportedByClass: input.taxReportedByClass ?? ZERO_TAX,
    expenseReported: input.expenseReported ?? 0,
    maintenanceReported: input.maintenanceReported ?? 0,
    xpDelta: input.xpDelta ?? 0,
    creditsApplied: rt.creditsApplied,
    changes: mergeChanges(input.changes, rt.pendingCancelledBorderConstructionIds),
    summaryReport: resolveSummaryReportForDraft(rt, input),
  };
}

function scheduleNextPeriodicSync(rt: SyncControllerRuntime, runCycle: () => Promise<void>): void {
  clearPeriodicTimer(rt);
  if (!rt.running || rt.disposed) return;
  const intervalMs = Math.max(1_000, rt.syncIntervalSec * 1_000);
  rt.periodicTimer = rt.scheduleTimeout(() => {
    rt.periodicTimer = null;
    void runCycle().finally(() => {
      scheduleNextPeriodicSync(rt, runCycle);
    });
  }, intervalMs);
}

function applyMaintenanceFromResult(rt: SyncControllerRuntime, result: CitySyncResult): void {
  if (result.maintenance?.active) {
    rt.connectionStatus = 'maintenance';
    rt.maintenanceUntil = result.maintenance.until;
    return;
  }
  rt.connectionStatus = 'online';
  rt.maintenanceUntil = undefined;
}

async function runImmediateOpSaveUpload(rt: SyncControllerRuntime): Promise<void> {
  try {
    await rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'immediate_op');
  } catch {
    // 忽略当场操作云存档上传失败，保留脏标记等待后续周期或退后台重试。
  }
}

function triggerImmediateOpSaveUpload(
  rt: SyncControllerRuntime,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
): void {
  if (!batch.immediateOps?.length) return;
  if (!result.immediateOpResults.some((item) => item.status === 'accepted')) return;
  rt.saveManager.markDirty();
  void runImmediateOpSaveUpload(rt);
}

function restoreIgnoredLateAccrual(rt: SyncControllerRuntime, late: SyncAccrual): void {
  rt.pendingLocalTaxMoney += late.moneyDelta;
  rt.pendingLocalExpenseReported += late.expenseReported ?? 0;
  rt.pendingLocalMaintenanceReported += late.maintenanceReported ?? 0;
  rt.pendingLocalXpDelta += late.xpDelta ?? 0;
  rt.pendingLocalTaxByClass.residential += late.taxReportedByClass.residential;
  rt.pendingLocalTaxByClass.commercial += late.taxReportedByClass.commercial;
  rt.pendingLocalTaxByClass.industrial += late.taxReportedByClass.industrial;
  rt.pendingLocalTaxByClass.agricultural += late.taxReportedByClass.agricultural;
}

function shouldFreezeForClaim(rt: SyncControllerRuntime, claim: OfflineClaimSummary): boolean {
  if (rt.options.shouldFreezeDisplayForOfflineClaim) {
    return rt.options.shouldFreezeDisplayForOfflineClaim(claim);
  }
  return !isAllZeroOfflineClaimSummary(claim);
}

function applyOfflineSettlementMoney(
  rt: SyncControllerRuntime,
  result: CitySyncResult,
  alreadyAppliedMoney: boolean,
): readonly PendingCredit[] {
  const claim = result.offlineClaim;
  if (alreadyAppliedMoney) {
    if (claim) rt.appliedOfflineClaimIds.add(claim.id);
    return applyOrderedCredits(rt, result.newCredits, true).applied;
  }
  const isFreshClaim = claim !== undefined && !rt.appliedOfflineClaimIds.has(claim.id);
  if (isFreshClaim && shouldFreezeForClaim(rt, claim)) {
    // 已有旧未收下记录冻结显示资金时，新离线段顶替须把冻结基数切到本次离开时的资金（不含本次入账与离线维护费）。
    const freezeBase = rt.displayFreeze.isFrozen()
      ? rt.smoother.getMoney() + result.adjustDelta
      : rt.smoother.getDisplayMoney();
    rt.displayFreeze.freeze(freezeBase);
  }
  const { applied } = applyOrderedCredits(rt, result.newCredits, true);
  if (result.adjustDelta !== 0) {
    rt.smoother.applyDelta(result.adjustDelta, rt.now(), { smooth: true });
  }
  if (isFreshClaim) {
    rt.appliedOfflineClaimIds.add(claim.id);
    if (claim.maintenance > 0) {
      rt.smoother.applyDelta(-claim.maintenance, rt.now(), { smooth: true });
    }
  }
  return applied;
}

function reconcileBatchLateAccrualAndStampTime(
  rt: SyncControllerRuntime,
  params: {
    readonly batch: QueuedSyncBatch;
    readonly result: CitySyncResult;
    readonly prevSyncSeq: number;
    readonly alreadyAppliedMoney: boolean;
    readonly prevLastStampedServerTimeMs: number | null;
  },
): void {
  const { batch, result, prevSyncSeq, alreadyAppliedMoney, prevLastStampedServerTimeMs } = params;
  const firstAttemptedAtMs = rt.queue.getBatchFirstAttemptedAtMs(batch.batchId);
  const ignoredLate = extractIgnoredLateAccrual(batch, result, {
    prevSyncSeq,
    lastStampedServerTimeMs: prevLastStampedServerTimeMs,
    firstAttemptedElapsedMs:
      firstAttemptedAtMs !== null ? Math.max(0, rt.now() - firstAttemptedAtMs) : null,
    offlineThresholdMs: BALANCE_CONFIG_V1.time.offlineThresholdHumanSec * 1_000,
  });
  if (batch.partIndex === batch.partCount) {
    rt.lastStampedAtMs = rt.now();
    if (!ignoredLate && !alreadyAppliedMoney && result.syncSeq > prevSyncSeq) {
      rt.lastStampedServerTimeMs = result.serverTime;
    }
  }
  if (ignoredLate) {
    restoreIgnoredLateAccrual(rt, ignoredLate);
    flushPendingTaxIntoQueue(rt, false, false);
  }
}

function handleSyncSuccess(
  rt: SyncControllerRuntime,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
  reschedule: () => void,
): void {
  const prevSyncSeq = rt.syncSeq;
  const alreadyAppliedMoney = result.syncSeq <= rt.appliedServerSyncSeq;
  const prevLastStampedServerTimeMs = rt.lastStampedServerTimeMs;
  rt.syncSeq = Math.max(rt.syncSeq, result.syncSeq);
  rt.appliedServerSyncSeq = Math.max(rt.appliedServerSyncSeq, result.syncSeq);
  rt.lastErrorCode = undefined;
  applyMaintenanceFromResult(rt, result);

  if (batch.saveHeader) {
    rt.saveManager.acknowledgeSaveHeader(batch.saveHeader.saveHash);
  }
  for (const id of batch.changes.constructionsCancel.clientCancelledBorderConstructionIds) {
    rt.pendingCancelledBorderConstructionIds.delete(id);
  }
  const newlyAppliedCredits = applyOfflineSettlementMoney(rt, result, alreadyAppliedMoney);
  reconcileBatchLateAccrualAndStampTime(rt, {
    batch,
    result,
    prevSyncSeq,
    alreadyAppliedMoney,
    prevLastStampedServerTimeMs,
  });

  const intervalChanged = result.syncIntervalSec !== rt.syncIntervalSec;
  rt.syncIntervalSec = result.syncIntervalSec;
  if (intervalChanged && rt.running) {
    reschedule();
  }

  triggerImmediateOpSaveUpload(rt, result, batch);
  publishSnapshot(rt);
  rt.options.onSyncResult?.(result, batch, newlyAppliedCredits);
}

function handleRetryError(rt: SyncControllerRuntime, error: GameClientError): void {
  rt.lastErrorCode = error.code;
  if (error.code === 'MAINTENANCE') {
    rt.connectionStatus = 'maintenance';
    rt.maintenanceUntil = error.maintenanceUntil;
  } else {
    rt.connectionStatus = 'offline';
    rt.maintenanceUntil = undefined;
  }
  publishSnapshot(rt);
}

function handleFatalSyncError(rt: SyncControllerRuntime, error: GameClientError): void {
  rt.running = false;
  rt.lifecycleEpoch += 1;
  clearPeriodicTimer(rt);
  rt.queue.cancelRetry();
  rt.lastErrorCode = error.code;

  if (error.code === 'CLIENT_OUTDATED') {
    rt.updatePrompt = 'required';
    rt.updateReason = 'client_outdated';
  } else if (error.code === 'CONFIG_OUTDATED') {
    rt.updatePrompt = 'required';
    rt.updateReason = 'config_outdated';
  } else if (error.code === 'CITY_ENDED') {
    rt.saveManager.clearLocal();
  }

  publishSnapshot(rt);
  if (error.code === 'SESSION_EXPIRED') {
    rt.options.onSessionExpired?.(error);
  } else if (error.code === 'CITY_ENDED') {
    rt.options.onCityEnded?.(error);
  }
  rt.options.onFatalError?.(error);
}

function resolveBaselineInputs(
  rt: SyncControllerRuntime,
  params?: BaselineRebuildParams,
): { fileRef?: string; seedCredits: readonly PendingCredit[]; saveMoney?: number } {
  return {
    fileRef: params?.saveFile ?? rt.options.saveFile,
    seedCredits: params?.initialPendingCredits ?? rt.options.initialPendingCredits ?? [],
    saveMoney: params?.saveMoney ?? rt.options.saveMoney,
  };
}

function routeRebuildError(rt: SyncControllerRuntime, rawError: unknown): void {
  const clientError = toGameClientError(rawError, '同步请求失败');
  if (!clientError.retryable) {
    handleFatalSyncError(rt, clientError);
  } else {
    handleRetryError(rt, clientError);
  }
}

function commitPendingBaselineRebuildInRuntime(
  rt: SyncControllerRuntime,
  options?: { readonly xpDelta?: number },
): boolean {
  const pending = rt.pendingBaselineRebuild;
  if (isControllerDisposed(rt) || !pending) return false;
  rt.pendingBaselineRebuild = null;
  rt.queue.enqueue(
    createBaselineRebuildDraft({
      cityId: rt.options.cityId,
      configVersion: rt.configVersion,
      creditsApplied: pending.creditsApplied,
      sentAt: rt.now(),
      save: pending.save,
      saveHash: pending.saveHash,
      xpDelta: options?.xpDelta,
    }),
  );
  publishSnapshot(rt);
  return true;
}

function applyDownloadedBaselineState(
  rt: SyncControllerRuntime,
  params: {
    readonly save: CitySaveData;
    readonly saveHash: string;
    readonly baseMoney: number;
    readonly creditSum: number;
    readonly maxSeq: number;
  },
): void {
  rt.smoother.setImmediate(params.baseMoney + params.creditSum);
  rt.appliedServerSyncSeq = rt.syncSeq;
  rt.creditsApplied = params.maxSeq;
  rt.appliedOutOfOrderSeqs.clear();
  clearPendingLocalTax(rt);
  rt.saveManager.saveLocal(params.save);
  rt.queue.clear();
  rt.pendingBaselineRebuild = {
    save: params.save,
    saveHash: params.saveHash,
    creditsApplied: rt.creditsApplied,
  };
  publishSnapshot(rt);
}

async function finishBaselineRebuildAfterDownload(
  rt: SyncControllerRuntime,
  save: CitySaveData,
): Promise<void> {
  rt.options.onBaselineLoaded?.(save);
  if (rt.options.deferBaselineFlush) return;
  commitPendingBaselineRebuildInRuntime(rt, { xpDelta: 0 });
  await runLockedQueueFlush(rt, false);
}

async function runBaselineRebuild(
  rt: SyncControllerRuntime,
  params?: BaselineRebuildParams,
  requireRunning = false,
): Promise<boolean> {
  if (isControllerDisposed(rt) || rt.rebuilding) return false;
  const { cityId, client } = rt.options;
  const epoch = rt.lifecycleEpoch;
  rt.rebuilding = true;
  try {
    const inputs = resolveBaselineInputs(rt, params);
    const { data: save, saveHash } = await rt.saveManager.downloadCloudSave(inputs.fileRef);
    if (isRunInvalidated(rt, epoch, requireRunning)) return false;

    const saveSeq = save.header.creditsApplied;
    const unapplied = await fetchAllUnappliedCredits(client, cityId, saveSeq, inputs.seedCredits);
    if (isRunInvalidated(rt, epoch, requireRunning)) return false;

    const baseMoney = inputs.saveMoney ?? save.header.money;
    const { sum: creditSum, maxSeq } = sumCreditsAfterBaseline(unapplied, saveSeq);
    applyDownloadedBaselineState(rt, { save, saveHash, baseMoney, creditSum, maxSeq });
    await finishBaselineRebuildAfterDownload(rt, save);
    return !isRunInvalidated(rt, epoch, requireRunning);
  } catch (rawError) {
    if (!isRunInvalidated(rt, epoch, requireRunning)) {
      routeRebuildError(rt, rawError);
    }
    return false;
  } finally {
    rt.rebuilding = false;
  }
}

function shouldRebuildBaseline(options: SyncControllerOptions): boolean {
  if (!options.saveFile) return false;
  if (options.needsBaselineRebuild !== undefined) return options.needsBaselineRebuild;
  return options.saveSeq !== undefined && options.saveSeq < options.syncSeq;
}

function resolveInitialConnectionStatus(options: SyncControllerOptions): ConnectionStatus {
  if (options.initialMaintenance?.active) return 'maintenance';
  return options.initialOffline ? 'offline' : 'online';
}

function defaultScheduleTimeout(fn: () => void, ms: number): unknown {
  return setTimeout(fn, ms);
}

function defaultCancelTimeout(handle: unknown): void {
  clearTimeout(handle as ReturnType<typeof setTimeout>);
}

function buildInitialSyncSnapshot(
  options: SyncControllerOptions,
  smoother: MoneySmoother,
  initialStatus: ConnectionStatus,
  syncIntervalSec: number,
): SyncStatusSnapshot {
  return {
    connectionStatus: initialStatus,
    ...(options.initialMaintenance?.until
      ? { maintenanceUntil: options.initialMaintenance.until }
      : {}),
    pendingBatchCount: 0,
    isSyncing: false,
    updatePrompt: 'none',
    syncSeq: options.syncSeq,
    creditsApplied: options.creditsApplied,
    money: smoother.getMoney(),
    displayMoney: smoother.getDisplayMoney(),
    displayMoneyFrozen: false,
    syncIntervalSec,
  };
}

function initControllerRuntime(options: SyncControllerOptions): SyncControllerRuntime {
  const now = options.now ?? (() => Date.now());
  const syncIntervalSec = options.syncIntervalSec ?? BALANCE_CONFIG_V1.time.syncIntervalSec;
  const initialStatus = resolveInitialConnectionStatus(options);
  const smoother = createMoneySmoother(options.money);
  const saveManager = createSaveManager({
    cityId: options.cityId,
    binaryStorage: options.binaryStorage ?? createMemoryBinaryFallback(),
    kvStorage: options.kvStorage,
    cloudStorage: options.cloudStorage,
    now,
  });

  return {
    options,
    now,
    scheduleTimeout: options.scheduleTimeout ?? defaultScheduleTimeout,
    cancelTimeout: options.cancelTimeout ?? defaultCancelTimeout,
    configVersion: options.configVersion ?? CONFIG_VERSION,
    smoother,
    displayFreeze: createDisplayMoneyFreeze(),
    saveManager,
    store: createStore(buildInitialSyncSnapshot(options, smoother, initialStatus, syncIntervalSec)),
    queue: null as unknown as SyncQueue,
    sessionId: options.sessionId,
    syncSeq: options.syncSeq,
    appliedServerSyncSeq: options.syncSeq,
    creditsApplied: options.creditsApplied,
    appliedOutOfOrderSeqs: new Set<number>(),
    appliedOfflineClaimIds: new Set<string>(),
    pendingCancelledBorderConstructionIds: new Set<number>(),
    immediateOpSeq: 0,
    immediateInFlight: false,
    syncMutex: null,
    fetchingCreditGap: false,
    syncIntervalSec,
    connectionStatus: initialStatus,
    maintenanceUntil: options.initialMaintenance?.until,
    updatePrompt: 'none',
    periodicTimer: null,
    lifecycleEpoch: 0,
    running: false,
    syncPaused: false,
    disposed: false,
    rebuilding: false,
    pendingBaselineRebuild: null,
    lastStampedAtMs: null,
    lastStampedServerTimeMs: null,
    pendingLocalTaxMoney: 0,
    pendingLocalExpenseReported: 0,
    pendingLocalMaintenanceReported: 0,
    pendingLocalXpDelta: 0,
    pendingBudgetByService: null,
    pendingTaxByClass: null,
    pendingLocalTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
  };
}

function hasPendingLocalTax(rt: SyncControllerRuntime): boolean {
  const t = rt.pendingLocalTaxByClass;
  return (
    rt.pendingLocalTaxMoney !== 0 ||
    rt.pendingLocalExpenseReported !== 0 ||
    rt.pendingLocalMaintenanceReported !== 0 ||
    rt.pendingLocalXpDelta !== 0 ||
    rt.pendingBudgetByService !== null ||
    rt.pendingTaxByClass !== null ||
    t.residential !== 0 ||
    t.commercial !== 0 ||
    t.industrial !== 0 ||
    t.agricultural !== 0
  );
}

function clearPendingLocalTax(rt: SyncControllerRuntime): void {
  rt.pendingLocalTaxMoney = 0;
  rt.pendingLocalExpenseReported = 0;
  rt.pendingLocalMaintenanceReported = 0;
  rt.pendingLocalXpDelta = 0;
  rt.pendingBudgetByService = null;
  rt.pendingTaxByClass = null;
  rt.pendingLocalTaxByClass.residential = 0;
  rt.pendingLocalTaxByClass.commercial = 0;
  rt.pendingLocalTaxByClass.industrial = 0;
  rt.pendingLocalTaxByClass.agricultural = 0;
}

function recordLocalMaintenanceAccrualInRuntime(
  rt: SyncControllerRuntime,
  delta: { readonly moneyDelta: number; readonly expenseReported: number },
): void {
  if (isControllerDisposed(rt)) return;
  if (delta.moneyDelta === 0 && delta.expenseReported === 0) return;
  const safeMaint = Math.max(0, delta.expenseReported);
  rt.pendingLocalTaxMoney += delta.moneyDelta;
  rt.pendingLocalExpenseReported += safeMaint;
  rt.pendingLocalMaintenanceReported += safeMaint;
  if (delta.moneyDelta !== 0) {
    rt.smoother.applyDelta(delta.moneyDelta, rt.now(), { smooth: false });
  }
  rt.saveManager.markDirty();
  publishSnapshot(rt);
}

function recordBudgetByServiceChangeInRuntime(
  rt: SyncControllerRuntime,
  budget: BudgetByService,
): void {
  if (isControllerDisposed(rt)) return;
  rt.pendingBudgetByService = { ...budget };
  rt.saveManager.markDirty();
}

function recordTaxByClassChangeInRuntime(
  rt: SyncControllerRuntime,
  taxByClass: TaxRateByClass,
): void {
  if (isControllerDisposed(rt)) return;
  rt.pendingTaxByClass = { ...taxByClass };
  rt.saveManager.markDirty();
}

function recordLocalXpAccrualInRuntime(rt: SyncControllerRuntime, xpDelta: number): void {
  if (isControllerDisposed(rt)) return;
  const safeDelta = Math.max(0, Math.trunc(xpDelta));
  if (safeDelta <= 0) return;
  rt.pendingLocalXpDelta += safeDelta;
  rt.saveManager.markDirty();
}

function applyExternalCreditInRuntime(
  rt: SyncControllerRuntime,
  credit: PendingCredit,
  smooth = true,
): number {
  if (isControllerDisposed(rt)) return 0;
  if (credit.cityId !== undefined && credit.cityId !== rt.options.cityId) return 0;
  const { totalAdded: added } = applyOrderedCredits(rt, [credit], smooth);
  if (added !== 0) {
    rt.saveManager.markDirty();
    publishSnapshot(rt);
  }
  return added;
}

function applyServerDirectMoneyDeltaInRuntime(
  rt: SyncControllerRuntime,
  delta: number,
  smooth = false,
): void {
  if (isControllerDisposed(rt)) return;
  const intDelta = Math.trunc(delta);
  if (intDelta === 0) return;
  rt.smoother.applyDelta(intDelta, rt.now(), { smooth });
  rt.saveManager.markDirty();
  publishSnapshot(rt);
}

function recordLocalTaxAccrualInRuntime(
  rt: SyncControllerRuntime,
  delta: { readonly moneyDelta: number; readonly taxByClass: TaxByClass },
): void {
  if (isControllerDisposed(rt)) return;
  const t = delta.taxByClass;
  if (
    delta.moneyDelta === 0 &&
    t.residential === 0 &&
    t.commercial === 0 &&
    t.industrial === 0 &&
    t.agricultural === 0
  ) {
    return;
  }
  rt.pendingLocalTaxMoney += delta.moneyDelta;
  rt.pendingLocalTaxByClass.residential += t.residential;
  rt.pendingLocalTaxByClass.commercial += t.commercial;
  rt.pendingLocalTaxByClass.industrial += t.industrial;
  rt.pendingLocalTaxByClass.agricultural += t.agricultural;
  if (delta.moneyDelta !== 0) {
    rt.smoother.applyDelta(delta.moneyDelta, rt.now(), { smooth: false });
  }
  rt.saveManager.markDirty();
  publishSnapshot(rt);
  rt.options.onLocalTaxAccrual?.(delta);
}

function flushPendingTaxIntoQueue(
  rt: SyncControllerRuntime,
  enqueueEmptyIfIdle: boolean,
  allowMergeIntoAttempted = false,
): void {
  if (hasPendingLocalTax(rt)) {
    const taxPayload: SyncAccrual = {
      moneyDelta: rt.pendingLocalTaxMoney,
      taxReportedByClass: { ...rt.pendingLocalTaxByClass },
      expenseReported: rt.pendingLocalExpenseReported,
      maintenanceReported: rt.pendingLocalMaintenanceReported,
      xpDelta: rt.pendingLocalXpDelta,
      ...(rt.pendingBudgetByService ? { budgetByService: { ...rt.pendingBudgetByService } } : {}),
      ...(rt.pendingTaxByClass ? { taxByClass: { ...rt.pendingTaxByClass } } : {}),
    };
    if (
      rt.queue.attachTaxToHeadBatch(taxPayload, { allowMergeIntoAttempted }) ||
      rt.queue.enqueue(buildDraftFromInput(rt, taxPayload)).length > 0
    ) {
      clearPendingLocalTax(rt);
    }
    return;
  }
  if (
    (enqueueEmptyIfIdle || rt.pendingCancelledBorderConstructionIds.size > 0) &&
    rt.queue.getPendingBatches().length === 0
  ) {
    rt.queue.enqueue(buildDraftFromInput(rt, {}));
  }
}

function assertImmediateOnline(rt: SyncControllerRuntime): string {
  if (isControllerDisposed(rt) || rt.sessionId === null || rt.connectionStatus !== 'online') {
    throw new GameClientError({ kind: 'network', message: '需联网才能执行边界接口操作' });
  }
  return rt.sessionId;
}

function buildImmediateBatch(rt: SyncControllerRuntime, input: LocalSyncInput): QueuedSyncBatch {
  rt.immediateOpSeq += 1;
  const sentAt = rt.now();
  const draft = buildDraftFromInput(rt, input);
  return {
    batchId: draft.batchId ?? `imm_${String(sentAt)}_${String(rt.immediateOpSeq)}`,
    partIndex: 1,
    partCount: 1,
    configVersion: draft.configVersion,
    clientSentAt: sentAt,
    moneyDelta: draft.moneyDelta,
    taxReportedByClass: draft.taxReportedByClass,
    expenseReported: draft.expenseReported,
    maintenanceReported: draft.maintenanceReported ?? 0,
    xpDelta: draft.xpDelta,
    creditsApplied: draft.creditsApplied,
    changes: draft.changes,
    summaryReport: draft.summaryReport,
    ...(draft.budgetByService ? { budgetByService: draft.budgetByService } : {}),
    ...(draft.taxByClass ? { taxByClass: draft.taxByClass } : {}),
    ...(draft.saveHeader ? { saveHeader: draft.saveHeader } : {}),
    ...(draft.immediateOps ? { immediateOps: draft.immediateOps } : {}),
  };
}

/** 串行化全部 `city.sync` 通道（普通队列 flush 与当场确认同步互斥，空闲时同步直入无多余微任务延迟）。 */
function withSyncMutex<T>(rt: SyncControllerRuntime, task: () => Promise<T>): Promise<T> {
  const prev = rt.syncMutex;
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  rt.syncMutex = current;
  const finish = () => {
    if (rt.syncMutex === current) rt.syncMutex = null;
    release();
  };
  const run = (): Promise<T> => {
    try {
      return task().finally(finish);
    } catch (error) {
      finish();
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  };
  return prev ? prev.then(run) : run();
}

function runLockedQueueFlush(
  rt: SyncControllerRuntime,
  resetBackoff: boolean,
  prepareBeforeFlush?: () => void,
): Promise<void> {
  return withSyncMutex(rt, () => {
    if (isControllerDisposed(rt) || rt.syncPaused || rt.pendingBaselineRebuild !== null) {
      return Promise.resolve();
    }
    prepareBeforeFlush?.();
    return resetBackoff ? rt.queue.resetBackoffAndFlush() : rt.queue.flush();
  });
}

async function flushPendingBeforeImmediate(rt: SyncControllerRuntime): Promise<string> {
  assertImmediateOnline(rt);
  if (rt.queue.getPendingBatches().length > 0 || hasPendingLocalTax(rt)) {
    flushPendingTaxIntoQueue(rt, false);
    await rt.queue.flush();
  }
  const sessionId = assertImmediateOnline(rt);
  if (rt.queue.getPendingBatches().length > 0) {
    throw new GameClientError({ kind: 'network', message: '需先完成联网同步再操作边界接口' });
  }
  return sessionId;
}

async function runImmediateSync(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
  reschedule: () => void,
): Promise<CitySyncResult> {
  return withSyncMutex(rt, async () => {
    const sessionId = await flushPendingBeforeImmediate(rt);
    const batch = buildImmediateBatch(rt, input);
    rt.immediateInFlight = true;
    publishSnapshot(rt);
    try {
      const result = await rt.options.client.syncCity(
        buildSyncInput(rt.options.cityId, batch, {
          sessionId,
          syncSeq: rt.syncSeq,
          creditsApplied: rt.creditsApplied,
        }),
      );
      const hasRejectedImmediate = result.immediateOpResults.some(
        (item) => item.status === 'rejected',
      );
      if (!hasRejectedImmediate && input.applyLocalMoneyDelta !== false && input.moneyDelta) {
        rt.smoother.applyDelta(input.moneyDelta, rt.now(), { smooth: false });
      }
      if (batch.budgetByService) rt.pendingBudgetByService = null;
      if (batch.taxByClass) rt.pendingTaxByClass = null;
      if (!hasRejectedImmediate) rt.saveManager.markDirty();
      handleSyncSuccess(rt, result, batch, reschedule);
      return result;
    } catch (rawError) {
      const err = toGameClientError(rawError, '当场同步失败');
      if (!err.retryable) handleFatalSyncError(rt, err);
      else handleRetryError(rt, err);
      throw err;
    } finally {
      rt.immediateInFlight = false;
      if (!rt.disposed) publishSnapshot(rt);
    }
  });
}

function canAutoFlushQueue(rt: SyncControllerRuntime): boolean {
  return !isControllerDisposed(rt) && !rt.syncPaused && rt.pendingBaselineRebuild === null;
}

function hasQueuedOrPendingSyncWork(rt: SyncControllerRuntime): boolean {
  return rt.queue.getPendingBatches().length > 0 || hasPendingLocalTax(rt);
}

function updateConnectionFromSession(
  rt: SyncControllerRuntime,
  sessionId: string | null,
  maintenance?: MaintenanceStatus,
): void {
  if (maintenance?.active) {
    rt.connectionStatus = 'maintenance';
    rt.maintenanceUntil = maintenance.until;
  } else if (sessionId !== null) {
    rt.connectionStatus = 'online';
    rt.maintenanceUntil = undefined;
  }
}

function applySessionUpdate(
  rt: SyncControllerRuntime,
  sessionId: string | null,
  updates?: { syncSeq?: number; maintenance?: MaintenanceStatus; deferFlush?: boolean },
): void {
  rt.sessionId = sessionId;
  if (updates?.syncSeq !== undefined) rt.syncSeq = updates.syncSeq;
  updateConnectionFromSession(rt, sessionId, updates?.maintenance);
  publishSnapshot(rt);
  if (
    !updates?.deferFlush &&
    sessionId !== null &&
    canAutoFlushQueue(rt) &&
    hasQueuedOrPendingSyncWork(rt)
  ) {
    void flushQueueOnResume(rt);
  }
}

function applyOnlineSessionState(
  rt: SyncControllerRuntime,
  params: ResumeOnlineSessionParams,
  reschedule: () => void,
): void {
  rt.sessionId = params.sessionId;
  if (params.syncSeq !== undefined) rt.syncSeq = params.syncSeq;
  if (params.syncIntervalSec !== undefined) rt.syncIntervalSec = params.syncIntervalSec;
  if (params.pendingCredits?.length) {
    applyOrderedCredits(rt, params.pendingCredits, true);
  }
  rt.connectionStatus = params.maintenance?.active ? 'maintenance' : 'online';
  rt.maintenanceUntil = params.maintenance?.active ? params.maintenance.until : undefined;
  if (rt.updatePrompt !== 'required') {
    rt.running = true;
    reschedule();
  }
  publishSnapshot(rt);
}

async function runResumeOnlineSession(
  rt: SyncControllerRuntime,
  params: ResumeOnlineSessionParams,
  reschedule: () => void,
): Promise<void> {
  if (isControllerDisposed(rt)) return;
  applyOnlineSessionState(rt, params, reschedule);

  if (params.needsBaselineRebuild && (params.saveFile ?? rt.options.saveFile)) {
    await runBaselineRebuild(
      rt,
      {
        saveFile: params.saveFile,
        saveMoney: params.saveMoney,
        initialPendingCredits: params.pendingCredits,
      },
      true,
    );
  }
  if (!params.deferFlush && !params.maintenance?.active && canAutoFlushQueue(rt)) {
    await flushQueueOnResume(rt);
  }
}

async function runOnHide(
  rt: SyncControllerRuntime,
  syncNow: (input?: LocalSyncInput) => Promise<void>,
): Promise<void> {
  if (isControllerDisposed(rt)) return;
  const epoch = rt.lifecycleEpoch;
  if (rt.saveManager.isDirty()) {
    try {
      await rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'hide');
    } catch {
      // 退后台云上传失败时不阻塞本地增量同步。
    }
  }
  if (isRunInvalidated(rt, epoch, false)) return;
  await syncNow();
}

function createQueueForRuntime(rt: SyncControllerRuntime, reschedule: () => void): SyncQueue {
  return createSyncQueue({
    cityId: rt.options.cityId,
    client: rt.options.client,
    storage: rt.options.kvStorage,
    getContext: () => ({
      sessionId: rt.sessionId,
      syncSeq: rt.syncSeq,
      creditsApplied: rt.creditsApplied,
    }),
    estimateChangesBuildCost: (changes) => estimateChangesBuildCostFloor(changes),
    clearForestPerTile: BALANCE_CONFIG_V1.money.clearForestPerTile,
    now: rt.now,
    jitterMs: rt.options.jitterMs,
    scheduleTimeout: rt.scheduleTimeout,
    cancelTimeout: rt.cancelTimeout,
    onBatchSuccess: (result, batch) => {
      handleSyncSuccess(rt, result, batch, reschedule);
    },
    onRetryScheduled: (error) => {
      handleRetryError(rt, error);
    },
    onRetryTrigger: () => {
      void runLockedQueueFlush(rt, false);
    },
    onFatalError: (error) => {
      handleFatalSyncError(rt, error);
    },
    onStateChange: () => {
      publishSnapshot(rt);
    },
  });
}

function enqueueLocalChangesInRuntime(
  rt: SyncControllerRuntime,
  input: LocalSyncInput,
): readonly QueuedSyncBatch[] {
  if (isControllerDisposed(rt)) return [];
  if (input.applyLocalMoneyDelta !== false && input.moneyDelta) {
    rt.smoother.applyDelta(input.moneyDelta, rt.now(), { smooth: false });
  }
  rt.saveManager.markDirty();
  const draft = buildDraftFromInput(rt, input);
  const parts = rt.queue.enqueue(draft);
  if (draft.budgetByService) rt.pendingBudgetByService = null;
  if (draft.taxByClass) rt.pendingTaxByClass = null;
  if (
    input.flushImmediately &&
    parts.length > 0 &&
    rt.sessionId !== null &&
    rt.connectionStatus === 'online'
  ) {
    flushPendingTaxIntoQueue(rt, false);
    void runLockedQueueFlush(rt, false);
  }
  return parts;
}

function flushPendingTaxAndGather(
  rt: SyncControllerRuntime,
  options: {
    readonly enqueueEmptyIfIdle: boolean;
    readonly gather: boolean;
    readonly allowMergeIntoAttempted: boolean;
  },
): void {
  flushPendingTaxIntoQueue(rt, options.enqueueEmptyIfIdle, options.allowMergeIntoAttempted);
  if (options.gather) {
    rt.queue.gatherPendingAccruals({ allowMergeIntoAttempted: options.allowMergeIntoAttempted });
  }
}

interface SyncNowOptions {
  readonly gatherForOfflineGap?: boolean;
  readonly gather?: boolean;
  readonly resetBackoff?: boolean;
}

function resolveSyncNowFlags(rt: SyncControllerRuntime, opts?: SyncNowOptions) {
  const gather = Boolean(opts?.gatherForOfflineGap) || Boolean(opts?.gather);
  const allowMerge = Boolean(opts?.gatherForOfflineGap) || (gather && isPastOfflineThreshold(rt));
  return { gather, allowMerge, resetBackoff: Boolean(opts?.resetBackoff) };
}

function attachQueueAndCycles(rt: SyncControllerRuntime): {
  reschedule: () => void;
  runPeriodicCycle: () => Promise<void>;
  enqueueLocalChanges: (input: LocalSyncInput) => readonly QueuedSyncBatch[];
  syncNow: (input?: LocalSyncInput, syncOptions?: SyncNowOptions) => Promise<void>;
} {
  const reschedule = () => {
    scheduleNextPeriodicSync(rt, runPeriodicCycle);
  };
  rt.queue = createQueueForRuntime(rt, reschedule);
  const enqueueLocalChanges = (input: LocalSyncInput) => enqueueLocalChangesInRuntime(rt, input);

  const syncNow = async (input?: LocalSyncInput, syncOptions?: SyncNowOptions): Promise<void> => {
    if (!canAutoFlushQueue(rt)) return;
    if (input) enqueueLocalChanges(input);
    const { gather, allowMerge, resetBackoff } = resolveSyncNowFlags(rt, syncOptions);
    const needsEmptyHeartbeat = !input && !hasQueuedOrPendingSyncWork(rt);
    // 先把未入队的自动收支落盘（绝不触碰在途批次），防止退后台或进程回收丢税；
    // 跨批次归拢放在互斥锁内无在途批次时执行，避免并发修改正在发送的队头。
    flushPendingTaxIntoQueue(rt, needsEmptyHeartbeat && rt.syncMutex === null, allowMerge);
    await runLockedQueueFlush(rt, resetBackoff, () => {
      flushPendingTaxAndGather(rt, {
        enqueueEmptyIfIdle: needsEmptyHeartbeat,
        gather,
        allowMergeIntoAttempted: allowMerge,
      });
    });
  };

  const runPeriodicCycle = async (): Promise<void> => {
    if (isControllerDisposed(rt) || !rt.running || rt.syncPaused) return;
    const epoch = rt.lifecycleEpoch;
    if (rt.saveManager.isDirty()) {
      try {
        await rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'interval');
      } catch {
        // 云存档上传失败不影响常规增量同步。
      }
    }
    if (isRunInvalidated(rt, epoch, true)) return;
    await syncNow();
  };

  publishSnapshot(rt);
  return { reschedule, runPeriodicCycle, enqueueLocalChanges, syncNow };
}

function createUpdatePromptActions(rt: SyncControllerRuntime) {
  return {
    notifyAppUpdateReady() {
      if (rt.updatePrompt === 'required') return;
      rt.updatePrompt = 'optional';
      rt.updateReason = 'app_update';
      publishSnapshot(rt);
    },
    dismissOptionalUpdate() {
      if (rt.updatePrompt !== 'optional') return;
      rt.updatePrompt = 'none';
      rt.updateReason = undefined;
      publishSnapshot(rt);
    },
    setUpdateRequired(reason: 'client_outdated' | 'config_outdated') {
      rt.running = false;
      rt.lifecycleEpoch += 1;
      clearPeriodicTimer(rt);
      rt.queue.cancelRetry();
      rt.updatePrompt = 'required';
      rt.updateReason = reason;
      publishSnapshot(rt);
    },
  };
}

function isPastOfflineThreshold(rt: SyncControllerRuntime): boolean {
  if (rt.lastStampedAtMs === null) return false;
  const thresholdMs = BALANCE_CONFIG_V1.time.offlineThresholdHumanSec * 1_000;
  return rt.now() - rt.lastStampedAtMs > thresholdMs;
}

function flushQueueOnResume(rt: SyncControllerRuntime): Promise<void> {
  if (rt.disposed || rt.syncPaused || rt.pendingBaselineRebuild !== null) return Promise.resolve();
  if (rt.sessionId !== null) {
    flushPendingTaxIntoQueue(rt, false, false);
  }
  return runLockedQueueFlush(rt, true, () => {
    if (rt.sessionId !== null) {
      flushPendingTaxAndGather(rt, {
        enqueueEmptyIfIdle: false,
        gather: true,
        allowMergeIntoAttempted: isPastOfflineThreshold(rt),
      });
    }
  });
}

function createLocalAccrualActions(rt: SyncControllerRuntime) {
  return {
    recordLocalTaxAccrual: (delta: {
      readonly moneyDelta: number;
      readonly taxByClass: TaxByClass;
    }) => {
      recordLocalTaxAccrualInRuntime(rt, delta);
    },
    recordLocalMaintenanceAccrual: (delta: {
      readonly moneyDelta: number;
      readonly expenseReported: number;
    }) => {
      recordLocalMaintenanceAccrualInRuntime(rt, delta);
    },
    recordBudgetByServiceChange: (budget: BudgetByService) => {
      recordBudgetByServiceChangeInRuntime(rt, budget);
    },
    recordTaxByClassChange: (taxByClass: TaxRateByClass) => {
      recordTaxByClassChangeInRuntime(rt, taxByClass);
    },
    hasPendingTaxChange: () =>
      rt.pendingTaxByClass !== null ||
      rt.queue.getPendingBatches().some((batch) => batch.taxByClass !== undefined),
    recordLocalXpAccrual: (xpDelta: number) => {
      recordLocalXpAccrualInRuntime(rt, xpDelta);
    },
    applyExternalCredit: (credit: PendingCredit, smooth?: boolean) =>
      applyExternalCreditInRuntime(rt, credit, smooth),
    applyServerDirectMoneyDelta: (delta: number, smooth?: boolean) => {
      applyServerDirectMoneyDeltaInRuntime(rt, delta, smooth);
    },
  };
}

function createBorderAckActions(rt: SyncControllerRuntime, reschedule: () => void) {
  return {
    executeImmediateSync: (input: LocalSyncInput) => runImmediateSync(rt, input, reschedule),
    queueCancelledBorderConstructionAck(constructionId: number) {
      if (isControllerDisposed(rt) || !Number.isInteger(constructionId) || constructionId < 1) {
        return;
      }
      rt.pendingCancelledBorderConstructionIds.add(constructionId);
      rt.saveManager.markDirty();
    },
    getPendingCancelledBorderConstructionIds: () =>
      Array.from(rt.pendingCancelledBorderConstructionIds),
  };
}

function createOfflineSyncControlActions(rt: SyncControllerRuntime) {
  return {
    setSyncPaused(paused: boolean) {
      rt.syncPaused = paused;
      if (paused) rt.queue.cancelRetry();
    },
    freezeDisplayMoney(money?: number) {
      const target = money ?? rt.smoother.getDisplayMoney();
      rt.displayFreeze.freeze(target);
      publishSnapshot(rt);
      return target;
    },
    unfreezeDisplayMoney(unfreezeOptions?: { readonly smooth?: boolean }) {
      const next = rt.displayFreeze.unfreeze(rt.smoother, rt.now(), unfreezeOptions);
      publishSnapshot(rt);
      return next;
    },
    getFrozenDisplayMoney: () => rt.displayFreeze.getFrozenMoney(),
    hasPendingBaselineRebuild: () => rt.pendingBaselineRebuild !== null,
    commitPendingBaselineRebuild: (commitOptions?: { readonly xpDelta?: number }) =>
      commitPendingBaselineRebuildInRuntime(rt, commitOptions),
  };
}

/** 创建城市同步主控器（周期/退后台同步、离线队列、入账与资金平滑、重建基线与状态快照）。 */
export function createSyncController(options: SyncControllerOptions): SyncController {
  const rt = initControllerRuntime(options);
  const { reschedule, runPeriodicCycle, enqueueLocalChanges, syncNow } = attachQueueAndCycles(rt);

  return {
    store: rt.store,
    saveManager: rt.saveManager,
    getStatus: () => rt.store.get(),
    start() {
      if (rt.disposed || rt.running) return;
      rt.running = true;
      scheduleNextPeriodicSync(rt, runPeriodicCycle);
      if (shouldRebuildBaseline(options)) void runBaselineRebuild(rt, undefined, true);
    },
    stop() {
      rt.running = false;
      rt.lifecycleEpoch += 1;
      clearPeriodicTimer(rt);
      rt.queue.cancelRetry();
    },
    dispose() {
      rt.disposed = true;
      rt.running = false;
      rt.pendingBaselineRebuild = null;
      rt.lifecycleEpoch += 1;
      clearPeriodicTimer(rt);
      rt.queue.dispose();
    },
    enqueueLocalChanges,
    ...createLocalAccrualActions(rt),
    ...createOfflineSyncControlActions(rt),
    syncNow,
    ...createBorderAckActions(rt, reschedule),
    onHide: () => (rt.syncPaused ? Promise.resolve() : runOnHide(rt, syncNow)),
    onShow: () => flushQueueOnResume(rt),
    onNetworkOnline: () => flushQueueOnResume(rt),
    tick(nowMs) {
      const frozen = rt.displayFreeze.getFrozenMoney();
      if (frozen !== null) return frozen;
      const before = rt.smoother.getDisplayMoney();
      const next = rt.smoother.tick(nowMs);
      if (next !== before) publishSnapshot(rt);
      return next;
    },
    rebuildBaseline: (params) => runBaselineRebuild(rt, params),
    updateSession: (sessionId, updates) => {
      applySessionUpdate(rt, sessionId, updates);
    },
    resumeOnlineSession: (params) => runResumeOnlineSession(rt, params, reschedule),
    setExternalConnectionStatus(status, maintenanceUntil) {
      if (rt.disposed) return;
      rt.connectionStatus = status;
      rt.maintenanceUntil = status === 'maintenance' ? maintenanceUntil : undefined;
      publishSnapshot(rt);
    },
    ...createUpdatePromptActions(rt),
  };
}
