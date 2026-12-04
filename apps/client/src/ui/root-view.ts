import { Container } from 'pixi.js';
import type { CityScreenState, PreviewScreenState, StartFlowState } from '../game/start-flow';
import type { Store } from '../game/store';
import {
  type CityScreenView,
  createCityEndedScreen,
  createCityScreen,
} from './screens/city-screen';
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

function sameOfferSlotIds(
  prev: PreviewScreenState['recentOffers'],
  next: PreviewScreenState['recentOffers'],
): boolean {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i += 1) {
    if (prev[i]?.slotId !== next[i]?.slotId) return false;
  }
  return true;
}

/** 预览页仅倒计时、选中态或切换错误变化时，原地局部更新以复用已生成的地形纹理。 */
export function canUpdatePreviewInPlace(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is PreviewScreenState {
  if (prev?.screen !== 'preview' || next.screen !== 'preview') return false;
  return (
    prev.current.slotId === next.current.slotId &&
    prev.terrain === next.terrain &&
    prev.terrainStatus === next.terrainStatus &&
    prev.terrainError === next.terrainError &&
    prev.previousSlotTaken === next.previousSlotTaken &&
    prev.canReturnToEnded === next.canReturnToEnded &&
    sameOfferSlotIds(prev.recentOffers, next.recentOffers)
  );
}

/** 1 级空城页仅 HUD 信息（资金、时钟偏移、保护期、离线标志等）变化时，复用地形与拖拽偏移。 */
export function canUpdateCityHudInPlace(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is CityScreenState {
  if (prev?.screen !== 'city' || next.screen !== 'city') return false;
  return (
    prev.terrain === next.terrain &&
    prev.terrainStatus === next.terrainStatus &&
    prev.terrainError === next.terrainError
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

/** 根视图：订阅 StartFlowState 并按当前画面挂载对应页面，局部变化复用纹理、切屏时销毁旧视图释放显存。 */
export function createRootView(
  metrics: UiLayoutMetrics,
  store: Store<StartFlowState>,
  actions: StartFlowUiActions,
): RootViewHandle {
  const root = new Container();
  let currentScreen: ScreenView | null = null;
  let lastState: StartFlowState | null = null;

  const renderState = (next: StartFlowState) => {
    if (currentScreen && canUpdatePreviewInPlace(lastState, next)) {
      (currentScreen as PreviewScreenView).updateState(next);
      lastState = next;
      return;
    }
    if (currentScreen && canUpdateCityHudInPlace(lastState, next)) {
      (currentScreen as CityScreenView).updateHud(next);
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
