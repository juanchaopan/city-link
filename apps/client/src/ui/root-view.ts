import { Container } from 'pixi.js';
import type { PreviewScreenState, StartFlowState } from '../game/start-flow';
import type { Store } from '../game/store';
import { createCityEndedScreen, createCityScreen } from './screens/city-screen';
import { createConflictScreen } from './screens/conflict-screen';
import { createLoadingScreen } from './screens/loading-screen';
import { createNamingScreen } from './screens/naming-screen';
import { createPreviewScreen, type PreviewScreenView } from './screens/preview-screen';
import { createPrivacyScreen } from './screens/privacy-screen';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics } from './screens/types';

export interface RootViewHandle {
  readonly view: Container;
  destroy(): void;
}

function isPreviewCountdownOnlyChange(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is PreviewScreenState {
  if (prev?.screen !== 'preview' || next.screen !== 'preview') return false;
  return (
    prev.current.slotId === next.current.slotId &&
    prev.terrain === next.terrain &&
    prev.terrainStatus === next.terrainStatus &&
    prev.previousSlotTaken === next.previousSlotTaken &&
    prev.selectingSlotId === next.selectingSlotId &&
    prev.recentOffers.length === next.recentOffers.length &&
    prev.canReturnToEnded === next.canReturnToEnded
  );
}

function buildScreenView(
  metrics: UiLayoutMetrics,
  state: StartFlowState,
  actions: StartFlowUiActions,
): ScreenView {
  switch (state.screen) {
    case 'loading':
      return createLoadingScreen(metrics, state, actions);
    case 'privacy':
      return createPrivacyScreen(metrics, state, actions);
    case 'preview':
      return createPreviewScreen(metrics, state, actions);
    case 'naming':
      return createNamingScreen(metrics, state, actions);
    case 'city':
      return createCityScreen(metrics, state, actions);
    case 'session_conflict':
      return createConflictScreen(metrics, state, actions);
    case 'city_ended':
      return createCityEndedScreen(metrics, state, actions);
  }
}

/** 根视图：订阅 StartFlowState 并按当前画面挂载对应页面，切屏时销毁旧视图释放纹理。 */
export function createRootView(
  metrics: UiLayoutMetrics,
  store: Store<StartFlowState>,
  actions: StartFlowUiActions,
): RootViewHandle {
  const root = new Container();
  let currentScreen: ScreenView | null = null;
  let lastState: StartFlowState | null = null;

  const renderState = (next: StartFlowState) => {
    if (currentScreen && isPreviewCountdownOnlyChange(lastState, next)) {
      (currentScreen as PreviewScreenView).updateCountdown(next.holdRemainingSec);
      lastState = next;
      return;
    }

    if (currentScreen) {
      root.removeChild(currentScreen.view);
      currentScreen.destroy();
      currentScreen = null;
    }

    currentScreen = buildScreenView(metrics, next, actions);
    lastState = next;
    root.addChild(currentScreen.view);
  };

  renderState(store.get());
  const unsubscribe = store.subscribe(renderState);

  return {
    view: root,
    destroy() {
      unsubscribe();
      if (currentScreen) {
        currentScreen.destroy();
        currentScreen = null;
      }
      root.destroy({ children: true });
    },
  };
}
