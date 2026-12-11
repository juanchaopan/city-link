import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Rectangle } from 'pixi.js';
import type { NeighborMapEntry } from '../game/neighbor-loader';
import type { Viewport, WheelZoomEvent } from '../platform/types';
import { ChunkAtlasMap } from './chunk-atlas';
import {
  isViewportNearBorder,
  MapCamera,
  type MapCameraState,
  type MapRenderMode,
  type ScreenPoint,
  type ZoomTier,
} from './map-camera';
import { attachMapGestures, type MapPanStartEvent, type MapTapEvent } from './map-gesture';
import { NeighborGrayMap } from './neighbor-gray-map';

export interface CityMapRenderStats {
  readonly renderMode: MapRenderMode;
  readonly visibleChunkCount: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly zoom: number;
  readonly zoomTier: ZoomTier;
}

export interface CityMapViewOptions {
  readonly terrain: TerrainData;
  readonly viewport: Pick<Viewport, 'width' | 'height'>;
  readonly isOverlayOpen?: () => boolean;
  readonly isInteractionDisabled?: () => boolean;
  readonly onDismissOverlay?: () => void;
  readonly onTapMap?: (event: MapTapEvent) => void;
  readonly onPanStart?: (event: MapPanStartEvent) => void;
  readonly onPanEnd?: () => void;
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
  private readonly chunkMap: ChunkAtlasMap;
  private readonly neighborMap: NeighborGrayMap;
  private readonly hitLayer = new Container();
  private readonly worldContainer = new Container();
  private readonly pointerCancelListeners = new Set<(pointerId: number | null) => void>();
  private readonly detachGestures: () => void;
  private destroyed = false;
  private wasNearBorder = false;
  private frameDirty = false;

  constructor(options: CityMapViewOptions) {
    this.options = options;
    this.view.label = 'city-map-view';

    this.camera = new MapCamera(options.viewport);
    this.chunkMap = new ChunkAtlasMap(options.terrain);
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

    this.worldContainer.label = 'city-map-world';
    this.worldContainer.eventMode = 'none';
    this.worldContainer.addChild(this.neighborMap.worldLayer, this.chunkMap.view);

    this.neighborMap.badgeLayer.label = 'city-map-neighbor-badges';
    this.view.addChild(this.hitLayer, this.worldContainer, this.neighborMap.badgeLayer);

    this.detachGestures = this.bindGestures(options);
    this.syncFrame();
  }

  private emitGesturePointerCancel(pointerId: number | null): void {
    for (const listener of this.pointerCancelListeners) {
      listener(pointerId);
    }
  }

  private bindGestures(options: CityMapViewOptions): () => void {
    return attachMapGestures(this.view, this.camera, {
      viewport: () => this.camera.getViewport(),
      ...(options.isOverlayOpen ? { isOverlayOpen: options.isOverlayOpen } : {}),
      ...(options.isInteractionDisabled
        ? { isInteractionDisabled: options.isInteractionDisabled }
        : {}),
      ...(options.onDismissOverlay ? { onDismissOverlay: options.onDismissOverlay } : {}),
      ...(options.onTapMap ? { onTap: options.onTapMap } : {}),
      ...(options.onPanStart ? { onPanStart: options.onPanStart } : {}),
      ...(options.onPanEnd ? { onPanEnd: options.onPanEnd } : {}),
      ...(options.subscribeWheelZoom ? { subscribeWheelZoom: options.subscribeWheelZoom } : {}),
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
    this.chunkMap.update(bounds, state.renderMode);
    this.neighborMap.updateScreenLayout(this.camera);

    const nearBorder = isViewportNearBorder(bounds);
    if (nearBorder && !this.wasNearBorder) {
      this.wasNearBorder = true;
      this.options.onNearBorder?.();
    } else if (!nearBorder) {
      this.wasNearBorder = false;
    }
  }

  update(deltaMs: number): void {
    if (this.destroyed) return;
    const moved = this.camera.step(deltaMs);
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

  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed) return;
    this.chunkMap.markChunkDirty(cx, cy);
    if (this.camera.getState().renderMode === 'detailed') {
      this.frameDirty = true;
    }
  }

  cancelPointer(pointerId: number | null): void {
    if (this.destroyed) return;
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
    };
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.detachGestures();
    this.pointerCancelListeners.clear();
    this.chunkMap.destroy();
    this.neighborMap.destroy();
    this.view.destroy({ children: true });
  }
}

/**
 * 主城 2.5D 交互地图容器：组装无旋转镜头、16×16 分块与 2048×2048 预画图集、
 * 邻居 4 倍降采样灰色画面（G4）及统一触控/鼠标手势控制器。
 */
export function createCityMapView(options: CityMapViewOptions): CityMapView {
  return new CityMapViewController(options);
}
