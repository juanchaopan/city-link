/** 建造控制器：托盘和工具的切换，并把手势分给各个工具的草稿、确认、拆除、撤销和检查。 */

import type { BudgetByService, DensityTier, PolicyTier } from '@city-link/protocol';
import {
  type DemolishSelectionInput,
  getFacilitySpec,
  getRoadUnlockLevel,
  getZoneBrushUnlockLevel,
  type InterchangeTemplateKind,
  markSeenNewTag,
  type PublicServiceBudgetGroup,
  RAIL_UNLOCK_LEVEL,
  type SetPublicServiceBudgetResult,
  type TileRectInput,
  toggleIntersectionKind,
  type ToggleIntersectionResult,
  TRANSIT_MODE_RULES,
  type ZoneOrBuildingDemolishInput,
} from '@city-link/sim';
import {
  beginAreaStroke,
  movePlacementAnchor,
  recomputeAreaPreviews,
  updateAreaStroke,
} from './build-area-draft';
import {
  type ActiveBuildTool,
  type BuildCategoryId,
  getAutoViewForBuildTool,
  isFacilityBrushTool,
  isPathBuildTool,
  isRailStationTool,
  isRoadBuildTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
  toolToFacilityBrushKind,
  toolToNewTag,
} from './build-catalog';
import { confirmBuildDraft, finishCommittedAction } from './build-confirm';
import {
  beginDemolishStroke,
  confirmDemolish,
  demolishTransitLine,
  selectDemolishRect,
  selectDemolishTargets,
  selectZoneDemolish,
  tapDemolishTile,
  updateDemolishStroke,
} from './build-demolish';
import { collectUndoTiles } from './build-dirty-tiles';
import type { TileViewportBounds } from './build-facility-helpers';
import { inspectTile, inspectTransport } from './build-inspect';
import {
  appendPathSegment,
  beginPathStroke,
  dragPathHandle,
  recomputePathPreview,
  recomputeRoadPreview,
  togglePreviewIntersection,
  updatePathStroke,
} from './build-path-draft';
import {
  type BuildRuntime,
  clampCoord,
  clearDraftState,
  createEmptyDraft,
  markSaveDirty,
} from './build-runtime';
import {
  buildActiveUndoInfo,
  buildStateSnapshot,
  getCachedCatalog,
  getUndoRemainingMs,
  resolveFacilityHighlightTiles,
} from './build-snapshot';
import { recomputeBusPreview, startTransitLineEdit, tapTransitTile } from './build-transit-draft';
import type {
  BorderBuildConstraints,
  BuildController,
  BuildSyncSink,
  SelectToolResult,
  SetZoneDensityResult,
} from './build-types';
import { cancelConstructionSite, undoLast } from './build-undo';
import type { CitySimSession } from './city-sim-types';

export type * from './build-catalog';
export {
  BUILD_CATEGORIES,
  FREIGHT_VIEW_SUB_MODES,
  FREIGHT_VIEW_UNLOCK_LEVEL,
  getAutoViewForBuildTool,
  getBuildToolDisplayName,
  getFreightViewSubModeUnlockLevel,
  isFacilityBrushTool,
  isFacilityPlaceTool,
  isFreightViewSubModeUnlocked,
  isTransportHubTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
  toolToFacilityBrushKind,
} from './build-catalog';
export type { TileViewportBounds } from './build-facility-helpers';
export type { AnySimSyncDelta, BuildSyncBatchInput } from './build-sync-input';
export type * from './build-types';

export interface BuildControllerOptions {
  readonly session: CitySimSession;
  readonly syncController?: BuildSyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly onTransportHubBuilt?: (hubKind: 'river_port' | 'rail_freight_station') => void;
  readonly nowMs?: () => number;
}

function resolveFacilityUnlockLevel(rt: BuildRuntime, tool: ActiveBuildTool): number {
  const config = rt.session.getConfig();
  if (isFacilityBrushTool(tool)) {
    const kind = toolToFacilityBrushKind(tool);
    return getFacilitySpec(kind, kind, 1, config)?.unlockLevel ?? 1;
  }
  const target = resolveFacilityPlaceToolSpec(tool);
  if (!target) return 1;
  return getFacilitySpec(target.kind, target.subtype, target.level, config)?.unlockLevel ?? 1;
}

/** 用这个工具要到几级；一开始就能用的为 1。 */
function resolveUnlockLevel(rt: BuildRuntime, tool: ActiveBuildTool): number {
  if (isRoadBuildTool(tool)) return getRoadUnlockLevel(tool);
  if (tool === 'rail_track' || isRailStationTool(tool)) return RAIL_UNLOCK_LEVEL;
  if (tool === 'bus_line') return TRANSIT_MODE_RULES.bus.unlockLevel;
  if (tool === 'metro_line') return TRANSIT_MODE_RULES.metro.unlockLevel;
  if (isZoneBuildTool(tool)) return getZoneBrushUnlockLevel(toolToBrushZoneType(tool), 'low');
  return resolveFacilityUnlockLevel(rt, tool);
}

function restoreSavedDataView(rt: BuildRuntime): void {
  const previous = rt.savedDataViewBeforeBuild;
  if (!previous) return;
  rt.savedDataViewBeforeBuild = null;
  rt.session.setDataViewState(previous.mode, previous.serviceSubMode);
}

function applyAutoView(rt: BuildRuntime, tool: ActiveBuildTool): void {
  const autoView = getAutoViewForBuildTool(tool);
  if (!autoView) {
    restoreSavedDataView(rt);
    return;
  }
  rt.savedDataViewBeforeBuild ??= rt.session.getDataViewState();
  rt.session.setDataViewState(autoView.mode, autoView.serviceSubMode);
}

/** 分区还没解锁当前密度时退回低密度。 */
function clampZoneDensity(rt: BuildRuntime, tool: ActiveBuildTool): void {
  if (!isZoneBuildTool(tool)) return;
  const required = getZoneBrushUnlockLevel(toolToBrushZoneType(tool), rt.zoneDensityCap);
  if (rt.session.getState().level < required) rt.zoneDensityCap = 'low';
}

function selectTool(rt: BuildRuntime, tool: ActiveBuildTool): SelectToolResult {
  const state = rt.session.getState();
  const requiredLevel = resolveUnlockLevel(rt, tool);
  if (state.level < requiredLevel) return { ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel };
  clampZoneDensity(rt, tool);
  if (tool !== 'demolish') {
    markSeenNewTag(state, toolToNewTag(tool));
    markSaveDirty(rt);
  }
  clearDraftState(rt);
  rt.focusedCatalogItemId = null;
  rt.activeTool = tool;
  rt.mode = tool === 'demolish' ? 'demolish' : 'build';
  applyAutoView(rt, tool);
  rt.publish();
  return { ok: true, tool };
}

function setZoneDensityCap(rt: BuildRuntime, density: DensityTier): SetZoneDensityResult {
  const unlockLevel = getZoneBrushUnlockLevel('residential', density);
  if (rt.session.getState().level < unlockLevel) {
    return { ok: false, locked: true, unlockLevel };
  }
  rt.zoneDensityCap = density;
  recomputeAreaPreviews(rt);
  rt.publish();
  return { ok: true, locked: false, densityCap: density };
}

/** 离开当前工具，回到托盘或空闲地图。 */
function leaveTool(rt: BuildRuntime, mode: 'tray' | 'idle'): void {
  clearDraftState(rt);
  restoreSavedDataView(rt);
  rt.borderConstraints = null;
  rt.focusedCatalogItemId = null;
  rt.activeTool = null;
  rt.mode = mode;
}

function createToolActions(rt: BuildRuntime) {
  return {
    openTray(category?: BuildCategoryId, focusItemId?: string) {
      leaveTool(rt, 'tray');
      if (category) rt.selectedCategory = category;
      rt.focusedCatalogItemId = focusItemId ?? null;
      rt.publish();
    },
    closeTray() {
      if (rt.mode !== 'tray') return;
      rt.focusedCatalogItemId = null;
      rt.mode = 'idle';
      rt.publish();
    },
    selectCategory(category: BuildCategoryId) {
      if (rt.selectedCategory === category && rt.focusedCatalogItemId === null) return;
      rt.selectedCategory = category;
      rt.focusedCatalogItemId = null;
      rt.publish();
    },
    selectTool: (tool: ActiveBuildTool) => selectTool(rt, tool),
    setZoneDensityCap: (density: DensityTier) => setZoneDensityCap(rt, density),
    backFromBuild() {
      const isUsingTool = rt.mode === 'build' || rt.mode === 'demolish';
      leaveTool(rt, isUsingTool ? 'tray' : 'idle');
      rt.publish();
    },
    exitBuildMode() {
      leaveTool(rt, 'idle');
      rt.publish();
    },
    markToolSeen(tag: string) {
      const added = markSeenNewTag(rt.session.getState(), tag);
      if (added) {
        markSaveDirty(rt);
        rt.publish();
      }
      return added;
    },
    hasAnyNewTag: () => getCachedCatalog(rt, rt.nowMs()).hasAnyNew,
    categoryHasNewTag: (category: BuildCategoryId) =>
      getCachedCatalog(rt, rt.nowMs()).categories.some((c) => c.id === category && c.hasNew),
  };
}

function beginStroke(rt: BuildRuntime, tileX: number, tileY: number): void {
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  if (isPathBuildTool(rt.activeTool)) beginPathStroke(rt, x, y);
  else if (rt.activeTool === 'demolish') beginDemolishStroke(rt, x, y);
  else beginAreaStroke(rt, x, y);
}

function updateStroke(rt: BuildRuntime, tileX: number, tileY: number): void {
  if (!rt.isDrawingStroke) return;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  if (isPathBuildTool(rt.activeTool)) updatePathStroke(rt, x, y);
  else if (rt.activeTool === 'demolish') updateDemolishStroke(rt, x, y);
  else updateAreaStroke(rt, x, y);
}

function areBoundsEqual(a: TileViewportBounds | null, b: TileViewportBounds | null): boolean {
  if (!a || !b) return a === b;
  return a.minX === b.minX && a.maxX === b.maxX && a.minY === b.minY && a.maxY === b.maxY;
}

function areNumberSetsEqual(
  a: ReadonlySet<number> | undefined,
  b: ReadonlySet<number> | undefined,
): boolean {
  if (a === b) return true;
  if (a?.size !== b?.size || !a || !b) return false;
  for (const item of a) {
    if (!b.has(item)) return false;
  }
  return true;
}

function areStationOverridesEqual(
  a: BorderBuildConstraints['stationPlacementOverride'],
  b: BorderBuildConstraints['stationPlacementOverride'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.anchorX === b.anchorX && a.anchorY === b.anchorY && a.orientation === b.orientation;
}

function areStubRampOverridesEqual(
  a: BorderBuildConstraints['stubRampOverride'],
  b: BorderBuildConstraints['stubRampOverride'],
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.borderTile === b.borderTile &&
    a.rect.anchorX === b.rect.anchorX &&
    a.rect.anchorY === b.rect.anchorY &&
    a.rect.width === b.rect.width &&
    a.rect.depth === b.rect.depth
  );
}

function areBorderConstraintsEqual(
  a: BorderBuildConstraints | null,
  b: BorderBuildConstraints | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    areNumberSetsEqual(a.allowedBorderRailTiles, b.allowedBorderRailTiles) &&
    areNumberSetsEqual(a.allowedBorderStationTiles, b.allowedBorderStationTiles) &&
    areStationOverridesEqual(a.stationPlacementOverride, b.stationPlacementOverride) &&
    areStubRampOverridesEqual(a.stubRampOverride, b.stubRampOverride)
  );
}

function applyBorderConstraints(
  rt: BuildRuntime,
  constraints: BorderBuildConstraints | null,
): void {
  if (areBorderConstraintsEqual(rt.borderConstraints, constraints)) return;
  rt.borderConstraints = constraints;
  if (rt.mode === 'build') {
    recomputePathPreview(rt);
    recomputeAreaPreviews(rt);
    rt.publish();
  }
}

function captureLocalSyncInRuntime<T>(rt: BuildRuntime, fn: () => T) {
  const batches: NonNullable<BuildRuntime['capturedSyncBatches']> = [];
  const prev = rt.capturedSyncBatches;
  rt.capturedSyncBatches = batches;
  try {
    const result = fn();
    return { result, batches };
  } finally {
    rt.capturedSyncBatches = prev;
  }
}

function setHighlightViewport(
  rt: BuildRuntime,
  bounds: TileViewportBounds | null,
): readonly number[] {
  if (!areBoundsEqual(rt.facilityHighlightViewport, bounds)) {
    rt.facilityHighlightViewport = bounds ? { ...bounds } : null;
    rt.publish();
  }
  return resolveFacilityHighlightTiles(rt);
}

function setPublicServiceBudget(
  rt: BuildRuntime,
  group: PublicServiceBudgetGroup,
  tier: PolicyTier,
  nowMs: number,
): SetPublicServiceBudgetResult {
  const result = rt.session.setPublicServiceBudget(group, tier, nowMs);
  if (!result.changed) return result;
  const budget: BudgetByService = { ...result.budgetByService };
  if (rt.syncController?.recordBudgetByServiceChange) {
    rt.syncController.recordBudgetByServiceChange(budget);
  } else {
    rt.syncController?.enqueueLocalChanges({ budgetByService: budget });
  }
  markSaveDirty(rt);
  rt.publish(nowMs);
  return result;
}

function createBorderAndCaptureActions(rt: BuildRuntime) {
  return {
    setBorderConstraints: (constraints: BorderBuildConstraints | null) => {
      applyBorderConstraints(rt, constraints);
    },
    captureLocalSync: <T>(fn: () => T) => captureLocalSyncInRuntime(rt, fn),
    clearActiveUndo() {
      if (rt.activeUndo === null) return;
      rt.activeUndo = null;
      rt.publish();
    },
  };
}

function createStrokeActions(rt: BuildRuntime) {
  const discardDraft = () => {
    clearDraftState(rt);
    rt.publish();
  };
  const refreshRoad = () => {
    const preview = recomputeRoadPreview(rt);
    rt.publish();
    return preview;
  };
  return {
    beginStroke: (tileX: number, tileY: number) => {
      beginStroke(rt, tileX, tileY);
    },
    updateStroke: (tileX: number, tileY: number) => {
      updateStroke(rt, tileX, tileY);
    },
    endStroke() {
      if (!rt.isDrawingStroke) return;
      rt.isDrawingStroke = false;
      rt.publish();
    },
    cancelActiveStroke: discardDraft,
    discardPreview: discardDraft,
    dragHandle: (handleIdx: number, tileX: number, tileY: number) =>
      dragPathHandle(rt, handleIdx, tileX, tileY),
    appendSegmentFromEndpoint: (endpoint: 'start' | 'end', tileX: number, tileY: number) =>
      appendPathSegment(rt, endpoint, tileX, tileY),
    setHighwayElevated(elevated: boolean) {
      rt.highwayElevated = elevated;
      return refreshRoad();
    },
    setInterchangeTemplate(template: InterchangeTemplateKind) {
      rt.interchangeTemplate = template;
      return refreshRoad();
    },
    togglePreviewIntersectionKind: (tileIndex: number) => togglePreviewIntersection(rt, tileIndex),
    setFacilityPlacementAnchor(tileX: number, tileY: number) {
      movePlacementAnchor(rt, tileX, tileY);
      return rt.facilityPlacePreview;
    },
    setRailStationAnchor(tileX: number, tileY: number) {
      movePlacementAnchor(rt, tileX, tileY);
      return rt.railStationPreview;
    },
    setFacilityHighlightViewport: (bounds: TileViewportBounds | null) =>
      setHighlightViewport(rt, bounds),
    confirmPreview: (nowMs: number) =>
      rt.activeTool === 'demolish' ? confirmDemolish(rt, nowMs) : confirmBuildDraft(rt, nowMs),
    refreshPreview() {
      recomputePathPreview(rt);
      recomputeBusPreview(rt);
      recomputeAreaPreviews(rt);
      rt.publish();
    },
  };
}

function toggleBuiltIntersection(
  rt: BuildRuntime,
  tileIndex: number,
  nowMs: number,
): ToggleIntersectionResult {
  const { session } = rt;
  const state = session.getState();
  const result = toggleIntersectionKind(
    state,
    session.getTerrainView(),
    tileIndex,
    nowMs,
    session.getConfig(),
  );
  if (!result.ok) return result;
  finishCommittedAction(rt, result, collectUndoTiles(state, result.undoRecord), nowMs);
  return result;
}

/** 对已经建好的东西做的操作：线路、拆除、撤销、检查和预算。 */
function createCityActions(rt: BuildRuntime) {
  return {
    tapTransitTile: (tileX: number, tileY: number, nowMs?: number) =>
      tapTransitTile(rt, tileX, tileY, nowMs ?? rt.nowMs()),
    startTransitLineEdit: (lineId: number) => startTransitLineEdit(rt, lineId),
    demolishTransitLine: (lineId: number, nowMs: number) => demolishTransitLine(rt, lineId, nowMs),
    tapDemolishTile: (tileX: number, tileY: number) => tapDemolishTile(rt, tileX, tileY),
    selectDemolishRect: (rect: TileRectInput) => selectDemolishRect(rt, rect),
    selectDemolishTargets: (input: DemolishSelectionInput) => selectDemolishTargets(rt, input),
    previewZoneDemolish: (input: ZoneOrBuildingDemolishInput) => selectZoneDemolish(rt, input),
    confirmDemolish: (nowMs: number) => confirmDemolish(rt, nowMs),
    undoLast: (nowMs: number) => undoLast(rt, nowMs),
    cancelConstructionSite: (constructionId: number, nowMs: number) =>
      cancelConstructionSite(rt, constructionId, nowMs),
    getUndoRemainingMs: (nowMs: number) => getUndoRemainingMs(rt, nowMs),
    getActiveUndo: (nowMs: number) => buildActiveUndoInfo(rt, nowMs),
    inspectTile: (tileIndex: number, nowMs: number) => inspectTile(rt, tileIndex, nowMs),
    inspectTransport: (tileIndex: number) => inspectTransport(rt, tileIndex),
    toggleBuiltIntersectionKind: (tileIndex: number, nowMs: number) =>
      toggleBuiltIntersection(rt, tileIndex, nowMs),
    setPublicServiceBudget: (group: PublicServiceBudgetGroup, tier: PolicyTier, nowMs?: number) =>
      setPublicServiceBudget(rt, group, tier, nowMs ?? rt.nowMs()),
  };
}

/** 创建城市建造、分区刷、清森林、线路、拆除、10 秒撤销与地图检查状态机。 */
export function createBuildController(options: BuildControllerOptions): BuildController {
  const rt: BuildRuntime = {
    ...createEmptyDraft(),
    session: options.session,
    syncController: options.syncController,
    saveManager: options.saveManager,
    onTransportHubBuilt: options.onTransportHubBuilt,
    nowMs: options.nowMs ?? (() => Date.now()),
    listeners: new Set(),
    publish(nowMs) {
      rt.version += 1;
      if (rt.listeners.size === 0) return;
      const snapshot = buildStateSnapshot(rt, nowMs ?? rt.nowMs());
      for (const listener of rt.listeners) listener(snapshot);
    },
    version: 1,
    mode: 'idle',
    selectedCategory: 'roads',
    focusedCatalogItemId: null,
    activeTool: null,
    savedDataViewBeforeBuild: null,
    highwayElevated: false,
    interchangeTemplate: 'trumpet',
    zoneDensityCap: 'low',
    facilityHighlightViewport: null,
    cachedHighlightState: null,
    cachedHighlightTiles: [],
    cachedHighlightKey: '',
    activeUndo: null,
    catalogCache: null,
    borderConstraints: null,
    capturedSyncBatches: null,
  };

  return {
    getMode: () => rt.mode,
    getSnapshot: (nowMs) => buildStateSnapshot(rt, nowMs ?? rt.nowMs()),
    subscribe(listener) {
      rt.listeners.add(listener);
      return () => {
        rt.listeners.delete(listener);
      };
    },
    ...createToolActions(rt),
    ...createStrokeActions(rt),
    ...createBorderAndCaptureActions(rt),
    ...createCityActions(rt),
  };
}
