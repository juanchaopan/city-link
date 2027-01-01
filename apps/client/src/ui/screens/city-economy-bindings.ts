/** 主界面经济/等级/站内信交互协调：串联 C1/C2/C5/B3/B3b/H1/H2、顶栏徽章升级与平滑资金/破产倒计时刷新。 */

import type { BorderPortKind, EdgeDirection, PolicyTier } from '@city-link/protocol';
import { getBorderTileCoord, type LevelUnlockItem } from '@city-link/sim';
import type {
  EconomyOverlayCategory,
  EconomyViewModel,
  TaxTierScope,
} from '../../game/economy-controller';
import { type HelpPageId, resolveHelpPageForUnlockItem } from '../../game/help-catalog';
import type { LevelViewModel, RequestLevelUpSuccess } from '../../game/level-controller';
import type {
  MailViewModel,
  NoticeMailViewItem,
  PendingMailViewItem,
} from '../../game/mail-controller';
import { TUTORIAL_STEP } from '../../game/onboarding-controller';
import { formatCardMoney } from '../format';
import type { OverlayStack } from '../overlay';
import { readAdTouchpointSnapshot } from './ad-touchpoint-ui';
import type { EconomyViewController } from './city-data-views';
import { resolveBadgeCanLevelUp, resolveConnectionStatus } from './city-hud';
import type { CityOverlayHost, CityOverlayHostOptions } from './city-overlays';
import type { CityScreenLayers, CityScreenRuntime } from './city-screen-runtime';
import { createLevelUpRitual, type LevelUpRitualHandle } from './level-up-ritual';
import type { StartFlowUiActions, UiLayoutMetrics } from './types';

export interface LevelUpRitualOpenParams {
  readonly level: number;
  readonly ritualUnlocks: readonly LevelUnlockItem[];
  readonly rewardGranted: boolean;
  readonly pendingMailCountBefore?: number;
  readonly initialProgress?: number;
  readonly paused?: boolean;
}

export interface CityFeatureBindings {
  readonly overlayCallbacks: Partial<CityOverlayHostOptions>;
  handlePressLevelBadge(anchor: { readonly x: number; readonly y: number }): void;
  handlePressMail(): void;
  openLevelUpRitual(params: LevelUpRitualOpenParams): LevelUpRitualHandle;
  closeLevelUpRitual(): void;
  stepSecondTick(nowMs: number): void;
  stepFrame(deltaMs: number): void;
  dispose(): void;
}

export interface CityFeatureBindingDeps {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: CityScreenLayers;
  readonly overlayStack: OverlayStack;
  readonly getOverlayHost: () => CityOverlayHost;
  readonly economyViewCtrl: EconomyViewController;
  readonly actions: Pick<
    StartFlowUiActions,
    | 'economyController'
    | 'levelController'
    | 'mailController'
    | 'borderController'
    | 'notifySubscribeController'
    | 'adController'
    | 'socialMapController'
    | 'getEconomyController'
    | 'getLevelController'
    | 'getMailController'
    | 'getBorderController'
    | 'getNotifySubscribeController'
    | 'getRewardedAdController'
    | 'getSocialMapController'
    | 'frozenSim'
    | 'now'
  >;
  readonly onRefreshHudFromControllers: () => void;
  readonly onOpenHelpPage?: (pageId: HelpPageId) => void;
  readonly onOpenEndCityConfirm?: () => void;
}

function resolveNowMs(deps: CityFeatureBindingDeps): number {
  return (
    deps.rt.state.clockNowMs ??
    (deps.actions.now?.() ?? Date.now()) + deps.rt.state.serverTimeOffsetMs
  );
}

function showNotice(rt: CityScreenRuntime, message: string): void {
  rt.buildHost?.showNotice(message);
}

function pickController<T>(
  direct: T | undefined,
  getter: (() => T | undefined) | undefined,
): T | null {
  return direct ?? getter?.() ?? null;
}

/** 将外部注入的经济、等级、站内信、边界与激励视频控制器挂载到运行时（缺省经济控制器在 buildHost 挂载后回退创建）。 */
export function attachFeatureControllersToRuntime(deps: CityFeatureBindingDeps): void {
  const { rt, actions } = deps;
  rt.levelController = pickController(actions.levelController, actions.getLevelController);
  rt.mailController = pickController(actions.mailController, actions.getMailController);
  rt.economyController = pickController(actions.economyController, actions.getEconomyController);
  rt.borderController = pickController(actions.borderController, actions.getBorderController);
  rt.adController = pickController(actions.adController, actions.getRewardedAdController);
  rt.socialMapController = pickController(
    actions.socialMapController,
    actions.getSocialMapController,
  );
}

function closeRitualIfOpen(rt: CityScreenRuntime, layers: CityScreenLayers): void {
  if (!rt.levelUpRitual) return;
  rt.levelUpRitual.destroy();
  rt.levelUpRitual = null;
  layers.ritualLayer.removeChildren();
  rt.onOfflineGateChanged?.();
  rt.onOnboardingUiChanged?.();
}

function openRitualOnLayer(
  deps: CityFeatureBindingDeps,
  params: LevelUpRitualOpenParams,
): LevelUpRitualHandle {
  const { rt, layers, metrics, overlayStack } = deps;
  closeRitualIfOpen(rt, layers);
  overlayStack.dismissPrimaryOverlay();
  rt.buildHost?.closeTray();
  const pendingBefore =
    params.pendingMailCountBefore ??
    rt.mailController?.getMailViewModel(resolveNowMs(deps)).pendingCount ??
    rt.state.pendingMailCount;

  const ritual = createLevelUpRitual({
    metrics,
    level: params.level,
    ritualUnlocks: params.ritualUnlocks,
    rewardGranted: params.rewardGranted,
    pendingMailCountBefore: pendingBefore,
    initialProgress: params.initialProgress ?? (deps.actions.frozenSim ? 1 : 0),
    paused: params.paused ?? Boolean(deps.actions.frozenSim),
    onClose: () => {
      closeRitualIfOpen(rt, layers);
      if (params.level === 2) {
        rt.onboardingController?.onLevelUpRitualClosed(params.rewardGranted);
      }
    },
  });
  rt.levelUpRitual = ritual;
  layers.ritualLayer.addChild(ritual.view);
  rt.onOfflineGateChanged?.();
  rt.onOnboardingUiChanged?.();
  return ritual;
}

interface DisposalGuard {
  isDisposed(): boolean;
}

function refreshLevelCardIfOpen(deps: CityFeatureBindingDeps): void {
  const { rt, overlayStack } = deps;
  if (overlayStack.getState().primary?.id !== 'level') return;
  deps.getOverlayHost().syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
}

function refreshTopMiniCardOnBankruptcyToggle(deps: CityFeatureBindingDeps): void {
  const { rt, overlayStack } = deps;
  const primary = overlayStack.getState().primary;
  if (primary?.kind !== 'mini-card') return;
  if (
    primary.id === 'money' ||
    primary.id === 'level' ||
    primary.id === 'population' ||
    primary.id === 'satisfaction'
  ) {
    deps.getOverlayHost().syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
  }
}

function triggerLevelUpFlow(deps: CityFeatureBindingDeps, guard: DisposalGuard): void {
  const { rt } = deps;
  const disconnected = resolveConnectionStatus(rt.state) !== 'online';
  if (disconnected) {
    showNotice(rt, '需联网才能升级');
    return;
  }
  const levelCtrl = rt.levelController;
  if (!levelCtrl) {
    showNotice(rt, '升级服务未就绪');
    return;
  }
  const pendingBefore =
    rt.mailController?.getMailViewModel(resolveNowMs(deps)).pendingCount ??
    rt.state.pendingMailCount;

  const pending = levelCtrl.requestLevelUp();
  refreshLevelCardIfOpen(deps);
  void pending
    .then((outcome) => {
      if (guard.isDisposed()) return;
      if (!outcome.ok) {
        showNotice(rt, outcome.message);
        refreshLevelCardIfOpen(deps);
        return;
      }
      applyLevelUpOutcomeToUi(deps, outcome, pendingBefore);
    })
    .catch(() => {
      if (guard.isDisposed()) return;
      showNotice(rt, '升级失败，请稍后重试');
      refreshLevelCardIfOpen(deps);
    });
}

function applyLevelUpOutcomeToUi(
  deps: CityFeatureBindingDeps,
  outcome: RequestLevelUpSuccess,
  pendingBefore: number,
): void {
  const { rt } = deps;
  rt.state = {
    ...rt.state,
    city: { ...rt.state.city, level: outcome.level, xp: outcome.xp, xpTotal: outcome.xpTotal },
    canLevelUp: rt.levelController?.getLevelViewModel().canLevelUp ?? false,
    hasNewBuildCards: rt.levelController?.hasAnyUnseenNewTag() ?? rt.state.hasNewBuildCards,
  };
  deps.onRefreshHudFromControllers();
  openRitualOnLayer(deps, {
    level: outcome.level,
    ritualUnlocks: outcome.ritualUnlocks,
    rewardGranted: outcome.rewardGranted,
    pendingMailCountBefore: pendingBefore,
  });
}

function handleTaxTierChanged(
  deps: CityFeatureBindingDeps,
  scope: TaxTierScope,
  tier: PolicyTier,
): void {
  const { rt, overlayStack } = deps;
  const ctrl = rt.economyController;
  if (!ctrl) return;
  const result = ctrl.setTaxTier(scope, tier);
  if (result.changed) {
    rt.mapView?.triggerTaxFeedback(result.affectedClasses, tier);
  }
  if (overlayStack.getState().primary?.id === 'money') {
    deps.getOverlayHost().syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
  }
}

const VALID_EDGES = new Set<EdgeDirection>(['N', 'E', 'S', 'W']);

function parseBorderLocationPayload(payload: Record<string, unknown> | undefined): {
  readonly pairId?: string;
  readonly kind?: BorderPortKind;
  readonly edge?: EdgeDirection;
  readonly cell?: number;
  readonly targetX?: number;
  readonly targetY?: number;
} {
  if (!payload) return {};
  const pairId = typeof payload.pairId === 'string' ? payload.pairId : undefined;
  const kind: BorderPortKind | undefined =
    payload.kind === 'highway' || payload.kind === 'rail' ? payload.kind : undefined;
  const edge: EdgeDirection | undefined =
    typeof payload.edge === 'string' && VALID_EDGES.has(payload.edge as EdgeDirection)
      ? (payload.edge as EdgeDirection)
      : undefined;
  const cell = typeof payload.cell === 'number' ? payload.cell : undefined;
  const targetX = typeof payload.targetX === 'number' ? payload.targetX : undefined;
  const targetY = typeof payload.targetY === 'number' ? payload.targetY : undefined;
  return { pairId, kind, edge, cell, targetX, targetY };
}

function resolvePayloadCoord(
  loc: ReturnType<typeof parseBorderLocationPayload>,
): { readonly x: number; readonly y: number } | null {
  if (loc.targetX !== undefined && loc.targetY !== undefined) {
    return { x: loc.targetX, y: loc.targetY };
  }
  return loc.edge && loc.cell !== undefined ? getBorderTileCoord(loc.edge, loc.cell) : null;
}

function matchesNoticePort(
  port: { readonly pairId: string; readonly kind: BorderPortKind; readonly cell: number },
  loc: ReturnType<typeof parseBorderLocationPayload>,
): boolean {
  const pairMatch = !loc.pairId || port.pairId === loc.pairId;
  const kindMatch = !loc.kind || port.kind === loc.kind;
  const cellMatch = loc.cell === undefined || port.cell === loc.cell;
  return pairMatch && kindMatch && cellMatch;
}

function searchNoticeBorderInSummaries(
  summaries: readonly {
    readonly edge: EdgeDirection;
    readonly ports: readonly {
      readonly pairId: string;
      readonly kind: BorderPortKind;
      readonly edge: EdgeDirection;
      readonly cell: number;
    }[];
  }[],
  loc: ReturnType<typeof parseBorderLocationPayload>,
): { readonly x: number; readonly y: number } | null {
  for (const summary of summaries) {
    if (loc.edge && summary.edge !== loc.edge) continue;
    const hit = summary.ports.find((port) => matchesNoticePort(port, loc));
    if (hit) return getBorderTileCoord(hit.edge, hit.cell);
  }
  return null;
}

function resolveNoticeBorderCoord(
  deps: CityFeatureBindingDeps,
  loc: ReturnType<typeof parseBorderLocationPayload>,
): { readonly x: number; readonly y: number } | null {
  const border = deps.rt.borderController;
  if (!border) return null;
  const nowMs = resolveNowMs(deps);
  if (loc.pairId && loc.kind) {
    const direct = border.getPortDisplay(loc.pairId, loc.kind, nowMs);
    if (direct) return getBorderTileCoord(direct.edge, direct.cell);
  }
  if (!loc.pairId && !loc.edge) return null;
  return searchNoticeBorderInSummaries(border.getEdgeSummaries(nowMs), loc);
}

function handleNoticeMailPressed(deps: CityFeatureBindingDeps, item: NoticeMailViewItem): void {
  const { rt, overlayStack } = deps;
  void rt.mailController?.markNoticeRead(item.id).catch(() => undefined);
  if (item.kind === 'announcement') return;
  const loc = parseBorderLocationPayload(item.payload);
  const coord =
    item.targetX !== undefined && item.targetY !== undefined
      ? { x: item.targetX, y: item.targetY }
      : (resolvePayloadCoord(loc) ?? resolveNoticeBorderCoord(deps, loc));
  if (coord) {
    overlayStack.clearFullScreens();
    rt.mapView?.flyToTile(coord.x, coord.y);
  }
}

function handleBorderStubPressed(deps: CityFeatureBindingDeps, item: PendingMailViewItem): void {
  const { rt, overlayStack } = deps;
  const loc = parseBorderLocationPayload(item.payload);
  overlayStack.clearFullScreens();
  if (
    rt.buildHost &&
    (loc.pairId !== undefined || loc.edge !== undefined || loc.targetX !== undefined)
  ) {
    rt.buildHost.flyToBorderPortAndOpenG2(loc);
    return;
  }
  const coord = resolvePayloadCoord(loc);
  if (coord) rt.mapView?.flyToTile(coord.x, coord.y);
  else rt.mapView?.flyToOverview();
}

function completeLevel2RewardOnboardingAndCloseMail(
  deps: CityFeatureBindingDeps,
  wasWaitingLevel2Reward: boolean,
): void {
  const { rt, overlayStack } = deps;
  const triggered = rt.onboardingController?.onLevel2RewardClaimed() === true;
  const vm = rt.onboardingController?.getViewModel();
  if (triggered || (wasWaitingLevel2Reward && vm?.outroActive && vm.outroReason === 'completed')) {
    overlayStack.clearFullScreens();
  }
}

function handleClaimMailReward(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  mailId: string,
): void {
  const { rt, actions } = deps;
  const wasWaitingLevel2Reward =
    rt.onboardingController?.getViewModel().tutorialStep === TUTORIAL_STEP.CLAIM_LEVEL2_REWARD;
  const pending = rt.mailController?.claimLevelReward(mailId);
  if (!pending) return;
  void pending
    .then((res) => {
      if (guard.isDisposed()) return;
      if (!res.ok) {
        showNotice(rt, res.message);
        return;
      }
      deps.onRefreshHudFromControllers();
      if (res.mail.payload.level === 2) {
        completeLevel2RewardOnboardingAndCloseMail(deps, wasWaitingLevel2Reward);
      }
      // start-flow 创建的 mailController 已通过 onLevelRewardClaimed 触发订阅；
      // 仅当外部单独注入 mailController + notifySubscribeController 时由此处兜底触发，避免重复。
      if (!res.alreadyClaimed && actions.mailController && actions.notifySubscribeController) {
        void actions.notifySubscribeController.triggerSubscribe('claim_level_reward');
      }
    })
    .catch(() => {
      if (guard.isDisposed()) return;
      showNotice(rt, '领取奖励失败，请稍后重试');
    });
}

function stepEconomySecondTick(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  nowMs: number,
): void {
  const { rt } = deps;
  if (guard.isDisposed() || !rt.economyController) return;
  const hud = rt.economyController.getHudSnapshot(nowMs);
  const prevInProt = Boolean(rt.state.inBankruptcyProtection);
  const prevSec = rt.state.bankruptcyRemainingSec ?? 0;
  if (prevInProt !== hud.inBankruptcyProtection || prevSec !== hud.bankruptcyRemainingSec) {
    rt.state = {
      ...rt.state,
      inBankruptcyProtection: hud.inBankruptcyProtection,
      bankruptcyRemainingSec: hud.bankruptcyRemainingSec,
    };
    rt.buildHost?.syncBankruptcyHud(hud.inBankruptcyProtection, hud.bankruptcyRemainingSec);
  }
  if (!rt.isOfflineMoneyRollActive?.()) {
    rt.hud.updateMoney(hud.displayMoney);
  }
  rt.hud.updateBankruptcy(hud.inBankruptcyProtection, hud.bankruptcyRemainingSec);
  if (prevInProt !== hud.inBankruptcyProtection) {
    refreshTopMiniCardOnBankruptcyToggle(deps);
  }
}

function handleWatchVideoMoney(deps: CityFeatureBindingDeps, guard: DisposalGuard): void {
  const { rt } = deps;
  if (!rt.adController) {
    showNotice(rt, '激励视频服务未就绪');
    return;
  }
  const isOnline = resolveConnectionStatus(rt.state) === 'online';
  void rt.adController
    .trigger({
      purpose: 'video_money',
      cityId: rt.state.city.cityId,
      isOnline,
      cityLevel: rt.state.city.level,
    })
    .then((outcome) => {
      if (guard.isDisposed()) return;
      if (outcome.status === 'completed' && outcome.mode === 'free_claim' && outcome.credit) {
        rt.hud.showMoneyFloat(`+${formatCardMoney(outcome.credit.amount)}`);
        deps.onRefreshHudFromControllers();
        return;
      }
      if (outcome.status === 'failed') {
        showNotice(rt, outcome.userMessage);
      }
    });
}

function isPendingLevel2RewardMail(rt: CityScreenRuntime, mailId: string, nowMs: number): boolean {
  const item = rt.mailController
    ?.getMailViewModel(nowMs)
    .pendingItems.find((entry) => entry.id === mailId);
  return item?.kind === 'level_reward' && item.rewardLevel === 2;
}

function applyCompletedDoubleMailReward(
  deps: CityFeatureBindingDeps,
  outcome: Extract<
    Awaited<ReturnType<NonNullable<CityScreenRuntime['adController']>['trigger']>>,
    { readonly status: 'completed' }
  >,
  isTargetLevel2Reward: boolean,
  wasWaitingLevel2Reward: boolean,
): void {
  const { rt, actions } = deps;
  if (outcome.mail) {
    rt.mailController?.applyExternalMailUpdate(outcome.mail, outcome.mailVersion);
  }
  const isLevel2Reward =
    isTargetLevel2Reward ||
    (outcome.mail?.kind === 'level_reward' && outcome.mail.payload.level === 2);
  if (isLevel2Reward) {
    completeLevel2RewardOnboardingAndCloseMail(deps, wasWaitingLevel2Reward);
  }
  deps.onRefreshHudFromControllers();
  const sub = pickController(
    actions.notifySubscribeController,
    actions.getNotifySubscribeController,
  );
  void sub?.triggerSubscribe('claim_level_reward');
}

function handleDoubleMailReward(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  mailId: string,
): void {
  const { rt } = deps;
  if (!rt.adController) {
    showNotice(rt, '激励视频服务未就绪');
    return;
  }
  const wasWaitingLevel2Reward =
    rt.onboardingController?.getViewModel().tutorialStep === TUTORIAL_STEP.CLAIM_LEVEL2_REWARD;
  const isTargetLevel2Reward = isPendingLevel2RewardMail(rt, mailId, resolveNowMs(deps));
  const isOnline = resolveConnectionStatus(rt.state) === 'online';
  void rt.adController
    .trigger({
      purpose: 'double_level_reward',
      cityId: rt.state.city.cityId,
      targetId: mailId,
      isOnline,
      cityLevel: rt.state.city.level,
    })
    .then((outcome) => {
      if (guard.isDisposed()) return;
      if (outcome.status === 'completed') {
        applyCompletedDoubleMailReward(deps, outcome, isTargetLevel2Reward, wasWaitingLevel2Reward);
        return;
      }
      if (outcome.status === 'failed') {
        showNotice(rt, outcome.userMessage);
      }
    });
}

function readFriendRequesterId(payload: Record<string, unknown>): string | null {
  const req = payload.requesterPlayerId;
  if (typeof req === 'string' && req.length > 0) return req;
  const from = payload.fromPlayerId;
  return typeof from === 'string' && from.length > 0 ? from : null;
}

function handleRespondFriendRequestMail(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  item: PendingMailViewItem,
  accept: boolean,
): void {
  const { rt } = deps;
  const social = rt.socialMapController;
  const requesterId = readFriendRequesterId(item.payload);
  if (!social || !requesterId) {
    showNotice(rt, accept ? '好友服务未就绪' : '已忽略好友申请');
    return;
  }
  void social.respondFriendRequest(requesterId, accept, item.id).then((res) => {
    if (guard.isDisposed()) return;
    if (!res.ok) {
      showNotice(rt, res.message);
      return;
    }
    showNotice(rt, accept ? '已同意好友申请' : '已拒绝好友申请');
  });
}

function handleSendNeighborFriendRequest(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  targetPlayerId: string,
  acceptReceived: boolean,
): void {
  const { rt } = deps;
  const social = rt.socialMapController;
  if (!social) {
    showNotice(rt, '好友服务未就绪');
    return;
  }
  const pending = acceptReceived
    ? social.respondFriendRequest(targetPlayerId, true)
    : social.sendFriendRequest(targetPlayerId);
  void pending.then((res) => {
    if (guard.isDisposed()) return;
    if (!res.ok) {
      showNotice(rt, res.message);
      return;
    }
    if (res.friendStatus === 'accepted') showNotice(rt, '已成为好友');
    else if (res.friendStatus === 'pending_sent') showNotice(rt, '已发送好友申请');
    deps.getOverlayHost().syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
  });
}

function handleVisitNeighborCity(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
  cityId: string,
): void {
  const { rt, overlayStack } = deps;
  const social = rt.socialMapController;
  if (!social) {
    showNotice(rt, '参观服务未就绪');
    return;
  }
  overlayStack.dismissPrimaryOverlay();
  void social.openVisit(cityId, 'full', 'city').then((res) => {
    if (guard.isDisposed() || res.ok) return;
    showNotice(rt, res.message);
  });
}

function buildAdTouchpointGetters(deps: CityFeatureBindingDeps): Partial<CityOverlayHostOptions> {
  const { rt } = deps;
  const readAd = (purpose: 'video_money' | 'double_level_reward') =>
    readAdTouchpointSnapshot(rt.adController, purpose, {
      isOnline: resolveConnectionStatus(rt.state) === 'online',
      cityLevel: rt.state.city.level,
    });
  return {
    getVideoMoneyTouchpoint: () => readAd('video_money'),
    getDoubleRewardTouchpoint: () => readAd('double_level_reward'),
    getNowMs: () => resolveNowMs(deps),
  };
}

function buildSocialOverlayCallbacks(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
): Partial<CityOverlayHostOptions> {
  return {
    onRespondFriendRequest: (item, accept) => {
      handleRespondFriendRequestMail(deps, guard, item, accept);
    },
    onSendFriendRequest: (targetPlayerId) => {
      handleSendNeighborFriendRequest(deps, guard, targetPlayerId, false);
    },
    onAcceptFriendRequest: (requesterPlayerId) => {
      handleSendNeighborFriendRequest(deps, guard, requesterPlayerId, true);
    },
    onVisitNeighborCity: (cityId) => {
      handleVisitNeighborCity(deps, guard, cityId);
    },
    getFriendActionInFlightIds: () =>
      deps.rt.socialMapController?.getViewModel().friendActionInFlightIds ?? [],
  };
}

function buildOverlayCallbacks(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
): Partial<CityOverlayHostOptions> {
  const { rt, economyViewCtrl } = deps;
  return {
    getEconomyViewModel: (): EconomyViewModel | undefined =>
      rt.economyController?.getEconomyViewModel(resolveNowMs(deps)),
    getLevelViewModel: (): LevelViewModel | undefined => rt.levelController?.getLevelViewModel(),
    getMailViewModel: (): MailViewModel | undefined =>
      rt.mailController?.getMailViewModel(resolveNowMs(deps)),
    ...buildAdTouchpointGetters(deps),
    ...buildSocialOverlayCallbacks(deps, guard),
    onOpenEconomyOverlay: (category: EconomyOverlayCategory) => {
      economyViewCtrl.open(category);
    },
    onSetTaxTier: (scope, tier) => {
      handleTaxTierChanged(deps, scope, tier);
    },
    onPressWatchVideoMoney: () => {
      handleWatchVideoMoney(deps, guard);
    },
    onRequestLevelUp: () => {
      triggerLevelUpFlow(deps, guard);
    },
    onPressUnlockHelp: (item) => {
      if (deps.onOpenHelpPage) deps.onOpenHelpPage(resolveHelpPageForUnlockItem(item.id));
      else showNotice(rt, `${item.name}（Lv${String(item.unlockLevel)} 解锁）`);
    },
    onPressNewCity: () => {
      if (deps.onOpenEndCityConfirm) deps.onOpenEndCityConfirm();
      else showNotice(rt, '结束城市与开新城将在后续版本开放');
    },
    onClaimMailReward: (mailId) => {
      handleClaimMailReward(deps, guard, mailId);
    },
    onPressDoubleMailReward: (mailId) => {
      handleDoubleMailReward(deps, guard, mailId);
    },
    onPressBorderStubMail: (item) => {
      handleBorderStubPressed(deps, item);
    },
    onPressNoticeMail: (item) => {
      handleNoticeMailPressed(deps, item);
    },
    onRetryMails: () => {
      void rt.mailController?.refreshMails(resolveNowMs(deps)).catch(() => undefined);
    },
  };
}

function syncOpenMoneyCardForAdChange(deps: CityFeatureBindingDeps, isPending: boolean): void {
  const { rt, overlayStack } = deps;
  if (overlayStack.getState().primary?.id !== 'money') return;
  if (isPending) {
    overlayStack.dismissPrimaryOverlay();
    return;
  }
  deps.getOverlayHost().syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
}

function syncUiForAdControllerChange(deps: CityFeatureBindingDeps): void {
  const { rt, overlayStack } = deps;
  const pending = rt.adController?.getPendingMoney() ?? null;
  const isPending = pending?.phase === 'pending';
  rt.hud.setPendingMoneySpinner(isPending);
  rt.adPendingFx?.syncState(pending);
  syncOpenMoneyCardForAdChange(deps, isPending);

  const topFs = overlayStack.getState().fullScreens.at(-1);
  if (topFs?.id === 'mail' && rt.mailController) {
    const nowMs = resolveNowMs(deps);
    deps.getOverlayHost().refreshActiveMail(rt.mailController.getMailViewModel(nowMs), nowMs);
  }
}

function bindFeatureStoreSubscriptions(
  deps: CityFeatureBindingDeps,
  guard: DisposalGuard,
): () => void {
  const { rt } = deps;
  const unsubMail = rt.mailController?.store.subscribe((vm) => {
    if (guard.isDisposed()) return;
    deps.getOverlayHost().refreshActiveMail(vm, resolveNowMs(deps));
    if (rt.state.pendingMailCount !== vm.pendingCount) {
      rt.state = { ...rt.state, pendingMailCount: vm.pendingCount };
      deps.onRefreshHudFromControllers();
    }
  });
  const unsubAd = rt.adController?.subscribe(() => {
    if (!guard.isDisposed()) syncUiForAdControllerChange(deps);
  });
  let prevFriendInFlightKey = (
    rt.socialMapController?.getViewModel().friendActionInFlightIds ?? []
  ).join(',');
  const unsubSocial = rt.socialMapController?.store.subscribe((socialVm) => {
    if (guard.isDisposed()) return;
    const nextKey = socialVm.friendActionInFlightIds.join(',');
    if (nextKey === prevFriendInFlightKey) return;
    prevFriendInFlightKey = nextKey;
    const topFs = deps.overlayStack.getState().fullScreens.at(-1);
    if (topFs?.id === 'mail' && rt.mailController) {
      const nowMs = resolveNowMs(deps);
      deps.getOverlayHost().refreshActiveMail(rt.mailController.getMailViewModel(nowMs), nowMs);
    }
  });
  return () => {
    unsubMail?.();
    unsubAd?.();
    unsubSocial?.();
  };
}

/** 构造主界面的经济、等级与站内信协调器。 */
export function createCityFeatureBindings(deps: CityFeatureBindingDeps): CityFeatureBindings {
  const { rt, layers, overlayStack } = deps;
  attachFeatureControllersToRuntime(deps);
  let disposed = false;
  const guard: DisposalGuard = { isDisposed: () => disposed };
  const disposeSubscriptions = bindFeatureStoreSubscriptions(deps, guard);

  const canBadgeLevelUpNow = (): boolean =>
    rt.levelController
      ? rt.levelController.getLevelViewModel().canLevelUp
      : resolveBadgeCanLevelUp(rt.state);

  return {
    overlayCallbacks: buildOverlayCallbacks(deps, guard),
    handlePressLevelBadge(anchor) {
      if (canBadgeLevelUpNow()) {
        triggerLevelUpFlow(deps, guard);
        return;
      }
      rt.buildHost?.closeTray();
      overlayStack.togglePrimary({ kind: 'mini-card', id: 'level', meta: { anchor } });
    },
    handlePressMail() {
      rt.buildHost?.closeTray();
      overlayStack.pushFullScreen({ id: 'mail', title: '站内信' });
      void rt.mailController?.openMailbox(resolveNowMs(deps)).catch(() => undefined);
    },
    openLevelUpRitual: (params) => openRitualOnLayer(deps, params),
    closeLevelUpRitual: () => {
      closeRitualIfOpen(rt, layers);
    },
    stepSecondTick: (nowMs) => {
      stepEconomySecondTick(deps, guard, nowMs);
    },
    stepFrame(deltaMs) {
      rt.hud.step(deltaMs);
      rt.levelUpRitual?.step(deltaMs);
    },
    dispose() {
      disposed = true;
      disposeSubscriptions();
      closeRitualIfOpen(rt, layers);
    },
  };
}
