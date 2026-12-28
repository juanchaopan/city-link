/** 建造控制器各部分共用的可变状态，以及改动城市以后的重画、上报和通知。 */

import type { DensityTier } from '@city-link/protocol';
import {
  type BusLinePreview,
  type CitySimState,
  type ClearForestPreview,
  type DemolishPreview,
  type FacilityBrushPreview,
  type FacilityDemolishPreview,
  type FacilityUndoRecord,
  type GridPoint,
  type InterchangeTemplateKind,
  type IntersectionKind,
  type MetroLinePreview,
  type PlaceFacilityPreview,
  type RailPlanPreview,
  type RailStationPreview,
  rebuildRoadGridAndGraph,
  type RoadPlanPreview,
  SIM_MAP_SIZE,
  type TileRectInput,
  type TransitMode,
  type UndoRecord,
  type ZoneBrushPreview,
  type ZoneDemolishUndoHandle,
  type ZoneOrBuildingDemolishPreview,
  type ZoneUndoHandle,
} from '@city-link/sim';
import type {
  ActiveBuildTool,
  ActiveDataViewState,
  buildCatalogSnapshot,
  BuildCategoryId,
} from './build-catalog';
import type { TileViewportBounds } from './build-facility-helpers';
import {
  type AnySimSyncDelta,
  anySimSyncDeltaToBatchInput,
  type BuildSyncBatchInput,
} from './build-sync-input';
import type {
  BorderBuildConstraints,
  BuildInteractionMode,
  BuildSyncSink,
  ReadonlyBuildStateSnapshot,
  TransitTapRejection,
} from './build-types';
import type { CitySimSession } from './city-sim-types';

/** 最近一次能撤销的操作。 */
export type StoredUndoEntry =
  /** 路线、清森林、线路和常规拆除。 */
  | { readonly kind: 'action'; readonly record: UndoRecord }
  | { readonly kind: 'zone'; readonly handle: ZoneUndoHandle }
  | { readonly kind: 'zone_demolish'; readonly handle: ZoneDemolishUndoHandle }
  | { readonly kind: 'facility'; readonly record: FacilityUndoRecord }
  | {
      readonly kind: 'mixed_demolish';
      readonly actionRecord: UndoRecord;
      readonly zoneHandle: ZoneDemolishUndoHandle;
    };

/** 正在画或正在改的线路；画地铁时走向在 `waypoints` 里。 */
export interface TransitDraft {
  readonly mode: TransitMode;
  readonly lineId: number | null;
  stops: number[];
  loop: boolean;
  rejection: TransitTapRejection | null;
}

/** 一次没确认的草稿：笔画、虚影和选中的拆除对象。 */
export interface BuildDraftState {
  isDrawingStroke: boolean;
  waypoints: GridPoint[];
  previewIntersectionOverrides: Record<number, IntersectionKind>;
  roadPreview: RoadPlanPreview | null;
  railPreview: RailPlanPreview | null;
  railStationPreview: RailStationPreview | null;
  transitDraft: TransitDraft | null;
  busPreview: BusLinePreview | null;
  metroPreview: MetroLinePreview | null;
  zoneBrushRect: TileRectInput | null;
  zonePreview: ZoneBrushPreview | null;
  facilityPlaceAnchor: GridPoint | null;
  facilityPlacePreview: PlaceFacilityPreview | null;
  facilityBrushRect: TileRectInput | null;
  facilityBrushPreview: FacilityBrushPreview | null;
  facilityDemolishPreview: FacilityDemolishPreview | null;
  clearForestRect: TileRectInput | null;
  clearForestPreview: ClearForestPreview | null;
  demolishDragMode: 'path' | 'box';
  demolishDragTiles: number[];
  demolishRect: TileRectInput | null;
  demolishPreview: DemolishPreview | null;
  zoneDemolishPreview: ZoneOrBuildingDemolishPreview | null;
}

/** 托盘目录的缓存；城市和建造状态都没变时直接用。 */
export interface CatalogCache {
  readonly catalog: ReturnType<typeof buildCatalogSnapshot>;
  readonly simVersion: number;
  readonly buildVersion: number;
  readonly nowMs: number;
  /** 有在建的奖励建筑时，卡片上的进度每个时刻都不同。 */
  readonly hasConstructingReward: boolean;
}

/** 建造控制器的全部可变状态。 */
export interface BuildRuntime extends BuildDraftState {
  readonly session: CitySimSession;
  readonly syncController?: BuildSyncSink;
  readonly saveManager?: { markDirty(): void };
  readonly onTransportHubBuilt?: (hubKind: 'river_port' | 'rail_freight_station') => void;
  readonly nowMs: () => number;
  readonly listeners: Set<(snapshot: ReadonlyBuildStateSnapshot) => void>;
  /** 生成快照通知订阅方；由控制器装配时接上。 */
  readonly publish: (nowMs?: number) => void;
  version: number;
  mode: BuildInteractionMode;
  selectedCategory: BuildCategoryId;
  focusedCatalogItemId: string | null;
  activeTool: ActiveBuildTool | null;
  savedDataViewBeforeBuild: ActiveDataViewState | null;
  highwayElevated: boolean;
  interchangeTemplate: InterchangeTemplateKind;
  zoneDensityCap: DensityTier;
  facilityHighlightViewport: TileViewportBounds | null;
  cachedHighlightState: CitySimState | null;
  cachedHighlightTiles: readonly number[];
  cachedHighlightKey: string;
  activeUndo: StoredUndoEntry | null;
  catalogCache: CatalogCache | null;
  borderConstraints: BorderBuildConstraints | null;
  capturedSyncBatches: BuildSyncBatchInput[] | null;
}

/** 没有任何草稿时的状态。 */
export function createEmptyDraft(): BuildDraftState {
  return {
    isDrawingStroke: false,
    waypoints: [],
    previewIntersectionOverrides: {},
    roadPreview: null,
    railPreview: null,
    railStationPreview: null,
    transitDraft: null,
    busPreview: null,
    metroPreview: null,
    zoneBrushRect: null,
    zonePreview: null,
    facilityPlaceAnchor: null,
    facilityPlacePreview: null,
    facilityBrushRect: null,
    facilityBrushPreview: null,
    facilityDemolishPreview: null,
    clearForestRect: null,
    clearForestPreview: null,
    demolishDragMode: 'box',
    demolishDragTiles: [],
    demolishRect: null,
    demolishPreview: null,
    zoneDemolishPreview: null,
  };
}

/** 丢掉没确认的草稿。 */
export function clearDraftState(rt: BuildRuntime): void {
  Object.assign(rt, createEmptyDraft());
}

/** 把格坐标取整并限制在地图里。 */
export function clampCoord(value: number): number {
  return Math.min(SIM_MAP_SIZE - 1, Math.max(0, Math.floor(value)));
}

/** 记下存档有改动。 */
export function markSaveDirty(rt: BuildRuntime): void {
  rt.saveManager?.markDirty();
  rt.syncController?.saveManager?.markDirty();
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

/** 把一批改动交给同步队列（若处于边界原子捕获作用域内则截留返回给当场确认合并上送）。 */
export function dispatchSyncBatch(rt: BuildRuntime, batch: BuildSyncBatchInput): void {
  const projected = projectSyncBatchBuildings(rt, batch);
  if (rt.capturedSyncBatches !== null) {
    rt.capturedSyncBatches.push(projected);
    return;
  }
  rt.syncController?.enqueueLocalChanges(projected);
  markSaveDirty(rt);
}

/** 把模拟层的增量交给同步队列。 */
export function dispatchSyncDelta(
  rt: BuildRuntime,
  delta: AnySimSyncDelta,
  options?: { readonly flushImmediately?: boolean },
): void {
  dispatchSyncBatch(rt, anySimSyncDeltaToBatchInput(delta, options));
}

/** 改完城市以后重建路网、标脏格子并通知订阅方。 */
export function finalizeMutation(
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
  rt.publish(nowMs);
}
