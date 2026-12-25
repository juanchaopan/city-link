import type { IntersectionConversionPreview } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { ReadonlyRoadRenderSnapshot } from '../game/city-sim-bridge';
import type { ChunkCoord, ChunkReach, ScreenTest } from './chunk-bounds';
import { ChunkedGraphics } from './chunked-graphics';
import {
  drawJunctionBadges,
  drawJunctionFootprints,
  listBadgedJunctions,
  listJunctionFootprints,
} from './junction-overlay';
import { CHUNKS_PER_AXIS, type MapCamera, type MapRenderMode } from './map-camera';
import type { RoadPlan } from './road-approach';
import { drawUpperChunk, indexRoadChunks, type RoadChunkIndex } from './road-chunk-index';
import { drawRoadWorkTile } from './road-draw-built';
import { redrawRoadOverlay, type RoadLayerPreviewInput } from './road-overlay-draw';
import { RoadPlanTracker } from './road-plan-tracker';
import {
  DEFAULT_MARKER_HIT_RADIUS_PX,
  findNearestMarker,
  listHandleMarkers,
  listIntersectionMarkers,
  type PreviewHandleScreenMarker,
  type PreviewIntersectionScreenMarker,
} from './road-preview-markers';
import { ELEVATED_VISUAL_OFFSET_Y } from './road-projection';
import { ROAD_SECTION } from './road-spec';
import { drawRoadSurface, ROAD_SURFACE_LAYERS, surfaceToWorld } from './road-surface-draw';

export { BAKED_ROAD_COLOR, buildBakedRoadColorLookup } from './baked-road-color';
export type { RoadLayerPreviewInput } from './road-overlay-draw';
export type {
  PreviewHandleScreenMarker,
  PreviewIntersectionScreenMarker,
} from './road-preview-markers';
export {
  chunkIndexOfTile,
  ELEVATED_VISUAL_OFFSET_Y,
  isTerrainRiverTile,
  makeIsoDiamondQuad,
  sampleTileHeightInfo,
  tileCenterToWorld,
  worldToTileWithElevation,
} from './road-projection';

/** 环岛和它外面的人行道最多伸出两格，高架最高。 */
export const ROAD_REACH: ChunkReach = {
  tilesBefore: 2,
  tilesAfter: 2,
  rise: ELEVATED_VISUAL_OFFSET_Y,
};

/** 道路渲染层统计（用于性能回归与单测校验）。 */
export interface RoadLayerStats {
  readonly activeChunkGraphicsCount: number;
  readonly visibleChunkGraphicsCount: number;
  readonly dirtyChunkCount: number;
  readonly hasPreview: boolean;
  readonly flashCount: number;
}

/**
 * 256×256 道路、铁轨、道口、坡/桥/跨线桥、路口、匝道/立交、工地与建造虚影渲染层。
 *
 * 路面按人行道、路缘、车道、标线一层层叠，每层再按 16×16 分块延迟创建 `Graphics`，
 * 这样隔壁分块的人行道也不会盖住这边的车道。只读 `game` 状态快照，绝不修改 `game` 状态。
 */
export class RoadLayer {
  readonly view = new Container();
  /** 修路时的路口图标；要点得到，由地图画在楼的上面。 */
  readonly junctionBadges = new Graphics();
  private readonly terrain: TerrainData;
  private readonly builtLayer = new Container();
  private readonly surfaceLayers = ROAD_SURFACE_LAYERS.map((name) => ({
    name,
    graphics: new ChunkedGraphics(`city-road-${name}`),
  }));
  private readonly upperLayer = new ChunkedGraphics('city-road-upper');
  private readonly footprintGraphics = new Graphics();
  private readonly overlayGraphics = new Graphics();
  private readonly dirtyChunks = new Set<number>();
  private readonly tracker: RoadPlanTracker;
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private preview: RoadLayerPreviewInput | null = null;
  private selectedJunction: IntersectionConversionPreview | null = null;
  private index: RoadChunkIndex = indexRoadChunks(null);
  /** 屏幕外面挨着的分块，趁空先画好。 */
  private upcoming: readonly number[] = [];
  private visibleChunkGraphicsCount = 0;
  private overlayDirty = false;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.tracker = new RoadPlanTracker(terrain);
    this.view.label = 'city-road-layer';
    this.builtLayer.label = 'city-road-built-chunks';
    this.footprintGraphics.label = 'city-junction-footprint';
    this.overlayGraphics.label = 'city-road-overlay';
    this.junctionBadges.label = 'city-junction-badges';
    this.builtLayer.addChild(...this.listLayers().map(({ view }) => view));
    this.view.addChild(this.footprintGraphics, this.builtLayer, this.overlayGraphics);
  }

  private listLayers(): ChunkedGraphics[] {
    return [...this.surfaceLayers.map(({ graphics }) => graphics), this.upperLayer];
  }

  /** 普通路和路口的几何：每条进路的停车线、车道和环岛的位置。 */
  getRoadPlan(): RoadPlan {
    return this.tracker.plan;
  }

  /** 仅刷新动态叠层（工地进度、完工闪光等），不重建分块索引也不标脏分块。 */
  refreshOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.snapshot = snapshot;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /**
   * 更新只读模拟快照，标脏涉及分块与动态叠层；显式空数组 `[]` 仅刷新动态叠层。
   *
   * 普通路画出来的样子变了的分块不用传进来，由这里对比找出。
   */
  setSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void {
    if (this.destroyed) return;
    if (dirtyChunks?.length === 0) {
      this.refreshOverlay(snapshot);
      return;
    }
    if (!dirtyChunks) this.markAllDirty();
    this.snapshot = snapshot;
    this.index = indexRoadChunks(snapshot);
    for (const idx of this.tracker.sync(snapshot, this.index.endpointLinks)) {
      this.dirtyChunks.add(idx);
    }
    if (dirtyChunks) for (const { cx, cy } of dirtyChunks) this.markChunkDirty(cx, cy);
    else this.markAllDirty();

    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  private markAllDirty(): void {
    for (const idx of this.tracker.listChunks()) this.dirtyChunks.add(idx);
    for (const idx of this.index.byChunk.keys()) this.dirtyChunks.add(idx);
  }

  /** 更新建造/拆除交互预览（虚影、把手、路口图标和占地、匝道/立交、清森林与征收高亮）。 */
  setPreview(preview: RoadLayerPreviewInput | null): void {
    if (this.destroyed) return;
    this.preview = preview;
    this.redrawJunctionHints();
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 选中一个路口（E8），亮出换成环岛要占的地；传 null 取消。 */
  setSelectedJunction(conversion: IntersectionConversionPreview | null): void {
    if (this.destroyed || this.selectedJunction === conversion) return;
    this.selectedJunction = conversion;
    this.redrawJunctionHints();
  }

  private redrawJunctionHints(): void {
    this.footprintGraphics.clear();
    this.junctionBadges.clear();
    const plan = this.preview?.roadPreview ?? null;
    const footprints = listJunctionFootprints(plan, this.selectedJunction);
    drawJunctionFootprints(this.footprintGraphics, this.terrain, footprints);
    drawJunctionBadges(this.junctionBadges, this.terrain, listBadgedJunctions(this.preview));
  }

  /** 标脏指定 16×16 分块，等待可见时按需重绘。 */
  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed) return;
    if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) return;
    this.dirtyChunks.add(cy * CHUNKS_PER_AXIS + cx);
  }

  /** 画好并显示落在屏幕上的分块；附近的其余分块留给 `prepareNext`。 */
  update(
    nearbyChunks: readonly ChunkCoord[],
    renderMode: MapRenderMode,
    isOnScreen: ScreenTest = () => true,
  ): void {
    if (this.destroyed) return;
    this.redrawOverlayIfNeeded();

    this.builtLayer.visible = renderMode !== 'baked';
    if (!this.builtLayer.visible) {
      this.visibleChunkGraphicsCount = 0;
      this.upcoming = [];
      return;
    }

    const shown = new Set<number>();
    const upcoming: number[] = [];
    for (const { index } of nearbyChunks) {
      if (this.hasInterchange(index) || isOnScreen(index, ROAD_REACH)) shown.add(index);
      else upcoming.push(index);
    }
    for (const chunkIdx of shown) this.refreshChunk(chunkIdx);
    this.upcoming = upcoming;
    const isShown = (idx: number): boolean => shown.has(idx);
    for (const layer of this.listLayers()) layer.showOnly(isShown);
    this.visibleChunkGraphicsCount = [...this.collectActiveChunks()].filter(isShown).length;
  }

  /** 画好屏幕外的一个分块，返回有没有画；每帧画一块，拖动地图时就不用一次画很多。 */
  prepareNext(): boolean {
    return !this.destroyed && this.upcoming.some((chunkIdx) => this.refreshChunk(chunkIdx));
  }

  /** 匝道和立交按中心归分块，四面都可能伸出比 `ROAD_REACH` 更远。 */
  private hasInterchange(chunkIdx: number): boolean {
    return (this.index.byChunk.get(chunkIdx)?.facilities.length ?? 0) > 0;
  }

  private collectActiveChunks(): Set<number> {
    return new Set(this.listLayers().flatMap(({ chunks }) => [...chunks]));
  }

  private redrawOverlayIfNeeded(): void {
    if (!this.overlayDirty) return;
    this.overlayDirty = false;
    redrawRoadOverlay(this.overlayGraphics, this.terrain, this.snapshot, this.preview);
  }

  /** 脏的分块重画，返回有没有画。 */
  private refreshChunk(chunkIdx: number): boolean {
    if (!this.dirtyChunks.delete(chunkIdx)) return false;
    const { nodes, works } = this.tracker.chunkAt(chunkIdx);
    for (const { name, graphics } of this.surfaceLayers) {
      graphics.redraw(chunkIdx, (g) => {
        drawRoadSurface(g, name, nodes, this.tracker.plan);
        if (name !== 'marks') return;
        for (const { node, status } of works) {
          const scale = ROAD_SECTION[node.kind].walkHalf * 2;
          drawRoadWorkTile(g, surfaceToWorld(node), status, scale);
        }
      });
    }
    this.upperLayer.redraw(chunkIdx, (g) => {
      drawUpperChunk(g, this.terrain, chunkIdx, this.index);
    });
    return true;
  }

  /** 计算当前预览虚影端点把手的屏幕坐标列表（供 UI 叠加与命中测试）。 */
  getPreviewHandleScreenMarkers(camera: MapCamera): PreviewHandleScreenMarker[] {
    return listHandleMarkers(this.preview, this.terrain, camera);
  }

  /** 命中测试：判断屏幕坐标是否点中某个端点把手。 */
  hitTestPreviewHandle(
    screenX: number,
    screenY: number,
    camera: MapCamera,
    hitRadiusPx = DEFAULT_MARKER_HIT_RADIUS_PX,
  ): PreviewHandleScreenMarker | null {
    const markers = this.getPreviewHandleScreenMarkers(camera);
    return findNearestMarker(markers, screenX, screenY, hitRadiusPx);
  }

  /** 计算当前预览期新路口推荐图标的屏幕坐标列表（D3 免费红绿灯↔环岛切换）。 */
  getPreviewIntersectionScreenMarkers(camera: MapCamera): PreviewIntersectionScreenMarker[] {
    return listIntersectionMarkers(this.preview, this.terrain, camera);
  }

  /** 命中测试：判断屏幕坐标是否点中某个预览期新路口图标（D3）。 */
  hitTestPreviewIntersection(
    screenX: number,
    screenY: number,
    camera: MapCamera,
    hitRadiusPx = DEFAULT_MARKER_HIT_RADIUS_PX,
  ): PreviewIntersectionScreenMarker | null {
    const markers = this.getPreviewIntersectionScreenMarkers(camera);
    return findNearestMarker(markers, screenX, screenY, hitRadiusPx);
  }

  getStats(): RoadLayerStats {
    return {
      activeChunkGraphicsCount: this.collectActiveChunks().size,
      visibleChunkGraphicsCount: this.visibleChunkGraphicsCount,
      dirtyChunkCount: this.dirtyChunks.size,
      hasPreview: Boolean(
        this.preview?.roadPreview ??
        this.preview?.clearForestPreview ??
        this.preview?.demolishPreview,
      ),
      flashCount: this.snapshot?.completionFlashes.length ?? 0,
    };
  }

  /** 彻底销毁全部动态分块 Graphics 与叠层容器。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    for (const layer of this.listLayers()) layer.destroy();
    this.dirtyChunks.clear();
    this.junctionBadges.destroy();
    this.view.destroy({ children: true });
  }
}
