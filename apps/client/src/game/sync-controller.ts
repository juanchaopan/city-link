import {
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
} from '@city-link/sim';
import type { GameClient, GameClientError } from '../net/game-client';
import {
  createEmptySyncChanges,
  createSyncQueue,
  type QueuedSyncBatch,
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
  readonly immediateOps?: ImmediateOp[];
}

export interface BaselineRebuildParams {
  readonly saveFile?: string;
  readonly saveMoney?: number;
  readonly initialPendingCredits?: readonly PendingCredit[];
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
  readonly collectPeriodicInput?: () => LocalSyncInput | null;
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
  running: boolean;
  disposed: boolean;
  rebuilding: boolean;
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

function publishSnapshot(rt: SyncControllerRuntime): void {
  rt.store.set(buildSnapshot(rt));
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

function buildDraftFromInput(rt: SyncControllerRuntime, input: LocalSyncInput): SyncBatchDraft {
  const saveHeader = rt.saveManager.getPendingSaveHeader();
  return {
    ...(input.batchId ? { batchId: input.batchId } : {}),
    configVersion: rt.configVersion,
    clientSentAt: rt.now(),
    moneyDelta: input.moneyDelta ?? 0,
    taxReportedByClass: input.taxReportedByClass ?? ZERO_TAX,
    expenseReported: input.expenseReported ?? 0,
    xpDelta: input.xpDelta ?? 0,
    creditsApplied: rt.creditsApplied,
    changes: mergeChanges(input.changes),
    summaryReport: input.summaryReport ?? EMPTY_SUMMARY,
    ...(saveHeader ? { saveHeader } : {}),
    ...(input.immediateOps ? { immediateOps: input.immediateOps } : {}),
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

function triggerImmediateOpSaveUpload(
  rt: SyncControllerRuntime,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
): void {
  if (!batch.immediateOps?.length) return;
  if (!result.immediateOpResults.some((item) => item.status === 'accepted')) return;
  rt.saveManager.markDirty();
  void rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'immediate_op');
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
  clearPeriodicTimer(rt);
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

function enqueueBaselineRebuildBatch(
  rt: SyncControllerRuntime,
  save: CitySaveData,
  saveHash: string,
): void {
  const saveCreditsApplied = save.header.creditsApplied;
  rt.queue.enqueue({
    configVersion: rt.configVersion,
    clientSentAt: rt.now(),
    moneyDelta: 0,
    taxReportedByClass: ZERO_TAX,
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: saveCreditsApplied,
    changes: createEmptySyncChanges(),
    summaryReport: EMPTY_SUMMARY,
    baselineRebuild: {
      saveHash,
      fullChanges: buildFullChangesFromSave(save),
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

async function runBaselineRebuild(
  rt: SyncControllerRuntime,
  params?: BaselineRebuildParams,
): Promise<boolean> {
  if (isControllerDisposed(rt) || rt.rebuilding) return false;
  rt.rebuilding = true;
  try {
    const inputs = resolveBaselineInputs(rt, params);
    const downloaded = await rt.saveManager.downloadCloudSave(inputs.fileRef);
    if (isControllerDisposed(rt)) return false;

    const saveCreditsApplied = downloaded.data.header.creditsApplied;
    const unapplied = await fetchAllUnappliedCredits(rt, saveCreditsApplied, inputs.seedCredits);
    const baseMoney = inputs.saveMoney ?? downloaded.data.header.money;
    const { sum, maxSeq } = sumCreditsAfterBaseline(unapplied, saveCreditsApplied);

    rt.smoother.setImmediate(baseMoney + sum);
    rt.creditsApplied = maxSeq;
    rt.saveManager.saveLocal(downloaded.data);
    rt.options.onBaselineLoaded?.(downloaded.data);
    enqueueBaselineRebuildBatch(rt, downloaded.data, downloaded.saveHash);
    publishSnapshot(rt);
    await rt.queue.flush();
    return true;
  } finally {
    rt.rebuilding = false;
  }
}

function shouldRebuildBaseline(options: SyncControllerOptions): boolean {
  if (options.needsBaselineRebuild) return true;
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
    running: false,
    disposed: false,
    rebuilding: false,
  };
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
  if (sessionId !== null && rt.queue.getPendingBatches().length > 0) {
    void rt.queue.resetBackoffAndFlush();
  }
}

async function runOnHide(
  rt: SyncControllerRuntime,
  syncNow: (input?: LocalSyncInput) => Promise<void>,
): Promise<void> {
  if (rt.disposed) return;
  if (rt.saveManager.isDirty()) {
    try {
      await rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'hide');
    } catch {
      // 退后台云上传失败时不阻塞本地增量同步。
    }
  }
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
  runPeriodicCycle: () => Promise<void>;
  enqueueLocalChanges: (input: LocalSyncInput) => readonly QueuedSyncBatch[];
  syncNow: (input?: LocalSyncInput) => Promise<void>;
} {
  const reschedule = () => {
    scheduleNextPeriodicSync(rt, runPeriodicCycle);
  };
  rt.queue = createQueueForRuntime(rt, reschedule);

  const enqueueLocalChanges = (input: LocalSyncInput): readonly QueuedSyncBatch[] => {
    if (input.applyLocalMoneyDelta !== false && input.moneyDelta) {
      rt.smoother.applyDelta(input.moneyDelta, rt.now(), { smooth: false });
    }
    rt.saveManager.markDirty();
    const parts = rt.queue.enqueue(buildDraftFromInput(rt, input));
    publishSnapshot(rt);
    return parts;
  };

  const syncNow = async (input?: LocalSyncInput): Promise<void> => {
    if (input) {
      enqueueLocalChanges(input);
    } else if (rt.queue.getPendingBatches().length === 0) {
      const collected = rt.options.collectPeriodicInput?.();
      if (collected) enqueueLocalChanges(collected);
      else rt.queue.enqueue(buildDraftFromInput(rt, {}));
    }
    await rt.queue.flush();
  };

  const runPeriodicCycle = async (): Promise<void> => {
    if (rt.disposed || !rt.running) return;
    if (rt.saveManager.isDirty()) {
      try {
        await rt.saveManager.maybeUploadScheduled(() => resolveSaveData(rt), 'interval');
      } catch {
        // 云存档上传失败不影响常规增量同步。
      }
    }
    await syncNow();
  };

  publishSnapshot(rt);
  return { runPeriodicCycle, enqueueLocalChanges, syncNow };
}

/** 创建城市同步主控器（周期/退后台同步、离线队列、入账与资金平滑、重建基线与状态快照）。 */
export function createSyncController(options: SyncControllerOptions): SyncController {
  const rt = initControllerRuntime(options);
  const { runPeriodicCycle, enqueueLocalChanges, syncNow } = attachQueueAndCycles(rt);

  return {
    store: rt.store,
    saveManager: rt.saveManager,
    getStatus: () => rt.store.get(),
    start() {
      if (rt.disposed || rt.running) return;
      rt.running = true;
      scheduleNextPeriodicSync(rt, runPeriodicCycle);
      if (shouldRebuildBaseline(options)) void runBaselineRebuild(rt);
    },
    stop() {
      rt.running = false;
      clearPeriodicTimer(rt);
    },
    dispose() {
      rt.disposed = true;
      rt.running = false;
      clearPeriodicTimer(rt);
      rt.queue.dispose();
    },
    enqueueLocalChanges,
    syncNow,
    onHide: () => runOnHide(rt, syncNow),
    onShow: () => (rt.disposed ? Promise.resolve() : rt.queue.resetBackoffAndFlush()),
    onNetworkOnline: () => (rt.disposed ? Promise.resolve() : rt.queue.resetBackoffAndFlush()),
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
    setUpdateRequired(reason) {
      rt.running = false;
      clearPeriodicTimer(rt);
      rt.updatePrompt = 'required';
      rt.updateReason = reason;
      publishSnapshot(rt);
    },
  };
}
