/** 主城新手引导与首次“去接上”叠加层接线协调器。 */

import type { OnboardingSpotlightTarget } from '../../game/onboarding-controller';
import type { OverlayStack } from '../overlay';
import { computeCitySideSkipRect } from './city-hud';
import {
  type CityScreenLayers,
  type CityScreenRuntime,
  isAnyStandaloneViewOpen,
} from './city-screen-runtime';
import type { OnboardingTargetRect } from './onboarding-draw';
import { createOnboardingOverlay, type OnboardingOverlayHandle } from './onboarding-overlay';
import type { StartFlowUiActions, UiLayoutMetrics } from './types';

export interface CityOnboardingBindings {
  readonly overlay: OnboardingOverlayHandle;
  sync(): void;
  onCameraChange(): void;
  step(deltaMs: number): void;
  setPointerPhase(phase01: number | null): void;
  setOutroProgress(progress01: number): void;
  setOutroPaused(paused: boolean): void;
  dispose(): void;
}

function resolveSpotlightRect(
  rt: CityScreenRuntime,
  target: OnboardingSpotlightTarget,
): OnboardingTargetRect | null {
  if (target === 'build_button' || target === 'level_badge' || target === 'mail_button') {
    return rt.hud.getOnboardingTargetRect(target);
  }
  return rt.buildHost?.getOnboardingTrayTargetRect(target) ?? null;
}

function isOnboardingBlockedByFullScreen(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
): boolean {
  return (
    overlayStack.hasFullScreen() ||
    rt.levelUpRitual !== null ||
    Boolean(rt.myCityFlow?.isOpen()) ||
    Boolean(rt.socialMapFlow?.isOpen()) ||
    rt.s2Modal !== null ||
    isAnyStandaloneViewOpen(rt)
  );
}

function buildOnboardingOverlayDeps(
  metrics: UiLayoutMetrics,
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
) {
  return {
    metrics,
    getMapView: () => rt.mapView,
    getController: () => rt.onboardingController,
    getSpotlightRect: (target: OnboardingSpotlightTarget) => resolveSpotlightRect(rt, target),
    getSkipButtonRect: () =>
      rt.hud.getOnboardingTargetRect('skip_button') ??
      computeCitySideSkipRect(metrics, Math.max(0, rt.hud.row2BottomY - 28)),
    getRow2BottomY: () => rt.hud.row2BottomY,
    getTrayTopY: () => rt.buildHost?.getTrayTopY() ?? null,
    isInBuildMode: () => {
      const mode = rt.buildHost?.buildController.getMode();
      return mode === 'build' || mode === 'demolish';
    },
    hasActiveBuildPreview: () => rt.buildHost?.hasActiveBuildPreview() ?? false,
    isBlockedByFullScreen: () => isOnboardingBlockedByFullScreen(rt, overlayStack),
    getFirstConnectState: () =>
      rt.borderController?.getFirstConnectGuideState() ?? {
        stage: 'idle' as const,
        pairId: null,
        kind: null,
      },
    getFirstConnectAnchors: () => rt.buildHost?.getBorderConnectGuideAnchors() ?? null,
    onDismissFirstConnect: () => {
      rt.borderController?.dismissFirstConnectGuide();
    },
  };
}

/** 挂载新手引导控制器监听与双层引导视图（地图投影引导层 + HUD 遮罩/卡片/手指层）。 */
export function attachCityOnboardingBindings(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: CityScreenLayers;
  readonly overlayStack: OverlayStack;
  readonly actions: Pick<StartFlowUiActions, 'onboardingController' | 'getOnboardingController'>;
}): CityOnboardingBindings {
  const { metrics, rt, layers, overlayStack, actions } = params;
  rt.onboardingController =
    actions.onboardingController ?? actions.getOnboardingController?.() ?? null;

  const overlay = createOnboardingOverlay(buildOnboardingOverlayDeps(metrics, rt, overlayStack));
  layers.onboardingMapLayer.addChild(overlay.mapLayer);
  layers.onboardingHudLayer.addChild(overlay.hudLayer);

  const syncAll = () => {
    const vm = rt.onboardingController?.getViewModel();
    if (vm?.outroActive && rt.buildHost && rt.buildHost.buildController.getMode() !== 'idle') {
      rt.buildHost.buildController.exitBuildMode();
    }
    rt.hud.setOnboardingSkipVisible(Boolean(vm?.active && vm.showSkipButton));
    overlay.sync();
  };
  const unsubOnboarding = rt.onboardingController?.store.subscribe(syncAll);
  const unsubBorder = rt.borderController?.store.subscribe(() => {
    overlay.sync();
  });
  syncAll();

  return {
    overlay,
    sync: syncAll,
    onCameraChange: () => {
      overlay.onCameraChange();
    },
    step: (deltaMs) => {
      overlay.step(deltaMs);
    },
    setPointerPhase: (phase01) => {
      overlay.setPointerPhase(phase01);
    },
    setOutroProgress: (progress01) => {
      overlay.setOutroProgress(progress01);
    },
    setOutroPaused: (paused) => {
      overlay.setOutroPaused(paused);
    },
    dispose() {
      unsubOnboarding?.();
      unsubBorder?.();
      overlay.destroy();
    },
  };
}
