import type { BorderPortKind } from '@city-link/protocol';
import {
  canCityLevelUp,
  type CityPopulationSummary,
  type CitySatisfactionBreakdown,
} from '@city-link/sim';
import { Container, Graphics, Rectangle } from 'pixi.js';
import type { FreightViewSubMode, ServiceViewSubMode } from '../../game/build-catalog';
import {
  createEconomyController,
  type EconomyOverlayCategory,
} from '../../game/economy-controller';
import type { NeighborMapEntry } from '../../game/neighbor-loader';
import type { OfflineCardViewModel } from '../../game/offline-card-model';
import type { CityScreenState } from '../../game/start-flow';
import { extractFreightBorderPortsFromPairs } from '../../game/trade-controller';
import {
  type BorderOverlayStats,
  type CityMapView,
  createCityMapView,
  type FreightOverlayStats,
} from '../../render/city-map-view';
import { getNeighborCenterWorld } from '../../render/neighbor-gray-map';
import type { PopulationViewMode } from '../../render/population-overlay';
import type { TrafficSubMode } from '../../render/traffic-overlay';
import { createTerrainOverlayCard } from '../components';
import { createOverlayStack, type OverlayStack, type Point2D } from '../overlay';
import { type AdPendingStaticFrameOptions, createAdPendingFxLayer } from './ad-pending-fx';
import { resolveSimNetIncomeNegative } from './build-host-sim';
import {
  type CityBuildHostCallbacks,
  type CityBuildHostHandle,
  createCityBuildHost,
} from './city-build-host';
import {
  createCityTrafficFlow,
  createDataViewControllers,
  type EconomyViewController,
  type PopulationViewController,
  type PopulationViewOpenOptions,
  type ServiceDataViewController,
  type ServiceDataViewOpenOptions,
} from './city-data-views';
import {
  type CityFeatureBindings,
  createCityFeatureBindings,
  type LevelUpRitualOpenParams,
} from './city-economy-bindings';
import {
  buildCityHudStructureKey,
  type CityHudCallbacks,
  createCityHud,
  resolveConnectionStatus,
  resolveDisplayMoney,
  resolveProtectionDaysLeft,
} from './city-hud';
import {
  attachCityMyCityFlow,
  bindGraphicsQualitySetting,
  createWiredCityEndedScreen,
  syncForcedRenameOverlay,
} from './city-my-city-bindings';
import { type CityOfflineBindings, createCityOfflineBindings } from './city-offline-bindings';
import {
  attachCityOnboardingBindings,
  type CityOnboardingBindings,
} from './city-onboarding-bindings';
import {
  type CityMiniCardKind,
  type CityOverlayHost,
  type CityOverlayMeta,
  createCityOverlayHost,
} from './city-overlays';
import {
  type CityScreenLayers,
  type CityScreenRuntime,
  computeCurrentClock,
  createCityScreenLayers,
  createCityScreenRuntime,
  type DataViewDeps,
  isAnyStandaloneViewOpen,
  readCityPopulationSummary,
  readCitySatisfactionBreakdown,
} from './city-screen-runtime';
import type { LevelUpRitualHandle } from './level-up-ritual';
import type { MailTabId } from './mail-screen';
import type { OfflineCollectFxStaticFrameOptions } from './offline-collect-fx';
import type { ActivePopulationViewMode } from './population-view';
import type { SatisfactionFactorTarget } from './satisfaction-card';
import type { ActiveServiceDataViewMode } from './service-views';
import { createSocialMapFlowHost } from './social-map-flow-host';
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
  resolveProtectionDaysLeft,
  truncateTextToWidth,
} from './city-hud';

const CLOCK_REFRESH_INTERVAL_MS = 1_000;
const INITIAL_BUBBLE_EDGE_PAD = 16;
/** 画面定格时，箭头、车和闪烁都停在这一刻。 */
const FROZEN_TRANSPORT_TIME_MS = 0;

export interface CityScreenView extends ScreenView {
  readonly buildHost?: CityBuildHostHandle | null;
  updateHud(next: CityScreenState): void;
  openEconomyCard(): void;
  openLevelCard(): void;
  openMailScreen(tab?: MailTabId): void;
  openEconomyView(category: EconomyOverlayCategory): void;
  closeEconomyView(): void;
  getEconomyViewCategory(): EconomyOverlayCategory | null;
  openLevelUpRitual(params: LevelUpRitualOpenParams): LevelUpRitualHandle;
  closeLevelUpRitual(): void;
  setBadgeGlowProgress(phase01: number | null): void;
  setAdPendingPreview(options: AdPendingStaticFrameOptions | null): void;
  setOfflineCatchUpPreview(progressPercent: number | null): void;
  setOfflineCardPreview(vm: OfflineCardViewModel | null): void;
  setOfflineCollectFxPreview(options: OfflineCollectFxStaticFrameOptions | null): void;
  openBorderPortById(pairId: string, kind: BorderPortKind): boolean;
  setBorderFrozenTime(timeMs: number | null, pulsePhase01?: number | null): void;
  setFreightAnimationPhase(phase01: number | null): void;
  setOnboardingPointerPhase(phase01: number | null): void;
  setOnboardingOutroProgress(progress01: number): void;
  setOnboardingOutroPaused(paused: boolean): void;
  getBorderOverlayStats(): BorderOverlayStats | null;
  getFreightOverlayStats(): FreightOverlayStats | null;
  openPopulationCard(): void;
  openSatisfactionCard(): void;
  openViewTray(): void;
  openPopulationView(mode?: ActivePopulationViewMode, options?: PopulationViewOpenOptions): void;
  closePopulationView(): void;
  getPopulationViewMode(): PopulationViewMode;
  openServiceDataView(mode: ActiveServiceDataViewMode, options?: ServiceDataViewOpenOptions): void;
  closeServiceDataView(): void;
  getServiceDataViewState(): {
    readonly mode: ActiveServiceDataViewMode | 'none';
    readonly serviceSubMode: ServiceViewSubMode;
    readonly trafficSubMode: TrafficSubMode;
    readonly freightSubMode: FreightViewSubMode;
  };
  tickFrame(deltaMs: number): void;
  handleWheelZoom(event: WheelZoomInput): void;
  handlePointerCancel(pointerId: number | null): void;
}

function openRegionScreenFromHud(rt: CityScreenRuntime, overlayStack: OverlayStack): void {
  overlayStack.dismissPrimaryOverlay();
  if (rt.socialMapController) {
    void rt.socialMapController.openRegionMap();
    return;
  }
  overlayStack.pushFullScreen({ id: 'region', title: rt.state.city.regionName });
}

function closeBuildOverlays(rt: CityScreenRuntime): void {
  rt.buildHost?.closeTray();
  if (rt.buildHost?.hasBlockingOverlay()) rt.buildHost.dismissOverlay();
}

function createHudActionHandlers(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
  featureBindings: CityFeatureBindings,
): CityHudCallbacks {
  const ifUnlocked =
    <TArgs extends unknown[]>(fn: (...args: TArgs) => void) =>
    (...args: TArgs) => {
      if (!rt.isOfflineInteractionLocked?.()) fn(...args);
    };
  const unlockedMini = (id: CityMiniCardKind) =>
    ifUnlocked((anchor?: Point2D) => {
      closeBuildOverlays(rt);
      overlayStack.togglePrimary({ kind: 'mini-card', id, meta: anchor ? { anchor } : undefined });
    });
  return {
    onPressLevel: ifUnlocked((anchor: Point2D) => {
      closeBuildOverlays(rt);
      featureBindings.handlePressLevelBadge(anchor);
    }),
    onPressTime: ifUnlocked((anchor: Point2D) => {
      closeBuildOverlays(rt);
      overlayStack.togglePrimary({ kind: 'bubble', id: 'game-date', meta: { anchor } });
    }),
    onPressMoney: unlockedMini('money'),
    onPressPopulation: unlockedMini('population'),
    onPressSatisfaction: unlockedMini('satisfaction'),
    onPressMail: ifUnlocked(() => {
      closeBuildOverlays(rt);
      featureBindings.handlePressMail();
    }),
    onPressSkipOnboarding: ifUnlocked(() => {
      rt.onboardingController?.requestSkip();
    }),
    onPressMyCities: ifUnlocked(() => {
      closeBuildOverlays(rt);
      overlayStack.dismissPrimaryOverlay();
      rt.myCityFlow?.openMyCities();
    }),
    onPressBuild: ifUnlocked(() => {
      if (rt.buildHost) {
        overlayStack.dismissPrimaryOverlay();
        rt.buildHost.toggleTray();
      } else {
        overlayStack.togglePrimary({ kind: 'mini-card', id: 'build' });
      }
    }),
    onPressView: unlockedMini('view'),
    onPressRegion: ifUnlocked(() => {
      closeBuildOverlays(rt);
      openRegionScreenFromHud(rt, overlayStack);
    }),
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

/** 地图手势转给建造宿主；看车流去向时只移动地图；经济着色视图下仅点中着色目标才冒气泡。 */
function buildMapBuildGestureCallbacks(rt: CityScreenRuntime) {
  return {
    isBuildStrokeMode: () => Boolean(rt.buildHost?.isBuildStrokeMode()),
    shouldAcceptStroke: (event: Parameters<CityBuildHostHandle['shouldAcceptStroke']>[0]) =>
      Boolean(rt.buildHost?.shouldAcceptStroke(event)),
    onTapMap: (event: Parameters<CityBuildHostHandle['handleMapTap']>[0]) => {
      if (rt.isOfflineInteractionLocked?.() || rt.trafficFlow.isOpen()) return;
      if (rt.economyViewCategory !== null) {
        const data = rt.economyController?.getEconomyOverlayData(rt.economyViewCategory);
        if (data) rt.buildHost?.handleEconomyMapTap(event, data);
        return;
      }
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

interface MapMountParams extends DataViewDeps {
  readonly actions: Pick<
    StartFlowUiActions,
    'onRetryTerrain' | 'onRequestNeighbors' | 'now' | 'frozenSim'
  >;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly onTapNeighbor: (entry: NeighborMapEntry, screenPos: Point2D) => void;
  readonly onCameraChange: () => void;
}

/** 把定格、邻居和开场镜头交给刚建好的地图。 */
function initMapView(mapView: CityMapView, state: CityScreenState, isFrozen: boolean): void {
  if (isFrozen) mapView.setTransportFrozenTime(FROZEN_TRANSPORT_TIME_MS);
  if (state.neighbors.length > 0) mapView.setNeighbors(state.neighbors);
  if (state.initialCamera) {
    const cam = state.initialCamera;
    mapView.setCameraInstant(cam.worldX, cam.worldY, cam.zoom);
  }
}

function mountMapOrFallback(params: MapMountParams): CityMapView | null {
  const { metrics, rt, actions, layers, overlayStack, wheelListeners } = params;
  const state = rt.state;
  if (!state.terrain) {
    mountTerrainFallback(metrics, state, layers.backdrop, layers.mapLayer, {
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
      overlayStack.hasFullScreen() ||
      Boolean(rt.myCityFlow?.isOpen()) ||
      Boolean(rt.socialMapFlow?.isOpen()) ||
      rt.s2Modal !== null ||
      resolveUpdateOverlayMode(rt.state) !== 'none' ||
      Boolean(rt.isOfflineMapInputBlocked?.()),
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
  initMapView(mapView, state, Boolean(actions.frozenSim));
  layers.mapLayer.addChild(mapView.view);
  return mapView;
}

function syncNeighborAnchorForRuntime(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
  overlayHost: CityOverlayHost,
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

function stepCityClockTick(
  rt: CityScreenRuntime,
  deltaMs: number,
  deps: {
    featureBindings: CityFeatureBindings;
    onProtectionDaysChanged: (daysLeft: number) => void;
    nowFn?: () => number;
  },
): void {
  rt.clockAccumMs += Math.max(0, deltaMs);
  if (rt.clockAccumMs < CLOCK_REFRESH_INTERVAL_MS) return;
  rt.clockAccumMs %= CLOCK_REFRESH_INTERVAL_MS;
  rt.clock = computeCurrentClock(rt.state, deps.nowFn);
  rt.hud.updateClock(rt.clock);
  const nowMs = rt.state.clockNowMs ?? (deps.nowFn?.() ?? Date.now()) + rt.state.serverTimeOffsetMs;
  const nextProtDays = resolveProtectionDaysLeft(rt.state, nowMs);
  if (nextProtDays !== rt.state.protectionDaysLeft) {
    deps.onProtectionDaysChanged(nextProtDays);
  }
  deps.featureBindings.stepSecondTick(nowMs);
}

function stepCityScreenFrame(
  rt: CityScreenRuntime,
  deltaMs: number,
  deps: {
    overlayHost: CityOverlayHost;
    featureBindings: CityFeatureBindings;
    offlineBindings: CityOfflineBindings;
    onboardingBindings: CityOnboardingBindings;
    onProtectionDaysChanged: (daysLeft: number) => void;
    nowFn?: () => number;
  },
): void {
  rt.mapView?.update(deltaMs);
  rt.buildHost?.tickFrame(deltaMs);
  rt.myCityFlow?.tickFrame(deltaMs);
  rt.socialMapFlow?.tickFrame(deltaMs);
  rt.trafficFlow.step();
  rt.adPendingFx?.update(deltaMs);
  deps.overlayHost.step(deltaMs);
  deps.featureBindings.stepFrame(deltaMs);
  deps.offlineBindings.stepFrame(deltaMs);
  deps.onboardingBindings.step(deltaMs);
  stepCityClockTick(rt, deltaMs, deps);
}

function resolveAlignedBankruptcyFields(
  rt: CityScreenRuntime,
  next: CityScreenState,
  nowMs: number,
): Pick<CityScreenState, 'inBankruptcyProtection' | 'bankruptcyRemainingSec'> {
  if (next.inBankruptcyProtection !== undefined) {
    return {
      inBankruptcyProtection: next.inBankruptcyProtection,
      bankruptcyRemainingSec: next.bankruptcyRemainingSec ?? 0,
    };
  }
  if (rt.economyController) {
    const hud = rt.economyController.getHudSnapshot(nowMs);
    return {
      inBankruptcyProtection: hud.inBankruptcyProtection,
      bankruptcyRemainingSec: hud.bankruptcyRemainingSec,
    };
  }
  if (rt.state.inBankruptcyProtection !== undefined) {
    return {
      inBankruptcyProtection: rt.state.inBankruptcyProtection,
      bankruptcyRemainingSec: rt.state.bankruptcyRemainingSec ?? 0,
    };
  }
  return {};
}

function alignStateWithControllers(
  rt: CityScreenRuntime,
  next: CityScreenState,
  nowMs: number,
  fromExternal: boolean,
): CityScreenState {
  const bankruptcy = resolveAlignedBankruptcyFields(rt, next, nowMs);
  if (!fromExternal || !rt.buildHost) {
    return { ...next, ...bankruptcy };
  }
  const simState = rt.buildHost.simSession.getState();
  const nextXpTotal = next.city.xpTotal ?? next.city.xp;
  const keepLocalXp = simState.level === next.city.level && simState.xpTotal > nextXpTotal;
  const xpPatch = keepLocalXp
    ? {
        city: { ...next.city, xp: simState.xp, xpTotal: simState.xpTotal },
        canLevelUp: canCityLevelUp(
          simState.level,
          simState.xpTotal,
          rt.buildHost.simSession.getConfig(),
        ),
      }
    : {};
  const netPatch =
    simState.recentHourlyLedger.length > 0
      ? { netIncomeNegative: resolveSimNetIncomeNegative(simState, next.netIncomeNegative) }
      : {};
  return { ...next, ...bankruptcy, ...xpPatch, ...netPatch };
}

function buildEconomyOrLevelCardKey(state: CityScreenState): string {
  return [
    resolveConnectionStatus(state),
    String(state.city.level),
    String(state.city.xp),
    String(state.canLevelUp ?? ''),
    String(Boolean(state.inBankruptcyProtection)),
  ].join(':');
}

function syncOpenEconomyOrLevelCard(
  rt: CityScreenRuntime,
  prevState: CityScreenState,
  overlayStack?: OverlayStack,
  overlayHost?: CityOverlayHost,
): void {
  if (!overlayStack || !overlayHost) return;
  const primary = overlayStack.getState().primary;
  if (primary?.kind !== 'mini-card') return;
  if (primary.id !== 'money' && primary.id !== 'level') return;
  const nextKey = buildEconomyOrLevelCardKey(rt.state);
  if (nextKey === buildEconomyOrLevelCardKey(prevState)) return;
  rt.lastC1C5SummaryKey = nextKey;
  overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
}

function updateHudInPlace(rt: CityScreenRuntime, next: CityScreenState): void {
  if (!rt.isOfflineMoneyRollActive?.()) {
    rt.hud.updateMoney(resolveDisplayMoney(next));
  }
  rt.hud.updateBankruptcy(Boolean(next.inBankruptcyProtection), next.bankruptcyRemainingSec ?? 0);
  rt.hud.updateClock(rt.clock);
}

function applyHudVisuals(
  rt: CityScreenRuntime,
  aligned: CityScreenState,
  deps: {
    metrics: UiLayoutMetrics;
    hudLayer: Container;
    hudCallbacks: CityHudCallbacks;
  },
): void {
  if (buildCityHudStructureKey(aligned) === rt.hud.structureKey) {
    updateHudInPlace(rt, aligned);
    return;
  }
  for (const child of deps.hudLayer.removeChildren()) child.destroy({ children: true });
  rt.hud = createCityHud(deps.metrics, aligned, rt.clock, deps.hudCallbacks);
  rt.hud.setTrayFocusMode(rt.trayFocusActive);
  const onboardingVm = rt.onboardingController?.getViewModel();
  rt.hud.setOnboardingSkipVisible(Boolean(onboardingVm?.active && onboardingVm.showSkipButton));
  rt.hud.setPendingMoneySpinner(
    rt.adPendingStaticPreview || rt.adController?.getPendingMoney()?.phase === 'pending',
  );
  deps.hudLayer.addChild(rt.hud.view);
  rt.onOnboardingUiChanged?.();
}

function syncBuildHostHudState(rt: CityScreenRuntime, aligned: CityScreenState): void {
  const { buildHost } = rt;
  if (!buildHost) return;
  buildHost.setInteractionLocked(Boolean(aligned.cityInteractionLocked));
  if (aligned.inBankruptcyProtection !== undefined) {
    buildHost.syncBankruptcyHud(
      aligned.inBankruptcyProtection,
      aligned.bankruptcyRemainingSec ?? 0,
    );
  }
}

function syncHudSideEffects(
  rt: CityScreenRuntime,
  prevState: CityScreenState,
  aligned: CityScreenState,
): void {
  syncBuildHostHudState(rt, aligned);
  if (resolveUpdateOverlayMode(aligned) !== 'none') {
    rt.mapView?.cancelPointer(null);
    rt.buildHost?.cancelActiveHold();
  }
  if (aligned.neighbors !== prevState.neighbors) {
    rt.mapView?.setNeighbors(aligned.neighbors);
    rt.borderController?.setNeighbors(aligned.neighbors);
  }
  if (resolveConnectionStatus(aligned) !== resolveConnectionStatus(prevState)) {
    rt.onboardingController?.setOnline(resolveConnectionStatus(aligned) === 'online');
  }
}

function syncOpenNeighborBubbleIfChanged(
  rt: CityScreenRuntime,
  prevState: CityScreenState,
  overlayStack?: OverlayStack,
  overlayHost?: CityOverlayHost,
): void {
  if (!overlayStack || !overlayHost) return;
  const primary = overlayStack.getState().primary;
  if (primary?.kind !== 'bubble' || primary.id !== 'neighbor') return;
  if (
    rt.state.neighbors === prevState.neighbors &&
    resolveConnectionStatus(rt.state) === resolveConnectionStatus(prevState)
  ) {
    return;
  }
  overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
}

function applyHudUpdate(
  rt: CityScreenRuntime,
  next: CityScreenState,
  deps: {
    metrics: UiLayoutMetrics;
    hudLayer: Container;
    hudCallbacks: CityHudCallbacks;
    overlayStack?: OverlayStack;
    overlayHost?: CityOverlayHost;
    nowFn?: () => number;
    fromExternal?: boolean;
  },
): void {
  const prevState = rt.state;
  if (deps.fromExternal) rt.buildHost?.onExternalStateUpdate(next);
  const nowMs = next.clockNowMs ?? (deps.nowFn?.() ?? Date.now()) + next.serverTimeOffsetMs;
  const aligned = alignStateWithControllers(rt, next, nowMs, Boolean(deps.fromExternal));
  rt.state = aligned;
  rt.clock = computeCurrentClock(aligned, deps.nowFn);
  syncHudSideEffects(rt, prevState, aligned);
  applyHudVisuals(rt, aligned, deps);
  syncOpenEconomyOrLevelCard(rt, prevState, deps.overlayStack, deps.overlayHost);
  syncOpenNeighborBubbleIfChanged(rt, prevState, deps.overlayStack, deps.overlayHost);
}

function destroyCityScreenResources(params: {
  readonly view: Container;
  readonly rt: CityScreenRuntime;
  readonly overlayHost: CityOverlayHost;
  readonly featureBindings: CityFeatureBindings;
  readonly offlineBindings: CityOfflineBindings;
  readonly onboardingBindings: CityOnboardingBindings;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly unsubscribeOverlay: () => void;
  readonly unsubscribeQuality: () => void;
}): void {
  params.unsubscribeQuality();
  params.unsubscribeOverlay();
  params.wheelListeners.clear();
  params.onboardingBindings.dispose();
  params.offlineBindings.dispose();
  params.featureBindings.dispose();
  params.rt.s2Modal?.handle.destroy();
  params.rt.s2Modal = null;
  params.rt.socialMapFlow?.destroy();
  params.rt.socialMapFlow = null;
  params.rt.myCityFlow?.destroy();
  params.rt.myCityFlow = null;
  params.rt.populationViewUi?.destroy();
  params.rt.populationViewUi = null;
  params.rt.serviceViewUi?.destroy();
  params.rt.serviceViewUi = null;
  params.rt.economyViewUi?.destroy();
  params.rt.economyViewUi = null;
  params.rt.buildHost?.destroy();
  params.rt.buildHost = null;
  params.rt.adPendingFx?.destroy();
  params.rt.adPendingFx = null;
  params.overlayHost.destroy();
  params.rt.mapView?.destroy();
  params.rt.mapView = null;
  params.view.destroy({ children: true });
}

function createEconomyViewMethods(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
  overlayHost: CityOverlayHost,
  economyViewCtrl: EconomyViewController,
  featureBindings: CityFeatureBindings,
) {
  return {
    openMailScreen: (tab?: MailTabId) => {
      economyViewCtrl.close(false);
      overlayStack.pushFullScreen({ id: 'mail', title: '站内信', meta: tab ? { tab } : undefined });
      if (tab) overlayHost.setActiveMailTab(tab);
    },
    openEconomyView: (category: EconomyOverlayCategory) => {
      economyViewCtrl.open(category);
    },
    closeEconomyView: () => {
      economyViewCtrl.close(false);
    },
    getEconomyViewCategory: () => rt.economyViewCategory,
    openLevelUpRitual: (ritualParams: LevelUpRitualOpenParams) =>
      featureBindings.openLevelUpRitual(ritualParams),
    closeLevelUpRitual: () => {
      featureBindings.closeLevelUpRitual();
    },
    setBadgeGlowProgress: (phase01: number | null) => {
      rt.hud.setBadgeGlowProgress(phase01);
    },
    setAdPendingPreview: (options: AdPendingStaticFrameOptions | null) => {
      rt.adPendingStaticPreview = options !== null;
      rt.hud.setPendingMoneySpinner(
        options !== null || rt.adController?.getPendingMoney()?.phase === 'pending',
      );
      rt.adPendingFx?.setStaticFrame(options);
    },
    openBorderPortById: (pairId: string, kind: BorderPortKind) =>
      rt.buildHost?.openBorderPortById(pairId, kind) ?? false,
    setBorderFrozenTime: (timeMs: number | null, pulsePhase01?: number | null) => {
      rt.mapView?.setBorderFrozenTime(timeMs, pulsePhase01);
    },
    setFreightAnimationPhase: (phase01: number | null) => {
      rt.mapView?.setFreightAnimationPhase(phase01);
    },
    getBorderOverlayStats: () => rt.mapView?.getRenderStats().borderOverlay ?? null,
    getFreightOverlayStats: () => rt.mapView?.getRenderStats().freightOverlay ?? null,
  };
}

function createDataViewAccessors(
  rt: CityScreenRuntime,
  popViewCtrl: PopulationViewController,
  serviceViewCtrl: ServiceDataViewController,
) {
  return {
    openPopulationView: (
      mode: ActivePopulationViewMode = 'population',
      opts?: PopulationViewOpenOptions,
    ) => {
      popViewCtrl.open(mode, opts);
    },
    closePopulationView: () => {
      popViewCtrl.close(false);
    },
    getPopulationViewMode: () => rt.populationViewMode,
    openServiceDataView: (mode: ActiveServiceDataViewMode, opts?: ServiceDataViewOpenOptions) => {
      serviceViewCtrl.open(mode, opts);
    },
    closeServiceDataView: () => {
      serviceViewCtrl.close(false);
    },
    getServiceDataViewState: () => ({
      mode: rt.serviceViewMode,
      serviceSubMode: rt.serviceViewSubMode,
      trafficSubMode: rt.trafficSubMode,
      freightSubMode: rt.freightSubMode,
    }),
  };
}

function createOnboardingAndOfflinePreviewMethods(
  offlineBindings: CityOfflineBindings,
  onboardingBindings: CityOnboardingBindings,
) {
  return {
    setOnboardingPointerPhase: (phase01: number | null) => {
      onboardingBindings.setPointerPhase(phase01);
    },
    setOnboardingOutroProgress: (progress01: number) => {
      onboardingBindings.setOutroProgress(progress01);
    },
    setOnboardingOutroPaused: (paused: boolean) => {
      onboardingBindings.setOutroPaused(paused);
    },
    setOfflineCatchUpPreview: (progressPercent: number | null) => {
      offlineBindings.setCatchUpPreview(progressPercent);
    },
    setOfflineCardPreview: (vm: OfflineCardViewModel | null) => {
      offlineBindings.setCardPreview(vm);
    },
    setOfflineCollectFxPreview: (options: OfflineCollectFxStaticFrameOptions | null) => {
      offlineBindings.setCollectFxPreview(options);
    },
  };
}

function createCityScreenViewMethods(params: {
  readonly rt: CityScreenRuntime;
  readonly overlayStack: OverlayStack;
  readonly overlayHost: CityOverlayHost;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
  readonly economyViewCtrl: EconomyViewController;
  readonly featureBindings: CityFeatureBindings;
  readonly offlineBindings: CityOfflineBindings;
  readonly onboardingBindings: CityOnboardingBindings;
}) {
  const {
    rt,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
    economyViewCtrl,
    featureBindings,
    offlineBindings,
    onboardingBindings,
  } = params;
  const openPrimaryCard = (id: 'money' | 'level' | 'population' | 'satisfaction' | 'view') => {
    popViewCtrl.close(false);
    serviceViewCtrl.close(false);
    economyViewCtrl.close(false);
    overlayStack.openPrimary({ kind: 'mini-card', id });
  };
  return {
    ...createEconomyViewMethods(rt, overlayStack, overlayHost, economyViewCtrl, featureBindings),
    ...createDataViewAccessors(rt, popViewCtrl, serviceViewCtrl),
    ...createOnboardingAndOfflinePreviewMethods(offlineBindings, onboardingBindings),
    openEconomyCard: () => {
      openPrimaryCard('money');
    },
    openLevelCard: () => {
      openPrimaryCard('level');
    },
    openPopulationCard: () => {
      openPrimaryCard('population');
    },
    openSatisfactionCard: () => {
      openPrimaryCard('satisfaction');
    },
    openViewTray: () => {
      openPrimaryCard('view');
    },
  };
}

interface CityScreenHandleParams {
  readonly view: Container;
  readonly rt: CityScreenRuntime;
  readonly metrics: UiLayoutMetrics;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: OverlayStack;
  readonly overlayHost: CityOverlayHost;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
  readonly economyViewCtrl: EconomyViewController;
  readonly featureBindings: CityFeatureBindings;
  readonly offlineBindings: CityOfflineBindings;
  readonly onboardingBindings: CityOnboardingBindings;
  readonly wheelListeners: Set<(event: WheelZoomInput) => void>;
  readonly unsubscribeOverlay: () => void;
  readonly unsubscribeQuality: () => void;
  readonly onSyncS2AndFlow: () => void;
  readonly nowFn?: () => number;
}

function createScreenInputHandlers(
  rt: CityScreenRuntime,
  wheelListeners: Set<(event: WheelZoomInput) => void>,
) {
  return {
    handleWheelZoom: (event: WheelZoomInput) => {
      if (rt.socialMapFlow?.isOpen()) {
        rt.socialMapFlow.handleWheelZoom(event);
        return;
      }
      if (rt.myCityFlow?.isOpen()) {
        rt.myCityFlow.handleWheelZoom(event);
        return;
      }
      for (const listener of wheelListeners) listener(event);
    },
    handlePointerCancel: (pointerId: number | null) => {
      rt.mapView?.cancelPointer(pointerId);
      rt.buildHost?.cancelActiveHold();
      rt.myCityFlow?.handlePointerCancel(pointerId);
      rt.socialMapFlow?.handlePointerCancel(pointerId);
    },
  };
}

function createCityScreenHandle(params: CityScreenHandleParams): CityScreenView {
  const { rt, overlayHost, featureBindings, offlineBindings, onboardingBindings } = params;
  const hudDeps = {
    metrics: params.metrics,
    hudLayer: params.hudLayer,
    hudCallbacks: params.hudCallbacks,
    overlayStack: params.overlayStack,
    overlayHost,
    nowFn: params.nowFn,
  };
  const onProtectionDaysChanged = (daysLeft: number) => {
    applyHudUpdate(
      rt,
      { ...rt.state, protectionDaysLeft: daysLeft },
      { ...hudDeps, fromExternal: false },
    );
  };
  return {
    view: params.view,
    get buildHost() {
      return rt.buildHost;
    },
    updateHud: (next) => {
      applyHudUpdate(rt, next, { ...hudDeps, fromExternal: true });
      offlineBindings.syncFromCityState();
      offlineBindings.syncGateState();
      params.onSyncS2AndFlow();
    },
    ...createCityScreenViewMethods(params),
    tickFrame: (deltaMs) => {
      stepCityScreenFrame(rt, deltaMs, {
        overlayHost,
        featureBindings,
        offlineBindings,
        onboardingBindings,
        onProtectionDaysChanged,
        nowFn: params.nowFn,
      });
    },
    ...createScreenInputHandlers(rt, params.wheelListeners),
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
  overlayStack: OverlayStack,
): (entry: NeighborMapEntry, screenPos: Point2D) => void {
  return (entry, screenPos) => {
    if (rt.isOfflineInteractionLocked?.() || rt.trafficFlow.isOpen()) return;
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

type CityScreenActions = Pick<
  StartFlowUiActions,
  | 'onRetryTerrain'
  | 'onRequestNeighbors'
  | 'getBuildSyncSink'
  | 'getSimSession'
  | 'getEconomyController'
  | 'getLevelController'
  | 'getMailController'
  | 'getBorderController'
  | 'getNotifySubscribeController'
  | 'getRewardedAdController'
  | 'getOfflineReturnController'
  | 'getOnboardingController'
  | 'getMyCityController'
  | 'getSocialMapController'
  | 'getClientSettingsStore'
  | 'onRequestCustomTextInput'
  | 'onDismissTextInput'
  | 'onOfflineCardGateChange'
  | 'onSpeedUpRequest'
  | 'simSession'
  | 'economyController'
  | 'levelController'
  | 'mailController'
  | 'borderController'
  | 'notifySubscribeController'
  | 'adController'
  | 'offlineReturnController'
  | 'onboardingController'
  | 'myCityController'
  | 'socialMapController'
  | 'clientSettingsStore'
  | 'buildController'
  | 'frozenSim'
  | 'now'
>;

type BuildHostStatePatch = Parameters<CityBuildHostCallbacks['onModeOrStateChanged']>[0];

function mergePatchCityXp(
  prev: CityScreenState,
  patch: BuildHostStatePatch,
): { readonly changed: boolean; readonly patchFields: Partial<CityScreenState> } {
  const nextXp = patch.xp ?? prev.city.xp;
  const nextXpTotal = patch.xpTotal ?? prev.city.xpTotal;
  const nextCanLevelUp = patch.canLevelUp ?? prev.canLevelUp;
  const xpChanged = nextXp !== prev.city.xp || nextXpTotal !== prev.city.xpTotal;
  const changed = xpChanged || nextCanLevelUp !== prev.canLevelUp;
  return {
    changed,
    patchFields: {
      ...(xpChanged
        ? {
            city: {
              ...prev.city,
              xp: nextXp,
              ...(nextXpTotal !== undefined ? { xpTotal: nextXpTotal } : {}),
            },
          }
        : {}),
      ...(nextCanLevelUp !== undefined ? { canLevelUp: nextCanLevelUp } : {}),
    },
  };
}

function mergePatchScalarFields(
  prev: CityScreenState,
  patch: BuildHostStatePatch,
): {
  readonly changed: boolean;
  readonly fields: Pick<
    CityScreenState,
    'population' | 'satisfactionTier' | 'netIncomeNegative' | 'hasNewBuildCards'
  >;
} {
  const fields = {
    population: patch.population ?? prev.population,
    satisfactionTier: patch.satisfactionTier ?? prev.satisfactionTier,
    netIncomeNegative: patch.netIncomeNegative ?? prev.netIncomeNegative,
    hasNewBuildCards: patch.hasNewBuildCards,
  };
  const changed =
    fields.population !== prev.population ||
    fields.satisfactionTier !== prev.satisfactionTier ||
    fields.netIncomeNegative !== prev.netIncomeNegative ||
    fields.hasNewBuildCards !== prev.hasNewBuildCards;
  return { changed, fields };
}

function isDisplayMoneyFrozenInState(state: CityScreenState): boolean {
  if (state.displayMoneyFrozen) return true;
  return (
    state.displayMoney !== undefined &&
    state.logicalMoney !== undefined &&
    state.displayMoney !== state.logicalMoney
  );
}

function mergePatchMoneyFields(
  prev: CityScreenState,
  moneyFen: number | undefined,
): { readonly changed: boolean; readonly patch: Partial<CityScreenState> } {
  if (moneyFen === undefined) return { changed: false, patch: {} };
  const frozen = isDisplayMoneyFrozenInState(prev);
  const prevLogical = prev.logicalMoney ?? resolveDisplayMoney(prev);
  if (frozen) {
    return moneyFen === prevLogical
      ? { changed: false, patch: {} }
      : { changed: true, patch: { logicalMoney: moneyFen } };
  }
  if (moneyFen === resolveDisplayMoney(prev) && moneyFen === prevLogical) {
    return { changed: false, patch: {} };
  }
  return {
    changed: true,
    patch: { money: moneyFen, displayMoney: moneyFen, logicalMoney: moneyFen },
  };
}

function buildMergedCityStateFromPatch(
  prev: CityScreenState,
  patch: BuildHostStatePatch,
): CityScreenState | null {
  const moneyMerged = mergePatchMoneyFields(prev, patch.moneyFen);
  const xpMerged = mergePatchCityXp(prev, patch);
  const scalarMerged = mergePatchScalarFields(prev, patch);
  if (!moneyMerged.changed && !xpMerged.changed && !scalarMerged.changed) return null;
  return {
    ...prev,
    ...moneyMerged.patch,
    ...xpMerged.patchFields,
    ...scalarMerged.fields,
  };
}

function applyBuildHostStatePatch(
  patch: BuildHostStatePatch,
  deps: {
    readonly metrics: UiLayoutMetrics;
    readonly rt: CityScreenRuntime;
    readonly hudLayer: Container;
    readonly hudCallbacks: CityHudCallbacks;
    readonly overlayStack: OverlayStack;
    readonly overlayHost: CityOverlayHost;
    readonly popViewCtrl: PopulationViewController;
    readonly serviceViewCtrl: ServiceDataViewController;
    readonly economyViewCtrl: EconomyViewController;
    readonly nowFn?: () => number;
  },
): void {
  const {
    metrics,
    rt,
    hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
    economyViewCtrl,
    nowFn,
  } = deps;
  if (patch.mode !== 'idle') {
    rt.trafficFlow.close(false);
    popViewCtrl.close(false);
    serviceViewCtrl.close(false);
    economyViewCtrl.close(false);
  }
  rt.trayFocusActive = patch.mode === 'tray';
  hudLayer.visible =
    !isAnyStandaloneViewOpen(rt) && (patch.mode === 'idle' || patch.mode === 'tray');
  rt.hud.setTrayFocusMode(rt.trayFocusActive);

  const nextState = buildMergedCityStateFromPatch(rt.state, patch);
  if (nextState) {
    applyHudUpdate(rt, nextState, {
      metrics,
      hudLayer,
      hudCallbacks,
      overlayStack,
      overlayHost,
      nowFn,
      fromExternal: false,
    });
  }
}

function buildPopulationSummaryKey(summary: CityPopulationSummary): string {
  return `${String(summary.totalPopulation)}:${String(summary.populationDelta1h)}:${String(summary.filledJobs)}:${String(summary.totalJobs)}:${String(summary.unemployedCount)}`;
}

function buildSatisfactionSummaryKey(breakdown: CitySatisfactionBreakdown): string {
  const factorsKey = breakdown.factors.map((f) => `${f.direction}:${String(f.arrows)}`).join(',');
  return `${String(breakdown.tier)}:${factorsKey}`;
}

function readOpenMiniCardSummary(
  rt: CityScreenRuntime,
  cardId: string,
): {
  readonly field: 'lastC1C5SummaryKey' | 'lastC3SummaryKey' | 'lastC4SummaryKey';
  readonly key: string;
} | null {
  if (cardId === 'money' || cardId === 'level') {
    return { field: 'lastC1C5SummaryKey', key: buildEconomyOrLevelCardKey(rt.state) };
  }
  if (cardId === 'population') {
    return {
      field: 'lastC3SummaryKey',
      key: buildPopulationSummaryKey(readCityPopulationSummary(rt)),
    };
  }
  if (cardId === 'satisfaction') {
    return {
      field: 'lastC4SummaryKey',
      key: buildSatisfactionSummaryKey(readCitySatisfactionBreakdown(rt)),
    };
  }
  return null;
}

function refreshOpenMiniCardsIfChanged(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
  overlayHost: CityOverlayHost,
): void {
  const primary = overlayStack.getState().primary;
  const summary = primary?.kind === 'mini-card' ? readOpenMiniCardSummary(rt, primary.id) : null;
  if (!summary) {
    rt.lastC1C5SummaryKey = '';
    rt.lastC3SummaryKey = '';
    rt.lastC4SummaryKey = '';
    return;
  }
  if (rt[summary.field] === summary.key) return;
  rt.lastC1C5SummaryKey = summary.field === 'lastC1C5SummaryKey' ? summary.key : '';
  rt.lastC3SummaryKey = summary.field === 'lastC3SummaryKey' ? summary.key : '';
  rt.lastC4SummaryKey = summary.field === 'lastC4SummaryKey' ? summary.key : '';
  overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
}

interface MountBuildHostParams {
  readonly metrics: UiLayoutMetrics;
  readonly rt: CityScreenRuntime;
  readonly hudLayer: Container;
  readonly hudCallbacks: CityHudCallbacks;
  readonly overlayStack: OverlayStack;
  readonly overlayHost: CityOverlayHost;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
  readonly economyViewCtrl: EconomyViewController;
  readonly actions: CityScreenActions;
}

function buildCityBuildHostCallbacks(params: MountBuildHostParams): CityBuildHostCallbacks {
  const { rt, overlayStack, overlayHost, popViewCtrl, serviceViewCtrl, economyViewCtrl, actions } =
    params;
  return {
    isStandaloneDataViewOpen: () => isAnyStandaloneViewOpen(rt),
    onSpeedUpRequest: actions.onSpeedUpRequest,
    onPressMoney: () => {
      overlayStack.togglePrimary({ kind: 'mini-card', id: 'money' });
    },
    onMoneyFloat: (text) => {
      rt.hud.showMoneyFloat(text);
    },
    onOpenHelp: (pageId) => {
      rt.myCityFlow?.openHelp(pageId, false);
    },
    onTrafficInspect: (request, tileIndex) => {
      rt.trafficFlow.open(request, tileIndex);
    },
    onOpenFreightViewFromBuilding: (_buildingId, tileIndex) => {
      serviceViewCtrl.open('freight', {
        freightSubMode: 'all',
        source: 'e2',
        returnTileIndex: tileIndex,
      });
    },
    onSimSnapshotUpdated: () => {
      popViewCtrl.refresh();
      serviceViewCtrl.refresh();
      economyViewCtrl.refresh();
      refreshOpenMiniCardsIfChanged(rt, overlayStack, overlayHost);
    },
    onTransportHubBuilt: () => {
      const sub = actions.notifySubscribeController ?? actions.getNotifySubscribeController?.();
      void sub?.triggerSubscribe('first_dock_or_freight');
    },
    onModeOrStateChanged: (patch) => {
      applyBuildHostStatePatch(patch, { ...params, nowFn: actions.now });
      rt.onOfflineGateChanged?.();
    },
    onOfflineGateChanged: () => {
      rt.onOfflineGateChanged?.();
    },
    onOnboardingUiChanged: () => {
      rt.onOnboardingUiChanged?.();
    },
  };
}

function resolveOptionalController<T>(
  direct: T | undefined,
  getter?: () => T | undefined,
): T | undefined {
  return direct ?? getter?.();
}

function mountCityBuildHostIfTerrainReady(
  params: MountBuildHostParams,
): CityBuildHostHandle | null {
  const { rt, actions } = params;
  if (!rt.state.terrain) return null;
  return createCityBuildHost({
    metrics: params.metrics,
    initialState: rt.state,
    terrain: rt.state.terrain,
    simSession: resolveOptionalController(actions.simSession, actions.getSimSession),
    levelController: rt.levelController ?? undefined,
    borderController: rt.borderController ?? undefined,
    onboardingController: resolveOptionalController(
      actions.onboardingController,
      actions.getOnboardingController,
    ),
    adController: rt.adController ?? undefined,
    buildController: actions.buildController,
    syncSink: actions.getBuildSyncSink?.(),
    frozenSim: actions.frozenSim,
    now: actions.now,
    callbacks: buildCityBuildHostCallbacks(params),
  });
}

function subscribeCityOverlays(
  rt: CityScreenRuntime,
  overlayStack: OverlayStack,
  overlayHost: CityOverlayHost,
): () => void {
  return overlayStack.subscribe(() => {
    if (overlayStack.hasFullScreen()) {
      rt.mapView?.cancelPointer(null);
      rt.buildHost?.cancelActiveHold();
    }
    overlayHost.syncFromStack(rt.state, rt.clock, rt.hud.row2BottomY);
    rt.onOfflineGateChanged?.();
    rt.onOnboardingUiChanged?.();
  });
}

function handleSatisfactionFactorRoute(params: {
  readonly target: SatisfactionFactorTarget;
  readonly rt: CityScreenRuntime;
  readonly overlayStack: OverlayStack;
  readonly popViewCtrl: PopulationViewController;
  readonly serviceViewCtrl: ServiceDataViewController;
}): void {
  const { target, rt, overlayStack, popViewCtrl, serviceViewCtrl } = params;
  if (target.kind === 'none') return;
  if (target.kind === 'coming-soon') {
    rt.buildHost?.showNotice(target.message);
    return;
  }
  if (target.kind === 'mini-card') {
    overlayStack.openPrimary({ kind: 'mini-card', id: target.card });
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

function assembleCityScreenLayers(
  layers: CityScreenLayers,
  buildHost: CityBuildHostHandle | null,
  overlayHost: CityOverlayHost,
): void {
  const { view } = layers;
  view.addChild(
    layers.backdrop,
    layers.mapLayer,
    layers.onboardingMapLayer,
    layers.hudLayer,
    layers.offlineCatchUpLayer,
    layers.populationViewLayer,
    layers.serviceViewLayer,
    layers.economyViewLayer,
    layers.trafficFlowLayer,
  );
  if (buildHost) {
    view.addChild(buildHost.trayAndModeLayer, buildHost.bubbleLayer, buildHost.undoLayer);
  }
  view.addChild(
    layers.adPendingFxLayer,
    layers.offlineCollectFxLayer,
    overlayHost.primaryLayer,
    layers.onboardingHudLayer,
    overlayHost.fullScreenLayer,
    layers.ritualLayer,
    layers.offlineCardLayer,
    layers.myCityFlowLayer,
    layers.socialMapLayer,
    layers.s2Layer,
  );
}

function ensureFallbackEconomyController(rt: CityScreenRuntime, actions: CityScreenActions): void {
  if (rt.economyController || !rt.buildHost?.simSession) return;
  rt.economyController = createEconomyController({
    session: rt.buildHost.simSession,
    syncController: actions.getBuildSyncSink?.(),
    getBorderPorts: () =>
      extractFreightBorderPortsFromPairs(rt.borderController?.store.get().pairs ?? []),
    now: () => rt.state.clockNowMs ?? (actions.now?.() ?? Date.now()) + rt.state.serverTimeOffsetMs,
  });
}

function buildCityOverlayHostForScreen(
  deps: DataViewDeps,
  ctrls: {
    readonly popViewCtrl: PopulationViewController;
    readonly serviceViewCtrl: ServiceDataViewController;
    readonly featureBindings: CityFeatureBindings;
  },
  frozenSim?: boolean,
): CityOverlayHost {
  const { metrics, rt, overlayStack } = deps;
  return createCityOverlayHost(metrics, overlayStack, {
    ...ctrls.featureBindings.overlayCallbacks,
    getPopulationSummary: () => readCityPopulationSummary(rt),
    getSatisfactionBreakdown: () => readCitySatisfactionBreakdown(rt),
    onOpenPopulationView: (source, mode = 'population') => {
      ctrls.popViewCtrl.open(mode, { source });
    },
    onOpenServiceDataView: (mode, opts) => {
      ctrls.serviceViewCtrl.open(mode, opts);
    },
    onSelectSatisfactionFactor: (_key, target) => {
      handleSatisfactionFactorRoute({
        target,
        rt,
        overlayStack,
        popViewCtrl: ctrls.popViewCtrl,
        serviceViewCtrl: ctrls.serviceViewCtrl,
      });
    },
    onShowToast: (message) => {
      rt.buildHost?.showNotice(message);
    },
    getSeenNewTags: () => rt.buildHost?.simSession.getState().seenNewTags,
    onMarkNewTagSeen: (tag) => {
      rt.buildHost?.buildController.markToolSeen(tag);
    },
    instant: frozenSim,
  });
}

function createFeatureBindingsForScreen(
  deps: DataViewDeps,
  economyViewCtrl: EconomyViewController,
  actions: CityScreenActions,
  refs: { overlayHost?: CityOverlayHost; hudCallbacks?: CityHudCallbacks },
): CityFeatureBindings {
  const { metrics, rt, layers, overlayStack } = deps;
  return createCityFeatureBindings({
    metrics,
    rt,
    layers,
    overlayStack,
    getOverlayHost: () => {
      if (!refs.overlayHost) throw new Error('overlayHost not initialized');
      return refs.overlayHost;
    },
    economyViewCtrl,
    actions,
    onOpenHelpPage: (pageId) => {
      rt.myCityFlow?.openHelp(pageId, false);
    },
    onOpenEndCityConfirm: () => {
      rt.myCityFlow?.openEndConfirm();
    },
    onRefreshHudFromControllers: () => {
      if (!refs.hudCallbacks) return;
      applyHudUpdate(rt, rt.state, {
        metrics,
        hudLayer: layers.hudLayer,
        hudCallbacks: refs.hudCallbacks,
        overlayStack,
        overlayHost: refs.overlayHost,
        nowFn: actions.now,
        fromExternal: false,
      });
    },
  });
}

function attachOfflineBindingsToScreen(
  deps: DataViewDeps,
  actions: CityScreenActions,
  hudCallbacks: CityHudCallbacks,
  overlayHost: CityOverlayHost,
): CityOfflineBindings {
  const { metrics, rt, layers, overlayStack } = deps;
  const offlineBindings = createCityOfflineBindings({
    metrics,
    rt,
    layers,
    overlayStack,
    actions,
    onInteractionLockChanged: (locked) => {
      applyHudUpdate(
        rt,
        { ...rt.state, cityInteractionLocked: locked },
        {
          metrics,
          hudLayer: layers.hudLayer,
          hudCallbacks,
          overlayStack,
          overlayHost,
          nowFn: actions.now,
          fromExternal: false,
        },
      );
    },
  });
  rt.onOfflineGateChanged = () => {
    offlineBindings.syncGateState();
  };
  rt.isOfflineMoneyRollActive = () => offlineBindings.isMoneyRollActive();
  rt.isOfflineInteractionLocked = () => offlineBindings.isCityInteractionLocked();
  rt.isOfflineMapInputBlocked = () => offlineBindings.isMapInputBlocked();
  rt.buildHost?.setInteractionLocked(offlineBindings.isCityInteractionLocked());
  offlineBindings.syncGateState();
  return offlineBindings;
}

function attachCitySocialMapFlow(
  deps: DataViewDeps,
  actions: Pick<CityScreenActions, 'now' | 'frozenSim'>,
): void {
  const { metrics, rt, layers } = deps;
  if (!rt.socialMapController) return;
  rt.socialMapFlow = createSocialMapFlowHost({
    metrics,
    controller: rt.socialMapController,
    isOnline: () => resolveConnectionStatus(rt.state) === 'online',
    now: () => rt.state.clockNowMs ?? (actions.now?.() ?? Date.now()) + rt.state.serverTimeOffsetMs,
    instant: actions.frozenSim,
    onOpenStateChanged: (open) => {
      if (open) {
        rt.mapView?.cancelPointer(null);
        rt.buildHost?.cancelActiveHold();
      }
      rt.onOfflineGateChanged?.();
      rt.onOnboardingUiChanged?.();
    },
  });
  layers.socialMapLayer.addChild(rt.socialMapFlow.view);
}

function mountHudAndAdPendingFx(
  metrics: UiLayoutMetrics,
  rt: CityScreenRuntime,
  layers: CityScreenLayers,
  hudCallbacks: CityHudCallbacks,
): void {
  rt.hud = createCityHud(metrics, rt.state, rt.clock, hudCallbacks);
  layers.hudLayer.addChild(rt.hud.view);
  rt.adPendingFx = createAdPendingFxLayer(metrics, () => rt.hud.getMoneyPillTargetPoint(), {
    onFadeFinished: () => {
      rt.adController?.clearPendingMoney();
    },
  });
  layers.adPendingFxLayer.addChild(rt.adPendingFx.view);
  const initialPending = rt.adController?.getPendingMoney() ?? null;
  if (initialPending) {
    rt.hud.setPendingMoneySpinner(initialPending.phase === 'pending');
    rt.adPendingFx.syncState(initialPending);
  }
}

function setupCityScreenControllers(deps: DataViewDeps, actions: CityScreenActions) {
  const { metrics, rt, layers, overlayStack } = deps;
  rt.trafficFlow = createCityTrafficFlow(deps, Boolean(actions.frozenSim));
  const { popViewCtrl, serviceViewCtrl, economyViewCtrl } = createDataViewControllers(deps);
  const refs: { overlayHost?: CityOverlayHost; hudCallbacks?: CityHudCallbacks } = {};
  const featureBindings = createFeatureBindingsForScreen(deps, economyViewCtrl, actions, refs);
  const overlayHost = buildCityOverlayHostForScreen(
    deps,
    { popViewCtrl, serviceViewCtrl, featureBindings },
    actions.frozenSim,
  );
  const hudCallbacks = createHudActionHandlers(rt, overlayStack, featureBindings);
  refs.overlayHost = overlayHost;
  refs.hudCallbacks = hudCallbacks;
  mountHudAndAdPendingFx(metrics, rt, layers, hudCallbacks);
  rt.buildHost = mountCityBuildHostIfTerrainReady({
    metrics,
    rt,
    hudLayer: layers.hudLayer,
    hudCallbacks,
    overlayStack,
    overlayHost,
    popViewCtrl,
    serviceViewCtrl,
    economyViewCtrl,
    actions,
  });
  ensureFallbackEconomyController(rt, actions);
  attachCityMyCityFlow({ metrics, rt, layers, actions });
  attachCitySocialMapFlow(deps, actions);
  const offlineBindings = attachOfflineBindingsToScreen(deps, actions, hudCallbacks, overlayHost);
  const onboardingBindings = attachCityOnboardingBindings({
    metrics,
    rt,
    layers,
    overlayStack,
    actions,
  });
  rt.onOnboardingUiChanged = () => {
    onboardingBindings.sync();
  };
  assembleCityScreenLayers(layers, rt.buildHost, overlayHost);
  syncForcedRenameOverlay({ metrics, rt, layers, actions });
  return {
    popViewCtrl,
    serviceViewCtrl,
    economyViewCtrl,
    featureBindings,
    offlineBindings,
    onboardingBindings,
    overlayHost,
    hudCallbacks,
  };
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
  const rt = createCityScreenRuntime(initialState, actions.now);
  const deps: DataViewDeps = { rt, metrics, layers, overlayStack };
  const controllers = setupCityScreenControllers(deps, actions);
  const { overlayHost } = controllers;

  const unsubscribeOverlay = subscribeCityOverlays(rt, overlayStack, overlayHost);
  rt.mapView = mountMapOrFallback({
    ...deps,
    actions,
    wheelListeners,
    onTapNeighbor: bindNeighborTap(rt, metrics, overlayStack),
    onCameraChange: () => {
      syncNeighborAnchorForRuntime(rt, overlayStack, overlayHost);
      rt.buildHost?.onCameraChange();
      controllers.onboardingBindings.onCameraChange();
    },
  });
  rt.buildHost?.bindMapView(rt.mapView);
  controllers.onboardingBindings.sync();
  const unsubscribeQuality = bindGraphicsQualitySetting(rt, actions);
  return createCityScreenHandle({
    ...controllers,
    view: layers.view,
    rt,
    metrics,
    hudLayer: layers.hudLayer,
    overlayStack,
    wheelListeners,
    unsubscribeOverlay,
    unsubscribeQuality,
    onSyncS2AndFlow: () => {
      rt.myCityFlow?.syncExternalState();
      syncForcedRenameOverlay({ metrics, rt, layers, actions });
    },
    nowFn: actions.now,
  });
}

export type { CityEndedScreenView } from './city-ended-screen';

/** 创建 K1 城市结束整屏：灰色全景、原因图标与短语、开新城与看历史城市（J1）入口。 */
export const createCityEndedScreen = createWiredCityEndedScreen;
