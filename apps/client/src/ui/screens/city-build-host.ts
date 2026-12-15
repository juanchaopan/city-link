import {
  type CityPopulationSummary,
  type CitySatisfactionBreakdown,
  type CityWasteStatus,
  getNonActiveBuildingsCache,
  type MissingChannelKind,
  mulDivFloor,
  SIM_MAP_SIZE,
  tileIndexOf,
  tileXOf,
  tileYOf,
} from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import {
  type BuildCatalogItem,
  type BuildCategoryId,
  isFacilityPlaceTool,
} from '../../game/build-catalog';
import {
  type BuildController,
  type BuildInteractionMode,
  type BuildSyncSink,
  createBuildController,
  type MapInspectResult,
  type ReadonlyBuildStateSnapshot,
} from '../../game/build-controller';
import {
  type CitySimSession,
  createCitySimSession,
  type FacilityInspectDetail,
  type ReadonlyFacilityRenderItem,
  type ReadonlyRoadRenderSnapshot,
} from '../../game/city-sim-bridge';
import type { CityScreenState, SatisfactionTier } from '../../game/start-flow';
import type { CityMapView } from '../../render/city-map-view';
import type { MapStrokeEvent, MapTapEvent } from '../../render/map-gesture';
import { type BubbleOverlayHandle, createBubbleOverlay, type Point2D } from '../overlay';
import { createText } from '../text';
import { tokens } from '../tokens';
import {
  type BubbleContentResult,
  type ConstructionBubbleContentHandle,
  createConstructionBubbleContent,
  createDemolishBubbleContent,
  createFacilityInspectBubbleContent,
  createIntersectionBubbleContent,
  createRoadInspectBubbleContent,
} from './build-bubbles';
import {
  createBuildModeUi,
  createUndoCountdownButton,
  type BuildModeUiHandle,
  type UndoCountdownHandle,
} from './build-mode-ui';
import { type BuildTrayHandle, createBuildTray } from './build-tray';
import {
  createEmptyZoneBubbleContent,
  createFarmBubbleContent,
  createResidentialBubbleContent,
  createWorkplaceBubbleContent,
} from './building-bubbles';
import { computeCityDockTopY } from './city-dock';
import { resolveConnectionStatus, resolveDisplayMoney } from './city-hud';
import {
  createParkBubbleContent,
  createPublicServiceBubbleContent,
  createRewardBuildingBubbleContent,
  createUtilityPlantBubbleContent,
  createWasteSiteBubbleContent,
} from './facility-bubbles';
import type { UiLayoutMetrics } from './types';
import { simSatisfactionTierToUi } from './zone-icons';

const { color, fontSize, space } = tokens;

const TOAST_DURATION_MS = 2_400;
const PROGRESS_RING_REFRESH_INTERVAL_MS = 500;
const DEFAULT_SPEEDUP_TOAST = '激励视频将于后续版本开放';

export interface CityBuildHostCallbacks {
  readonly onModeOrStateChanged: (patch: {
    readonly mode: BuildInteractionMode;
    readonly moneyFen?: number;
    readonly population?: number;
    readonly satisfactionTier?: SatisfactionTier;
    readonly hasNewBuildCards: boolean;
  }) => void;
  readonly isStandaloneDataViewOpen?: () => boolean;
  readonly onPressMoney?: () => void;
  readonly onSpeedUpRequest?: (constructionId: number) => void;
  readonly onTrafficInspect?: (buildingId: number) => void;
  readonly onSimSnapshotUpdated?: (snapshot: ReadonlyRoadRenderSnapshot) => void;
}

export interface CityBuildHostOptions {
  readonly metrics: UiLayoutMetrics;
  readonly initialState: CityScreenState;
  readonly terrain: TerrainData;
  readonly simSession?: CitySimSession;
  readonly buildController?: BuildController;
  readonly syncSink?: BuildSyncSink;
  readonly frozenSim?: boolean;
  readonly now?: () => number;
  readonly callbacks: CityBuildHostCallbacks;
}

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
  openInspectBubbleAtTile(tileIndex: number, options?: { initialHoldProgress?: number }): boolean;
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

interface ActiveMapBubble {
  readonly kind:
    | 'construction'
    | 'demolish'
    | 'road'
    | 'intersection'
    | 'facility'
    | 'building'
    | 'farm'
    | 'empty_zone';
  readonly tileX: number;
  readonly tileY: number;
  readonly elevated: boolean;
  readonly overlay: BubbleOverlayHandle;
  readonly constructionId?: number;
  readonly constructionContent?: ConstructionBubbleContentHandle;
}

interface StrokeDragState {
  mode: 'none' | 'stroke' | 'handle';
  handleIdx: number;
  handleRole: 'start' | 'end' | 'joint';
  appended: boolean;
}

interface ToastState {
  readonly layer: Container;
  remainingMs: number;
}

interface BuildHostRuntime {
  readonly metrics: UiLayoutMetrics;
  readonly simSession: CitySimSession;
  buildController: BuildController;
  readonly syncSink?: BuildSyncSink;
  readonly callbacks: CityBuildHostCallbacks;
  readonly frozenSim: boolean;
  readonly nowFn: () => number;
  readonly trayAndModeLayer: Container;
  readonly bubbleLayer: Container;
  readonly undoLayer: Container;
  modeUi: BuildModeUiHandle;
  undoBtn: UndoCountdownHandle;
  readonly toast: ToastState;
  readonly strokeDrag: StrokeDragState;
  cityState: CityScreenState;
  mapView: CityMapView | null;
  tray: BuildTrayHandle | null;
  activeBubble: ActiveMapBubble | null;
  syncedNonEmptySim: boolean;
  lastSyncedSimVersion: number;
  lastProgressRingRefreshMs: number;
  hadActiveFlashes: boolean;
  inStepFrame: boolean;
  lastKnownSimMoney: number;
  lastKnownSimPopulation: number;
  lastKnownSimSatisfaction: SatisfactionTier;
  initialLivePopSynced: boolean;
  lastUndoVisibleKey: string;
}

function resolveSimNowMs(rt: BuildHostRuntime): number {
  return rt.cityState.clockNowMs ?? rt.nowFn() + rt.cityState.serverTimeOffsetMs;
}

function hasNonEmptySimSnapshot(snap: ReadonlyRoadRenderSnapshot): boolean {
  return (
    snap.roads.length > 0 ||
    snap.facilities.length > 0 ||
    snap.buildings.length > 0 ||
    snap.constructions.length > 0 ||
    snap.clearedForestTiles > 0 ||
    snap.completionFlashes.length > 0 ||
    snap.starUpgradeFlashes.length > 0 ||
    snap.zoneVersion > 1
  );
}

function showToastMessage(rt: BuildHostRuntime, message: string): void {
  for (const child of rt.toast.layer.removeChildren()) child.destroy({ children: true });
  const text = createText(
    message,
    { fill: color.goldBright, fontSize: fontSize.caption, fontWeight: 'bold' },
    false,
  );
  const w = Math.ceil(text.width) + space.xl;
  const h = 34;
  const pill = new Container();
  pill.label = 'build-toast-pill';
  pill.addChild(
    new Graphics()
      .roundRect(0, 0, w, h, h / 2)
      .fill({ color: color.navyDark, alpha: 0.94 })
      .stroke({ color: color.gold, width: 1.6 }),
  );
  text.anchor.set(0.5, 0.5);
  text.position.set(w / 2, h / 2);
  pill.addChild(text);
  pill.position.set(Math.round((rt.metrics.width - w) / 2), Math.round(rt.metrics.height * 0.22));
  rt.toast.layer.addChild(pill);
  rt.toast.remainingMs = TOAST_DURATION_MS;
}

function clearActiveBubble(rt: BuildHostRuntime): void {
  rt.mapView?.setSelectedBuilding(null);
  rt.mapView?.setSelectedFacility(null);
  rt.mapView?.setHighlightedEmptyZoneTiles(null);
  if (!rt.activeBubble) return;
  rt.activeBubble.overlay.destroy();
  rt.activeBubble = null;
  rt.bubbleLayer.removeChildren();
}

function getSafeTopPx(metrics: UiLayoutMetrics): number {
  return Math.max(metrics.top, metrics.capsuleBottom, metrics.safeAreaTop ?? 0);
}

function mountAnchoredBubble(
  rt: BuildHostRuntime,
  params: {
    readonly kind: ActiveMapBubble['kind'];
    readonly tileX: number;
    readonly tileY: number;
    readonly elevated?: boolean;
    readonly content: Container;
    readonly width: number;
    readonly height: number;
    readonly constructionId?: number;
    readonly constructionContent?: ConstructionBubbleContentHandle;
  },
): void {
  clearActiveBubble(rt);
  const anchor = rt.mapView
    ? rt.mapView.tileToScreen(params.tileX, params.tileY, Boolean(params.elevated))
    : { x: rt.metrics.width / 2, y: rt.metrics.height * 0.5 };
  const overlay = createBubbleOverlay({
    content: params.content,
    width: params.width,
    height: params.height,
    anchor,
    viewport: { width: rt.metrics.width, height: rt.metrics.height },
    safeTop: getSafeTopPx(rt.metrics),
    instant: rt.frozenSim,
    onOutOfView: () => {
      clearActiveBubble(rt);
    },
  });
  rt.bubbleLayer.addChild(overlay.view);
  rt.activeBubble = {
    kind: params.kind,
    tileX: params.tileX,
    tileY: params.tileY,
    elevated: Boolean(params.elevated),
    overlay,
    constructionId: params.constructionId,
    constructionContent: params.constructionContent,
  };
}

function computeZoneBrushAnchorScreen(
  mapView: CityMapView,
  snapshot: ReadonlyBuildStateSnapshot,
): Point2D | null {
  if (!snapshot.zoneBrushRect) return null;
  const tiles = snapshot.zonePreview?.tiles;
  if (tiles && tiles.length > 0) {
    let sx = 0;
    let sy = 0;
    for (const tile of tiles) {
      sx += tile.x;
      sy += tile.y;
    }
    return mapView.tileToScreen(Math.round(sx / tiles.length), Math.round(sy / tiles.length));
  }
  const r = snapshot.zoneBrushRect;
  return mapView.tileToScreen(Math.round((r.x0 + r.x1) / 2), Math.round((r.y0 + r.y1) / 2));
}

function computeFacilityPreviewAnchor(
  mapView: CityMapView,
  snapshot: ReadonlyBuildStateSnapshot,
): Point2D | null {
  if (snapshot.facilityPlacePreview?.rect) {
    const r = snapshot.facilityPlacePreview.rect;
    return mapView.tileToScreen(
      r.anchorX + Math.floor((r.width - 1) / 2),
      r.anchorY + Math.floor((r.depth - 1) / 2),
    );
  }
  if (snapshot.facilityPlaceAnchor) {
    return mapView.tileToScreen(snapshot.facilityPlaceAnchor.x, snapshot.facilityPlaceAnchor.y);
  }
  if (snapshot.facilityBrushRect) {
    const r = snapshot.facilityBrushRect;
    return mapView.tileToScreen(Math.round((r.x0 + r.x1) / 2), Math.round((r.y0 + r.y1) / 2));
  }
  return null;
}

function computePreviewAnchorScreen(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
): Point2D | null {
  if (!rt.mapView) return null;
  if (snapshot.roadPreview && snapshot.roadPreview.pathTiles.length > 0) {
    const tiles = snapshot.roadPreview.pathTiles;
    const midTile = tiles[Math.floor(tiles.length / 2)] ?? tiles[0] ?? 0;
    return rt.mapView.tileToScreen(
      tileXOf(midTile, SIM_MAP_SIZE),
      tileYOf(midTile, SIM_MAP_SIZE),
      snapshot.roadPreview.elevated,
    );
  }
  const zoneAnchor = computeZoneBrushAnchorScreen(rt.mapView, snapshot);
  if (zoneAnchor) return zoneAnchor;
  const facAnchor = computeFacilityPreviewAnchor(rt.mapView, snapshot);
  if (facAnchor) return facAnchor;
  if (snapshot.clearForestRect) {
    const r = snapshot.clearForestRect;
    return rt.mapView.tileToScreen(Math.round((r.x0 + r.x1) / 2), Math.round((r.y0 + r.y1) / 2));
  }
  return null;
}

function findDemolishTargetAnchor(
  preview: NonNullable<ReadonlyBuildStateSnapshot['demolishPreview']>,
  simSnap: ReadonlyRoadRenderSnapshot,
  zonePreview?: ReadonlyBuildStateSnapshot['zoneDemolishPreview'],
): { readonly x: number; readonly y: number } | null {
  const firstRoadId = preview.roadSegmentIds[0];
  if (firstRoadId !== undefined) {
    const road = simSnap.roads.find((r) => r.id === firstRoadId);
    const midTile = road?.tiles[Math.floor(road.tiles.length / 2)];
    if (midTile !== undefined) {
      return { x: tileXOf(midTile, SIM_MAP_SIZE), y: tileYOf(midTile, SIM_MAP_SIZE) };
    }
  }
  const firstBld = simSnap.buildings.find((item) => item.id === preview.buildingIds[0]);
  if (firstBld) return { x: firstBld.anchorX, y: firstBld.anchorY };
  const firstFac = simSnap.facilities.find((item) => item.id === preview.facilityIds[0]);
  if (firstFac) return { x: firstFac.anchorX, y: firstFac.anchorY };
  const firstZoneTile = zonePreview?.zoneTiles[0];
  if (firstZoneTile !== undefined) {
    return { x: tileXOf(firstZoneTile, SIM_MAP_SIZE), y: tileYOf(firstZoneTile, SIM_MAP_SIZE) };
  }
  return null;
}

function computeDemolishAnchorTile(
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
): { readonly x: number; readonly y: number } {
  const fromTarget = snapshot.demolishPreview
    ? findDemolishTargetAnchor(snapshot.demolishPreview, simSnap, snapshot.zoneDemolishPreview)
    : null;
  if (fromTarget) return fromTarget;
  if (snapshot.demolishRect) {
    const r = snapshot.demolishRect;
    return { x: Math.round((r.x0 + r.x1) / 2), y: Math.round((r.y0 + r.y1) / 2) };
  }
  return { x: Math.floor(SIM_MAP_SIZE / 2), y: Math.floor(SIM_MAP_SIZE / 2) };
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

function syncDemolishBubbleFromSnapshot(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
): void {
  if (
    snapshot.mode !== 'demolish' ||
    !snapshot.demolishPreview?.valid ||
    snapshot.isDrawingStroke
  ) {
    if (rt.activeBubble?.kind === 'demolish') clearActiveBubble(rt);
    return;
  }
  const anchor = computeDemolishAnchorTile(snapshot, simSnap);
  const built = createDemolishBubbleContent(
    snapshot.demolishPreview,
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
    tileX: anchor.x,
    tileY: anchor.y,
    content: built.content,
    width: built.width,
    height: built.height,
  });
}

function syncSimSnapshotToMap(rt: BuildHostRuntime, simSnap: ReadonlyRoadRenderSnapshot): void {
  if (!rt.mapView) return;
  const dirtyChunks = rt.simSession.consumeDirtyChunks();
  const nonEmpty = hasNonEmptySimSnapshot(simSnap);
  if (!rt.syncedNonEmptySim && nonEmpty) {
    rt.syncedNonEmptySim = true;
    rt.lastSyncedSimVersion = simSnap.version;
    rt.mapView.setSimSnapshot(simSnap, dirtyChunks.length > 0 ? dirtyChunks : undefined);
    return;
  }
  if (!rt.syncedNonEmptySim) return;
  if (dirtyChunks.length === 0 && simSnap.version === rt.lastSyncedSimVersion) return;
  rt.lastSyncedSimVersion = simSnap.version;
  if (dirtyChunks.length > 0) {
    rt.mapView.setSimSnapshot(simSnap, dirtyChunks);
  } else {
    rt.mapView.refreshRoadOverlay(simSnap);
  }
}

function hasAnyBuildPreview(snapshot: ReadonlyBuildStateSnapshot): boolean {
  const hasFacility =
    snapshot.facilityPlacePreview !== null ||
    snapshot.facilityBrushPreview !== null ||
    snapshot.facilityDemolishPreview !== null ||
    snapshot.facilityValidHighlightTiles.length > 0;
  if (hasFacility) return true;
  return (
    snapshot.roadPreview !== null ||
    snapshot.zonePreview !== null ||
    snapshot.clearForestPreview !== null ||
    snapshot.demolishPreview !== null ||
    snapshot.zoneDemolishPreview !== null
  );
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
  rt.mapView.setBuildPreview(
    hasAnyBuildPreview(snapshot)
      ? {
          roadPreview: snapshot.roadPreview,
          handles: snapshot.handles,
          clearForestRect: snapshot.clearForestRect,
          clearForestPreview: snapshot.clearForestPreview,
          demolishPreview: snapshot.demolishPreview,
          zonePreview: snapshot.zonePreview,
          zoneDemolishPreview: snapshot.zoneDemolishPreview,
          facilityPlacePreview: snapshot.facilityPlacePreview,
          facilityBrushPreview: snapshot.facilityBrushPreview,
          facilityDemolishPreview: snapshot.facilityDemolishPreview,
          facilityValidHighlightTiles: snapshot.facilityValidHighlightTiles,
        }
      : null,
  );
}

function handleTrayCardSelected(rt: BuildHostRuntime, item: BuildCatalogItem): void {
  rt.buildController.markToolSeen(item.newTag);
  if (item.rewardStatus === 'built') {
    showToastMessage(rt, `${item.name}已在城中`);
    return;
  }
  if (item.rewardStatus === 'constructing') {
    showToastMessage(rt, `${item.name}正在建设中`);
    return;
  }
  if (item.activeTool) {
    const result = rt.buildController.selectTool(item.activeTool);
    if (!result.ok) {
      rt.tray?.showLockedTooltip(result.requiredLevel);
      return;
    }
    if (isFacilityPlaceTool(result.tool) && rt.mapView) {
      rt.buildController.setFacilityHighlightViewport(rt.mapView.getVisibleTileBounds());
    }
    return;
  }
  showToastMessage(rt, `${item.name}将于后续版本开放`);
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

function collectSimHudDelta(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
): {
  readonly moneyMutated: boolean;
  readonly popPatch?: { readonly population: number; readonly satisfactionTier: SatisfactionTier };
} {
  const moneyMutated = simSnap.money !== rt.lastKnownSimMoney;
  rt.lastKnownSimMoney = simSnap.money;

  const nextPop = simSnap.populationSummary.totalPopulation;
  const nextSat = simSatisfactionTierToUi(simSnap.averageSatisfactionTier);
  const needsInitialLiveSync =
    !rt.frozenSim &&
    !rt.initialLivePopSynced &&
    simSnap.buildings.length > 0 &&
    rt.cityState.population === 0;
  const popOrSatMutated =
    nextPop !== rt.lastKnownSimPopulation ||
    nextSat !== rt.lastKnownSimSatisfaction ||
    needsInitialLiveSync;

  if (popOrSatMutated) {
    rt.lastKnownSimPopulation = nextPop;
    rt.lastKnownSimSatisfaction = nextSat;
    rt.initialLivePopSynced = true;
  }
  return {
    moneyMutated,
    ...(popOrSatMutated ? { popPatch: { population: nextPop, satisfactionTier: nextSat } } : {}),
  };
}

function syncTrayOrModeLayer(
  rt: BuildHostRuntime,
  snapshot: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
  displayMoneyFen: number,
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
    moneyFen: displayMoneyFen,
    disconnected: resolveConnectionStatus(rt.cityState) !== 'online',
    previewAnchor: computePreviewAnchorScreen(rt, snapshot),
    level: simSnap.level,
    demandBars: simSnap.demandBars,
  });
}

function syncBuildUiFromController(
  rt: BuildHostRuntime,
  prebuiltSnapshot?: ReadonlyBuildStateSnapshot,
): void {
  const nowMs = resolveSimNowMs(rt);
  const snapshot = prebuiltSnapshot ?? rt.buildController.getSnapshot(nowMs);
  const simSnap = rt.simSession.getRenderSnapshot(nowMs);
  const hudDelta = collectSimHudDelta(rt, simSnap);
  if (hudDelta.moneyMutated || hudDelta.popPatch) {
    rt.cityState = {
      ...rt.cityState,
      ...(hudDelta.moneyMutated
        ? { money: simSnap.money, displayMoney: simSnap.money, logicalMoney: simSnap.money }
        : {}),
      ...(hudDelta.popPatch ?? {}),
    };
  }
  const displayMoneyFen = hudDelta.moneyMutated ? simSnap.money : resolveDisplayMoney(rt.cityState);

  syncMapPreviewAndSnapshot(rt, snapshot, simSnap);
  syncTrayOrModeLayer(rt, snapshot, simSnap, displayMoneyFen);
  syncDemolishBubbleFromSnapshot(rt, snapshot, simSnap);
  syncUndoButtonView(rt, nowMs, snapshot.mode);
  rt.callbacks.onModeOrStateChanged({
    mode: snapshot.mode,
    ...(hudDelta.moneyMutated ? { moneyFen: simSnap.money } : {}),
    ...(hudDelta.popPatch ?? {}),
    hasNewBuildCards: snapshot.hasAnyNewTag,
  });
  rt.callbacks.onSimSnapshotUpdated?.(simSnap);
}

function openConstructionInspectBubble(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'construction' }>,
  options?: { initialHoldProgress?: number },
): true {
  const contentHandle = createConstructionBubbleContent(
    inspect,
    {
      onSpeedUpRequest: (id) => {
        if (rt.callbacks.onSpeedUpRequest) {
          rt.callbacks.onSpeedUpRequest(id);
        } else {
          showToastMessage(rt, DEFAULT_SPEEDUP_TOAST);
        }
      },
      onConfirmCancel: (id) => {
        const res = rt.buildController.cancelConstructionSite(id, resolveSimNowMs(rt));
        if (res.ok) clearActiveBubble(rt);
      },
    },
    options,
  );
  mountAnchoredBubble(rt, {
    kind: 'construction',
    tileX: inspect.x,
    tileY: inspect.y,
    content: contentHandle.content,
    width: contentHandle.width,
    height: contentHandle.height,
    constructionId: inspect.constructionId,
    constructionContent: contentHandle,
  });
  return true;
}

function buildFacilityBubbleByDetail(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'facility' }>,
  detail: FacilityInspectDetail,
): BubbleContentResult | null {
  if (detail.kind === 'public_service') {
    return createPublicServiceBubbleContent(detail, (group, tier) => {
      const nowMs = resolveSimNowMs(rt);
      rt.buildController.setPublicServiceBudget(group, tier, nowMs);
      const refreshed = rt.buildController.inspectTile(inspect.tileIndex, nowMs);
      if (refreshed?.kind === 'facility') openFacilityInspectBubble(rt, refreshed);
    });
  }
  if (detail.kind === 'utility_plant') return createUtilityPlantBubbleContent(detail);
  if (detail.kind === 'reward_building') return createRewardBuildingBubbleContent(detail);
  if (detail.kind === 'park') return createParkBubbleContent(detail);
  if (detail.kind === 'waste_site') return createWasteSiteBubbleContent(detail);
  if (
    inspect.facility.kind === 'transport_facility' &&
    (inspect.facility.subtype === 'ramp' || inspect.facility.subtype === 'interchange')
  ) {
    return createFacilityInspectBubbleContent(inspect, () => {
      showToastMessage(rt, '车流去向视图将于后续版本开放');
    });
  }
  return null;
}

function findRenderFacilityItem(
  rt: BuildHostRuntime,
  facilityId: number,
  fallback: Extract<MapInspectResult, { kind: 'facility' }>['facility'],
): ReadonlyFacilityRenderItem {
  const simSnap = rt.simSession.getRenderSnapshot(resolveSimNowMs(rt));
  const found = simSnap.facilities.find((f) => f.id === facilityId);
  if (found) return found;
  return {
    id: fallback.id,
    kind: fallback.kind,
    subtype: fallback.subtype,
    level: fallback.level,
    anchorX: fallback.anchorX,
    anchorY: fallback.anchorY,
    width: fallback.width,
    depth: fallback.depth,
    status: fallback.status,
  };
}

function openFacilityInspectBubble(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'facility' }>,
): boolean {
  const detail = inspect.detail ?? rt.simSession.getFacilityDetail(inspect.facility.id);
  if (!detail) return false;
  const built = buildFacilityBubbleByDetail(rt, inspect, detail);
  if (!built) return false;
  const fac = inspect.facility;
  const cx = fac.anchorX + Math.floor((fac.width - 1) / 2);
  const cy = fac.anchorY + Math.floor((fac.depth - 1) / 2);
  mountAnchoredBubble(rt, {
    kind: 'facility',
    tileX: cx,
    tileY: cy,
    content: built.content,
    width: built.width,
    height: built.height,
  });
  if (detail.kind !== 'generic') {
    rt.mapView?.setSelectedFacility({
      facility: findRenderFacilityItem(rt, fac.id, fac),
      detail,
    });
  }
  return true;
}

function openMissingChannelTool(
  rt: BuildHostRuntime,
  channel: Exclude<MissingChannelKind, null>,
): void {
  if (channel === 'neighbor') {
    showToastMessage(rt, '货运视图将于后续版本开放');
    return;
  }
  clearActiveBubble(rt);
  if (channel === 'rail') {
    rt.buildController.openTray('roads');
    return;
  }
  rt.buildController.openTray('hubs');
}

function openBuildingInspectBubble(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'building' }>,
): true {
  const b = inspect.building;
  const onTrafficInspect = (buildingId: number) => {
    if (rt.callbacks.onTrafficInspect) {
      rt.callbacks.onTrafficInspect(buildingId);
    } else {
      showToastMessage(rt, '交通路线视图将于后续版本开放');
    }
  };
  const built =
    b.type === 'residential'
      ? createResidentialBubbleContent(b, { onTrafficInspect })
      : createWorkplaceBubbleContent(b, {
          onTrafficInspect,
          onOpenChannelTool: (channel) => {
            openMissingChannelTool(rt, channel);
          },
        });
  const cx = b.anchorX + Math.floor((b.width - 1) / 2);
  const cy = b.anchorY + Math.floor((b.depth - 1) / 2);
  mountAnchoredBubble(rt, {
    kind: 'building',
    tileX: cx,
    tileY: cy,
    content: built.content,
    width: built.width,
    height: built.height,
  });
  rt.mapView?.setSelectedBuilding(b.id, inspect.tiles);
  return true;
}

function openFarmInspectBubble(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'farm' }>,
): true {
  const b = inspect.building;
  const built = createFarmBubbleContent(b);
  const cx = b.anchorX + Math.floor((b.width - 1) / 2);
  const cy = b.anchorY + Math.floor((b.depth - 1) / 2);
  mountAnchoredBubble(rt, {
    kind: 'farm',
    tileX: cx,
    tileY: cy,
    content: built.content,
    width: built.width,
    height: built.height,
  });
  rt.mapView?.setSelectedBuilding(b.id, inspect.tiles);
  return true;
}

function openEmptyZoneInspectBubble(
  rt: BuildHostRuntime,
  inspect: Extract<MapInspectResult, { kind: 'empty_zone' }>,
): true {
  const built = createEmptyZoneBubbleContent(inspect.diagnosis);
  mountAnchoredBubble(rt, {
    kind: 'empty_zone',
    tileX: inspect.x,
    tileY: inspect.y,
    content: built.content,
    width: built.width,
    height: built.height,
  });
  rt.mapView?.setHighlightedEmptyZoneTiles(inspect.contiguousTiles);
  return true;
}

function openInspectBubbleForResult(
  rt: BuildHostRuntime,
  inspect: MapInspectResult,
  options?: { initialHoldProgress?: number },
): boolean {
  if (inspect.kind === 'construction') {
    return openConstructionInspectBubble(rt, inspect, options);
  }
  if (inspect.kind === 'facility') {
    return openFacilityInspectBubble(rt, inspect);
  }
  if (inspect.kind === 'building') {
    return openBuildingInspectBubble(rt, inspect);
  }
  if (inspect.kind === 'farm') {
    return openFarmInspectBubble(rt, inspect);
  }
  if (inspect.kind === 'empty_zone') {
    return openEmptyZoneInspectBubble(rt, inspect);
  }
  if (inspect.kind === 'intersection') {
    const built = createIntersectionBubbleContent(inspect, (tileIndex) => {
      const res = rt.buildController.toggleBuiltIntersectionKind(tileIndex, resolveSimNowMs(rt));
      if (!res.ok) return;
      const refreshed = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
      if (refreshed) openInspectBubbleForResult(rt, refreshed);
    });
    mountAnchoredBubble(rt, {
      kind: 'intersection',
      tileX: inspect.x,
      tileY: inspect.y,
      content: built.content,
      width: built.width,
      height: built.height,
    });
    return true;
  }
  const built = createRoadInspectBubbleContent(inspect, () => {
    showToastMessage(rt, '车流去向视图将于后续版本开放');
  });
  mountAnchoredBubble(rt, {
    kind: 'road',
    tileX: inspect.x,
    tileY: inspect.y,
    elevated: inspect.road.elevated,
    content: built.content,
    width: built.width,
    height: built.height,
  });
  return true;
}

function shouldAppendFromHandle(
  snapshot: ReadonlyBuildStateSnapshot,
  role: 'start' | 'end' | 'joint',
  tileX: number,
  tileY: number,
): boolean {
  if (role === 'joint' || snapshot.waypoints.length < 2) return false;
  const endIdx = role === 'start' ? 0 : snapshot.waypoints.length - 1;
  const prevIdx = role === 'start' ? 1 : snapshot.waypoints.length - 2;
  const endPt = snapshot.waypoints[endIdx];
  const prevPt = snapshot.waypoints[prevIdx];
  if (!endPt || !prevPt) return false;

  const segDx = endPt.x - prevPt.x;
  const segDy = endPt.y - prevPt.y;
  const dragDx = tileX - endPt.x;
  const dragDy = tileY - endPt.y;
  if (Math.max(Math.abs(dragDx), Math.abs(dragDy)) < 2) return false;

  const cross = Math.abs(segDx * dragDy - segDy * dragDx);
  const dot = Math.abs(segDx * dragDx + segDy * dragDy);
  return cross > dot;
}

function handleHostStrokeStart(rt: BuildHostRuntime, event: MapStrokeEvent): void {
  const snap = rt.buildController.getSnapshot(resolveSimNowMs(rt));
  if (snap.mode === 'build' && rt.mapView) {
    const hitHandle = rt.mapView.hitTestPreviewHandle(event.screenX, event.screenY);
    if (hitHandle) {
      rt.strokeDrag.mode = 'handle';
      rt.strokeDrag.handleIdx = hitHandle.handle.handleIdx;
      rt.strokeDrag.handleRole = hitHandle.handle.role;
      rt.strokeDrag.appended = false;
      return;
    }
  }
  rt.strokeDrag.mode = 'stroke';
  rt.buildController.beginStroke(event.tileX, event.tileY);
}

function handleHostStrokeMove(rt: BuildHostRuntime, event: MapStrokeEvent): void {
  if (rt.strokeDrag.mode === 'handle') {
    const snap = rt.buildController.getSnapshot(resolveSimNowMs(rt));
    if (
      !rt.strokeDrag.appended &&
      shouldAppendFromHandle(snap, rt.strokeDrag.handleRole, event.tileX, event.tileY)
    ) {
      const endpoint = rt.strokeDrag.handleRole === 'start' ? 'start' : 'end';
      rt.buildController.appendSegmentFromEndpoint(endpoint, event.tileX, event.tileY);
      const after = rt.buildController.getSnapshot(resolveSimNowMs(rt));
      rt.strokeDrag.appended = true;
      rt.strokeDrag.handleIdx = endpoint === 'start' ? 0 : Math.max(0, after.waypoints.length - 1);
      return;
    }
    rt.buildController.dragHandle(rt.strokeDrag.handleIdx, event.tileX, event.tileY);
    return;
  }
  if (rt.strokeDrag.mode === 'stroke') {
    rt.buildController.updateStroke(event.tileX, event.tileY);
  }
}

function handleHostStrokeEnd(rt: BuildHostRuntime): void {
  if (rt.strokeDrag.mode === 'stroke') {
    rt.buildController.endStroke();
  }
  rt.strokeDrag.mode = 'none';
  rt.strokeDrag.appended = false;
}

function isTileInsideFacilityPlacePreview(
  snapshot: ReadonlyBuildStateSnapshot,
  tileX: number,
  tileY: number,
): boolean {
  const rect = snapshot.facilityPlacePreview?.rect;
  if (!rect) return false;
  return (
    tileX >= rect.anchorX &&
    tileX < rect.anchorX + rect.width &&
    tileY >= rect.anchorY &&
    tileY < rect.anchorY + rect.depth
  );
}

function shouldHostAcceptStroke(rt: BuildHostRuntime, event: MapStrokeEvent): boolean {
  const snap = rt.buildController.getSnapshot(resolveSimNowMs(rt));
  if (snap.mode === 'build' && isFacilityPlaceTool(snap.activeTool)) {
    return isTileInsideFacilityPlacePreview(snap, event.tileX, event.tileY);
  }
  return snap.mode === 'build' || snap.mode === 'demolish';
}

function handleHostMapTap(rt: BuildHostRuntime, event: MapTapEvent): void {
  const nowMs = resolveSimNowMs(rt);
  const snap = rt.buildController.getSnapshot(nowMs);
  if (snap.mode === 'tray') {
    rt.buildController.closeTray();
    return;
  }
  if (snap.mode === 'build') {
    const hitInter = rt.mapView?.hitTestPreviewIntersection(event.screenX, event.screenY);
    if (hitInter) {
      rt.buildController.togglePreviewIntersectionKind(hitInter.tileIndex);
      return;
    }
    if (isFacilityPlaceTool(snap.activeTool)) {
      rt.buildController.setFacilityPlacementAnchor(event.tileX, event.tileY);
      return;
    }
    if (snap.activeTool === 'clear_forest') {
      rt.buildController.beginStroke(event.tileX, event.tileY);
      rt.buildController.endStroke();
    }
    return;
  }
  if (snap.mode === 'demolish') {
    rt.buildController.tapDemolishTile(event.tileX, event.tileY);
    return;
  }
  if (rt.activeBubble) {
    clearActiveBubble(rt);
    return;
  }
  const tileIdx = tileIndexOf(event.tileX, event.tileY, SIM_MAP_SIZE);
  const inspect = rt.buildController.inspectTile(tileIdx, nowMs);
  if (inspect) openInspectBubbleForResult(rt, inspect);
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

function refreshBuildModeBarIfOpen(
  rt: BuildHostRuntime,
  buildSnap: ReadonlyBuildStateSnapshot,
  simSnap: ReadonlyRoadRenderSnapshot,
  moneyMutated: boolean,
): void {
  if (buildSnap.mode !== 'build' && buildSnap.mode !== 'demolish') return;
  const displayMoneyFen = moneyMutated ? simSnap.money : resolveDisplayMoney(rt.cityState);
  syncTrayOrModeLayer(rt, buildSnap, simSnap, displayMoneyFen);
}

function applySimHudDeltaToHost(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
  buildSnap: ReadonlyBuildStateSnapshot,
  hudDelta: ReturnType<typeof collectSimHudDelta>,
): void {
  if (!hudDelta.moneyMutated && !hudDelta.popPatch) return;
  rt.cityState = {
    ...rt.cityState,
    ...(hudDelta.moneyMutated
      ? { money: simSnap.money, displayMoney: simSnap.money, logicalMoney: simSnap.money }
      : {}),
    ...(hudDelta.popPatch ?? {}),
  };
  rt.callbacks.onModeOrStateChanged({
    mode: buildSnap.mode,
    ...(hudDelta.moneyMutated ? { moneyFen: simSnap.money } : {}),
    ...(hudDelta.popPatch ?? {}),
    hasNewBuildCards: buildSnap.hasAnyNewTag,
  });
}

function emitLiveHudUpdateFromSim(
  rt: BuildHostRuntime,
  simSnap: ReadonlyRoadRenderSnapshot,
  refreshBuildModeUi = false,
): void {
  const hudDelta = collectSimHudDelta(rt, simSnap);
  const buildSnap = rt.buildController.getSnapshot(simSnap.simNowMs);
  applySimHudDeltaToHost(rt, simSnap, buildSnap, hudDelta);
  if (refreshBuildModeUi || hudDelta.moneyMutated) {
    refreshBuildModeBarIfOpen(rt, buildSnap, simSnap, hudDelta.moneyMutated);
  }
  rt.callbacks.onSimSnapshotUpdated?.(simSnap);
}

function hasActiveProgressBuildings(rt: BuildHostRuntime): boolean {
  const cache = getNonActiveBuildingsCache(rt.simSession.getState());
  return cache.autoBuild.length > 0 || cache.vacating.length > 0;
}

function refreshProgressRingsIfDue(rt: BuildHostRuntime, nowMs: number): void {
  if (!hasActiveProgressBuildings(rt)) return;
  if (nowMs - rt.lastProgressRingRefreshMs < PROGRESS_RING_REFRESH_INTERVAL_MS) return;
  rt.lastProgressRingRefreshMs = nowMs;
  rt.mapView?.refreshRoadOverlay(rt.simSession.getRenderSnapshot(nowMs));
}

function applySimStepToMap(
  rt: BuildHostRuntime,
  nowMs: number,
  stepRes: ReturnType<CitySimSession['stepFrame']>,
  flashJustEnded: boolean,
): void {
  const pendingChunks = rt.simSession.consumeDirtyChunks();
  const dirtyChunks = pendingChunks.length > 0 ? pendingChunks : stepRes.dirtyChunks;
  const steppedSim = stepRes.tick.hourlyStepsRun > 0 || stepRes.tick.dailyStepsRun > 0;
  if (dirtyChunks.length > 0) {
    const simSnap = rt.simSession.getRenderSnapshot(nowMs);
    rt.lastSyncedSimVersion = simSnap.version;
    rt.lastProgressRingRefreshMs = nowMs;
    rt.mapView?.setSimSnapshot(simSnap, dirtyChunks);
    emitLiveHudUpdateFromSim(rt, simSnap, steppedSim);
    return;
  }
  const needsOverlayRefresh =
    stepRes.events.length > 0 || stepRes.hasActiveFlashes || flashJustEnded || steppedSim;
  if (needsOverlayRefresh) {
    const simSnap = rt.simSession.getRenderSnapshot(nowMs);
    rt.lastSyncedSimVersion = simSnap.version;
    rt.lastProgressRingRefreshMs = nowMs;
    rt.mapView?.refreshRoadOverlay(simSnap);
    emitLiveHudUpdateFromSim(rt, simSnap, steppedSim);
    return;
  }
  refreshProgressRingsIfDue(rt, nowMs);
}

function enqueueHourlyAccruals(
  syncSink: BuildSyncSink,
  stepRes: ReturnType<CitySimSession['stepFrame']>,
): boolean {
  const { hourlyTaxDelta, hourlyMaintenanceDelta } = stepRes;
  if (hourlyTaxDelta) {
    if (syncSink.recordLocalTaxAccrual) {
      syncSink.recordLocalTaxAccrual(hourlyTaxDelta);
    } else {
      syncSink.enqueueLocalChanges({
        moneyDelta: hourlyTaxDelta.moneyDelta,
        taxReportedByClass: hourlyTaxDelta.taxByClass,
      });
    }
  }
  if (hourlyMaintenanceDelta) {
    if (syncSink.recordLocalMaintenanceAccrual) {
      syncSink.recordLocalMaintenanceAccrual(hourlyMaintenanceDelta);
    } else {
      syncSink.enqueueLocalChanges({
        moneyDelta: hourlyMaintenanceDelta.moneyDelta,
        expenseReported: hourlyMaintenanceDelta.expenseReported,
      });
    }
  }
  return Boolean(hourlyTaxDelta ?? hourlyMaintenanceDelta);
}

function enqueueStepSyncUpdates(
  rt: BuildHostRuntime,
  stepRes: ReturnType<CitySimSession['stepFrame']>,
): void {
  if (!rt.syncSink) return;
  const hadAccrual = enqueueHourlyAccruals(rt.syncSink, stepRes);
  if (stepRes.syncChanges) {
    rt.syncSink.enqueueLocalChanges({ changes: stepRes.syncChanges });
  }
  if (hadAccrual || stepRes.syncChanges) {
    rt.syncSink.saveManager?.markDirty();
  }
}

function stepSimForFrame(rt: BuildHostRuntime, nowMs: number): void {
  if (rt.frozenSim || !rt.syncedNonEmptySim) return;
  rt.inStepFrame = true;
  let stepRes: ReturnType<CitySimSession['stepFrame']>;
  try {
    stepRes = rt.simSession.stepFrame(nowMs);
  } finally {
    rt.inStepFrame = false;
  }
  enqueueStepSyncUpdates(rt, stepRes);
  if (stepRes.demolitionNotices.length > 0) {
    const latest = stepRes.demolitionNotices[stepRes.demolitionNotices.length - 1];
    if (latest) {
      showToastMessage(rt, latest.message);
      rt.simSession.dismissNotice(latest.id);
    }
  }
  const flashJustEnded = rt.hadActiveFlashes && !stepRes.hasActiveFlashes;
  rt.hadActiveFlashes = stepRes.hasActiveFlashes;
  applySimStepToMap(rt, nowMs, stepRes, flashJustEnded);
}

function updateActiveConstructionBubble(rt: BuildHostRuntime, nowMs: number): void {
  const active = rt.activeBubble;
  if (active?.kind !== 'construction' || active.constructionId === undefined) return;
  const c = rt.simSession.getState().constructions.get(active.constructionId);
  if (!c || nowMs >= c.finishAt) {
    clearActiveBubble(rt);
    return;
  }
  const totalMs = Math.max(1, c.finishAt - c.startedAt);
  const remainMs = Math.max(0, c.finishAt - nowMs);
  const progress = Math.min(1, Math.max(0, nowMs - c.startedAt) / totalMs);
  const estimatedCancelRefund =
    nowMs <= c.undoUntil ? c.paid : mulDivFloor(c.paid, remainMs, totalMs);
  active.constructionContent?.updateProgress({
    progress,
    remainingMs: remainMs,
    estimatedCancelRefund,
  });
}

function stepToastFade(toast: ToastState, deltaMs: number): void {
  if (toast.remainingMs <= 0) return;
  toast.remainingMs = Math.max(0, toast.remainingMs - Math.max(0, deltaMs));
  if (toast.remainingMs === 0) {
    for (const child of toast.layer.removeChildren()) child.destroy({ children: true });
  }
}

function stepHostFrame(rt: BuildHostRuntime, deltaMs: number): void {
  const nowMs = resolveSimNowMs(rt);
  stepSimForFrame(rt, nowMs);
  syncUndoButtonView(rt, nowMs, rt.buildController.getMode());
  if (!rt.frozenSim) updateActiveConstructionBubble(rt, nowMs);
  rt.activeBubble?.overlay.step(deltaMs);
  rt.activeBubble?.constructionContent?.step(deltaMs);
  stepToastFade(rt.toast, deltaMs);
}

function createBuildHostLayers() {
  const trayAndModeLayer = new Container();
  trayAndModeLayer.label = 'city-build-tray-mode-layer';
  const bubbleLayer = new Container();
  bubbleLayer.label = 'city-build-bubble-layer';
  const undoLayer = new Container();
  undoLayer.label = 'city-build-undo-layer';
  const toastLayer = new Container();
  toastLayer.label = 'city-build-toast-layer';
  return { trayAndModeLayer, bubbleLayer, undoLayer, toastLayer };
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

function createBuildHostRuntime(options: CityBuildHostOptions): BuildHostRuntime {
  const nowFn = options.now ?? (() => Date.now());
  const simSession = resolveHostSimSession(options);
  const initialSimSnap = simSession.getRenderSnapshot(
    options.initialState.clockNowMs ?? nowFn() + options.initialState.serverTimeOffsetMs,
  );
  const { trayAndModeLayer, bubbleLayer, undoLayer, toastLayer } = createBuildHostLayers();
  const rt: BuildHostRuntime = {
    metrics: options.metrics,
    simSession,
    buildController: null as unknown as BuildController,
    syncSink: options.syncSink,
    callbacks: options.callbacks,
    frozenSim: Boolean(options.frozenSim),
    nowFn,
    trayAndModeLayer,
    bubbleLayer,
    undoLayer,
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
  trayAndModeLayer.addChild(rt.modeUi.view);
  rt.undoBtn = createUndoCountdownButton(options.metrics, () => {
    const res = rt.buildController.undoLast(resolveSimNowMs(rt));
    if (!res.ok) showToastMessage(rt, '已超过 10 秒撤销时间');
  });
  undoLayer.addChild(rt.undoBtn.view, toastLayer);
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
    const snap = rt.buildController.getSnapshot(resolveSimNowMs(rt));
    if (isFacilityPlaceTool(snap.activeTool)) {
      rt.buildController.setFacilityHighlightViewport(rt.mapView.getVisibleTileBounds());
    }
    rt.modeUi.updatePreviewAnchor(computePreviewAnchorScreen(rt, snap));
  }
  if (rt.activeBubble) {
    const pt = rt.mapView.tileToScreen(
      rt.activeBubble.tileX,
      rt.activeBubble.tileY,
      rt.activeBubble.elevated,
    );
    rt.activeBubble.overlay.updateAnchor(pt.x, pt.y);
  }
}

function createBuildHostGestureHandlers(rt: BuildHostRuntime) {
  return {
    shouldAcceptStroke: (event: MapStrokeEvent) => shouldHostAcceptStroke(rt, event),
    handleStrokeStart: (event: MapStrokeEvent) => {
      handleHostStrokeStart(rt, event);
    },
    handleStrokeMove: (event: MapStrokeEvent) => {
      handleHostStrokeMove(rt, event);
    },
    handleStrokeEnd: () => {
      handleHostStrokeEnd(rt);
    },
    handleStrokeCancel() {
      rt.strokeDrag.mode = 'none';
      rt.strokeDrag.appended = false;
      rt.buildController.cancelActiveStroke();
    },
    handleMapTap: (event: MapTapEvent) => {
      handleHostMapTap(rt, event);
    },
  };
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
  return {
    openInspectBubbleAtTile(tileIndex: number, inspectOptions?: { initialHoldProgress?: number }) {
      const inspect = rt.buildController.inspectTile(tileIndex, resolveSimNowMs(rt));
      return inspect ? openInspectBubbleForResult(rt, inspect, inspectOptions) : false;
    },
    getPopulationSummary: () =>
      rt.simSession.getRenderSnapshot(resolveSimNowMs(rt)).populationSummary,
    getSatisfactionBreakdown: () =>
      rt.simSession.getRenderSnapshot(resolveSimNowMs(rt)).satisfactionBreakdown,
    getWasteStatus: () => rt.simSession.getRenderSnapshot(resolveSimNowMs(rt)).wasteStatus,
    showNotice: (message: string) => {
      showToastMessage(rt, message);
    },
    cancelActiveHold: () => {
      rt.activeBubble?.constructionContent?.cancelHold();
    },
  };
}

/** 创建主城建造协调宿主：桥接模拟会话、建造状态机、托盘、建造模式 UI、撤销倒数与气泡。 */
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
