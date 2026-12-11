import type {
  ConstructionKind,
  RoadGrade,
  SyncChanges,
  SyncConstruction,
  SyncFacilityObject,
} from '@city-link/protocol';
import {
  type ActionFailure,
  cancelConstruction,
  type CancelConstructionResult,
  type CitySaveData,
  type CitySimState,
  type ClearForestPreview,
  commitClearForest,
  commitDemolish,
  commitRoadPlan,
  type CommitActionResult,
  type DemolishPreview,
  type DemolishSelectionInput,
  findConstructionByObjectId,
  getIntersectionAtTile,
  getRoadSegment,
  getRoadUnlockLevel,
  type InterchangeTemplateKind,
  type IntersectionKind,
  type IntersectionView,
  isRoadGradeUnlocked,
  markSeenNewTag,
  mulDivFloor,
  previewClearForest,
  previewDemolish,
  previewRoadPlan,
  rebuildRoadGridAndGraph,
  type RoadPlanPreview,
  type RoadSegmentView,
  SIM_MAP_SIZE,
  type SimSyncDelta,
  snapToEightDirections,
  tileIndexOf,
  type TileRectInput,
  tileXOf,
  tileYOf,
  toggleIntersectionKind,
  type ToggleIntersectionResult,
  undoLastAction,
  type UndoRecord,
  type UndoResult,
  type GridPoint,
} from '@city-link/sim';
import {
  type ActiveBuildTool,
  buildCatalogSnapshot,
  type BuildCatalogItem,
  type BuildCategoryId,
  type BuildCategoryMeta,
  getBuildToolDisplayName,
} from './build-catalog';
import { type CitySimSession, collectTilesForRect } from './city-sim-bridge';

export type {
  ActiveBuildTool,
  BuildCatalogItem,
  BuildCategoryId,
  BuildCategoryMeta,
  RewardCardStatus,
} from './build-catalog';
export { BUILD_CATEGORIES, getBuildToolDisplayName } from './build-catalog';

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

/** 底部 10 秒撤销按钮状态视图（D7）。 */
export interface ActiveUndoInfo {
  readonly batchId: number;
  readonly actionKind: UndoRecord['actionKind'];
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

/** 点地图检查结果（按 ui-map.md 第 7 节优先级：工地 > 设施 > 路口 > 路段）。 */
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
    };

/** 与 `SyncController` 结构兼容的增量同步通道，避免与 `store.ts` 产生循环依赖。 */
export interface BuildSyncBatchInput {
  readonly moneyDelta?: number;
  readonly expenseReported?: number;
  readonly changes?: Partial<SyncChanges>;
  readonly flushImmediately?: boolean;
  readonly rolledBackForestTiles?: number;
}

export interface BuildSyncSink {
  enqueueLocalChanges(input: BuildSyncBatchInput): unknown;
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
  readonly isDrawingStroke: boolean;
  readonly waypoints: readonly GridPoint[];
  readonly handles: readonly RoadPreviewHandle[];
  readonly roadPreview: RoadPlanPreview | null;
  readonly clearForestRect: TileRectInput | null;
  readonly clearForestPreview: ClearForestPreview | null;
  readonly demolishRect: TileRectInput | null;
  readonly demolishPreview: DemolishPreview | null;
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

/** 建造、清森林、拆除、10 秒撤销与地图检查纯逻辑状态机（零 Pixi 依赖）。 */
export interface BuildController {
  getMode(): BuildInteractionMode;
  getSnapshot(nowMs?: number): ReadonlyBuildStateSnapshot;
  subscribe(listener: (snapshot: ReadonlyBuildStateSnapshot) => void): () => void;
  openTray(category?: BuildCategoryId): void;
  closeTray(): void;
  selectCategory(category: BuildCategoryId): void;
  selectTool(tool: ActiveBuildTool): SelectToolResult;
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
  confirmPreview(nowMs: number): CommitActionResult;
  tapDemolishTile(tileX: number, tileY: number): DemolishPreview;
  selectDemolishRect(rect: TileRectInput): DemolishPreview;
  selectDemolishTargets(input: DemolishSelectionInput): DemolishPreview;
  confirmDemolish(nowMs: number): CommitActionResult;
  undoLast(nowMs: number): UndoResult;
  cancelConstructionSite(constructionId: number, nowMs: number): CancelConstructionResult;
  getUndoRemainingMs(nowMs: number): number;
  getActiveUndo(nowMs: number): ActiveUndoInfo | null;
  inspectTile(tileIndex: number, nowMs: number): MapInspectResult | null;
  toggleBuiltIntersectionKind(tileIndex: number, nowMs: number): ToggleIntersectionResult;
  refreshPreview(): void;
}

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
  highwayElevated: boolean;
  interchangeTemplate: InterchangeTemplateKind;
  isDrawingStroke: boolean;
  waypoints: GridPoint[];
  previewIntersectionOverrides: Record<number, IntersectionKind>;
  roadPreview: RoadPlanPreview | null;
  clearForestRect: TileRectInput | null;
  clearForestPreview: ClearForestPreview | null;
  demolishDragMode: 'path' | 'box';
  demolishDragTiles: number[];
  demolishRect: TileRectInput | null;
  demolishPreview: DemolishPreview | null;
  activeUndo: UndoRecord | null;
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

/** 将 `libs/sim` 产出的 `SimSyncDelta` 转换为 `SyncController.enqueueLocalChanges` 入参。 */
export function simSyncDeltaToBatchInput(
  delta: SimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): BuildSyncBatchInput {
  return {
    moneyDelta: delta.moneyDelta,
    expenseReported: delta.expenseReported,
    changes: {
      roadsUpsert: delta.roadsUpsert,
      roadsRemove: delta.roadsRemove,
      objectsUpsert: delta.objectsUpsert,
      objectsRemove: delta.objectsRemove,
      buildingsUpsert: delta.buildingsUpsert,
      buildingsRemove: delta.buildingsRemove,
      constructionsUpsert: delta.constructionsUpsert,
      constructionsCancel: {
        cancelledIds: delta.cancelledConstructionIds,
        clientCancelledBorderConstructionIds: [],
      },
      clearedForestTiles: delta.clearedForestTiles,
    },
    ...(delta.rolledBackForestTiles !== undefined
      ? { rolledBackForestTiles: delta.rolledBackForestTiles }
      : {}),
    ...(options?.flushImmediately ? { flushImmediately: true } : {}),
  };
}

function dispatchSyncDelta(
  rt: BuildRuntime,
  delta: SimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): void {
  if (rt.syncController) {
    rt.syncController.enqueueLocalChanges(simSyncDeltaToBatchInput(delta, options));
    rt.syncController.saveManager?.markDirty();
  }
  rt.saveManager?.markDirty();
}

function clearDraftState(rt: BuildRuntime): void {
  rt.isDrawingStroke = false;
  rt.waypoints = [];
  rt.previewIntersectionOverrides = {};
  rt.roadPreview = null;
  rt.clearForestRect = null;
  rt.clearForestPreview = null;
  rt.demolishDragTiles = [];
  rt.demolishRect = null;
  rt.demolishPreview = null;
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

function buildActiveUndoInfo(rt: BuildRuntime, nowMs: number): ActiveUndoInfo | null {
  const undo = rt.activeUndo;
  if (!undo || nowMs > undo.undoUntil) return null;
  return {
    batchId: undo.batchId,
    actionKind: undo.actionKind,
    startedAt: undo.startedAt,
    undoUntil: undo.undoUntil,
    paid: undo.paid,
    remainingMs: Math.max(0, undo.undoUntil - nowMs),
    totalWindowMs: Math.max(1, undo.undoUntil - undo.startedAt),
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
    isDrawingStroke: rt.isDrawingStroke,
    waypoints: rt.waypoints.map((pt) => ({ ...pt })),
    handles: buildHandles(rt),
    roadPreview: rt.roadPreview,
    clearForestRect: rt.clearForestRect ? { ...rt.clearForestRect } : null,
    clearForestPreview: rt.clearForestPreview,
    demolishRect: rt.demolishRect ? { ...rt.demolishRect } : null,
    demolishPreview: rt.demolishPreview,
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
  if (rt.activeTool === 'clear_forest') {
    rt.isDrawingStroke = true;
    rt.clearForestRect = { x0: x, y0: y, x1: x, y1: y };
    recomputeClearForestPreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (rt.activeTool === 'demolish') {
    const state = rt.session.getState();
    const idx = tileIndexOf(x, y, SIM_MAP_SIZE);
    const hasBldOrFac = (state.buildingGrid[idx] ?? 0) > 0 || (state.facilityGrid[idx] ?? 0) > 0;
    rt.isDrawingStroke = true;
    rt.demolishDragMode = hasRoadAtTile(state, idx) && !hasBldOrFac ? 'path' : 'box';
    rt.demolishDragTiles = [idx];
    rt.demolishRect = { x0: x, y0: y, x1: x, y1: y };
    rt.demolishPreview = previewDemolish(state, { tiles: [idx] }, rt.session.getConfig());
    notifyBuildChange(rt);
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
  const state = rt.session.getState();
  const prevX = prevTile !== undefined ? tileXOf(prevTile, SIM_MAP_SIZE) : x;
  const prevY = prevTile !== undefined ? tileYOf(prevTile, SIM_MAP_SIZE) : y;
  pushLineTiles(rt.demolishDragTiles, prevX, prevY, x, y);

  const startRect = rt.demolishRect ?? { x0: x, y0: y, x1: x, y1: y };
  rt.demolishRect = { x0: startRect.x0, y0: startRect.y0, x1: x, y1: y };

  const selection: DemolishSelectionInput =
    rt.demolishDragMode === 'path' ? { tiles: rt.demolishDragTiles } : { rect: rt.demolishRect };
  rt.demolishPreview = previewDemolish(state, selection, rt.session.getConfig());
  notifyBuildChange(rt);
}

function updateToolStroke(rt: BuildRuntime, tileX: number, tileY: number): void {
  if (!rt.isDrawingStroke) return;
  const x = clampCoord(tileX);
  const y = clampCoord(tileY);
  if (isRoadTool(rt.activeTool)) {
    updateRoadStroke(rt, x, y);
    return;
  }
  if (rt.activeTool === 'clear_forest' && rt.clearForestRect) {
    if (rt.clearForestRect.x1 === x && rt.clearForestRect.y1 === y) return;
    rt.clearForestRect = { x0: rt.clearForestRect.x0, y0: rt.clearForestRect.y0, x1: x, y1: y };
    recomputeClearForestPreview(rt);
    notifyBuildChange(rt);
    return;
  }
  if (rt.activeTool === 'demolish') {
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

function finalizeMutation(rt: BuildRuntime, dirtyTiles: Iterable<number>, nowMs: number): void {
  const state = rt.session.getState();
  if (state.roadGraphDirty) {
    rebuildRoadGridAndGraph(state, rt.session.getConfig());
  }
  rt.session.notifyStateMutated(dirtyTiles, nowMs);
  notifyBuildChange(rt, nowMs);
}

function executeConfirmRoad(rt: BuildRuntime, nowMs: number): CommitActionResult {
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
  rt.activeUndo = result.undoRecord;
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function executeConfirmClearForest(rt: BuildRuntime, nowMs: number): CommitActionResult {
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
  rt.activeUndo = result.undoRecord;
  const dirtyTiles = [...preview.forestTiles];
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function executeConfirmDemolish(rt: BuildRuntime, nowMs: number): CommitActionResult {
  const preview = rt.demolishPreview;
  if (!preview?.valid) return { ok: false, errorCode: 'INVALID_PLAN' };
  const state = rt.session.getState();
  const dirtyTiles = collectDemolishDirtyTiles(state, preview);
  const result = commitDemolish(state, preview, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  rt.activeUndo = result.undoRecord;
  clearDraftState(rt);
  finalizeMutation(rt, dirtyTiles, nowMs);
  dispatchSyncDelta(rt, result.syncDelta);
  return result;
}

function executeUndoLast(rt: BuildRuntime, nowMs: number): UndoResult {
  const undo = rt.activeUndo;
  if (!undo) return { ok: false, errorCode: 'UNDO_NOT_APPLICABLE' };
  const state = rt.session.getState();
  const dirtyTiles = collectUndoDirtyTiles(state, undo);
  const result = undoLastAction(state, undo, nowMs);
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

function executeCancelConstruction(
  rt: BuildRuntime,
  constructionId: number,
  nowMs: number,
): CancelConstructionResult {
  const state = rt.session.getState();
  const targetC = state.constructions.get(constructionId);
  const dirtyTiles: number[] = [];
  if (targetC) {
    const road = getRoadSegment(state, targetC.objectId);
    if (road) dirtyTiles.push(...road.tiles);
    const fac = state.facilities.get(targetC.objectId);
    if (fac) dirtyTiles.push(...collectTilesForRect(fac));
    const clearTiles = state.clearForestConstructionTiles.get(constructionId);
    if (clearTiles) dirtyTiles.push(...clearTiles);
  }
  const result = cancelConstruction(state, constructionId, nowMs, rt.session.getConfig());
  if (!result.ok) return result;
  if (rt.activeUndo?.createdConstructionIds.includes(constructionId)) {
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
    if (fac.subtype === 'ramp') return '高速匝道';
    if (fac.subtype === 'interchange') return '高速立交';
    return fac.subtype;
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
      title: resolveConstructionTitle(state, c.objectId, c.kind),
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

function inspectTileAt(
  rt: BuildRuntime,
  tileIndex: number,
  nowMs: number,
): MapInspectResult | null {
  if (tileIndex < 0 || tileIndex >= SIM_MAP_SIZE * SIM_MAP_SIZE) return null;
  const state = rt.session.getState();
  const config = rt.session.getConfig();
  if (state.roadGraphDirty) rebuildRoadGridAndGraph(state, config);
  const x = tileXOf(tileIndex, SIM_MAP_SIZE);
  const y = tileYOf(tileIndex, SIM_MAP_SIZE);

  // 优先级 1：工地（D8）
  const site = findInspectConstructionAtTile(state, tileIndex, nowMs);
  if (site) return site;

  // 优先级 2：设施
  const facId = state.facilityGrid[tileIndex] ?? 0;
  const fac = facId > 0 ? state.facilities.get(facId) : undefined;
  if (fac) return { kind: 'facility', tileIndex, x, y, facility: { ...fac } };

  // 优先级 3：路口（E8）
  const inter = getIntersectionAtTile(state, tileIndex);
  if (inter) {
    const toggleCost = config.money.transportInfra.fourLaneRoad.buildCost;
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

  // 优先级 4：路段（E3，高架优先于地面）
  return inspectRoadAtTile(rt, tileIndex, x, y);
}

function selectActiveTool(rt: BuildRuntime, tool: ActiveBuildTool): SelectToolResult {
  const state = rt.session.getState();
  if (isRoadTool(tool) && !isRoadGradeUnlocked(state.level, tool)) {
    return { ok: false, errorCode: 'LEVEL_LOCKED', requiredLevel: getRoadUnlockLevel(tool) };
  }
  if (tool !== 'demolish') {
    markSeenNewTag(state, tool);
    rt.saveManager?.markDirty();
    rt.syncController?.saveManager?.markDirty();
  }
  clearDraftState(rt);
  rt.activeTool = tool;
  rt.mode = tool === 'demolish' ? 'demolish' : 'build';
  notifyBuildChange(rt);
  return { ok: true, tool };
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
    backFromBuild() {
      clearDraftState(rt);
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
    confirmPreview(nowMs: number): CommitActionResult {
      if (isRoadTool(rt.activeTool)) return executeConfirmRoad(rt, nowMs);
      if (rt.activeTool === 'clear_forest') return executeConfirmClearForest(rt, nowMs);
      if (rt.activeTool === 'demolish') return executeConfirmDemolish(rt, nowMs);
      const failure: ActionFailure = { ok: false, errorCode: 'INVALID_PLAN' };
      return failure;
    },
  };
}

function createBuildDemolishAndInspectActions(rt: BuildRuntime) {
  return {
    tapDemolishTile(tileX: number, tileY: number) {
      const idx = tileIndexOf(clampCoord(tileX), clampCoord(tileY), SIM_MAP_SIZE);
      rt.isDrawingStroke = false;
      rt.demolishRect = null;
      rt.demolishDragTiles = [idx];
      rt.demolishPreview = previewDemolish(
        rt.session.getState(),
        { tiles: [idx] },
        rt.session.getConfig(),
      );
      notifyBuildChange(rt);
      return rt.demolishPreview;
    },
    selectDemolishRect(rect: TileRectInput) {
      rt.isDrawingStroke = false;
      rt.demolishRect = {
        x0: clampCoord(rect.x0),
        y0: clampCoord(rect.y0),
        x1: clampCoord(rect.x1),
        y1: clampCoord(rect.y1),
      };
      rt.demolishPreview = previewDemolish(
        rt.session.getState(),
        { rect: rt.demolishRect },
        rt.session.getConfig(),
      );
      notifyBuildChange(rt);
      return rt.demolishPreview;
    },
    selectDemolishTargets(input: DemolishSelectionInput) {
      rt.isDrawingStroke = false;
      rt.demolishRect = input.rect ? { ...input.rect } : null;
      rt.demolishPreview = previewDemolish(rt.session.getState(), input, rt.session.getConfig());
      notifyBuildChange(rt);
      return rt.demolishPreview;
    },
    confirmDemolish: (nowMs: number) => executeConfirmDemolish(rt, nowMs),
    undoLast: (nowMs: number) => executeUndoLast(rt, nowMs),
    cancelConstructionSite: (constructionId: number, nowMs: number) =>
      executeCancelConstruction(rt, constructionId, nowMs),
    getUndoRemainingMs: (nowMs: number) =>
      rt.activeUndo ? Math.max(0, rt.activeUndo.undoUntil - nowMs) : 0,
    getActiveUndo: (nowMs: number) => buildActiveUndoInfo(rt, nowMs),
    inspectTile: (tileIndex: number, nowMs: number) => inspectTileAt(rt, tileIndex, nowMs),
    toggleBuiltIntersectionKind: (tileIndex: number, nowMs: number) =>
      executeToggleBuiltIntersection(rt, tileIndex, nowMs),
    refreshPreview() {
      if (isRoadTool(rt.activeTool) && rt.waypoints.length > 0) recomputeRoadPreview(rt);
      if (rt.activeTool === 'clear_forest' && rt.clearForestRect) recomputeClearForestPreview(rt);
      notifyBuildChange(rt);
    },
  };
}

/** 创建城市建造、清森林、拆除、10 秒撤销与地图检查状态机。 */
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
    highwayElevated: false,
    interchangeTemplate: 'trumpet',
    isDrawingStroke: false,
    waypoints: [],
    previewIntersectionOverrides: {},
    roadPreview: null,
    clearForestRect: null,
    clearForestPreview: null,
    demolishDragMode: 'box',
    demolishDragTiles: [],
    demolishRect: null,
    demolishPreview: null,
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
    ...createBuildDemolishAndInspectActions(rt),
  };
}
