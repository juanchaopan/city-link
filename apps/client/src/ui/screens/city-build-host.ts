/** 主城的建造宿主：连接模拟会话、建造状态机、托盘、建造模式界面、撤销倒数和气泡。 */

import type { BorderPortKind } from '@city-link/protocol';
import {
  canCityLevelUp,
  type CityPopulationSummary,
  type CitySatisfactionBreakdown,
  type CityWasteStatus,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import { Container } from 'pixi.js';
import {
  type BuildCatalogItem,
  type BuildCategoryId,
  isFacilityPlaceTool,
  isRailStationTool,
  isRoadBuildTool,
  isTransportHubTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
} from '../../game/build-catalog';
import {
  type BuildController,
  type BuildInteractionMode,
  createBuildController,
  type ReadonlyBuildStateSnapshot,
} from '../../game/build-controller';
import {
  type CitySimSession,
  createCitySimSession,
  type ReadonlyRoadRenderSnapshot,
} from '../../game/city-sim-bridge';
import type { EconomyOverlayData } from '../../game/economy-controller';
import { resolveHelpPageForBuildTool } from '../../game/help-catalog';
import type { OnboardingSpotlightTarget } from '../../game/onboarding-controller';
import type { CityScreenState } from '../../game/start-flow';
import type { CityMapView } from '../../render/city-map-view';
import type { MapStrokeEvent, MapTapEvent } from '../../render/map-gesture';
import { computePreviewAnchorScreen } from './build-host-anchors';
import { type BorderPortFlyTarget, createBuildHostBorderBridge } from './build-host-border';
import {
  type InspectBubbleOptions,
  openEconomyInspectBubble,
  openInspectBubble,
  refreshBubbleAfterUndo,
} from './build-host-inspect';
import {
  type BuildHostRuntime,
  type CityBuildHostOptions,
  clearActiveBubble,
  mountAnchoredBubble,
  resolveSimNowMs,
  showToastMessage,
  stepToastFade,
} from './build-host-runtime';
import {
  absorbHudDelta,
  resolveSimNetIncomeNegative,
  stepSimForFrame,
  syncSimSnapshotToMap,
  updateConstructionBubble,
} from './build-host-sim';
import { createBuildHostGestureHandlers } from './build-host-strokes';
import { readAdTouchpointSnapshot } from './ad-touchpoint-ui';
import { type BuildModeUiHandle, createBuildModeUi } from './build-mode-ui';
import { createBuildTray } from './build-tray';
import { computeCityDockTopY } from './city-dock';
import { resolveConnectionStatus, resolveDisplayMoney } from './city-hud';
import { computeDemolishAnchorTile } from './demolish-anchor';
import { createDemolishBubbleContent } from './demolish-bubble';
import type { OnboardingTargetRect } from './onboarding-draw';
import type { FirstConnectGuideAnchors } from './onboarding-overlay';
import { createUndoCountdownButton, type UndoCountdownHandle } from './undo-countdown';
import { simSatisfactionTierToUi } from './zone-icons';

export type { CityBuildHostCallbacks, CityBuildHostOptions } from './build-host-runtime';

export interface CityBuildHostHandle {
  readonly trayAndModeLayer: Container;
  readonly bubbleLayer: Container;
  readonly undoLayer: Container;
  readonly simSession: CitySimSession;
  readonly buildController: BuildController;
  bindMapView(mapView: CityMapView | null): void;
  toggleTray(): void;
  openTray(category?: BuildCategoryId, focusItemId?: string): void;
  closeTray(): void;
  isBuildStrokeMode(): boolean;
  isDrawingOnMap(): boolean;
  shouldAcceptStroke(event: MapStrokeEvent): boolean;
  hasBlockingOverlay(): boolean;
  dismissOverlay(): boolean;
  handleStrokeStart(event: MapStrokeEvent): void;
  handleStrokeMove(event: MapStrokeEvent): void;
  handleStrokeEnd(event: MapStrokeEvent): void;
  handleStrokeCancel(): void;
  handleMapTap(event: MapTapEvent): void;
  handleEconomyMapTap(event: MapTapEvent, overlayData: EconomyOverlayData): boolean;
  openInspectBubbleAtTile(tileIndex: number, options?: InspectBubbleOptions): boolean;
  openEconomyInspectBubbleAtTile(tileIndex: number, overlayData: EconomyOverlayData): boolean;
  openBorderPortById(pairId: string, kind: BorderPortKind): boolean;
  flyToBorderPortAndOpenG2(params: BorderPortFlyTarget): void;
  getPopulationSummary(): CityPopulationSummary;
  getSatisfactionBreakdown(): CitySatisfactionBreakdown;
  getWasteStatus(): CityWasteStatus;
  getOnboardingTrayTargetRect(target: OnboardingSpotlightTarget): OnboardingTargetRect | null;
  getTrayTopY(): number | null;
  hasActiveBuildPreview(): boolean;
  getBorderConnectGuideAnchors(): FirstConnectGuideAnchors | null;
  showNotice(message: string): void;
  cancelActiveHold(): void;
  onCameraChange(): void;
  onExternalStateUpdate(next: CityScreenState): void;
  setInteractionLocked(locked: boolean): void;
  syncBankruptcyHud(inProtection: boolean, remainingSec: number): void;
  tickFrame(deltaMs: number): void;
  destroy(): void;
}

function syncUndoButtonView(rt: BuildHostRuntime, nowMs: number, mode: BuildInteractionMode): void {
  const undo = rt.buildController.getActiveUndo(nowMs);
  const bottomY =
    mode === 'idle'
      ? computeCityDockTopY(rt.metrics) - 54
      : mode === 'tray'
        ? (rt.tray?.trayTopY ?? computeCityDockTopY(rt.metrics)) - 54
        : rt.metrics.height - rt.metrics.bottom - 62;
  const key = undo
    ? `${String(undo.batchId)}:${String(Math.ceil(undo.remainingMs / 100))}:${String(bottomY)}`
    : 'none';
  if (key === rt.lastUndoVisibleKey) return;
  rt.lastUndoVisibleKey = key;
  rt.undoBtn.update(undo, bottomY);
}

/** 只选中了被车站压着的铁轨时不能拆，但要打开气泡写明先拆车站。 */
function resolveShownDemolishPreview(snapshot: ReadonlyBuildStateSnapshot) {
  const { mode, isDrawingStroke, demolishPreview } = snapshot;
  if (mode !== 'demolish' || isDrawingStroke || !demolishPreview) return null;
  const isBlocked = (demolishPreview.blockingStationIds?.length ?? 0) > 0;
  return demolishPreview.valid || isBlocked ? demolishPreview : null;
}

function syncDemolishBubbleFromSnapshot(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
): void {
  const preview = resolveShownDemolishPreview(snapshot);
  if (!preview) {
    if (rt.activeBubble?.kind === 'demolish') clearActiveBubble(rt);
    return;
  }
  const borderImpact =
    rt.borderBridge?.evaluateDemolishImpact(preview, snapshot.facilityDemolishPreview) ?? null;
  const built = createDemolishBubbleContent(
    preview,
    simSnap,
    () => {
      const nowMs = resolveSimNowMs(rt);
      if (rt.borderBridge?.confirmDemolishWithBorder(borderImpact, nowMs)) return;
      const res = rt.buildController.confirmDemolish(nowMs);
      if (res.ok) clearActiveBubble(rt);
    },
    {
      zonePreview: snapshot.zoneDemolishPreview,
      facilityPreview: snapshot.facilityDemolishPreview,
      borderImpact,
    },
  );
  mountAnchoredBubble(rt, {
    kind: 'demolish',
    tile: computeDemolishAnchorTile(snapshot, simSnap),
    built,
    hold: built.hold,
  });
}

function hasAnyBuildPreview(snapshot: ReadonlyBuildStateSnapshot): boolean {
  if (snapshot.undergroundVisible || snapshot.facilityValidHighlightTiles.length > 0) return true;
  return [
    snapshot.roadPreview,
    snapshot.railPreview,
    snapshot.railStationPreview,
    snapshot.transitDraft,
    snapshot.busPreview,
    snapshot.metroPreview,
    snapshot.zonePreview,
    snapshot.clearForestPreview,
    snapshot.demolishPreview,
    snapshot.zoneDemolishPreview,
    snapshot.facilityPlacePreview,
    snapshot.facilityBrushPreview,
    snapshot.facilityDemolishPreview,
  ].some((preview) => preview !== null);
}

function syncMapPreviewAndSnapshot(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
): void {
  if (!rt.mapView) return;
  syncSimSnapshotToMap(rt, simSnap);
  if (!rt.callbacks.isStandaloneDataViewOpen?.()) {
    rt.mapView.setDataView(snapshot.activeDataView.mode, snapshot.activeDataView.serviceSubMode);
  }
  rt.mapView.setBuildPreview(hasAnyBuildPreview(snapshot) ? snapshot : null);
}

/** 放设施和火车站时，点亮屏幕里能放的格子。 */
function syncPlacementHighlight(rt: BuildHostRuntime): void {
  const { activeTool } = rt.buildController.getSnapshot(resolveSimNowMs(rt));
  if (!rt.mapView || !(isFacilityPlaceTool(activeTool) || isRailStationTool(activeTool))) return;
  rt.buildController.setFacilityHighlightViewport(rt.mapView.getVisibleTileBounds());
}

function handleTrayCardSelected(rt: BuildHostRuntime, item: BuildCatalogItem): void {
  rt.levelController?.markItemNewTagSeen(item.id);
  rt.buildController.markToolSeen(item.newTag);
  if (item.rewardStatus === 'built') {
    showToastMessage(rt, `${item.name}已在城中`);
    return;
  }
  if (item.rewardStatus === 'constructing') {
    showToastMessage(rt, `${item.name}正在建设中`);
    return;
  }
  if (!item.activeTool) {
    showToastMessage(rt, `${item.name}将于后续版本开放`);
    return;
  }
  rt.borderBridge?.handleLeaveOrSwitchTool();
  const result = rt.buildController.selectTool(item.activeTool);
  if (result.ok) syncPlacementHighlight(rt);
  else rt.tray?.showLockedTooltip(result.requiredLevel);
}

function ensureTrayInstance(rt: BuildHostRuntime, snapshot: ReadonlyBuildStateSnapshot): void {
  if (rt.tray) {
    rt.tray.update(snapshot);
    return;
  }
  rt.tray = createBuildTray(rt.metrics, snapshot, {
    onSelectCategory: (category) => {
      rt.buildController.selectCategory(category);
    },
    onSelectCard: (item) => {
      handleTrayCardSelected(rt, item);
    },
    onPressHelp: (item) => {
      if (rt.callbacks.onOpenHelp) {
        rt.callbacks.onOpenHelp(resolveHelpPageForBuildTool(item.id));
        return;
      }
      showToastMessage(rt, `${item.name}：点击并在地图上拖动建造`);
    },
    onPressDemolish: () => {
      rt.buildController.selectTool('demolish');
    },
  });
  rt.trayAndModeLayer.addChild(rt.tray.view);
}

function updateModeUiForActiveBuild(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
  borderSync: {
    readonly borderPriceOverride: ReturnType<
      NonNullable<BuildHostRuntime['borderBridge']>['syncBuildPreview']
    >['borderPriceOverride'];
    readonly anchorOverride: ReturnType<
      NonNullable<BuildHostRuntime['borderBridge']>['syncBuildPreview']
    >['anchorOverride'];
  },
): void {
  const isOnline = resolveConnectionStatus(rt.cityState) === 'online';
  rt.modeUi.update({
    snapshot,
    moneyFen: resolveDisplayMoney(rt.cityState),
    disconnected: !isOnline,
    previewAnchor: borderSync.anchorOverride ?? computePreviewAnchorScreen(rt.mapView, snapshot),
    borderPriceOverride: borderSync.borderPriceOverride,
    videoTopUpTouchpoint: readAdTouchpointSnapshot(rt.adController, 'video_money', {
      isOnline,
      cityLevel: simSnap.level,
    }),
    pendingMoneySpinner: rt.adController?.getPendingMoney()?.phase === 'pending',
    level: simSnap.level,
    demandBars: simSnap.demandBars,
    inBankruptcyProtection: Boolean(rt.cityState.inBankruptcyProtection),
    bankruptcyRemainingSec: rt.cityState.bankruptcyRemainingSec ?? 0,
  });
}

function syncTrayOrModeLayer(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
): void {
  if (snapshot.mode === 'tray') {
    clearActiveBubble(rt);
    rt.modeUi.view.visible = false;
    ensureTrayInstance(rt, snapshot);
    return;
  }
  if (rt.tray) {
    rt.tray.destroy();
    rt.tray = null;
  }
  const inBuildOrDemolish = snapshot.mode === 'build' || snapshot.mode === 'demolish';
  rt.modeUi.view.visible = inBuildOrDemolish;
  const borderSync = rt.borderBridge?.syncBuildPreview(snapshot) ?? {
    borderPriceOverride: null,
    anchorOverride: null,
  };
  if (inBuildOrDemolish) {
    updateModeUiForActiveBuild(rt, snapshot, simSnap, borderSync);
  }
}

function syncOnboardingUiContext(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
): boolean {
  const ctrl = rt.onboardingController;
  if (!ctrl) return false;
  const trayOpen = snapshot.mode === 'tray';
  const activeCategory = trayOpen ? snapshot.selectedCategory : null;
  const activeTool =
    snapshot.mode === 'build' || snapshot.mode === 'demolish' ? snapshot.activeTool : null;
  return ctrl.setUiContext({ trayOpen, activeCategory, activeTool });
}

function notifyOnboardingAfterBuildConfirm(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
): boolean {
  const ctrl = rt.onboardingController;
  const tool = snapshot.activeTool;
  if (!ctrl || !tool) return false;
  if (isRoadBuildTool(tool)) {
    return ctrl.onRoadBuilt(tool);
  }
  if (isFacilityPlaceTool(tool)) {
    const spec = resolveFacilityPlaceToolSpec(tool);
    return spec?.kind === 'utility_plant' ? ctrl.onUtilityBuilt(spec.subtype) : false;
  }
  if (isZoneBuildTool(tool)) {
    return ctrl.onZonePainted(toolToBrushZoneType(tool));
  }
  return false;
}

function syncTransportHubHighlightIfNeeded(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  nowMs: number,
): boolean {
  if (
    !rt.mapView ||
    snapshot.mode !== 'build' ||
    snapshot.facilityValidHighlightTiles.length > 0 ||
    !isTransportHubTool(snapshot.activeTool)
  ) {
    return false;
  }
  const prevVersion = snapshot.version;
  rt.buildController.setFacilityHighlightViewport(rt.mapView.getVisibleTileBounds());
  return rt.buildController.getSnapshot(nowMs).version !== prevVersion;
}

function syncBuildUiFromController(
  rt: BuildHostRuntime,
  prebuiltSnapshot?: ReadonlyBuildStateSnapshot,
): void {
  const nowMs = resolveSimNowMs(rt);
  const snapshot = prebuiltSnapshot ?? rt.buildController.getSnapshot(nowMs);
  const simSnap = rt.simSession.getRenderSnapshot(nowMs);
  const hudDelta = absorbHudDelta(rt, simSnap);

  if (syncTransportHubHighlightIfNeeded(rt, snapshot, nowMs)) return;
  syncMapPreviewAndSnapshot(rt, snapshot, simSnap);
  syncTrayOrModeLayer(rt, snapshot, simSnap);
  syncDemolishBubbleFromSnapshot(rt, snapshot, simSnap);
  syncUndoButtonView(rt, nowMs, snapshot.mode);
  const uiCtxChanged = syncOnboardingUiContext(rt, snapshot);
  rt.callbacks.onModeOrStateChanged({
    mode: snapshot.mode,
    ...hudDelta,
    hasNewBuildCards: resolveHasNewBuildCards(rt, snapshot),
  });
  if (!uiCtxChanged) {
    rt.callbacks.onOnboardingUiChanged?.();
  }
  rt.callbacks.onSimSnapshotUpdated?.(simSnap);
}

function triggerBuildVideoTopUp(rt: BuildHostRuntime): void {
  if (rt.disposed) return;
  if (!rt.adController) {
    showToastMessage(rt, '激励视频服务未就绪');
    return;
  }
  const isOnline = resolveConnectionStatus(rt.cityState) === 'online';
  void rt.adController
    .trigger({
      purpose: 'video_money',
      cityId: rt.cityState.city.cityId,
      isOnline,
      cityLevel: rt.cityState.city.level,
    })
    .then((outcome) => {
      if (rt.disposed) return;
      if (outcome.status === 'failed') {
        showToastMessage(rt, outcome.userMessage);
      }
    });
}

function createHostModeUi(rt: BuildHostRuntime): BuildModeUiHandle {
  return createBuildModeUi(rt.metrics, {
    onBack: () => {
      clearActiveBubble(rt);
      if (rt.borderBridge?.handleBackFromBuild()) return;
      rt.buildController.backFromBuild();
    },
    onPressToolPill: () => {
      clearActiveBubble(rt);
      rt.borderBridge?.handleLeaveOrSwitchTool();
      rt.buildController.openTray();
    },
    onPressMoney: rt.callbacks.onPressMoney,
    onSelectHighwayElevated: (elevated) => {
      rt.buildController.setHighwayElevated(elevated);
    },
    onSelectInterchangeTemplate: (template) => {
      rt.buildController.setInterchangeTemplate(template);
    },
    onSelectZoneDensity: (density) => {
      const res = rt.buildController.setZoneDensityCap(density);
      if (!res.ok) {
        showToastMessage(rt, `Lv${String(res.unlockLevel)} 解锁`);
      }
    },
    onCancelPreview: () => {
      rt.buildController.discardPreview();
      rt.borderBridge?.handleDiscardOrCancelStroke();
    },
    onConfirmPreview: () => {
      const nowMs = resolveSimNowMs(rt);
      const snapshot = rt.buildController.getSnapshot(nowMs);
      if (rt.borderBridge?.confirmBorderPreview(snapshot, nowMs)) return;
      const res = rt.buildController.confirmPreview(nowMs);
      if (res.ok) {
        if (notifyOnboardingAfterBuildConfirm(rt, snapshot)) {
          rt.buildController.exitBuildMode();
        }
      } else if (res.errorCode === 'INSUFFICIENT_FUNDS') {
        showToastMessage(rt, '资金不足，可拖动把手缩短路线');
      }
    },
    onPressVideoTopUp: () => {
      triggerBuildVideoTopUp(rt);
    },
  });
}

function resolveHasNewBuildCards(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
): boolean {
  return rt.levelController ? rt.levelController.hasAnyUnseenNewTag() : snapshot.hasAnyNewTag;
}

/** 模拟推进后更新顶栏；资金变了或过了一小时，建造模式的顶栏也跟着刷新。 */
function emitLiveHudUpdateFromSim(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
  hasStepped = false,
): void {
  const hudDelta = absorbHudDelta(rt, simSnap);
  const snapshot = rt.buildController.getSnapshot(simSnap.simNowMs);
  if (Object.keys(hudDelta).length > 0) {
    rt.callbacks.onModeOrStateChanged({
      mode: snapshot.mode,
      ...hudDelta,
      hasNewBuildCards: resolveHasNewBuildCards(rt, snapshot),
    });
  }
  const isBuildBarOpen = snapshot.mode === 'build' || snapshot.mode === 'demolish';
  if (isBuildBarOpen && (hasStepped || hudDelta.moneyFen !== undefined)) {
    syncTrayOrModeLayer(rt, snapshot, simSnap);
  }
  if (hasStepped) rt.onboardingController?.onSimulationTick();
  rt.callbacks.onSimSnapshotUpdated?.(simSnap);
}

function stepHostFrame(rt: BuildHostRuntime, deltaMs: number): void {
  const nowMs = resolveSimNowMs(rt);
  stepSimForFrame(rt, nowMs, (simSnap, hasStepped) => {
    emitLiveHudUpdateFromSim(rt, simSnap, hasStepped);
  });
  syncUndoButtonView(rt, nowMs, rt.buildController.getMode());
  if (!rt.frozenSim) updateConstructionBubble(rt, nowMs);
  rt.activeBubble?.overlay.step(deltaMs);
  rt.activeBubble?.hold?.step(deltaMs);
  rt.modeUi.step(deltaMs);
  stepToastFade(rt.toast, deltaMs);
}

function createBuildHostLayers() {
  const createLayer = (label: string) => {
    const layer = new Container();
    layer.label = label;
    return layer;
  };
  return {
    trayAndModeLayer: createLayer('city-build-tray-mode-layer'),
    bubbleLayer: createLayer('city-build-bubble-layer'),
    undoLayer: createLayer('city-build-undo-layer'),
    toastLayer: createLayer('city-build-toast-layer'),
  };
}

function resolveHostSimSession(options: CityBuildHostOptions): CitySimSession {
  if (options.simSession) return options.simSession;
  const localSave = options.syncSink?.saveManager?.loadLocal?.()?.data;
  return createCitySimSession({
    terrain: options.terrain,
    climate: options.initialState.city.climate,
    initialSave: localSave,
    money: options.initialState.logicalMoney ?? resolveDisplayMoney(options.initialState),
    level: options.initialState.city.level,
    xp: options.initialState.city.xp,
    clockOriginMs: options.initialState.city.clockOrigin,
  });
}

function undoLastAction(rt: BuildHostRuntime): void {
  rt.inUndo = true;
  try {
    if (rt.buildController.undoLast(resolveSimNowMs(rt)).ok) {
      refreshBubbleAfterUndo(rt);
    } else {
      showToastMessage(rt, '已超过 10 秒撤销时间');
    }
  } finally {
    rt.inUndo = false;
  }
}

function buildInitialSimTracking(
  simSession: CitySimSession,
  initialSimSnap: ReadonlyRoadRenderSnapshot,
  initialState: CityScreenState,
) {
  return {
    lastKnownSimMoney: initialSimSnap.money,
    lastKnownSimPopulation: initialSimSnap.populationSummary.totalPopulation,
    lastKnownSimSatisfaction: simSatisfactionTierToUi(initialSimSnap.averageSatisfactionTier),
    lastKnownSimXp: initialSimSnap.xp,
    lastKnownSimXpTotal: initialSimSnap.xpTotal,
    lastKnownSimCanLevelUp: canCityLevelUp(
      initialSimSnap.level,
      initialSimSnap.xpTotal,
      simSession.getConfig(),
    ),
    lastKnownSimNetIncomeNegative: resolveSimNetIncomeNegative(
      simSession.getState(),
      initialState.netIncomeNegative,
    ),
    initialLivePopSynced: false,
    initialLiveEconomySynced: false,
  };
}

function attachBuildHostWidgets(rt: BuildHostRuntime, options: CityBuildHostOptions): void {
  rt.buildController =
    options.buildController ??
    createBuildController({
      session: rt.simSession,
      syncController: options.syncSink,
      onTransportHubBuilt: options.callbacks.onTransportHubBuilt,
      nowMs: () => resolveSimNowMs(rt),
    });
  rt.modeUi = createHostModeUi(rt);
  rt.modeUi.view.visible = false;
  rt.trayAndModeLayer.addChild(rt.modeUi.view);
  rt.undoBtn = createUndoCountdownButton(options.metrics, () => {
    undoLastAction(rt);
  });
  rt.undoLayer.addChild(rt.undoBtn.view, rt.toast.layer);
  if (options.borderController) {
    rt.borderBridge = createBuildHostBorderBridge({
      rt,
      borderController: options.borderController,
      onRequestResyncUi: () => {
        syncBuildUiFromController(rt);
      },
      onMoneyFloat: options.callbacks.onMoneyFloat,
    });
  }
}

function createBuildHostRuntime(options: CityBuildHostOptions): BuildHostRuntime {
  const nowFn = options.now ?? (() => Date.now());
  const simSession = resolveHostSimSession(options);
  const initialSimSnap = simSession.getRenderSnapshot(
    options.initialState.clockNowMs ?? nowFn() + options.initialState.serverTimeOffsetMs,
  );
  const { toastLayer, ...layers } = createBuildHostLayers();
  const rt: BuildHostRuntime = {
    metrics: options.metrics,
    simSession,
    levelController: options.levelController,
    borderController: options.borderController,
    onboardingController: options.onboardingController,
    adController: options.adController,
    borderBridge: null,
    buildController: null as unknown as BuildController,
    syncSink: options.syncSink,
    callbacks: options.callbacks,
    frozenSim: Boolean(options.frozenSim),
    nowFn,
    ...layers,
    modeUi: null as unknown as BuildModeUiHandle,
    undoBtn: null as unknown as UndoCountdownHandle,
    toast: { layer: toastLayer, remainingMs: 0 },
    strokeDrag: { mode: 'none', handleIdx: 0, handleRole: 'end', appended: false },
    cityState: options.initialState,
    mapView: null,
    tray: null,
    activeBubble: null,
    syncedNonEmptySim: false,
    lastSyncedSimVersion: 0,
    lastProgressRingRefreshMs: Number.NEGATIVE_INFINITY,
    hadActiveFlashes: false,
    inStepFrame: false,
    inUndo: false,
    disposed: false,
    ...buildInitialSimTracking(simSession, initialSimSnap, options.initialState),
    lastUndoVisibleKey: '',
  };
  attachBuildHostWidgets(rt, options);
  return rt;
}

function mergeExternalBankruptcyState(
  prev: CityScreenState,
  next: CityScreenState,
): CityScreenState {
  if (next.inBankruptcyProtection !== undefined || prev.inBankruptcyProtection === undefined) {
    return next;
  }
  return {
    ...next,
    inBankruptcyProtection: prev.inBankruptcyProtection,
    bankruptcyRemainingSec: prev.bankruptcyRemainingSec ?? 0,
  };
}

function syncExternalLevelAndXp(rt: BuildHostRuntime, next: CityScreenState): void {
  const curState = rt.simSession.getState();
  const nextXpTotal = next.city.xpTotal ?? next.city.xp;
  if (curState.level !== next.city.level) {
    rt.simSession.syncMeta({
      level: next.city.level,
      ...(nextXpTotal >= curState.xpTotal ? { xp: next.city.xp, xpTotal: nextXpTotal } : {}),
    });
  } else if (curState.xpTotal === 0 && nextXpTotal > 0) {
    rt.simSession.syncMeta({ xp: next.city.xp, xpTotal: nextXpTotal });
  } else {
    return;
  }
  const updated = rt.simSession.getState();
  rt.lastKnownSimXp = updated.xp;
  rt.lastKnownSimXpTotal = updated.xpTotal;
  rt.lastKnownSimCanLevelUp = canCityLevelUp(
    updated.level,
    updated.xpTotal,
    rt.simSession.getConfig(),
  );
}

function handleExternalStateSync(rt: BuildHostRuntime, next: CityScreenState): void {
  rt.cityState = mergeExternalBankruptcyState(rt.cityState, next);
  syncExternalLevelAndXp(rt, next);
  const curState = rt.simSession.getState();
  let moneyChanged = false;
  if (next.logicalMoney !== undefined && next.logicalMoney !== curState.money) {
    rt.lastKnownSimMoney = next.logicalMoney;
    rt.simSession.setMoney(next.logicalMoney);
    moneyChanged = true;
  }
  const mode = rt.buildController.getMode();
  if (moneyChanged && (mode === 'build' || mode === 'demolish')) {
    rt.buildController.refreshPreview();
  } else if (mode !== 'idle') {
    syncBuildUiFromController(rt);
  }
}

function syncBuildHostBankruptcyHud(
  rt: BuildHostRuntime,
  inProtection: boolean,
  remainingSec: number,
): void {
  const prevIn = Boolean(rt.cityState.inBankruptcyProtection);
  const prevSec = rt.cityState.bankruptcyRemainingSec ?? 0;
  if (prevIn === inProtection && prevSec === remainingSec) return;
  rt.cityState = {
    ...rt.cityState,
    inBankruptcyProtection: inProtection,
    bankruptcyRemainingSec: remainingSec,
  };
  const mode = rt.buildController.getMode();
  if (mode === 'build' || mode === 'demolish') {
    rt.modeUi.updateBankruptcy(inProtection, remainingSec);
  }
}

function syncCameraAnchors(rt: BuildHostRuntime): void {
  if (!rt.mapView) return;
  if (rt.buildController.getMode() === 'build') {
    syncPlacementHighlight(rt);
    const snapshot = rt.buildController.getSnapshot(resolveSimNowMs(rt));
    rt.modeUi.updatePreviewAnchor(computePreviewAnchorScreen(rt.mapView, snapshot));
  }
  if (!rt.activeBubble) return;
  const { tileX, tileY, elevated, overlay } = rt.activeBubble;
  const pt = rt.mapView.tileToScreen(tileX, tileY, elevated);
  overlay.updateAnchor(pt.x, pt.y);
}

function createBuildHostModeHandlers(rt: BuildHostRuntime) {
  return {
    toggleTray() {
      if (rt.buildController.getMode() === 'tray') rt.buildController.closeTray();
      else {
        rt.borderBridge?.handleLeaveOrSwitchTool();
        rt.buildController.openTray();
      }
    },
    openTray(category?: BuildCategoryId, focusItemId?: string) {
      rt.borderBridge?.handleLeaveOrSwitchTool();
      rt.buildController.openTray(category, focusItemId);
    },
    closeTray: () => {
      rt.buildController.closeTray();
    },
    isBuildStrokeMode() {
      const mode = rt.buildController.getMode();
      return mode === 'build' || mode === 'demolish';
    },
    isDrawingOnMap() {
      return (
        rt.strokeDrag.mode !== 'none' ||
        rt.buildController.getSnapshot(resolveSimNowMs(rt)).isDrawingStroke
      );
    },
    hasBlockingOverlay: () => rt.activeBubble !== null || rt.buildController.getMode() === 'tray',
    dismissOverlay() {
      if (rt.activeBubble) {
        clearActiveBubble(rt);
        return true;
      }
      if (rt.buildController.getMode() === 'tray') {
        rt.buildController.closeTray();
        return true;
      }
      return false;
    },
  };
}

const TRAY_SPOTLIGHT_CATEGORY_MAP: Readonly<
  Partial<Record<OnboardingSpotlightTarget, BuildCategoryId>>
> = {
  category_roads: 'roads',
  category_utilities: 'utilities',
  category_zones: 'zones',
};

const TRAY_SPOTLIGHT_CARD_MAP: Readonly<Partial<Record<OnboardingSpotlightTarget, string>>> = {
  tool_two_lane: 'two_lane',
  tool_water_plant: 'water_plant',
  tool_thermal_power_plant: 'thermal_power_plant',
  tool_zone_residential: 'zone_residential',
  tool_zone_industrial: 'zone_industrial',
};

function resolveOnboardingTrayTargetRect(
  rt: BuildHostRuntime,
  target: OnboardingSpotlightTarget,
): OnboardingTargetRect | null {
  if (!rt.tray) return null;
  const cat = TRAY_SPOTLIGHT_CATEGORY_MAP[target];
  if (cat) return rt.tray.getCategoryRect(cat);
  const cardId = TRAY_SPOTLIGHT_CARD_MAP[target];
  if (cardId) return rt.tray.ensureCardVisible(cardId);
  return null;
}

function isBorderBubbleConnectableForGuide(
  rt: BuildHostRuntime,
  borderPort: {
    readonly pairId: string;
    readonly kind: BorderPortKind;
    readonly connectEnabled: boolean;
  },
): boolean {
  const guide = rt.borderController?.getFirstConnectGuideState();
  if (
    guide?.stage !== 'g2_button' ||
    guide.pairId !== borderPort.pairId ||
    guide.kind !== borderPort.kind
  ) {
    return false;
  }
  const latest = rt.borderController?.getPortDisplay(
    borderPort.pairId,
    borderPort.kind,
    resolveSimNowMs(rt),
  );
  if (latest) return latest.connectButton.visible && latest.connectButton.enabled;
  return borderPort.connectEnabled;
}

function resolveBorderConnectGuideAnchors(rt: BuildHostRuntime): FirstConnectGuideAnchors | null {
  const bubble = rt.activeBubble;
  if (bubble?.kind !== 'border_port' || !bubble.borderPort) return null;
  if (!isBorderBubbleConnectableForGuide(rt, bubble.borderPort)) return null;
  const placement = bubble.overlay.getPlacement();
  const btnWrap = bubble.content.children.find(
    (child) => child.label === 'border-connect-action-wrap',
  );
  if (!btnWrap) return null;
  return {
    bubbleRect: { x: placement.x, y: placement.y, width: bubble.width, height: bubble.height },
    connectButtonRect: {
      x: placement.x + btnWrap.x,
      y: placement.y + btnWrap.y,
      width: Math.max(44, bubble.width - btnWrap.x * 2),
      height: 44,
      shape: 'roundRect',
      radius: 12,
    },
  };
}

function createBuildHostQueryMethods(rt: BuildHostRuntime) {
  const readSimSnapshot = () => rt.simSession.getRenderSnapshot(resolveSimNowMs(rt));
  return {
    handleEconomyMapTap: (event: MapTapEvent, overlayData: EconomyOverlayData) => {
      if (rt.activeBubble) {
        clearActiveBubble(rt);
        return false;
      }
      return openEconomyInspectBubble(
        rt,
        tileIndexOf(event.tileX, event.tileY, SIM_MAP_SIZE),
        overlayData,
        { x: event.screenX, y: event.screenY },
      );
    },
    openInspectBubbleAtTile: (tileIndex: number, options?: InspectBubbleOptions) =>
      openInspectBubble(rt, tileIndex, options),
    openEconomyInspectBubbleAtTile: (tileIndex: number, overlayData: EconomyOverlayData) =>
      openEconomyInspectBubble(rt, tileIndex, overlayData),
    openBorderPortById: (pairId: string, kind: BorderPortKind) =>
      rt.borderBridge?.openBorderPortById(pairId, kind) ?? false,
    flyToBorderPortAndOpenG2: (params: BorderPortFlyTarget) => {
      rt.borderBridge?.flyToPortAndOpenG2(params);
    },
    getPopulationSummary: () => readSimSnapshot().populationSummary,
    getSatisfactionBreakdown: () => readSimSnapshot().satisfactionBreakdown,
    getWasteStatus: () => readSimSnapshot().wasteStatus,
    getOnboardingTrayTargetRect: (target: OnboardingSpotlightTarget) =>
      resolveOnboardingTrayTargetRect(rt, target),
    getTrayTopY: () => rt.tray?.trayTopY ?? null,
    hasActiveBuildPreview: () =>
      hasAnyBuildPreview(rt.buildController.getSnapshot(resolveSimNowMs(rt))),
    getBorderConnectGuideAnchors: () => resolveBorderConnectGuideAnchors(rt),
    showNotice: (message: string) => {
      showToastMessage(rt, message);
    },
    cancelActiveHold: () => {
      rt.activeBubble?.hold?.cancelHold();
    },
  };
}

function refreshHostForAdChange(rt: BuildHostRuntime): void {
  const isOnline = resolveConnectionStatus(rt.cityState) === 'online';
  const mode = rt.buildController.getMode();
  if (mode === 'build' || mode === 'demolish') {
    rt.buildController.refreshPreview();
  }
  const construction = rt.activeBubble?.construction;
  if (construction) {
    construction.content.updateSpeedUpTouchpoint(
      readAdTouchpointSnapshot(rt.adController, 'speed_up_construction', {
        isOnline,
        cityLevel: rt.cityState.city.level,
      }),
    );
    updateConstructionBubble(rt, resolveSimNowMs(rt));
  }
}

function bindBuildHostSubscriptions(rt: BuildHostRuntime): () => void {
  const unsubBuild = rt.buildController.subscribe((snapshot) => {
    syncBuildUiFromController(rt, snapshot);
  });
  const unsubSim = rt.simSession.subscribe((simSnap) => {
    if (!rt.inUndo && rt.activeBubble?.construction) {
      updateConstructionBubble(rt, resolveSimNowMs(rt));
    }
    if (
      !rt.inStepFrame &&
      rt.buildController.getMode() === 'build' &&
      simSnap.money !== rt.lastKnownSimMoney
    ) {
      rt.buildController.refreshPreview();
    }
    if (!rt.mapView || rt.inStepFrame) return;
    syncSimSnapshotToMap(rt, simSnap);
    emitLiveHudUpdateFromSim(rt, simSnap);
  });
  const unsubAd = rt.adController?.subscribe(() => {
    refreshHostForAdChange(rt);
  });
  return () => {
    unsubBuild();
    unsubSim();
    unsubAd?.();
  };
}

/** 创建主城建造宿主。 */
export function createCityBuildHost(options: CityBuildHostOptions): CityBuildHostHandle {
  const rt = createBuildHostRuntime(options);
  const disposeSubscriptions = bindBuildHostSubscriptions(rt);

  return {
    trayAndModeLayer: rt.trayAndModeLayer,
    bubbleLayer: rt.bubbleLayer,
    undoLayer: rt.undoLayer,
    simSession: rt.simSession,
    buildController: rt.buildController,
    bindMapView(mapView) {
      rt.mapView = mapView;
      rt.syncedNonEmptySim = false;
      rt.lastSyncedSimVersion = 0;
      rt.borderBridge?.syncBorderSummaries();
      syncBuildUiFromController(rt);
    },
    ...createBuildHostModeHandlers(rt),
    ...createBuildHostGestureHandlers(rt),
    ...createBuildHostQueryMethods(rt),
    onCameraChange: () => {
      syncCameraAnchors(rt);
    },
    onExternalStateUpdate: (next) => {
      handleExternalStateSync(rt, next);
    },
    setInteractionLocked(locked) {
      if (Boolean(rt.cityState.cityInteractionLocked) === locked) return;
      rt.cityState = { ...rt.cityState, cityInteractionLocked: locked };
    },
    syncBankruptcyHud: (inProtection, remainingSec) => {
      syncBuildHostBankruptcyHud(rt, inProtection, remainingSec);
    },
    tickFrame: (deltaMs) => {
      stepHostFrame(rt, deltaMs);
    },
    destroy() {
      rt.disposed = true;
      disposeSubscriptions();
      rt.borderBridge?.dispose();
      rt.borderBridge = null;
      clearActiveBubble(rt);
      rt.tray?.destroy();
      rt.modeUi.destroy();
      rt.undoBtn.destroy();
      rt.trayAndModeLayer.destroy({ children: true });
      rt.bubbleLayer.destroy({ children: true });
      rt.undoLayer.destroy({ children: true });
    },
  };
}
