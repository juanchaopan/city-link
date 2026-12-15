import type {
  BudgetByService,
  ConstructionKind,
  DensityTier,
  PolicyTier,
  RoadGrade,
  SyncConstruction,
  SyncFacilityObject,
  TaxByClass,
} from '@city-link/protocol';
import {
  type ActionFailure,
  applyZoneBrush,
  applyZoneOrBuildingDemolish,
  cancelConstruction,
  cancelFacilityConstruction,
  type CancelConstructionResult,
  type CitySaveData,
  type CitySimState,
  type ClearForestPreview,
  commitClearForest,
  commitDemolish,
  commitFacilityBrush,
  commitFacilityDemolish,
  commitPlaceFacility,
  commitRoadPlan,
  type CommitActionSuccess,
  type DemolishPreview,
  type DemolishSelectionInput,
  type EmptyZoneTileDiagnosis,
  type FacilityBrushPreview,
  type FacilityDemolishPreview,
  type FacilitySyncDelta,
  type FacilityUndoRecord,
  findConstructionByObjectId,
  getFacilitySpec,
  getIntersectionAtTile,
  getRoadSegment,
  getRoadUnlockLevel,
  getZoneBrushUnlockLevel,
  type GridPoint,
  type InterchangeTemplateKind,
  type IntersectionKind,
  type IntersectionView,
  isRoadGradeUnlocked,
  markSeenNewTag,
  mulDivFloor,
  type PlaceFacilityPreview,
  previewClearForest,
  previewDemolish,
  previewFacilityBrush,
  previewFacilityDemolish,
  previewPlaceFacility,
  previewRoadPlan,
  previewZoneBrush,
  previewZoneOrBuildingDemolish,
  type PublicServiceBudgetGroup,
  rebuildRoadGridAndGraph,
  type RoadPlanPreview,
  type RoadSegmentView,
  type SetPublicServiceBudgetResult,
  SIM_MAP_SIZE,
  snapToEightDirections,
  tileIndexOf,
  type TileRectInput,
  tileXOf,
  tileYOf,
  toggleIntersectionKind,
  type ToggleIntersectionResult,
  undoFacilityAction,
  undoLastAction,
  type UndoRecord,
  type UndoSuccess,
  undoZoneAction,
  undoZoneOrBuildingDemolish,
  type ZoneBrushPreview,
  type ZoneDemolishUndoHandle,
  type ZoneOrBuildingDemolishInput,
  type ZoneOrBuildingDemolishPreview,
  type ZoneSyncDelta,
  type ZoneUndoHandle,
} from '@city-link/sim';
import {
  type ActiveBuildTool,
  type ActiveDataViewState,
  buildCatalogSnapshot,
  type BuildCatalogItem,
  type BuildCategoryId,
  type BuildCategoryMeta,
  getAutoViewForBuildTool,
  getBuildToolDisplayName,
  isFacilityBrushTool,
  isFacilityPlaceTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
  toolToFacilityBrushKind,
  toolToNewTag,
} from './build-catalog';
import {
  collectFacilityBrushDirtyTiles,
  collectFacilityPlaceDirtyTiles,
  collectFacilityUndoDirtyTiles,
  collectValidFacilityTerrainTiles,
  facilitySyncDeltaToBatchInput,
  mapFacilityFailureToActionFailure,
  type TileViewportBounds,
  wrapFacilityDemolishAsDemolishPreview,
} from './build-facility-helpers';
import {
  type AnySimSyncDelta,
  anySimSyncDeltaToBatchInput,
  type BuildSyncBatchInput,
  collectContiguousEmptyZoneTiles,
  collectZoneAndBuildingDirtyTiles,
  mapZoneFailureToActionFailure,
  mergeDemolishSyncBatchInput,
  wrapZoneDemolishAsDemolishPreview,
} from './build-zone-helpers';
import {
  type CitySimSession,
  collectTilesForRect,
  type FacilityInspectDetail,
  type ReadonlyBuildingRenderItem,
  resolveFacilityDisplayName,
} from './city-sim-bridge';

export type {
  ActiveBuildTool,
  ActiveDataViewState,
  BuildCatalogItem,
  BuildCategoryId,
  BuildCategoryMeta,
  DataViewMode,
  FacilityBrushBuildTool,
  FacilityPlaceBuildTool,
  PublicServiceBuildTool,
  RewardBuildTool,
  RewardCardStatus,
  ServiceViewSubMode,
  UtilityPlantBuildTool,
  ZoneBuildTool,
} from './build-catalog';
export {
  BUILD_CATEGORIES,
  getAutoViewForBuildTool,
  getBuildToolDisplayName,
  isFacilityBrushTool,
  isFacilityPlaceTool,
  isZoneBuildTool,
  resolveFacilityPlaceToolSpec,
  toolToBrushZoneType,
  toolToFacilityBrushKind,
} from './build-catalog';
export type { TileViewportBounds } from './build-facility-helpers';
export type { AnySimSyncDelta, BuildSyncBatchInput } from './build-zone-helpers';

/** 建造交互顶层状态：空闲地图 / D1 建造托盘 / 建造画线刷子模式 / D9 拆除模式。 */
export type BuildInteractionMode = 'idle' | 'tray' | 'build' | 'demolish';

/** 松手后显示在虚影端点的蓝色可拖把手（D3）。 */
export interface RoadPreviewHandle {
  readonly handleIdx: number;
  readonly role: 'start' | 'end' | 'joint';
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
}

/** 底部 10 秒撤销按钮动作类别。 */
export type ActiveUndoActionKind =
  | UndoRecord['actionKind']
  | 'zone'
  | 'zone_demolish'
  | 'mixed_demolish'
  | FacilityUndoRecord['actionKind'];

/** 底部 10 秒撤销按钮状态视图（D7）。 */
export interface ActiveUndoInfo {
  readonly batchId: number;
  readonly actionKind: ActiveUndoActionKind;
  readonly startedAt: number;
  readonly undoUntil: number;
  readonly paid: number;
  readonly remainingMs: number;
  readonly totalWindowMs: number;
}

/** 选择工具结果（未解锁工具返回 `LEVEL_LOCKED` 供 UI 弹 `LvN 解锁`）。 */
export type SelectToolResult =
  | { readonly ok: true; readonly tool: ActiveBuildTool }
  | { readonly ok: false; readonly errorCode: 'LEVEL_LOCKED'; readonly requiredLevel: number };

/** 切换分区密度上限的结果（未解锁时拒绝切换并返回 `unlockLevel`）。 */
export type SetZoneDensityResult =
  | { readonly ok: true; readonly locked: false; readonly densityCap: DensityTier }
  | { readonly ok: false; readonly locked: true; readonly unlockLevel: number };

/** 确认建造/划区/拆除结果（保持 `createdConstructionIds` 字段兼容既有调用方）。 */
export type BuildConfirmResult =
  | CommitActionSuccess
  | {
      readonly ok: true;
      readonly batchId: number;
      readonly kind: 'zone';
      readonly createdConstructionIds: readonly number[];
      readonly createdRoadIds: readonly number[];
      readonly createdFacilityIds: readonly number[];
      readonly preview: ZoneBrushPreview;
      readonly syncDelta: ZoneSyncDelta;
    }
  | {
      readonly ok: true;
      readonly batchId: number;
      readonly kind: 'zone_demolish';
      readonly createdConstructionIds: readonly number[];
      readonly createdRoadIds: readonly number[];
      readonly createdFacilityIds: readonly number[];
      readonly buildingIds: readonly number[];
      readonly zoneTiles: readonly number[];
      readonly syncDelta: ZoneSyncDelta;
    }
  | {
      readonly ok: true;
      readonly batchId: number;
      readonly kind: 'facility_place';
      readonly createdConstructionIds: readonly number[];
      readonly createdRoadIds: readonly number[];
      readonly createdFacilityIds: readonly number[];
      readonly preview: PlaceFacilityPreview;
      readonly syncDelta: FacilitySyncDelta;
    }
  | {
      readonly ok: true;
      readonly batchId: number;
      readonly kind: 'facility_brush';
      readonly createdConstructionIds: readonly number[];
      readonly createdRoadIds: readonly number[];
      readonly createdFacilityIds: readonly number[];
      readonly preview: FacilityBrushPreview;
      readonly syncDelta: FacilitySyncDelta;
    }
  | {
      readonly ok: true;
      readonly batchId: number;
      readonly kind: 'facility_demolish';
      readonly createdConstructionIds: readonly number[];
      readonly createdRoadIds: readonly number[];
      readonly createdFacilityIds: readonly number[];
      readonly facilityId: number;
      readonly syncDelta: FacilitySyncDelta;
    }
  | ActionFailure;

/** 10 秒撤销执行结果（兼容道路/清森林/常规拆除、划区/分区拆楼与设施建造/刷子/拆除）。 */
export type BuildUndoResult =
  | UndoSuccess
  | {
      readonly ok: true;
      readonly kind: 'zone' | 'zone_demolish' | 'mixed_demolish';
      readonly refunded: number;
      readonly syncDelta: ZoneSyncDelta;
    }
  | {
      readonly ok: true;
      readonly kind: 'facility';
      readonly refunded: number;
      readonly syncDelta: FacilitySyncDelta;
    }
  | ActionFailure;

/** 点地图检查结果（按 ui-map.md 第 7 节优先级：工地 > 设施 > 楼 > 路口 > 路段 > 空分区格）。 */
export type MapInspectResult =
  | {
      readonly kind: 'construction';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly constructionId: number;
      readonly objectId: number;
      readonly constructionKind: ConstructionKind;
      readonly title: string;
      readonly progress: number;
      readonly remainingMs: number;
      readonly startedAt: number;
      readonly finishAt: number;
      readonly undoUntil: number;
      readonly paid: number;
      readonly estimatedCancelRefund: number;
      readonly canFullUndo: boolean;
    }
  | {
      readonly kind: 'facility';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly facility: SyncFacilityObject;
      readonly detail?: FacilityInspectDetail | null;
    }
  | {
      readonly kind: 'building';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly building: ReadonlyBuildingRenderItem;
      readonly tiles: readonly number[];
    }
  | {
      readonly kind: 'farm';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly building: ReadonlyBuildingRenderItem;
      readonly tiles: readonly number[];
    }
  | {
      readonly kind: 'intersection';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly intersection: IntersectionView;
      readonly toggleCost: number;
      readonly canAffordToggle: boolean;
    }
  | {
      readonly kind: 'road';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly road: RoadSegmentView;
      readonly lanes: number;
      readonly loadRatioBps: number;
    }
  | {
      readonly kind: 'empty_zone';
      readonly tileIndex: number;
      readonly x: number;
      readonly y: number;
      readonly diagnosis: EmptyZoneTileDiagnosis;
      readonly contiguousTiles: readonly number[];
    };

export interface BuildSyncSink {
  enqueueLocalChanges(input: BuildSyncBatchInput): unknown;
  recordLocalTaxAccrual?(delta: {
    readonly moneyDelta: number;
    readonly taxByClass: TaxByClass;
  }): void;
  recordLocalMaintenanceAccrual?(delta: {
    readonly moneyDelta: number;
    readonly expenseReported: number;
  }): void;
  recordBudgetByServiceChange?(budget: BudgetByService): void;
  readonly saveManager?: {
    markDirty(): void;
    loadLocal?: () => { readonly data: CitySaveData } | null;
  };
}

/** 供渲染层与 UI 层只读消费的完整建造交互快照。 */
export interface ReadonlyBuildStateSnapshot {
  readonly version: number;
  readonly mode: BuildInteractionMode;
  readonly selectedCategory: BuildCategoryId;
  readonly activeTool: ActiveBuildTool | null;
  readonly activeToolName: string | null;
  readonly highwayElevated: boolean;
  readonly interchangeTemplate: InterchangeTemplateKind;
  readonly zoneDensityCap: DensityTier;
  readonly isDrawingStroke: boolean;
  readonly waypoints: readonly GridPoint[];
  readonly handles: readonly RoadPreviewHandle[];
  readonly roadPreview: RoadPlanPreview | null;
  readonly zoneBrushRect: TileRectInput | null;
  readonly zonePreview: ZoneBrushPreview | null;
  readonly facilityPlaceAnchor: GridPoint | null;
  readonly facilityPlacePreview: PlaceFacilityPreview | null;
  readonly facilityBrushRect: TileRectInput | null;
  readonly facilityBrushPreview: FacilityBrushPreview | null;
  readonly facilityDemolishPreview: FacilityDemolishPreview | null;
  readonly facilityValidHighlightTiles: readonly number[];
  readonly activeDataView: ActiveDataViewState;
  readonly clearForestRect: TileRectInput | null;
  readonly clearForestPreview: ClearForestPreview | null;
  readonly demolishRect: TileRectInput | null;
  readonly demolishPreview: DemolishPreview | null;
  readonly zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null;
  readonly categories: readonly BuildCategoryMeta[];
  readonly catalogItems: readonly BuildCatalogItem[];
  readonly catalogByCategory: Readonly<Record<BuildCategoryId, readonly BuildCatalogItem[]>>;
  readonly hasAnyNewTag: boolean;
  readonly activeUndo: ActiveUndoInfo | null;
}

export interface BuildControllerOptions {
  readonly session: CitySimSession;
  readonly syncController?: BuildSyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly nowMs?: () => number;
}

/** 建造、分区刷、清森林、拆除、10 秒撤销与地图检查纯逻辑状态机（零 Pixi 依赖）。 */
export interface BuildController {
  getMode(): BuildInteractionMode;
  getSnapshot(nowMs?: number): ReadonlyBuildStateSnapshot;
  subscribe(listener: (snapshot: ReadonlyBuildStateSnapshot) => void): () => void;
  openTray(category?: BuildCategoryId): void;
  closeTray(): void;
  selectCategory(category: BuildCategoryId): void;
  selectTool(tool: ActiveBuildTool): SelectToolResult;
  setZoneDensityCap(density: DensityTier): SetZoneDensityResult;
  backFromBuild(): void;
  exitBuildMode(): void;
  markToolSeen(tag: string): boolean;
  hasAnyNewTag(): boolean;
  categoryHasNewTag(category: BuildCategoryId): boolean;
  beginStroke(tileX: number, tileY: number): void;
  updateStroke(tileX: number, tileY: number): void;
  endStroke(): void;
  cancelActiveStroke(): void;
  discardPreview(): void;
  dragHandle(handleIdx: number, tileX: number, tileY: number): RoadPlanPreview | null;
  appendSegmentFromEndpoint(
    endpoint: 'start' | 'end',
    tileX: number,
    tileY: number,
  ): RoadPlanPreview | null;
  setHighwayElevated(elevated: boolean): RoadPlanPreview | null;
  setInterchangeTemplate(template: InterchangeTemplateKind): RoadPlanPreview | null;
  togglePreviewIntersectionKind(tileIndex: number): IntersectionKind | null;
  setFacilityPlacementAnchor(tileX: number, tileY: number): PlaceFacilityPreview | null;
  setFacilityHighlightViewport(bounds: TileViewportBounds | null): readonly number[];
  setPublicServiceBudget(
    group: PublicServiceBudgetGroup,
    tier: PolicyTier,
    nowMs?: number,
  ): SetPublicServiceBudgetResult;
  confirmPreview(nowMs: number): BuildConfirmResult;
  tapDemolishTile(tileX: number, tileY: number): DemolishPreview;
  selectDemolishRect(rect: TileRectInput): DemolishPreview;
  selectDemolishTargets(input: DemolishSelectionInput): DemolishPreview;
  previewZoneDemolish(input: ZoneOrBuildingDemolishInput): ZoneOrBuildingDemolishPreview;
  confirmDemolish(nowMs: number): BuildConfirmResult;
  undoLast(nowMs: number): BuildUndoResult;
  cancelConstructionSite(constructionId: number, nowMs: number): CancelConstructionResult;
  getUndoRemainingMs(nowMs: number): number;
  getActiveUndo(nowMs: number): ActiveUndoInfo | null;
  inspectTile(tileIndex: number, nowMs: number): MapInspectResult | null;
  toggleBuiltIntersectionKind(tileIndex: number, nowMs: number): ToggleIntersectionResult;
  refreshPreview(): void;
}

type StoredUndoEntry =
  | { readonly kind: 'road'; readonly record: UndoRecord }
  | { readonly kind: 'zone'; readonly handle: ZoneUndoHandle }
  | { readonly kind: 'zone_demolish'; readonly handle: ZoneDemolishUndoHandle }
  | { readonly kind: 'facility'; readonly record: FacilityUndoRecord }
  | {
      readonly kind: 'mixed_demolish';
      readonly roadRecord: UndoRecord;
      readonly zoneHandle: ZoneDemolishUndoHandle;
    };

interface BuildRuntime {
  readonly session: CitySimSession;
  readonly syncController?: BuildSyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly nowMs: () => number;
  readonly listeners: Set<(snapshot: ReadonlyBuildStateSnapshot) => void>;
  version: number;
  mode: BuildInteractionMode;
  selectedCategory: BuildCategoryId;
  activeTool: ActiveBuildTool | null;
  savedDataViewBeforeBuild: ActiveDataViewState | null;
  highwayElevated: boolean;
  interchangeTemplate: InterchangeTemplateKind;
  zoneDensityCap: DensityTier;
  isDrawingStroke: boolean;
  waypoints: GridPoint[];
  previewIntersectionOverrides: Record<number, IntersectionKind>;
  roadPreview: RoadPlanPreview | null;
  zoneBrushRect: TileRectInput | null;
  zonePreview: ZoneBrushPreview | null;
  facilityPlaceAnchor: GridPoint | null;
  facilityPlacePreview: PlaceFacilityPreview | null;
  facilityBrushRect: TileRectInput | null;
  facilityBrushPreview: FacilityBrushPreview | null;
  facilityDemolishPreview: FacilityDemolishPreview | null;
  facilityHighlightViewport: TileViewportBounds | null;
  cachedHighlightTiles: readonly number[];
  cachedHighlightKey: string;
  clearForestRect: TileRectInput | null;
  clearForestPreview: ClearForestPreview | null;
  demolishDragMode: 'path' | 'box';
  demolishDragTiles: number[];
  demolishRect: TileRectInput | null;
  demolishPreview: DemolishPreview | null;
  zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null;
  activeUndo: StoredUndoEntry | null;
  cachedCatalog: ReturnType<typeof buildCatalogSnapshot> | null;
  cachedCatalogSimVersion: number;
  cachedCatalogBuildVersion: number;
  cachedCatalogNowMs: number;
  cachedCatalogHasConstructingReward: boolean;
}

function clampCoord(value: number): number {
  const floored = Math.floor(value);
  if (floored < 0) return 0;
  if (floored >= SIM_MAP_SIZE) return SIM_MAP_SIZE - 1;
  return floored;
}

function isRoadTool(tool: ActiveBuildTool | null): tool is RoadGrade {
  return tool === 'two_lane' || tool === 'four_lane' || tool === 'highway';
}

/** 将 `libs/sim` 产出的 `SimSyncDelta` 或 `ZoneSyncDelta` 转换为 `SyncController.enqueueLocalChanges` 入参。 */
export function simSyncDeltaToBatchInput(
  delta: AnySimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): BuildSyncBatchInput {
  return anySimSyncDeltaToBatchInput(delta, options);
}

function projectSyncBatchBuildings(
  rt: BuildRuntime,
  batch: BuildSyncBatchInput,
): BuildSyncBatchInput {
  const upserts = batch.changes?.buildingsUpsert;
  if (!upserts || upserts.length === 0) return batch;
  return {
    ...batch,
    changes: {
      ...batch.changes,
      buildingsUpsert: rt.session.projectBuildingsForSync(upserts),
    },
  };
}

function dispatchSyncBatch(rt: BuildRuntime, batch: BuildSyncBatchInput): void {
  if (rt.syncController) {
    rt.syncController.enqueueLocalChanges(projectSyncBatchBuildings(rt, batch));
    rt.syncController.saveManager?.markDirty();
  }
  rt.saveManager?.markDirty();
}

function dispatchSyncDelta(
  rt: BuildRuntime,
  delta: AnySimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): void {
  dispatchSyncBatch(rt, simSyncDeltaToBatchInput(delta, options));
}

function clearDraftState(rt: BuildRuntime): void {
  rt.isDrawingStroke = false;
  rt.waypoints = [];
  rt.previewIntersectionOverrides = {};
  rt.roadPreview = null;
  rt.zoneBrushRect = null;
  rt.zonePreview = null;
  rt.facilityPlaceAnchor = null;
  rt.facilityPlacePreview = null;
  rt.facilityBrushRect = null;
  rt.facilityBrushPreview = null;
  rt.facilityDemolishPreview = null;
  rt.clearForestRect = null;
  rt.clearForestPreview = null;
  rt.demolishDragTiles = [];
  rt.demolishRect = null;
  rt.demolishPreview = null;
  rt.zoneDemolishPreview = null;
}

function buildHandles(rt: BuildRuntime): RoadPreviewHandle[] {
  if (rt.isDrawingStroke || !isRoadTool(rt.activeTool) || rt.waypoints.length === 0) {
    return [];
  }
  const lastIdx = rt.waypoints.length - 1;
  return rt.waypoints.map((pt, idx) => ({
    handleIdx: idx,
    role: idx === 0 ? 'start' : idx === lastIdx ? 'end' : 'joint',
    x: pt.x,
    y: pt.y,
    tileIndex: tileIndexOf(pt.x, pt.y, SIM_MAP_SIZE),
  }));
}

function readUndoTiming(entry: StoredUndoEntry): {
  batchId: number;
  actionKind: ActiveUndoActionKind;
  startedAt: number;
  undoUntil: number;
  paid: number;
} {
  if (entry.kind === 'road') {
    const r = entry.record;
    return {
      batchId: r.batchId,
      actionKind: r.actionKind,
      startedAt: r.startedAt,
      undoUntil: r.undoUntil,
      paid: r.paid,
    };
  }
  if (entry.kind === 'zone') {
    const h = entry.handle;
    return {
      batchId: h.batchId,
      actionKind: 'zone',
      startedAt: h.startedAt,
      undoUntil: h.undoUntil,
      paid: h.paid,
    };
  }
  if (entry.kind === 'zone_demolish') {
    const h = entry.handle;
    return {
      batchId: h.batchId,
      actionKind: 'zone_demolish',
      startedAt: h.startedAt,
      undoUntil: h.undoUntil,
      paid: 0,
    };
  }
  if (entry.kind === 'facility') {
    const r = entry.record;
    return {
      batchId: r.batchId,
      actionKind: r.actionKind,
      startedAt: r.startedAt,
      undoUntil: r.undoUntil,
      paid: r.paid,
    };
  }
  return {
    batchId: entry.roadRecord.batchId,
    actionKind: 'mixed_demolish',
    startedAt: entry.roadRecord.startedAt,
    undoUntil: Math.min(entry.roadRecord.undoUntil, entry.zoneHandle.undoUntil),
    paid: 0,
  };
}

function buildActiveUndoInfo(rt: BuildRuntime, nowMs: number): ActiveUndoInfo | null {
  const entry = rt.activeUndo;
  if (!entry) return null;
  const meta = readUndoTiming(entry);
  if (nowMs > meta.undoUntil) return null;
  return {
    ...meta,
    remainingMs: Math.max(0, meta.undoUntil - nowMs),
    totalWindowMs: Math.max(1, meta.undoUntil - meta.startedAt),
  };
}

function getCachedCatalog(
  rt: BuildRuntime,
  nowMs: number,
): ReturnType<typeof buildCatalogSnapshot> {
  const simVersion = rt.session.getVersion();
  if (
    rt.cachedCatalog &&
    rt.cachedCatalogSimVersion === simVersion &&
    rt.cachedCatalogBuildVersion === rt.version &&
    (!rt.cachedCatalogHasConstructingReward || rt.cachedCatalogNowMs === nowMs)
  ) {
    return rt.cachedCatalog;
  }
  const catalog = buildCatalogSnapshot(
    rt.session.getState(),
    rt.session.getClimate(),
    rt.session.getConfig(),
    nowMs,
  );
  rt.cachedCatalog = catalog;
  rt.cachedCatalogSimVersion = simVersion;
  rt.cachedCatalogBuildVersion = rt.version;
  rt.cachedCatalogNowMs = nowMs;
  rt.cachedCatalogHasConstructingReward = catalog.itemsByCategory.rewards.some(
    (item) => item.rewardStatus === 'constructing',
  );
  return catalog;
}

function areTileViewportBoundsEqual(
  a: TileViewportBounds | null,
  b: TileViewportBounds | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.minX === b.minX && a.maxX === b.maxX && a.minY === b.minY && a.maxY === b.maxY;
}

function resolveFacilityHighlightTiles(rt: BuildRuntime): readonly number[] {
  const toolSpec = resolveFacilityPlaceToolSpec(rt.activeTool);
  const bounds = rt.facilityHighlightViewport;
  if (!toolSpec || !bounds) return [];
  const spec = getFacilitySpec(
    toolSpec.kind,
    toolSpec.subtype,
    toolSpec.level,
    rt.session.getConfig(),
  );
  if (!spec) return [];
  const key = [
    rt.activeTool,
    rt.session.getVersion(),
    bounds.minX,
    bounds.maxX,
    bounds.minY,
    bounds.maxY,
  ].join(':');
  if (rt.cachedHighlightKey === key) return rt.cachedHighlightTiles;
  rt.cachedHighlightKey = key;
  rt.cachedHighlightTiles = collectValidFacilityTerrainTiles(
    rt.session.getState(),
    rt.session.getTerrainView(),
    spec,
    bounds,
    rt.session.getConfig(),
  );
  return rt.cachedHighlightTiles;
}

function buildStateSnapshot(rt: BuildRuntime, nowMs: number): ReadonlyBuildStateSnapshot {
  const catalog = getCachedCatalog(rt, nowMs);
  return {
    version: rt.version,
    mode: rt.mode,
    selectedCategory: rt.selectedCategory,
    activeTool: rt.activeTool,
    activeToolName: rt.activeTool
      ? getBuildToolDisplayName(rt.activeTool, rt.highwayElevated)
      : null,
    highwayElevated: rt.highwayElevated,
    interchangeTemplate: rt.interchangeTemplate,
    zoneDensityCap: rt.zoneDensityCap,
    isDrawingStroke: rt.isDrawingStroke,
    waypoints: rt.waypoints.map((pt) => ({ ...pt })),
    handles: buildHandles(rt),
    roadPreview: rt.roadPreview,
    zoneBrushRect: rt.zoneBrushRect ? { ...rt.zoneBrushRect } : null,
    zonePreview: rt.zonePreview,
    facilityPlaceAnchor: rt.facilityPlaceAnchor ? { ...rt.facilityPlaceAnchor } : null,
    facilityPlacePreview: rt.facilityPlacePreview,
    facilityBrushRect: rt.facilityBrushRect ? { ...rt.facilityBrushRect } : null,
    facilityBrushPreview: rt.facilityBrushPreview,
    facilityDemolishPreview: rt.facilityDemolishPreview,
    facilityValidHighlightTiles: resolveFacilityHighlightTiles(rt),
    activeDataView: rt.session.getDataViewState(),
    clearForestRect: rt.clearForestRect ? { ...rt.clearForestRect } : null,
    clearForestPreview: rt.clearForestPreview,
    demolishRect: rt.demolishRect ? { ...rt.demolishRect } : null,
    demolishPreview: rt.demolishPreview,
    zoneDemolishPreview: rt.zoneDemolishPreview,
    categories: catalog.categories,
    catalogItems: catalog.items,
    catalogByCategory: catalog.itemsByCategory,
    hasAnyNewTag: catalog.hasAnyNew,
    activeUndo: buildActiveUndoInfo(rt, nowMs),
  };
}

function notifyBuildChange(rt: BuildRuntime, nowMs?: number): void {
  rt.version += 1;
  if (rt.listeners.size === 0) return;
  const snap = buildStateSnapshot(rt, nowMs ?? rt.nowMs());
  for (const listener of rt.listeners) {
    listener(snap);
  }
}

function recomputeRoadPreview(rt: BuildRuntime): RoadPlanPreview | null {
  if (!isRoadTool(rt.activeTool) || rt.waypoints.length === 0) {
    rt.roadPreview = null;
    return null;
  }
  const preview = previewRoadPlan(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      grade: rt.activeTool,
      elevated: rt.activeTool === 'highway' && rt.highwayElevated,
      waypoints: rt.waypoints,
      intersectionOverrides: rt.previewIntersectionOverrides,
      interchangeTemplate: rt.interchangeTemplate,
    },
    rt.session.getConfig(),
  );
  rt.roadPreview = preview;
  return preview;
}

function recomputeZonePreview(rt: BuildRuntime): ZoneBrushPreview | null {
  if (!isZoneBuildTool(rt.activeTool) || !rt.zoneBrushRect) {
    rt.zonePreview = null;
    return null;
  }
  const zone = toolToBrushZoneType(rt.activeTool);
  const preview = previewZoneBrush(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      zone,
      densityCap: zone === 'agricultural' ? 'low' : rt.zoneDensityCap,
      rect: rt.zoneBrushRect,
    },
    rt.session.getConfig(),
  );
  rt.zonePreview = preview;
  return preview;
}

function recomputeClearForestPreview(rt: BuildRuntime): ClearForestPreview | null {
  if (rt.activeTool !== 'clear_forest' || !rt.clearForestRect) {
    rt.clearForestPreview = null;
    return null;
  }
  const preview = previewClearForest(
    rt.session.getState(),
    rt.session.getTerrainView(),
    rt.clearForestRect,
    rt.session.getConfig(),
  );
  rt.clearForestPreview = preview;
  return preview;
}

function recomputeFacilityPlacePreview(rt: BuildRuntime): PlaceFacilityPreview | null {
  const toolSpec = resolveFacilityPlaceToolSpec(rt.activeTool);
  if (!toolSpec || !rt.facilityPlaceAnchor) {
    rt.facilityPlacePreview = null;
    return null;
  }
  const preview = previewPlaceFacility(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      kind: toolSpec.kind,
      subtype: toolSpec.subtype,
      level: toolSpec.level,
      anchorX: rt.facilityPlaceAnchor.x,
      anchorY: rt.facilityPlaceAnchor.y,
      cityClimate: rt.session.getClimate(),
    },
    rt.session.getConfig(),
  );
  rt.facilityPlacePreview = preview;
  return preview;
}

function recomputeFacilityBrushPreview(rt: BuildRuntime): FacilityBrushPreview | null {
  if (!isFacilityBrushTool(rt.activeTool) || !rt.facilityBrushRect) {
    rt.facilityBrushPreview = null;
    return null;
  }
  const preview = previewFacilityBrush(
    rt.session.getState(),
    rt.session.getTerrainView(),
    {
      kind: toolToFacilityBrushKind(rt.activeTool),
      rect: rt.facilityBrushRect,
    },
    rt.session.getConfig(),
  );
  rt.facilityBrushPreview = preview;
  return preview;
}

function pushLineTiles(out: number[], x0: number, y0: number, x1: number, y1: number): void {
  const steps = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
  if (steps === 0) {
    const idx = tileIndexOf(x1, y1, SIM_MAP_SIZE);
    if (out[out.length - 1] !== idx) out.push(idx);
    return;
  }
  for (let i = 1; i <= steps; i += 1) {
    const x = Math.round(x0 + ((x1 - x0) * i) / steps);
    const y = Math.round(y0 + ((y1 - y0) * i) / steps);
    const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
    if (out[out.length - 1] !== idx) out.push(idx);
  }
}

function hasRoadAtTile(state: CitySimState, tileIdx: number): boolean {
  return (state.groundRoadGrid[tileIdx] ?? 0) > 0 || (state.elevatedRoadGrid[tileIdx] ?? 0) > 0;
}

function isSingleTileZoneInput(zoneInput: ZoneOrBuildingDemolishInput): boolean {
  if (zoneInput.tileIndex !== undefined) return true;
  return Boolean(
    zoneInput.rect &&
    zoneInput.rect.x0 === zoneInput.rect.x1 &&
    zoneInput.rect.y0 === zoneInput.rect.y1,
  );
}

function trySelectSingleFacilityDemolish(
  rt: BuildRuntime,
  basePreview: DemolishPreview,
  zoneInput: ZoneOrBuildingDemolishInput,
  zonePreview: ZoneOrBuildingDemolishPreview,
): DemolishPreview | null {
  if (basePreview.roadSegmentIds.length > 0 || basePreview.facilityIds.length !== 1) return null;
  if (!isSingleTileZoneInput(zoneInput) && zonePreview.valid) return null;
  const facId = basePreview.facilityIds[0];
  if (facId === undefined) return null;
  const facPrev = previewFacilityDemolish(rt.session.getState(), facId, rt.session.getConfig());
  if (!facPrev.valid) return null;
  rt.facilityDemolishPreview = facPrev;
  rt.zoneDemolishPreview = null;
  rt.demolishPreview = wrapFacilityDemolishAsDemolishPreview(facPrev);
  return rt.demolishPreview;
}

function refreshDemolishSelectionPreviews(
  rt: BuildRuntime,
  selection: DemolishSelectionInput,
  zoneInput: ZoneOrBuildingDemolishInput,
): DemolishPreview {
  const state = rt.session.getState();
  const config = rt.session.getConfig();
  const basePreview = previewDemolish(state, selection, config);
  const zonePreview = previewZoneOrBuildingDemolish(state, zoneInput, config);

  rt.facilityDemolishPreview = null;
  rt.zoneDemolishPreview = zonePreview.valid ? zonePreview : null;

  const singleFac = trySelectSingleFacilityDemolish(rt, basePreview, zoneInput, zonePreview);
  if (singleFac) return singleFac;

  const hasRoadOrFac = basePreview.roadSegmentIds.length > 0 || basePreview.facilityIds.length > 0;
  rt.demolishPreview =
    !hasRoadOrFac && zonePreview.valid
      ? wrapZoneDemolishAsDemolishPreview(zonePreview)
      : basePreview;
  return rt.demolishPreview;
}

function beginDemolishStroke(rt: BuildRuntime, x: number, y: number): void {
  const state = rt.session.getState();
  const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
  const hasBldOrFac = (state.buildingGrid[idx] ?? 0) > 0 || (state.facilityGrid[idx] ?? 0) > 0;
  rt.isDrawingStroke = true;
  rt.demolishDragMode = hasRoadAtTile(state, idx) && !hasBldOrFac ? 'path' : 'box';
  rt.demolishDragTiles = [idx];
  rt.demolishRect = { x0: x, y0: y, x1: x, y1: y };
  refreshDemolishSelectionPreviews(rt, { tiles: [idx] }, { tileIndex: idx });
  notifyBuildChange(rt);
}

function beginToolStroke(rt: BuildRuntime, tileX: number, tileY: number): void {
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  if (isRoadTool(rt.activeTool)) {
    rt.isDrawingStroke = true;
    rt.waypoints = [{ x, y }];
    rt.previewIntersectionOverrides = {};
    recomputeRoadPreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (isZoneBuildTool(rt.activeTool)) {
    rt.isDrawingStroke = true;
    rt.zoneBrushRect = { x0: x, y0: y, x1: x, y1: y };
    recomputeZonePreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (isFacilityPlaceTool(rt.activeTool)) {
    rt.isDrawingStroke = true;
    rt.facilityPlaceAnchor = { x, y };
    recomputeFacilityPlacePreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (isFacilityBrushTool(rt.activeTool)) {
    rt.isDrawingStroke = true;
    rt.facilityBrushRect = { x0: x, y0: y, x1: x, y1: y };
    recomputeFacilityBrushPreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (rt.activeTool === 'clear_forest') {
    rt.isDrawingStroke = true;
    rt.clearForestRect = { x0: x, y0: y, x1: x, y1: y };
    recomputeClearForestPreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (rt.activeTool === 'demolish') {
    beginDemolishStroke(rt, x, y);
  }
}

function updateRoadStroke(rt: BuildRuntime, x: number, y: number): void {
  const anchor = rt.waypoints[0];
  if (!anchor) return;
  const snapped = snapToEightDirections(anchor.x, anchor.y, x, y, SIM_MAP_SIZE);
  const nextEndX = snapped.endX;
  const nextEndY = snapped.endY;
  const isSingle = nextEndX === anchor.x && nextEndY === anchor.y;
  const curLast = rt.waypoints[rt.waypoints.length - 1];
  if (
    curLast?.x === nextEndX &&
    curLast.y === nextEndY &&
    rt.waypoints.length === (isSingle ? 1 : 2)
  ) {
    return;
  }
  rt.waypoints = isSingle ? [anchor] : [anchor, { x: nextEndX, y: nextEndY }];
  recomputeRoadPreview(rt);
  notifyBuildChange(rt);
}

function updateDemolishStroke(rt: BuildRuntime, x: number, y: number): void {
  const targetIdx = tileIndexOf(x, y, SIM_MAP_SIZE);
  const prevTile = rt.demolishDragTiles[rt.demolishDragTiles.length - 1];
  if (prevTile === targetIdx && rt.demolishRect?.x1 === x && rt.demolishRect.y1 === y) {
    return;
  }
  const prevX = prevTile !== undefined ? tileXOf(prevTile, SIM_MAP_SIZE) : x;
  const prevY = prevTile !== undefined ? tileYOf(prevTile, SIM_MAP_SIZE) : y;
  pushLineTiles(rt.demolishDragTiles, prevX, prevY, x, y);

  const startRect = rt.demolishRect ?? { x0: x, y0: y, x1: x, y1: y };
  rt.demolishRect = { x0: startRect.x0, y0: startRect.y0, x1: x, y1: y };

  if (rt.demolishDragMode === 'path') {
    rt.zoneDemolishPreview = null;
    rt.demolishPreview = previewDemolish(
      rt.session.getState(),
      { tiles: rt.demolishDragTiles },
      rt.session.getConfig(),
    );
  } else {
    refreshDemolishSelectionPreviews(rt, { rect: rt.demolishRect }, { rect: rt.demolishRect });
  }
  notifyBuildChange(rt);
}

function updateZoneBrushStroke(rt: BuildRuntime, x: number, y: number): void {
  if (!rt.zoneBrushRect) return;
  if (rt.zoneBrushRect.x1 === x && rt.zoneBrushRect.y1 === y) return;
  rt.zoneBrushRect = { x0: rt.zoneBrushRect.x0, y0: rt.zoneBrushRect.y0, x1: x, y1: y };
  recomputeZonePreview(rt);
  notifyBuildChange(rt);
}

function updateClearForestStroke(rt: BuildRuntime, x: number, y: number): void {
  if (!rt.clearForestRect) return;
  if (rt.clearForestRect.x1 === x && rt.clearForestRect.y1 === y) return;
  rt.clearForestRect = { x0: rt.clearForestRect.x0, y0: rt.clearForestRect.y0, x1: x, y1: y };
  recomputeClearForestPreview(rt);
  notifyBuildChange(rt);
}

function updateFacilityPlaceStroke(rt: BuildRuntime, x: number, y: number): void {
  if (rt.facilityPlaceAnchor?.x === x && rt.facilityPlaceAnchor.y === y) return;
  rt.facilityPlaceAnchor = { x, y };
  recomputeFacilityPlacePreview(rt);
  notifyBuildChange(rt);
}

function updateFacilityBrushStroke(rt: BuildRuntime, x: number, y: number): void {
  if (!rt.facilityBrushRect) return;
  if (rt.facilityBrushRect.x1 === x && rt.facilityBrushRect.y1 === y) return;
  rt.facilityBrushRect = { x0: rt.facilityBrushRect.x0, y0: rt.facilityBrushRect.y0, x1: x, y1: y };
  recomputeFacilityBrushPreview(rt);
  notifyBuildChange(rt);
}

function updateToolStroke(rt: BuildRuntime, tileX: number, tileY: number): void {
  if (!rt.isDrawingStroke) return;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  if (isRoadTool(rt.activeTool)) {
    updateRoadStroke(rt, x, y);
  } else if (isZoneBuildTool(rt.activeTool)) {
    updateZoneBrushStroke(rt, x, y);
  } else if (isFacilityPlaceTool(rt.activeTool)) {
    updateFacilityPlaceStroke(rt, x, y);
  } else if (isFacilityBrushTool(rt.activeTool)) {
    updateFacilityBrushStroke(rt, x, y);
  } else if (rt.activeTool === 'clear_forest') {
    updateClearForestStroke(rt, x, y);
  } else if (rt.activeTool === 'demolish') {
    updateDemolishStroke(rt, x, y);
  }
}

function resolveHandleTargetPoint(
  waypoints: readonly GridPoint[],
  handleIdx: number,
  x: number,
  y: number,
): GridPoint {
  const lastIdx = waypoints.length - 1;
  if (waypoints.length === 1) return { x, y };
  if (handleIdx === 0) {
    const anchor = waypoints[1];
    if (!anchor) return { x, y };
    const snapped = snapToEightDirections(anchor.x, anchor.y, x, y, SIM_MAP_SIZE);
    return { x: snapped.endX, y: snapped.endY };
  }
  if (handleIdx === lastIdx) {
    const anchor = waypoints[lastIdx - 1];
    if (!anchor) return { x, y };
    const snapped = snapToEightDirections(anchor.x, anchor.y, x, y, SIM_MAP_SIZE);
    return { x: snapped.endX, y: snapped.endY };
  }
  return { x, y };
}

function applyDragHandle(
  rt: BuildRuntime,
  handleIdx: number,
  tileX: number,
  tileY: number,
): RoadPlanPreview | null {
  if (!isRoadTool(rt.activeTool) || rt.waypoints.length === 0) return null;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  const lastIdx = rt.waypoints.length - 1;
  if (handleIdx < 0 || handleIdx > lastIdx) return rt.roadPreview;

  const target = resolveHandleTargetPoint(rt.waypoints, handleIdx, x, y);
  const current = rt.waypoints[handleIdx];
  if (current?.x === target.x && current.y === target.y) {
    return rt.roadPreview;
  }
  const nextWaypoints = rt.waypoints.map((pt) => ({ ...pt }));
  nextWaypoints[handleIdx] = target;

  rt.waypoints = nextWaypoints;
  const preview = recomputeRoadPreview(rt);
  notifyBuildChange(rt);
  return preview;
}

function appendEndpointSegment(
  rt: BuildRuntime,
  endpoint: 'start' | 'end',
  tileX: number,
  tileY: number,
): RoadPlanPreview | null {
  if (!isRoadTool(rt.activeTool) || rt.waypoints.length === 0) return null;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  const anchor = endpoint === 'start' ? rt.waypoints[0] : rt.waypoints[rt.waypoints.length - 1];
  if (!anchor) return null;

  const snapped = snapToEightDirections(anchor.x, anchor.y, x, y, SIM_MAP_SIZE);
  if (snapped.endX === anchor.x && snapped.endY === anchor.y) return rt.roadPreview;

  const nextPt: GridPoint = { x: snapped.endX, y: snapped.endY };
  rt.waypoints = endpoint === 'start' ? [nextPt, ...rt.waypoints] : [...rt.waypoints, nextPt];
  rt.isDrawingStroke = false;
  const preview = recomputeRoadPreview(rt);
  notifyBuildChange(rt);
  return preview;
}

function togglePreviewIntersection(rt: BuildRuntime, tileIndex: number): IntersectionKind | null {
  const preview = rt.roadPreview;
  if (!preview) return null;
  const canonical = preview.intersectionMergeMap[tileIndex] ?? tileIndex;
  const item = preview.intersections.find(
    (inter) => inter.tileIndex === canonical || inter.mergedTiles.includes(tileIndex),
  );
  if (!item) return null;
  const nextKind: IntersectionKind = item.kind === 'signal' ? 'roundabout' : 'signal';
  rt.previewIntersectionOverrides[item.tileIndex] = nextKind;
  recomputeRoadPreview(rt);
  notifyBuildChange(rt);
  return nextKind;
}

function collectRoadPreviewDirtyTiles(state: CitySimState, preview: RoadPlanPreview): number[] {
  const tiles: number[] = [...preview.pathTiles, ...preview.clearedForestTiles];
  for (const r of preview.ramps) {
    if (r.status === 'valid') tiles.push(...collectTilesForRect(r));
  }
  for (const ic of preview.interchanges) {
    if (ic.status === 'valid') tiles.push(...collectTilesForRect(ic));
  }
  for (const bId of preview.expropriatedBuildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

function collectDemolishDirtyTiles(state: CitySimState, preview: DemolishPreview): number[] {
  const tiles: number[] = [];
  for (const roadId of preview.roadSegmentIds) {
    const seg = getRoadSegment(state, roadId);
    if (seg) tiles.push(...seg.tiles);
  }
  for (const facId of preview.facilityIds) {
    const fac = state.facilities.get(facId);
    if (fac) tiles.push(...collectTilesForRect(fac));
  }
  for (const bId of preview.buildingIds) {
    const b = state.buildings.get(bId);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  return tiles;
}

function collectUndoDirtyTiles(state: CitySimState, undo: UndoRecord): number[] {
  const tiles: number[] = [...undo.clearedForestTiles];
  for (const snap of undo.roadSnapshots) {
    const current = getRoadSegment(state, snap.id);
    if (current) tiles.push(...current.tiles);
    if (snap.previous) tiles.push(...snap.previous.tiles);
  }
  for (const snap of undo.facilitySnapshots) {
    const fac = state.facilities.get(snap.id);
    if (fac) tiles.push(...collectTilesForRect(fac));
  }
  for (const snap of undo.buildingSnapshots) {
    const b = state.buildings.get(snap.id);
    if (b) tiles.push(...collectTilesForRect(b));
  }
  for (const snap of undo.intersectionSnapshots) {
    tiles.push(snap.tileIndex);
  }
  return tiles;
}

function finalizeMutation(
  rt: BuildRuntime,
  dirtyTiles: Iterable<number>,
  nowMs: number,
  options?: { readonly zoneChanged?: boolean; readonly refreshDerived?: boolean },
): void {
  const state = rt.session.getState();
  if (state.roadGraphDirty) {
    rebuildRoadGridAndGraph(state, rt.session.getConfig());
  }
  rt.session.notifyStateMutated(dirtyTiles, nowMs, options);
  notifyBuildChange(rt, nowMs);
}

function executeConfirmRoad(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const preview = recomputeRoadPreview(rt);
  if (!preview) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const dirtyTiles = collectRoadPreviewDirtyTiles(state, preview);
  const result = commitRoadPlan(
    state,
    rt.session.getTerrainView(),
    preview,
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) {
    notifyBuildChange(rt, nowMs);
    return result;
  }
  rt.activeUndo = { kind: 'road', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function executeConfirmZoneBrush(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  if (!isZoneBuildTool(rt.activeTool) || !rt.zoneBrushRect) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const zone = toolToBrushZoneType(rt.activeTool);
  const state = rt.session.getState();
  const result = applyZoneBrush(
    state,
    rt.session.getTerrainView(),
    {
      zone,
      densityCap: zone === 'agricultural' ? 'low' : rt.zoneDensityCap,
      rect: rt.zoneBrushRect,
    },
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) {
    recomputeZonePreview(rt);
    notifyBuildChange(rt, nowMs);
    return mapZoneFailureToActionFailure(result);
  }
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(
    state,
    result.preview.tileIndices,
    result.preview.expropriatedBuildingIds,
  );
  rt.activeUndo = { kind: 'zone', handle: result.undoHandle };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { zoneChanged: true });
  dispatchSyncDelta(rt, result.syncDelta);
  return {
    ok: true,
    batchId: result.undoHandle.batchId,
    kind: 'zone',
    createdConstructionIds: [],
    createdRoadIds: [],
    createdFacilityIds: [],
    preview: result.preview,
    syncDelta: result.syncDelta,
  };
}

function executeConfirmClearForest(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const preview = recomputeClearForestPreview(rt);
  if (!preview) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const result = commitClearForest(
    state,
    rt.session.getTerrainView(),
    preview,
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) {
    notifyBuildChange(rt, nowMs);
    return result;
  }
  rt.activeUndo = { kind: 'road', record: result.undoRecord };
  const dirtyTiles = [...preview.forestTiles];
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function executeConfirmPlaceFacility(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const toolSpec = resolveFacilityPlaceToolSpec(rt.activeTool);
  if (!toolSpec || !rt.facilityPlaceAnchor) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const state = rt.session.getState();
  const result = commitPlaceFacility(
    state,
    rt.session.getTerrainView(),
    {
      kind: toolSpec.kind,
      subtype: toolSpec.subtype,
      level: toolSpec.level,
      anchorX: rt.facilityPlaceAnchor.x,
      anchorY: rt.facilityPlaceAnchor.y,
      cityClimate: rt.session.getClimate(),
    },
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) {
    recomputeFacilityPlacePreview(rt);
    notifyBuildChange(rt, nowMs);
    return mapFacilityFailureToActionFailure(result);
  }
  const dirtyTiles = collectFacilityPlaceDirtyTiles(state, result.preview);
  rt.activeUndo = { kind: 'facility', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta));
  return {
    ok: true,
    batchId: result.undoRecord.batchId,
    kind: 'facility_place',
    createdConstructionIds: [result.constructionId],
    createdRoadIds: [],
    createdFacilityIds: [result.facilityId],
    preview: result.preview,
    syncDelta: result.syncDelta,
  };
}

function executeConfirmFacilityBrush(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  if (!isFacilityBrushTool(rt.activeTool) || !rt.facilityBrushRect) {
    return { ok: false, errorCode: 'INVALID_PLAN' };
  }
  const state = rt.session.getState();
  const result = commitFacilityBrush(
    state,
    rt.session.getTerrainView(),
    {
      kind: toolToFacilityBrushKind(rt.activeTool),
      rect: rt.facilityBrushRect,
    },
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) {
    recomputeFacilityBrushPreview(rt);
    notifyBuildChange(rt, nowMs);
    return mapFacilityFailureToActionFailure(result);
  }
  const dirtyTiles = collectFacilityBrushDirtyTiles(state, result.preview);
  rt.activeUndo = { kind: 'facility', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta));
  return {
    ok: true,
    batchId: result.undoRecord.batchId,
    kind: 'facility_brush',
    createdConstructionIds: result.constructionIds,
    createdRoadIds: [],
    createdFacilityIds: result.facilityIds,
    preview: result.preview,
    syncDelta: result.syncDelta,
  };
}

function buildZoneDemolishInputFromDraft(rt: BuildRuntime): ZoneOrBuildingDemolishInput | null {
  if (rt.demolishRect) return { rect: rt.demolishRect };
  const firstTile = rt.demolishDragTiles[0];
  if (firstTile !== undefined) return { tileIndex: firstTile };
  const firstBld = rt.zoneDemolishPreview?.buildingIds[0];
  if (firstBld !== undefined) return { buildingId: firstBld };
  return null;
}

function executePureZoneDemolish(
  rt: BuildRuntime,
  zonePreview: ZoneOrBuildingDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const input = buildZoneDemolishInputFromDraft(rt);
  if (!input) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(
    state,
    zonePreview.zoneTiles,
    zonePreview.buildingIds,
  );
  const result = applyZoneOrBuildingDemolish(state, input, nowMs, rt.session.getConfig());
  if (!result.ok) return mapZoneFailureToActionFailure(result);
  rt.activeUndo = { kind: 'zone_demolish', handle: result.undoHandle };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return {
    ok: true,
    batchId: result.batchId,
    kind: 'zone_demolish',
    createdConstructionIds: result.undoHandle.createdConstructionIds,
    createdRoadIds: [],
    createdFacilityIds: [],
    buildingIds: result.buildingIds,
    zoneTiles: result.zoneTiles,
    syncDelta: result.syncDelta,
  };
}

function executeMixedDemolish(
  rt: BuildRuntime,
  preview: DemolishPreview,
  zonePreview: ZoneOrBuildingDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const input = buildZoneDemolishInputFromDraft(rt);
  if (!input) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const roadOnlyPreview: DemolishPreview = { ...preview, buildingIds: [] };
  const dirtyTiles = [
    ...collectDemolishDirtyTiles(state, roadOnlyPreview),
    ...collectZoneAndBuildingDirtyTiles(state, zonePreview.zoneTiles, zonePreview.buildingIds),
  ];
  const roadRes = commitDemolish(state, roadOnlyPreview, nowMs, rt.session.getConfig());
  if (!roadRes.ok) return roadRes;
  const zoneRes = applyZoneOrBuildingDemolish(state, input, nowMs, rt.session.getConfig());
  if (!zoneRes.ok) {
    undoLastAction(state, roadRes.undoRecord, nowMs);
    return mapZoneFailureToActionFailure(zoneRes);
  }
  rt.activeUndo = {
    kind: 'mixed_demolish',
    roadRecord: roadRes.undoRecord,
    zoneHandle: zoneRes.undoHandle,
  };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncBatch(rt, mergeDemolishSyncBatchInput(roadRes.syncDelta, zoneRes.syncDelta));
  return roadRes;
}

function executeStandardDemolish(
  rt: BuildRuntime,
  preview: DemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const state = rt.session.getState();
  const dirtyTiles = collectDemolishDirtyTiles(state, preview);
  const result = commitDemolish(state, preview, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  rt.activeUndo = { kind: 'road', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function hasRoadOrFacilityTarget(preview: DemolishPreview | null): boolean {
  if (!preview) return false;
  return preview.roadSegmentIds.length > 0 || preview.facilityIds.length > 0;
}

function executeSingleFacilityDemolish(
  rt: BuildRuntime,
  facPreview: FacilityDemolishPreview,
  nowMs: number,
): BuildConfirmResult {
  const fac = facPreview.facility;
  if (!facPreview.valid || !fac) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const dirtyTiles = collectTilesForRect(fac);
  const result = commitFacilityDemolish(state, fac.id, nowMs, rt.session.getConfig());
  if (!result.ok) return mapFacilityFailureToActionFailure(result);
  rt.activeUndo = { kind: 'facility', record: result.undoRecord };
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(rt, facilitySyncDeltaToBatchInput(result.syncDelta));
  return {
    ok: true,
    batchId: result.undoRecord.batchId,
    kind: 'facility_demolish',
    createdConstructionIds: [result.constructionId],
    createdRoadIds: [],
    createdFacilityIds: [],
    facilityId: result.facilityId,
    syncDelta: result.syncDelta,
  };
}

function executeNonFacilityDemolish(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const preview = rt.demolishPreview;
  const zonePreview = rt.zoneDemolishPreview;
  if (!hasRoadOrFacilityTarget(preview)) {
    return zonePreview?.valid
      ? executePureZoneDemolish(rt, zonePreview, nowMs)
      : { ok: false, errorCode: 'INVALID_PLAN' };
  }
  if (!preview?.valid) return { ok: false, errorCode: 'INVALID_PLAN' };
  if (zonePreview?.valid && zonePreview.zoneTiles.length > 0) {
    return executeMixedDemolish(rt, preview, zonePreview, nowMs);
  }
  return executeStandardDemolish(rt, preview, nowMs);
}

function executeConfirmDemolish(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  const facPreview = rt.facilityDemolishPreview;
  if (facPreview?.valid && facPreview.facility) {
    return executeSingleFacilityDemolish(rt, facPreview, nowMs);
  }
  return executeNonFacilityDemolish(rt, nowMs);
}

function executeUndoRoadEntry(
  rt: BuildRuntime,
  record: UndoRecord,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectUndoDirtyTiles(state, record);
  const result = undoLastAction(state, record, nowMs);
  if (!result.ok) {
    if (result.errorCode === 'UNDO_EXPIRED') {
      rt.activeUndo = null;
      notifyBuildChange(rt, nowMs);
    }
    return result;
  }
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta, { flushImmediately: true });
  return result;
}

function executeUndoZoneEntry(
  rt: BuildRuntime,
  handle: ZoneUndoHandle,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const affectedBuildingIds = new Set<number>(handle.buildingSnapshots.map((snap) => snap.id));
  for (const snap of handle.tileSnapshots) {
    const bId = state.buildingGrid[snap.tileIndex] ?? 0;
    if (bId > 0) affectedBuildingIds.add(bId);
  }
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(
    state,
    handle.tileSnapshots.map((snap) => snap.tileIndex),
    affectedBuildingIds,
  );
  const result = undoZoneAction(state, handle, nowMs);
  if (!result.ok) {
    if (result.errorCode === 'UNDO_EXPIRED') {
      rt.activeUndo = null;
      notifyBuildChange(rt, nowMs);
    }
    return mapZoneFailureToActionFailure(result);
  }
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs, { zoneChanged: true });
  dispatchSyncDelta(rt, result.syncDelta, { flushImmediately: true });
  return { ok: true, kind: 'zone', refunded: result.refunded, syncDelta: result.syncDelta };
}

function executeUndoZoneDemolishEntry(
  rt: BuildRuntime,
  handle: ZoneDemolishUndoHandle,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectZoneAndBuildingDirtyTiles(
    state,
    handle.zoneTiles,
    handle.buildingSnapshots.map((snap) => snap.id),
  );
  const result = undoZoneOrBuildingDemolish(state, handle, nowMs);
  if (!result.ok) {
    if (result.errorCode === 'UNDO_EXPIRED') {
      rt.activeUndo = null;
      notifyBuildChange(rt, nowMs);
    }
    return mapZoneFailureToActionFailure(result);
  }
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta, { flushImmediately: true });
  return { ok: true, kind: 'zone_demolish', refunded: 0, syncDelta: result.syncDelta };
}

function executeUndoMixedEntry(
  rt: BuildRuntime,
  entry: Extract<StoredUndoEntry, { kind: 'mixed_demolish' }>,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = [
    ...collectUndoDirtyTiles(state, entry.roadRecord),
    ...collectZoneAndBuildingDirtyTiles(
      state,
      entry.zoneHandle.zoneTiles,
      entry.zoneHandle.buildingSnapshots.map((snap) => snap.id),
    ),
  ];
  const zoneRes = undoZoneOrBuildingDemolish(state, entry.zoneHandle, nowMs);
  if (!zoneRes.ok) {
    if (zoneRes.errorCode === 'UNDO_EXPIRED') {
      rt.activeUndo = null;
      notifyBuildChange(rt, nowMs);
    }
    return mapZoneFailureToActionFailure(zoneRes);
  }
  const roadRes = undoLastAction(state, entry.roadRecord, nowMs);
  if (!roadRes.ok) {
    rt.activeUndo = null;
    finalizeMutation(rt, dirtyTiles, nowMs);
    dispatchSyncDelta(rt, zoneRes.syncDelta, { flushImmediately: true });
    return roadRes;
  }
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncBatch(
    rt,
    mergeDemolishSyncBatchInput(roadRes.syncDelta, zoneRes.syncDelta, { flushImmediately: true }),
  );
  return { ok: true, kind: 'mixed_demolish', refunded: 0, syncDelta: zoneRes.syncDelta };
}

function executeUndoFacilityEntry(
  rt: BuildRuntime,
  record: FacilityUndoRecord,
  nowMs: number,
): BuildUndoResult {
  const state = rt.session.getState();
  const dirtyTiles = collectFacilityUndoDirtyTiles(state, record);
  const result = undoFacilityAction(state, record, nowMs);
  if (!result.ok) {
    if (result.errorCode === 'UNDO_EXPIRED') {
      rt.activeUndo = null;
      notifyBuildChange(rt, nowMs);
    }
    return mapFacilityFailureToActionFailure(result);
  }
  rt.activeUndo = null;
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(
    rt,
    facilitySyncDeltaToBatchInput(result.syncDelta, { flushImmediately: true }),
  );
  return { ok: true, kind: 'facility', refunded: result.refunded, syncDelta: result.syncDelta };
}

function executeUndoLast(rt: BuildRuntime, nowMs: number): BuildUndoResult {
  const entry = rt.activeUndo;
  if (!entry) return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  if (entry.kind === 'road') return executeUndoRoadEntry(rt, entry.record, nowMs);
  if (entry.kind === 'zone') return executeUndoZoneEntry(rt, entry.handle, nowMs);
  if (entry.kind === 'zone_demolish') {
    return executeUndoZoneDemolishEntry(rt, entry.handle, nowMs);
  }
  if (entry.kind === 'facility') {
    return executeUndoFacilityEntry(rt, entry.record, nowMs);
  }
  return executeUndoMixedEntry(rt, entry, nowMs);
}

function isFacilityActionConstruction(state: CitySimState, constructionId: number): boolean {
  const c = state.constructions.get(constructionId);
  if (!c) return false;
  if (
    state.pendingFacilityUpgrades.has(constructionId) ||
    state.facilityConstructionForestMeta.has(constructionId)
  ) {
    return true;
  }
  const fac = state.facilities.get(c.objectId);
  return Boolean(
    fac &&
    !(
      fac.kind === 'transport_facility' &&
      (fac.subtype === 'ramp' || fac.subtype === 'interchange')
    ),
  );
}

function executeCancelFacilityConstruction(
  rt: BuildRuntime,
  constructionId: number,
  nowMs: number,
  dirtyTiles: number[],
): CancelConstructionResult {
  const result = cancelFacilityConstruction(
    rt.session.getState(),
    constructionId,
    nowMs,
    rt.session.getConfig(),
  );
  if (!result.ok) return mapFacilityFailureToActionFailure(result);
  if (
    rt.activeUndo?.kind === 'facility' &&
    rt.activeUndo.record.createdConstructionIds.includes(constructionId)
  ) {
    rt.activeUndo = null;
  }
  finalizeMutation(rt, dirtyTiles, nowMs, { refreshDerived: true });
  dispatchSyncBatch(
    rt,
    facilitySyncDeltaToBatchInput(result.syncDelta, { flushImmediately: true }),
  );
  return {
    ok: true,
    constructionId: result.constructionId,
    objectId: result.objectId,
    refunded: result.refunded,
    fullRefund: result.fullRefund,
    syncDelta: {
      moneyDelta: result.syncDelta.moneyDelta,
      expenseReported: result.syncDelta.expenseReported,
      roadsUpsert: [],
      roadsRemove: [],
      objectsUpsert: result.syncDelta.objectsUpsert,
      objectsRemove: result.syncDelta.objectsRemove,
      buildingsUpsert: result.syncDelta.buildingsUpsert,
      buildingsRemove: result.syncDelta.buildingsRemove,
      constructionsUpsert: result.syncDelta.constructionsUpsert,
      cancelledConstructionIds: result.syncDelta.cancelledConstructionIds,
      clearedForestTiles: result.syncDelta.clearedForestTiles,
      ...(result.syncDelta.rolledBackForestTiles !== undefined
        ? { rolledBackForestTiles: result.syncDelta.rolledBackForestTiles }
        : {}),
    },
  };
}

function collectCancelConstructionDirtyTiles(
  state: CitySimState,
  constructionId: number,
): number[] {
  const targetC = state.constructions.get(constructionId);
  if (!targetC) return [];
  const dirtyTiles: number[] = [];
  const road = getRoadSegment(state, targetC.objectId);
  if (road) dirtyTiles.push(...road.tiles);
  const fac = state.facilities.get(targetC.objectId);
  if (fac) dirtyTiles.push(...collectTilesForRect(fac));
  const clearTiles = state.clearForestConstructionTiles.get(constructionId);
  if (clearTiles) dirtyTiles.push(...clearTiles);
  const facForestMeta = state.facilityConstructionForestMeta.get(constructionId);
  if (facForestMeta) dirtyTiles.push(...facForestMeta.clearedTiles);
  const pendingUpgrade = state.pendingFacilityUpgrades.get(constructionId);
  if (pendingUpgrade) {
    dirtyTiles.push(
      ...collectTilesForRect({
        anchorX: pendingUpgrade.fromAnchorX,
        anchorY: pendingUpgrade.fromAnchorY,
        width: pendingUpgrade.fromWidth,
        depth: pendingUpgrade.fromDepth,
      }),
      ...collectTilesForRect({
        anchorX: pendingUpgrade.toAnchorX,
        anchorY: pendingUpgrade.toAnchorY,
        width: pendingUpgrade.toWidth,
        depth: pendingUpgrade.toDepth,
      }),
    );
  }
  return dirtyTiles;
}

function executeCancelConstruction(
  rt: BuildRuntime,
  constructionId: number,
  nowMs: number,
): CancelConstructionResult {
  const state = rt.session.getState();
  const dirtyTiles = collectCancelConstructionDirtyTiles(state, constructionId);
  if (isFacilityActionConstruction(state, constructionId)) {
    return executeCancelFacilityConstruction(rt, constructionId, nowMs, dirtyTiles);
  }
  const result = cancelConstruction(state, constructionId, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  if (
    rt.activeUndo?.kind === 'road' &&
    rt.activeUndo.record.createdConstructionIds.includes(constructionId)
  ) {
    rt.activeUndo = null;
  }
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta, { flushImmediately: true });
  return result;
}

function resolveConstructionTitle(
  state: CitySimState,
  objectId: number,
  kind: ConstructionKind,
  config: ReturnType<CitySimSession['getConfig']>,
): string {
  const road = getRoadSegment(state, objectId);
  if (road) {
    const baseName =
      road.grade === 'two_lane'
        ? '两车道'
        : road.grade === 'four_lane'
          ? '四车道'
          : road.elevated
            ? '高架高速'
            : '高速公路';
    return kind === 'upgrade' ? `${baseName}换等级` : baseName;
  }
  const fac = state.facilities.get(objectId);
  if (fac) {
    const name = resolveFacilityDisplayName(fac, config);
    return kind === 'upgrade' ? `${name}升级` : name;
  }
  return '施工工地';
}

function findActiveConstructionAtObject(
  state: CitySimState,
  objectId: number,
  nowMs: number,
): SyncConstruction | undefined {
  if (objectId <= 0) return undefined;
  const c = findConstructionByObjectId(state, objectId);
  if (!c || c.kind === 'demolish' || nowMs >= c.finishAt) return undefined;
  return c;
}

function findInspectConstructionAtTile(
  rt: BuildRuntime,
  state: CitySimState,
  tileIndex: number,
  nowMs: number,
): Extract<MapInspectResult, { kind: 'construction' }> | null {
  const candidates = [
    state.facilityGrid[tileIndex] ?? 0,
    state.elevatedRoadGrid[tileIndex] ?? 0,
    state.groundRoadGrid[tileIndex] ?? 0,
    state.buildingGrid[tileIndex] ?? 0,
  ];
  for (const objectId of candidates) {
    const c = findActiveConstructionAtObject(state, objectId, nowMs);
    if (!c) continue;
    const totalMs = Math.max(1, c.finishAt - c.startedAt);
    const remainMs = Math.max(0, c.finishAt - nowMs);
    const canFullUndo = nowMs <= c.undoUntil;
    const estimatedCancelRefund = canFullUndo ? c.paid : mulDivFloor(c.paid, remainMs, totalMs);
    return {
      kind: 'construction',
      tileIndex,
      x: tileXOf(tileIndex, SIM_MAP_SIZE),
      y: tileYOf(tileIndex, SIM_MAP_SIZE),
      constructionId: c.id,
      objectId: c.objectId,
      constructionKind: c.kind,
      title: resolveConstructionTitle(state, c.objectId, c.kind, rt.session.getConfig()),
      progress: Math.min(1, Math.max(0, nowMs - c.startedAt) / totalMs),
      remainingMs: remainMs,
      startedAt: c.startedAt,
      finishAt: c.finishAt,
      undoUntil: c.undoUntil,
      paid: c.paid,
      estimatedCancelRefund,
      canFullUndo,
    };
  }
  return null;
}

function inspectBuildingAtTile(
  rt: BuildRuntime,
  tileIndex: number,
  x: number,
  y: number,
  nowMs: number,
): Extract<MapInspectResult, { kind: 'building' | 'farm' }> | null {
  const state = rt.session.getState();
  const bId = state.buildingGrid[tileIndex] ?? 0;
  if (bId <= 0) return null;
  const snap = rt.session.getRenderSnapshot(nowMs);
  const building = snap.buildings.find((item) => item.id === bId);
  if (!building) return null;
  const tiles = collectTilesForRect(building);
  if (building.type === 'agricultural') {
    return { kind: 'farm', tileIndex, x, y, building, tiles };
  }
  return { kind: 'building', tileIndex, x, y, building, tiles };
}

function inspectRoadAtTile(
  rt: BuildRuntime,
  tileIndex: number,
  x: number,
  y: number,
): Extract<MapInspectResult, { kind: 'road' }> | null {
  const state = rt.session.getState();
  const config = rt.session.getConfig();
  const roadId = (state.elevatedRoadGrid[tileIndex] ?? 0) || (state.groundRoadGrid[tileIndex] ?? 0);
  const road = roadId > 0 ? getRoadSegment(state, roadId) : undefined;
  if (!road) return null;
  const lanes =
    road.grade === 'two_lane'
      ? config.traffic.roadSegments.twoLane.lanes
      : road.grade === 'four_lane'
        ? config.traffic.roadSegments.fourLane.lanes
        : config.traffic.roadSegments.highway.lanes;
  return { kind: 'road', tileIndex, x, y, road, lanes, loadRatioBps: 0 };
}

function inspectEmptyZoneAtTile(
  rt: BuildRuntime,
  tileIndex: number,
  x: number,
  y: number,
): Extract<MapInspectResult, { kind: 'empty_zone' }> | null {
  const state = rt.session.getState();
  if ((state.zoneGrid[tileIndex] ?? 0) === 0) return null;
  const diagnosis = rt.session.diagnoseEmptyZoneTile(tileIndex);
  if (!diagnosis.isEmptyZone) return null;
  const contiguousTiles = collectContiguousEmptyZoneTiles(state, tileIndex);
  return { kind: 'empty_zone', tileIndex, x, y, diagnosis, contiguousTiles };
}

function inspectFacilityAtTile(
  rt: BuildRuntime,
  state: CitySimState,
  tileIndex: number,
  x: number,
  y: number,
): Extract<MapInspectResult, { kind: 'facility' }> | null {
  const facId = state.facilityGrid[tileIndex] ?? 0;
  const fac = facId > 0 ? state.facilities.get(facId) : undefined;
  if (!fac) return null;
  return {
    kind: 'facility',
    tileIndex,
    x,
    y,
    facility: { ...fac },
    detail: rt.session.getFacilityDetail(fac.id),
  };
}

function inspectIntersectionAtTile(
  rt: BuildRuntime,
  tileIndex: number,
  x: number,
  y: number,
): Extract<MapInspectResult, { kind: 'intersection' }> | null {
  const state = rt.session.getState();
  const inter = getIntersectionAtTile(state, tileIndex);
  if (!inter) return null;
  const toggleCost = rt.session.getConfig().money.transportInfra.fourLaneRoad.buildCost;
  return {
    kind: 'intersection',
    tileIndex,
    x,
    y,
    intersection: inter,
    toggleCost,
    canAffordToggle: state.money >= toggleCost,
  };
}

function inspectTileAt(
  rt: BuildRuntime,
  tileIndex: number,
  nowMs: number,
): MapInspectResult | null {
  if (tileIndex < 0 || tileIndex >= SIM_MAP_SIZE * SIM_MAP_SIZE) return null;
  const state = rt.session.getState();
  if (state.roadGraphDirty) rebuildRoadGridAndGraph(state, rt.session.getConfig());
  const x = tileXOf(tileIndex, SIM_MAP_SIZE);
  const y = tileYOf(tileIndex, SIM_MAP_SIZE);

  // 优先级：工地 > 设施 > 楼 > 路口 > 路段 > 空分区格
  return (
    findInspectConstructionAtTile(rt, state, tileIndex, nowMs) ??
    inspectFacilityAtTile(rt, state, tileIndex, x, y) ??
    inspectBuildingAtTile(rt, tileIndex, x, y, nowMs) ??
    inspectIntersectionAtTile(rt, tileIndex, x, y) ??
    inspectRoadAtTile(rt, tileIndex, x, y) ??
    inspectEmptyZoneAtTile(rt, tileIndex, x, y)
  );
}

function checkFacilityToolUnlockRequirement(
  rt: BuildRuntime,
  tool: ActiveBuildTool,
): { readonly locked: false } | { readonly locked: true; readonly requiredLevel: number } {
  const level = rt.session.getState().level;
  const config = rt.session.getConfig();
  const placeSpec = resolveFacilityPlaceToolSpec(tool);
  if (placeSpec) {
    const spec = getFacilitySpec(placeSpec.kind, placeSpec.subtype, placeSpec.level, config);
    if (spec && level < spec.unlockLevel) {
      return { locked: true, requiredLevel: spec.unlockLevel };
    }
    return { locked: false };
  }
  if (isFacilityBrushTool(tool)) {
    const kind = toolToFacilityBrushKind(tool);
    const spec = getFacilitySpec(kind, kind, 1, config);
    if (spec && level < spec.unlockLevel) {
      return { locked: true, requiredLevel: spec.unlockLevel };
    }
  }
  return { locked: false };
}

function checkToolUnlockRequirement(
  rt: BuildRuntime,
  tool: ActiveBuildTool,
): { readonly locked: false } | { readonly locked: true; readonly requiredLevel: number } {
  const level = rt.session.getState().level;
  if (isRoadTool(tool) && !isRoadGradeUnlocked(level, tool)) {
    return { locked: true, requiredLevel: getRoadUnlockLevel(tool) };
  }
  if (isZoneBuildTool(tool)) {
    const zone = toolToBrushZoneType(tool);
    const reqLv = getZoneBrushUnlockLevel(zone, 'low');
    if (level < reqLv) return { locked: true, requiredLevel: reqLv };
    if (level < getZoneBrushUnlockLevel(zone, rt.zoneDensityCap)) {
      rt.zoneDensityCap = 'low';
    }
    return { locked: false };
  }
  return checkFacilityToolUnlockRequirement(rt, tool);
}

function applyAutoViewForSelectedTool(rt: BuildRuntime, tool: ActiveBuildTool): void {
  const autoView = getAutoViewForBuildTool(tool);
  if (autoView) {
    rt.savedDataViewBeforeBuild ??= rt.session.getDataViewState();
    rt.session.setDataViewState(autoView.mode, autoView.serviceSubMode);
    return;
  }
  if (rt.savedDataViewBeforeBuild) {
    const prev = rt.savedDataViewBeforeBuild;
    rt.savedDataViewBeforeBuild = null;
    rt.session.setDataViewState(prev.mode, prev.serviceSubMode);
  }
}

function restoreSavedDataView(rt: BuildRuntime): void {
  if (!rt.savedDataViewBeforeBuild) return;
  const prev = rt.savedDataViewBeforeBuild;
  rt.savedDataViewBeforeBuild = null;
  rt.session.setDataViewState(prev.mode, prev.serviceSubMode);
}

function selectActiveTool(rt: BuildRuntime, tool: ActiveBuildTool): SelectToolResult {
  const check = checkToolUnlockRequirement(rt, tool);
  if (check.locked) {
    return { ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: check.requiredLevel };
  }
  if (tool !== 'demolish') {
    markSeenNewTag(rt.session.getState(), toolToNewTag(tool));
    rt.saveManager?.markDirty();
    rt.syncController?.saveManager?.markDirty();
  }
  clearDraftState(rt);
  rt.activeTool = tool;
  rt.mode = tool === 'demolish' ? 'demolish' : 'build';
  applyAutoViewForSelectedTool(rt, tool);
  notifyBuildChange(rt);
  return { ok: true, tool };
}

function applySetZoneDensityCap(rt: BuildRuntime, density: DensityTier): SetZoneDensityResult {
  const unlockLevel = getZoneBrushUnlockLevel('residential', density);
  if (rt.session.getState().level < unlockLevel) {
    return { ok: false, locked: true, unlockLevel };
  }
  rt.zoneDensityCap = density;
  if (isZoneBuildTool(rt.activeTool) && rt.zoneBrushRect) {
    recomputeZonePreview(rt);
  }
  notifyBuildChange(rt);
  return { ok: true, locked: false, densityCap: density };
}

function executeToggleBuiltIntersection(
  rt: BuildRuntime,
  tileIndex: number,
  nowMs: number,
): ToggleIntersectionResult {
  const state = rt.session.getState();
  const result = toggleIntersectionKind(state, tileIndex, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  finalizeMutation(rt, [result.tileIndex], nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function checkCategoryNewTag(rt: BuildRuntime, category?: BuildCategoryId): boolean {
  const catalog = getCachedCatalog(rt, rt.nowMs());
  if (!category) return catalog.hasAnyNew;
  return catalog.categories.some((c) => c.id === category && c.hasNew);
}

function createBuildToolActions(rt: BuildRuntime) {
  return {
    openTray(category?: BuildCategoryId) {
      clearDraftState(rt);
      rt.activeTool = null;
      rt.mode = 'tray';
      restoreSavedDataView(rt);
      if (category) rt.selectedCategory = category;
      notifyBuildChange(rt);
    },
    closeTray() {
      if (rt.mode !== 'tray') return;
      rt.mode = 'idle';
      notifyBuildChange(rt);
    },
    selectCategory(category: BuildCategoryId) {
      if (rt.selectedCategory === category) return;
      rt.selectedCategory = category;
      notifyBuildChange(rt);
    },
    selectTool: (tool: ActiveBuildTool) => selectActiveTool(rt, tool),
    setZoneDensityCap: (density: DensityTier) => applySetZoneDensityCap(rt, density),
    backFromBuild() {
      clearDraftState(rt);
      restoreSavedDataView(rt);
      if (rt.mode === 'build' || rt.mode === 'demolish') {
        rt.activeTool = null;
        rt.mode = 'tray';
      } else {
        rt.mode = 'idle';
      }
      notifyBuildChange(rt);
    },
    exitBuildMode() {
      clearDraftState(rt);
      restoreSavedDataView(rt);
      rt.activeTool = null;
      rt.mode = 'idle';
      notifyBuildChange(rt);
    },
    markToolSeen(tag: string) {
      const added = markSeenNewTag(rt.session.getState(), tag);
      if (added) {
        rt.saveManager?.markDirty();
        rt.syncController?.saveManager?.markDirty();
        notifyBuildChange(rt);
      }
      return added;
    },
    hasAnyNewTag: () => checkCategoryNewTag(rt),
    categoryHasNewTag: (category: BuildCategoryId) => checkCategoryNewTag(rt, category),
  };
}

function executeSetPublicServiceBudget(
  rt: BuildRuntime,
  group: PublicServiceBudgetGroup,
  tier: PolicyTier,
  nowMs?: number,
): SetPublicServiceBudgetResult {
  const effectiveNow = nowMs ?? rt.nowMs();
  const result = rt.session.setPublicServiceBudget(group, tier, effectiveNow);
  if (!result.changed) return result;
  const budget: BudgetByService = { ...result.budgetByService };
  if (rt.syncController?.recordBudgetByServiceChange) {
    rt.syncController.recordBudgetByServiceChange(budget);
  } else {
    rt.syncController?.enqueueLocalChanges({ budgetByService: budget });
  }
  rt.syncController?.saveManager?.markDirty();
  rt.saveManager?.markDirty();
  notifyBuildChange(rt, effectiveNow);
  return result;
}

function executeConfirmActiveTool(rt: BuildRuntime, nowMs: number): BuildConfirmResult {
  if (isRoadTool(rt.activeTool)) return executeConfirmRoad(rt, nowMs);
  if (isZoneBuildTool(rt.activeTool)) return executeConfirmZoneBrush(rt, nowMs);
  if (isFacilityPlaceTool(rt.activeTool)) return executeConfirmPlaceFacility(rt, nowMs);
  if (isFacilityBrushTool(rt.activeTool)) return executeConfirmFacilityBrush(rt, nowMs);
  if (rt.activeTool === 'clear_forest') return executeConfirmClearForest(rt, nowMs);
  if (rt.activeTool === 'demolish') return executeConfirmDemolish(rt, nowMs);
  return { ok: false, errorCode: 'INVALID_PLAN' };
}

function createBuildStrokeActions(rt: BuildRuntime) {
  const clearDraftAndNotify = () => {
    clearDraftState(rt);
    notifyBuildChange(rt);
  };
  return {
    beginStroke: (tileX: number, tileY: number) => {
      beginToolStroke(rt, tileX, tileY);
    },
    updateStroke: (tileX: number, tileY: number) => {
      updateToolStroke(rt, tileX, tileY);
    },
    endStroke() {
      if (!rt.isDrawingStroke) return;
      rt.isDrawingStroke = false;
      notifyBuildChange(rt);
    },
    cancelActiveStroke: clearDraftAndNotify,
    discardPreview: clearDraftAndNotify,
    dragHandle: (handleIdx: number, tileX: number, tileY: number) =>
      applyDragHandle(rt, handleIdx, tileX, tileY),
    appendSegmentFromEndpoint: (endpoint: 'start' | 'end', tileX: number, tileY: number) =>
      appendEndpointSegment(rt, endpoint, tileX, tileY),
    setHighwayElevated(elevated: boolean) {
      rt.highwayElevated = elevated;
      const preview = recomputeRoadPreview(rt);
      notifyBuildChange(rt);
      return preview;
    },
    setInterchangeTemplate(template: InterchangeTemplateKind) {
      rt.interchangeTemplate = template;
      const preview = recomputeRoadPreview(rt);
      notifyBuildChange(rt);
      return preview;
    },
    togglePreviewIntersectionKind: (tileIndex: number) => togglePreviewIntersection(rt, tileIndex),
    setFacilityPlacementAnchor(tileX: number, tileY: number) {
      if (!isFacilityPlaceTool(rt.activeTool)) return null;
      rt.facilityPlaceAnchor = { x: clampCoord(tileX), y: clampCoord(tileY) };
      const preview = recomputeFacilityPlacePreview(rt);
      notifyBuildChange(rt);
      return preview;
    },
    setFacilityHighlightViewport(bounds: TileViewportBounds | null) {
      if (areTileViewportBoundsEqual(rt.facilityHighlightViewport, bounds)) {
        return resolveFacilityHighlightTiles(rt);
      }
      rt.facilityHighlightViewport = bounds ? { ...bounds } : null;
      const tiles = resolveFacilityHighlightTiles(rt);
      notifyBuildChange(rt);
      return tiles;
    },
    setPublicServiceBudget: (group: PublicServiceBudgetGroup, tier: PolicyTier, nowMs?: number) =>
      executeSetPublicServiceBudget(rt, group, tier, nowMs),
    confirmPreview: (nowMs: number) => executeConfirmActiveTool(rt, nowMs),
  };
}

function createBuildDemolishActions(rt: BuildRuntime) {
  return {
    tapDemolishTile(tileX: number, tileY: number) {
      const idx = tileIndexOf(clampCoord(tileX), clampCoord(tileY), SIM_MAP_SIZE);
      rt.isDrawingStroke = false;
      rt.demolishRect = null;
      rt.demolishDragTiles = [idx];
      const preview = refreshDemolishSelectionPreviews(rt, { tiles: [idx] }, { tileIndex: idx });
      notifyBuildChange(rt);
      return preview;
    },
    selectDemolishRect(rect: TileRectInput) {
      rt.isDrawingStroke = false;
      rt.demolishRect = {
        x0: clampCoord(rect.x0),
        y0: clampCoord(rect.y0),
        x1: clampCoord(rect.x1),
        y1: clampCoord(rect.y1),
      };
      const preview = refreshDemolishSelectionPreviews(
        rt,
        { rect: rt.demolishRect },
        { rect: rt.demolishRect },
      );
      notifyBuildChange(rt);
      return preview;
    },
    selectDemolishTargets(input: DemolishSelectionInput) {
      rt.isDrawingStroke = false;
      rt.demolishRect = input.rect ? { ...input.rect } : null;
      rt.zoneDemolishPreview = null;
      rt.demolishPreview = previewDemolish(rt.session.getState(), input, rt.session.getConfig());
      notifyBuildChange(rt);
      return rt.demolishPreview;
    },
    previewZoneDemolish(input: ZoneOrBuildingDemolishInput) {
      rt.isDrawingStroke = false;
      rt.demolishRect = input.rect ? { ...input.rect } : null;
      rt.demolishDragTiles = input.tileIndex !== undefined ? [input.tileIndex] : [];
      const zonePrev = previewZoneOrBuildingDemolish(
        rt.session.getState(),
        input,
        rt.session.getConfig(),
      );
      rt.zoneDemolishPreview = zonePrev.valid ? zonePrev : null;
      rt.demolishPreview = zonePrev.valid ? wrapZoneDemolishAsDemolishPreview(zonePrev) : null;
      notifyBuildChange(rt);
      return zonePrev;
    },
    confirmDemolish: (nowMs: number) => executeConfirmDemolish(rt, nowMs),
  };
}

function createBuildInspectAndUndoActions(rt: BuildRuntime) {
  return {
    undoLast: (nowMs: number) => executeUndoLast(rt, nowMs),
    cancelConstructionSite: (constructionId: number, nowMs: number) =>
      executeCancelConstruction(rt, constructionId, nowMs),
    getUndoRemainingMs: (nowMs: number) => {
      if (!rt.activeUndo) return 0;
      return Math.max(0, readUndoTiming(rt.activeUndo).undoUntil - nowMs);
    },
    getActiveUndo: (nowMs: number) => buildActiveUndoInfo(rt, nowMs),
    inspectTile: (tileIndex: number, nowMs: number) => inspectTileAt(rt, tileIndex, nowMs),
    toggleBuiltIntersectionKind: (tileIndex: number, nowMs: number) =>
      executeToggleBuiltIntersection(rt, tileIndex, nowMs),
    refreshPreview() {
      recomputeActiveDraftPreview(rt);
      notifyBuildChange(rt);
    },
  };
}

function recomputeActiveDraftPreview(rt: BuildRuntime): void {
  recomputeRoadPreview(rt);
  recomputeZonePreview(rt);
  recomputeFacilityPlacePreview(rt);
  recomputeFacilityBrushPreview(rt);
  recomputeClearForestPreview(rt);
}

/** 创建城市建造、分区刷、清森林、拆除、10 秒撤销与地图检查状态机。 */
export function createBuildController(options: BuildControllerOptions): BuildController {
  const rt: BuildRuntime = {
    session: options.session,
    syncController: options.syncController,
    saveManager: options.saveManager,
    nowMs: options.nowMs ?? (() => Date.now()),
    listeners: new Set(),
    version: 1,
    mode: 'idle',
    selectedCategory: 'roads',
    activeTool: null,
    savedDataViewBeforeBuild: null,
    highwayElevated: false,
    interchangeTemplate: 'trumpet',
    zoneDensityCap: 'low',
    isDrawingStroke: false,
    waypoints: [],
    previewIntersectionOverrides: {},
    roadPreview: null,
    zoneBrushRect: null,
    zonePreview: null,
    facilityPlaceAnchor: null,
    facilityPlacePreview: null,
    facilityBrushRect: null,
    facilityBrushPreview: null,
    facilityDemolishPreview: null,
    facilityHighlightViewport: null,
    cachedHighlightTiles: [],
    cachedHighlightKey: '',
    clearForestRect: null,
    clearForestPreview: null,
    demolishDragMode: 'box',
    demolishDragTiles: [],
    demolishRect: null,
    demolishPreview: null,
    zoneDemolishPreview: null,
    activeUndo: null,
    cachedCatalog: null,
    cachedCatalogSimVersion: 0,
    cachedCatalogBuildVersion: 0,
    cachedCatalogNowMs: -1,
    cachedCatalogHasConstructingReward: false,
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
    ...createBuildToolActions(rt),
    ...createBuildStrokeActions(rt),
    ...createBuildDemolishActions(rt),
    ...createBuildInspectAndUndoActions(rt),
  };
}
