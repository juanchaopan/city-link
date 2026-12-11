import type { EdgeDirection } from '@city-link/protocol';
import { Container, Graphics, Rectangle } from 'pixi.js';
import { computeGameClock, type GameClockSnapshot } from '../../game/game-clock';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { type CityMapView, createCityMapView } from '../../render/city-map-view';
import { getNeighborCenterWorld } from '../../render/neighbor-gray-map';
import {
  createActionButton,
  createNavyBackdrop,
  createParchmentPanel,
  createTerrainOverlayCard,
} from '../components';
import { createOverlayStack, type Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  buildCityHudStructureKey,
  type CityHudCallbacks,
  type CityHudHandle,
  createCityHud,
  resolveDisplayMoney,
} from './city-hud';
import { type CityMiniCardKind, createCityOverlayHost } from './city-overlays';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics, WheelZoomInput } from './types';

export {
  buildCityHudStructureKey,
  type CityHudPlateLayout,
  type CityStatusIndicator,
  computeCityHudPlateLayout,
  computeMaintenanceBannerLayout,
  type MaintenanceBannerLayout,
  resolveCityStatusIndicator,
  resolveConnectionStatus,
  resolveDisplayMoney,
  truncateTextToWidth,
} from './city-hud';

const { color, fontSize, space } = tokens;

const CLOCK_REFRESH_INTERVAL_MS = 1_000;

export interface CityScreenView extends ScreenView {
  updateHud(next: CityScreenState): void;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
}

const END_REASON_TEXT: Record<string, string> = {
  border_timeout: '邻居的线头 7 天没接上',
  bankrupt: '资金在红线以下过了 12 小时',
  inactive: '30 天没有打开游戏',
  player_ended: '你结束了这座城市',
  ended: '这座城市已经结束',
};

function computeCurrentClock(state: CityScreenState, nowFn?: () => number): GameClockSnapshot {
  const nowMs = state.clockNowMs ?? nowFn?.() ?? Date.now();
  return computeGameClock(nowMs + state.serverTimeOffsetMs, state.city.clockOrigin);
}

interface CityScreenRuntime {
  state: CityScreenState;
  clock: GameClockSnapshot;
  hud: CityHudHandle;
  mapView: CityMapView | null;
  trackedNeighborEdge: EdgeDirection | null;
  clockAccumMs: number;
}

function createHudActionHandlers(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
): CityHudCallbacks {
  const toggleMiniCard = (id: CityMiniCardKind, anchor?: Point2D) => {
    rt.trackedNeighborEdge = null;
    overlayStack.togglePrimary({ kind: 'mini-card', id, meta: anchor ? { anchor } : undefined });
  };

  return {
    onPressLevel: (anchor) => {
      toggleMiniCard('level', anchor);
    },
    onPressTime: (anchor) => {
      rt.trackedNeighborEdge = null;
      overlayStack.togglePrimary({ kind: 'bubble', id: 'game-date', meta: { anchor } });
    },
    onPressMoney: (anchor) => {
      toggleMiniCard('money', anchor);
    },
    onPressPopulation: (anchor) => {
      toggleMiniCard('population', anchor);
    },
    onPressSatisfaction: (anchor) => {
      toggleMiniCard('satisfaction', anchor);
    },
    onPressMail: () => {
      rt.trackedNeighborEdge = null;
      overlayStack.pushFullScreen({ id: 'mail', title: '站内信' });
    },
    onPressMyCities: () => {
      rt.trackedNeighborEdge = null;
      overlayStack.pushFullScreen({ id: 'my-cities', title: '我的城市' });
    },
    onPressBuild: () => {
      toggleMiniCard('build');
    },
    onPressView: () => {
      toggleMiniCard('view');
    },
    onPressRegion: () => {
      rt.trackedNeighborEdge = null;
      overlayStack.pushFullScreen({ id: 'region', title: rt.state.city.regionName });
    },
    onPressOverview: () => {
      rt.mapView?.flyToOverview();
    },
  };
}

function mountTerrainFallback(
  metrics: UiLayoutMetrics,
  state: CityScreenState,
  backdrop: Graphics,
  mapLayer: Container,
  callbacks: { onDismissOverlay: () => void; onRetryTerrain: () => void },
): void {
  backdrop.eventMode = 'static';
  backdrop.hitArea = new Rectangle(0, 0, metrics.width, metrics.height);
  backdrop.on('pointerdown', callbacks.onDismissOverlay);
  mapLayer.addChild(
    createTerrainOverlayCard({
      status: state.terrainStatus === 'error' ? 'error' : 'loading',
      loadingLabel: '正在加载城市地形…',
      errorLabel: state.terrainError ?? '地形加载失败',
      width: metrics.width,
      centerY: Math.round(metrics.height * 0.5),
      onRetry: callbacks.onRetryTerrain,
    }),
  );
}

function mountMapOrFallback(params: {
  readonly metrics: UiLayoutMetrics;
  readonly state: CityScreenState;
  readonly actions: Pick<StartFlowUiActions, 'onRetryTerrain' | 'onRequestNeighbors' | 'now'>;
  readonly backdrop: Graphics;
  readonly mapLayer: Container;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly onTapNeighbor: (entry: NeighborMapEntry, screenPos: Point2D) => void;
  readonly onCameraChange: () => void;
}): CityMapView | null {
  const { metrics, state, actions, backdrop, mapLayer, overlayStack, wheelListeners } = params;
  if (!state.terrain) {
    mountTerrainFallback(metrics, state, backdrop, mapLayer, {
      onDismissOverlay: () => {
        overlayStack.dismissPrimaryOverlay();
      },
      onRetryTerrain: actions.onRetryTerrain,
    });
    return null;
  }

  const mapView = createCityMapView({
    terrain: state.terrain,
    viewport: { width: metrics.width, height: metrics.height },
    isOverlayOpen: () => overlayStack.hasPrimary(),
    isInteractionDisabled: () => overlayStack.hasFullScreen(),
    onDismissOverlay: () => {
      overlayStack.dismissPrimaryOverlay();
    },
    onNearBorder: () => {
      actions.onRequestNeighbors?.();
    },
    onTapNeighbor: params.onTapNeighbor,
    onCameraChange: params.onCameraChange,
    subscribeWheelZoom: (listener) => {
      wheelListeners.add(listener);
      return () => {
        wheelListeners.delete(listener);
      };
    },
    ...(actions.now ? { now: actions.now } : {}),
  });
  if (state.neighbors.length > 0) mapView.setNeighbors(state.neighbors);
  if (state.initialCamera) {
    const cam = state.initialCamera;
    mapView.setCameraInstant(cam.worldX, cam.worldY, cam.zoom);
  }
  mapLayer.addChild(mapView.view);
  return mapView;
}

function syncNeighborAnchorForRuntime(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
  overlayHost: ReturnType<typeof createCityOverlayHost>,
): void {
  if (!rt.trackedNeighborEdge || !rt.mapView) return;
  if (overlayStack.getState().primary?.id !== 'neighbor') {
    rt.trackedNeighborEdge = null;
    return;
  }
  const worldPos = getNeighborCenterWorld(rt.trackedNeighborEdge);
  const screen = rt.mapView.camera.worldToScreen(worldPos.x, worldPos.y);
  overlayHost.updateWorldBubbleAnchor(screen.x, screen.y);
}

function stepCityScreenFrame(
  rt: CityScreenRuntime,
  deltaMs: number,
  deps: {
    overlayStack: ReturnType<typeof createOverlayStack>;
    overlayHost: ReturnType<typeof createCityOverlayHost>;
    nowFn?: () => number;
  },
): void {
  rt.mapView?.update(deltaMs);
  deps.overlayHost.step(deltaMs);
  syncNeighborAnchorForRuntime(rt, deps.overlayStack, deps.overlayHost);
  rt.clockAccumMs += Math.max(0, deltaMs);
  if (rt.clockAccumMs >= CLOCK_REFRESH_INTERVAL_MS) {
    rt.clockAccumMs %= CLOCK_REFRESH_INTERVAL_MS;
    rt.clock = computeCurrentClock(rt.state, deps.nowFn);
    rt.hud.updateClock(rt.clock);
  }
}

function applyHudUpdate(
  rt: CityScreenRuntime,
  next: CityScreenState,
  deps: {
    metrics: UiLayoutMetrics;
    hudLayer: Container;
    hudCallbacks: CityHudCallbacks;
    nowFn?: () => number;
  },
): void {
  const prevNeighbors = rt.state.neighbors;
  rt.state = next;
  rt.clock = computeCurrentClock(next, deps.nowFn);
  if (next.neighbors !== prevNeighbors) {
    rt.mapView?.setNeighbors(next.neighbors);
  }
  if (buildCityHudStructureKey(next) === rt.hud.structureKey) {
    rt.hud.updateMoney(resolveDisplayMoney(next));
    rt.hud.updateClock(rt.clock);
    return;
  }
  for (const child of deps.hudLayer.removeChildren()) {
    child.destroy({ children: true });
  }
  rt.hud = createCityHud(deps.metrics, next, rt.clock, deps.hudCallbacks);
  deps.hudLayer.addChild(rt.hud.view);
}

function createCityScreenLayers(metrics: UiLayoutMetrics): {
  readonly view: Container;
  readonly backdrop: Graphics;
  readonly mapLayer: Container;
  readonly hudLayer: Container;
} {
  const view = new Container();
  view.label = 'city-screen-root';
  const backdrop = new Graphics().rect(0, 0, metrics.width, metrics.height).fill(color.mapBackdrop);
  const mapLayer = new Container();
  mapLayer.label = 'city-map-layer';
  const hudLayer = new Container();
  hudLayer.label = 'city-hud-layer';
  return { view, backdrop, mapLayer, hudLayer };
}

function createCityScreenHandle(params: {
  readonly view: Container;
  readonly rt: CityScreenRuntime;
  readonly metrics: UiLayoutMetrics;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly overlayHost: ReturnType<typeof createCityOverlayHost>;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly unsubscribeOverlay: () => void;
  readonly nowFn?: () => number;
}): CityScreenView {
  return {
    view: params.view,
    updateHud: (next) => {
      applyHudUpdate(params.rt, next, {
        metrics: params.metrics,
        hudLayer: params.hudLayer,
        hudCallbacks: params.hudCallbacks,
        nowFn: params.nowFn,
      });
    },
    tickFrame: (deltaMs) => {
      stepCityScreenFrame(params.rt, deltaMs, {
        overlayStack: params.overlayStack,
        overlayHost: params.overlayHost,
        nowFn: params.nowFn,
      });
    },
    handleWheelZoom: (event) => {
      for (const listener of params.wheelListeners) listener(event);
    },
    destroy: () => {
      params.unsubscribeOverlay();
      params.wheelListeners.clear();
      params.overlayHost.destroy();
      params.rt.mapView?.destroy();
      params.rt.mapView = null;
      params.view.destroy({ children: true });
    },
  };
}

function bindNeighborTap(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
): (entry: NeighborMapEntry, screenPos: Point2D) => void {
  return (entry, screenPos) => {
    rt.trackedNeighborEdge = entry.edge;
    overlayStack.openPrimary({
      kind: 'bubble',
      id: 'neighbor',
      meta: { anchor: screenPos, neighbor: entry },
    });
  };
}

function createInitialRuntime(
  initialState: CityScreenState,
  nowFn?: () => number,
): CityScreenRuntime {
  return {
    state: initialState,
    clock: computeCurrentClock(initialState, nowFn),
    hud: null as unknown as CityHudHandle,
    mapView: null,
    trackedNeighborEdge: null,
    clockAccumMs: 0,
  };
}

/** 创建主界面（B1/B1a/G4）：整合 2.5D 分块地图、顶/底栏 HUD、三类浮层与多层返回栈。 */
export function createCityScreen(
  metrics: UiLayoutMetrics,
  initialState: CityScreenState,
  actions: Pick<StartFlowUiActions, 'onRetryTerrain' | 'onRequestNeighbors' | 'now'>,
): CityScreenView {
  const { view, backdrop, mapLayer, hudLayer } = createCityScreenLayers(metrics);
  const overlayStack = createOverlayStack();
  const overlayHost = createCityOverlayHost(metrics, overlayStack);
  view.addChild(
    backdrop,
    mapLayer,
    hudLayer,
    overlayHost.primaryLayer,
    overlayHost.fullScreenLayer,
  );

  const wheelListeners = new Set<(event: WheelZoomInput) => void>();
  const rt = createInitialRuntime(initialState, actions.now);
  const syncAnchor = () => {
    syncNeighborAnchorForRuntime(rt, overlayStack, overlayHost);
  };
  const hudCallbacks = createHudActionHandlers(rt, overlayStack);
  rt.hud = createCityHud(metrics, rt.state, rt.clock, hudCallbacks);
  hudLayer.addChild(rt.hud.view);

  const unsubscribeOverlay = overlayStack.subscribe(() => {
    if (overlayStack.getState().primary?.id !== 'neighbor') rt.trackedNeighborEdge = null;
    overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
    syncAnchor();
  });

  rt.mapView = mountMapOrFallback({
    metrics,
    state: initialState,
    actions,
    backdrop,
    mapLayer,
    overlayStack,
    wheelListeners,
    onTapNeighbor: bindNeighborTap(rt, overlayStack),
    onCameraChange: syncAnchor,
  });

  return createCityScreenHandle({
    view,
    rt,
    metrics,
    hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    wheelListeners,
    unsubscribeOverlay,
    nowFn: actions.now,
  });
}

function populateEndedPanel(
  panel: ReturnType<typeof createParchmentPanel>,
  size: { w: number; h: number },
  state: CityEndedScreenState,
  onStartNewCity: () => void,
): void {
  const reason = END_REASON_TEXT[state.endedCity.endReason] ?? state.endedCity.endReason;
  const reasonLabel = createText(
    reason,
    {
      fill: color.brown,
      fontSize: fontSize.title,
      fontWeight: 'bold',
      wordWrap: true,
      wordWrapWidth: panel.contentWidth,
      align: 'center',
    },
    false,
  );
  reasonLabel.anchor.set(0.5, 0);
  reasonLabel.position.set(size.w / 2, panel.contentTop + 16);
  panel.view.addChild(reasonLabel);

  if (state.errorText) {
    const err = createText(
      state.errorText,
      { fill: color.danger, fontSize: fontSize.caption, fontWeight: 'bold' },
      false,
    );
    err.anchor.set(0.5, 0);
    err.position.set(size.w / 2, panel.contentTop + 56);
    panel.view.addChild(err);
  }

  const startBtn = createActionButton({
    label: state.loadingNewCity ? '准备中…' : '开新城',
    variant: 'green',
    width: panel.contentWidth,
    height: 48,
    loading: state.loadingNewCity,
    disabled: state.loadingNewCity,
    onPress: onStartNewCity,
  });
  startBtn.position.set(panel.contentPadding, size.h - space.l - 48);
  panel.view.addChild(startBtn);
}

/** 创建 K1 城市结束简要页：展示结束原因并提供“开新城”入口。 */
export function createCityEndedScreen(
  metrics: UiLayoutMetrics,
  state: CityEndedScreenState,
  actions: Pick<StartFlowUiActions, 'onStartNewCity'>,
): ScreenView {
  const view = new Container();
  view.addChild(createNavyBackdrop(metrics.width, metrics.height));

  const panelW = Math.min(342, metrics.width - 44);
  const panelH = 224;
  const panel = createParchmentPanel({
    title: `${state.endedCity.name}结束了`,
    width: panelW,
    height: panelH,
  });
  panel.view.position.set(
    Math.round((metrics.width - panelW) / 2),
    Math.round((metrics.height - panelH) / 2),
  );
  populateEndedPanel(panel, { w: panelW, h: panelH }, state, actions.onStartNewCity);
  view.addChild(panel.view);

  return {
    view,
    destroy() {
      view.destroy({ children: true });
    },
  };
}
