/** 建造控制器对绘制和界面公开的状态、操作和结果类型。 */

import type {
  BudgetByService,
  ConstructionKind,
  DensityTier,
  PolicyTier,
  SyncFacilityObject,
  SyncRailSegment,
  TaxByClass,
  TaxRateByClass,
} from '@city-link/protocol';
import type {
  ActionFailure,
  BusLinePreview,
  CancelConstructionResult,
  CitySaveData,
  ClearForestPreview,
  CommitActionSuccess,
  DemolishPreview,
  DemolishSelectionInput,
  EmptyZoneTileDiagnosis,
  FacilityBrushPreview,
  FacilityDemolishPreview,
  FacilityFootprintRect,
  FacilitySyncDelta,
  FacilityUndoRecord,
  GridPoint,
  InterchangeTemplateKind,
  IntersectionConversionPreview,
  IntersectionKind,
  MetroLinePreview,
  PlaceFacilityPreview,
  PublicServiceBudgetGroup,
  RailPlanPreview,
  RailStationPreview,
  RoadPlanPreview,
  RoadSegmentView,
  RoundaboutSiteReason,
  SetPublicServiceBudgetResult,
  TileRectInput,
  ToggleIntersectionResult,
  TransitMode,
  TransitStopErrorCode,
  UndoRecord,
  UndoSuccess,
  ZoneBrushPreview,
  ZoneOrBuildingDemolishInput,
  ZoneOrBuildingDemolishPreview,
  ZoneSyncDelta,
} from '@city-link/sim';
import type {
  ActiveBuildTool,
  ActiveDataViewState,
  BuildCatalogItem,
  BuildCategoryId,
  BuildCategoryMeta,
} from './build-catalog';
import type { TileViewportBounds } from './build-facility-helpers';
import type { BuildSyncBatchInput } from './build-sync-input';
import type { FacilityInspectDetail, ReadonlyBuildingRenderItem } from './city-sim-helpers';
import type { ReadonlyTransitLineItem } from './transport-view';

/** 建造交互顶层状态：空闲地图 / D1 建造托盘 / 建造画线刷子模式 / D9 拆除模式。 */
export type BuildInteractionMode = 'idle' | 'tray' | 'build' | 'demolish';

/** 松手后显示在虚影端点的可拖把手（D3、D11、D14）。 */
export interface PathPreviewHandle {
  readonly handleIdx: number;
  readonly role: 'start' | 'end' | 'joint';
  readonly x: number;
  readonly y: number;
  readonly tileIndex: number;
}

/** 三种沿格子画线的预览：道路、铁路、地铁。 */
export type PathPreview = RoadPlanPreview | RailPlanPreview | MetroLinePreview;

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

/** 选择工具结果：未解锁时界面弹 `LvN 解锁`。 */
export type SelectToolResult =
  | { readonly ok: true; readonly tool: ActiveBuildTool }
  | { readonly ok: false; readonly errorCode: 'LEVEL_LOCKED'; readonly requiredLevel: number };

/** 切换分区密度上限的结果（未解锁时拒绝切换并返回 `unlockLevel`）。 */
export type SetZoneDensityResult =
  | { readonly ok: true; readonly locked: false; readonly densityCap: DensityTier }
  | { readonly ok: false; readonly locked: true; readonly unlockLevel: number };

/** 点道路虚影上路口图标的结果（D3）。 */
export type TogglePreviewIntersectionResult =
  | { readonly kind: 'changed'; readonly nextKind: IntersectionKind }
  /** 放不下环岛，还是红绿灯。 */
  | { readonly kind: 'blocked'; readonly siteReason: RoundaboutSiteReason }
  /** 点到的不是路口，或者它的类型不由这次修路决定。 */
  | { readonly kind: 'ignored' };

interface ConfirmedAction {
  readonly ok: true;
  readonly batchId: number;
  readonly createdConstructionIds: readonly number[];
  readonly createdRoadIds: readonly number[];
  readonly createdFacilityIds: readonly number[];
}

/** 确认建造/划区/拆除的结果。 */
export type BuildConfirmResult =
  | CommitActionSuccess
  | (ConfirmedAction & {
      readonly kind: 'zone';
      readonly preview: ZoneBrushPreview;
      readonly syncDelta: ZoneSyncDelta;
    })
  | (ConfirmedAction & {
      readonly kind: 'zone_demolish';
      readonly buildingIds: readonly number[];
      readonly zoneTiles: readonly number[];
      readonly syncDelta: ZoneSyncDelta;
    })
  | (ConfirmedAction & {
      readonly kind: 'facility_place';
      readonly preview: PlaceFacilityPreview;
      readonly syncDelta: FacilitySyncDelta;
    })
  | (ConfirmedAction & {
      readonly kind: 'facility_brush';
      readonly preview: FacilityBrushPreview;
      readonly syncDelta: FacilitySyncDelta;
    })
  | (ConfirmedAction & {
      readonly kind: 'facility_demolish';
      readonly facilityId: number;
      readonly syncDelta: FacilitySyncDelta;
    })
  | ActionFailure;

/** 10 秒撤销执行结果（兼容路线/清森林/常规拆除、划区/分区拆楼与设施建造/刷子/拆除）。 */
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

interface InspectedTile {
  readonly tileIndex: number;
  readonly x: number;
  readonly y: number;
}

interface InspectedBuilding extends InspectedTile {
  readonly building: ReadonlyBuildingRenderItem;
  readonly tiles: readonly number[];
}

/** 点地图检查结果（按 ui-map.md 第 7 节优先级：工地 > 设施 > 楼 > 路口 > 路段 > 空分区格）。 */
export type MapInspectResult =
  | (InspectedTile & {
      readonly kind: 'construction';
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
    })
  | (InspectedTile & {
      readonly kind: 'facility';
      readonly facility: SyncFacilityObject;
      readonly detail?: FacilityInspectDetail | null;
    })
  | (InspectedBuilding & { readonly kind: 'building' })
  | (InspectedBuilding & { readonly kind: 'farm' })
  /** 点路口或环岛的哪一格，位置都是路口的中心格。 */
  | (InspectedTile & {
      readonly kind: 'intersection';
      /** 换成另一种路口的价格、占地、要拆的楼和不能换的原因。 */
      readonly conversion: IntersectionConversionPreview;
    })
  | (InspectedTile & {
      readonly kind: 'road';
      readonly road: RoadSegmentView;
      readonly lanes: number;
      /** 负荷 ÷ 容量，万分比。 */
      readonly loadRatioBps: number;
    })
  | (InspectedTile & {
      readonly kind: 'empty_zone';
      readonly diagnosis: EmptyZoneTileDiagnosis;
      readonly contiguousTiles: readonly number[];
    });

/** 站上的一条线。 */
export interface TransitStopLineInfo {
  readonly line: ReadonlyTransitLineItem;
  /** 例如“公交 3 号线”。 */
  readonly name: string;
  /** 这条线每天坐车的人；暂停和没完工的线为 0。 */
  readonly dailyRiders: number;
}

/** 点到的铁路线段，或公交站、地铁站（E9）；`inspectTransport` 的结果。 */
export type TransportInspectResult =
  | (InspectedTile & {
      readonly kind: 'rail';
      readonly rail: SyncRailSegment;
      /** 两个交汇点（或端点）之间的格子；拆这一段时传给 `selectDemolishTargets` 的 `railTiles`。 */
      readonly sectionTiles: readonly number[];
    })
  | (InspectedTile & {
      readonly kind: 'transit_stop';
      readonly mode: TransitMode;
      /** 线路 `stops` 里的值：公交是路面格，地铁是站的锚点格。 */
      readonly stopTile: number;
      /** 地铁站的设施；公交站没有。 */
      readonly station?: SyncFacilityObject;
      readonly lines: readonly TransitStopLineInfo[];
      /** 这一站每天上下车和换乘的人。 */
      readonly dailyRiders: number;
    });

/** 线路编辑中一次点击被拒绝的原因；`tile` 上闪图标，从 `startedAt` 开始。 */
export type TransitTapRejection = {
  readonly tile: number;
  readonly startedAt: number;
} & (
  | { readonly reason: 'invalid_stop'; readonly stopErrorCode?: TransitStopErrorCode }
  /** 走不通：`tile` 是上一站，闪断链图标。 */
  | { readonly reason: 'no_route' }
  | { readonly reason: 'too_many_stops' | 'path_too_long' }
);

/** 公交或地铁编辑时点一下地图的结果；`editing_ended` 是点了空处，已放的站都留着。 */
export type TransitTapResult =
  | {
      readonly kind:
        'added' | 'removed' | 'loop_closed' | 'loop_opened' | 'editing_ended' | 'ignored';
    }
  | { readonly kind: 'rejected'; readonly rejection: TransitTapRejection };

/** 正在画或正在改的公交线、地铁线。 */
export interface TransitDraftView {
  readonly mode: TransitMode;
  /** 改线时是原线路的编号；新建时为 null。 */
  readonly lineId: number | null;
  /** 公交是按顺序点的站；地铁是玩家在两端之外加的站。 */
  readonly stops: readonly number[];
  readonly loop: boolean;
  /** 最近一次被拒绝的点击；下一次操作时清掉。 */
  readonly rejection: TransitTapRejection | null;
}

/** 开始改线的结果。 */
export type StartLineEditResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly errorCode: 'LINE_NOT_FOUND' | 'LINE_BUSY' };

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
  recordTaxByClassChange?(taxByClass: TaxRateByClass): void;
  recordLocalXpAccrual?(xpDelta: number): void;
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
  readonly focusedCatalogItemId: string | null;
  readonly activeTool: ActiveBuildTool | null;
  readonly activeToolName: string | null;
  readonly highwayElevated: boolean;
  readonly interchangeTemplate: InterchangeTemplateKind;
  readonly zoneDensityCap: DensityTier;
  readonly isDrawingStroke: boolean;
  readonly waypoints: readonly GridPoint[];
  readonly handles: readonly PathPreviewHandle[];
  readonly roadPreview: RoadPlanPreview | null;
  readonly railPreview: RailPlanPreview | null;
  /** 正在画的路或铁路上，因为穿过环岛占地而不能修的格子。 */
  readonly roundaboutBlockedTiles: readonly number[];
  readonly railStationPreview: RailStationPreview | null;
  readonly busPreview: BusLinePreview | null;
  readonly metroPreview: MetroLinePreview | null;
  readonly transitDraft: TransitDraftView | null;
  /** 画地铁或看地铁视图时地面变淡、露出地下。 */
  readonly undergroundVisible: boolean;
  readonly zoneBrushRect: TileRectInput | null;
  readonly zonePreview: ZoneBrushPreview | null;
  readonly facilityPlaceAnchor: GridPoint | null;
  readonly facilityPlacePreview: PlaceFacilityPreview | null;
  readonly facilityBrushRect: TileRectInput | null;
  readonly facilityBrushPreview: FacilityBrushPreview | null;
  readonly facilityDemolishPreview: FacilityDemolishPreview | null;
  /** 设施能放的地形；放火车站时是能放的铁轨。 */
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

/** 边界建造附加约束：D3b/G3 合法边界铁路格、G3 独立边界货运站格与朝向、D4b 边界自动匝道矩形。 */
export interface BorderBuildConstraints {
  readonly allowedBorderRailTiles?: ReadonlySet<number>;
  readonly allowedBorderStationTiles?: ReadonlySet<number>;
  readonly stationPlacementOverride?: {
    readonly anchorX: number;
    readonly anchorY: number;
    readonly orientation: 'horizontal' | 'vertical';
  } | null;
  readonly stubRampOverride?: {
    readonly borderTile: number;
    readonly rect: FacilityFootprintRect;
  } | null;
}

/** 建造、分区刷、清森林、拆除、10 秒撤销与地图检查纯逻辑状态机（零 Pixi 依赖）。 */
export interface BuildController {
  getMode(): BuildInteractionMode;
  getSnapshot(nowMs?: number): ReadonlyBuildStateSnapshot;
  subscribe(listener: (snapshot: ReadonlyBuildStateSnapshot) => void): () => void;
  openTray(category?: BuildCategoryId, focusItemId?: string): void;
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
  dragHandle(handleIdx: number, tileX: number, tileY: number): PathPreview | null;
  appendSegmentFromEndpoint(
    endpoint: 'start' | 'end',
    tileX: number,
    tileY: number,
  ): PathPreview | null;
  setHighwayElevated(elevated: boolean): RoadPlanPreview | null;
  setInterchangeTemplate(template: InterchangeTemplateKind): RoadPlanPreview | null;
  /** 点道路虚影上的路口图标：在红绿灯和环岛之间换，确认以前不要钱。 */
  togglePreviewIntersectionKind(tileIndex: number): TogglePreviewIntersectionResult;
  setFacilityPlacementAnchor(tileX: number, tileY: number): PlaceFacilityPreview | null;
  /** 把货运站或客运站放到指定格子，方向跟着铁轨走。 */
  setRailStationAnchor(tileX: number, tileY: number): RailStationPreview | null;
  setFacilityHighlightViewport(bounds: TileViewportBounds | null): readonly number[];
  setPublicServiceBudget(
    group: PublicServiceBudgetGroup,
    tier: PolicyTier,
    nowMs?: number,
  ): SetPublicServiceBudgetResult;
  confirmPreview(nowMs: number): BuildConfirmResult;
  /** 公交线、地铁线编辑时点一格：放站、删站或成环；点空处保留已放的站。 */
  tapTransitTile(tileX: number, tileY: number, nowMs?: number): TransitTapResult;
  /** 带着一条线的全部站进入编辑（E9“改线路”）；确认走 `confirmPreview`。 */
  startTransitLineEdit(lineId: number): StartLineEditResult;
  /** 拆掉整条线（E9“按住拆线”按满以后调用），10 秒内可以撤销。 */
  demolishTransitLine(lineId: number, nowMs: number): BuildConfirmResult;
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
  /** 点到的公交站、地铁站或铁路线段；没有时返回 null，再按 `inspectTile` 处理。 */
  inspectTransport(tileIndex: number): TransportInspectResult | null;
  /** 付钱换掉建好的路口（E8），按下时重新判断能不能换。 */
  toggleBuiltIntersectionKind(tileIndex: number, nowMs: number): ToggleIntersectionResult;
  refreshPreview(): void;
  setBorderConstraints(constraints: BorderBuildConstraints | null): void;
  captureLocalSync<T>(fn: () => T): {
    readonly result: T;
    readonly batches: readonly BuildSyncBatchInput[];
  };
  clearActiveUndo(): void;
}
