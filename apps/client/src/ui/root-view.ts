import { Container } from 'pixi.js';
import type {
  CityEndedScreenState,
  CityScreenState,
  PreviewScreenState,
  StartFlowState,
  UpdateOverlayMode,
} from '../game/start-flow';
import type { Store } from '../game/store';
import {
  type CityEndedScreenView,
  type CityScreenView,
  createCityEndedScreen,
  createCityScreen,
} from './screens/city-screen';
import { createConflictScreen } from './screens/conflict-screen';
import { createLoadingScreen } from './screens/loading-screen';
import { createNamingScreen } from './screens/naming-screen';
import { createPreviewScreen, type PreviewScreenView } from './screens/preview-screen';
import { createPrivacyScreen } from './screens/privacy-screen';
import { createDismissibleNoticeBanner } from './screens/social-map-shared';
import type {
  ScreenView,
  StartFlowUiActions,
  UiLayoutMetrics,
  WheelZoomInput,
} from './screens/types';
import { createUpdateOverlay, resolveUpdateOverlayMode } from './screens/update-overlay';

export { resolveUpdateOverlayMode } from './screens/update-overlay';

export interface RootViewHandle {
  readonly view: Container;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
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

/** 主城页仅 HUD 或邻居数据变化且同一城市、terrain 与初始镜头未变时，原地复用分块地图与相机状态。 */
export function canUpdateCityHudInPlace(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is CityScreenState {
  if (prev?.screen !== 'city' || next.screen !== 'city') return false;
  return (
    prev.city.cityId === next.city.cityId &&
    prev.terrain === next.terrain &&
    prev.terrainStatus === next.terrainStatus &&
    prev.terrainError === next.terrainError &&
    prev.initialCamera === next.initialCamera
  );
}

/** 城市结束页同一城市异步更新快照、地形、原因或账号资料时原地更新，保留已打开的 J1/I3b/J2/J3/J4 叠层。 */
export function canUpdateCityEndedInPlace(
  prev: StartFlowState | null,
  next: StartFlowState,
): next is CityEndedScreenState {
  if (prev?.screen !== 'city_ended' || next.screen !== 'city_ended') return false;
  return prev.endedCity.cityId === next.endedCity.cityId;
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

interface ActiveRootNotice {
  readonly key: string;
  readonly message: string;
  readonly label: string;
  readonly onDismiss?: () => void;
}

function resolveRootNotice(
  state: StartFlowState,
  actions: StartFlowUiActions,
): ActiveRootNotice | null {
  if (state.inviteNotice) {
    return {
      key: `invite:${state.inviteNotice.kind}:${state.inviteNotice.message}`,
      message: state.inviteNotice.message,
      label: 'root-invite-notice-banner',
      onDismiss: actions.onDismissInviteNotice,
    };
  }
  if (state.screen === 'city' && state.replacedTakenNotice) {
    return {
      key: `replaced:${state.replacedTakenNotice}`,
      message: state.replacedTakenNotice,
      label: 'root-replaced-taken-notice-banner',
      onDismiss: actions.onDismissReplacedTakenNotice,
    };
  }
  return null;
}

function createNoticeHost(metrics: UiLayoutMetrics, actions: StartFlowUiActions): OverlayHost {
  const layer = new Container();
  layer.label = 'root-notice-layer';
  let lastKey = '';

  return {
    layer,
    sync(next) {
      const notice = resolveRootNotice(next, actions);
      const nextKey = notice?.key ?? '';
      if (nextKey === lastKey) return;
      for (const ch of layer.removeChildren()) ch.destroy({ children: true });
      lastKey = nextKey;
      if (notice) {
        layer.addChild(
          createDismissibleNoticeBanner({
            message: notice.message,
            metrics,
            label: notice.label,
            onDismiss: notice.onDismiss,
          }),
        );
      }
    },
    destroy() {
      for (const ch of layer.removeChildren()) ch.destroy({ children: true });
      lastKey = '';
    },
  };
}

function syncRootScreenLayer(params: {
  readonly screenLayer: Container;
  readonly metrics: UiLayoutMetrics;
  readonly actions: StartFlowUiActions;
  readonly currentScreen: ScreenView | null;
  readonly lastState: StartFlowState | null;
  readonly next: StartFlowState;
}): ScreenView {
  const { screenLayer, metrics, actions, currentScreen, lastState, next } = params;
  if (currentScreen && canUpdatePreviewInPlace(lastState, next)) {
    (currentScreen as PreviewScreenView).updateState(next);
    return currentScreen;
  }
  if (currentScreen && canUpdateCityHudInPlace(lastState, next)) {
    (currentScreen as CityScreenView).updateHud(next);
    return currentScreen;
  }
  if (currentScreen && canUpdateCityEndedInPlace(lastState, next)) {
    (currentScreen as CityEndedScreenView).updateState(next);
    return currentScreen;
  }
  if (currentScreen) {
    screenLayer.removeChild(currentScreen.view);
    currentScreen.destroy();
  }
  const built = buildScreenView(metrics, next, actions);
  screenLayer.addChild(built.view);
  return built;
}

/** 根视图：订阅 StartFlowState 并按当前画面挂载对应页面，顶层叠加轻提示与 N2 更新覆盖层，局部变化复用纹理、切屏销毁旧视图释放显存。 */
export function createRootView(
  metrics: UiLayoutMetrics,
  store: Store<StartFlowState>,
  actions: StartFlowUiActions,
): RootViewHandle {
  const root = new Container();
  const screenLayer = new Container();
  screenLayer.label = 'root-screen-layer';
  const noticeHost = createNoticeHost(metrics, actions);
  const overlayHost = createOverlayHost(metrics, actions);
  root.addChild(screenLayer, noticeHost.layer, overlayHost.layer);

  let currentScreen: ScreenView | null = null;
  let lastState: StartFlowState | null = null;

  const renderState = (next: StartFlowState) => {
    currentScreen = syncRootScreenLayer({
      screenLayer,
      metrics,
      actions,
      currentScreen,
      lastState,
      next,
    });
    lastState = next;
    noticeHost.sync(next);
    overlayHost.sync(next);
    if (resolveUpdateOverlayMode(next) !== 'none') currentScreen.handlePointerCancel?.(null);
  };

  renderState(store.get());
  const unsubscribe = store.subscribe(renderState);

  return {
    view: root,
    tickFrame(deltaMs) {
      currentScreen?.tickFrame?.(deltaMs);
    },
    handleWheelZoom(event) {
      if (lastState && resolveUpdateOverlayMode(lastState) !== 'none') return;
      currentScreen?.handleWheelZoom?.(event);
    },
    handlePointerCancel(pointerId) {
      currentScreen?.handlePointerCancel?.(pointerId);
    },
    destroy() {
      unsubscribe();
      noticeHost.destroy();
      overlayHost.destroy();
      currentScreen?.destroy();
      currentScreen = null;
      root.destroy({ children: true });
    },
  };
}
