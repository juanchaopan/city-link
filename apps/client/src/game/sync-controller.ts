import {
  type BudgetByService,
  type CitySyncResult,
  type ErrorCode,
  type ImmediateOp,
  type MaintenanceStatus,
  MAX_CREDIT_LIST_LIMIT,
  type PendingCredit,
  type SyncChanges,
  type SyncSummaryReport,
  type TaxByClass,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type CitySaveData,
  CONFIG_VERSION,
  createInitialCitySave,
  estimateChangesBuildCostFloor,
} from '@city-link/sim';
import { type GameClient, GameClientError } from '../net/game-client';
import {
  createEmptySyncChanges,
  createSyncQueue,
  type QueuedSyncBatch,
  splitSyncBatch,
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
  readonly syncIntervalSec: number;
}

/** 业务层提交一次本地增量同步的入参。 */
export interface LocalSyncInput {
  readonly batchId?: string;
  readonly moneyDelta?: number;
  readonly applyLocalMoneyDelta?: boolean;
  readonly taxReportedByClass?: TaxByClass;
  readonly expenseReported?: number;
  readonly xpDelta?: number;
  readonly changes?: Partial<SyncChanges>;
  readonly summaryReport?: SyncSummaryReport;
  readonly budgetByService?: BudgetByService;
  readonly immediateOps?: ImmediateOp[];
  /** 若为 true 且本次入队未在本地待发队列中完全抵消，在线时立即调度一次同步（用于已同步工单的撤销/取消）。 */
  readonly flushImmediately?: boolean;
  /** 本次取消/撤销实际回滚的精确森林格数（仅本地未发队列合并使用，不发往服务端）。 */
  readonly rolledBackForestTiles?: number;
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
  readonly now?: () => number;
  readonly jitterMs?: (baseDelayMs: number, attempt: number) => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly onSyncResult?: (result: CitySyncResult, batch: QueuedSyncBatch) => void;
  readonly onSessionExpired?: (error: GameClientError) => void;
  readonly onCityEnded?: (error: GameClientError) => void;
  readonly onFatalError?: (error: GameClientError) => void;
  readonly onBaselineLoaded?: (save: CitySaveData) => void;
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
  syncNow(input?: LocalSyncInput): Promise<void>;
  onHide(): Promise<void>;
  onShow(): Promise<void>;
  onNetworkOnline(): Promise<void>;
  tick(nowMs: number): number;
  rebuildBaseline(params?: BaselineRebuildParams): Promise<boolean>;
  updateSession(
    sessionId: string | null,
    updates?: { syncSeq?: number; maintenance?: MaintenanceStatus },
  ): void;
  resumeOnlineSession(params: ResumeOnlineSessionParams): Promise<void>;
  setExternalConnectionStatus(status: ConnectionStatus, maintenanceUntil?: string): void;
  notifyAppUpdateReady(): void;
  dismissOptionalUpdate(): void;
  setUpdateRequired(reason: 'client_outdated' | 'config_outdated'): void;
}

const ZERO_TAX: TaxByClass = { residential: 0, commercial: 0, industrial: 0, agricultural: 0 };
const EMPTY_SUMMARY: SyncSummaryReport = { unmetDemand: {}, throughRouteCongestion: [] };

interface SyncControllerRuntime {
  readonly options: SyncControllerOptions;
  readonly now: () => number;
  readonly scheduleTimeout: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout: (handle: unknown) => void;
  readonly configVersion: number;
  readonly smoother: MoneySmoother;
  readonly saveManager: SaveManager;
  readonly store: Store<SyncStatusSnapshot>;
  queue: SyncQueue;
  sessionId: string | null;
  syncSeq: number;
  creditsApplied: number;
  syncIntervalSec: number;
  connectionStatus: ConnectionStatus;
  maintenanceUntil?: string;
  updatePrompt: UpdatePromptMode;
  updateReason?: UpdateReason;
  lastErrorCode?: ErrorCode;
  periodicTimer: unknown;
  lifecycleEpoch: number;
  running: boolean;
  disposed: boolean;
  rebuilding: boolean;
  pendingLocalTaxMoney: number;
  pendingLocalExpenseReported: number;
  pendingBudgetByService: BudgetByService | null;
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
    isSyncing: qState.isSyncing,
    updatePrompt: rt.updatePrompt,
    ...(rt.updateReason ? { updateReason: rt.updateReason } : {}),
    ...(rt.lastErrorCode ? { lastErrorCode: rt.lastErrorCode } : {}),
    syncSeq: rt.syncSeq,
    creditsApplied: rt.creditsApplied,
    money: rt.smoother.getMoney(),
    displayMoney: rt.smoother.getDisplayMoney(),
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

function toSyncClientError(error: unknown): GameClientError {
  if (error instanceof GameClientError) return error;
  const message = error instanceof Error ? error.message : '同步请求失败';
  return new GameClientError({ kind: 'network', message, cause: error });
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

function mergeChanges(partial?: Partial<SyncChanges>): SyncChanges {
  const base = createEmptySyncChanges();
  if (!partial) return base;
  return {
    ...base,
    ...partial,
    constructionsCancel: partial.constructionsCancel ?? base.constructionsCancel,
  };
}

function buildFullChangesFromSave(save: CitySaveData): SyncChanges {
  return {
    zonePatches: save.zonePatches,
    buildingsUpsert: save.buildings,
    buildingsRemove: [],
    roadsUpsert: save.roads,
    roadsRemove: [],
    railsUpsert: save.rails,
    railsRemove: [],
    objectsUpsert: save.objects,
    objectsRemove: [],
    constructionsUpsert: save.constructions,
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: save.localState.clearedForestTiles,
    opLogCount: 0,
    opLogDigest: 'baseline-rebuild',
  };
}

function applyOrderedCredits(
  rt: SyncControllerRuntime,
  credits: readonly PendingCredit[],
  smooth: boolean,
): number {
  const sorted = [...credits].sort((a, b) => a.seq - b.seq);
  let totalAdded = 0;
  for (const credit of sorted) {
    if (credit.seq <= rt.creditsApplied) continue;
    totalAdded += credit.amount;
    rt.creditsApplied = credit.seq;
  }
  if (totalAdded !== 0) {
    rt.smoother.applyDelta(totalAdded, rt.now(), { smooth });
  }
  return totalAdded;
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

function buildDraftFromInput(rt: SyncControllerRuntime, input: LocalSyncInput): SyncBatchDraft {
  const saveHeader = rt.saveManager.getPendingSaveHeader();
  const budgetByService = resolveBudgetForDraft(rt, input);
  const optionalFields: Partial<SyncBatchDraft> = {
    ...(input.batchId ? { batchId: input.batchId } : {}),
    ...(budgetByService ? { budgetByService: { ...budgetByService } } : {}),
    ...(saveHeader ? { saveHeader } : {}),
    ...(input.immediateOps ? { immediateOps: input.immediateOps } : {}),
    ...(input.rolledBackForestTiles !== undefined
      ? { rolledBackForestTiles: input.rolledBackForestTiles }
      : {}),
  };
  return {
    ...optionalFields,
    configVersion: rt.configVersion,
    clientSentAt: rt.now(),
    moneyDelta: input.moneyDelta ?? 0,
    taxReportedByClass: input.taxReportedByClass ?? ZERO_TAX,
    expenseReported: input.expenseReported ?? 0,
    xpDelta: input.xpDelta ?? 0,
    creditsApplied: rt.creditsApplied,
    changes: mergeChanges(input.changes),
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

function handleSyncSuccess(
  rt: SyncControllerRuntime,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
  reschedule: () => void,
): void {
  rt.syncSeq = result.syncSeq;
  rt.lastErrorCode = undefined;
  applyMaintenanceFromResult(rt, result);

  if (batch.saveHeader) {
    rt.saveManager.acknowledgeSaveHeader(batch.saveHeader.saveHash);
  }
  applyOrderedCredits(rt, result.newCredits, true);
  if (result.adjustDelta !== 0) {
    rt.smoother.applyDelta(result.adjustDelta, rt.now(), { smooth: true });
  }

  const intervalChanged = result.syncIntervalSec !== rt.syncIntervalSec;
  rt.syncIntervalSec = result.syncIntervalSec;
  if (intervalChanged && rt.running) {
    reschedule();
  }

  triggerImmediateOpSaveUpload(rt, result, batch);
  publishSnapshot(rt);
  rt.options.onSyncResult?.(result, batch);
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

async function fetchAllUnappliedCredits(
  rt: SyncControllerRuntime,
  afterSeq: number,
  seedCredits: readonly PendingCredit[],
): Promise<PendingCredit[]> {
  const bySeq = new Map<number, PendingCredit>();
  for (const credit of seedCredits) {
    if (credit.seq > afterSeq) bySeq.set(credit.seq, credit);
  }

  let cursor = afterSeq;
  for (let page = 0; page < 20; page += 1) {
    const res = await rt.options.client.listCredits({
      cityId: rt.options.cityId,
      afterSeq: cursor,
    });
    for (const credit of res.credits) {
      if (credit.seq > afterSeq) bySeq.set(credit.seq, credit);
    }
    const last = res.credits[res.credits.length - 1];
    if (!last || res.credits.length < MAX_CREDIT_LIST_LIMIT || last.seq >= res.latestSeq) {
      break;
    }
    cursor = last.seq;
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function isControllerDisposed(rt: SyncControllerRuntime): boolean {
  return rt.disposed;
}

function sumCreditsAfterBaseline(
  credits: readonly PendingCredit[],
  initialSeq: number,
): { sum: number; maxSeq: number } {
  let sum = 0;
  let maxSeq = initialSeq;
  for (const credit of credits) {
    sum += credit.amount;
    if (credit.seq > maxSeq) maxSeq = credit.seq;
  }
  return { sum, maxSeq };
}

function selectBaselineFullChanges(
  rt: SyncControllerRuntime,
  save: CitySaveData,
  saveHash: string,
  sentAt: number,
): SyncChanges {
  const fullChanges = buildFullChangesFromSave(save);
  const parts = splitSyncBatch({
    cityId: rt.options.cityId,
    draft: {
      configVersion: rt.configVersion,
      clientSentAt: sentAt,
      moneyDelta: 0,
      taxReportedByClass: ZERO_TAX,
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: rt.creditsApplied,
      changes: createEmptySyncChanges(),
      summaryReport: EMPTY_SUMMARY,
      baselineRebuild: {
        saveHash,
        fullChanges,
        creditsApplied: save.header.creditsApplied,
      },
    },
    baseBatchId: 'baseline_probe',
    sentAt,
  });
  return parts.length === 1 ? fullChanges : createEmptySyncChanges();
}

function enqueueBaselineRebuildBatch(
  rt: SyncControllerRuntime,
  save: CitySaveData,
  saveHash: string,
): void {
  const sentAt = rt.now();
  const saveCreditsApplied = save.header.creditsApplied;
  const fullChanges = selectBaselineFullChanges(rt, save, saveHash, sentAt);
  rt.queue.enqueue({
    configVersion: rt.configVersion,
    clientSentAt: sentAt,
    moneyDelta: 0,
    taxReportedByClass: ZERO_TAX,
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: rt.creditsApplied,
    changes: createEmptySyncChanges(),
    summaryReport: EMPTY_SUMMARY,
    baselineRebuild: {
      saveHash,
      fullChanges,
      creditsApplied: saveCreditsApplied,
    },
  });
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
  const clientError = toSyncClientError(rawError);
  if (!clientError.retryable) {
    handleFatalSyncError(rt, clientError);
  } else {
    handleRetryError(rt, clientError);
  }
}

async function runBaselineRebuild(
  rt: SyncControllerRuntime,
  params?: BaselineRebuildParams,
  requireRunning = false,
): Promise<boolean> {
  if (isControllerDisposed(rt) || rt.rebuilding) return false;
  const epoch = rt.lifecycleEpoch;
  rt.rebuilding = true;
  try {
    const inputs = resolveBaselineInputs(rt, params);
    const downloaded = await rt.saveManager.downloadCloudSave(inputs.fileRef);
    if (isRunInvalidated(rt, epoch, requireRunning)) return false;

    const saveCreditsApplied = downloaded.data.header.creditsApplied;
    const unapplied = await fetchAllUnappliedCredits(rt, saveCreditsApplied, inputs.seedCredits);
    if (isRunInvalidated(rt, epoch, requireRunning)) return false;

    const baseMoney = inputs.saveMoney ?? downloaded.data.header.money;
    const { sum, maxSeq } = sumCreditsAfterBaseline(unapplied, saveCreditsApplied);

    rt.smoother.setImmediate(baseMoney + sum);
    rt.creditsApplied = maxSeq;
    clearPendingLocalTax(rt);
    rt.saveManager.saveLocal(downloaded.data);
    rt.options.onBaselineLoaded?.(downloaded.data);
    rt.queue.clear();
    enqueueBaselineRebuildBatch(rt, downloaded.data, downloaded.saveHash);
    publishSnapshot(rt);
    await rt.queue.flush();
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

  const initialSnapshot: SyncStatusSnapshot = {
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
    syncIntervalSec,
  };

  return {
    options,
    now,
    scheduleTimeout: options.scheduleTimeout ?? defaultScheduleTimeout,
    cancelTimeout: options.cancelTimeout ?? defaultCancelTimeout,
    configVersion: options.configVersion ?? CONFIG_VERSION,
    smoother,
    saveManager,
    store: createStore(initialSnapshot),
    queue: null as unknown as SyncQueue,
    sessionId: options.sessionId,
    syncSeq: options.syncSeq,
    creditsApplied: options.creditsApplied,
    syncIntervalSec,
    connectionStatus: initialStatus,
    maintenanceUntil: options.initialMaintenance?.until,
    updatePrompt: 'none',
    periodicTimer: null,
    lifecycleEpoch: 0,
    running: false,
    disposed: false,
    rebuilding: false,
    pendingLocalTaxMoney: 0,
    pendingLocalExpenseReported: 0,
    pendingBudgetByService: null,
    pendingLocalTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
  };
}

function hasPendingLocalTax(rt: SyncControllerRuntime): boolean {
  const t = rt.pendingLocalTaxByClass;
  return (
    rt.pendingLocalTaxMoney !== 0 ||
    rt.pendingLocalExpenseReported !== 0 ||
    rt.pendingBudgetByService !== null ||
    t.residential !== 0 ||
    t.commercial !== 0 ||
    t.industrial !== 0 ||
    t.agricultural !== 0
  );
}

function clearPendingLocalTax(rt: SyncControllerRuntime): void {
  rt.pendingLocalTaxMoney = 0;
  rt.pendingLocalExpenseReported = 0;
  rt.pendingBudgetByService = null;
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
  rt.pendingLocalTaxMoney += delta.moneyDelta;
  rt.pendingLocalExpenseReported += Math.max(0, delta.expenseReported);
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
}

function flushPendingTaxIntoQueue(rt: SyncControllerRuntime, enqueueEmptyIfIdle: boolean): void {
  if (hasPendingLocalTax(rt)) {
    const taxPayload = {
      moneyDelta: rt.pendingLocalTaxMoney,
      taxReportedByClass: { ...rt.pendingLocalTaxByClass },
      expenseReported: rt.pendingLocalExpenseReported,
      ...(rt.pendingBudgetByService ? { budgetByService: { ...rt.pendingBudgetByService } } : {}),
    };
    if (
      rt.queue.attachTaxToHeadBatch(taxPayload) ||
      rt.queue.enqueue(buildDraftFromInput(rt, taxPayload)).length > 0
    ) {
      clearPendingLocalTax(rt);
    }
    return;
  }
  if (enqueueEmptyIfIdle && rt.queue.getPendingBatches().length === 0) {
    rt.queue.enqueue(buildDraftFromInput(rt, {}));
  }
}

function applySessionUpdate(
  rt: SyncControllerRuntime,
  sessionId: string | null,
  updates?: { syncSeq?: number; maintenance?: MaintenanceStatus },
): void {
  rt.sessionId = sessionId;
  if (updates?.syncSeq !== undefined) rt.syncSeq = updates.syncSeq;
  if (updates?.maintenance?.active) {
    rt.connectionStatus = 'maintenance';
    rt.maintenanceUntil = updates.maintenance.until;
  } else if (sessionId !== null) {
    rt.connectionStatus = 'online';
    rt.maintenanceUntil = undefined;
  }
  publishSnapshot(rt);
  if (sessionId !== null && (rt.queue.getPendingBatches().length > 0 || hasPendingLocalTax(rt))) {
    flushPendingTaxIntoQueue(rt, false);
    void rt.queue.resetBackoffAndFlush();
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
  if (!isControllerDisposed(rt) && !params.maintenance?.active) {
    flushPendingTaxIntoQueue(rt, false);
    await rt.queue.resetBackoffAndFlush();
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
    onFatalError: (error) => {
      handleFatalSyncError(rt, error);
    },
    onStateChange: () => {
      publishSnapshot(rt);
    },
  });
}

function attachQueueAndCycles(rt: SyncControllerRuntime): {
  reschedule: () => void;
  runPeriodicCycle: () => Promise<void>;
  enqueueLocalChanges: (input: LocalSyncInput) => readonly QueuedSyncBatch[];
  syncNow: (input?: LocalSyncInput) => Promise<void>;
} {
  const reschedule = () => {
    scheduleNextPeriodicSync(rt, runPeriodicCycle);
  };
  rt.queue = createQueueForRuntime(rt, reschedule);

  const enqueueLocalChanges = (input: LocalSyncInput): readonly QueuedSyncBatch[] => {
    if (isControllerDisposed(rt)) return [];
    if (input.applyLocalMoneyDelta !== false && input.moneyDelta) {
      rt.smoother.applyDelta(input.moneyDelta, rt.now(), { smooth: false });
    }
    rt.saveManager.markDirty();
    const draft = buildDraftFromInput(rt, input);
    const parts = rt.queue.enqueue(draft);
    if (draft.budgetByService) {
      rt.pendingBudgetByService = null;
    }
    if (
      input.flushImmediately &&
      parts.length > 0 &&
      rt.sessionId !== null &&
      rt.connectionStatus === 'online'
    ) {
      flushPendingTaxIntoQueue(rt, false);
      void rt.queue.flush();
    }
    return parts;
  };

  const syncNow = async (input?: LocalSyncInput): Promise<void> => {
    if (isControllerDisposed(rt)) return;
    if (input) {
      enqueueLocalChanges(input);
    }
    flushPendingTaxIntoQueue(rt, !input);
    await rt.queue.flush();
  };

  const runPeriodicCycle = async (): Promise<void> => {
    if (isControllerDisposed(rt) || !rt.running) return;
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

function flushQueueOnResume(rt: SyncControllerRuntime): Promise<void> {
  if (rt.disposed) return Promise.resolve();
  if (rt.sessionId !== null) flushPendingTaxIntoQueue(rt, false);
  return rt.queue.resetBackoffAndFlush();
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
      rt.lifecycleEpoch += 1;
      clearPeriodicTimer(rt);
      rt.queue.dispose();
    },
    enqueueLocalChanges,
    recordLocalTaxAccrual: (delta) => {
      recordLocalTaxAccrualInRuntime(rt, delta);
    },
    recordLocalMaintenanceAccrual: (delta) => {
      recordLocalMaintenanceAccrualInRuntime(rt, delta);
    },
    recordBudgetByServiceChange: (budget) => {
      recordBudgetByServiceChangeInRuntime(rt, budget);
    },
    syncNow,
    onHide: () => runOnHide(rt, syncNow),
    onShow: () => flushQueueOnResume(rt),
    onNetworkOnline: () => flushQueueOnResume(rt),
    tick(nowMs) {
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
