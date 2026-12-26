/** 主界面经济/等级/站内信交互协调：串联 C1/C2/C5/B3/B3b/H1/H2、顶栏徽章升级与平滑资金/破产倒计时刷新。 */

import type { PolicyTier } from '@city-link/protocol';
import type { LevelUnlockItem } from '@city-link/sim';
import {
  createEconomyController,
  type EconomyOverlayCategory,
  type EconomyViewModel,
  type TaxTierScope,
} from '../../game/economy-controller';
import type { LevelViewModel, RequestLevelUpSuccess } from '../../game/level-controller';
import type {
  MailViewModel,
  NoticeMailViewItem,
  PendingMailViewItem,
} from '../../game/mail-controller';
import type { OverlayStack } from '../overlay';
import type { EconomyViewController } from './city-data-views';
import { resolveConnectionStatus } from './city-hud';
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
    | 'getEconomyController'
    | 'getLevelController'
    | 'getMailController'
    | 'getBuildSyncSink'
    | 'frozenSim'
    | 'now'
  >;
  readonly onRefreshHudFromControllers: () => void;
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

/** 初始化主城关联的经济、等级与站内信控制器（若仅注入 simSession 则自动构造只读/调税经济控制器）。 */
export function attachFeatureControllersToRuntime(deps: CityFeatureBindingDeps): void {
  const { rt, actions } = deps;
  rt.levelController = pickController(actions.levelController, actions.getLevelController);
  rt.mailController = pickController(actions.mailController, actions.getMailController);
  const injectedEconomy = pickController(actions.economyController, actions.getEconomyController);
  if (injectedEconomy) {
    rt.economyController = injectedEconomy;
    return;
  }
  const simSession = rt.buildHost?.simSession;
  if (!simSession) return;
  rt.economyController = createEconomyController({
    session: simSession,
    syncController: actions.getBuildSyncSink?.(),
    now: () => resolveNowMs(deps),
  });
}

function closeRitualIfOpen(rt: CityScreenRuntime, layers: CityScreenLayers): void {
  if (!rt.levelUpRitual) return;
  rt.levelUpRitual.destroy();
  rt.levelUpRitual = null;
  layers.ritualLayer.removeChildren();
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
    },
  });
  rt.levelUpRitual = ritual;
  layers.ritualLayer.addChild(ritual.view);
  return ritual;
}

function triggerLevelUpFlow(deps: CityFeatureBindingDeps): void {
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

  void levelCtrl.requestLevelUp().then((outcome) => {
    if (!outcome.ok) {
      showNotice(rt, outcome.message);
      return;
    }
    applyLevelUpOutcomeToUi(deps, outcome, pendingBefore);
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

function handleNoticeMailPressed(deps: CityFeatureBindingDeps, item: NoticeMailViewItem): void {
  const { rt, overlayStack } = deps;
  void rt.mailController?.markNoticeRead(item.id);
  if (item.kind === 'announcement') return;
  if (item.targetX !== undefined && item.targetY !== undefined) {
    overlayStack.clearFullScreens();
    rt.mapView?.flyToTile(item.targetX, item.targetY);
  }
}

function handleBorderStubPressed(deps: CityFeatureBindingDeps, item: PendingMailViewItem): void {
  const { rt, overlayStack } = deps;
  const tx = typeof item.payload.targetX === 'number' ? item.payload.targetX : undefined;
  const ty = typeof item.payload.targetY === 'number' ? item.payload.targetY : undefined;
  overlayStack.clearFullScreens();
  if (tx !== undefined && ty !== undefined) {
    rt.mapView?.flyToTile(tx, ty);
  } else {
    rt.mapView?.flyToOverview();
  }
}

function buildOverlayCallbacks(deps: CityFeatureBindingDeps): Partial<CityOverlayHostOptions> {
  const { rt, economyViewCtrl } = deps;
  return {
    getEconomyViewModel: (): EconomyViewModel | undefined =>
      rt.economyController?.getEconomyViewModel(resolveNowMs(deps)),
    getLevelViewModel: (): LevelViewModel | undefined => rt.levelController?.getLevelViewModel(),
    getMailViewModel: (): MailViewModel | undefined =>
      rt.mailController?.getMailViewModel(resolveNowMs(deps)),
    getNowMs: () => resolveNowMs(deps),
    onOpenEconomyOverlay: (category: EconomyOverlayCategory) => {
      economyViewCtrl.open(category);
    },
    onSetTaxTier: (scope, tier) => {
      handleTaxTierChanged(deps, scope, tier);
    },
    onPressWatchVideoMoney: () => {
      showNotice(rt, '激励视频将在后续版本开放');
    },
    onRequestLevelUp: () => {
      triggerLevelUpFlow(deps);
    },
    onPressUnlockHelp: (item) => {
      showNotice(rt, `${item.name}（Lv${String(item.unlockLevel)} 解锁）`);
    },
    onPressNewCity: () => {
      showNotice(rt, '结束城市与开新城将在后续版本开放');
    },
    onClaimMailReward: (mailId) => {
      void rt.mailController?.claimLevelReward(mailId).then((res) => {
        if (!res.ok) {
          showNotice(rt, res.message);
          return;
        }
        deps.onRefreshHudFromControllers();
      });
    },
    onPressDoubleMailReward: () => {
      showNotice(rt, '激励视频翻倍将在后续版本开放');
    },
    onPressBorderStubMail: (item) => {
      handleBorderStubPressed(deps, item);
    },
    onRespondFriendRequest: (_item, accept) => {
      showNotice(rt, accept ? '好友功能将在后续版本开放' : '已忽略好友申请');
    },
    onPressNoticeMail: (item) => {
      handleNoticeMailPressed(deps, item);
    },
    onRetryMails: () => {
      void rt.mailController?.refreshMails(resolveNowMs(deps));
    },
  } as Partial<CityOverlayHostOptions>;
}

/** 构造主界面的经济、等级与站内信协调器。 */
export function createCityFeatureBindings(deps: CityFeatureBindingDeps): CityFeatureBindings {
  const { rt, layers, overlayStack } = deps;
  attachFeatureControllersToRuntime(deps);

  const unsubMail = rt.mailController?.store.subscribe((vm) => {
    deps.getOverlayHost().refreshActiveMail(vm, resolveNowMs(deps));
    if (rt.state.pendingMailCount !== vm.pendingCount) {
      rt.state = { ...rt.state, pendingMailCount: vm.pendingCount };
      deps.onRefreshHudFromControllers();
    }
  });

  const canBadgeLevelUpNow = (): boolean => {
    if (rt.levelController) return rt.levelController.getLevelViewModel().canLevelUp;
    if (rt.state.city.level >= 10) return false;
    return (
      rt.state.canLevelUp ??
      (rt.state.xpForNextLevel > 0 && rt.state.city.xp >= rt.state.xpForNextLevel)
    );
  };

  return {
    overlayCallbacks: buildOverlayCallbacks(deps),
    handlePressLevelBadge(anchor) {
      if (canBadgeLevelUpNow()) {
        triggerLevelUpFlow(deps);
        return;
      }
      rt.buildHost?.closeTray();
      overlayStack.togglePrimary({ kind: 'mini-card', id: 'level', meta: { anchor } });
    },
    handlePressMail() {
      rt.buildHost?.closeTray();
      overlayStack.pushFullScreen({ id: 'mail', title: '站内信' });
      void rt.mailController?.openMailbox(resolveNowMs(deps));
    },
    openLevelUpRitual: (params) => openRitualOnLayer(deps, params),
    closeLevelUpRitual: () => {
      closeRitualIfOpen(rt, layers);
    },
    stepSecondTick(nowMs) {
      if (!rt.economyController) return;
      const vm = rt.economyController.getEconomyViewModel(nowMs);
      rt.hud.updateMoney(vm.displayMoney);
      rt.hud.updateBankruptcy(
        vm.inBankruptcyProtection,
        Math.ceil(vm.bankruptcyRemainingMs / 1_000),
      );
    },
    stepFrame(deltaMs) {
      rt.hud.step(deltaMs);
      rt.levelUpRitual?.step(deltaMs);
    },
    dispose() {
      unsubMail?.();
      closeRitualIfOpen(rt, layers);
    },
  };
}
