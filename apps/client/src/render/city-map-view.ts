import type { BorderPortKind, PolicyTier, TaxRateByClass } from '@city-link/protocol';
import type { IntersectionConversionPreview, TrafficFlowLine } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Rectangle } from 'pixi.js';
import type { BorderEdgeSummary } from '../game/border-selectors';
import type { DataViewMode, ServiceViewSubMode } from '../game/build-catalog';
import type { GraphicsQuality } from '../game/client-settings';
import type { TileViewportBounds } from '../game/build-facility-helpers';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { EconomyOverlayData } from '../game/economy-controller';
import type { NeighborMapEntry } from '../game/neighbor-loader';
import type { FreightViewModel } from '../game/trade-controller';
import {
  type BorderConnectHighlightState,
  type BorderDragOverlayState,
  BorderOverlay,
  type BorderPortHitResult,
} from './border-overlay';
import { BuildingLayer } from './building-layer';
import { ChunkAtlasMap } from './chunk-atlas';
import { computeVisibleChunks, createScreenTest } from './chunk-bounds';
import type { CityMapRenderStats, CityMapView, CityMapViewOptions } from './city-map-types';
import { EconomyOverlay } from './economy-overlay';
import {
  FREIGHT_DEFAULT_FROZEN_PHASE,
  FreightOverlay,
  type HubFlowHighlightInput,
} from './freight-overlay';
import {
  CHUNK_TILES,
  FLY_TO_DURATION_MS,
  isViewportNearBorder,
  MAP_SIZE,
  MapCamera,
  type ScreenPoint,
  type TilePoint,
  ZOOM_TIERS,
} from './map-camera';
import { attachMapGestures } from './map-gesture';
import { NeighborGrayMap } from './neighbor-gray-map';
import { PopulationOverlay, type PopulationViewMode } from './population-overlay';
import {
  ELEVATED_VISUAL_OFFSET_Y,
  type PreviewHandleScreenMarker,
  type PreviewIntersectionScreenMarker,
  RoadLayer,
  type RoadLayerPreviewInput,
  tileCenterToWorld,
  worldToTileWithElevation,
} from './road-layer';
import { collectDangerBuildingIds } from './road-overlay-draw';
import { type SelectedFacilityHighlight, ServiceOverlay } from './service-overlays';
import { buildTerrainOverlay } from './terrain-overlay';
import type { TrafficSubMode } from './traffic-overlay';
import { TransportLayers } from './transport-layers';

export type {
  BorderConnectHighlightState,
  BorderDragOverlayState,
  BorderOverlayStats,
  BorderPortHitResult,
} from './border-overlay';
export type { CityMapRenderStats, CityMapView, CityMapViewOptions } from './city-map-types';
export type { FreightOverlayStats, HubFlowHighlightInput } from './freight-overlay';
export type { SelectedFacilityHighlight, ServiceOverlayStats } from './service-overlays';
export type { TrafficSubMode } from './traffic-overlay';

/** 画路/刷子拖入边缘 16 px 区域时的缓慢自动平移速度（逻辑像素/秒）。 */
const EDGE_AUTO_PAN_SPEED_PX_PER_SEC = 180;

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
  private readonly economyOverlay: EconomyOverlay;
  private readonly freightOverlay: FreightOverlay;
  private readonly transport: TransportLayers;
  private readonly neighborMap: NeighborGrayMap;
  private readonly borderOverlay: BorderOverlay;
  private readonly hitLayer = new Container();
  private readonly worldContainer = new Container();
  private readonly pointerCancelListeners = new Set<(pointerId: number | null) => void>();
  private readonly bakedBuildingColorTable = new Int32Array(MAP_SIZE * MAP_SIZE);
  private readonly detachGestures: () => void;
  private edgePanDir: { dirX: -1 | 0 | 1; dirY: -1 | 0 | 1 } = { dirX: 0, dirY: 0 };
  private buildPreview: RoadLayerPreviewInput | null = null;
  private selectedJunction: IntersectionConversionPreview | null = null;
  private hasBorderStubStationOverlay = false;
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
    this.economyOverlay = new EconomyOverlay(options.terrain);
    this.freightOverlay = new FreightOverlay(options.terrain);
    this.transport = new TransportLayers(options.terrain, this.roadLayer.view);
    this.buildingLayer.setStreetProps(this.transport.lamps);
    this.borderOverlay = new BorderOverlay(options.terrain);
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
      this.worldContainer,
      this.neighborMap.badgeLayer,
      this.borderOverlay.screenLayer,
      this.freightOverlay.screenLayer,
      this.economyOverlay.screenLayer,
    );

    this.detachGestures = this.bindGestures(options);
    this.syncFrame();
  }

  /**
   * 从下往上：地面（邻居灰底 → 地形与分区底色 → 道路/铁轨/桥 → 路上的车 → 红绿灯、楼宇与设施），
   * 再是地下底色和地下线路、楼的出入口箭头、交通视图、公交线和虚影、修路时的路口图标，
   * 最上面是人口视图、服务类视图与设施预览。
   */
  private assembleWorld(): void {
    this.worldContainer.label = 'city-map-world';
    this.worldContainer.eventMode = 'none';
    this.worldContainer.addChild(
      this.neighborMap.worldLayer,
      this.chunkMap.view,
      this.roadLayer.view,
      this.transport.vehicles.view,
      this.buildingLayer.view,
      this.transport.groundCover,
      this.transport.transit.undergroundView,
      this.transport.entrances.view,
      this.transport.traffic.view,
      this.transport.transit.surfaceView,
      this.roadLayer.junctionBadges,
      this.populationOverlay.view,
      this.serviceOverlay.view,
      this.economyOverlay.view,
      this.freightOverlay.worldLayer,
      this.borderOverlay.worldLayer,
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
    const nearbyChunks = computeVisibleChunks(bounds, 1);
    const isOnScreen = createScreenTest(bounds);
    this.chunkMap.update(bounds, state.renderMode);
    this.roadLayer.update(nearbyChunks, state.renderMode, isOnScreen);
    this.buildingLayer.update(nearbyChunks, state.renderMode, isOnScreen);
    this.populationOverlay.update(nearbyChunks);
    this.serviceOverlay.update(nearbyChunks);
    this.transport.updateView(this.camera);
    this.neighborMap.updateScreenLayout(this.camera);
    this.borderOverlay.updateScreenLayout(this.camera);
    this.freightOverlay.updateScreenLayout(this.camera);
    this.economyOverlay.updateScreenLayout(this.camera);

    const nearBorder = isViewportNearBorder(bounds);
    if (nearBorder && !this.wasNearBorder) {
      this.wasNearBorder = true;
      this.options.onNearBorder?.();
    } else if (!nearBorder) {
      this.wasNearBorder = false;
    }
  }

  /** 每帧在屏幕外画好一个分块，拖动地图时露出来的多半已经画好了。 */
  private prepareNearbyChunk(): void {
    if (!this.roadLayer.prepareNext()) this.buildingLayer.prepareNext();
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
    this.economyOverlay.tick(deltaMs);
    this.freightOverlay.tick(deltaMs);
    this.transport.tick(deltaMs);
    this.borderOverlay.tick(deltaMs);
    this.prepareNearbyChunk();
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

  setBorderSummaries(summaries: readonly BorderEdgeSummary[]): void {
    if (this.destroyed) return;
    this.borderOverlay.setEdgeSummaries(summaries);
  }

  setMainRoadHighlightTiles(tiles: readonly number[]): void {
    if (this.destroyed) return;
    this.borderOverlay.setMainRoadHighlightTiles(tiles);
  }

  setBorderDragOverlay(state: BorderDragOverlayState | null): void {
    if (this.destroyed) return;
    this.borderOverlay.setDragOverlay(state);
  }

  setBorderConnectHighlight(state: BorderConnectHighlightState | null): void {
    if (this.destroyed) return;
    this.borderOverlay.setConnectHighlight(state);
    const nextHasStubStation = state?.stubStationRect != null;
    if (nextHasStubStation !== this.hasBorderStubStationOverlay) {
      this.hasBorderStubStationOverlay = nextHasStubStation;
      this.syncTransportPreview();
      this.transport.updateView(this.camera);
    }
  }

  triggerBorderConnectedFlash(pairId: string, kind: BorderPortKind): void {
    if (this.destroyed) return;
    this.borderOverlay.triggerConnectedFlash(pairId, kind);
  }

  setBorderFrozenTime(timeMs: number | null, pulsePhase01?: number | null): void {
    if (this.destroyed) return;
    this.borderOverlay.setFrozenTime(timeMs, pulsePhase01);
  }

  hitTestBorderPort(
    screenX: number,
    screenY: number,
    hitRadiusPx?: number,
  ): BorderPortHitResult | null {
    if (this.destroyed) return null;
    return this.borderOverlay.hitTestPort(screenX, screenY, hitRadiusPx);
  }

  refreshRoadOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.roadLayer.refreshOverlay(snapshot);
    this.buildingLayer.refreshOverlay(snapshot);
    this.populationOverlay.setSnapshot(snapshot);
    this.serviceOverlay.setSnapshot(snapshot);
    this.economyOverlay.setSnapshot(snapshot);
    this.transport.setSnapshot(snapshot, this.roadLayer.getRoadPlan());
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
      snapshot ? buildTerrainOverlay(snapshot, this.bakedBuildingColorTable) : null,
    );
    this.roadLayer.setSnapshot(snapshot, dirtyChunks);
    this.buildingLayer.setSnapshot(snapshot, dirtyChunks);
    this.populationOverlay.setSnapshot(snapshot);
    this.serviceOverlay.setSnapshot(snapshot);
    this.economyOverlay.setSnapshot(snapshot);
    this.transport.setSnapshot(snapshot, this.roadLayer.getRoadPlan());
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
    this.buildPreview = preview;
    this.roadLayer.setPreview(preview);
    this.syncBuildingPreview();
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
    this.syncTransportPreview();
    this.transport.updateView(this.camera);
  }

  /** G3 边界货运站接线由 borderOverlay 统一绘制蓝图，避免底层重复叠加常规车站实体虚影。 */
  private syncTransportPreview(): void {
    const preview = this.buildPreview;
    this.transport.setPreview(
      preview && this.hasBorderStubStationOverlay
        ? { ...preview, railStationPreview: null }
        : preview,
    );
  }

  setSelectedJunction(conversion: IntersectionConversionPreview | null): void {
    if (this.destroyed) return;
    this.selectedJunction = conversion;
    this.roadLayer.setSelectedJunction(conversion);
    this.syncBuildingPreview();
  }

  /** 描红的楼来自两处：正在画的预览，和选中的路口换成环岛要拆的。 */
  private syncBuildingPreview(): void {
    const preview = this.buildPreview;
    this.buildingLayer.setBuildPreview({
      zonePreview: preview?.zonePreview ?? null,
      zoneDemolishPreview: preview?.zoneDemolishPreview ?? null,
      extraDangerBuildingIds: [
        ...(preview ? collectDangerBuildingIds(preview) : []),
        ...(this.selectedJunction?.expropriatedBuildingIds ?? []),
      ],
    });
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

  setEconomyOverlay(data: EconomyOverlayData | null): void {
    if (this.destroyed) return;
    this.economyOverlay.setOverlayData(data);
    this.economyOverlay.updateScreenLayout(this.camera);
  }

  setFreightViewModel(model: FreightViewModel | null): void {
    if (this.destroyed) return;
    this.freightOverlay.setFreightViewModel(model);
    this.freightOverlay.updateScreenLayout(this.camera);
  }

  setFreightAnimationPhase(phase01: number | null): void {
    if (this.destroyed) return;
    this.freightOverlay.setAnimationPhase(phase01);
  }

  setHubFlowHighlight(highlight: HubFlowHighlightInput | null): void {
    if (this.destroyed) return;
    this.freightOverlay.setHubHighlight(highlight);
  }

  triggerTaxFeedback(affectedClasses: readonly (keyof TaxRateByClass)[], tier: PolicyTier): void {
    if (this.destroyed) return;
    this.economyOverlay.triggerTaxFeedback(affectedClasses, tier);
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
    this.economyOverlay.setFrozenTimeMs(timeMs);
    this.borderOverlay.setFrozenTime(timeMs);
    this.freightOverlay.setAnimationPhase(timeMs !== null ? FREIGHT_DEFAULT_FROZEN_PHASE : null);
  }

  setGraphicsQuality(quality: GraphicsQuality): void {
    if (this.destroyed) return;
    this.transport.setGraphicsQuality(quality);
  }

  setSelectedBuilding(buildingId: number | null, tiles?: readonly number[]): void {
    if (this.destroyed) return;
    this.buildingLayer.setSelectedBuilding(buildingId, tiles);
    this.transport.entrances.setSelectedBuilding(buildingId);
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
    const columns = visible.map(({ cx }) => cx);
    const rows = visible.map(({ cy }) => cy);
    return {
      minX: Math.min(...columns) * CHUNK_TILES,
      maxX: (Math.max(...columns) + 1) * CHUNK_TILES - 1,
      minY: Math.min(...rows) * CHUNK_TILES,
      maxY: (Math.max(...rows) + 1) * CHUNK_TILES - 1,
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

  flyToTile(
    tileX: number,
    tileY: number,
    zoom = ZOOM_TIERS.street,
    durationMs = FLY_TO_DURATION_MS,
  ): void {
    if (this.destroyed) return;
    const clampedX = Math.max(0, Math.min(MAP_SIZE - 1, tileX));
    const clampedY = Math.max(0, Math.min(MAP_SIZE - 1, tileY));
    const world = tileCenterToWorld(this.terrain, clampedX, clampedY);
    this.camera.flyTo(world.x, world.y, zoom, durationMs);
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
      economyOverlay: this.economyOverlay.getStats(),
      freightOverlay: this.freightOverlay.getStats(),
      transport: this.transport.getStats(),
      borderOverlay: this.borderOverlay.getStats(),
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
    this.economyOverlay.destroy();
    this.freightOverlay.destroy();
    this.transport.destroy();
    this.borderOverlay.destroy();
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
