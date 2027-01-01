/**
 * 主界面离线回来协调层（B2 / B2a / B2b / B2c / B2d / B2e / B2f）：
 * - 订阅 OfflineReturnController 快照，统一驱动 B2a 进度条、B2* 离线卡片与 B2f 收下动效；
 * - 同步补算期间交互锁定与卡片阻塞门控（hasBlockingUiOverlay / isDrawingOnMap）；
 * - 驱动 B2f 600 ms 资金滚动并在动效结束后调用 notifyCollectFxFinished() 触发 B5 订阅授权。
 */

import type { Container } from 'pixi.js';
import type { OfflineCatchUpUiState } from '../../game/offline-catch-up-runner';
import type {
  OfflineCardViewModel,
  OfflineReturnController,
  OfflineReturnSnapshot,
} from '../../game/offline-return-controller';
import type { OverlayStack } from '../overlay';
import type { AdPendingFxPoint } from './ad-pending-fx';
import {
  type CityScreenLayers,
  type CityScreenRuntime,
  isAnyStandaloneViewOpen,
} from './city-screen-runtime';
import { createOfflineCatchUpBar, type OfflineCatchUpBarHandle } from './offline-catchup-bar';
import {
  createOfflineCollectFxLayer,
  type OfflineCollectFxHandle,
  type OfflineCollectFxStaticFrameOptions,
} from './offline-collect-fx';
import { createOfflineReturnCardHost, type OfflineReturnCardHost } from './offline-return-card';
import type { StartFlowUiActions, UiLayoutMetrics } from './types';

export interface CityOfflineBindings {
  syncFromCityState(): void;
  syncGateState(): void;
  isCityInteractionLocked(): boolean;
  isMapInputBlocked(): boolean;
  isMoneyRollActive(): boolean;
  setCatchUpPreview(progressPercent: number | null): void;
  setCardPreview(vm: OfflineCardViewModel | null): void;
  setCollectFxPreview(options: OfflineCollectFxStaticFrameOptions | null): void;
  stepFrame(deltaMs: number): void;
  dispose(): void;
}

export interface CityOfflineBindingDeps {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: CityScreenLayers;
  readonly overlayStack: OverlayStack;
  readonly actions: Pick<
    StartFlowUiActions,
    | 'offlineReturnController'
    | 'getOfflineReturnController'
    | 'onOfflineCardGateChange'
    | 'frozenSim'
  >;
  readonly onInteractionLockChanged: (locked: boolean) => void;
}

interface OfflineBindingsRuntime {
  readonly deps: CityOfflineBindingDeps;
  readonly controller: OfflineReturnController | null;
  readonly catchUpBar: OfflineCatchUpBarHandle;
  readonly cardHost: OfflineReturnCardHost;
  readonly collectFx: OfflineCollectFxHandle;
  lastHandledFxId: number;
  cardPreviewActive: boolean;
  lastGateHasOverlay: boolean | null;
  lastGateIsDrawing: boolean | null;
  disposed: boolean;
}

function resolveBuildingScreenPoint(
  rt: CityScreenRuntime,
  buildingId: number,
): AdPendingFxPoint | null {
  if (!rt.mapView || !rt.buildHost) return null;
  const building = rt.buildHost.simSession.getState().buildings.get(buildingId);
  if (!building) return null;
  const cx = building.anchorX + building.width * 0.5;
  const cy = building.anchorY + building.depth * 0.5;
  return rt.mapView.tileToScreen(cx, cy, false);
}

function hasBuildOverlayOrActiveMode(rt: CityScreenRuntime): boolean {
  const host = rt.buildHost;
  if (!host) return false;
  return host.hasBlockingOverlay() || host.buildController.getMode() !== 'idle';
}

function computeHasBlockingUiOverlay(rt: CityScreenRuntime, overlayStack: OverlayStack): boolean {
  return (
    overlayStack.hasAnyOverlay() ||
    Boolean(rt.myCityFlow?.isOpen()) ||
    Boolean(rt.socialMapFlow?.isOpen()) ||
    rt.s2Modal !== null ||
    isAnyStandaloneViewOpen(rt) ||
    rt.levelUpRitual !== null ||
    hasBuildOverlayOrActiveMode(rt)
  );
}

function reportGateState(obr: OfflineBindingsRuntime): void {
  if (obr.disposed) return;
  const { rt, overlayStack, actions } = obr.deps;
  const hasBlockingUiOverlay = computeHasBlockingUiOverlay(rt, overlayStack);
  const isDrawingOnMap = Boolean(rt.buildHost?.isDrawingOnMap());
  if (hasBlockingUiOverlay === obr.lastGateHasOverlay && isDrawingOnMap === obr.lastGateIsDrawing) {
    return;
  }
  obr.lastGateHasOverlay = hasBlockingUiOverlay;
  obr.lastGateIsDrawing = isDrawingOnMap;
  const patch = { hasBlockingUiOverlay, isDrawingOnMap };
  if (actions.onOfflineCardGateChange) {
    actions.onOfflineCardGateChange(patch);
  } else {
    obr.controller?.setGateState(patch);
  }
}

function dismissOverlaysOnLock(deps: CityOfflineBindingDeps): void {
  deps.overlayStack.dismissPrimaryOverlay();
  deps.rt.buildHost?.closeTray();
  if (deps.rt.buildHost?.hasBlockingOverlay()) {
    deps.rt.buildHost.dismissOverlay();
  }
}

function applySnapshotFromController(
  obr: OfflineBindingsRuntime,
  snap: OfflineReturnSnapshot,
): void {
  if (obr.disposed) return;
  obr.catchUpBar.syncState(snap.catchUp);
  if (!obr.cardPreviewActive) {
    obr.cardHost.syncViewModel(snap.visibleCard);
  }

  const prevLocked = Boolean(obr.deps.rt.state.cityInteractionLocked);
  if (snap.cityInteractionLocked !== prevLocked) {
    if (snap.cityInteractionLocked) dismissOverlaysOnLock(obr.deps);
    obr.deps.onInteractionLockChanged(snap.cityInteractionLocked);
  }

  const fx = snap.pendingCollectFx;
  if (fx && fx.eventId !== obr.lastHandledFxId) {
    obr.lastHandledFxId = fx.eventId;
    obr.controller?.acknowledgeCollectFx(fx.eventId);
    obr.collectFx.play(fx);
  }
}

function triggerCardAction(obr: OfflineBindingsRuntime, action: 'double' | 'extend'): void {
  const ctrl = obr.controller;
  if (!ctrl || obr.disposed) return;
  const pending = action === 'double' ? ctrl.triggerDouble() : ctrl.triggerExtend();
  void pending.then((outcome) => {
    if (obr.disposed || !outcome) return;
    if (outcome.status === 'failed' && outcome.userMessage) {
      obr.deps.rt.buildHost?.showNotice(outcome.userMessage);
    }
  });
}

function mountOfflineLayers(
  layers: CityScreenLayers,
  catchUpView: Container,
  collectFxView: Container,
  cardView: Container,
): void {
  layers.offlineCatchUpLayer.addChild(catchUpView);
  layers.offlineCollectFxLayer.addChild(collectFxView);
  layers.offlineCardLayer.addChild(cardView);
}

function syncCatchUpFromStateIfNeeded(
  obr: OfflineBindingsRuntime,
  stateCatchUp: OfflineCatchUpUiState | undefined,
): void {
  if (obr.controller) return;
  obr.catchUpBar.syncState(stateCatchUp);
}

function createOfflineBindingsRuntime(deps: CityOfflineBindingDeps): OfflineBindingsRuntime {
  const { metrics, rt, layers, actions } = deps;
  const controller =
    actions.offlineReturnController ?? actions.getOfflineReturnController?.() ?? null;
  const catchUpBar = createOfflineCatchUpBar(metrics, rt.hud.row2BottomY);
  const obr: OfflineBindingsRuntime = {
    deps,
    controller,
    catchUpBar,
    cardHost: null as unknown as OfflineReturnCardHost,
    collectFx: null as unknown as OfflineCollectFxHandle,
    lastHandledFxId: 0,
    cardPreviewActive: false,
    lastGateHasOverlay: null,
    lastGateIsDrawing: null,
    disposed: false,
  };
  (obr as { collectFx: OfflineCollectFxHandle }).collectFx = createOfflineCollectFxLayer({
    metrics,
    getTargetPoint: () => rt.hud.getMoneyPillTargetPoint(),
    getBuildingScreenPoint: (id) => resolveBuildingScreenPoint(rt, id),
    onMoneyRoll: (moneyFen) => {
      rt.hud.updateMoney(moneyFen);
    },
    onFinished: () => {
      if (!obr.disposed) void controller?.notifyCollectFxFinished();
    },
  });
  (obr as { cardHost: OfflineReturnCardHost }).cardHost = createOfflineReturnCardHost(metrics, {
    onPressDouble: () => {
      triggerCardAction(obr, 'double');
    },
    onPressExtend: () => {
      triggerCardAction(obr, 'extend');
    },
    onPressCollect: () => {
      if (!obr.disposed) void controller?.collect();
    },
    instant: actions.frozenSim,
  });
  mountOfflineLayers(layers, catchUpBar.view, obr.collectFx.view, obr.cardHost.view);
  return obr;
}

/** 创建主界面离线回来协调器并把 B2a / B2* / B2f 视图挂入对应图层。 */
export function createCityOfflineBindings(deps: CityOfflineBindingDeps): CityOfflineBindings {
  const obr = createOfflineBindingsRuntime(deps);
  const { rt, actions } = deps;
  const unsub = obr.controller?.store.subscribe((snap) => {
    applySnapshotFromController(obr, snap);
  });
  if (obr.controller) {
    applySnapshotFromController(obr, obr.controller.getSnapshot());
  } else {
    syncCatchUpFromStateIfNeeded(obr, rt.state.offlineCatchUp);
  }

  return {
    syncFromCityState() {
      syncCatchUpFromStateIfNeeded(obr, rt.state.offlineCatchUp);
    },
    syncGateState: () => {
      reportGateState(obr);
    },
    isCityInteractionLocked: () =>
      Boolean(rt.state.cityInteractionLocked) ||
      Boolean(obr.controller?.getSnapshot().cityInteractionLocked),
    isMapInputBlocked: () =>
      obr.cardHost.getAnimationState().visible ||
      Boolean(obr.controller?.getSnapshot().mapInputBlocked),
    isMoneyRollActive: () => obr.collectFx.isMoneyRollActive(),
    setCatchUpPreview: (progressPercent) => {
      obr.catchUpBar.setStaticPreview(progressPercent);
    },
    setCardPreview: (vm) => {
      obr.cardPreviewActive = vm !== null;
      obr.cardHost.syncViewModel(vm);
    },
    setCollectFxPreview: (options) => {
      obr.collectFx.setStaticFrame(options);
    },
    stepFrame(deltaMs) {
      obr.catchUpBar.step(deltaMs);
      obr.cardHost.step(deltaMs);
      obr.collectFx.update(deltaMs);
    },
    dispose() {
      obr.disposed = true;
      unsub?.();
      actions.onOfflineCardGateChange?.({ hasBlockingUiOverlay: false, isDrawingOnMap: false });
      obr.catchUpBar.destroy();
      obr.cardHost.destroy();
      obr.collectFx.destroy();
    },
  };
}
