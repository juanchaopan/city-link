/**
 * 启动状态机的新手引导、首笔税时长上报（REQ-028）与首次“去接上”引导跨设备同步协调器。
 *
 * 将协议 v16 新增的新手引导相关逻辑独立出 `start-flow.ts`，保持主状态机结构整洁：
 * - 跟踪 `tutorialEnabled`（运营开关，缺省 true）、`playerCityCount`（建城时同步递增）；
 * - 同步 `enter` / `session.resume` 返回的 `guideConnectDone` 与本地待回写队列，
 *   并在联网恢复时静默补发一次 `account.completeConnectGuide`；
 * - 为当前在用城市挂载 `OnboardingController` 与 `FirstTaxReporter`，收口在线整点正税、
 *   离线收益收下正税、2 级升级奖励领取与 `guide_end` 订阅授权。
 */

import type {
  ActiveCityBootstrap,
  EnterResult,
  OfflineClaimSummary,
  SessionResumeResult,
} from '@city-link/protocol';
import type { TerrainData } from '@city-link/terrain/codec';
import type { GameClient } from '../net/game-client';
import type { BorderController } from './border-controller';
import type { CitySimSession } from './city-sim-types';
import {
  createFirstTaxReporter,
  type FirstTaxAnalyticsData,
  type FirstTaxEnvVersion,
  type FirstTaxReporter,
} from './first-tax-reporter';
import type { MailController } from './mail-controller';
import type { NotifySubscribeController } from './notify-subscribe';
import { computeOfflineClaimAmounts } from './offline-card-model';
import { createOnboardingController, type OnboardingController } from './onboarding-controller';
import {
  clearPendingConnectGuideSync,
  hasPendingConnectGuideSync,
  markFirstConnectStubGuideSeen,
  markPendingConnectGuideSync,
} from './player-hints';
import type { StartFlowStorage } from './start-flow-types';

export interface StartFlowOnboardingHost {
  readonly client: Pick<GameClient, 'completeConnectGuide'>;
  readonly storage: StartFlowStorage;
  readonly notifySubscribe: NotifySubscribeController;
  readonly getAppEnvVersion?: () => FirstTaxEnvVersion;
  readonly reportAnalyticsEvent?: (eventName: string, data: FirstTaxAnalyticsData) => void;
  getPlayerId(): string | null;
  getServerNowMs(): number;
  isOnline(): boolean;
  getActiveBorderController(): BorderController | null;
}

export interface AttachCityOnboardingParams {
  readonly city: ActiveCityBootstrap;
  readonly terrain: TerrainData;
  readonly session: CitySimSession;
  readonly mail: MailController;
  readonly saveManager?: { markDirty(): void };
  readonly isOnline: boolean;
}

export interface StartFlowOnboardingCoordinator {
  syncFromEnter(enter: EnterResult): void;
  syncFromResume(res: SessionResumeResult): void;
  onCityCreated(alreadyCreated: boolean, serverPlayerCityCount?: number): void;
  attachCity(params: AttachCityOnboardingParams): OnboardingController;
  detachCity(): void;
  getOnboardingController(): OnboardingController | null;
  completeConnectGuideToServer(): Promise<boolean>;
  setOnline(isOnline: boolean): void;
  observeOnlineTaxAccrual(taxAmount: number): void;
  observeOfflineClaimCollected(claim: OfflineClaimSummary): void;
  observeLevelRewardClaimed(rewardLevel: number | undefined): void;
  resetForAccountRestart(): void;
  dispose(): void;
}

interface OnboardingCoordinatorRuntime {
  readonly host: StartFlowOnboardingHost;
  tutorialEnabled: boolean;
  playerCityCount: number | null;
  serverGuideConnectDone: boolean;
  flushingConnectGuide: boolean;
  onboarding: OnboardingController | null;
  firstTaxReporter: FirstTaxReporter | null;
  unsubMailForOnboarding: (() => void) | null;
  disposed: boolean;
}

function hasUnclaimedLevel2RewardMail(mail: MailController): boolean {
  return mail
    .getMailViewModel()
    .pendingItems.some(
      (item) => item.kind === 'level_reward' && item.rewardLevel === 2 && !item.isClaimed,
    );
}

function isCoordinatorDisposed(rt: OnboardingCoordinatorRuntime): boolean {
  return rt.disposed;
}

async function sendCompleteConnectGuide(
  rt: OnboardingCoordinatorRuntime,
  playerId: string,
): Promise<boolean> {
  if (isCoordinatorDisposed(rt) || !rt.host.isOnline()) {
    markPendingConnectGuideSync(rt.host.storage, playerId);
    return false;
  }
  try {
    await rt.host.client.completeConnectGuide();
    if (!isCoordinatorDisposed(rt)) {
      rt.serverGuideConnectDone = true;
      markFirstConnectStubGuideSeen(rt.host.storage, playerId);
      clearPendingConnectGuideSync(rt.host.storage, playerId);
      rt.host.getActiveBorderController()?.syncServerConnectGuideDone(true);
    }
    return true;
  } catch {
    if (!isCoordinatorDisposed(rt)) {
      markPendingConnectGuideSync(rt.host.storage, playerId);
    }
    return false;
  }
}

function flushPendingSyncIfNeeded(rt: OnboardingCoordinatorRuntime): void {
  if (rt.disposed || rt.flushingConnectGuide || !rt.host.isOnline()) return;
  const playerId = rt.host.getPlayerId();
  if (!playerId) return;
  if (rt.serverGuideConnectDone) {
    clearPendingConnectGuideSync(rt.host.storage, playerId);
    return;
  }
  if (!hasPendingConnectGuideSync(rt.host.storage, playerId)) return;
  rt.flushingConnectGuide = true;
  void sendCompleteConnectGuide(rt, playerId).finally(() => {
    rt.flushingConnectGuide = false;
  });
}

function applyServerGuideConnectDone(
  rt: OnboardingCoordinatorRuntime,
  guideConnectDone: boolean | undefined,
): void {
  if (guideConnectDone === undefined) return;
  const playerId = rt.host.getPlayerId();
  if (guideConnectDone) {
    rt.serverGuideConnectDone = true;
    if (playerId) {
      markFirstConnectStubGuideSeen(rt.host.storage, playerId);
      clearPendingConnectGuideSync(rt.host.storage, playerId);
    }
    rt.host.getActiveBorderController()?.syncServerConnectGuideDone(true);
    return;
  }
  rt.serverGuideConnectDone = false;
  flushPendingSyncIfNeeded(rt);
}

function applyTutorialEnabled(
  rt: OnboardingCoordinatorRuntime,
  tutorialEnabled: boolean | undefined,
): void {
  if (tutorialEnabled === undefined) return;
  rt.tutorialEnabled = tutorialEnabled;
  rt.onboarding?.setTutorialEnabled(tutorialEnabled);
}

function applyPositiveTax(rt: OnboardingCoordinatorRuntime, taxAmount: number): void {
  if (rt.disposed || taxAmount <= 0) return;
  rt.onboarding?.onPositiveTaxReceived();
  rt.firstTaxReporter?.reportIfEligible({
    taxAmount,
    serverTimeMs: rt.host.getServerNowMs(),
  });
}

function detachCityInRuntime(rt: OnboardingCoordinatorRuntime): void {
  rt.unsubMailForOnboarding?.();
  rt.unsubMailForOnboarding = null;
  rt.onboarding?.dispose();
  rt.onboarding = null;
  rt.firstTaxReporter = null;
}

function isMailListReadyForOnboarding(city: ActiveCityBootstrap, mail: MailController): boolean {
  if (mail.hasLoadedServerMails()) return true;
  return (city.mailVersion ?? 0) === 0 && !mail.getMailViewModel().isLoading;
}

function attachCityInRuntime(
  rt: OnboardingCoordinatorRuntime,
  params: AttachCityOnboardingParams,
): OnboardingController {
  detachCityInRuntime(rt);
  const { city, terrain, session, mail, saveManager, isOnline } = params;
  const onboarding = createOnboardingController({
    terrain,
    getState: () => session.getState(),
    getConfig: () => session.getConfig(),
    getClimate: () => session.getClimate(),
    saveManager,
    initialTutorialEnabled: rt.tutorialEnabled,
    initialIsOnline: isOnline,
    hasUnclaimedLevel2Reward: () => hasUnclaimedLevel2RewardMail(mail),
    isMailListLoaded: () => isMailListReadyForOnboarding(city, mail),
    onGuideEnd: () => {
      void rt.host.notifySubscribe.triggerSubscribe('guide_end');
    },
  });

  let wasMailLoaded = mail.hasLoadedServerMails();
  rt.unsubMailForOnboarding = mail.store.subscribe(() => {
    if (rt.disposed || rt.onboarding !== onboarding) return;
    const loadedNow = mail.hasLoadedServerMails();
    if (!wasMailLoaded && loadedNow) {
      wasMailLoaded = true;
      onboarding.reconcile();
    }
  });

  const firstTaxReporter = createFirstTaxReporter({
    getState: () => session.getState(),
    getPlayerCityCount: () => rt.playerCityCount,
    getCityCreatedAtMs: () => city.createdAt,
    getAppEnvVersion: () => rt.host.getAppEnvVersion?.() ?? 'web',
    reportAnalyticsEvent: (eventName, data) => {
      rt.host.reportAnalyticsEvent?.(eventName, data);
    },
    markDirty: () => {
      saveManager?.markDirty();
    },
  });

  rt.onboarding = onboarding;
  rt.firstTaxReporter = firstTaxReporter;
  return onboarding;
}

function syncServerMetaInRuntime(
  rt: OnboardingCoordinatorRuntime,
  meta: {
    readonly playerCityCount?: number;
    readonly tutorialEnabled?: boolean;
    readonly guideConnectDone?: boolean;
  },
): void {
  if (meta.playerCityCount !== undefined) {
    rt.playerCityCount = meta.playerCityCount;
  }
  applyTutorialEnabled(rt, meta.tutorialEnabled);
  applyServerGuideConnectDone(rt, meta.guideConnectDone);
}

function recordCityCreatedInRuntime(
  rt: OnboardingCoordinatorRuntime,
  alreadyCreated: boolean,
  serverPlayerCityCount?: number,
): void {
  if (serverPlayerCityCount !== undefined) {
    rt.playerCityCount = serverPlayerCityCount;
    return;
  }
  if (alreadyCreated) {
    if (rt.playerCityCount === null || rt.playerCityCount === 0) {
      rt.playerCityCount = 1;
    }
    return;
  }
  rt.playerCityCount = (rt.playerCityCount ?? 0) + 1;
}

function createInitialCoordinatorRuntime(
  host: StartFlowOnboardingHost,
): OnboardingCoordinatorRuntime {
  return {
    host,
    tutorialEnabled: true,
    playerCityCount: null,
    serverGuideConnectDone: false,
    flushingConnectGuide: false,
    onboarding: null,
    firstTaxReporter: null,
    unsubMailForOnboarding: null,
    disposed: false,
  };
}

function resetCoordinatorForRestart(rt: OnboardingCoordinatorRuntime): void {
  detachCityInRuntime(rt);
  rt.tutorialEnabled = true;
  rt.playerCityCount = null;
  rt.serverGuideConnectDone = false;
  rt.flushingConnectGuide = false;
}

/** 创建启动状态机的新手引导、首笔税上报与首次接线头跨设备同步协调器。 */
export function createStartFlowOnboardingCoordinator(
  host: StartFlowOnboardingHost,
): StartFlowOnboardingCoordinator {
  const rt = createInitialCoordinatorRuntime(host);
  return {
    syncFromEnter: (enter) => {
      syncServerMetaInRuntime(rt, enter);
    },
    syncFromResume: (res) => {
      syncServerMetaInRuntime(rt, res);
    },
    onCityCreated: (alreadyCreated, serverPlayerCityCount) => {
      recordCityCreatedInRuntime(rt, alreadyCreated, serverPlayerCityCount);
    },
    attachCity: (params) => attachCityInRuntime(rt, params),
    detachCity: () => {
      detachCityInRuntime(rt);
    },
    getOnboardingController: () => rt.onboarding,
    completeConnectGuideToServer: async () => {
      const playerId = rt.host.getPlayerId();
      return playerId ? sendCompleteConnectGuide(rt, playerId) : false;
    },
    setOnline(isOnline) {
      rt.onboarding?.setOnline(isOnline);
      if (isOnline) flushPendingSyncIfNeeded(rt);
    },
    observeOnlineTaxAccrual: (taxAmount) => {
      applyPositiveTax(rt, taxAmount);
    },
    observeOfflineClaimCollected(claim) {
      const amounts = computeOfflineClaimAmounts(claim);
      if (amounts.taxAmount > 0) applyPositiveTax(rt, amounts.taxAmount);
    },
    observeLevelRewardClaimed(rewardLevel) {
      if (rewardLevel === 2) rt.onboarding?.onLevel2RewardClaimed();
    },
    resetForAccountRestart: () => {
      resetCoordinatorForRestart(rt);
    },
    dispose() {
      rt.disposed = true;
      detachCityInRuntime(rt);
    },
  };
}
