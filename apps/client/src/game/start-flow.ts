import {
  type ActiveCityBootstrap,
  type CitySyncResult,
  type EndedCitySummary,
  type EnterResult,
  type FriendRelationStatus,
  inviteCodeSchema,
  type MailItem,
  type MaintenanceStatus,
  type OfflineClaimSummary,
  type PendingCredit,
  RANDOM_CITY_NAMES,
  type RegionResultSummary,
  REQUIRED_PRIVACY_VERSION,
  type SlotPreviewResult,
} from '@city-link/protocol';
import {
  areTaxRatesUniform,
  BALANCE_CONFIG_V1,
  type CitySaveData,
  CONFIG_VERSION,
  createInitialCitySave,
} from '@city-link/sim';
import { decodeTerrain, type TerrainData } from '@city-link/terrain/codec';
import { type GameClient, type GameClientError, toGameClientError } from '../net/game-client';
import { buildSyncQueueStorageKey, type QueuedSyncBatch } from '../net/sync-queue';
import {
  applyAdCreditsToSession,
  applyConstructionSpeedupToSession,
  applyCreditsXpOnly,
} from './ad-effects';
import { type BorderController, createBorderController } from './border-controller';
import { type CitySimSession, createCitySimSession } from './city-sim-bridge';
import { createEconomyController, type EconomyController } from './economy-controller';
import type { FirstTaxAnalyticsData, FirstTaxEnvVersion } from './first-tax-reporter';
import {
  createLevelController,
  type LevelController,
  type RequestLevelUpSuccess,
} from './level-controller';
import { createMailController, type MailController } from './mail-controller';
import type { MyCityController } from './my-city-controller';
import {
  loadNeighborsForCity,
  type NeighborMapEntry,
  updateNeighborFriendStatus,
} from './neighbor-loader';
import {
  createNotifySubscribeController,
  type NotifySubscribeController,
  type SubscribeMessageRequester,
} from './notify-subscribe';
import { computeTargetSimTime, type OfflineCatchUpUiState } from './offline-catch-up-runner';
import {
  buildOfflineCollectedStorageKey,
  type OfflineReturnController,
} from './offline-return-controller';
import type { OnboardingController } from './onboarding-controller';
import {
  type AdSpeedupAppliedEvent,
  createRewardedAdController,
  type RewardedAdController,
  type RewardedVideoAdPort,
} from './rewarded-ad-controller';
import {
  buildLocalSaveMetaKey,
  buildLocalSaveSlotKey,
  createSaveManager,
  type SaveBinaryStorage,
  type SaveCloudStorage,
} from './save-manager';
import {
  createSocialMapController,
  type SocialInviteShareOptions,
  type SocialInviteShareResult,
  type SocialMapController,
} from './social-map-controller';
import {
  createStartFlowMyCityCoordinator,
  type EndedCityTransitionMedia,
  type StartFlowMyCityCoordinator,
} from './start-flow-my-city';
import {
  type CityOfflineCoordinator,
  createCityOfflineCoordinator,
  isBackgroundHidePastOfflineThreshold,
} from './start-flow-offline';
import {
  createStartFlowOnboardingCoordinator,
  type StartFlowOnboardingCoordinator,
} from './start-flow-onboarding';
import {
  buildInviteOutcomeNotice,
  buildNamingState,
  type CityScreenState,
  clearLocalCityCache,
  computeCityMoney,
  computeHoldRemainingSec,
  computeProtectionDaysLeft,
  computeXpForNextLevel,
  type ConnectionStatus,
  formatMaintenanceMessage,
  type InviteNotice,
  makeLoadingState,
  mapErrorToLoadingState,
  type PreviewScreenState,
  type PrivacyAuthorizationHandle,
  type PrivacyAuthorizationInput,
  type PrivacyDocumentKind,
  readLocalCityCache,
  readStoredPrivacyVersion,
  resolveCityDisplayName,
  type StartFlowState,
  type StartFlowStorage,
  type UpdateOverlayMode,
  type UpdateReason,
  writeLocalCityCache,
  writeStoredPrivacyVersion,
} from './start-flow-types';
import { createStore, type Store } from './store';
import {
  createSyncController,
  type SyncController,
  type SyncStatusSnapshot,
} from './sync-controller';
import { isAllZeroOfflineClaimSummary } from './sync-offline-settle';
import {
  extractFreightBorderPortsFromPairs,
  extractMatchedThroughRoutePorts,
} from './trade-controller';

export * from './start-flow-types';

export interface StartFlowDependencies {
  client: GameClient;
  storage: StartFlowStorage;
  binaryStorage?: SaveBinaryStorage;
  cloudStorage?: SaveCloudStorage;
  adPort?: RewardedVideoAdPort;
  requestSubscribeMessage?: SubscribeMessageRequester;
  getLaunchInviteCode?: () => string | null;
  onReceiveInviteCode?: (listener: (code: string) => void) => () => void;
  shareInviteCard?: (options: SocialInviteShareOptions) => Promise<SocialInviteShareResult>;
  downloadTempFile?: (urlOrFileId: string) => Promise<Uint8Array>;
  getAppEnvVersion?: () => FirstTaxEnvVersion;
  reportAnalyticsEvent?: (eventName: string, data: FirstTaxAnalyticsData) => void;
  applyAppUpdate?: () => void;
  now?: () => number;
  monotonicNow?: () => number;
  perfNow?: () => number;
  onOfflineCatchUpError?: (entry: {
    readonly event: 'offline_catch_up_failed';
    readonly message: string;
  }) => void;
  randomIndex?: (length: number) => number;
  scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  cancelTimeout?: (handle: unknown) => void;
}

export interface StartFlowController {
  readonly store: Store<StartFlowState>;
  start(): Promise<void>;
  retry(): Promise<void>;
  agree(): Promise<void>;
  decline(): void;
  reopen(): void;
  openDocument(doc: PrivacyDocumentKind): void;
  closeDocument(): void;
  selectOffer(slotId: string): Promise<void>;
  rerollSlot(): Promise<void>;
  confirmSlot(): void;
  retryTerrain(): Promise<void>;
  refreshCountdown(): void;
  returnToEndedCity(): void;
  setInputText(text: string): void;
  rollRandomName(): void;
  backToPreview(): void;
  submitName(): Promise<void>;
  handleHide(): void;
  handleShow(): Promise<void>;
  handleNetworkOnline(): Promise<void>;
  verifySession(): Promise<void>;
  takeoverHere(): Promise<void>;
  startNewCity(): Promise<void>;
  handleNeedPrivacyAuthorization(input: PrivacyAuthorizationInput): void;
  handleAppUpdateReady(): void;
  dismissUpdateOverlay(): void;
  applyAppUpdate(): void;
  dismissInviteNotice(): void;
  dismissReplacedTakenNotice(): void;
  handleReceiveInviteCode(code: string): Promise<void>;
  updateNeighborFriendStatus(
    targetPlayerId: string,
    friendStatus: FriendRelationStatus,
    cooldownDaysLeft?: number,
  ): void;
  tick(nowMs: number): void;
  requestNeighbors(): Promise<void>;
  getSyncController(): SyncController | null;
  getCitySimSession(): CitySimSession | null;
  getEconomyController(): EconomyController | null;
  getLevelController(): LevelController | null;
  getMailController(): MailController | null;
  getBorderController(): BorderController | null;
  getNotifySubscribeController(): NotifySubscribeController;
  getRewardedAdController(): RewardedAdController;
  getOfflineReturnController(): OfflineReturnController | null;
  getOnboardingController(): OnboardingController | null;
  getMyCityController(): MyCityController;
  getSocialMapController(): SocialMapController;
  setUiOfflineCardGate(patch: {
    readonly hasBlockingUiOverlay?: boolean;
    readonly isDrawingOnMap?: boolean;
  }): void;
  dispose(): void;
}

interface PreviewLoadOptions {
  forcePreviousSlotTaken?: boolean;
  canReturnToEnded?: boolean;
}

interface ActiveCitySession {
  readonly cityId: string;
  readonly session: CitySimSession;
  readonly economy: EconomyController;
  readonly level: LevelController;
  readonly mail: MailController;
  readonly border: BorderController;
  readonly offline: CityOfflineCoordinator;
  readonly appliedCreditXpSeqs: Set<number>;
  readonly unsubMail: () => void;
  readonly unsubOfflineReturn: () => void;
}

interface PendingRegionResultEntry {
  readonly regionResult: RegionResultSummary;
  readonly serverTime: number;
}

interface FlowRuntime {
  readonly client: GameClient;
  readonly storage: StartFlowStorage;
  readonly binaryStorage?: SaveBinaryStorage;
  readonly cloudStorage?: SaveCloudStorage;
  readonly getLaunchInviteCode?: () => string | null;
  readonly applyAppUpdate?: () => void;
  readonly store: Store<StartFlowState>;
  readonly now: () => number;
  readonly monotonicNow: () => number;
  readonly perfNow?: () => number;
  readonly onOfflineCatchUpError?: (entry: {
    readonly event: 'offline_catch_up_failed';
    readonly message: string;
  }) => void;
  readonly randomIndex?: (length: number) => number;
  readonly scheduleTimeout?: (fn: () => void, ms: number) => unknown;
  readonly cancelTimeout?: (handle: unknown) => void;
  readonly notifySubscribe: NotifySubscribeController;
  readonly adController: RewardedAdController;
  readonly myCity: StartFlowMyCityCoordinator;
  readonly socialMap: SocialMapController;
  readonly onboarding: StartFlowOnboardingCoordinator;
  lastEnter: EnterResult | null;
  lastPreview: PreviewScreenState | null;
  lastEndedCity: EndedCitySummary | null;
  lastCity: ActiveCityBootstrap | null;
  privacyReturnState: StartFlowState | null;
  cachedTerrain: { cacheKey: string; data: TerrainData } | null;
  serverTimeOffsetMs: number;
  hiddenAtMonoMs: number | null;
  terrainLoadToken: number;
  neighborLoadToken: number;
  selectToken: number;
  verifyToken: number;
  verifyingSession: boolean;
  reconnectingOffline: boolean;
  rerollingSlot: boolean;
  randomCursor: number;
  pendingPrivacyResolvers: ((agreed: boolean) => void)[];
  updateOverlay: UpdateOverlayMode;
  updateReason?: UpdateReason;
  launchInviteCodeConsumed: boolean;
  pendingInviteCode: string | null;
  inviteNotice: InviteNotice | null;
  unsubReceiveInvite: (() => void) | null;
  hotInviteGen: number;
  inFlightHotInviteCode: string | null;
  lastConsumedInviteCode: string | null;
  disposed: boolean;
  syncController: SyncController | null;
  unsubSync: (() => void) | null;
  activeCitySession: ActiveCitySession | null;
  pendingBaselineSave: { cityId: string; save: CitySaveData } | null;
  pendingBootstrapClaim: { readonly cityId: string; readonly claim: OfflineClaimSummary } | null;
  pendingEntryReason: 'cold_start' | 'takeover' | null;
  pendingReconnectAfterCatchUp: boolean;
  enteringOnlineCityId: string | null;
  uiOfflineCardGate: { hasBlockingUiOverlay: boolean; isDrawingOnMap: boolean };
  pendingRegionResults: Map<string, Map<number, PendingRegionResultEntry>>;
  enteredOfflineFromCache: boolean;
  cachedPlayerId: string | null | undefined;
}

function serverNow(rt: FlowRuntime): number {
  return rt.now() + rt.serverTimeOffsetMs;
}

function resolvePlayerId(rt: FlowRuntime): string | null {
  if (rt.lastEnter?.playerId) {
    rt.cachedPlayerId = rt.lastEnter.playerId;
    return rt.cachedPlayerId;
  }
  if (rt.cachedPlayerId === undefined) {
    rt.cachedPlayerId = readLocalCityCache(rt.storage)?.playerId ?? null;
  }
  return rt.cachedPlayerId;
}

function attachUpdateOverlay<T extends StartFlowState>(rt: FlowRuntime, state: T): T {
  const deferOptional =
    rt.updateOverlay === 'optional' &&
    (state.screen === 'privacy' || rt.pendingPrivacyResolvers.length > 0);
  const effectiveOverlay: UpdateOverlayMode = deferOptional ? 'none' : rt.updateOverlay;
  return {
    ...state,
    updateOverlay: effectiveOverlay,
    ...(effectiveOverlay !== 'none' && rt.updateReason ? { updateReason: rt.updateReason } : {}),
    ...(rt.inviteNotice !== null ? { inviteNotice: rt.inviteNotice } : { inviteNotice: null }),
  };
}

function disposeActiveCitySession(rt: FlowRuntime): void {
  if (!rt.activeCitySession) return;
  rt.onboarding.detachCity();
  rt.activeCitySession.unsubOfflineReturn();
  rt.activeCitySession.unsubMail();
  rt.activeCitySession.offline.dispose();
  rt.activeCitySession.level.dispose();
  rt.activeCitySession.mail.dispose();
  rt.activeCitySession.border.dispose();
  rt.activeCitySession = null;
}

function disposeSyncController(rt: FlowRuntime): void {
  rt.unsubSync?.();
  rt.unsubSync = null;
  disposeActiveCitySession(rt);
  rt.syncController?.dispose();
  rt.syncController = null;
  rt.pendingBaselineSave = null;
  rt.pendingBootstrapClaim = null;
  rt.pendingEntryReason = null;
  rt.pendingReconnectAfterCatchUp = false;
  rt.enteringOnlineCityId = null;
  rt.pendingRegionResults.clear();
  rt.enteredOfflineFromCache = false;
}

function syncOfflineCardGate(rt: FlowRuntime, state: StartFlowState): void {
  const controller = rt.activeCitySession?.offline.returnController;
  if (!controller) return;
  controller.setGateState({
    privacyActive: state.screen === 'privacy',
    updateOverlayActive: (state.updateOverlay ?? 'none') !== 'none',
    cityEndedActive: state.screen === 'city_ended',
    hasBlockingUiOverlay: rt.uiOfflineCardGate.hasBlockingUiOverlay,
    isDrawingOnMap: rt.uiOfflineCardGate.isDrawingOnMap,
  });
}

function applyMailCreditViaSync(
  syncController: SyncController,
  session: CitySimSession,
  credit: PendingCredit,
  currentCityId: string,
): number {
  if (credit.cityId !== undefined && credit.cityId !== currentCityId) {
    return 0;
  }
  const added = syncController.applyExternalCredit(credit, true);
  if (added > 0) {
    const snap = syncController.getStatus();
    const state = session.getState();
    state.creditsApplied = Math.max(state.creditsApplied, snap.creditsApplied);
    if (state.money !== snap.money) {
      session.setMoney(snap.money);
    }
  }
  return added;
}

function handleLevelUpFromController(
  rt: FlowRuntime,
  cityId: string,
  outcome: RequestLevelUpSuccess,
): void {
  const cur = rt.store.get();
  if (cur.screen === 'city' && cur.city.cityId === cityId) {
    const nextCity: ActiveCityBootstrap = {
      ...cur.city,
      level: outcome.level,
      xp: outcome.xp,
      xpTotal: outcome.xpTotal,
      mailVersion: outcome.mailVersion,
    };
    rt.lastCity = nextCity;
    rt.store.set({
      ...cur,
      city: nextCity,
      xpForNextLevel: computeXpForNextLevel(outcome.level),
    });
  }
  if (rt.activeCitySession?.cityId === cityId) {
    void rt.activeCitySession.mail.observeMailVersion(outcome.mailVersion);
  }
}

function isCityOnline(rt: FlowRuntime, cityId: string): boolean {
  const cur = rt.store.get();
  if (cur.screen === 'city') {
    return cur.city.cityId === cityId && !cur.offline && cur.sessionId !== null;
  }
  return rt.enteringOnlineCityId === cityId;
}

function pickEconomySyncMeta(src: {
  readonly level?: number;
  readonly xp?: number;
  readonly xpTotal?: number;
  readonly taxByClass?: ActiveCityBootstrap['taxByClass'];
  readonly bankruptSince?: number | null;
  readonly bankruptDeadline?: number | null;
  readonly bankruptOnlineLeftSec?: number | null;
}) {
  return {
    ...(src.level !== undefined ? { level: src.level } : {}),
    ...(src.xp !== undefined ? { xp: src.xp } : {}),
    ...(src.xpTotal !== undefined ? { xpTotal: src.xpTotal } : {}),
    ...(src.taxByClass !== undefined ? { taxByClass: src.taxByClass } : {}),
    ...(src.bankruptSince !== undefined ? { bankruptSince: src.bankruptSince } : {}),
    ...(src.bankruptDeadline !== undefined ? { bankruptDeadline: src.bankruptDeadline } : {}),
    ...(src.bankruptOnlineLeftSec !== undefined
      ? { bankruptOnlineLeftSec: src.bankruptOnlineLeftSec }
      : {}),
  };
}

function handleCityControllerServerError(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  error: GameClientError,
): void {
  if (rt.activeCitySession?.cityId !== city.cityId) return;
  const activeCity = rt.lastCity?.cityId === city.cityId ? rt.lastCity : city;
  handleCityFatalOrMaintenanceError(rt, activeCity, error);
}

function attachCityMailController(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession,
): { readonly mail: MailController; readonly unsubMail: () => void } {
  const syncController = rt.syncController;
  const mail = createMailController({
    session,
    client: rt.client,
    cityId: city.cityId,
    initialMailVersion: city.mailVersion,
    saveManager: syncController?.saveManager,
    now: () => serverNow(rt),
    getIsOnline: () => isCityOnline(rt, city.cityId),
    onLevelRewardClaimed: (outcome) => {
      void rt.notifySubscribe.triggerSubscribe('claim_level_reward');
      const level = outcome.mail.payload.level;
      rt.onboarding.observeLevelRewardClaimed(typeof level === 'number' ? level : undefined);
    },
    onServerError: (error) => {
      handleCityControllerServerError(rt, city, error);
    },
    ...(syncController
      ? {
          applyCredit: (credit: PendingCredit) =>
            applyMailCreditViaSync(syncController, session, credit, city.cityId),
        }
      : {}),
  });
  const unsubMail = mail.store.subscribe((vm) => {
    const cur = rt.store.get();
    if (cur.screen === 'city' && cur.city.cityId === city.cityId) {
      if (cur.pendingMailCount !== vm.pendingCount) {
        rt.store.set({ ...cur, pendingMailCount: vm.pendingCount });
      }
    }
  });
  return { mail, unsubMail };
}

function attachCityLevelController(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession,
  coastal: boolean,
): LevelController {
  return createLevelController({
    session,
    client: rt.client,
    saveManager: rt.syncController?.saveManager,
    now: () => serverNow(rt),
    getContext: () => {
      const cur = rt.store.get();
      const sessionId =
        cur.screen === 'city' && cur.city.cityId === city.cityId ? cur.sessionId : null;
      return {
        cityId: city.cityId,
        sessionId,
        isOnline: isCityOnline(rt, city.cityId),
        coastal,
      };
    },
    onLevelUpSuccess: (outcome) => {
      handleLevelUpFromController(rt, city.cityId, outcome);
    },
    onServerError: (error) => {
      handleCityControllerServerError(rt, city, error);
    },
  });
}

function applyCatchUpStateToCityScreen(
  rt: FlowRuntime,
  cityId: string,
  catchUpState: OfflineCatchUpUiState,
): void {
  const cur = rt.store.get();
  if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
  rt.store.set({
    ...cur,
    offlineCatchUp: catchUpState,
    cityInteractionLocked: catchUpState.active,
  });
}

function applySyncedXpToCityScreen(
  rt: FlowRuntime,
  cityId: string,
  xp: number,
  xpTotal: number,
): void {
  const cur = rt.store.get();
  if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
  const nextCity: ActiveCityBootstrap = { ...cur.city, xp, xpTotal };
  rt.lastCity = nextCity;
  rt.store.set({ ...cur, city: nextCity });
}

function attachCityOfflineCoordinator(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession,
  appliedCreditXpSeqs: Set<number>,
): CityOfflineCoordinator {
  const syncController = rt.syncController;
  if (!syncController) {
    throw new Error('创建离线协调器前必须先挂载同步控制器');
  }
  return createCityOfflineCoordinator({
    city,
    session,
    syncController,
    client: rt.client,
    storage: rt.storage,
    adController: rt.adController,
    notifySubscribe: rt.notifySubscribe,
    appliedCreditXpSeqs,
    getServerNowMs: () => serverNow(rt),
    getIsOnline: () => isCityOnline(rt, city.cityId),
    perfNow: rt.perfNow,
    onCatchUpStateChange: (state) => {
      applyCatchUpStateToCityScreen(rt, city.cityId, state);
    },
    onCatchUpCompletedOffline: () => {
      if (!rt.pendingReconnectAfterCatchUp) return;
      rt.pendingReconnectAfterCatchUp = false;
      const latest = rt.store.get();
      if (
        latest.screen === 'city' &&
        latest.city.cityId === city.cityId &&
        latest.sessionId === null
      ) {
        void reconnectOfflineCity(rt);
      }
    },
    onXpMetaSynced: (xp, xpTotal) => {
      applySyncedXpToCityScreen(rt, city.cityId, xp, xpTotal);
    },
    onOfflineClaimCollected: (claim) => {
      rt.onboarding.observeOfflineClaimCollected(claim);
    },
    onRefreshClaimState: () => {
      void runVerifySession(rt);
    },
    onServerError: (error) => {
      handleCityControllerServerError(rt, city, error);
    },
    onError: rt.onOfflineCatchUpError,
  });
}

function attachCityBorderController(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  session: CitySimSession,
): BorderController {
  return createBorderController({
    cityId: city.cityId,
    session,
    client: rt.client,
    syncExecutor: rt.syncController ?? undefined,
    storage: rt.storage,
    getPlayerId: () => resolvePlayerId(rt),
    getIsOnline: () => isCityOnline(rt, city.cityId),
    initialPortsVersion: city.portsVersion,
    initialRunningPort: city.runningPort,
    saveManager: rt.syncController?.saveManager,
    onCompleteConnectGuide: () => rt.onboarding.completeConnectGuideToServer(),
    now: () => serverNow(rt),
    onServerError: (error) => {
      handleCityControllerServerError(rt, city, error);
    },
  });
}

function createActiveCitySession(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  terrain: TerrainData,
  session: CitySimSession,
  coastal: boolean,
): ActiveCitySession {
  const syncController = rt.syncController;
  const saveManager = syncController?.saveManager;
  const border = attachCityBorderController(rt, city, session);
  const economy = createEconomyController({
    session,
    syncController: syncController ?? undefined,
    saveManager,
    getBorderPorts: () => extractFreightBorderPortsFromPairs(border.store.get().pairs),
    getFrozenDisplayMoney: () => rt.syncController?.getFrozenDisplayMoney() ?? null,
    now: () => serverNow(rt),
  });
  const level = attachCityLevelController(rt, city, session, coastal);
  const { mail, unsubMail } = attachCityMailController(rt, city, session);
  const appliedCreditXpSeqs = new Set<number>();
  const offline = attachCityOfflineCoordinator(rt, city, session, appliedCreditXpSeqs);
  const unsubOfflineReturn = offline.returnController.store.subscribe(() => {
    rt.myCity.refreshCityProfileAndS2();
  });
  rt.onboarding.attachCity({
    city,
    terrain,
    session,
    mail,
    saveManager,
    isOnline: isCityOnline(rt, city.cityId),
  });
  return {
    cityId: city.cityId,
    session,
    economy,
    level,
    mail,
    border,
    offline,
    appliedCreditXpSeqs,
    unsubMail,
    unsubOfflineReturn,
  };
}

function resolveInitialSaveForCity(
  rt: FlowRuntime,
  cityId: string,
): { readonly save: CitySaveData | undefined; readonly fromPendingBaseline: boolean } {
  if (rt.pendingBaselineSave?.cityId === cityId) {
    const { save } = rt.pendingBaselineSave;
    rt.pendingBaselineSave = null;
    return { save, fromPendingBaseline: true };
  }
  return { save: rt.syncController?.saveManager.loadLocal()?.data, fromPendingBaseline: false };
}

function observeInitialCityVersions(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  active: ActiveCitySession,
): void {
  if (!isCityOnline(rt, city.cityId)) return;
  const mailVersion = city.mailVersion ?? 0;
  if (mailVersion > 0) {
    void active.mail.observeMailVersion(mailVersion);
  }
  const portsVersion = city.portsVersion ?? 0;
  if (portsVersion > 0 || city.runningPort != null) {
    void active.border.observePortsVersion(portsVersion);
  }
}

function isV6EconomySave(save: CitySaveData | undefined): save is CitySaveData {
  return (
    save !== undefined && (save.header.schemaVersion >= 6 || save.economyProgress !== undefined)
  );
}

function seedInitialCreditXpState(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  initialSave: CitySaveData | undefined,
  active: ActiveCitySession,
): void {
  const savedSeq = initialSave?.header.creditsApplied ?? city.creditsApplied;
  const unappliedForXp: PendingCredit[] = [];
  for (const credit of city.pendingCredits) {
    if (credit.seq <= savedSeq) {
      active.appliedCreditXpSeqs.add(credit.seq);
    } else {
      unappliedForXp.push(credit);
    }
  }
  if (unappliedForXp.length > 0 && rt.syncController) {
    applyCreditsXpOnly({
      credits: unappliedForXp,
      cityId: city.cityId,
      session: active.session,
      syncController: rt.syncController,
      appliedXpSeqs: active.appliedCreditXpSeqs,
      nowMs: serverNow(rt),
    });
  }
}

function triggerInitialCityOfflineEntry(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  active: ActiveCitySession,
  fromPendingBaseline: boolean,
): void {
  const bootstrapClaim =
    rt.pendingBootstrapClaim?.cityId === city.cityId ? rt.pendingBootstrapClaim.claim : undefined;
  if (bootstrapClaim) rt.pendingBootstrapClaim = null;
  const reason = fromPendingBaseline ? 'baseline_loaded' : (rt.pendingEntryReason ?? 'cold_start');
  rt.pendingEntryReason = null;
  syncOfflineCardGate(rt, rt.store.get());
  const deferForBaseline =
    !fromPendingBaseline && Boolean(city.saveFile && city.needsBaselineRebuild);
  void active.offline.handleCityEntry({ reason, bootstrapClaim, deferForBaseline });
}

function buildCitySimInitialOptions(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  initialSave: CitySaveData | undefined,
  useLocalSaveState: boolean,
  syncSnap: SyncStatusSnapshot | undefined,
) {
  return {
    initialSave,
    ...(!initialSave
      ? { initialSimTime: computeTargetSimTime(serverNow(rt), city.clockOrigin) }
      : {}),
    ...(useLocalSaveState
      ? { level: city.level }
      : {
          money: syncSnap?.money ?? computeCityMoney(city),
          ...pickEconomySyncMeta(city),
        }),
  };
}

function ensureCitySimSession(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  terrain: TerrainData,
): CitySimSession {
  if (rt.activeCitySession?.cityId === city.cityId) {
    return rt.activeCitySession.session;
  }
  disposeActiveCitySession(rt);
  const { save: initialSave, fromPendingBaseline } = resolveInitialSaveForCity(rt, city.cityId);
  const syncSnap = rt.syncController?.getStatus();
  const useLocalSaveState = rt.enteredOfflineFromCache && isV6EconomySave(initialSave);
  const coastal = terrain.header.flags.coastal;
  const session = createCitySimSession({
    terrain,
    climate: city.climate,
    coastal,
    ...buildCitySimInitialOptions(rt, city, initialSave, useLocalSaveState, syncSnap),
    clockOriginMs: city.clockOrigin,
    getMatchedBorderPorts: () =>
      rt.activeCitySession?.cityId === city.cityId
        ? extractMatchedThroughRoutePorts(rt.activeCitySession.border.getViewModel().pairs)
        : [],
    onLocalMailsChanged: () => {
      if (rt.activeCitySession?.cityId === city.cityId) {
        rt.activeCitySession.mail.syncLocalState();
      }
    },
  });
  if (!useLocalSaveState && syncSnap) {
    session.getState().creditsApplied = syncSnap.creditsApplied;
  }
  const active = createActiveCitySession(rt, city, terrain, session, coastal);
  rt.activeCitySession = active;
  rt.myCity.resetGameDayTracking(city.cityId, session.getState().simTime);
  seedInitialCreditXpState(rt, city, initialSave, active);
  flushPendingRegionResults(rt, active);
  observeInitialCityVersions(rt, city, active);
  triggerInitialCityOfflineEntry(rt, city, active, fromPendingBaseline);
  return session;
}

function buildFallbackCitySave(
  city: ActiveCityBootstrap,
  fallbackMoney: number,
  snap?: SyncStatusSnapshot,
): CitySaveData {
  return createInitialCitySave({
    configVersion: CONFIG_VERSION,
    saveSeq: snap?.syncSeq ?? city.syncSeq,
    money: snap?.money ?? fallbackMoney,
    creditsApplied: snap?.creditsApplied ?? computeInitialCreditsApplied(city),
  });
}

function resolveCurrentCitySaveData(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  fallbackMoney: number,
): CitySaveData {
  const snap = rt.syncController?.getStatus();
  if (rt.activeCitySession?.cityId === city.cityId) {
    if (snap) rt.activeCitySession.session.getState().creditsApplied = snap.creditsApplied;
    return rt.activeCitySession.session.exportSave(snap?.syncSeq ?? city.syncSeq);
  }
  const local = rt.syncController?.saveManager.loadLocal();
  return local ? local.data : buildFallbackCitySave(city, fallbackMoney, snap);
}

function consumePendingBootstrapClaim(
  rt: FlowRuntime,
  cityId: string,
): OfflineClaimSummary | undefined {
  if (rt.pendingBootstrapClaim?.cityId !== cityId) return undefined;
  const { claim } = rt.pendingBootstrapClaim;
  rt.pendingBootstrapClaim = null;
  return claim;
}

function handleBaselineSaveLoaded(rt: FlowRuntime, cityId: string, save: CitySaveData): void {
  const active = rt.activeCitySession?.cityId === cityId ? rt.activeCitySession : null;
  if (!active) {
    rt.pendingBaselineSave = { cityId, save };
    rt.syncController?.setSyncPaused(true);
    return;
  }
  const snap = rt.syncController?.getStatus();
  const cityMeta = rt.lastCity?.cityId === cityId ? pickEconomySyncMeta(rt.lastCity) : {};
  active.session.loadSave(save, {
    ...cityMeta,
    ...(snap ? { money: snap.money, creditsApplied: snap.creditsApplied } : {}),
  });
  active.mail.syncLocalState();
  rt.onboarding.getOnboardingController()?.reconcile();
  void active.offline.handleCityEntry({
    reason: 'baseline_loaded',
    bootstrapClaim: consumePendingBootstrapClaim(rt, cityId),
  });
}

function refreshOverlayState(rt: FlowRuntime, notifySync?: () => void): void {
  const before = rt.store.get();
  notifySync?.();
  if (rt.store.get() === before) {
    rt.store.set(before);
  }
  rt.myCity.refreshCityProfileAndS2();
}

function triggerRequiredUpdate(
  rt: FlowRuntime,
  reason: 'client_outdated' | 'config_outdated',
): void {
  rt.updateOverlay = 'required';
  rt.updateReason = reason;
  refreshOverlayState(rt, () => {
    rt.syncController?.setUpdateRequired(reason);
  });
}

function setLoadingFromError(rt: FlowRuntime, error: GameClientError): void {
  if (error.code === 'CLIENT_OUTDATED' || error.code === 'CONFIG_OUTDATED') {
    rt.updateOverlay = 'required';
    rt.updateReason = error.code === 'CLIENT_OUTDATED' ? 'client_outdated' : 'config_outdated';
  }
  rt.store.set(mapErrorToLoadingState(error));
}

function enterAccountRestrictedState(rt: FlowRuntime): void {
  rt.adController.abortInFlight();
  invalidateHotInvite(rt);
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  rt.store.set(makeLoadingState('account_restricted', 0, '当前账号状态受限，无法进入游戏'));
}

function enterSessionConflictState(rt: FlowRuntime, cityId: string, cityName: string): void {
  rt.adController.abortInFlight();
  rt.activeCitySession?.offline.clearForSessionExit();
  invalidateHotInvite(rt);
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  rt.store.set({
    screen: 'session_conflict',
    cityId,
    cityName,
    takingOver: false,
    errorText: null,
  });
}

function invalidateVerifySession(rt: FlowRuntime): void {
  rt.verifyToken += 1;
  rt.verifyingSession = false;
  rt.reconnectingOffline = false;
}

function invalidateHotInvite(rt: FlowRuntime, clearConsumed = false): void {
  rt.hotInviteGen += 1;
  rt.inFlightHotInviteCode = null;
  if (clearConsumed) {
    rt.lastConsumedInviteCode = null;
  }
}

function resetNeighborLoading(rt: FlowRuntime): void {
  rt.neighborLoadToken += 1;
}

function clearEndedCityLocalArtifacts(rt: FlowRuntime, cityId: string): void {
  rt.cachedPlayerId = null;
  clearLocalCityCache(rt.storage);
  if (!cityId) return;
  rt.storage.remove(buildSyncQueueStorageKey(cityId));
  rt.storage.remove(buildOfflineCollectedStorageKey(cityId));
  rt.storage.remove(buildLocalSaveMetaKey(cityId));
  rt.binaryStorage?.removeLocalBytes(buildLocalSaveSlotKey(cityId, 'a'));
  rt.binaryStorage?.removeLocalBytes(buildLocalSaveSlotKey(cityId, 'b'));
}

function enterEndedCityState(
  rt: FlowRuntime,
  endedCity: EndedCitySummary,
  media?: EndedCityTransitionMedia,
): void {
  rt.selectToken += 1;
  rt.myCity.clearDeferredCityEnded();
  rt.adController.notifyCityEnded();
  rt.activeCitySession?.offline.clearForSessionExit();
  invalidateHotInvite(rt);
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  clearEndedCityLocalArtifacts(rt, endedCity.cityId);
  rt.lastConsumedInviteCode = null;
  rt.lastEndedCity = endedCity;
  rt.store.set({
    screen: 'city_ended',
    endedCity,
    visitSnapshot: media?.visitSnapshot ?? null,
    terrain: media?.terrain ?? null,
    ...rt.myCity.getEndedCityProfileFields(),
    isOnline: true,
    loadingNewCity: false,
    errorText: null,
  });
  rt.myCity.loadEndedCityMediaAsync(endedCity, media);
}

function flushPrivacyResolvers(rt: FlowRuntime, agreed: boolean): void {
  const callbacks = rt.pendingPrivacyResolvers.splice(0);
  for (const resolve of callbacks) {
    resolve(agreed);
  }
}

function pickNextRandomCityName(rt: FlowRuntime, currentInput: string): string {
  const trimmed = currentInput.trim();
  const total = RANDOM_CITY_NAMES.length;
  const startIdx = rt.randomIndex ? rt.randomIndex(total) % total : rt.randomCursor % total;

  for (let step = 0; step < total; step += 1) {
    const idx = (startIdx + step) % total;
    const candidate = RANDOM_CITY_NAMES[idx];
    if (candidate !== undefined && candidate !== trimmed) {
      rt.randomCursor = (idx + 1) % total;
      return candidate;
    }
  }
  return RANDOM_CITY_NAMES[0] ?? '青川市';
}

async function downloadAndDecodeTerrain(
  rt: FlowRuntime,
  fileId: string,
  cacheKey: string,
): Promise<TerrainData> {
  if (rt.cachedTerrain?.cacheKey === cacheKey) {
    return rt.cachedTerrain.data;
  }
  const bytes = await rt.client.downloadTerrain(fileId, cacheKey);
  try {
    const decoded = decodeTerrain(bytes);
    rt.cachedTerrain = { cacheKey, data: decoded };
    return decoded;
  } catch (error) {
    rt.client.evictTerrainCache(cacheKey);
    throw error;
  }
}

async function runTerrainLoad(
  rt: FlowRuntime,
  fileId: string,
  cacheKey: string,
  onReady: (terrain: TerrainData) => void,
  onError: () => void,
): Promise<void> {
  const token = ++rt.terrainLoadToken;
  try {
    const terrain = await downloadAndDecodeTerrain(rt, fileId, cacheKey);
    if (rt.terrainLoadToken !== token) return;
    onReady(terrain);
  } catch {
    if (rt.terrainLoadToken !== token) return;
    onError();
  }
}

async function loadPreviewTerrain(
  rt: FlowRuntime,
  slotId: string,
  fileId: string,
  cacheKey: string,
): Promise<void> {
  await runTerrainLoad(
    rt,
    fileId,
    cacheKey,
    (terrain) => {
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.current.slotId !== slotId) return;
      const next: PreviewScreenState = {
        ...cur,
        terrainStatus: 'ready',
        terrain,
        terrainError: null,
      };
      rt.lastPreview = next;
      rt.store.set(next);
    },
    () => {
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.current.slotId !== slotId) return;
      const next: PreviewScreenState = {
        ...cur,
        terrainStatus: 'error',
        terrain: null,
        terrainError: '地形加载失败，请重试',
      };
      rt.lastPreview = next;
      rt.store.set(next);
    },
  );
}

function readCityOfflineScreenPatch(
  rt: FlowRuntime,
  cityId: string,
): Partial<Pick<CityScreenState, 'offlineCatchUp' | 'cityInteractionLocked'>> {
  if (rt.activeCitySession?.cityId !== cityId) return {};
  const snap = rt.activeCitySession.offline.returnController.getSnapshot();
  return {
    offlineCatchUp: snap.catchUp,
    cityInteractionLocked: snap.cityInteractionLocked,
  };
}

function readCitySyncStatusPatch(
  snap: SyncStatusSnapshot,
): Pick<
  CityScreenState,
  | 'money'
  | 'displayMoney'
  | 'logicalMoney'
  | 'displayMoneyFrozen'
  | 'offline'
  | 'connectionStatus'
  | 'maintenanceUntil'
  | 'pendingBatchCount'
  | 'isSyncing'
> {
  return {
    money: snap.displayMoney,
    displayMoney: snap.displayMoney,
    logicalMoney: snap.money,
    displayMoneyFrozen: snap.displayMoneyFrozen,
    offline: snap.connectionStatus !== 'online',
    connectionStatus: snap.connectionStatus,
    maintenanceUntil: snap.maintenanceUntil,
    pendingBatchCount: snap.pendingBatchCount,
    isSyncing: snap.isSyncing,
  };
}

async function loadCityTerrain(
  rt: FlowRuntime,
  cityId: string,
  fileId: string,
  cacheKey: string,
): Promise<void> {
  await runTerrainLoad(
    rt,
    fileId,
    cacheKey,
    (terrain) => {
      const cur = rt.store.get();
      if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
      ensureCitySimSession(rt, cur.city, terrain);
      const latest = rt.store.get();
      if (latest.screen !== 'city' || latest.city.cityId !== cityId) return;
      const syncSnap = rt.syncController?.getStatus();
      rt.store.set({
        ...latest,
        ...(syncSnap ? readCitySyncStatusPatch(syncSnap) : {}),
        ...readCityOfflineScreenPatch(rt, cityId),
        terrainStatus: 'ready',
        terrain,
        terrainError: null,
      });
    },
    () => {
      const cur = rt.store.get();
      if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
      rt.store.set({
        ...cur,
        terrainStatus: 'error',
        terrain: null,
        terrainError: '地形加载失败，请重试',
      });
    },
  );
}

async function enterPreviewFromResult(
  rt: FlowRuntime,
  result: SlotPreviewResult,
  options: PreviewLoadOptions = {},
): Promise<void> {
  rt.adController.updateAdRuntime(result.adRuntime);
  rt.selectToken += 1;
  rt.serverTimeOffsetMs = result.serverTime - rt.now();
  const cachedReady =
    rt.cachedTerrain?.cacheKey === result.current.terrainCacheKey ? rt.cachedTerrain.data : null;

  const previewState: PreviewScreenState = {
    screen: 'preview',
    current: result.current,
    recentOffers: result.recentOffers,
    regionMini: result.regionMini,
    previousSlotTaken: Boolean(options.forcePreviousSlotTaken) || result.previousSlotTaken,
    previousCityName: result.previousCityName,
    terrainStatus: cachedReady ? 'ready' : 'loading',
    terrain: cachedReady,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    canReturnToEnded: options.canReturnToEnded ?? false,
    holdRemainingSec: computeHoldRemainingSec(result.current.heldUntil, serverNow(rt)),
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
  };
  rt.lastPreview = previewState;
  rt.store.set(previewState);

  if (!cachedReady) {
    await loadPreviewTerrain(
      rt,
      result.current.slotId,
      result.current.terrainFileId,
      result.current.terrainCacheKey,
    );
  }
}

function restorePreviewState(rt: FlowRuntime, snapshot: PreviewScreenState): void {
  const cachedReady =
    rt.cachedTerrain?.cacheKey === snapshot.current.terrainCacheKey ? rt.cachedTerrain.data : null;
  const terrain = cachedReady ?? (snapshot.terrainStatus === 'ready' ? snapshot.terrain : null);
  const terrainStatus = terrain ? 'ready' : 'loading';
  const restored: PreviewScreenState = {
    ...snapshot,
    terrainStatus,
    terrain,
    terrainError: null,
    selectError: null,
    selectingSlotId: null,
    holdRemainingSec: computeHoldRemainingSec(snapshot.current.heldUntil, serverNow(rt)),
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
  };
  rt.lastPreview = restored;
  rt.store.set(restored);
  if (terrainStatus !== 'ready') {
    void loadPreviewTerrain(
      rt,
      restored.current.slotId,
      restored.current.terrainFileId,
      restored.current.terrainCacheKey,
    );
  }
}

async function loadPreview(rt: FlowRuntime, options: PreviewLoadOptions = {}): Promise<void> {
  rt.store.set(makeLoadingState('connecting', 70, '正在分配开局位置...'));
  try {
    const result = await rt.client.previewSlot();
    await enterPreviewFromResult(rt, result, options);
  } catch (error) {
    setLoadingFromError(rt, toGameClientError(error));
  }
}

function computeInitialCreditsApplied(city: ActiveCityBootstrap): number {
  let maxSeq = city.creditsApplied;
  for (const credit of city.pendingCredits) {
    if (credit.seq > maxSeq) maxSeq = credit.seq;
  }
  return maxSeq;
}

function notifyMailOnlineIfReconnected(
  rt: FlowRuntime,
  cityId: string,
  wasOnline: boolean,
  status: ConnectionStatus,
): void {
  if (!wasOnline && status === 'online' && rt.activeCitySession?.cityId === cityId) {
    void rt.activeCitySession.mail.notifyOnline();
    void rt.activeCitySession.border.notifyOnline();
  }
}

function applySyncSnapshotToCity(rt: FlowRuntime, cityId: string, snap: SyncStatusSnapshot): void {
  if (snap.updatePrompt === 'required' && snap.updateReason && rt.updateOverlay !== 'required') {
    rt.updateOverlay = 'required';
    rt.updateReason = snap.updateReason;
  }
  const cur = rt.store.get();
  if (cur.screen !== 'city' || cur.city.cityId !== cityId) return;
  const wasOnline = cur.connectionStatus === 'online' && !cur.offline;

  const nextCityState: CityScreenState = {
    ...cur,
    ...readCitySyncStatusPatch(snap),
  };
  if (!wasOnline && snap.connectionStatus === 'online') {
    rt.lastConsumedInviteCode = null;
  }
  rt.store.set(nextCityState);
  rt.onboarding.setOnline(snap.connectionStatus === 'online' && nextCityState.sessionId !== null);
  notifyMailOnlineIfReconnected(rt, cityId, wasOnline, snap.connectionStatus);
}

function createCitySyncCallbacks(rt: FlowRuntime, city: ActiveCityBootstrap) {
  return {
    onSessionExpired: () => {
      enterSessionConflictState(rt, city.cityId, city.name);
    },
    onCityEnded: () => {
      const activeCity = rt.lastCity?.cityId === city.cityId ? rt.lastCity : city;
      rt.myCity.handleMidPlayCityEnded(activeCity);
    },
    onFatalError: (error: GameClientError) => {
      if (error.code === 'ACCOUNT_RESTRICTED') {
        enterAccountRestrictedState(rt);
      }
    },
  };
}

function shouldPreservePendingLocalTax(
  rt: FlowRuntime,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
): boolean {
  if (!(rt.syncController?.hasPendingTaxChange() ?? false)) return false;
  const serverSplitLocked =
    batch.taxByClass !== undefined &&
    result.taxByClass !== undefined &&
    !areTaxRatesUniform(batch.taxByClass) &&
    areTaxRatesUniform(result.taxByClass);
  return !serverSplitLocked;
}

function persistSessionLocalSave(rt: FlowRuntime, active: ActiveCitySession): void {
  if (!rt.syncController) return;
  rt.syncController.saveManager.markDirty();
  try {
    const snap = rt.syncController.getStatus();
    rt.syncController.saveManager.saveLocal(active.session.exportSave(snap.syncSeq));
  } catch {
    // 忽略本地二进制存储写入异常，保留脏标记待下次同步/退后台重试。
  }
}

function bufferPendingRegionResult(
  rt: FlowRuntime,
  cityId: string,
  regionResult: RegionResultSummary,
  serverTime: number,
): void {
  let byDate = rt.pendingRegionResults.get(cityId);
  if (!byDate) {
    byDate = new Map();
    rt.pendingRegionResults.set(cityId, byDate);
  }
  byDate.set(regionResult.gameDate, { regionResult, serverTime });
}

function flushPendingRegionResults(rt: FlowRuntime, active: ActiveCitySession): void {
  const byDate = rt.pendingRegionResults.get(active.cityId);
  if (!byDate || byDate.size === 0) return;
  rt.pendingRegionResults.delete(active.cityId);
  const ordered = [...byDate.values()].sort(
    (a, b) => a.regionResult.gameDate - b.regionResult.gameDate,
  );
  let appliedAny = false;
  for (const item of ordered) {
    if (active.session.applyRegionResult(item.regionResult, item.serverTime)) {
      appliedAny = true;
    }
  }
  if (appliedAny) {
    persistSessionLocalSave(rt, active);
  }
}

function applyRegionResultFromSync(
  rt: FlowRuntime,
  active: ActiveCitySession,
  result: CitySyncResult,
): void {
  if (!result.regionResult) return;
  const applied = active.session.applyRegionResult(result.regionResult, result.serverTime);
  if (applied) {
    persistSessionLocalSave(rt, active);
  }
}

function syncPartialPartCredits(
  rt: FlowRuntime,
  active: ActiveCitySession,
  serverTime: number,
  newlyAppliedCredits: readonly PendingCredit[],
): void {
  const syncController = rt.syncController;
  if (!syncController) return;
  const snap = syncController.getStatus();
  const state = active.session.getState();
  if (state.money !== snap.money) active.session.setMoney(snap.money);
  state.creditsApplied = Math.max(state.creditsApplied, snap.creditsApplied);
  if (newlyAppliedCredits.length === 0) return;
  const xpAdded = applyCreditsXpOnly({
    credits: newlyAppliedCredits,
    cityId: active.cityId,
    session: active.session,
    syncController,
    appliedXpSeqs: active.appliedCreditXpSeqs,
    nowMs: serverTime,
  });
  if (xpAdded > 0) applySyncedXpToCityScreen(rt, active.cityId, state.xp, state.xpTotal);
}

function syncInboxAndOfflineAfterSync(
  rt: FlowRuntime,
  active: ActiveCitySession,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
  newlyAppliedCredits: readonly PendingCredit[],
): void {
  if (batch.partIndex === batch.partCount) {
    active.offline.handleSyncResult(result, newlyAppliedCredits);
  } else {
    syncPartialPartCredits(rt, active, result.serverTime, newlyAppliedCredits);
  }
  const { mail, border } = active;
  if (mail.getMailViewModel().isOffline) {
    void mail.notifyOnline();
  } else {
    void mail.observeMailVersion(result.cityInbox.mailVersion);
  }
  void border.observePortsVersion(result.cityInbox.portsVersion);
}

function bufferInactiveCitySyncSideEffects(
  rt: FlowRuntime,
  cityId: string,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
): void {
  if (result.regionResult) {
    bufferPendingRegionResult(rt, cityId, result.regionResult, result.serverTime);
  }
  if (result.offlineClaim && batch.partIndex === batch.partCount) {
    rt.pendingBootstrapClaim = { cityId, claim: result.offlineClaim };
  }
}

function reconcileCitySyncResult(
  rt: FlowRuntime,
  cityId: string,
  result: CitySyncResult,
  batch: QueuedSyncBatch,
  newlyAppliedCredits: readonly PendingCredit[],
): void {
  const preserveLocalTax = shouldPreservePendingLocalTax(rt, result, batch);
  const metaPatch = pickEconomySyncMeta(
    preserveLocalTax ? { ...result, taxByClass: undefined } : result,
  );
  const active = rt.activeCitySession?.cityId === cityId ? rt.activeCitySession : null;
  if (active) {
    active.session.syncMeta({ ...metaPatch, nowMs: result.serverTime });
    applyRegionResultFromSync(rt, active, result);
  } else {
    bufferInactiveCitySyncSideEffects(rt, cityId, result, batch);
  }
  const cur = rt.store.get();
  if (cur.screen === 'city' && cur.city.cityId === cityId) {
    const nextCity: ActiveCityBootstrap = {
      ...cur.city,
      ...metaPatch,
      mailVersion: result.cityInbox.mailVersion,
      portsVersion: result.cityInbox.portsVersion,
    };
    rt.lastCity = nextCity;
    rt.store.set({ ...cur, city: nextCity, xpForNextLevel: computeXpForNextLevel(nextCity.level) });
  }
  rt.myCity.applySyncViolationFields(cityId, result);
  if (active) syncInboxAndOfflineAfterSync(rt, active, result, batch, newlyAppliedCredits);
  rt.adController.onSyncAdResults(result.adResults, result.newCredits, result.adRuntime);
}

function buildSyncSessionReaders(rt: FlowRuntime, city: ActiveCityBootstrap, money: number) {
  return {
    getSaveData: () => resolveCurrentCitySaveData(rt, city, money),
    getSummaryReport: () =>
      rt.activeCitySession?.cityId === city.cityId
        ? rt.activeCitySession.session.buildSyncSummaryReport()
        : { unmetDemand: {}, throughRouteCongestion: [] },
    getBudgetByService: () =>
      rt.activeCitySession?.cityId === city.cityId
        ? rt.activeCitySession.session.getBudgetByService()
        : undefined,
    getTaxByClass: () =>
      rt.activeCitySession?.cityId === city.cityId
        ? rt.activeCitySession.session.getTaxRates()
        : undefined,
  };
}

function attachCitySyncController(
  rt: FlowRuntime,
  params: {
    city: ActiveCityBootstrap;
    sessionId: string | null;
    money: number;
    creditsApplied?: number;
    offline: boolean;
    maintenance?: MaintenanceStatus;
  },
): SyncStatusSnapshot {
  disposeSyncController(rt);
  const { city, sessionId, money, creditsApplied, offline, maintenance } = params;
  const sync = createSyncController({
    cityId: city.cityId,
    sessionId,
    syncSeq: city.syncSeq,
    money,
    creditsApplied: creditsApplied ?? computeInitialCreditsApplied(city),
    syncIntervalSec: rt.lastEnter?.syncIntervalSec,
    initialOffline: offline,
    initialMaintenance: maintenance,
    saveFile: city.saveFile,
    saveSeq: city.saveSeq,
    saveMoney: city.saveMoney,
    needsBaselineRebuild: city.needsBaselineRebuild,
    initialPendingCredits: city.pendingCredits,
    client: rt.client,
    kvStorage: rt.storage,
    binaryStorage: rt.binaryStorage,
    cloudStorage: rt.cloudStorage,
    ...buildSyncSessionReaders(rt, city, money),
    onSyncResult: (result, batch, newlyAppliedCredits) => {
      reconcileCitySyncResult(rt, city.cityId, result, batch, newlyAppliedCredits);
    },
    shouldFreezeDisplayForOfflineClaim: (claim) =>
      !isAllZeroOfflineClaimSummary(claim) &&
      !(rt.activeCitySession?.offline.returnController.isClaimAlreadyCollected(claim.id) ?? false),
    deferBaselineFlush: true,
    onBaselineLoaded: (save) => {
      handleBaselineSaveLoaded(rt, city.cityId, save);
    },
    onLocalTaxAccrual: (delta) => {
      if (delta.moneyDelta > 0) rt.onboarding.observeOnlineTaxAccrual(delta.moneyDelta);
    },
    now: rt.now,
    scheduleTimeout: rt.scheduleTimeout,
    cancelTimeout: rt.cancelTimeout,
    ...createCitySyncCallbacks(rt, city),
  });

  rt.syncController = sync;
  rt.unsubSync = sync.store.subscribe((snap) => {
    applySyncSnapshotToCity(rt, city.cityId, snap);
  });
  return sync.getStatus();
}

function buildInitialCityScreenState(
  rt: FlowRuntime,
  params: {
    city: ActiveCityBootstrap;
    sessionId: string | null;
    usedDefaultName: boolean;
    replacedTakenNotice?: string | null;
  },
  syncSnap: SyncStatusSnapshot,
  cachedReady: TerrainData | null,
): CityScreenState {
  return {
    screen: 'city',
    city: params.city,
    sessionId: params.sessionId,
    terrainStatus: cachedReady ? 'ready' : 'loading',
    terrain: cachedReady,
    terrainError: null,
    ...readCitySyncStatusPatch(syncSnap),
    ...readCityOfflineScreenPatch(rt, params.city.cityId),
    ...rt.myCity.buildCityProfileFields(params.city),
    usedDefaultName: params.usedDefaultName,
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
    protectionDaysLeft: computeProtectionDaysLeft(params.city.protectedUntil, serverNow(rt)),
    population: params.city.population ?? 0,
    satisfactionTier: 'normal',
    xpForNextLevel: computeXpForNextLevel(params.city.level),
    netIncomeNegative: false,
    pendingMailCount: 0,
    hasNewBuildCards: true,
    neighbors: [],
    neighborsStatus: 'idle',
    ...(params.replacedTakenNotice ? { replacedTakenNotice: params.replacedTakenNotice } : {}),
  };
}

function ensureCitySimSessionWithOnlineContext(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  terrain: TerrainData,
  isOnline: boolean,
): void {
  rt.enteringOnlineCityId = isOnline ? city.cityId : null;
  try {
    ensureCitySimSession(rt, city, terrain);
  } finally {
    rt.enteringOnlineCityId = null;
  }
}

function resolveReadyCityTerrain(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  isOnlineBootstrap: boolean,
): TerrainData | null {
  const cachedReady =
    rt.cachedTerrain?.cacheKey === city.terrainCacheKey ? rt.cachedTerrain.data : null;
  if (!cachedReady) return null;
  ensureCitySimSessionWithOnlineContext(rt, city, cachedReady, isOnlineBootstrap);
  return cachedReady;
}

function resolveOfflineBootstrapFromLocalSave(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  fallbackMoney: number,
): {
  readonly city: ActiveCityBootstrap;
  readonly money: number;
  readonly creditsApplied?: number;
} {
  if (!rt.binaryStorage) return { city, money: fallbackMoney };
  const localSave = createSaveManager({
    cityId: city.cityId,
    binaryStorage: rt.binaryStorage,
    kvStorage: rt.storage,
    now: rt.now,
  }).loadLocal()?.data;
  if (!isV6EconomySave(localSave)) {
    return { city, money: fallbackMoney };
  }
  const econ = localSave.economyProgress;
  const nextCity: ActiveCityBootstrap = {
    ...city,
    money: localSave.header.money,
    ...(econ
      ? {
          xp: econ.xp,
          xpTotal: econ.xpTotal,
          bankruptSince: econ.bankruptSince,
          bankruptDeadline: econ.bankruptDeadline,
          bankruptOnlineLeftSec: econ.bankruptOnlineLeftSec,
        }
      : {}),
    ...(localSave.localState.taxByClass ? { taxByClass: localSave.localState.taxByClass } : {}),
  };
  return {
    city: nextCity,
    money: localSave.header.money,
    creditsApplied: Math.max(computeInitialCreditsApplied(city), localSave.header.creditsApplied),
  };
}

function stagePendingCityOfflineEntry(
  rt: FlowRuntime,
  cityId: string,
  offlineClaim?: OfflineClaimSummary,
  entryReason?: 'cold_start' | 'takeover',
): void {
  rt.pendingBootstrapClaim = offlineClaim ? { cityId, claim: offlineClaim } : null;
  rt.pendingEntryReason = entryReason ?? 'cold_start';
}

function persistEnteredCityCacheIfOnline(
  rt: FlowRuntime,
  offline: boolean,
  city: ActiveCityBootstrap,
  money: number,
): void {
  if (offline || !rt.lastEnter) return;
  rt.cachedPlayerId = rt.lastEnter.playerId;
  writeLocalCityCache(rt.storage, {
    playerId: rt.lastEnter.playerId,
    city,
    money,
    savedAt: serverNow(rt),
  });
}

async function enterCityState(
  rt: FlowRuntime,
  params: {
    city: ActiveCityBootstrap;
    sessionId: string | null;
    usedDefaultName: boolean;
    offline: boolean;
    money?: number;
    maintenance?: MaintenanceStatus;
    offlineClaim?: OfflineClaimSummary;
    entryReason?: 'cold_start' | 'takeover';
    replacedTakenNotice?: string | null;
  },
): Promise<void> {
  const { sessionId, usedDefaultName, offline, maintenance } = params;
  const fallbackMoney = params.money ?? computeCityMoney(params.city);
  const offlineColdStart = offline && sessionId === null;
  const { city, money, creditsApplied } = offlineColdStart
    ? resolveOfflineBootstrapFromLocalSave(rt, params.city, fallbackMoney)
    : { city: params.city, money: fallbackMoney, creditsApplied: undefined };

  invalidateHotInvite(rt);
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  rt.lastEndedCity = null;
  rt.lastCity = city;
  persistEnteredCityCacheIfOnline(rt, offline, city, money);

  const syncSnap = attachCitySyncController(rt, {
    city,
    sessionId,
    money,
    creditsApplied,
    offline,
    maintenance,
  });
  rt.enteredOfflineFromCache = offlineColdStart;
  stagePendingCityOfflineEntry(rt, city.cityId, params.offlineClaim, params.entryReason);
  const isOnline = !offline && sessionId !== null;
  const cachedReady = resolveReadyCityTerrain(rt, city, isOnline);
  const latestSyncSnap = rt.syncController?.getStatus() ?? syncSnap;

  rt.store.set(
    buildInitialCityScreenState(
      rt,
      {
        city,
        sessionId,
        usedDefaultName,
        replacedTakenNotice: params.replacedTakenNotice,
      },
      latestSyncSnap,
      cachedReady,
    ),
  );
  if (isOnline) rt.syncController?.start();
  if (!cachedReady) {
    await loadCityTerrain(rt, city.cityId, city.terrainFileId, city.terrainCacheKey);
  }
}

function normalizeValidInviteCode(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = inviteCodeSchema.safeParse(raw.trim());
  return parsed.success ? parsed.data : null;
}

function recordEnterInviteOutcome(
  rt: FlowRuntime,
  enter: EnterResult,
  sentInviteCode: string | null,
): void {
  const notice = buildInviteOutcomeNotice(enter.inviteOutcome);
  if (notice) {
    rt.inviteNotice = notice;
  }
  const status = enter.inviteOutcome?.status;
  if (status === 'reserved' || status === 'slot_taken') {
    rt.pendingInviteCode = enter.inviteOutcome?.inviteCode ?? sentInviteCode;
  } else {
    rt.pendingInviteCode = null;
  }
}

function enterInvitedNamingScreen(rt: FlowRuntime, enter: EnterResult): boolean {
  const outcome = enter.inviteOutcome;
  const slot = enter.invitedSlot;
  if (outcome?.status !== 'reserved' || !slot) return false;
  const inviteCode = outcome.inviteCode ?? rt.pendingInviteCode;
  if (!inviteCode) return false;
  rt.lastPreview = null;
  rt.pendingInviteCode = inviteCode;
  rt.store.set(
    buildNamingState({
      slotId: slot.slotId,
      regionName: slot.regionName,
      countryName: slot.countryName,
      inputText: '',
      invitedBy: {
        displayName: outcome.inviterDisplayName ?? '好友',
        avatarId: outcome.inviterAvatarId ?? 1,
        inviteCode,
      },
      canBackToPreview: false,
    }),
  );
  return true;
}

async function routeAfterPrivacy(rt: FlowRuntime, enter: EnterResult): Promise<void> {
  if (enter.state === 'account_restricted') {
    enterAccountRestrictedState(rt);
    return;
  }
  if (enter.state === 'city_ended' && enter.endedCity) {
    enterEndedCityState(rt, enter.endedCity);
    return;
  }
  if (enter.state === 'active_city' && enter.city && enter.sessionId) {
    await enterCityState(rt, {
      city: enter.city,
      sessionId: enter.sessionId,
      usedDefaultName: enter.city.nameStatus === 'default',
      offline: false,
      maintenance: enter.maintenance,
      offlineClaim: enter.offlineClaim,
      entryReason: 'cold_start',
    });
    return;
  }
  rt.cachedPlayerId = null;
  clearLocalCityCache(rt.storage);
  if (enter.newPlayerPaused) {
    rt.store.set(makeLoadingState('new_player_paused', 0, '新玩家暂缓进入，请稍后再试', '重试'));
    return;
  }
  if (enterInvitedNamingScreen(rt, enter)) {
    return;
  }
  await loadPreview(rt, {
    forcePreviousSlotTaken: enter.inviteOutcome?.status === 'slot_taken',
  });
}

async function handleStartError(
  rt: FlowRuntime,
  error: GameClientError,
  localCache: ReturnType<typeof readLocalCityCache>,
): Promise<void> {
  if (error.code === 'CLIENT_OUTDATED' || error.code === 'CONFIG_OUTDATED') {
    setLoadingFromError(rt, error);
    return;
  }
  if (localCache && error.code === 'MAINTENANCE') {
    rt.serverTimeOffsetMs = 0;
    await enterCityState(rt, {
      city: localCache.city,
      sessionId: null,
      usedDefaultName: localCache.city.nameStatus === 'default',
      offline: true,
      money: localCache.money,
      maintenance: { active: true, until: error.maintenanceUntil },
    });
    return;
  }
  if (localCache && (error.kind === 'network' || error.kind === 'timeout')) {
    rt.serverTimeOffsetMs = 0;
    await enterCityState(rt, {
      city: localCache.city,
      sessionId: null,
      usedDefaultName: localCache.city.nameStatus === 'default',
      offline: true,
      money: localCache.money,
    });
    return;
  }
  rt.store.set(mapErrorToLoadingState(error));
}

async function runStart(rt: FlowRuntime): Promise<void> {
  rt.selectToken += 1;
  invalidateHotInvite(rt, true);
  rt.myCity.clearDeferredCityEnded();
  rt.adController.abortInFlight();
  rt.lastEndedCity = null;
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  rt.privacyReturnState = null;
  const localCache = readLocalCityCache(rt.storage);
  rt.store.set(
    localCache
      ? makeLoadingState('restoring', 25, '正在恢复你的城市')
      : makeLoadingState('connecting', 20, '正在连接服务器...'),
  );

  try {
    const launchInviteCode = rt.launchInviteCodeConsumed
      ? null
      : normalizeValidInviteCode(rt.getLaunchInviteCode?.());
    const enter = await rt.client.enter(CONFIG_VERSION, launchInviteCode ?? undefined);
    rt.launchInviteCodeConsumed = true;
    if (launchInviteCode) rt.lastConsumedInviteCode = launchInviteCode;
    rt.lastEnter = enter;
    recordEnterInviteOutcome(rt, enter, launchInviteCode);
    rt.myCity.syncProfileFromEnter(enter);
    rt.onboarding.syncFromEnter(enter);
    rt.serverTimeOffsetMs = enter.serverTime - rt.now();
    rt.adController.updateAdRuntime(enter.adRuntime);

    const localPrivacy = readStoredPrivacyVersion(rt.storage);
    if (enter.privacyVersion < enter.requiredPrivacyVersion) {
      rt.store.set({
        screen: 'privacy',
        requiredVersion: enter.requiredPrivacyVersion,
        submitting: false,
        errorText: null,
        activeDocument: null,
      });
      return;
    }

    if (localPrivacy < enter.privacyVersion) {
      writeStoredPrivacyVersion(rt.storage, enter.privacyVersion);
    }
    await routeAfterPrivacy(rt, enter);
  } catch (error) {
    await handleStartError(rt, toGameClientError(error), localCache);
  }
}

function resolveRestoredCityTerrain(rt: FlowRuntime, target: CityScreenState): TerrainData | null {
  const cachedReady =
    rt.cachedTerrain?.cacheKey === target.city.terrainCacheKey ? rt.cachedTerrain.data : null;
  return cachedReady ?? (target.terrainStatus === 'ready' ? target.terrain : null);
}

async function restoreCityAfterPrivacy(rt: FlowRuntime, target: CityScreenState): Promise<void> {
  const wasNeighborLoading = target.neighborsStatus === 'loading';
  if (wasNeighborLoading) resetNeighborLoading(rt);
  const terrain = resolveRestoredCityTerrain(rt, target);
  if (terrain) {
    ensureCitySimSessionWithOnlineContext(
      rt,
      target.city,
      terrain,
      !target.offline && target.sessionId !== null,
    );
  }
  const latestSync = rt.syncController?.getStatus();
  rt.store.set({
    ...target,
    ...(latestSync ? readCitySyncStatusPatch(latestSync) : {}),
    ...readCityOfflineScreenPatch(rt, target.city.cityId),
    neighborsStatus: wasNeighborLoading ? 'idle' : target.neighborsStatus,
    terrainStatus: terrain ? 'ready' : 'loading',
    terrain,
    terrainError: null,
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
    protectionDaysLeft: computeProtectionDaysLeft(target.city.protectedUntil, serverNow(rt)),
  });
  if (!terrain) {
    await loadCityTerrain(
      rt,
      target.city.cityId,
      target.city.terrainFileId,
      target.city.terrainCacheKey,
    );
  }
}

async function restoreStateAfterPrivacy(rt: FlowRuntime, target: StartFlowState): Promise<void> {
  if (target.screen === 'city') {
    await restoreCityAfterPrivacy(rt, target);
    return;
  }
  if (target.screen === 'preview') {
    restorePreviewState(rt, target);
    return;
  }
  rt.store.set(target);
}

async function runAgreePrivacy(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'privacy' || cur.submitting) return;

  rt.store.set({ ...cur, submitting: true, errorText: null });
  try {
    const result = await rt.client.agreePrivacy(cur.requiredVersion);
    rt.serverTimeOffsetMs = result.serverTime - rt.now();
    writeStoredPrivacyVersion(rt.storage, result.privacyVersion);
    flushPrivacyResolvers(rt, true);

    if (rt.lastEnter) {
      rt.lastEnter = { ...rt.lastEnter, privacyVersion: result.privacyVersion };
    }
    if (rt.privacyReturnState) {
      const returnState = rt.privacyReturnState;
      rt.privacyReturnState = null;
      await restoreStateAfterPrivacy(rt, returnState);
      return;
    }
    if (rt.lastEnter) {
      await routeAfterPrivacy(rt, rt.lastEnter);
    } else {
      await runStart(rt);
    }
  } catch (error) {
    handleAgreePrivacyError(rt, toGameClientError(error));
  }
}

function handleAgreePrivacyError(rt: FlowRuntime, error: GameClientError): void {
  const latest = rt.store.get();
  if (error.code === 'CLIENT_OUTDATED' || error.code === 'CONFIG_OUTDATED') {
    if (latest.screen === 'privacy') {
      rt.store.set({ ...latest, submitting: false, errorText: null });
    }
    triggerRequiredUpdate(
      rt,
      error.code === 'CLIENT_OUTDATED' ? 'client_outdated' : 'config_outdated',
    );
    return;
  }
  if (error.code === 'ACCOUNT_RESTRICTED') {
    enterAccountRestrictedState(rt);
    return;
  }
  if (latest.screen !== 'privacy') return;
  const errorText =
    error.code === 'MAINTENANCE'
      ? formatMaintenanceMessage(error.maintenanceUntil)
      : '提交失败，请重试';
  rt.store.set({ ...latest, submitting: false, errorText });
}

function isBlockingWorldError(error: GameClientError): boolean {
  return (
    error.code === 'WORLD_PREPARING' ||
    error.code === 'NEW_PLAYER_PAUSED' ||
    error.code === 'ACCOUNT_RESTRICTED'
  );
}

function setNamingFailure(rt: FlowRuntime, errorText: string): void {
  const latest = rt.store.get();
  if (latest.screen === 'naming') {
    rt.store.set(buildNamingState({ ...latest, submitting: false, errorText }));
  }
}

function isMatchingSelectOffer(
  rt: FlowRuntime,
  token: number,
  slotId: string,
): PreviewScreenState | null {
  if (rt.selectToken !== token) return null;
  const latest = rt.store.get();
  if (latest.screen !== 'preview' || latest.selectingSlotId !== slotId) return null;
  return latest;
}

function getOutdatedReason(error: GameClientError): 'client_outdated' | 'config_outdated' | null {
  if (error.code === 'CLIENT_OUTDATED') return 'client_outdated';
  if (error.code === 'CONFIG_OUTDATED') return 'config_outdated';
  return null;
}

function handleSelectOfferError(
  rt: FlowRuntime,
  latest: PreviewScreenState,
  clientError: GameClientError,
): void {
  const outdated = getOutdatedReason(clientError);
  if (outdated) {
    const cleared: PreviewScreenState = { ...latest, selectingSlotId: null, selectError: null };
    rt.lastPreview = cleared;
    rt.store.set(cleared);
    triggerRequiredUpdate(rt, outdated);
    return;
  }
  if (isBlockingWorldError(clientError)) {
    rt.store.set(mapErrorToLoadingState(clientError));
    return;
  }
  const selectError =
    clientError.code === 'MAINTENANCE'
      ? formatMaintenanceMessage(clientError.maintenanceUntil)
      : '切换位置失败，请重试';
  const next: PreviewScreenState = { ...latest, selectingSlotId: null, selectError };
  rt.lastPreview = next;
  rt.store.set(next);
}

async function runSelectOffer(rt: FlowRuntime, slotId: string): Promise<void> {
  if (rt.rerollingSlot || rt.adController.isBusy()) return;
  const cur = rt.store.get();
  if (cur.screen !== 'preview' || cur.selectingSlotId !== null || cur.current.slotId === slotId) {
    return;
  }
  const token = ++rt.selectToken;
  rt.store.set({ ...cur, selectingSlotId: slotId, selectError: null });
  try {
    const result = await rt.client.selectSlot(slotId);
    const latest = isMatchingSelectOffer(rt, token, slotId);
    if (!latest) return;
    await enterPreviewFromResult(rt, result, { canReturnToEnded: latest.canReturnToEnded });
  } catch (error) {
    const latest = isMatchingSelectOffer(rt, token, slotId);
    if (latest) handleSelectOfferError(rt, latest, toGameClientError(error));
  }
}

async function runSubmitName(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'naming' || cur.submitting || !cur.validation.ok) return;

  invalidateHotInvite(rt);
  const inviteCode = cur.invitedBy?.inviteCode ?? rt.pendingInviteCode ?? undefined;
  rt.store.set({ ...cur, submitting: true, canSubmit: false, errorText: null });
  try {
    const result = await rt.client.createCity(cur.slotId, cur.validation.normalized, inviteCode);
    rt.onboarding.onCityCreated(result.alreadyCreated, result.playerCityCount);
    rt.pendingInviteCode = null;
    rt.lastConsumedInviteCode = null;
    rt.serverTimeOffsetMs = result.serverTime - rt.now();
    await enterCityState(rt, {
      city: result.city,
      sessionId: result.sessionId,
      usedDefaultName: result.usedDefaultName,
      offline: false,
      replacedTakenNotice: result.replacedTaken ? '原来的位置被占了，已为你分配新位置' : null,
    });
  } catch (error) {
    await handleCreateCityError(rt, toGameClientError(error));
  }
}

function resolveNamingErrorMessage(error: GameClientError): string {
  if (error.code === 'MAINTENANCE') return formatMaintenanceMessage(error.maintenanceUntil);
  if (error.code === 'NAME_REJECTED') return '换一个名字';
  if (error.kind === 'network' || error.kind === 'timeout') return '网络异常，请重试';
  return '创建失败，请重试';
}

function enterFallbackEndedCity(rt: FlowRuntime): void {
  const { avatarId } = rt.myCity.getEndedCityProfileFields();
  const fallbackEnded = rt.lastEndedCity ?? {
    cityId: rt.lastCity?.cityId ?? '',
    name: rt.lastCity ? resolveCityDisplayName(rt.lastCity, avatarId) : '旧城市',
    endReason: 'ended',
    endedAt: serverNow(rt),
  };
  enterEndedCityState(rt, fallbackEnded);
}

function shouldFallbackToPreviewOnCreateError(rt: FlowRuntime, error: GameClientError): boolean {
  if (error.code === 'SLOT_TAKEN') return true;
  if (error.code !== 'NOT_FOUND') return false;
  const latest = rt.store.get();
  return latest.screen === 'naming' && !latest.canBackToPreview;
}

async function handleCreateCityError(rt: FlowRuntime, error: GameClientError): Promise<void> {
  const outdated = getOutdatedReason(error);
  if (outdated) {
    const latest = rt.store.get();
    if (latest.screen === 'naming') {
      rt.store.set(buildNamingState({ ...latest, submitting: false, errorText: null }));
    }
    triggerRequiredUpdate(rt, outdated);
    return;
  }
  if (error.code === 'CITY_ENDED') {
    enterFallbackEndedCity(rt);
    return;
  }
  if (shouldFallbackToPreviewOnCreateError(rt, error)) {
    await loadPreview(rt, {
      forcePreviousSlotTaken: true,
      canReturnToEnded: rt.lastPreview?.canReturnToEnded ?? false,
    });
    return;
  }
  if (isBlockingWorldError(error)) {
    rt.store.set(mapErrorToLoadingState(error));
    return;
  }
  setNamingFailure(rt, resolveNamingErrorMessage(error));
}

function isMatchingCitySession(
  rt: FlowRuntime,
  token: number,
  cityId: string,
  sessionId: string,
): Extract<StartFlowState, { screen: 'city' }> | null {
  if (rt.verifyToken !== token) return null;
  const latest = rt.store.get();
  if (latest.screen !== 'city') return null;
  if (latest.city.cityId !== cityId || latest.sessionId !== sessionId) return null;
  return latest;
}

function notifyActiveCitySessionAfterVerify(
  active: ActiveCitySession,
  isMaint: boolean,
  offlineClaim: OfflineClaimSummary | undefined,
  deferFlush: boolean,
): void {
  if (offlineClaim && !deferFlush) {
    active.offline.returnController.receiveBootstrapClaim(offlineClaim);
  }
  if (isMaint) return;
  void active.offline.returnController.flushPendingCollectReports();
  void active.mail.notifyOnline();
  void active.border.notifyOnline();
}

function applySessionVerifyResult(
  rt: FlowRuntime,
  latest: CityScreenState,
  res: {
    serverTime: number;
    sessionId: string;
    maintenance?: MaintenanceStatus;
    offlineClaim?: OfflineClaimSummary;
  },
  deferFlush = false,
): void {
  rt.serverTimeOffsetMs = res.serverTime - rt.now();
  const isMaint = Boolean(res.maintenance?.active);
  if (latest.offline && !isMaint) {
    rt.lastConsumedInviteCode = null;
  }
  rt.syncController?.updateSession(res.sessionId, {
    maintenance: res.maintenance,
    deferFlush,
  });
  rt.store.set({
    ...latest,
    sessionId: res.sessionId,
    offline: isMaint,
    connectionStatus: isMaint ? 'maintenance' : 'online',
    maintenanceUntil: res.maintenance?.until,
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
    protectionDaysLeft: computeProtectionDaysLeft(latest.city.protectedUntil, serverNow(rt)),
  });
  if (rt.activeCitySession?.cityId === latest.city.cityId) {
    notifyActiveCitySessionAfterVerify(rt.activeCitySession, isMaint, res.offlineClaim, deferFlush);
  }
  rt.onboarding.setOnline(!isMaint);
}

async function runVerifySession(
  rt: FlowRuntime,
  options?: { readonly deferFlush?: boolean },
): Promise<OfflineClaimSummary | undefined> {
  const cur = rt.store.get();
  if (rt.verifyingSession || cur.screen !== 'city' || cur.sessionId === null) {
    return undefined;
  }
  const expectedCityId = cur.city.cityId;
  const expectedSessionId = cur.sessionId;
  const token = ++rt.verifyToken;
  rt.verifyingSession = true;

  try {
    const res = await rt.client.resumeSession({
      cityId: expectedCityId,
      sessionId: expectedSessionId,
      forceTakeover: false,
    });
    const latest = isMatchingCitySession(rt, token, expectedCityId, expectedSessionId);
    if (latest) {
      applySessionVerifyResult(rt, latest, res, Boolean(options?.deferFlush));
      rt.myCity.syncProfileFromResume(res);
      rt.onboarding.syncFromResume(res);
      return res.offlineClaim;
    }
    return undefined;
  } catch (error) {
    const latest = isMatchingCitySession(rt, token, expectedCityId, expectedSessionId);
    if (latest) handleSessionVerifyError(rt, latest.city, toGameClientError(error));
    return undefined;
  } finally {
    if (rt.verifyToken === token) {
      rt.verifyingSession = false;
    }
  }
}

function applyCityConnectionError(rt: FlowRuntime, cityId: string, error: GameClientError): void {
  const latest = rt.store.get();
  if (latest.screen !== 'city' || latest.city.cityId !== cityId) return;
  if (error.code === 'MAINTENANCE') {
    rt.syncController?.setExternalConnectionStatus('maintenance', error.maintenanceUntil);
    rt.onboarding.setOnline(false);
    rt.store.set({
      ...latest,
      offline: true,
      connectionStatus: 'maintenance',
      maintenanceUntil: error.maintenanceUntil,
    });
    return;
  }
  if (error.kind === 'network' || error.kind === 'timeout') {
    rt.syncController?.setExternalConnectionStatus('offline');
    rt.onboarding.setOnline(false);
    rt.store.set({
      ...latest,
      offline: true,
      connectionStatus: 'offline',
      maintenanceUntil: undefined,
    });
  }
}

function handleCityFatalOrMaintenanceError(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  error: GameClientError,
): boolean {
  if (error.code === 'CLIENT_OUTDATED' || error.code === 'CONFIG_OUTDATED') {
    triggerRequiredUpdate(
      rt,
      error.code === 'CLIENT_OUTDATED' ? 'client_outdated' : 'config_outdated',
    );
    return true;
  }
  if (error.code === 'ACCOUNT_RESTRICTED') {
    enterAccountRestrictedState(rt);
    return true;
  }
  if (error.code === 'SESSION_EXPIRED') {
    enterSessionConflictState(rt, city.cityId, city.name);
    return true;
  }
  if (error.code === 'CITY_ENDED') {
    rt.myCity.handleMidPlayCityEnded(city);
    return true;
  }
  if (error.code === 'MAINTENANCE') {
    applyCityConnectionError(rt, city.cityId, error);
    return true;
  }
  return false;
}

function handleSessionVerifyError(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  error: GameClientError,
): void {
  if (handleCityFatalOrMaintenanceError(rt, city, error)) return;
  applyCityConnectionError(rt, city.cityId, error);
}

function findMatchingCityState(
  rt: FlowRuntime,
  token: number,
  expectedCityId: string,
): CityScreenState | null {
  if (rt.verifyToken !== token) return null;
  const latest = rt.store.get();
  if (latest.screen !== 'city' || latest.city.cityId !== expectedCityId) return null;
  return latest;
}

function syncResumedCityControllers(
  rt: FlowRuntime,
  enter: EnterResult & { city: ActiveCityBootstrap; sessionId: string },
  isMaint: boolean,
): void {
  if (rt.activeCitySession?.cityId !== enter.city.cityId) return;
  rt.activeCitySession.session.syncMeta({
    ...pickEconomySyncMeta(enter.city),
    nowMs: enter.serverTime,
  });
  if (isMaint) return;
  const { mail, border } = rt.activeCitySession;
  const mailVersion = enter.city.mailVersion ?? 0;
  if (mail.getMailViewModel().isOffline) {
    void mail.notifyOnline();
  } else if (mailVersion > 0) {
    void mail.observeMailVersion(mailVersion);
  }
  void border.notifyOnline();
}

async function finishSameCityOnlineEntry(
  rt: FlowRuntime,
  enter: EnterResult & { city: ActiveCityBootstrap; sessionId: string },
  isMaint: boolean,
): Promise<void> {
  if (rt.activeCitySession?.cityId === enter.city.cityId) {
    await rt.activeCitySession.offline.handleCityEntry({
      reason: 'network_online',
      bootstrapClaim: enter.offlineClaim,
    });
    return;
  }
  if (!isMaint) await rt.syncController?.onNetworkOnline();
}

function stageBaselineBootstrapClaimIfNeeded(
  rt: FlowRuntime,
  city: ActiveCityBootstrap,
  offlineClaim: OfflineClaimSummary | undefined,
): boolean {
  const willRebuild = Boolean(city.needsBaselineRebuild && city.saveFile);
  if (willRebuild && offlineClaim) {
    rt.pendingBootstrapClaim = { cityId: city.cityId, claim: offlineClaim };
  }
  return willRebuild;
}

async function resumeSameCityOnline(
  rt: FlowRuntime,
  latest: CityScreenState,
  enter: EnterResult & { city: ActiveCityBootstrap; sessionId: string },
): Promise<void> {
  const isMaint = Boolean(enter.maintenance?.active);
  rt.enteredOfflineFromCache = false;
  rt.lastCity = enter.city;
  rt.cachedPlayerId = enter.playerId;
  writeLocalCityCache(rt.storage, {
    playerId: enter.playerId,
    city: enter.city,
    money: rt.syncController?.getStatus().money ?? latest.money,
    savedAt: serverNow(rt),
  });
  rt.store.set({
    ...latest,
    city: enter.city,
    sessionId: enter.sessionId,
    usedDefaultName: enter.city.nameStatus === 'default',
    ...rt.myCity.buildCityProfileFields(enter.city),
    offline: isMaint,
    connectionStatus: isMaint ? 'maintenance' : 'online',
    maintenanceUntil: enter.maintenance?.until,
    serverTimeOffsetMs: rt.serverTimeOffsetMs,
    protectionDaysLeft: computeProtectionDaysLeft(enter.city.protectedUntil, serverNow(rt)),
    xpForNextLevel: computeXpForNextLevel(enter.city.level),
  });
  syncResumedCityControllers(rt, enter, isMaint);
  rt.onboarding.setOnline(!isMaint);
  const willRebuildBaseline = stageBaselineBootstrapClaimIfNeeded(
    rt,
    enter.city,
    enter.offlineClaim,
  );
  await rt.syncController?.resumeOnlineSession({
    sessionId: enter.sessionId,
    syncSeq: enter.city.syncSeq,
    syncIntervalSec: enter.syncIntervalSec,
    pendingCredits: enter.city.pendingCredits,
    maintenance: enter.maintenance,
    needsBaselineRebuild: enter.city.needsBaselineRebuild,
    saveFile: enter.city.saveFile,
    saveMoney: enter.city.saveMoney,
    deferFlush: true,
  });
  if (!willRebuildBaseline) await finishSameCityOnlineEntry(rt, enter, isMaint);
}

async function applyOfflineReconnectResult(
  rt: FlowRuntime,
  latest: CityScreenState,
  enter: EnterResult,
): Promise<void> {
  rt.lastConsumedInviteCode = null;
  rt.lastEnter = enter;
  rt.myCity.syncProfileFromEnter(enter);
  rt.onboarding.syncFromEnter(enter);
  rt.serverTimeOffsetMs = enter.serverTime - rt.now();
  rt.adController.updateAdRuntime(enter.adRuntime);

  if (enter.state === 'active_city' && enter.city && enter.sessionId) {
    if (enter.city.cityId === latest.city.cityId) {
      await resumeSameCityOnline(rt, latest, {
        ...enter,
        city: enter.city,
        sessionId: enter.sessionId,
      });
      return;
    }
  }
  await routeAfterPrivacy(rt, enter);
}

async function reconnectOfflineCity(rt: FlowRuntime): Promise<void> {
  if (rt.reconnectingOffline || rt.updateOverlay === 'required') return;
  const cur = rt.store.get();
  if (cur.screen !== 'city' || (!cur.offline && cur.sessionId !== null)) return;

  const expectedCityId = cur.city.cityId;
  const token = ++rt.verifyToken;
  rt.reconnectingOffline = true;
  try {
    const enter = await rt.client.enter(CONFIG_VERSION);
    const latest = findMatchingCityState(rt, token, expectedCityId);
    if (latest) await applyOfflineReconnectResult(rt, latest, enter);
  } catch (error) {
    const latest = findMatchingCityState(rt, token, expectedCityId);
    if (latest) handleSessionVerifyError(rt, latest.city, toGameClientError(error));
  } finally {
    if (rt.verifyToken === token) {
      rt.reconnectingOffline = false;
    }
  }
}

async function runTakeoverHere(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'session_conflict' || cur.takingOver) return;

  invalidateVerifySession(rt);
  rt.store.set({ ...cur, takingOver: true, errorText: null });
  try {
    const res = await rt.client.resumeSession({ cityId: cur.cityId, forceTakeover: true });
    rt.serverTimeOffsetMs = res.serverTime - rt.now();
    rt.myCity.syncProfileFromResume(res);
    rt.onboarding.syncFromResume(res);
    const city = res.city ?? rt.lastCity;
    if (!city) {
      await runStart(rt);
      return;
    }
    await enterCityState(rt, {
      city,
      sessionId: res.sessionId,
      usedDefaultName: city.nameStatus === 'default',
      offline: false,
      maintenance: res.maintenance,
      offlineClaim: res.offlineClaim,
      entryReason: 'takeover',
    });
  } catch (error) {
    handleTakeoverError(rt, cur, toGameClientError(error));
  }
}

function handleTakeoverError(
  rt: FlowRuntime,
  cur: Extract<StartFlowState, { screen: 'session_conflict' }>,
  clientError: GameClientError,
): void {
  if (clientError.code === 'CLIENT_OUTDATED' || clientError.code === 'CONFIG_OUTDATED') {
    triggerRequiredUpdate(
      rt,
      clientError.code === 'CLIENT_OUTDATED' ? 'client_outdated' : 'config_outdated',
    );
    return;
  }
  if (clientError.code === 'ACCOUNT_RESTRICTED') {
    enterAccountRestrictedState(rt);
    return;
  }
  if (clientError.code === 'CITY_ENDED') {
    enterEndedCityState(rt, {
      cityId: cur.cityId,
      name: cur.cityName,
      endReason: 'ended',
      endedAt: serverNow(rt),
    });
    return;
  }
  const latest = rt.store.get();
  if (latest.screen === 'session_conflict') {
    const errorText =
      clientError.code === 'MAINTENANCE'
        ? formatMaintenanceMessage(clientError.maintenanceUntil)
        : '接管失败，请重试';
    rt.store.set({ ...latest, takingOver: false, errorText });
  }
}

async function runRetryTerrain(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen === 'preview') {
    const next: PreviewScreenState = {
      ...cur,
      terrainStatus: 'loading',
      terrainError: null,
      selectError: null,
    };
    rt.lastPreview = next;
    rt.store.set(next);
    await loadPreviewTerrain(
      rt,
      cur.current.slotId,
      cur.current.terrainFileId,
      cur.current.terrainCacheKey,
    );
    return;
  }
  if (cur.screen === 'city') {
    rt.store.set({ ...cur, terrainStatus: 'loading', terrainError: null });
    await loadCityTerrain(rt, cur.city.cityId, cur.city.terrainFileId, cur.city.terrainCacheKey);
  }
}

function getActiveOfflineForCity(rt: FlowRuntime, cityId: string): CityOfflineCoordinator | null {
  return rt.activeCitySession?.cityId === cityId ? rt.activeCitySession.offline : null;
}

async function finishCityShowResume(
  rt: FlowRuntime,
  activeOffline: CityOfflineCoordinator | null,
  bootstrapClaim: OfflineClaimSummary | undefined,
): Promise<void> {
  if (activeOffline?.isCatchingUp()) {
    activeOffline.handleShowResume();
    return;
  }
  if (activeOffline && rt.store.get().screen === 'city') {
    await activeOffline.handleCityEntry({ reason: 'show', bootstrapClaim });
    return;
  }
  if (
    rt.store.get().screen === 'city' &&
    (rt.syncController?.getStatus().pendingBatchCount ?? 0) > 0
  ) {
    await rt.syncController?.onShow();
  }
}

async function resumeCityAfterShow(
  rt: FlowRuntime,
  cur: CityScreenState,
  awayMs: number,
): Promise<void> {
  const activeOffline = getActiveOfflineForCity(rt, cur.city.cityId);
  if (isBackgroundHidePastOfflineThreshold(awayMs)) activeOffline?.markLongBackgroundHide();
  if (activeOffline?.isCatchingUp()) {
    activeOffline.handleShowResume();
    if (cur.sessionId === null) rt.pendingReconnectAfterCatchUp = true;
    return;
  }
  if (cur.sessionId === null) {
    await reconnectOfflineCity(rt);
    return;
  }
  const thresholdMs = BALANCE_CONFIG_V1.time.sessionResumeThresholdSec * 1_000;
  const verifiedClaim =
    cur.offline || awayMs >= thresholdMs
      ? await runVerifySession(rt, { deferFlush: true })
      : undefined;
  await finishCityShowResume(rt, activeOffline, verifiedClaim);
}

async function runHandleShow(rt: FlowRuntime): Promise<void> {
  if (rt.hiddenAtMonoMs === null) return;
  const awayMs = rt.monotonicNow() - rt.hiddenAtMonoMs;
  rt.hiddenAtMonoMs = null;

  const cur = rt.store.get();
  if (cur.screen === 'preview') {
    rt.store.set({
      ...cur,
      holdRemainingSec: computeHoldRemainingSec(cur.current.heldUntil, serverNow(rt)),
    });
    return;
  }
  if (cur.screen === 'city') {
    await resumeCityAfterShow(rt, cur, awayMs);
  }
}

async function syncCityAfterNetworkOnline(
  rt: FlowRuntime,
  activeOffline: CityOfflineCoordinator | null,
): Promise<void> {
  const before = rt.store.get();
  const verifiedClaim =
    before.screen === 'city' && before.offline && before.sessionId !== null
      ? await runVerifySession(rt, { deferFlush: true })
      : undefined;
  if (activeOffline && rt.store.get().screen === 'city') {
    await activeOffline.handleCityEntry({
      reason: 'network_online',
      bootstrapClaim: verifiedClaim,
    });
    return;
  }
  if (rt.store.get().screen === 'city') {
    await rt.syncController?.onNetworkOnline();
  }
}

async function runHandleNetworkOnline(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'city') return;
  const activeOffline = getActiveOfflineForCity(rt, cur.city.cityId);
  if (activeOffline?.isCatchingUp()) {
    if (cur.sessionId === null) rt.pendingReconnectAfterCatchUp = true;
    return;
  }
  if (cur.sessionId === null) {
    await reconnectOfflineCity(rt);
    return;
  }
  await syncCityAfterNetworkOnline(rt, activeOffline);
}

function savePrivacyReturnState(rt: FlowRuntime, cur: StartFlowState): void {
  const interruptedNeighborLoad = cur.screen === 'city' && cur.neighborsStatus === 'loading';
  if (rt.privacyReturnState === null && cur.screen !== 'loading') {
    rt.privacyReturnState = interruptedNeighborLoad ? { ...cur, neighborsStatus: 'idle' } : cur;
  }
  if (interruptedNeighborLoad) {
    resetNeighborLoading(rt);
  }
}

function createPrivacyActions(rt: FlowRuntime) {
  return {
    agree: () => runAgreePrivacy(rt),

    decline() {
      if (rt.store.get().screen !== 'privacy') return;
      flushPrivacyResolvers(rt, false);
      rt.store.set(makeLoadingState('privacy_declined', 0, '要同意才能进游戏', '再看一次'));
    },

    reopen() {
      const cur = rt.store.get();
      if (cur.screen !== 'loading' || !cur.canReopenPrivacy) return;
      const requiredVersion = rt.lastEnter?.requiredPrivacyVersion ?? 1;
      rt.store.set({
        screen: 'privacy',
        requiredVersion,
        submitting: false,
        errorText: null,
        activeDocument: null,
      });
    },

    openDocument(doc: PrivacyDocumentKind) {
      const cur = rt.store.get();
      if (cur.screen === 'privacy') rt.store.set({ ...cur, activeDocument: doc });
    },

    closeDocument() {
      const cur = rt.store.get();
      if (cur.screen === 'privacy') rt.store.set({ ...cur, activeDocument: null });
    },

    handleNeedPrivacyAuthorization(input: PrivacyAuthorizationInput) {
      const entry: PrivacyAuthorizationHandle =
        typeof input === 'function' ? { resolve: input } : input;
      rt.pendingPrivacyResolvers.push((agreed) => {
        entry.resolve(agreed);
      });

      const cur = rt.store.get();
      if (cur.screen !== 'privacy') {
        savePrivacyReturnState(rt, cur);
        rt.selectToken += 1;
        invalidateVerifySession(rt);
        rt.store.set({
          screen: 'privacy',
          requiredVersion: rt.lastEnter?.requiredPrivacyVersion ?? REQUIRED_PRIVACY_VERSION,
          submitting: false,
          errorText: null,
          activeDocument: null,
        });
      }
      entry.notifyExposed?.();
    },
  };
}

function setPreviewSelectError(rt: FlowRuntime, message: string): void {
  const latest = rt.store.get();
  if (latest.screen !== 'preview') return;
  const next: PreviewScreenState = { ...latest, selectError: message };
  rt.lastPreview = next;
  rt.store.set(next);
}

async function applyRerollOutcome(
  rt: FlowRuntime,
  outcome: Awaited<ReturnType<RewardedAdController['trigger']>>,
): Promise<void> {
  const latest = rt.store.get();
  if (latest.screen !== 'preview') return;
  if (outcome.status === 'completed' && outcome.slotPreview) {
    await enterPreviewFromResult(rt, outcome.slotPreview, {
      canReturnToEnded: latest.canReturnToEnded,
    });
    return;
  }
  if (outcome.status === 'failed') {
    const msg =
      outcome.error.code === 'NO_ALTERNATIVE_SLOT'
        ? '暂无其他空位'
        : outcome.userMessage || '换位置失败，请重试';
    setPreviewSelectError(rt, msg);
  } else if (outcome.status === 'unavailable') {
    setPreviewSelectError(rt, '当前广告暂不可用');
  }
}

async function runRerollSlot(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (
    cur.screen !== 'preview' ||
    cur.selectingSlotId !== null ||
    rt.rerollingSlot ||
    rt.adController.isBusy()
  ) {
    return;
  }
  const token = ++rt.selectToken;
  rt.rerollingSlot = true;
  if (cur.selectError !== null) {
    const cleared: PreviewScreenState = { ...cur, selectError: null };
    rt.lastPreview = cleared;
    rt.store.set(cleared);
  }
  try {
    const outcome = await rt.adController.trigger({
      purpose: 'reroll_slot',
      targetId: cur.current.slotId,
      isOnline: true,
    });
    if (rt.selectToken !== token) return;
    await applyRerollOutcome(rt, outcome);
  } finally {
    rt.rerollingSlot = false;
  }
}

function createPreviewActions(rt: FlowRuntime) {
  return {
    selectOffer: (slotId: string) => runSelectOffer(rt, slotId),

    rerollSlot: () => runRerollSlot(rt),

    confirmSlot() {
      if (rt.rerollingSlot || rt.adController.isBusy()) return;
      const cur = rt.store.get();
      if (cur.screen !== 'preview' || cur.selectingSlotId !== null) return;
      rt.selectToken += 1;
      rt.lastPreview = cur;
      rt.store.set(
        buildNamingState({
          slotId: cur.current.slotId,
          regionName: cur.current.regionName,
          countryName: cur.current.countryName,
          inputText: cur.previousCityName ?? '',
        }),
      );
    },

    retryTerrain: () => runRetryTerrain(rt),

    refreshCountdown() {
      const cur = rt.store.get();
      if (cur.screen !== 'preview') return;
      const nextSec = computeHoldRemainingSec(cur.current.heldUntil, serverNow(rt));
      if (nextSec !== cur.holdRemainingSec) rt.store.set({ ...cur, holdRemainingSec: nextSec });
    },

    returnToEndedCity() {
      if (rt.rerollingSlot || rt.adController.isBusy()) return;
      const cur = rt.store.get();
      if (
        cur.screen !== 'preview' ||
        cur.selectingSlotId !== null ||
        !cur.canReturnToEnded ||
        !rt.lastEndedCity
      ) {
        return;
      }
      rt.selectToken += 1;
      rt.store.set({
        screen: 'city_ended',
        endedCity: rt.lastEndedCity,
        visitSnapshot: null,
        terrain: null,
        ...rt.myCity.getEndedCityProfileFields(),
        isOnline: true,
        loadingNewCity: false,
        errorText: null,
      });
      rt.myCity.loadEndedCityMediaAsync(rt.lastEndedCity);
    },
  };
}

function isActiveNeighborLoad(rt: FlowRuntime, token: number, cityId: string): boolean {
  if (rt.neighborLoadToken !== token) return false;
  const latest = rt.store.get();
  return latest.screen === 'city' && latest.city.cityId === cityId;
}

function mergeNeighborEntryFriendStatus(
  existing: NeighborMapEntry | undefined,
  incoming: NeighborMapEntry,
): NeighborMapEntry {
  const existingCity = existing?.city;
  const incomingCity = incoming.city;
  if (!existingCity || !incomingCity) return incoming;
  if (existingCity.cityId !== incomingCity.cityId || existingCity.friendStatus === undefined) {
    return incoming;
  }
  const mergedCity = {
    ...incomingCity,
    friendStatus: existingCity.friendStatus,
  };
  if (existingCity.friendCooldownDaysLeft !== undefined) {
    mergedCity.friendCooldownDaysLeft = existingCity.friendCooldownDaysLeft;
  } else {
    delete mergedCity.friendCooldownDaysLeft;
  }
  return { ...incoming, city: mergedCity };
}

function mergeNeighborEntriesPreservingFriendStatus(
  currentNeighbors: readonly NeighborMapEntry[],
  incomingNeighbors: readonly NeighborMapEntry[],
): readonly NeighborMapEntry[] {
  if (currentNeighbors.length === 0) return incomingNeighbors;
  const currentBySlot = new Map(currentNeighbors.map((entry) => [entry.slotId, entry] as const));
  return incomingNeighbors.map((incoming) =>
    mergeNeighborEntryFriendStatus(currentBySlot.get(incoming.slotId), incoming),
  );
}

function patchCityNeighbors(
  rt: FlowRuntime,
  token: number,
  cityId: string,
  patch: Pick<CityScreenState, 'neighbors'> & Partial<Pick<CityScreenState, 'neighborsStatus'>>,
): void {
  if (!isActiveNeighborLoad(rt, token, cityId)) return;
  const latest = rt.store.get();
  if (latest.screen !== 'city') return;
  const mergedNeighbors = mergeNeighborEntriesPreservingFriendStatus(
    latest.neighbors,
    patch.neighbors,
  );
  rt.store.set({ ...latest, ...patch, neighbors: mergedNeighbors });
  if (rt.activeCitySession?.cityId === cityId) {
    rt.activeCitySession.border.setNeighbors(mergedNeighbors);
  }
}

async function runRequestNeighbors(rt: FlowRuntime): Promise<void> {
  const cur = rt.store.get();
  if (cur.screen !== 'city') return;
  if (cur.neighborsStatus === 'loading' || cur.neighborsStatus === 'ready') return;
  const cityId = cur.city.cityId;

  if (cur.offline || cur.sessionId === null) {
    if (cur.neighborsStatus !== 'error') {
      rt.store.set({ ...cur, neighborsStatus: 'error' });
    }
    return;
  }

  const token = ++rt.neighborLoadToken;
  rt.store.set({ ...cur, neighborsStatus: 'loading' });

  const result = await loadNeighborsForCity({
    client: rt.client,
    cityId,
    isStale: () => !isActiveNeighborLoad(rt, token, cityId),
    onUpdate: (entries: readonly NeighborMapEntry[]) => {
      patchCityNeighbors(rt, token, cityId, { neighbors: entries });
    },
  });
  patchCityNeighbors(rt, token, cityId, {
    neighbors: result.entries,
    neighborsStatus: result.ok ? 'ready' : 'error',
  });
}

function applyHotInviteEnterOnActiveCity(
  rt: FlowRuntime,
  latest: CityScreenState,
  res: EnterResult,
  hasNotice: boolean,
): void {
  if (res.state === 'account_restricted') {
    enterAccountRestrictedState(rt);
    return;
  }
  if (res.state === 'city_ended' && res.endedCity) {
    enterEndedCityState(rt, res.endedCity);
    return;
  }
  if (hasNotice) {
    rt.store.set({ ...latest, serverTimeOffsetMs: rt.serverTimeOffsetMs });
  }
}

function isBlockingHotInviteScreen(screen: StartFlowState['screen']): boolean {
  return screen === 'loading' || screen === 'privacy' || screen === 'session_conflict';
}

function isSubmittingNamingScreen(state: StartFlowState): boolean {
  return state.screen === 'naming' && state.submitting;
}

function canProcessHotInvite(cur: StartFlowState): boolean {
  if (isBlockingHotInviteScreen(cur.screen) || isSubmittingNamingScreen(cur)) return false;
  return !(cur.screen === 'city' && (cur.offline || cur.sessionId === null));
}

function isReservedHotInvite(res: EnterResult): boolean {
  return (
    res.state === 'new' && res.inviteOutcome?.status === 'reserved' && Boolean(res.invitedSlot)
  );
}

async function applyHotInviteOnNewPlayerScreen(
  rt: FlowRuntime,
  latest: PreviewScreenState | Extract<StartFlowState, { screen: 'naming' }>,
  code: string,
  res: EnterResult,
  hasNotice: boolean,
): Promise<void> {
  if (isSubmittingNamingScreen(latest)) return;
  const resolvedCode = res.inviteOutcome?.inviteCode ?? code;
  if (isReservedHotInvite(res)) {
    rt.pendingInviteCode = resolvedCode;
    enterInvitedNamingScreen(rt, res);
    return;
  }
  if (latest.screen === 'preview' && res.inviteOutcome?.status === 'slot_taken') {
    rt.pendingInviteCode = resolvedCode;
    await loadPreview(rt, {
      forcePreviousSlotTaken: true,
      canReturnToEnded: latest.canReturnToEnded,
    });
    return;
  }
  if (hasNotice) rt.store.set(latest);
}

async function applyHotInviteOutcomeByScreen(
  rt: FlowRuntime,
  latest: StartFlowState,
  code: string,
  res: EnterResult,
  hasNotice: boolean,
): Promise<void> {
  if (latest.screen === 'city') {
    applyHotInviteEnterOnActiveCity(rt, latest, res, hasNotice);
    return;
  }
  if (res.state === 'account_restricted') {
    enterAccountRestrictedState(rt);
    return;
  }
  if (latest.screen === 'city_ended') {
    if (hasNotice) rt.store.set(latest);
    return;
  }
  if (latest.screen === 'preview' || latest.screen === 'naming') {
    await applyHotInviteOnNewPlayerScreen(rt, latest, code, res, hasNotice);
  }
}

function syncHotInviteEnterMeta(rt: FlowRuntime, res: EnterResult): void {
  if (res.state !== 'active_city' || res.city !== undefined) {
    rt.lastEnter = res;
  }
  rt.myCity.syncProfileFromEnter(res);
  rt.onboarding.syncFromEnter(res);
  rt.serverTimeOffsetMs = res.serverTime - rt.now();
  if (res.adRuntime) {
    rt.adController.updateAdRuntime(res.adRuntime);
  }
}

function shouldSkipHotInvite(rt: FlowRuntime, code: string | null, cur: StartFlowState): boolean {
  if (!code || rt.disposed || rt.inFlightHotInviteCode !== null) return true;
  if (code === rt.lastConsumedInviteCode) return true;
  return !canProcessHotInvite(cur);
}

function isStaleHotInvite(rt: FlowRuntime, gen: number): boolean {
  return rt.disposed || rt.hotInviteGen !== gen;
}

async function finishHotInviteSuccess(
  rt: FlowRuntime,
  params: { readonly code: string; readonly startedOnCity: boolean; readonly res: EnterResult },
): Promise<void> {
  const { code, startedOnCity, res } = params;
  const latest = rt.store.get();
  if (isBlockingHotInviteScreen(latest.screen)) return;
  syncHotInviteEnterMeta(rt, res);
  if (startedOnCity || latest.screen !== 'city') {
    rt.lastConsumedInviteCode = code;
  }
  const notice = buildInviteOutcomeNotice(res.inviteOutcome);
  if (notice) rt.inviteNotice = notice;
  await applyHotInviteOutcomeByScreen(rt, latest, code, res, notice !== null);
}

async function runHandleReceiveInviteCode(rt: FlowRuntime, rawCode: string): Promise<void> {
  const code = normalizeValidInviteCode(rawCode);
  const cur = rt.store.get();
  if (shouldSkipHotInvite(rt, code, cur) || !code) return;

  const gen = ++rt.hotInviteGen;
  rt.inFlightHotInviteCode = code;
  const startedOnCity = cur.screen === 'city';
  try {
    const res = await rt.client.enter(CONFIG_VERSION, code, { hotInviteOnly: true });
    if (isStaleHotInvite(rt, gen)) return;
    await finishHotInviteSuccess(rt, { code, startedOnCity, res });
  } catch (error) {
    if (isStaleHotInvite(rt, gen)) return;
    const latest = rt.store.get();
    if (latest.screen === 'city') {
      handleCityFatalOrMaintenanceError(rt, latest.city, toGameClientError(error));
    }
  } finally {
    if (rt.hotInviteGen === gen) {
      rt.inFlightHotInviteCode = null;
    }
  }
}

function updateCityNeighborFriendStatus(
  rt: FlowRuntime,
  targetPlayerId: string,
  friendStatus: FriendRelationStatus,
  cooldownDaysLeft?: number,
): void {
  const cur = rt.store.get();
  if (cur.screen !== 'city' || cur.neighbors.length === 0) return;
  const nextNeighbors = updateNeighborFriendStatus(cur.neighbors, targetPlayerId, {
    friendStatus,
    ...(cooldownDaysLeft !== undefined ? { friendCooldownDaysLeft: cooldownDaysLeft } : {}),
  });
  if (nextNeighbors === cur.neighbors) return;
  rt.store.set({ ...cur, neighbors: nextNeighbors });
  if (rt.activeCitySession?.cityId === cur.city.cityId) {
    rt.activeCitySession.border.setNeighbors(nextNeighbors);
  }
}

function createControllerAccessorActions(rt: FlowRuntime) {
  return {
    getSyncController: () => rt.syncController,
    getCitySimSession: () => rt.activeCitySession?.session ?? null,
    getEconomyController: () => rt.activeCitySession?.economy ?? null,
    getLevelController: () => rt.activeCitySession?.level ?? null,
    getMailController: () => rt.activeCitySession?.mail ?? null,
    getBorderController: () => rt.activeCitySession?.border ?? null,
    getNotifySubscribeController: () => rt.notifySubscribe,
    getRewardedAdController: () => rt.adController,
    getOfflineReturnController: () => rt.activeCitySession?.offline.returnController ?? null,
    getOnboardingController: () => rt.onboarding.getOnboardingController(),
    getMyCityController: () => rt.myCity.controller,
    getSocialMapController: () => rt.socialMap,
  };
}

function createInviteNoticeActions(rt: FlowRuntime) {
  return {
    dismissInviteNotice() {
      if (rt.inviteNotice === null) return;
      rt.inviteNotice = null;
      rt.store.set(rt.store.get());
    },
    dismissReplacedTakenNotice() {
      const cur = rt.store.get();
      if (cur.screen !== 'city' || !cur.replacedTakenNotice) return;
      rt.store.set({ ...cur, replacedTakenNotice: null });
    },
    handleReceiveInviteCode: (code: string) => runHandleReceiveInviteCode(rt, code),
    updateNeighborFriendStatus: (
      targetPlayerId: string,
      friendStatus: FriendRelationStatus,
      cooldownDaysLeft?: number,
    ) => {
      updateCityNeighborFriendStatus(rt, targetPlayerId, friendStatus, cooldownDaysLeft);
    },
  };
}

function createUpdateAndSyncActions(rt: FlowRuntime) {
  return {
    handleAppUpdateReady() {
      if (rt.updateOverlay === 'required') return;
      rt.updateOverlay = 'optional';
      rt.updateReason = 'app_update';
      refreshOverlayState(rt, () => {
        rt.syncController?.notifyAppUpdateReady();
      });
    },

    dismissUpdateOverlay() {
      if (rt.updateOverlay !== 'optional') return;
      rt.updateOverlay = 'none';
      rt.updateReason = undefined;
      refreshOverlayState(rt, () => {
        rt.syncController?.dismissOptionalUpdate();
      });
    },

    applyAppUpdate() {
      rt.applyAppUpdate?.();
    },

    ...createInviteNoticeActions(rt),

    tick(nowMs: number) {
      rt.activeCitySession?.offline.stepCatchUpFrame();
      rt.syncController?.tick(nowMs);
      rt.myCity.observeActiveCityGameDay();
    },

    requestNeighbors: () => runRequestNeighbors(rt),

    ...createControllerAccessorActions(rt),

    setUiOfflineCardGate(patch: {
      readonly hasBlockingUiOverlay?: boolean;
      readonly isDrawingOnMap?: boolean;
    }) {
      rt.uiOfflineCardGate = { ...rt.uiOfflineCardGate, ...patch };
      syncOfflineCardGate(rt, rt.store.get());
    },

    dispose() {
      rt.disposed = true;
      invalidateHotInvite(rt, true);
      rt.unsubReceiveInvite?.();
      rt.unsubReceiveInvite = null;
      rt.socialMap.dispose();
      rt.myCity.dispose();
      rt.onboarding.dispose();
      rt.adController.dispose();
      resetNeighborLoading(rt);
      disposeSyncController(rt);
    },
  };
}

function saveLocalOnHideIfNeeded(rt: FlowRuntime, sync: SyncController, isDirty: boolean): void {
  const activeSim = rt.activeCitySession;
  if (!isDirty || rt.cloudStorage || !activeSim || activeSim.cityId !== rt.lastCity?.cityId) {
    return;
  }
  sync.saveManager.saveLocal(activeSim.session.exportSave(sync.getStatus().syncSeq));
}

function runHandleHide(rt: FlowRuntime): void {
  rt.hiddenAtMonoMs = rt.monotonicNow();
  const activeSim = rt.activeCitySession;
  if (activeSim?.offline.isCatchingUp()) {
    activeSim.offline.handleHide();
    return;
  }
  const sync = rt.syncController;
  if (!sync) return;
  const isDirty = sync.saveManager.isDirty();
  saveLocalOnHideIfNeeded(rt, sync, isDirty);
  if (isDirty || sync.getStatus().pendingBatchCount > 0) {
    void sync.onHide();
  }
  rt.myCity.triggerHideVisitSnapshotUpload(isDirty);
}

function createNamingAndSessionActions(rt: FlowRuntime) {
  return {
    setInputText(text: string) {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting) return;
      rt.store.set(buildNamingState({ ...cur, inputText: text, errorText: null }));
    },

    rollRandomName() {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting) return;
      const nextName = pickNextRandomCityName(rt, cur.inputText);
      rt.store.set(buildNamingState({ ...cur, inputText: nextName, errorText: null }));
    },

    backToPreview() {
      const cur = rt.store.get();
      if (cur.screen !== 'naming' || cur.submitting || !cur.canBackToPreview || !rt.lastPreview) {
        return;
      }
      restorePreviewState(rt, rt.lastPreview);
    },

    submitName: () => runSubmitName(rt),
    handleHide: () => {
      runHandleHide(rt);
    },

    handleShow: () => runHandleShow(rt),
    handleNetworkOnline: () => runHandleNetworkOnline(rt),
    verifySession: async () => {
      await runVerifySession(rt);
    },
    takeoverHere: () => runTakeoverHere(rt),

    async startNewCity() {
      const cur = rt.store.get();
      if (cur.screen !== 'city_ended' || cur.loadingNewCity) return;
      rt.store.set({ ...cur, loadingNewCity: true, errorText: null });
      await loadPreview(rt, { canReturnToEnded: true });
    },
  };
}

const DEFAULT_UNCONFIGURED_AD_PORT: RewardedVideoAdPort = {
  isRewardedVideoAdConfigured: () => false,
  showRewardedVideoAd: () => Promise.resolve({ status: 'unavailable', reason: 'no_unit_id' }),
};

function handleAdCreditsApplied(rt: FlowRuntime, credits: readonly PendingCredit[]): void {
  const active = rt.activeCitySession;
  const syncController = rt.syncController;
  if (!active || !syncController) return;
  const { xpAdded } = applyAdCreditsToSession({
    credits,
    cityId: active.cityId,
    session: active.session,
    syncController,
    appliedXpSeqs: active.appliedCreditXpSeqs,
    nowMs: serverNow(rt),
  });
  if (xpAdded <= 0) return;
  const cur = rt.store.get();
  if (cur.screen === 'city' && cur.city.cityId === active.cityId) {
    const state = active.session.getState();
    const nextCity: ActiveCityBootstrap = { ...cur.city, xp: state.xp, xpTotal: state.xpTotal };
    rt.lastCity = nextCity;
    rt.store.set({ ...cur, city: nextCity });
  }
}

function handleAdSpeedupApplied(rt: FlowRuntime, event: AdSpeedupAppliedEvent): void {
  const active = rt.activeCitySession;
  if (!active) return;
  applyConstructionSpeedupToSession({
    targetId: event.targetId,
    speedupSec: event.speedupSec,
    session: active.session,
    syncController: rt.syncController,
    nowMs: serverNow(rt),
  });
}

function handleAdSlotPreviewUpdated(rt: FlowRuntime, slotPreview: SlotPreviewResult): void {
  if (rt.rerollingSlot) return;
  const cur = rt.store.get();
  if (cur.screen !== 'preview') return;
  void enterPreviewFromResult(rt, slotPreview, { canReturnToEnded: cur.canReturnToEnded });
}

function handleAdMailUpdated(rt: FlowRuntime, mail: MailItem, mailVersion?: number): void {
  rt.activeCitySession?.mail.applyExternalMailUpdate(mail, mailVersion);
  const isResolvedLevel2Reward =
    mail.kind === 'level_reward' &&
    mail.payload.level === 2 &&
    (mail.rewardClaimed === true || mail.resolvedAt !== null);
  if (isResolvedLevel2Reward) {
    rt.onboarding.observeLevelRewardClaimed(2);
  }
}

function handleAdServerFatalOrMaintenance(rt: FlowRuntime, error: GameClientError): void {
  const cur = rt.store.get();
  if (cur.screen !== 'city') return;
  handleCityFatalOrMaintenanceError(rt, cur.city, error);
}

function attachFlowRewardedAd(rt: FlowRuntime, deps: StartFlowDependencies): RewardedAdController {
  return createRewardedAdController({
    client: deps.client,
    adPort: deps.adPort ?? DEFAULT_UNCONFIGURED_AD_PORT,
    getPlayerId: () => resolvePlayerId(rt),
    now: () => rt.now(),
    scheduleTimeout: deps.scheduleTimeout,
    cancelTimeout: deps.cancelTimeout,
    onApplyCredits: (credits) => {
      handleAdCreditsApplied(rt, credits);
    },
    onSpeedupApplied: (event) => {
      handleAdSpeedupApplied(rt, event);
    },
    onSlotPreviewUpdated: (slotPreview) => {
      handleAdSlotPreviewUpdated(rt, slotPreview);
    },
    onMailUpdated: (mail, mailVersion) => {
      handleAdMailUpdated(rt, mail, mailVersion);
    },
    onOfflineUpdated: (event) => {
      rt.activeCitySession?.offline.returnController.applyExternalOfflineUpdate(event);
    },
    onCityEnded: () => {
      if (rt.myCity.flushDeferredCityEndedIfReady()) return;
      const cur = rt.store.get();
      if (cur.screen === 'city_ended') return;
      if (cur.screen === 'city') {
        rt.myCity.handleMidPlayCityEnded(cur.city);
        return;
      }
      enterFallbackEndedCity(rt);
    },
    onSessionExpired: (error) => {
      rt.adController.abortInFlight();
      handleAdServerFatalOrMaintenance(rt, error);
    },
    onMaintenance: (error) => {
      handleAdServerFatalOrMaintenance(rt, error);
    },
  });
}

function attachFlowNotifySubscribe(
  rt: FlowRuntime,
  deps: StartFlowDependencies,
): NotifySubscribeController {
  return createNotifySubscribeController({
    requestSubscribeMessage: deps.requestSubscribeMessage,
    client: deps.client,
    storage: deps.storage,
    getPlayerId: () => resolvePlayerId(rt),
    getIsOnline: () => {
      const cur = rt.store.get();
      return cur.screen === 'city' ? !cur.offline && cur.sessionId !== null : true;
    },
  });
}

function wrapFlowStore(rt: FlowRuntime, rawStore: Store<StartFlowState>): Store<StartFlowState> {
  return {
    get: () => rawStore.get(),
    set: (next) => {
      const attached = attachUpdateOverlay(rt, next);
      rawStore.set(attached);
      syncOfflineCardGate(rt, attached);
    },
    subscribe: (listener) => rawStore.subscribe(listener),
  };
}

function isOfflineCardBlockingS2(rt: FlowRuntime): boolean {
  const cur = rt.store.get();
  if (cur.screen !== 'city') return false;
  if (rt.activeCitySession?.cityId === cur.city.cityId) {
    const snap = rt.activeCitySession.offline.returnController.getSnapshot();
    if (snap.hasQueuedCard || snap.catchUp.active) return true;
  }
  return (
    rt.pendingBootstrapClaim?.cityId === cur.city.cityId &&
    !isAllZeroOfflineClaimSummary(rt.pendingBootstrapClaim.claim)
  );
}

function handleMyCityHostServerError(rt: FlowRuntime, error: GameClientError): void {
  const cur = rt.store.get();
  if (cur.screen === 'city') {
    handleCityFatalOrMaintenanceError(rt, cur.city, error);
  } else if (error.code === 'ACCOUNT_RESTRICTED') {
    enterAccountRestrictedState(rt);
  } else if (error.code === 'CLIENT_OUTDATED' || error.code === 'CONFIG_OUTDATED') {
    triggerRequiredUpdate(
      rt,
      error.code === 'CLIENT_OUTDATED' ? 'client_outdated' : 'config_outdated',
    );
  }
}

function resetRuntimeForAccountRestart(rt: FlowRuntime): void {
  rt.selectToken += 1;
  invalidateHotInvite(rt, true);
  rt.adController.abortInFlight();
  rt.activeCitySession?.offline.clearForSessionExit();
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  rt.cachedTerrain = null;
  rt.lastEnter = null;
  rt.lastPreview = null;
  rt.lastEndedCity = null;
  rt.lastCity = null;
  rt.privacyReturnState = null;
  rt.cachedPlayerId = null;
  rt.pendingInviteCode = null;
  rt.inviteNotice = null;
  rt.onboarding.resetForAccountRestart();
  rt.socialMap.reset();
}

function cleanupActiveCityBeforeDeferredEnd(rt: FlowRuntime, cityId: string): void {
  rt.selectToken += 1;
  rt.activeCitySession?.offline.clearForSessionExit();
  invalidateHotInvite(rt);
  invalidateVerifySession(rt);
  resetNeighborLoading(rt);
  disposeSyncController(rt);
  clearEndedCityLocalArtifacts(rt, cityId);
}

function attachFlowMyCity(rt: FlowRuntime): StartFlowMyCityCoordinator {
  return createStartFlowMyCityCoordinator({
    client: rt.client,
    storage: rt.storage,
    binaryStorage: rt.binaryStorage,
    cloudStorage: rt.cloudStorage,
    store: rt.store,
    adController: rt.adController,
    getServerNowMs: () => serverNow(rt),
    getPlayerId: () => resolvePlayerId(rt),
    getActiveSession: () => rt.activeCitySession?.session ?? null,
    getSyncController: () => rt.syncController,
    getCachedTerrain: (cacheKey) =>
      rt.cachedTerrain?.cacheKey === cacheKey ? rt.cachedTerrain.data : null,
    getLastCity: () => rt.lastCity,
    getLastEndedCity: () => rt.lastEndedCity,
    setLastCity: (city) => {
      rt.lastCity = city;
    },
    setLastEndedCity: (ended) => {
      rt.lastEndedCity = ended;
    },
    isOfflineCardBlockingS2: () => isOfflineCardBlockingS2(rt),
    isCatchingUp: () => rt.activeCitySession?.offline.isCatchingUp() ?? false,
    isUpdateOverlayBlocking: () => rt.updateOverlay !== 'none',
    handleServerError: (error) => {
      handleMyCityHostServerError(rt, error);
    },
    enterEndedCityImmediate: (endedCity, media) => {
      enterEndedCityState(rt, endedCity, media);
    },
    cleanupActiveCityForDeferredEnd: (cityId) => {
      cleanupActiveCityBeforeDeferredEnd(rt, cityId);
    },
    resetAllRuntimeBeforeAccountRestart: () => {
      resetRuntimeForAccountRestart(rt);
    },
    restartAsNewPlayer: () => runStart(rt),
  });
}

function attachFlowSocialMap(rt: FlowRuntime, deps: StartFlowDependencies): SocialMapController {
  return createSocialMapController({
    client: deps.client,
    getIsOnline: () => {
      const cur = rt.store.get();
      if (cur.screen === 'city') return !cur.offline && cur.sessionId !== null;
      return cur.screen !== 'loading';
    },
    shareInviteCard: deps.shareInviteCard,
    downloadTempFile: deps.downloadTempFile,
    now: () => serverNow(rt),
    onFriendStatusChanged: (targetPlayerId, friendStatus, cooldownDaysLeft) => {
      updateCityNeighborFriendStatus(rt, targetPlayerId, friendStatus, cooldownDaysLeft);
    },
    onMailVersionUpdated: (mailVersion) => {
      void rt.activeCitySession?.mail.observeMailVersion(mailVersion);
    },
    onServerError: (error) => {
      handleMyCityHostServerError(rt, error);
    },
  });
}

function createInitialFlowSessionFlags() {
  return {
    lastEnter: null,
    lastPreview: null,
    lastEndedCity: null,
    lastCity: null,
    privacyReturnState: null,
    cachedTerrain: null,
    serverTimeOffsetMs: 0,
    hiddenAtMonoMs: null,
    terrainLoadToken: 0,
    neighborLoadToken: 0,
    selectToken: 0,
    verifyToken: 0,
    verifyingSession: false,
    reconnectingOffline: false,
    rerollingSlot: false,
    randomCursor: 0,
    pendingPrivacyResolvers: [] as ((agreed: boolean) => void)[],
    updateOverlay: 'none' as UpdateOverlayMode,
    launchInviteCodeConsumed: false,
    pendingInviteCode: null,
    inviteNotice: null,
    unsubReceiveInvite: null,
    hotInviteGen: 0,
    inFlightHotInviteCode: null,
    lastConsumedInviteCode: null,
    disposed: false,
    syncController: null,
    unsubSync: null,
    activeCitySession: null,
    pendingBaselineSave: null,
    pendingBootstrapClaim: null,
    pendingEntryReason: null,
    pendingReconnectAfterCatchUp: false,
    enteringOnlineCityId: null,
    uiOfflineCardGate: { hasBlockingUiOverlay: false, isDrawingOnMap: false },
    pendingRegionResults: new Map<string, Map<number, PendingRegionResultEntry>>(),
    enteredOfflineFromCache: false,
    cachedPlayerId: undefined,
  };
}

function createInitialFlowRuntimeState(deps: StartFlowDependencies): FlowRuntime {
  return {
    client: deps.client,
    storage: deps.storage,
    binaryStorage: deps.binaryStorage,
    cloudStorage: deps.cloudStorage,
    getLaunchInviteCode: deps.getLaunchInviteCode,
    applyAppUpdate: deps.applyAppUpdate,
    store: null as unknown as Store<StartFlowState>,
    now: deps.now ?? (() => Date.now()),
    monotonicNow: deps.monotonicNow ?? (() => performance.now()),
    perfNow: deps.perfNow,
    onOfflineCatchUpError: deps.onOfflineCatchUpError,
    randomIndex: deps.randomIndex,
    scheduleTimeout: deps.scheduleTimeout,
    cancelTimeout: deps.cancelTimeout,
    notifySubscribe: null as unknown as NotifySubscribeController,
    adController: null as unknown as RewardedAdController,
    myCity: null as unknown as StartFlowMyCityCoordinator,
    socialMap: null as unknown as SocialMapController,
    onboarding: null as unknown as StartFlowOnboardingCoordinator,
    ...createInitialFlowSessionFlags(),
  };
}

function createFlowRuntime(
  deps: StartFlowDependencies,
  rawStore: Store<StartFlowState>,
): FlowRuntime {
  const rt = createInitialFlowRuntimeState(deps);
  (rt as { store: Store<StartFlowState> }).store = wrapFlowStore(rt, rawStore);
  (rt as { notifySubscribe: NotifySubscribeController }).notifySubscribe =
    attachFlowNotifySubscribe(rt, deps);
  (rt as { adController: RewardedAdController }).adController = attachFlowRewardedAd(rt, deps);
  (rt as { myCity: StartFlowMyCityCoordinator }).myCity = attachFlowMyCity(rt);
  (rt as { socialMap: SocialMapController }).socialMap = attachFlowSocialMap(rt, deps);
  (rt as { onboarding: StartFlowOnboardingCoordinator }).onboarding =
    createStartFlowOnboardingCoordinator({
      client: deps.client,
      storage: deps.storage,
      notifySubscribe: rt.notifySubscribe,
      getAppEnvVersion: deps.getAppEnvVersion,
      reportAnalyticsEvent: deps.reportAnalyticsEvent,
      getPlayerId: () => resolvePlayerId(rt),
      getServerNowMs: () => serverNow(rt),
      isOnline: () => {
        const cur = rt.store.get();
        return cur.screen === 'city' ? !cur.offline && cur.sessionId !== null : true;
      },
      getActiveBorderController: () => rt.activeCitySession?.border ?? null,
    });
  if (deps.onReceiveInviteCode) {
    rt.unsubReceiveInvite = deps.onReceiveInviteCode((code) => {
      void runHandleReceiveInviteCode(rt, code);
    });
  }
  return rt;
}

/** 创建独立于 Pixi/DOM 的启动与开局状态机（L1 → L2 → A1/A1b → A2 → 1 级空城 / N1 / N2 / N3 / K1）。 */
export function createStartFlow(deps: StartFlowDependencies): StartFlowController {
  const rawStore = createStore<StartFlowState>(
    makeLoadingState('connecting', 0, '正在连接服务器...'),
  );
  const rt = createFlowRuntime(deps, rawStore);

  return {
    store: rt.store,
    start: () => runStart(rt),
    async retry() {
      const cur = rt.store.get();
      if (cur.screen !== 'loading' || !cur.canRetry) return;
      await runStart(rt);
    },
    ...createPrivacyActions(rt),
    ...createPreviewActions(rt),
    ...createNamingAndSessionActions(rt),
    ...createUpdateAndSyncActions(rt),
  };
}
