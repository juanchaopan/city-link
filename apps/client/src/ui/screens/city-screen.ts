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
import { type CityBuildHostHandle, createCityBuildHost } from './city-build-host';
import {
  buildCityHudStructureKey,
  type CityHudCallbacks,
  type CityHudHandle,
  createCityHud,
  resolveDisplayMoney,
} from './city-hud';
import {
  type CityMiniCardKind,
  type CityOverlayMeta,
  createCityOverlayHost,
} from './city-overlays';
import type { ScreenView, StartFlowUiActions, UiLayoutMetrics, WheelZoomInput } from './types';
import { resolveUpdateOverlayMode } from './update-overlay';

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
const INITIAL_BUBBLE_EDGE_PAD = 16;

export interface CityScreenView extends ScreenView {
  readonly buildHost?: CityBuildHostHandle | null;
  updateHud(next: CityScreenState): void;
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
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
  buildHost: CityBuildHostHandle | null;
  trayFocusActive: boolean;
  clockAccumMs: number;
}

function createHudActionHandlers(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
): CityHudCallbacks {
  const closeBuildOverlays = () => {
    rt.buildHost?.closeTray();
    if (rt.buildHost?.hasBlockingOverlay()) {
      rt.buildHost.dismissOverlay();
    }
  };
  const toggleMiniCard = (id: CityMiniCardKind, anchor?: Point2D) => {
    closeBuildOverlays();
    overlayStack.togglePrimary({ kind: 'mini-card', id, meta: anchor ? { anchor } : undefined });
  };

  return {
    onPressLevel: (anchor) => {
      toggleMiniCard('level', anchor);
    },
    onPressTime: (anchor) => {
      closeBuildOverlays();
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
      closeBuildOverlays();
      overlayStack.pushFullScreen({ id: 'mail', title: '站内信' });
    },
    onPressMyCities: () => {
      closeBuildOverlays();
      overlayStack.pushFullScreen({ id: 'my-cities', title: '我的城市' });
    },
    onPressBuild: () => {
      if (rt.buildHost) {
        overlayStack.dismissPrimaryOverlay();
        rt.buildHost.toggleTray();
        return;
      }
      toggleMiniCard('build');
    },
    onPressView: () => {
      toggleMiniCard('view');
    },
    onPressRegion: () => {
      closeBuildOverlays();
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

function buildMapBuildGestureCallbacks(rt: CityScreenRuntime) {
  return {
    isBuildStrokeMode: () => Boolean(rt.buildHost?.isBuildStrokeMode()),
    onTapMap: (event: Parameters<CityBuildHostHandle['handleMapTap']>[0]) => {
      rt.buildHost?.handleMapTap(event);
    },
    onStrokeStart: (event: Parameters<CityBuildHostHandle['handleStrokeStart']>[0]) => {
      rt.buildHost?.handleStrokeStart(event);
    },
    onStrokeMove: (event: Parameters<CityBuildHostHandle['handleStrokeMove']>[0]) => {
      rt.buildHost?.handleStrokeMove(event);
    },
    onStrokeEnd: (event: Parameters<CityBuildHostHandle['handleStrokeEnd']>[0]) => {
      rt.buildHost?.handleStrokeEnd(event);
    },
    onStrokeCancel: () => {
      rt.buildHost?.handleStrokeCancel();
    },
  };
}

function mountMapOrFallback(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly actions: Pick<StartFlowUiActions, 'onRetryTerrain' | 'onRequestNeighbors' | 'now'>;
  readonly backdrop: Graphics;
  readonly mapLayer: Container;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly onTapNeighbor: (entry: NeighborMapEntry, screenPos: Point2D) => void;
  readonly onCameraChange: () => void;
}): CityMapView | null {
  const { metrics, rt, actions, backdrop, mapLayer, overlayStack, wheelListeners } = params;
  const state = rt.state;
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
    isOverlayOpen: () => overlayStack.hasPrimary() || Boolean(rt.buildHost?.hasBlockingOverlay()),
    isInteractionDisabled: () =>
      overlayStack.hasFullScreen() || resolveUpdateOverlayMode(rt.state) !== 'none',
    onDismissOverlay: () => {
      if (rt.buildHost?.dismissOverlay()) return;
      overlayStack.dismissPrimaryOverlay();
    },
    ...buildMapBuildGestureCallbacks(rt),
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
  if (!rt.mapView) return;
  const primary = overlayStack.getState().primary;
  const meta =
    primary?.id === 'neighbor' ? (primary.meta as CityOverlayMeta | undefined) : undefined;
  const edge = meta?.neighbor?.edge;
  if (!edge) return;
  const worldPos = meta.worldAnchor ?? getNeighborCenterWorld(edge);
  const screen = rt.mapView.camera.worldToScreen(worldPos.x, worldPos.y);
  overlayHost.updateWorldBubbleAnchor(screen.x, screen.y);
}

function stepCityScreenFrame(
  rt: CityScreenRuntime,
  deltaMs: number,
  deps: {
    overlayHost: ReturnType<typeof createCityOverlayHost>;
    nowFn?: () => number;
  },
): void {
  rt.mapView?.update(deltaMs);
  rt.buildHost?.tickFrame(deltaMs);
  deps.overlayHost.step(deltaMs);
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
    fromExternal?: boolean;
  },
): void {
  const prevNeighbors = rt.state.neighbors;
  rt.state = next;
  rt.clock = computeCurrentClock(next, deps.nowFn);
  if (deps.fromExternal) {
    rt.buildHost?.onExternalStateUpdate(next);
  }
  if (resolveUpdateOverlayMode(next) !== 'none') {
    rt.mapView?.cancelPointer(null);
    rt.buildHost?.cancelActiveHold();
  }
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
  rt.hud.setTrayFocusMode(rt.trayFocusActive);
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
    get buildHost() {
      return params.rt.buildHost;
    },
    updateHud: (next) => {
      applyHudUpdate(params.rt, next, {
        metrics: params.metrics,
        hudLayer: params.hudLayer,
        hudCallbacks: params.hudCallbacks,
        nowFn: params.nowFn,
        fromExternal: true,
      });
    },
    tickFrame: (deltaMs) => {
      stepCityScreenFrame(params.rt, deltaMs, {
        overlayHost: params.overlayHost,
        nowFn: params.nowFn,
      });
    },
    handleWheelZoom: (event) => {
      for (const listener of params.wheelListeners) listener(event);
    },
    handlePointerCancel: (pointerId) => {
      params.rt.mapView?.cancelPointer(pointerId);
      params.rt.buildHost?.cancelActiveHold();
    },
    destroy: () => {
      params.unsubscribeOverlay();
      params.wheelListeners.clear();
      params.rt.buildHost?.destroy();
      params.rt.buildHost = null;
      params.overlayHost.destroy();
      params.rt.mapView?.destroy();
      params.rt.mapView = null;
      params.view.destroy({ children: true });
    },
  };
}

function clampInitialBubbleAnchor(pos: Point2D, metrics: UiLayoutMetrics): Point2D {
  const safeTop = Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0);
  const minX = INITIAL_BUBBLE_EDGE_PAD;
  const maxX = Math.max(minX, metrics.width - INITIAL_BUBBLE_EDGE_PAD);
  const minY = safeTop + INITIAL_BUBBLE_EDGE_PAD;
  const maxY = Math.max(minY, metrics.height - metrics.bottom - INITIAL_BUBBLE_EDGE_PAD);
  return {
    x: Math.max(minX, Math.min(maxX, pos.x)),
    y: Math.max(minY, Math.min(maxY, pos.y)),
  };
}

function bindNeighborTap(
  rt: CityScreenRuntime,
  metrics: UiLayoutMetrics,
  overlayStack: ReturnType<typeof createOverlayStack>,
): (entry: NeighborMapEntry, screenPos: Point2D) => void {
  return (entry, screenPos) => {
    const clamped = clampInitialBubbleAnchor(screenPos, metrics);
    const isClamped = clamped.x !== screenPos.x || clamped.y !== screenPos.y;
    const worldAnchor =
      isClamped && rt.mapView
        ? rt.mapView.camera.screenToWorld(clamped.x, clamped.y)
        : getNeighborCenterWorld(entry.edge);
    overlayStack.openPrimary({
      kind: 'bubble',
      id: 'neighbor',
      meta: { anchor: clamped, neighbor: entry, worldAnchor },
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
    buildHost: null,
    trayFocusActive: false,
    clockAccumMs: 0,
  };
}

type CityScreenActions = Pick<
  StartFlowUiActions,
  | 'onRetryTerrain'
  | 'onRequestNeighbors'
  | 'getBuildSyncSink'
  | 'getSimSession'
  | 'onSpeedUpRequest'
  | 'simSession'
  | 'buildController'
  | 'frozenSim'
  | 'now'
>;

function mountCityBuildHostIfTerrainReady(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly actions: CityScreenActions;
}): CityBuildHostHandle | null {
  const { metrics, rt, hudLayer, hudCallbacks, overlayStack, actions } = params;
  if (!rt.state.terrain) return null;

  return createCityBuildHost({
    metrics,
    initialState: rt.state,
    terrain: rt.state.terrain,
    simSession: actions.simSession ?? actions.getSimSession?.(),
    buildController: actions.buildController,
    syncSink: actions.getBuildSyncSink?.(),
    frozenSim: actions.frozenSim,
    now: actions.now,
    callbacks: {
      onSpeedUpRequest: actions.onSpeedUpRequest,
      onPressMoney: () => {
        overlayStack.togglePrimary({ kind: 'mini-card', id: 'money' });
      },
      onModeOrStateChanged: ({ mode, moneyFen, hasNewBuildCards }) => {
        rt.trayFocusActive = mode === 'tray';
        hudLayer.visible = mode === 'idle' || mode === 'tray';
        rt.hud.setTrayFocusMode(rt.trayFocusActive);
        const moneyChanged = moneyFen !== undefined && moneyFen !== resolveDisplayMoney(rt.state);
        if (moneyChanged || hasNewBuildCards !== rt.state.hasNewBuildCards) {
          applyHudUpdate(
            rt,
            {
              ...rt.state,
              ...(moneyChanged
                ? { money: moneyFen, displayMoney: moneyFen, logicalMoney: moneyFen }
                : {}),
              hasNewBuildCards,
            },
            { metrics, hudLayer, hudCallbacks, nowFn: actions.now, fromExternal: false },
          );
        }
      },
    },
  });
}

function subscribeCityOverlays(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
  overlayHost: ReturnType<typeof createCityOverlayHost>,
): () => void {
  return overlayStack.subscribe(() => {
    if (overlayStack.hasFullScreen()) {
      rt.mapView?.cancelPointer(null);
      rt.buildHost?.cancelActiveHold();
    }
    overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
  });
}

/** 创建主界面（B1/B1a/G4）：整合 2.5D 分块地图、顶/底栏 HUD、建造系统、三类浮层与多层返回栈。 */
export function createCityScreen(
  metrics: UiLayoutMetrics,
  initialState: CityScreenState,
  actions: CityScreenActions,
): CityScreenView {
  const { view, backdrop, mapLayer, hudLayer } = createCityScreenLayers(metrics);
  const overlayStack = createOverlayStack();
  const overlayHost = createCityOverlayHost(metrics, overlayStack);
  const wheelListeners = new Set<(event: WheelZoomInput) => void>();
  const rt = createInitialRuntime(initialState, actions.now);
  const hudCallbacks = createHudActionHandlers(rt, overlayStack);

  rt.hud = createCityHud(metrics, rt.state, rt.clock, hudCallbacks);
  hudLayer.addChild(rt.hud.view);
  rt.buildHost = mountCityBuildHostIfTerrainReady({
    metrics,
    rt,
    hudLayer,
    hudCallbacks,
    overlayStack,
    actions,
  });

  view.addChild(backdrop, mapLayer, hudLayer);
  if (rt.buildHost) {
    view.addChild(rt.buildHost.trayAndModeLayer, rt.buildHost.bubbleLayer, rt.buildHost.undoLayer);
  }
  view.addChild(overlayHost.primaryLayer, overlayHost.fullScreenLayer);

  const unsubscribeOverlay = subscribeCityOverlays(rt, overlayStack, overlayHost);
  rt.mapView = mountMapOrFallback({
    metrics,
    rt,
    actions,
    backdrop,
    mapLayer,
    overlayStack,
    wheelListeners,
    onTapNeighbor: bindNeighborTap(rt, metrics, overlayStack),
    onCameraChange: () => {
      syncNeighborAnchorForRuntime(rt, overlayStack, overlayHost);
      rt.buildHost?.onCameraChange();
    },
  });
  rt.buildHost?.bindMapView(rt.mapView);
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
