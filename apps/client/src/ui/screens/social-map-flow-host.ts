/**
 * 地区地图（I1 / I1b）、全国地图（I2）与参观模式（I3 / I3a / I3b / I3c）统一宿主：
 * 订阅 `SocialMapController.store`，按 `activeView` 在主城顶层无缝切换对应整屏并通知主城暂停底层地图交互。
 */

import { Container } from 'pixi.js';
import type {
  SocialMapActiveView,
  SocialMapController,
  SocialMapViewModel,
} from '../../game/social-map-types';
import { createCountryMapScreen, type CountryMapScreenHandle } from './country-map-screen';
import { createRegionMapScreen, type RegionMapScreenHandle } from './region-map-screen';
import type { ScreenView, UiLayoutMetrics, WheelZoomInput } from './types';
import { createVisitModeScreen, type VisitModeScreenHandle } from './visit-mode-screen';

export interface SocialMapFlowHostOptions {
  readonly metrics: UiLayoutMetrics;
  readonly controller: SocialMapController;
  readonly isOnline: () => boolean;
  readonly now?: () => number;
  readonly instant?: boolean;
  readonly onOpenStateChanged?: (open: boolean) => void;
}

export interface SocialMapFlowHost {
  readonly view: Container;
  isOpen(): boolean;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
  destroy(): void;
}

function mountRegionView(
  options: SocialMapFlowHostOptions,
  vm: SocialMapViewModel,
): RegionMapScreenHandle {
  const { controller } = options;
  return createRegionMapScreen({
    metrics: options.metrics,
    initialViewModel: vm,
    isOnline: options.isOnline,
    now: options.now,
    instant: options.instant,
    callbacks: {
      onBack: () => {
        controller.closeMap();
      },
      onRetry: () => {
        void controller.refreshRegionMap();
      },
      onSelectCity: (slotId) => {
        controller.selectRegionCity(slotId);
      },
      onSelectHold: (slotId, isCross) => {
        controller.selectRegionHold(slotId, isCross);
      },
      onSelectFriend: (playerId) => {
        controller.selectFriend(playerId);
      },
      onClearSelection: () => {
        controller.clearSelection();
      },
      onInviteSlot: (slotId) => {
        void controller.inviteSlot(slotId);
      },
      onSendFriendRequest: (playerId) => {
        void controller.sendFriendRequest(playerId);
      },
      onAcceptFriendRequest: (playerId) => {
        void controller.respondFriendRequest(playerId, true);
      },
      onOpenVisit: (cityId, mode) => {
        void controller.openVisit(cityId, mode, 'region');
      },
      onOpenCountryMap: () => {
        void controller.openCountryMap();
      },
      onDismissNotice: () => {
        controller.clearNotice();
        controller.clearLastShareFeedback();
      },
    },
  });
}

function mountCountryView(
  options: SocialMapFlowHostOptions,
  vm: SocialMapViewModel,
): CountryMapScreenHandle {
  const { controller } = options;
  return createCountryMapScreen({
    metrics: options.metrics,
    initialViewModel: vm,
    callbacks: {
      onBack: () => {
        controller.returnToRegionMap();
      },
      onRetry: () => {
        void controller.openCountryMap();
      },
      onSelectRegion: (regionId) => {
        controller.selectCountryRegion(regionId);
      },
      onDismissNotice: () => {
        controller.clearNotice();
      },
    },
  });
}

function mountVisitView(
  options: SocialMapFlowHostOptions,
  vm: SocialMapViewModel,
): VisitModeScreenHandle {
  const { controller } = options;
  const visit = vm.visit;
  if (!visit) {
    throw new Error('mountVisitView called without visit state');
  }
  return createVisitModeScreen({
    metrics: options.metrics,
    initialVisit: visit,
    friendActionInFlightIds: vm.friendActionInFlightIds,
    notice: vm.notice,
    isOnline: options.isOnline,
    instant: options.instant,
    callbacks: {
      onBack: () => {
        controller.closeVisit();
      },
      onRetry: () => {
        const cur = controller.getViewModel().visit;
        if (cur) void controller.openVisit(cur.cityId, cur.mode, cur.returnTarget);
      },
      onToggleProfilePopover: (open) => {
        controller.toggleVisitProfilePopover(open);
      },
      onSendFriendRequest: (playerId) => {
        void controller.sendFriendRequest(playerId);
      },
      onAcceptFriendRequest: (playerId) => {
        void controller.respondFriendRequest(playerId, true);
      },
      onSwitchToFull: () => {
        void controller.switchVisitToFull();
      },
      onDismissNotice: () => {
        controller.clearNotice();
      },
    },
  });
}

interface SocialHostRuntime {
  readonly view: Container;
  readonly options: SocialMapFlowHostOptions;
  activeKind: SocialMapActiveView;
  activeScreen: ScreenView | null;
  regionHandle: RegionMapScreenHandle | null;
  countryHandle: CountryMapScreenHandle | null;
  visitHandle: VisitModeScreenHandle | null;
  lastOpen: boolean;
  disposed: boolean;
}

function clearHostActiveScreen(rt: SocialHostRuntime): void {
  rt.regionHandle = null;
  rt.countryHandle = null;
  rt.visitHandle = null;
  if (rt.activeScreen) {
    rt.view.removeChild(rt.activeScreen.view);
    rt.activeScreen.destroy();
    rt.activeScreen = null;
  }
  rt.activeKind = 'none';
}

function updateActiveSocialScreen(
  rt: SocialHostRuntime,
  kind: SocialMapActiveView,
  vm: SocialMapViewModel,
): void {
  if (kind === 'region') rt.regionHandle?.update(vm);
  else if (kind === 'country') rt.countryHandle?.update(vm);
  else if (kind === 'visit' && vm.visit) {
    rt.visitHandle?.update(vm.visit, vm.friendActionInFlightIds, vm.notice);
  }
}

function mountNextSocialScreen(
  rt: SocialHostRuntime,
  kind: SocialMapActiveView,
  vm: SocialMapViewModel,
): void {
  if (kind === 'region') {
    rt.regionHandle = mountRegionView(rt.options, vm);
    rt.activeScreen = rt.regionHandle;
  } else if (kind === 'country') {
    rt.countryHandle = mountCountryView(rt.options, vm);
    rt.activeScreen = rt.countryHandle;
  } else if (kind === 'visit' && vm.visit) {
    rt.visitHandle = mountVisitView(rt.options, vm);
    rt.activeScreen = rt.visitHandle;
  }
  rt.activeKind = kind;
  if (rt.activeScreen) rt.view.addChild(rt.activeScreen.view);
}

function syncHostFromViewModel(rt: SocialHostRuntime, vm: SocialMapViewModel): void {
  if (rt.disposed) return;
  const nextKind: SocialMapActiveView =
    vm.activeView === 'visit' && !vm.visit ? 'none' : vm.activeView;
  if (nextKind === rt.activeKind && rt.activeScreen) {
    updateActiveSocialScreen(rt, nextKind, vm);
    return;
  }
  clearHostActiveScreen(rt);
  mountNextSocialScreen(rt, nextKind, vm);
  const nextOpen = rt.activeKind !== 'none';
  if (nextOpen !== rt.lastOpen) {
    rt.lastOpen = nextOpen;
    rt.options.onOpenStateChanged?.(nextOpen);
  }
}

/** 创建挂载在主城顶层的 I1/I1b/I2/I3/I3a/I3b/I3c 整屏导航宿主。 */
export function createSocialMapFlowHost(options: SocialMapFlowHostOptions): SocialMapFlowHost {
  const view = new Container();
  view.label = 'social-map-flow-host';
  const rt: SocialHostRuntime = {
    view,
    options,
    activeKind: 'none',
    activeScreen: null,
    regionHandle: null,
    countryHandle: null,
    visitHandle: null,
    lastOpen: false,
    disposed: false,
  };

  syncHostFromViewModel(rt, options.controller.getViewModel());
  const unsubscribe = options.controller.store.subscribe((vm) => {
    syncHostFromViewModel(rt, vm);
  });

  return {
    view,
    isOpen: () => rt.activeKind !== 'none',
    tickFrame(deltaMs) {
      rt.activeScreen?.tickFrame?.(deltaMs);
    },
    handleWheelZoom(event) {
      rt.activeScreen?.handleWheelZoom?.(event);
    },
    handlePointerCancel(pointerId) {
      rt.activeScreen?.handlePointerCancel?.(pointerId);
    },
    destroy() {
      if (rt.disposed) return;
      rt.disposed = true;
      unsubscribe();
      clearHostActiveScreen(rt);
      view.destroy({ children: true });
    },
  };
}
