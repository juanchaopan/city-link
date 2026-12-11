import { Container } from 'pixi.js';
import type {
  CityScreenState,
  PreviewScreenState,
  StartFlowState,
  UpdateOverlayMode,
} from '../game/start-flow';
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
import type {
  ScreenView,
  StartFlowUiActions,
  UiLayoutMetrics,
  WheelZoomInput,
} from './screens/types';
import { createUpdateOverlay } from './screens/update-overlay';

export interface RootViewHandle {
  readonly view: Container;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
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

/** 主城页仅 HUD 或邻居数据变化且 terrain 与初始镜头未变时，原地复用分块地图与相机状态。 */
export function canUpdateCityHudInPlace(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is CityScreenState {
  if (prev?.screen !== 'city' || next.screen !== 'city') return false;
  return (
    prev.terrain === next.terrain &&
    prev.terrainStatus === next.terrainStatus &&
    prev.terrainError === next.terrainError &&
    prev.initialCamera === next.initialCamera
  );
}

/** 归一化当前是否需要顶层挂载 N2 版本更新覆盖层（L2 隐私页期间暂缓兼容更新小卡，强制更新仍立即显示）。 */
export function resolveUpdateOverlayMode(state: StartFlowState): UpdateOverlayMode {
  const mode = state.updateOverlay ?? 'none';
  if (mode === 'optional' && state.screen === 'privacy') {
    return 'none';
  }
  return mode;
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

interface OverlayHost {
  readonly layer: Container;
  sync(next: StartFlowState): void;
  destroy(): void;
}

function createOverlayHost(metrics: UiLayoutMetrics, actions: StartFlowUiActions): OverlayHost {
  const layer = new Container();
  layer.label = 'root-overlay-layer';
  let current: ScreenView | null = null;
  let lastMode: UpdateOverlayMode = 'none';

  return {
    layer,
    sync(next) {
      const nextMode = resolveUpdateOverlayMode(next);
      if (nextMode === lastMode) return;
      if (current) {
        layer.removeChild(current.view);
        current.destroy();
        current = null;
      }
      if (nextMode !== 'none') {
        current = createUpdateOverlay(metrics, nextMode, actions);
        layer.addChild(current.view);
      }
      lastMode = nextMode;
    },
    destroy() {
      if (current) {
        current.destroy();
        current = null;
      }
    },
  };
}

/** 根视图：订阅 StartFlowState 并按当前画面挂载对应页面，顶层叠加 N2 更新覆盖层，局部变化复用纹理、切屏销毁旧视图释放显存。 */
export function createRootView(
  metrics: UiLayoutMetrics,
  store: Store<StartFlowState>,
  actions: StartFlowUiActions,
): RootViewHandle {
  const root = new Container();
  const screenLayer = new Container();
  screenLayer.label = 'root-screen-layer';
  const overlayHost = createOverlayHost(metrics, actions);
  root.addChild(screenLayer);
  root.addChild(overlayHost.layer);

  let currentScreen: ScreenView | null = null;
  let lastState: StartFlowState | null = null;

  const renderState = (next: StartFlowState) => {
    if (currentScreen && canUpdatePreviewInPlace(lastState, next)) {
      (currentScreen as PreviewScreenView).updateState(next);
    } else if (currentScreen && canUpdateCityHudInPlace(lastState, next)) {
      (currentScreen as CityScreenView).updateHud(next);
    } else {
      if (currentScreen) {
        screenLayer.removeChild(currentScreen.view);
        currentScreen.destroy();
        currentScreen = null;
      }
      currentScreen = buildScreenView(metrics, next, actions);
      screenLayer.addChild(currentScreen.view);
    }
    lastState = next;
    overlayHost.sync(next);
  };

  renderState(store.get());
  const unsubscribe = store.subscribe(renderState);

  return {
    view: root,
    tickFrame(deltaMs) {
      currentScreen?.tickFrame?.(deltaMs);
    },
    handleWheelZoom(event) {
      currentScreen?.handleWheelZoom?.(event);
    },
    destroy() {
      unsubscribe();
      overlayHost.destroy();
      if (currentScreen) {
        currentScreen.destroy();
        currentScreen = null;
      }
      root.destroy({ children: true });
    },
  };
}
