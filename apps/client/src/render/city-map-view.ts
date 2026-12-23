import type { TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Rectangle } from 'pixi.js';
import type { DataViewMode, ServiceViewSubMode } from '../game/build-catalog';
import type { TileViewportBounds } from '../game/build-facility-helpers';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { NeighborMapEntry } from '../game/neighbor-loader';
import type { Viewport, WheelZoomEvent } from '../platform/types';
import {
  buildBakedBuildingColorLookup,
  BuildingLayer,
  type BuildingLayerStats,
} from './building-layer';
import { ChunkAtlasMap, computeVisibleChunks } from './chunk-atlas';
import {
  CHUNK_TILES,
  isViewportNearBorder,
  MAP_SIZE,
  MapCamera,
  type MapCameraState,
  type MapRenderMode,
  type ScreenPoint,
  type TilePoint,
  type ZoomTier,
} from './map-camera';
import {
  attachMapGestures,
  type MapEdgeAutoPanEvent,
  type MapPanStartEvent,
  type MapStrokeEvent,
  type MapTapEvent,
} from './map-gesture';
import { NeighborGrayMap } from './neighbor-gray-map';
import {
  PopulationOverlay,
  type PopulationOverlayStats,
  type PopulationViewMode,
} from './population-overlay';
import { withBakedRailColors } from './rail-draw';
import {
  buildBakedRoadColorLookup,
  ELEVATED_VISUAL_OFFSET_Y,
  type PreviewHandleScreenMarker,
  type PreviewIntersectionScreenMarker,
  RoadLayer,
  type RoadLayerPreviewInput,
  type RoadLayerStats,
  tileCenterToWorld,
  worldToTileWithElevation,
} from './road-layer';
import { collectDangerBuildingIds } from './road-overlay-draw';
import {
  type SelectedFacilityHighlight,
  ServiceOverlay,
  type ServiceOverlayStats,
} from './service-overlays';
import type { TrafficSubMode } from './traffic-overlay';
import { TransportLayers, type TransportLayerStats } from './transport-layers';

export type { SelectedFacilityHighlight, ServiceOverlayStats } from './service-overlays';
export type { TrafficSubMode } from './traffic-overlay';

/** 画路/刷子拖入边缘 16 px 区域时的缓慢自动平移速度（逻辑像素/秒）。 */
const EDGE_AUTO_PAN_SPEED_PX_PER_SEC = 180;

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
  readonly transport: TransportLayerStats;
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
  setSimSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void;
  refreshRoadOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void;
  setBuildPreview(preview: RoadLayerPreviewInput | null): void;
  setPopulationViewMode(mode: PopulationViewMode): void;
  setPopulationOverlayFrozenTime(timeMs: number | null): void;
  /** 切换数据视图；`traffic` 画三色负荷，`metro` 露出地下。 */
  setDataView(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode): void;
  /** 交通视图的分项（F1）；货运分项在外来车流为空时不画线。 */
  setTrafficSubMode(subMode: TrafficSubMode): void;
  /** 选中对象的车流线（E5）；传 null 清掉。 */
  setFlowLines(lines: readonly TrafficFlowLine[] | null): void;
  /** 选中的公交线（E9），画出它的走向；传 null 取消。 */
  setSelectedTransitLine(lineId: number | null): void;
  setServiceOverlayFrozenTime(timeMs: number | null): void;
  /** 箭头、拥堵闪烁、地下显现和路上的车定在某一时刻，截图时用；传 null 恢复走动。 */
  setTransportFrozenTime(timeMs: number | null): void;
  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void;
  setSelectedFacility(highlight: SelectedFacilityHighlight | null): void;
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
  setCameraInstant(wx: number, wy: number, zoom: number): void;
  getRenderStats(): CityMapRenderStats;
  destroy(): void;
}

class CityMapViewController implements CityMapView {
  readonly view = new Container();
  readonly camera: MapCamera;
  private readonly options: CityMapViewOptions;
  private readonly terrain: TerrainData;
  private readonly chunkMap: ChunkAtlasMap;
  private readonly roadLayer: RoadLayer;
  private readonly buildingLayer: BuildingLayer;
  private readonly populationOverlay: PopulationOverlay;
  private readonly serviceOverlay: ServiceOverlay;
  private readonly transport: TransportLayers;
  private readonly neighborMap: NeighborGrayMap;
  private readonly hitLayer = new Container();
  private readonly worldContainer = new Container();
  private readonly groundContainer = new Container();
  private readonly pointerCancelListeners = new Set<(pointerId: number | null) => void>();
  private readonly bakedBuildingColorTable = new Int32Array(MAP_SIZE * MAP_SIZE);
  private readonly detachGestures: () => void;
  private edgePanDir: { dirX: -1 | 0 | 1; dirY: -1 | 0 | 1 } = { dirX: 0, dirY: 0 };
  private destroyed = false;
  private wasNearBorder = false;
  private frameDirty = false;
  private hasAppliedNonEmptySnapshot = false;

  constructor(options: CityMapViewOptions) {
    this.options = options;
    this.terrain = options.terrain;
    this.view.label = 'city-map-view';

    this.camera = new MapCamera(options.viewport);
    this.chunkMap = new ChunkAtlasMap(options.terrain);
    this.roadLayer = new RoadLayer(options.terrain);
    this.buildingLayer = new BuildingLayer(options.terrain);
    this.populationOverlay = new PopulationOverlay(options.terrain);
    this.serviceOverlay = new ServiceOverlay(options.terrain);
    this.transport = new TransportLayers(options.terrain, {
      ground: this.groundContainer,
      roads: this.roadLayer.view,
    });
    this.neighborMap = new NeighborGrayMap({
      ...(options.onTapNeighbor ? { onTapNeighbor: options.onTapNeighbor } : {}),
      ...(options.isOverlayOpen ? { isOverlayOpen: options.isOverlayOpen } : {}),
      ...(options.isInteractionDisabled
        ? { isInteractionDisabled: options.isInteractionDisabled }
        : {}),
      ...(options.onDismissOverlay ? { onDismissOverlay: options.onDismissOverlay } : {}),
      onBadgePointerHandled: (pointerId) => {
        this.emitGesturePointerCancel(pointerId);
      },
      ...(options.now ? { now: options.now } : {}),
    });

    this.hitLayer.label = 'city-map-hit-layer';
    this.hitLayer.eventMode = 'static';
    this.hitLayer.hitArea = new Rectangle(0, 0, options.viewport.width, options.viewport.height);

    this.assembleWorld();

    this.neighborMap.badgeLayer.label = 'city-map-neighbor-badges';
    this.view.addChild(
      this.hitLayer,
      this.transport.backdrop,
      this.worldContainer,
      this.neighborMap.badgeLayer,
    );

    this.detachGestures = this.bindGestures(options);
    this.syncFrame();
  }

  /**
   * 从下往上：地面（邻居灰底 → 地形与分区底色 → 道路/铁轨/桥 → 路上的车 → 楼宇与设施），
   * 再是地下线路、交通视图、公交线和虚影，最上面是人口视图、服务类视图与设施预览。
   */
  private assembleWorld(): void {
    this.worldContainer.label = 'city-map-world';
    this.worldContainer.eventMode = 'none';
    this.groundContainer.label = 'city-map-ground';
    this.groundContainer.addChild(
      this.neighborMap.worldLayer,
      this.chunkMap.view,
      this.roadLayer.view,
      this.transport.vehicles.view,
      this.buildingLayer.view,
    );
    this.worldContainer.addChild(
      this.groundContainer,
      this.transport.transit.undergroundView,
      this.transport.traffic.view,
      this.transport.transit.surfaceView,
      this.populationOverlay.view,
      this.serviceOverlay.view,
    );
  }

  private emitGesturePointerCancel(pointerId: number | null): void {
    for (const listener of this.pointerCancelListeners) {
      listener(pointerId);
    }
  }

  private bindGestures(options: CityMapViewOptions): () => void {
    return attachMapGestures(this.view, this.camera, {
      viewport: () => this.camera.getViewport(),
      resolveTile: (wx, wy) => worldToTileWithElevation(this.terrain, wx, wy),
      isOverlayOpen: options.isOverlayOpen,
      isInteractionDisabled: options.isInteractionDisabled,
      isBuildStrokeMode: options.isBuildStrokeMode,
      onDismissOverlay: options.onDismissOverlay,
      onTap: options.onTapMap,
      onPanStart: options.onPanStart,
      onPanEnd: options.onPanEnd,
      shouldAcceptStroke: options.shouldAcceptStroke,
      onStrokeStart: options.onStrokeStart,
      onStrokeMove: options.onStrokeMove,
      onStrokeEnd: options.onStrokeEnd,
      onStrokeCancel: options.onStrokeCancel,
      onEdgeAutoPan: (event) => {
        this.edgePanDir = { dirX: event.dirX, dirY: event.dirY };
        options.onEdgeAutoPan?.(event);
      },
      subscribeWheelZoom: options.subscribeWheelZoom,
      subscribePointerCancel: (listener) => {
        this.pointerCancelListeners.add(listener);
        return () => {
          this.pointerCancelListeners.delete(listener);
        };
      },
      onCameraChange: () => {
        this.syncFrame();
        options.onCameraChange?.(this.camera.getState());
      },
    });
  }

  private syncFrame(): void {
    if (this.destroyed) return;
    const state = this.camera.getState();
    const { width, height } = this.camera.getViewport();

    this.worldContainer.scale.set(state.zoom, state.zoom);
    this.worldContainer.position.set(
      width / 2 - state.worldX * state.zoom,
      height / 2 - state.worldY * state.zoom,
    );

    const bounds = this.camera.getViewportWorldBounds();
    const visibleChunks = computeVisibleChunks(bounds, 1);
    this.chunkMap.update(bounds, state.renderMode);
    this.roadLayer.update(visibleChunks, state.renderMode);
    this.buildingLayer.update(visibleChunks, state.renderMode);
    this.populationOverlay.update(visibleChunks);
    this.serviceOverlay.update(visibleChunks);
    this.transport.updateView(this.camera);
    this.neighborMap.updateScreenLayout(this.camera);

    const nearBorder = isViewportNearBorder(bounds);
    if (nearBorder && !this.wasNearBorder) {
      this.wasNearBorder = true;
      this.options.onNearBorder?.();
    } else if (!nearBorder) {
      this.wasNearBorder = false;
    }
  }

  private applyEdgeAutoPan(deltaMs: number): boolean {
    if (this.edgePanDir.dirX === 0 && this.edgePanDir.dirY === 0) return false;
    const stepPx = (Math.max(0, deltaMs) / 1_000) * EDGE_AUTO_PAN_SPEED_PX_PER_SEC;
    this.camera.panByScreenDelta(-this.edgePanDir.dirX * stepPx, -this.edgePanDir.dirY * stepPx);
    return true;
  }

  update(deltaMs: number): void {
    if (this.destroyed) return;
    const edgeMoved = this.applyEdgeAutoPan(deltaMs);
    const animMoved = this.camera.step(deltaMs);
    const moved = edgeMoved || animMoved;
    this.buildingLayer.tick(deltaMs);
    this.populationOverlay.tick(deltaMs);
    this.serviceOverlay.tick(deltaMs);
    this.transport.tick(deltaMs);
    if (moved || this.frameDirty) {
      this.frameDirty = false;
      this.syncFrame();
      if (moved) {
        this.options.onCameraChange?.(this.camera.getState());
      }
      return;
    }
    this.chunkMap.flushDirty();
  }

  resize(width: number, height: number): void {
    if (this.destroyed) return;
    this.camera.setViewport(width, height);
    this.hitLayer.hitArea = new Rectangle(0, 0, Math.max(1, width), Math.max(1, height));
    this.syncFrame();
  }

  setNeighbors(entries: readonly NeighborMapEntry[]): void {
    if (this.destroyed) return;
    this.neighborMap.setNeighbors(entries);
    this.neighborMap.updateScreenLayout(this.camera);
  }

  refreshRoadOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.roadLayer.refreshOverlay(snapshot);
    this.buildingLayer.refreshOverlay(snapshot);
    this.populationOverlay.setSnapshot(snapshot);
    this.serviceOverlay.setSnapshot(snapshot);
    this.transport.setSnapshot(snapshot);
  }

  setSimSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void {
    if (this.destroyed) return;
    if (dirtyChunks?.length === 0) {
      this.refreshRoadOverlay(snapshot);
      return;
    }
    this.applyFullSimSnapshot(snapshot, dirtyChunks);
  }

  private applyFullSimSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void {
    this.chunkMap.setOverlay(
      snapshot
        ? {
            clearedForestBits: snapshot.clearedForestBits,
            zoneGrid: snapshot.zoneGrid,
            densityGrid: snapshot.densityGrid,
            getBakedRoadColor: withBakedRailColors(snapshot, buildBakedRoadColorLookup(snapshot)),
            getBakedBuildingColor: buildBakedBuildingColorLookup(
              snapshot,
              this.bakedBuildingColorTable,
            ),
          }
        : null,
    );
    this.roadLayer.setSnapshot(snapshot, dirtyChunks);
    this.buildingLayer.setSnapshot(snapshot, dirtyChunks);
    this.populationOverlay.setSnapshot(snapshot);
    this.serviceOverlay.setSnapshot(snapshot);
    this.transport.setSnapshot(snapshot);
    if (dirtyChunks) {
      for (const chunk of dirtyChunks) {
        this.chunkMap.markChunkDirty(chunk.cx, chunk.cy);
      }
    } else {
      this.chunkMap.markAllChunksDirty();
    }
    const shouldSyncNow =
      !this.hasAppliedNonEmptySnapshot || dirtyChunks === undefined || dirtyChunks.length > 0;
    this.hasAppliedNonEmptySnapshot = snapshot !== null;
    if (this.camera.getState().renderMode !== 'detailed') return;
    if (shouldSyncNow) {
      this.frameDirty = false;
      this.syncFrame();
    } else {
      this.frameDirty = true;
    }
  }

  setBuildPreview(preview: RoadLayerPreviewInput | null): void {
    if (this.destroyed) return;
    this.roadLayer.setPreview(preview);
    this.buildingLayer.setBuildPreview(
      preview
        ? {
            zonePreview: preview.zonePreview ?? null,
            zoneDemolishPreview: preview.zoneDemolishPreview ?? null,
            extraDangerBuildingIds: [...collectDangerBuildingIds(preview)],
          }
        : null,
    );
    this.serviceOverlay.setBuildPreview(
      preview
        ? {
            facilityPlacePreview: preview.facilityPlacePreview ?? null,
            facilityBrushPreview: preview.facilityBrushPreview ?? null,
            facilityDemolishPreview: preview.facilityDemolishPreview ?? null,
            facilityValidHighlightTiles: preview.facilityValidHighlightTiles,
          }
        : null,
    );
    this.transport.setPreview(preview);
    this.transport.updateView(this.camera);
  }

  setPopulationViewMode(mode: PopulationViewMode): void {
    if (this.destroyed) return;
    this.populationOverlay.setMode(mode);
  }

  setPopulationOverlayFrozenTime(timeMs: number | null): void {
    if (this.destroyed) return;
    this.populationOverlay.setFrozenTimeMs(timeMs);
  }

  setDataView(mode: DataViewMode, serviceSubMode?: ServiceViewSubMode): void {
    if (this.destroyed) return;
    this.serviceOverlay.setDataView(mode, serviceSubMode);
    this.transport.setDataView(mode);
    this.transport.updateView(this.camera);
    if (mode !== 'population' && this.populationOverlay.getMode() !== 'off') {
      this.populationOverlay.setMode('off');
    }
  }

  setTrafficSubMode(subMode: TrafficSubMode): void {
    if (this.destroyed) return;
    this.transport.setTrafficSubMode(subMode);
  }

  setFlowLines(lines: readonly TrafficFlowLine[] | null): void {
    if (this.destroyed) return;
    this.transport.setFlowLines(lines);
  }

  setSelectedTransitLine(lineId: number | null): void {
    if (this.destroyed) return;
    this.transport.transit.setSelectedLine(lineId);
  }

  setServiceOverlayFrozenTime(timeMs: number | null): void {
    if (this.destroyed) return;
    this.serviceOverlay.setFrozenTimeMs(timeMs);
    this.buildingLayer.setFrozenTimeMs(timeMs);
  }

  setTransportFrozenTime(timeMs: number | null): void {
    if (this.destroyed) return;
    this.transport.setFrozenTime(timeMs);
  }

  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void {
    if (this.destroyed) return;
    this.buildingLayer.setSelectedBuilding(buildingId, tiles);
  }

  setSelectedFacility(highlight: SelectedFacilityHighlight | null): void {
    if (this.destroyed) return;
    this.serviceOverlay.setSelectedFacility(highlight);
  }

  setHighlightedEmptyZoneTiles(tiles: readonly number[] | null): void {
    if (this.destroyed) return;
    this.buildingLayer.setHighlightedEmptyZoneTiles(tiles);
  }

  getVisibleTileBounds(): TileViewportBounds {
    const visible = computeVisibleChunks(this.camera.getViewportWorldBounds(), 0);
    if (visible.length === 0) {
      return { minX: 0, maxX: MAP_SIZE - 1, minY: 0, maxY: MAP_SIZE - 1 };
    }
    let minCx = 16;
    let maxCx = 0;
    let minCy = 16;
    let maxCy = 0;
    for (const chunk of visible) {
      if (chunk.cx < minCx) minCx = chunk.cx;
      if (chunk.cx > maxCx) maxCx = chunk.cx;
      if (chunk.cy < minCy) minCy = chunk.cy;
      if (chunk.cy > maxCy) maxCy = chunk.cy;
    }
    return {
      minX: Math.max(0, minCx * CHUNK_TILES),
      maxX: Math.min(MAP_SIZE - 1, (maxCx + 1) * CHUNK_TILES - 1),
      minY: Math.max(0, minCy * CHUNK_TILES),
      maxY: Math.min(MAP_SIZE - 1, (maxCy + 1) * CHUNK_TILES - 1),
    };
  }

  screenToTile(screenX: number, screenY: number): TilePoint {
    const world = this.camera.screenToWorld(screenX, screenY);
    return worldToTileWithElevation(this.terrain, world.x, world.y);
  }

  tileToScreen(tileX: number, tileY: number, elevated = false): ScreenPoint {
    const lift = elevated ? ELEVATED_VISUAL_OFFSET_Y : 0;
    const world = tileCenterToWorld(this.terrain, tileX, tileY, lift);
    return this.camera.worldToScreen(world.x, world.y);
  }

  getPreviewHandleScreenMarkers(): PreviewHandleScreenMarker[] {
    return this.roadLayer.getPreviewHandleScreenMarkers(this.camera);
  }

  hitTestPreviewHandle(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): PreviewHandleScreenMarker | null {
    return this.roadLayer.hitTestPreviewHandle(screenX, screenY, this.camera, hitRadiusPx);
  }

  getPreviewIntersectionScreenMarkers(): PreviewIntersectionScreenMarker[] {
    return this.roadLayer.getPreviewIntersectionScreenMarkers(this.camera);
  }

  hitTestPreviewIntersection(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): PreviewIntersectionScreenMarker | null {
    return this.roadLayer.hitTestPreviewIntersection(screenX, screenY, this.camera, hitRadiusPx);
  }

  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed) return;
    this.chunkMap.markChunkDirty(cx, cy);
    this.roadLayer.markChunkDirty(cx, cy);
    this.buildingLayer.markChunkDirty(cx, cy);
    if (this.camera.getState().renderMode === 'detailed') {
      this.frameDirty = true;
    }
  }

  cancelPointer(pointerId: number | null): void {
    if (this.destroyed) return;
    this.edgePanDir = { dirX: 0, dirY: 0 };
    this.emitGesturePointerCancel(pointerId);
    this.neighborMap.cancelPointer(pointerId);
  }

  flyToOverview(): void {
    if (this.destroyed) return;
    this.camera.flyToOverview();
  }

  setCameraInstant(wx: number, wy: number, zoom: number): void {
    if (this.destroyed) return;
    this.camera.setInstant(wx, wy, zoom);
    this.syncFrame();
    this.options.onCameraChange?.(this.camera.getState());
  }

  getRenderStats(): CityMapRenderStats {
    const cam = this.camera.getState();
    const atlas = this.chunkMap.getStats();
    return {
      renderMode: cam.renderMode,
      visibleChunkCount: atlas.visibleChunkCount,
      atlasWidth: atlas.atlasWidth,
      atlasHeight: atlas.atlasHeight,
      zoom: cam.zoom,
      zoomTier: cam.zoomTier,
      roadLayer: this.roadLayer.getStats(),
      buildingLayer: this.buildingLayer.getStats(),
      populationOverlay: this.populationOverlay.getStats(),
      serviceOverlay: this.serviceOverlay.getStats(),
      transport: this.transport.getStats(),
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.edgePanDir = { dirX: 0, dirY: 0 };
    this.detachGestures();
    this.pointerCancelListeners.clear();
    this.chunkMap.destroy();
    this.roadLayer.destroy();
    this.buildingLayer.destroy();
    this.populationOverlay.destroy();
    this.serviceOverlay.destroy();
    this.transport.destroy();
    this.neighborMap.destroy();
    this.view.destroy({ children: true });
  }
}

/**
 * 主城 2.5D 交互地图容器：组装无旋转镜头、16×16 分块与 2048×2048 预画图集、
 * 道路/铁轨/工地/交互虚影层、2.5D 楼宇层、线路与交通视图、F4 人口岗位覆盖层、邻居灰色画面及统一手势控制器。
 */
export function createCityMapView(options: CityMapViewOptions): CityMapView {
  return new CityMapViewController(options);
}
