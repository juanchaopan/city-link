import type { BorderPortKind, PolicyTier, TaxRateByClass } from '@city-link/protocol';
import type { IntersectionConversionPreview, TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import type { Container } from 'pixi.js';
import type { BorderEdgeSummary } from '../game/border-selectors';
import type { DataViewMode, ServiceViewSubMode } from '../game/build-catalog';
import type { GraphicsQuality } from '../game/client-settings';
import type { TileViewportBounds } from '../game/build-facility-helpers';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { EconomyOverlayData } from '../game/economy-controller';
import type { NeighborMapEntry } from '../game/neighbor-loader';
import type { FreightViewModel } from '../game/trade-controller';
import type { Viewport, WheelZoomEvent } from '../platform/types';
import type {
  BorderConnectHighlightState,
  BorderDragOverlayState,
  BorderOverlayStats,
  BorderPortHitResult,
} from './border-overlay';
import type { BuildingLayerStats } from './building-layer';
import type { EconomyOverlayStats } from './economy-overlay';
import type { FreightOverlayStats, HubFlowHighlightInput } from './freight-overlay';
import type {
  MapCamera,
  MapCameraState,
  MapRenderMode,
  ScreenPoint,
  TilePoint,
  ZoomTier,
} from './map-camera';
import type {
  MapEdgeAutoPanEvent,
  MapPanStartEvent,
  MapStrokeEvent,
  MapTapEvent,
} from './map-gesture';
import type { PopulationOverlayStats, PopulationViewMode } from './population-overlay';
import type {
  PreviewHandleScreenMarker,
  PreviewIntersectionScreenMarker,
  RoadLayerPreviewInput,
  RoadLayerStats,
} from './road-layer';
import type { SelectedFacilityHighlight, ServiceOverlayStats } from './service-overlays';
import type { TrafficSubMode } from './traffic-overlay';
import type { TransportLayerStats } from './transport-layers';

export interface CityMapRenderStats {
  readonly renderMode: MapRenderMode;
  readonly visibleChunkCount: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly zoom: number;
  readonly zoomTier: ZoomTier;
  readonly roadLayer: RoadLayerStats;
  readonly buildingLayer: BuildingLayerStats;
  readonly populationOverlay: PopulationOverlayStats;
  readonly serviceOverlay: ServiceOverlayStats;
  readonly economyOverlay: EconomyOverlayStats;
  readonly freightOverlay: FreightOverlayStats;
  readonly transport: TransportLayerStats;
  readonly borderOverlay: BorderOverlayStats;
}

export interface CityMapViewOptions {
  readonly terrain: TerrainData;
  readonly viewport: Pick<Viewport, 'width' | 'height'>;
  readonly isOverlayOpen?: () => boolean;
  readonly isInteractionDisabled?: () => boolean;
  readonly isBuildStrokeMode?: () => boolean;
  readonly onDismissOverlay?: () => void;
  readonly onTapMap?: (event: MapTapEvent) => void;
  readonly onPanStart?: (event: MapPanStartEvent) => void;
  readonly onPanEnd?: () => void;
  readonly shouldAcceptStroke?: (event: MapStrokeEvent) => boolean;
  readonly onStrokeStart?: (event: MapStrokeEvent) => void;
  readonly onStrokeMove?: (event: MapStrokeEvent) => void;
  readonly onStrokeEnd?: (event: MapStrokeEvent) => void;
  readonly onStrokeCancel?: () => void;
  readonly onEdgeAutoPan?: (event: MapEdgeAutoPanEvent) => void;
  readonly onTapNeighbor?: (entry: NeighborMapEntry, anchorScreenPos: ScreenPoint) => void;
  readonly onNearBorder?: () => void;
  readonly onCameraChange?: (state: MapCameraState) => void;
  readonly subscribeWheelZoom?: (listener: (event: WheelZoomEvent) => void) => () => void;
  readonly now?: () => number;
}

export interface CityMapView {
  readonly view: Container;
  readonly camera: MapCamera;
  update(deltaMs: number): void;
  resize(width: number, height: number): void;
  setNeighbors(entries: readonly NeighborMapEntry[]): void;
  /** 更新地图四边邻居标牌、跨地区口岸与 9 种边界接口圆环只读汇总。 */
  setBorderSummaries(summaries: readonly BorderEdgeSummary[]): void;
  /** 设置本城主路网淡金光高亮格集合（G2 / G2d / D3c）。 */
  setMainRoadHighlightTiles(tiles: readonly number[]): void;
  /** 设置 D3b / D3c 拖到边界时的边界格高亮与整边原因图标覆盖层。 */
  setBorderDragOverlay(state: BorderDragOverlayState | null): void;
  /** 设置 G3 货运站高亮、D4b 自动匝道虚影与 G2d 断链提示。 */
  setBorderConnectHighlight(state: BorderConnectHighlightState | null): void;
  /** 触发某接口接好瞬间 600ms 金色闪光。 */
  triggerBorderConnectedFlash(pairId: string, kind: BorderPortKind): void;
  /** 定格边界光环与闪烁至指定时刻/相位（视觉截屏专用）；传 null 恢复。 */
  setBorderFrozenTime(timeMs: number | null, pulsePhase01?: number | null): void;
  /** 44px 圆内优先拾取最近的边界接口（全城档也响应）。 */
  hitTestBorderPort(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): BorderPortHitResult | null;
  setSimSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void;
  refreshRoadOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void;
  setBuildPreview(preview: RoadLayerPreviewInput | null): void;
  setPopulationViewMode(mode: PopulationViewMode): void;
  setPopulationOverlayFrozenTime(timeMs: number | null): void;
  /** 切换数据视图；`traffic` 画三色负荷和楼的出入口箭头，`metro` 露出地下。 */
  setDataView(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode): void;
  /** 设置 C2 / C2a / C2b 经济着色覆盖数据；传 null 清除。 */
  setEconomyOverlay(data: EconomyOverlayData | null): void;
  /** 设置 F7 货运视图只读模型；传 null 关闭 F7 叠加层。 */
  setFreightViewModel(model: FreightViewModel | null): void;
  /** 定格或恢复 F7 货运流动箭头动画相位（`0..1`，传 `0.5` 为稳态帧，`null` 恢复 2,000 ms 循环）。 */
  setFreightAnimationPhase(phase01: number | null): void;
  /** 设置或清除 E10 选中交通枢纽的货流高亮。 */
  setHubFlowHighlight(highlight: HubFlowHighlightInput | null): void;
  /** 调税后在对应分区楼顶触发简短小图标上浮反馈。 */
  triggerTaxFeedback(affectedClasses: readonly (keyof TaxRateByClass)[], tier: PolicyTier): void;
  /** 交通视图的分项（F1）；货运分项在外来车流为空时不画线。 */
  setTrafficSubMode(subMode: TrafficSubMode): void;
  /** 选中对象的车流线（E5）；传 null 清掉。 */
  setFlowLines(lines: readonly TrafficFlowLine[] | null): void;
  /** 选中的公交线（E9），画出它的走向；传 null 取消。 */
  setSelectedTransitLine(lineId: number | null): void;
  setServiceOverlayFrozenTime(timeMs: number | null): void;
  /** 箭头、拥堵闪烁、地下显现和路上的车定在某一时刻，截图时用；传 null 恢复走动。 */
  setTransportFrozenTime(timeMs: number | null): void;
  /** 设置画质档位：流畅档在街道档以外不画车和粒子。 */
  setGraphicsQuality(quality: GraphicsQuality): void;
  /** 被点的楼或农田，描金边；交通视图里还画出这栋楼的出入口箭头。传 null 取消。 */
  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void;
  setSelectedFacility(highlight: SelectedFacilityHighlight | null): void;
  /** 被点的路口（E8）：亮出换成环岛要占的地，要拆的楼描红。传 null 取消。 */
  setSelectedJunction(conversion: IntersectionConversionPreview | null): void;
  setHighlightedEmptyZoneTiles(tiles: readonly number[] | null): void;
  getVisibleTileBounds(): TileViewportBounds;
  screenToTile(screenX: number, screenY: number): TilePoint;
  tileToScreen(tileX: number, tileY: number, elevated?: boolean): ScreenPoint;
  getPreviewHandleScreenMarkers(): PreviewHandleScreenMarker[];
  hitTestPreviewHandle(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): PreviewHandleScreenMarker | null;
  getPreviewIntersectionScreenMarkers(): PreviewIntersectionScreenMarker[];
  hitTestPreviewIntersection(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): PreviewIntersectionScreenMarker | null;
  markChunkDirty(cx: number, cy: number): void;
  cancelPointer(pointerId: number | null): void;
  flyToOverview(): void;
  /** 平滑飞行镜头至指定地块中心（用于 H2 站内信坐标跳转与边界接口飞行）。 */
  flyToTile(tileX: number, tileY: number, zoom?: number, durationMs?: number): void;
  setCameraInstant(wx: number, wy: number, zoom: number): void;
  getRenderStats(): CityMapRenderStats;
  destroy(): void;
}
