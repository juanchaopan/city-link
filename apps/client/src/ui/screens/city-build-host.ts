/** 主城的建造宿主：连接模拟会话、建造状态机、托盘、建造模式界面、撤销倒数和气泡。 */

import type {
  CityPopulationSummary,
  CitySatisfactionBreakdown,
  CityWasteStatus,
} from '@city-link/sim';
import { Container } from 'pixi.js';
import {
  type BuildCatalogItem,
  type BuildCategoryId,
  isFacilityPlaceTool,
  isRailStationTool,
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
import type { CityScreenState } from '../../game/start-flow';
import type { CityMapView } from '../../render/city-map-view';
import type { MapStrokeEvent, MapTapEvent } from '../../render/map-gesture';
import { computePreviewAnchorScreen } from './build-host-anchors';
import {
  type InspectBubbleOptions,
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
  stepSimForFrame,
  syncSimSnapshotToMap,
  updateConstructionBubble,
} from './build-host-sim';
import { createBuildHostGestureHandlers } from './build-host-strokes';
import { type BuildModeUiHandle, createBuildModeUi } from './build-mode-ui';
import { createBuildTray } from './build-tray';
import { computeCityDockTopY } from './city-dock';
import { resolveConnectionStatus, resolveDisplayMoney } from './city-hud';
import { computeDemolishAnchorTile } from './demolish-anchor';
import { createDemolishBubbleContent } from './demolish-bubble';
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
  openTray(category?: BuildCategoryId): void;
  closeTray(): void;
  isBuildStrokeMode(): boolean;
  shouldAcceptStroke(event: MapStrokeEvent): boolean;
  hasBlockingOverlay(): boolean;
  dismissOverlay(): boolean;
  handleStrokeStart(event: MapStrokeEvent): void;
  handleStrokeMove(event: MapStrokeEvent): void;
  handleStrokeEnd(event: MapStrokeEvent): void;
  handleStrokeCancel(): void;
  handleMapTap(event: MapTapEvent): void;
  openInspectBubbleAtTile(tileIndex: number, options?: InspectBubbleOptions): boolean;
  getPopulationSummary(): CityPopulationSummary;
  getSatisfactionBreakdown(): CitySatisfactionBreakdown;
  getWasteStatus(): CityWasteStatus;
  showNotice(message: string): void;
  cancelActiveHold(): void;
  onCameraChange(): void;
  onExternalStateUpdate(next: CityScreenState): void;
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
  const built = createDemolishBubbleContent(
    preview,
    simSnap,
    () => {
      const res = rt.buildController.confirmDemolish(resolveSimNowMs(rt));
      if (res.ok) clearActiveBubble(rt);
    },
    snapshot.zoneDemolishPreview,
    snapshot.facilityDemolishPreview,
  );
  mountAnchoredBubble(rt, {
    kind: 'demolish',
    tile: computeDemolishAnchorTile(snapshot, simSnap),
    built,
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
      showToastMessage(rt, `${item.name}：点击并在地图上拖动建造`);
    },
    onPressDemolish: () => {
      rt.buildController.selectTool('demolish');
    },
  });
  rt.trayAndModeLayer.addChild(rt.tray.view);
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
  if (!inBuildOrDemolish) return;
  rt.modeUi.update({
    snapshot,
    moneyFen: resolveDisplayMoney(rt.cityState),
    disconnected: resolveConnectionStatus(rt.cityState) !== 'online',
    previewAnchor: computePreviewAnchorScreen(rt.mapView, snapshot),
    level: simSnap.level,
    demandBars: simSnap.demandBars,
    inBankruptcyProtection: Boolean(rt.cityState.inBankruptcyProtection),
    bankruptcyRemainingSec: rt.cityState.bankruptcyRemainingSec ?? 0,
  });
}

function syncBuildUiFromController(
  rt: BuildHostRuntime,
  prebuiltSnapshot?: ReadonlyBuildStateSnapshot,
): void {
  const nowMs = resolveSimNowMs(rt);
  const snapshot = prebuiltSnapshot ?? rt.buildController.getSnapshot(nowMs);
  const simSnap = rt.simSession.getRenderSnapshot(nowMs);
  const hudDelta = absorbHudDelta(rt, simSnap);

  syncMapPreviewAndSnapshot(rt, snapshot, simSnap);
  syncTrayOrModeLayer(rt, snapshot, simSnap);
  syncDemolishBubbleFromSnapshot(rt, snapshot, simSnap);
  syncUndoButtonView(rt, nowMs, snapshot.mode);
  rt.callbacks.onModeOrStateChanged({
    mode: snapshot.mode,
    ...hudDelta,
    hasNewBuildCards: rt.levelController
      ? rt.levelController.hasAnyUnseenNewTag()
      : snapshot.hasAnyNewTag,
  });
  rt.callbacks.onSimSnapshotUpdated?.(simSnap);
}

function createHostModeUi(rt: BuildHostRuntime): BuildModeUiHandle {
  return createBuildModeUi(rt.metrics, {
    onBack: () => {
      clearActiveBubble(rt);
      rt.buildController.backFromBuild();
    },
    onPressToolPill: () => {
      clearActiveBubble(rt);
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
    },
    onConfirmPreview: () => {
      const res = rt.buildController.confirmPreview(resolveSimNowMs(rt));
      if (!res.ok && res.errorCode === 'INSUFFICIENT_FUNDS') {
        showToastMessage(rt, '资金不足，可拖动把手缩短路线');
      }
    },
  });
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
      hasNewBuildCards: rt.levelController
        ? rt.levelController.hasAnyUnseenNewTag()
        : snapshot.hasAnyNewTag,
    });
  }
  const isBuildBarOpen = snapshot.mode === 'build' || snapshot.mode === 'demolish';
  if (isBuildBarOpen && (hasStepped || hudDelta.moneyFen !== undefined)) {
    syncTrayOrModeLayer(rt, snapshot, simSnap);
  }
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
  if (rt.buildController.undoLast(resolveSimNowMs(rt)).ok) refreshBubbleAfterUndo(rt);
  else showToastMessage(rt, '已超过 10 秒撤销时间');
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
    lastKnownSimMoney: initialSimSnap.money,
    lastKnownSimPopulation: initialSimSnap.populationSummary.totalPopulation,
    lastKnownSimSatisfaction: simSatisfactionTierToUi(initialSimSnap.averageSatisfactionTier),
    initialLivePopSynced: false,
    lastUndoVisibleKey: '',
  };

  rt.buildController =
    options.buildController ??
    createBuildController({
      session: simSession,
      syncController: options.syncSink,
      nowMs: () => resolveSimNowMs(rt),
    });
  rt.modeUi = createHostModeUi(rt);
  rt.modeUi.view.visible = false;
  rt.trayAndModeLayer.addChild(rt.modeUi.view);
  rt.undoBtn = createUndoCountdownButton(options.metrics, () => {
    undoLastAction(rt);
  });
  rt.undoLayer.addChild(rt.undoBtn.view, toastLayer);
  return rt;
}

function handleExternalStateSync(rt: BuildHostRuntime, next: CityScreenState): void {
  rt.cityState = next;
  const curState = rt.simSession.getState();
  if (curState.level !== next.city.level || curState.xp !== next.city.xp) {
    rt.simSession.syncMeta({ level: next.city.level, xp: next.city.xp });
  }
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
      else rt.buildController.openTray();
    },
    openTray(category?: BuildCategoryId) {
      rt.buildController.openTray(category);
    },
    closeTray: () => {
      rt.buildController.closeTray();
    },
    isBuildStrokeMode() {
      const mode = rt.buildController.getMode();
      return mode === 'build' || mode === 'demolish';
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

function createBuildHostQueryMethods(rt: BuildHostRuntime) {
  const readSimSnapshot = () => rt.simSession.getRenderSnapshot(resolveSimNowMs(rt));
  return {
    openInspectBubbleAtTile: (tileIndex: number, options?: InspectBubbleOptions) =>
      openInspectBubble(rt, tileIndex, options),
    getPopulationSummary: () => readSimSnapshot().populationSummary,
    getSatisfactionBreakdown: () => readSimSnapshot().satisfactionBreakdown,
    getWasteStatus: () => readSimSnapshot().wasteStatus,
    showNotice: (message: string) => {
      showToastMessage(rt, message);
    },
    cancelActiveHold: () => {
      rt.activeBubble?.hold?.cancelHold();
    },
  };
}

/** 创建主城建造宿主。 */
export function createCityBuildHost(options: CityBuildHostOptions): CityBuildHostHandle {
  const rt = createBuildHostRuntime(options);
  const unsubBuild = rt.buildController.subscribe((snapshot) => {
    syncBuildUiFromController(rt, snapshot);
  });
  const unsubSim = rt.simSession.subscribe((simSnap) => {
    if (!rt.mapView || rt.inStepFrame) return;
    syncSimSnapshotToMap(rt, simSnap);
    emitLiveHudUpdateFromSim(rt, simSnap);
  });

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
    tickFrame: (deltaMs) => {
      stepHostFrame(rt, deltaMs);
    },
    destroy() {
      unsubBuild();
      unsubSim();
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
