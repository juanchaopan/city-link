import type {
  CityPopulationSummary,
  CitySatisfactionBreakdown,
  CityWasteStatus,
  SatisfactionFactorKey,
} from '@city-link/sim';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { ServiceViewSubMode } from '../../game/build-catalog';
import { computeGameClock, type GameClockSnapshot } from '../../game/game-clock';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { CityEndedScreenState, CityScreenState } from '../../game/start-flow';
import { type CityMapView, createCityMapView } from '../../render/city-map-view';
import { getNeighborCenterWorld } from '../../render/neighbor-gray-map';
import type { PopulationViewMode } from '../../render/population-overlay';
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
  type CityBuildHostCallbacks,
  type CityBuildHostHandle,
  createCityBuildHost,
} from './city-build-host';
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
import { buildFallbackPopulationSummary } from './population-card';
import {
  type ActivePopulationViewMode,
  createPopulationViewUi,
  type PopulationViewEntrySource,
  type PopulationViewHandle,
} from './population-view';
import {
  buildFallbackSatisfactionBreakdown,
  type SatisfactionFactorTarget,
} from './satisfaction-card';
import {
  type ActiveServiceDataViewMode,
  createServiceViewUi,
  type DataViewEntrySource,
  type ServiceViewHandle,
} from './service-views';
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
  openPopulationCard(): void;
  openSatisfactionCard(): void;
  openViewTray(): void;
  openPopulationView(
    mode?: ActivePopulationViewMode,
    options?: {
      readonly source?: PopulationViewEntrySource;
      readonly frozenTimeMs?: number | null;
    },
  ): void;
  closePopulationView(): void;
  getPopulationViewMode(): PopulationViewMode;
  openServiceDataView(
    mode: ActiveServiceDataViewMode,
    options?: {
      readonly serviceSubMode?: ServiceViewSubMode;
      readonly source?: DataViewEntrySource;
      readonly frozenTimeMs?: number | null;
    },
  ): void;
  closeServiceDataView(): void;
  getServiceDataViewState(): {
    readonly mode: ActiveServiceDataViewMode | 'none';
    readonly serviceSubMode: ServiceViewSubMode;
  };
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
  populationViewMode: PopulationViewMode;
  populationViewSource: PopulationViewEntrySource;
  populationViewUi: PopulationViewHandle | null;
  serviceViewMode: ActiveServiceDataViewMode | 'none';
  serviceViewSubMode: ServiceViewSubMode;
  serviceViewSource: DataViewEntrySource;
  serviceViewUi: ServiceViewHandle | null;
  trayFocusActive: boolean;
  clockAccumMs: number;
  lastC3SummaryKey: string;
  lastC4SummaryKey: string;
}

const FALLBACK_WASTE_STATUS: CityWasteStatus = {
  totalPopulation: 0,
  totalCapacity: 0,
  handledPopulation: 0,
  unhandledPopulation: 0,
  shortfallBps: 0,
  handlingRateBps: 10_000,
  connectedTileCount: 0,
  totalTileCount: 0,
  clusters: [],
};

function readCityPopulationSummary(rt: CityScreenRuntime): CityPopulationSummary {
  if (rt.buildHost) return rt.buildHost.getPopulationSummary();
  return buildFallbackPopulationSummary(rt.state.city.level, rt.state.population);
}

function readCitySatisfactionBreakdown(rt: CityScreenRuntime): CitySatisfactionBreakdown {
  if (rt.buildHost) return rt.buildHost.getSatisfactionBreakdown();
  return buildFallbackSatisfactionBreakdown(rt.state.satisfactionTier, rt.state.population);
}

function readCityWasteStatus(rt: CityScreenRuntime): CityWasteStatus {
  if (rt.buildHost) return rt.buildHost.getWasteStatus();
  return FALLBACK_WASTE_STATUS;
}

function isAnyStandaloneViewOpen(rt: CityScreenRuntime): boolean {
  return rt.populationViewMode !== 'off' || rt.serviceViewMode !== 'none';
}

interface PopulationViewController {
  open(
    mode: ActivePopulationViewMode,
    options?: {
      readonly source?: PopulationViewEntrySource;
      readonly frozenTimeMs?: number | null;
    },
  ): void;
  close(returnToSource?: boolean): void;
  refresh(): void;
}

interface ServiceDataViewController {
  open(
    mode: ActiveServiceDataViewMode,
    options?: {
      readonly serviceSubMode?: ServiceViewSubMode;
      readonly source?: DataViewEntrySource;
      readonly frozenTimeMs?: number | null;
    },
  ): void;
  close(returnToSource?: boolean): void;
  refresh(): void;
}

interface PopViewDeps {
  readonly rt: CityScreenRuntime;
  readonly metrics: UiLayoutMetrics;
  readonly hudLayer: Container;
  readonly populationViewLayer: Container;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
}

function reopenViewSourceOverlay(
  source: DataViewEntrySource,
  overlayStack: ReturnType<typeof createOverlayStack>,
): void {
  if (source === 'c3') {
    overlayStack.openPrimary({ kind: 'mini-card', id: 'population' });
  } else if (source === 'c4') {
    overlayStack.openPrimary({ kind: 'mini-card', id: 'satisfaction' });
  } else if (source === 'view-tray') {
    overlayStack.openPrimary({ kind: 'mini-card', id: 'view' });
  }
}

function teardownPopulationViewGraphics(rt: CityScreenRuntime, layer: Container): void {
  rt.populationViewMode = 'off';
  rt.populationViewSource = 'map';
  rt.populationViewUi?.destroy();
  rt.populationViewUi = null;
  layer.removeChildren();
  rt.mapView?.setPopulationViewMode('off');
  rt.mapView?.setPopulationOverlayFrozenTime(null);
}

function teardownServiceViewGraphics(rt: CityScreenRuntime, layer: Container): void {
  rt.serviceViewMode = 'none';
  rt.serviceViewSource = 'map';
  rt.serviceViewUi?.destroy();
  rt.serviceViewUi = null;
  layer.removeChildren();
  rt.mapView?.setDataView('none');
  rt.mapView?.setServiceOverlayFrozenTime(null);
}

function closePopulationViewInternal(deps: PopViewDeps, returnToSource: boolean): void {
  const { rt, hudLayer, populationViewLayer, overlayStack } = deps;
  if (rt.populationViewMode === 'off') return;
  const source = rt.populationViewSource;
  teardownPopulationViewGraphics(rt, populationViewLayer);
  rt.buildHost?.dismissOverlay();
  const buildMode = rt.buildHost?.buildController.getMode() ?? 'idle';
  hudLayer.visible = !isAnyStandaloneViewOpen(rt) && (buildMode === 'idle' || buildMode === 'tray');
  if (returnToSource) reopenViewSourceOverlay(source, overlayStack);
}

function refreshPopulationViewUi(rt: CityScreenRuntime): void {
  if (rt.populationViewMode === 'off' || !rt.populationViewUi) return;
  rt.populationViewUi.update({
    mode: rt.populationViewMode,
    summary: readCityPopulationSummary(rt),
  });
}

function refreshServiceViewUi(rt: CityScreenRuntime): void {
  if (rt.serviceViewMode === 'none' || !rt.serviceViewUi) return;
  rt.serviceViewUi.update({
    mode: rt.serviceViewMode,
    serviceSubMode: rt.serviceViewSubMode,
    cityLevel: rt.state.city.level,
    wasteStatus: readCityWasteStatus(rt),
  });
}

function createPopulationViewController(
  deps: PopViewDeps,
  closeServiceView: () => void,
): PopulationViewController {
  const { rt, metrics, hudLayer, populationViewLayer, overlayStack } = deps;
  const close = (returnToSource = false) => {
    closePopulationViewInternal(deps, returnToSource);
  };
  const refresh = () => {
    refreshPopulationViewUi(rt);
  };
  const ensureUi = () => {
    if (rt.populationViewUi) return;
    rt.populationViewUi = createPopulationViewUi(metrics, {
      onBack: () => {
        close(true);
      },
      onPressTitlePill: () => {
        close(false);
        overlayStack.openPrimary({ kind: 'mini-card', id: 'view' });
      },
      onSelectMode: (nextMode) => {
        if (rt.populationViewMode === nextMode) return;
        rt.populationViewMode = nextMode;
        rt.mapView?.setPopulationViewMode(nextMode);
        refresh();
      },
    });
    populationViewLayer.addChild(rt.populationViewUi.view);
  };

  return {
    open(mode, options) {
      closeServiceView();
      overlayStack.dismissPrimaryOverlay();
      rt.buildHost?.closeTray();
      if (rt.buildHost?.hasBlockingOverlay()) rt.buildHost.dismissOverlay();
      rt.populationViewMode = mode;
      rt.populationViewSource = options?.source ?? 'map';
      hudLayer.visible = false;
      rt.mapView?.setPopulationViewMode(mode);
      if (options?.frozenTimeMs !== undefined) {
        rt.mapView?.setPopulationOverlayFrozenTime(options.frozenTimeMs);
      }
      ensureUi();
      refresh();
    },
    close,
    refresh,
  };
}

function closeServiceDataViewInternal(
  deps: PopViewDeps & { readonly serviceViewLayer: Container },
  returnToSource: boolean,
): void {
  const { rt, hudLayer, serviceViewLayer, overlayStack } = deps;
  if (rt.serviceViewMode === 'none') return;
  const source = rt.serviceViewSource;
  teardownServiceViewGraphics(rt, serviceViewLayer);
  rt.buildHost?.dismissOverlay();
  const buildMode = rt.buildHost?.buildController.getMode() ?? 'idle';
  hudLayer.visible = !isAnyStandaloneViewOpen(rt) && (buildMode === 'idle' || buildMode === 'tray');
  if (returnToSource) reopenViewSourceOverlay(source, overlayStack);
}

function dismissOverlaysForDataView(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
): void {
  overlayStack.dismissPrimaryOverlay();
  rt.buildHost?.closeTray();
  if (rt.buildHost?.hasBlockingOverlay()) rt.buildHost.dismissOverlay();
}

function createServiceDataViewController(
  deps: PopViewDeps & { readonly serviceViewLayer: Container },
  closePopView: () => void,
): ServiceDataViewController {
  const { rt, metrics, hudLayer, serviceViewLayer, overlayStack } = deps;
  const close = (returnToSource = false) => {
    closeServiceDataViewInternal(deps, returnToSource);
  };
  const refresh = () => {
    refreshServiceViewUi(rt);
  };
  const ensureUi = () => {
    if (rt.serviceViewUi) return;
    rt.serviceViewUi = createServiceViewUi(metrics, {
      onBack: () => {
        close(true);
      },
      onPressTitlePill: () => {
        close(false);
        overlayStack.openPrimary({ kind: 'mini-card', id: 'view' });
      },
      onSelectServiceSubMode: (subMode) => {
        if (rt.serviceViewSubMode === subMode) return;
        rt.serviceViewSubMode = subMode;
        if (rt.serviceViewMode === 'service') rt.mapView?.setDataView('service', subMode);
        refresh();
      },
      onLockedSubMode: (requiredLevel) => {
        rt.buildHost?.showNotice(`Lv${String(requiredLevel)} 解锁`);
      },
    });
    serviceViewLayer.addChild(rt.serviceViewUi.view);
  };

  return {
    open(mode, options) {
      closePopView();
      dismissOverlaysForDataView(rt, overlayStack);
      rt.serviceViewMode = mode;
      const defaultSub = mode === 'service' ? 'police' : rt.serviceViewSubMode;
      rt.serviceViewSubMode = options?.serviceSubMode ?? defaultSub;
      rt.serviceViewSource = options?.source ?? 'map';
      hudLayer.visible = false;
      rt.mapView?.setDataView(mode, rt.serviceViewSubMode);
      if (options?.frozenTimeMs !== undefined) {
        rt.mapView?.setServiceOverlayFrozenTime(options.frozenTimeMs);
      }
      ensureUi();
      refresh();
    },
    close,
    refresh,
  };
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
    shouldAcceptStroke: (event: Parameters<CityBuildHostHandle['shouldAcceptStroke']>[0]) =>
      Boolean(rt.buildHost?.shouldAcceptStroke(event)),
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
  readonly populationViewLayer: Container;
  readonly serviceViewLayer: Container;
} {
  const view = new Container();
  view.label = 'city-screen-root';
  const backdrop = new Graphics().rect(0, 0, metrics.width, metrics.height).fill(color.mapBackdrop);
  const mapLayer = new Container();
  mapLayer.label = 'city-map-layer';
  const hudLayer = new Container();
  hudLayer.label = 'city-hud-layer';
  const populationViewLayer = new Container();
  populationViewLayer.label = 'city-population-view-layer';
  const serviceViewLayer = new Container();
  serviceViewLayer.label = 'city-service-view-layer';
  return { view, backdrop, mapLayer, hudLayer, populationViewLayer, serviceViewLayer };
}

function destroyCityScreenResources(params: {
  readonly view: Container;
  readonly rt: CityScreenRuntime;
  readonly overlayHost: ReturnType<typeof createCityOverlayHost>;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly unsubscribeOverlay: () => void;
}): void {
  params.unsubscribeOverlay();
  params.wheelListeners.clear();
  params.rt.populationViewUi?.destroy();
  params.rt.populationViewUi = null;
  params.rt.serviceViewUi?.destroy();
  params.rt.serviceViewUi = null;
  params.rt.buildHost?.destroy();
  params.rt.buildHost = null;
  params.overlayHost.destroy();
  params.rt.mapView?.destroy();
  params.rt.mapView = null;
  params.view.destroy({ children: true });
}

function createCityScreenViewMethods(params: {
  readonly rt: CityScreenRuntime;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
}) {
  const openPrimaryCard = (id: 'population' | 'satisfaction' | 'view') => {
    params.popViewCtrl.close(false);
    params.serviceViewCtrl.close(false);
    params.overlayStack.openPrimary({ kind: 'mini-card', id });
  };
  return {
    openPopulationCard: () => {
      openPrimaryCard('population');
    },
    openSatisfactionCard: () => {
      openPrimaryCard('satisfaction');
    },
    openViewTray: () => {
      openPrimaryCard('view');
    },
    openPopulationView: (
      mode: ActivePopulationViewMode = 'population',
      options?: Parameters<CityScreenView['openPopulationView']>[1],
    ) => {
      params.popViewCtrl.open(mode, options);
    },
    closePopulationView: () => {
      params.popViewCtrl.close(false);
    },
    getPopulationViewMode: () => params.rt.populationViewMode,
    openServiceDataView: (
      mode: ActiveServiceDataViewMode,
      options?: Parameters<CityScreenView['openServiceDataView']>[1],
    ) => {
      params.serviceViewCtrl.open(mode, options);
    },
    closeServiceDataView: () => {
      params.serviceViewCtrl.close(false);
    },
    getServiceDataViewState: () => ({
      mode: params.rt.serviceViewMode,
      serviceSubMode: params.rt.serviceViewSubMode,
    }),
  };
}

function createCityScreenHandle(params: {
  readonly view: Container;
  readonly rt: CityScreenRuntime;
  readonly metrics: UiLayoutMetrics;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly overlayHost: ReturnType<typeof createCityOverlayHost>;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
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
    ...createCityScreenViewMethods(params),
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
      destroyCityScreenResources(params);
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
    populationViewMode: 'off',
    populationViewSource: 'map',
    populationViewUi: null,
    serviceViewMode: 'none',
    serviceViewSubMode: 'police',
    serviceViewSource: 'map',
    serviceViewUi: null,
    trayFocusActive: false,
    clockAccumMs: 0,
    lastC3SummaryKey: '',
    lastC4SummaryKey: '',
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

type BuildHostStatePatch = Parameters<CityBuildHostCallbacks['onModeOrStateChanged']>[0];

function buildMergedCityStateFromPatch(
  prev: CityScreenState,
  patch: BuildHostStatePatch,
): CityScreenState | null {
  const prevMoney = resolveDisplayMoney(prev);
  const nextMoney = patch.moneyFen ?? prevMoney;
  const nextPop = patch.population ?? prev.population;
  const nextSat = patch.satisfactionTier ?? prev.satisfactionTier;
  const moneyChanged = nextMoney !== prevMoney;
  const changed =
    moneyChanged ||
    nextPop !== prev.population ||
    nextSat !== prev.satisfactionTier ||
    patch.hasNewBuildCards !== prev.hasNewBuildCards;
  if (!changed) return null;
  return {
    ...prev,
    ...(moneyChanged ? { money: nextMoney, displayMoney: nextMoney, logicalMoney: nextMoney } : {}),
    population: nextPop,
    satisfactionTier: nextSat,
    hasNewBuildCards: patch.hasNewBuildCards,
  };
}

function applyBuildHostStatePatch(
  patch: BuildHostStatePatch,
  deps: {
    readonly metrics: UiLayoutMetrics;
    readonly rt: CityScreenRuntime;
    readonly hudLayer: Container;
    readonly hudCallbacks: CityHudCallbacks;
    readonly popViewCtrl: PopulationViewController;
    readonly serviceViewCtrl: ServiceDataViewController;
    readonly nowFn?: () => number;
  },
): void {
  const { metrics, rt, hudLayer, hudCallbacks, popViewCtrl, serviceViewCtrl, nowFn } = deps;
  if (patch.mode !== 'idle') {
    if (rt.populationViewMode !== 'off') popViewCtrl.close(false);
    if (rt.serviceViewMode !== 'none') serviceViewCtrl.close(false);
  }
  rt.trayFocusActive = patch.mode === 'tray';
  hudLayer.visible =
    !isAnyStandaloneViewOpen(rt) && (patch.mode === 'idle' || patch.mode === 'tray');
  rt.hud.setTrayFocusMode(rt.trayFocusActive);

  const nextState = buildMergedCityStateFromPatch(rt.state, patch);
  if (nextState) {
    applyHudUpdate(rt, nextState, { metrics, hudLayer, hudCallbacks, nowFn, fromExternal: false });
  }
}

function buildPopulationSummaryKey(summary: CityPopulationSummary): string {
  return `${String(summary.totalPopulation)}:${String(summary.populationDelta1h)}:${String(summary.filledJobs)}:${String(summary.totalJobs)}:${String(summary.unemployedCount)}`;
}

function buildSatisfactionSummaryKey(breakdown: CitySatisfactionBreakdown): string {
  const factorsKey = breakdown.factors.map((f) => `${f.direction}:${String(f.arrows)}`).join(',');
  return `${String(breakdown.tier)}:${factorsKey}`;
}

function refreshOpenMiniCardsIfChanged(
  rt: CityScreenRuntime,
  overlayStack: ReturnType<typeof createOverlayStack>,
  overlayHost: ReturnType<typeof createCityOverlayHost>,
): void {
  const primary = overlayStack.getState().primary;
  if (primary?.kind === 'mini-card' && primary.id === 'population') {
    rt.lastC4SummaryKey = '';
    const key = buildPopulationSummaryKey(readCityPopulationSummary(rt));
    if (key === rt.lastC3SummaryKey) return;
    rt.lastC3SummaryKey = key;
    overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
    return;
  }
  if (primary?.kind === 'mini-card' && primary.id === 'satisfaction') {
    rt.lastC3SummaryKey = '';
    const key = buildSatisfactionSummaryKey(readCitySatisfactionBreakdown(rt));
    if (key === rt.lastC4SummaryKey) return;
    rt.lastC4SummaryKey = key;
    overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
    return;
  }
  rt.lastC3SummaryKey = '';
  rt.lastC4SummaryKey = '';
}

function mountCityBuildHostIfTerrainReady(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly overlayHost: ReturnType<typeof createCityOverlayHost>;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
  readonly actions: CityScreenActions;
}): CityBuildHostHandle | null {
  const {
    metrics,
    rt,
    hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
    actions,
  } = params;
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
      isStandaloneDataViewOpen: () => isAnyStandaloneViewOpen(rt),
      onSpeedUpRequest: actions.onSpeedUpRequest,
      onPressMoney: () => {
        overlayStack.togglePrimary({ kind: 'mini-card', id: 'money' });
      },
      onSimSnapshotUpdated: () => {
        popViewCtrl.refresh();
        serviceViewCtrl.refresh();
        refreshOpenMiniCardsIfChanged(rt, overlayStack, overlayHost);
      },
      onModeOrStateChanged: (patch) => {
        applyBuildHostStatePatch(patch, {
          metrics,
          rt,
          hudLayer,
          hudCallbacks,
          popViewCtrl,
          serviceViewCtrl,
          nowFn: actions.now,
        });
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

function handleSatisfactionFactorRoute(params: {
  readonly key: SatisfactionFactorKey;
  readonly target: SatisfactionFactorTarget;
  readonly rt: CityScreenRuntime;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
}): void {
  const { target, rt, overlayStack, popViewCtrl, serviceViewCtrl } = params;
  if (target.kind === 'none') return;
  if (target.kind === 'coming-soon') {
    rt.buildHost?.showNotice(target.message);
    return;
  }
  overlayStack.dismissPrimaryOverlay();
  if (target.kind === 'population-view') {
    popViewCtrl.open(target.mode, { source: 'c4' });
    return;
  }
  if (target.view === 'service') {
    serviceViewCtrl.open('service', { serviceSubMode: target.subMode, source: 'c4' });
    return;
  }
  serviceViewCtrl.open(target.view, { source: 'c4' });
}

function assembleCityScreenLayers(params: {
  readonly view: Container;
  readonly backdrop: Graphics;
  readonly mapLayer: Container;
  readonly hudLayer: Container;
  readonly populationViewLayer: Container;
  readonly serviceViewLayer: Container;
  readonly buildHost: CityBuildHostHandle | null;
  readonly overlayHost: ReturnType<typeof createCityOverlayHost>;
}): void {
  const {
    view,
    backdrop,
    mapLayer,
    hudLayer,
    populationViewLayer,
    serviceViewLayer,
    buildHost,
    overlayHost,
  } = params;
  view.addChild(backdrop, mapLayer, hudLayer, populationViewLayer, serviceViewLayer);
  if (buildHost) {
    view.addChild(buildHost.trayAndModeLayer, buildHost.bubbleLayer, buildHost.undoLayer);
  }
  view.addChild(overlayHost.primaryLayer, overlayHost.fullScreenLayer);
}

function createDualDataViewControllers(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: ReturnType<typeof createCityScreenLayers>;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
}) {
  const { metrics, rt, layers, overlayStack } = params;
  let serviceViewCtrl: ServiceDataViewController = null as unknown as ServiceDataViewController;
  const popViewCtrl = createPopulationViewController(
    {
      rt,
      metrics,
      hudLayer: layers.hudLayer,
      populationViewLayer: layers.populationViewLayer,
      overlayStack,
    },
    () => {
      serviceViewCtrl.close(false);
    },
  );
  serviceViewCtrl = createServiceDataViewController(
    {
      rt,
      metrics,
      hudLayer: layers.hudLayer,
      populationViewLayer: layers.populationViewLayer,
      serviceViewLayer: layers.serviceViewLayer,
      overlayStack,
    },
    () => {
      popViewCtrl.close(false);
    },
  );
  return { popViewCtrl, serviceViewCtrl };
}

function setupCityScreenControllers(params: {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly layers: ReturnType<typeof createCityScreenLayers>;
  readonly overlayStack: ReturnType<typeof createOverlayStack>;
  readonly actions: CityScreenActions;
}) {
  const { metrics, rt, layers, overlayStack, actions } = params;
  const { popViewCtrl, serviceViewCtrl } = createDualDataViewControllers({
    metrics,
    rt,
    layers,
    overlayStack,
  });
  const overlayHost = createCityOverlayHost(metrics, overlayStack, {
    getPopulationSummary: () => readCityPopulationSummary(rt),
    getSatisfactionBreakdown: () => readCitySatisfactionBreakdown(rt),
    onOpenPopulationView: (source, mode = 'population') => {
      popViewCtrl.open(mode, { source });
    },
    onOpenServiceDataView: (mode, opts) => {
      serviceViewCtrl.open(mode, opts);
    },
    onSelectSatisfactionFactor: (key, target) => {
      handleSatisfactionFactorRoute({
        key,
        target,
        rt,
        overlayStack,
        popViewCtrl,
        serviceViewCtrl,
      });
    },
    onShowToast: (message) => {
      rt.buildHost?.showNotice(message);
    },
    instant: actions.frozenSim,
  });
  const hudCallbacks = createHudActionHandlers(rt, overlayStack);
  rt.hud = createCityHud(metrics, rt.state, rt.clock, hudCallbacks);
  layers.hudLayer.addChild(rt.hud.view);
  rt.buildHost = mountCityBuildHostIfTerrainReady({
    metrics,
    rt,
    hudLayer: layers.hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
    actions,
  });
  assembleCityScreenLayers({ ...layers, buildHost: rt.buildHost, overlayHost });
  return { popViewCtrl, serviceViewCtrl, overlayHost, hudCallbacks };
}

/** 创建主界面（B1/B1a/G4）：整合 2.5D 分块地图、顶/底栏 HUD、建造系统、数据视图、三类浮层与多层返回栈。 */
export function createCityScreen(
  metrics: UiLayoutMetrics,
  initialState: CityScreenState,
  actions: CityScreenActions,
): CityScreenView {
  const layers = createCityScreenLayers(metrics);
  const overlayStack = createOverlayStack();
  const wheelListeners = new Set<(event: WheelZoomInput) => void>();
  const rt = createInitialRuntime(initialState, actions.now);
  const { popViewCtrl, serviceViewCtrl, overlayHost, hudCallbacks } = setupCityScreenControllers({
    metrics,
    rt,
    layers,
    overlayStack,
    actions,
  });

  const unsubscribeOverlay = subscribeCityOverlays(rt, overlayStack, overlayHost);
  rt.mapView = mountMapOrFallback({
    metrics,
    rt,
    actions,
    backdrop: layers.backdrop,
    mapLayer: layers.mapLayer,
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
    view: layers.view,
    rt,
    metrics,
    hudLayer: layers.hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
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
