/**
 * 启动状态机与城市离线流程的统一协调器（无 Pixi 依赖）。
 *
 * 把冷启动、切后台回来、断网恢复、换设备接管四条进入城市的路径收口到同一套判定：
 * - 落下时间 ≤ 10 分钟：在线补上并立即同步一次；
 * - 落下时间 > 10 分钟：先画城市再 24 ms 分片补算，补完写档并立即同步一次；
 * - 补算期间暂停同步、不写存档、挂起破产判定、锁定城市编辑；
 * - 收到同步响应后严格按设计第 2.2 节四步结离线段并按 `ui-map.md` 第 2 节顺序出卡。
 */

import type {
  ActiveCityBootstrap,
  CitySyncResult,
  OfflineClaimSummary,
  PendingCredit,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, capDisplayXp } from '@city-link/sim';
import type { GameClient, GameClientError } from '../net/game-client';
import { applyCreditsXpOnly } from './ad-effects';
import type { CitySimSession } from './city-sim-types';
import type { NotifySubscribeController } from './notify-subscribe';
import {
  computeAwaySeconds,
  createOfflineCatchUpRunner,
  exceedsOfflineCatchUpThreshold,
  type OfflineCatchUpOutcome,
  type OfflineCatchUpRunner,
  type OfflineCatchUpUiState,
} from './offline-catch-up-runner';
import {
  createOfflineReturnController,
  type OfflineCardTitleKind,
  type OfflineReturnController,
} from './offline-return-controller';
import type { RewardedAdController } from './rewarded-ad-controller';
import type { StartFlowStorage } from './start-flow-types';
import { listConversionCancelInputs } from './step-sync-input';
import type { SyncController } from './sync-controller';

/** 四条进入/恢复城市的路径来源。 */
export type CityEntryReason =
  'cold_start' | 'show' | 'network_online' | 'takeover' | 'baseline_loaded';

export interface CityEntryParams {
  readonly reason: CityEntryReason;
  readonly bootstrapClaim?: OfflineClaimSummary;
  readonly deferForBaseline?: boolean;
}

export interface CityOfflineCoordinatorOptions {
  readonly city: ActiveCityBootstrap;
  readonly session: CitySimSession;
  readonly syncController: SyncController;
  readonly client: Pick<GameClient, 'collectOfflineClaim'>;
  readonly storage: StartFlowStorage;
  readonly adController: RewardedAdController;
  readonly notifySubscribe: NotifySubscribeController;
  readonly appliedCreditXpSeqs: Set<number>;
  readonly getServerNowMs: () => number;
  readonly getIsOnline: () => boolean;
  readonly perfNow?: () => number;
  readonly onCatchUpStateChange?: (state: OfflineCatchUpUiState) => void;
  readonly onCatchUpCompletedOffline?: () => void;
  readonly onXpMetaSynced?: (xp: number, xpTotal: number) => void;
  readonly onOfflineClaimCollected?: (claim: OfflineClaimSummary) => void;
  readonly onRefreshClaimState?: () => void;
  readonly onServerError?: (error: GameClientError) => void;
  readonly onError?: (entry: {
    readonly event: 'offline_catch_up_failed';
    readonly message: string;
  }) => void;
}

export interface CityOfflineCoordinator {
  readonly catchUpRunner: OfflineCatchUpRunner;
  readonly returnController: OfflineReturnController;
  isCatchingUp(): boolean;
  markLongBackgroundHide(): void;
  handleCityEntry(params: CityEntryParams): Promise<void>;
  handleSyncResult(result: CitySyncResult, newlyAppliedCredits: readonly PendingCredit[]): void;
  handleHide(): void;
  handleShowResume(): void;
  stepCatchUpFrame(): OfflineCatchUpOutcome | null;
  clearForSessionExit(): void;
  dispose(): void;
}

interface CoordinatorRuntime {
  readonly options: CityOfflineCoordinatorOptions;
  readonly catchUpRunner: OfflineCatchUpRunner;
  readonly returnController: OfflineReturnController;
  readonly unsubCatchUp: () => void;
  hadLongHideOrEnter: boolean;
  awaitingOfflineSettlement: boolean;
  deferredBootstrapClaim: OfflineClaimSummary | null;
  disposed: boolean;
}

const MAX_INLINE_CATCH_UP_FRAMES = 512;

function isInlineStepQuiescent(stepRes: ReturnType<CitySimSession['stepFrame']>): boolean {
  return (
    stepRes.tick.pendingHourlySteps === 0 &&
    stepRes.tick.pendingDailySteps === 0 &&
    stepRes.tick.hourlyStepsRun === 0 &&
    stepRes.events.length === 0
  );
}

function recordInlineStepResult(
  syncController: SyncController,
  stepRes: ReturnType<CitySimSession['stepFrame']>,
): void {
  if (stepRes.hourlyTaxDelta) syncController.recordLocalTaxAccrual(stepRes.hourlyTaxDelta);
  if (stepRes.hourlyMaintenanceDelta) {
    syncController.recordLocalMaintenanceAccrual(stepRes.hourlyMaintenanceDelta);
  }
  if (stepRes.hourlyXpDelta > 0) syncController.recordLocalXpAccrual(stepRes.hourlyXpDelta);
  for (const cancelInput of listConversionCancelInputs(stepRes.events)) {
    syncController.enqueueLocalChanges(cancelInput);
  }
  if (stepRes.syncChanges) syncController.enqueueLocalChanges({ changes: stepRes.syncChanges });
}

function applyInlineStepAccruals(
  session: CitySimSession,
  syncController: SyncController,
  serverNowMs: number,
): void {
  for (let i = 0; i < MAX_INLINE_CATCH_UP_FRAMES; i += 1) {
    const stepRes = session.stepFrame(serverNowMs);
    recordInlineStepResult(syncController, stepRes);
    // 跨帧分片任务（如 hourly_traffic）单帧推进不增加 hourlyStepsRun，必须等整点与全天待跑队列清空再退出。
    if (isInlineStepQuiescent(stepRes)) break;
  }
}

function enqueueCatchUpOutcomeToSync(
  options: CityOfflineCoordinatorOptions,
  outcome: OfflineCatchUpOutcome,
  extra?: { readonly skipXpAccrual?: boolean },
): void {
  const { session, syncController } = options;
  for (const cancelInput of outcome.conversionCancels) {
    syncController.enqueueLocalChanges(cancelInput);
  }
  if (outcome.syncChanges) {
    syncController.enqueueLocalChanges({ changes: outcome.syncChanges });
  }
  if (!extra?.skipXpAccrual && outcome.offlinePopulationXp > 0) {
    syncController.recordLocalXpAccrual(outcome.offlinePopulationXp);
  }
  const capHours = session.getConfig().time.offlineCapGameHours;
  session.setOfflinePopXpHourCap(Math.max(0, capHours - outcome.elapsedGameHours));
}

function persistLocalSaveAfterCatchUp(options: CityOfflineCoordinatorOptions): void {
  const { session, syncController } = options;
  syncController.saveManager.markDirty();
  try {
    const seq = syncController.getStatus().syncSeq;
    syncController.saveManager.saveLocal(session.exportSave(seq));
  } catch {
    // 忽略本地二进制存储写入异常，保留脏标记等待下次重试。
  }
}

function alignSessionMoneyAndXpOnSync(
  options: CityOfflineCoordinatorOptions,
  result: CitySyncResult,
  newlyAppliedCredits: readonly PendingCredit[],
): void {
  const { session, syncController, appliedCreditXpSeqs, city } = options;
  const state = session.getState();
  const config = session.getConfig();
  const snap = syncController.getStatus();
  if (state.money !== snap.money) {
    session.setMoney(snap.money);
  }
  state.creditsApplied = Math.max(state.creditsApplied, snap.creditsApplied);

  if (result.offlineClaim && result.xpTotal !== undefined) {
    const nextXp = result.xp ?? capDisplayXp(result.xpTotal, result.level ?? state.level, config);
    session.syncMeta({ xp: nextXp, xpTotal: result.xpTotal, nowMs: result.serverTime });
    options.onXpMetaSynced?.(nextXp, result.xpTotal);
  }

  if (newlyAppliedCredits.length > 0) {
    const xpAdded = applyCreditsXpOnly({
      credits: newlyAppliedCredits,
      cityId: city.cityId,
      session,
      syncController,
      appliedXpSeqs: appliedCreditXpSeqs,
      nowMs: result.serverTime,
    });
    if (xpAdded > 0) {
      options.onXpMetaSynced?.(state.xp, state.xpTotal);
    }
  }
}

function beginCatchUpInRuntime(rt: CoordinatorRuntime): boolean {
  const { session, syncController } = rt.options;
  const departureSave = session.exportSave(syncController.getStatus().syncSeq);
  if (!rt.catchUpRunner.start(departureSave)) return false;
  rt.awaitingOfflineSettlement = true;
  session.setBankruptcyCheckSuspended(true);
  syncController.setSyncPaused(true);
  return true;
}

const AWAY_ENTRY_REASONS: ReadonlySet<CityEntryReason> = new Set([
  'cold_start',
  'takeover',
  'baseline_loaded',
]);

function flushDeferredBootstrapClaimIfAny(rt: CoordinatorRuntime): void {
  if (!rt.deferredBootstrapClaim) return;
  const fallback = rt.deferredBootstrapClaim;
  rt.deferredBootstrapClaim = null;
  rt.returnController.receiveBootstrapClaim(fallback);
}

function isFreshlyCreatedCityEntry(
  city: ActiveCityBootstrap,
  reason: CityEntryReason,
  serverNowMs: number,
  awaySec: number,
): boolean {
  return (
    reason === 'cold_start' && city.syncSeq === 0 && serverNowMs <= city.createdAt && awaySec === 0
  );
}

function commitBaselineBeforeInlineIfPending(syncController: SyncController): void {
  if (!syncController.hasPendingBaselineRebuild()) return;
  syncController.commitPendingBaselineRebuild({ xpDelta: 0 });
  syncController.setSyncPaused(false);
}

async function advanceOnCityEntry(rt: CoordinatorRuntime, params: CityEntryParams): Promise<void> {
  const { session, syncController, city } = rt.options;
  const serverNowMs = rt.options.getServerNowMs();
  const awaySec = computeAwaySeconds(session.getState().simTime, serverNowMs, city.clockOrigin);
  if (exceedsOfflineCatchUpThreshold(awaySec, session.getConfig())) {
    beginCatchUpInRuntime(rt);
    return;
  }
  commitBaselineBeforeInlineIfPending(syncController);
  const isOnline = rt.options.getIsOnline();
  if (awaySec > 0 && isOnline) {
    applyInlineStepAccruals(session, syncController, serverNowMs);
  }
  if (isFreshlyCreatedCityEntry(city, params.reason, serverNowMs, awaySec)) {
    rt.hadLongHideOrEnter = false;
    flushDeferredBootstrapClaimIfAny(rt);
    return;
  }
  if (!isOnline) return;
  const resetBackoff = params.reason === 'show' || params.reason === 'network_online';
  await syncController.syncNow(undefined, {
    gatherForOfflineGap: rt.awaitingOfflineSettlement,
    gather: true,
    resetBackoff,
  });
}

function shouldDeferBootstrapClaim(rt: CoordinatorRuntime, params: CityEntryParams): boolean {
  if (params.deferForBaseline || rt.catchUpRunner.isRunning()) return true;
  const { session, city } = rt.options;
  const awaySec = computeAwaySeconds(
    session.getState().simTime,
    rt.options.getServerNowMs(),
    city.clockOrigin,
  );
  return exceedsOfflineCatchUpThreshold(awaySec, session.getConfig());
}

function stageBootstrapClaimForEntry(rt: CoordinatorRuntime, params: CityEntryParams): void {
  if (!params.bootstrapClaim) return;
  if (shouldDeferBootstrapClaim(rt, params)) {
    rt.deferredBootstrapClaim = params.bootstrapClaim;
    return;
  }
  rt.deferredBootstrapClaim = null;
  rt.returnController.receiveBootstrapClaim(params.bootstrapClaim);
}

async function handleCityEntryInRuntime(
  rt: CoordinatorRuntime,
  params: CityEntryParams,
): Promise<void> {
  if (rt.disposed) return;
  if (AWAY_ENTRY_REASONS.has(params.reason)) rt.hadLongHideOrEnter = true;
  stageBootstrapClaimForEntry(rt, params);
  if (rt.options.getIsOnline()) void rt.returnController.flushPendingCollectReports();
  if (params.deferForBaseline || rt.catchUpRunner.isRunning()) return;
  await advanceOnCityEntry(rt, params);
}

function finishOfflineSettlementWindow(rt: CoordinatorRuntime, serverTime: number): void {
  rt.awaitingOfflineSettlement = false;
  rt.options.session.setOfflinePopXpHourCap(null);
  rt.options.session.setBankruptcyCheckSuspended(false);
  rt.options.session.evaluateBankruptcyNow(serverTime);
}

function handleSyncResultInRuntime(
  rt: CoordinatorRuntime,
  result: CitySyncResult,
  newlyAppliedCredits: readonly PendingCredit[],
): void {
  if (rt.disposed) return;
  alignSessionMoneyAndXpOnSync(rt.options, result, newlyAppliedCredits);

  if (result.offlineClaim) {
    rt.deferredBootstrapClaim = null;
    finishOfflineSettlementWindow(rt, result.serverTime);
    const titleKind: OfflineCardTitleKind = rt.hadLongHideOrEnter ? 'away' : 'network_recovered';
    rt.returnController.receiveSyncClaim(result.offlineClaim, titleKind);
    rt.hadLongHideOrEnter = false;
    return;
  }
  flushDeferredBootstrapClaimIfAny(rt);
  if (rt.awaitingOfflineSettlement && !rt.catchUpRunner.isRunning()) {
    finishOfflineSettlementWindow(rt, result.serverTime);
    rt.returnController.flushHighlightsIfNoCard();
  }
  rt.hadLongHideOrEnter = false;
}

function handleCatchUpCompleted(rt: CoordinatorRuntime, outcome: OfflineCatchUpOutcome): void {
  if (rt.disposed) return;
  const { options, returnController } = rt;
  persistLocalSaveAfterCatchUp(options);
  const committedBaseline = options.syncController.commitPendingBaselineRebuild({
    xpDelta: outcome.offlinePopulationXp,
  });
  enqueueCatchUpOutcomeToSync(options, outcome, { skipXpAccrual: committedBaseline });
  returnController.setHighlightBuildingIds(outcome.highlightBuildingIds);
  options.syncController.setSyncPaused(false);
  if (options.getIsOnline()) {
    void options.syncController.syncNow(undefined, { gatherForOfflineGap: true });
  } else {
    options.onCatchUpCompletedOffline?.();
  }
}

function buildCoordinatorRuntime(options: CityOfflineCoordinatorOptions): CoordinatorRuntime {
  const returnController = createOfflineReturnController({
    cityId: options.city.cityId,
    client: options.client,
    storage: options.storage,
    adController: options.adController,
    notifySubscribe: options.notifySubscribe,
    config: options.session.getConfig(),
    getIsOnline: options.getIsOnline,
    getCityLevel: () => options.session.getState().level,
    getLogicalMoney: () => options.syncController.getStatus().money,
    getFrozenDisplayMoney: () => options.syncController.getFrozenDisplayMoney(),
    freezeDisplayMoney: (money) => {
      options.syncController.freezeDisplayMoney(money);
    },
    unfreezeDisplayMoney: () => {
      options.syncController.unfreezeDisplayMoney({ smooth: true });
    },
    onFlashBuildings: (ids) => {
      options.session.triggerStarUpgradeFlashes(ids, options.getServerNowMs());
    },
    onCollected: options.onOfflineClaimCollected,
    onRefreshClaimState: options.onRefreshClaimState,
    onServerError: options.onServerError,
  });

  const rt: CoordinatorRuntime = {
    options,
    catchUpRunner: null as unknown as OfflineCatchUpRunner,
    returnController,
    unsubCatchUp: () => undefined,
    hadLongHideOrEnter: true,
    awaitingOfflineSettlement: false,
    deferredBootstrapClaim: null,
    disposed: false,
  };

  const catchUpRunner = createOfflineCatchUpRunner({
    session: options.session,
    clockOriginMs: options.city.clockOrigin,
    getServerNowMs: options.getServerNowMs,
    perfNow: options.perfNow,
    onCompleted: (outcome) => {
      handleCatchUpCompleted(rt, outcome);
    },
    onError: options.onError,
  });

  (rt as { catchUpRunner: OfflineCatchUpRunner }).catchUpRunner = catchUpRunner;
  (rt as { unsubCatchUp: () => void }).unsubCatchUp = catchUpRunner.store.subscribe((state) => {
    returnController.setCatchUpState(state);
    options.onCatchUpStateChange?.(state);
  });
  return rt;
}

/** 创建单座城市的离线流程协调器。 */
export function createCityOfflineCoordinator(
  options: CityOfflineCoordinatorOptions,
): CityOfflineCoordinator {
  const rt = buildCoordinatorRuntime(options);
  return {
    catchUpRunner: rt.catchUpRunner,
    returnController: rt.returnController,
    isCatchingUp: () => rt.catchUpRunner.isRunning(),
    markLongBackgroundHide() {
      rt.hadLongHideOrEnter = true;
    },
    handleCityEntry: (params) => handleCityEntryInRuntime(rt, params),
    handleSyncResult: (result, newlyApplied) => {
      handleSyncResultInRuntime(rt, result, newlyApplied);
    },
    handleHide() {
      if (rt.catchUpRunner.isRunning()) rt.catchUpRunner.pause();
    },
    handleShowResume() {
      if (rt.catchUpRunner.isRunning()) rt.catchUpRunner.resume();
    },
    stepCatchUpFrame: () => rt.catchUpRunner.stepFrame(),
    clearForSessionExit() {
      rt.deferredBootstrapClaim = null;
      rt.catchUpRunner.cancel();
      options.syncController.setSyncPaused(false);
      options.session.setBankruptcyCheckSuspended(false);
      options.session.setOfflinePopXpHourCap(null);
      rt.returnController.clearForSessionExit();
    },
    dispose() {
      rt.disposed = true;
      rt.unsubCatchUp();
      rt.catchUpRunner.cancel();
      rt.returnController.dispose();
    },
  };
}

/** 切后台耗时是否超过离线门槛（用来区分 B2/B2b 与 B2e）。 */
export function isBackgroundHidePastOfflineThreshold(
  awayMs: number,
  config = BALANCE_CONFIG_V1,
): boolean {
  return Math.floor(Math.max(0, awayMs) / 1_000) > config.time.offlineThresholdHumanSec;
}
