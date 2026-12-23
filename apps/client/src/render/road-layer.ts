import type { IntersectionKind } from '@city-link/sim';
import type { TerrainData } from '@city-link/terrain/codec';
import { Container, Graphics } from 'pixi.js';
import type { PathPreviewHandle } from '../game/build-controller';
import type {
  ReadonlyFacilityRenderItem,
  ReadonlyIntersectionRenderItem,
  ReadonlyRoadRenderItem,
  ReadonlyRoadRenderSnapshot,
} from '../game/city-sim-bridge';
import type { RailCrossingSite } from '../game/rail-crossing-sites';
import type { ReadonlyRailRenderItem } from '../game/transport-view';
import type { ChunkCoord } from './chunk-atlas';
import {
  CHUNK_TILES,
  CHUNKS_PER_AXIS,
  type MapCamera,
  type MapRenderMode,
  type ScreenPoint,
  TOTAL_CHUNKS,
} from './map-camera';
import {
  drawRailCrossing,
  drawRailInChunk,
  indexRailWorks,
  type RailWorkStatus,
} from './rail-draw';
import {
  type AbuttingRoadEndpointLink,
  buildAbuttingRoadEndpointMap,
  drawBuiltFacility,
  drawBuiltIntersection,
  drawBuiltRoadSegmentInChunk,
} from './road-draw-built';
import { redrawRoadOverlay, type RoadLayerPreviewInput } from './road-overlay-draw';
import { chunkIndexOfTile, ELEVATED_VISUAL_OFFSET_Y, tileCenterToWorld } from './road-projection';

export type { RoadLayerPreviewInput } from './road-overlay-draw';
export {
  BAKED_ROAD_COLOR,
  buildBakedRoadColorLookup,
  chunkIndexOfTile,
  ELEVATED_VISUAL_OFFSET_Y,
  isTerrainRiverTile,
  makeIsoDiamondQuad,
  sampleTileHeightInfo,
  tileCenterToWorld,
  worldToTileWithElevation,
} from './road-projection';

const DEFAULT_MARKER_HIT_RADIUS_PX = 22;

/** 端点把手的屏幕坐标命中项（D3、D11、D14）。 */
export interface PreviewHandleScreenMarker {
  readonly handle: PathPreviewHandle;
  readonly screenX: number;
  readonly screenY: number;
}

/** 预览期新路口图标的屏幕坐标命中项（D3）。 */
export interface PreviewIntersectionScreenMarker {
  readonly tileIndex: number;
  readonly kind: IntersectionKind;
  readonly valid: boolean;
  readonly screenX: number;
  readonly screenY: number;
}

/** 道路渲染层统计（用于性能回归与单测校验）。 */
export interface RoadLayerStats {
  readonly activeChunkGraphicsCount: number;
  readonly visibleChunkGraphicsCount: number;
  readonly dirtyChunkCount: number;
  readonly hasPreview: boolean;
  readonly flashCount: number;
}

interface ChunkRoadBucket {
  readonly tiles: Set<number>;
  readonly roads: ReadonlyRoadRenderItem[];
  readonly rails: ReadonlyRailRenderItem[];
  readonly railCrossings: RailCrossingSite[];
  readonly intersections: ReadonlyIntersectionRenderItem[];
  readonly facilities: ReadonlyFacilityRenderItem[];
}

interface IndexedSnapshotBuckets {
  readonly byChunk: Map<number, ChunkRoadBucket>;
  readonly groundNormalSet: Set<number>;
  readonly groundHighwaySet: Set<number>;
  readonly abuttingLinksByRoadId: ReadonlyMap<number, readonly AbuttingRoadEndpointLink[]>;
  readonly railWorks: ReadonlyMap<number, RailWorkStatus>;
}

function getOrCreateBucket(map: Map<number, ChunkRoadBucket>, chunkIdx: number): ChunkRoadBucket {
  const existing = map.get(chunkIdx);
  if (existing) return existing;
  const created: ChunkRoadBucket = {
    tiles: new Set<number>(),
    roads: [],
    rails: [],
    railCrossings: [],
    intersections: [],
    facilities: [],
  };
  map.set(chunkIdx, created);
  return created;
}

function indexRoadIntoChunks(
  road: ReadonlyRoadRenderItem,
  byChunk: Map<number, ChunkRoadBucket>,
  groundNormalSet: Set<number>,
  groundHighwaySet: Set<number>,
): void {
  const touchedChunks = new Set<number>();
  for (const tile of road.tiles) {
    if (!road.elevated) {
      if (road.grade === 'highway') groundHighwaySet.add(tile);
      else groundNormalSet.add(tile);
    }
    const cIdx = chunkIndexOfTile(tile);
    touchedChunks.add(cIdx);
    getOrCreateBucket(byChunk, cIdx).tiles.add(tile);
  }
  for (const cIdx of touchedChunks) {
    getOrCreateBucket(byChunk, cIdx).roads.push(road);
  }
}

function indexRailsIntoChunks(
  { rails, railCrossings }: ReadonlyRoadRenderSnapshot['transport']['lists'],
  byChunk: Map<number, ChunkRoadBucket>,
): void {
  for (const rail of rails) {
    for (const cIdx of new Set(rail.tiles.map(chunkIndexOfTile))) {
      getOrCreateBucket(byChunk, cIdx).rails.push(rail);
    }
  }
  for (const site of railCrossings) {
    const cIdx =
      Math.floor(site.y / CHUNK_TILES) * CHUNKS_PER_AXIS + Math.floor(site.x / CHUNK_TILES);
    getOrCreateBucket(byChunk, cIdx).railCrossings.push(site);
  }
}

function isRoadLayerFacility(fac: ReadonlyFacilityRenderItem): boolean {
  return (
    fac.kind === 'transport_facility' && (fac.subtype === 'ramp' || fac.subtype === 'interchange')
  );
}

function indexRoadFacilitiesIntoChunks(
  facilities: readonly ReadonlyFacilityRenderItem[],
  byChunk: Map<number, ChunkRoadBucket>,
): void {
  for (const fac of facilities) {
    if (!isRoadLayerFacility(fac)) continue;
    const cx = Math.floor((fac.anchorX + Math.floor(fac.width / 2)) / CHUNK_TILES);
    const cy = Math.floor((fac.anchorY + Math.floor(fac.depth / 2)) / CHUNK_TILES);
    if (cx >= 0 && cx < CHUNKS_PER_AXIS && cy >= 0 && cy < CHUNKS_PER_AXIS) {
      getOrCreateBucket(byChunk, cy * CHUNKS_PER_AXIS + cx).facilities.push(fac);
    }
  }
}

function indexSnapshotByChunk(snapshot: ReadonlyRoadRenderSnapshot | null): IndexedSnapshotBuckets {
  const byChunk = new Map<number, ChunkRoadBucket>();
  const groundNormalSet = new Set<number>();
  const groundHighwaySet = new Set<number>();
  if (!snapshot) {
    return {
      byChunk,
      groundNormalSet,
      groundHighwaySet,
      abuttingLinksByRoadId: new Map(),
      railWorks: new Map(),
    };
  }

  for (const road of snapshot.roads) {
    indexRoadIntoChunks(road, byChunk, groundNormalSet, groundHighwaySet);
  }
  indexRailsIntoChunks(snapshot.transport.lists, byChunk);
  const abuttingLinksByRoadId = buildAbuttingRoadEndpointMap(snapshot.roads);
  for (const inter of snapshot.intersections) {
    const cIdx = chunkIndexOfTile(inter.tileIndex);
    getOrCreateBucket(byChunk, cIdx).intersections.push(inter);
  }
  indexRoadFacilitiesIntoChunks(snapshot.facilities, byChunk);
  const railWorks = indexRailWorks(snapshot);
  return { byChunk, groundNormalSet, groundHighwaySet, abuttingLinksByRoadId, railWorks };
}

function drawChunkRoads(
  g: Graphics,
  terrain: TerrainData,
  bucket: ChunkRoadBucket,
  indexed: IndexedSnapshotBuckets,
  elevated: boolean,
): void {
  const { groundNormalSet, groundHighwaySet, abuttingLinksByRoadId } = indexed;
  const layerOf = ({ grade }: ReadonlyRoadRenderItem): number => (grade === 'highway' ? 1 : 0);
  const roads = bucket.roads
    .filter((road) => road.elevated === elevated)
    .sort((a, b) => layerOf(a) - layerOf(b));
  for (const road of roads) {
    drawBuiltRoadSegmentInChunk({
      g,
      terrain,
      road,
      chunkTiles: bucket.tiles,
      groundNormalSet,
      groundHighwaySet,
      abuttingLinks: abuttingLinksByRoadId.get(road.id),
    });
  }
}

/** 从下往上画：地面普通路、地面高速、铁轨、道口和跨线桥、路口、高架高速、匝道和立交。 */
function drawChunkBucket(
  g: Graphics,
  terrain: TerrainData,
  chunkIdx: number,
  bucket: ChunkRoadBucket,
  indexed: IndexedSnapshotBuckets,
): void {
  g.clear();
  drawChunkRoads(g, terrain, bucket, indexed, false);
  for (const rail of bucket.rails) {
    drawRailInChunk(g, terrain, rail, chunkIdx, indexed.railWorks.get(rail.id));
  }
  for (const site of bucket.railCrossings) drawRailCrossing(g, terrain, site);
  for (const inter of bucket.intersections) drawBuiltIntersection(g, terrain, inter);
  drawChunkRoads(g, terrain, bucket, indexed, true);
  for (const fac of bucket.facilities) drawBuiltFacility(g, terrain, fac);
}

/** 找出离触点最近、又在命中半径以内的标记。 */
function findNearestMarker<T extends { readonly screenX: number; readonly screenY: number }>(
  markers: readonly T[],
  screenX: number,
  screenY: number,
  hitRadiusPx: number,
): T | null {
  let best: T | null = null;
  let bestDist = hitRadiusPx;
  for (const marker of markers) {
    const dist = Math.hypot(screenX - marker.screenX, screenY - marker.screenY);
    if (dist <= bestDist) {
      bestDist = dist;
      best = marker;
    }
  }
  return best;
}

/**
 * 256×256 道路、铁轨、道口、坡/桥/跨线桥、路口、匝道/立交、工地与建造虚影渲染层。
 *
 * 严格按 16×16 分块延迟创建 `Graphics`（零逐格 Sprite），只读 `game` 状态快照，绝不修改 `game` 状态。
 */
export class RoadLayer {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly builtChunkLayer = new Container();
  private readonly overlayGraphics = new Graphics();
  private readonly chunkGraphics = new Map<number, Graphics>();
  private readonly dirtyChunks = new Set<number>();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private snapshot: ReadonlyRoadRenderSnapshot | null = null;
  private preview: RoadLayerPreviewInput | null = null;
  private indexed: IndexedSnapshotBuckets = indexSnapshotByChunk(null);
  private visibleChunkGraphicsCount = 0;
  private overlayDirty = false;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.view.label = 'city-road-layer';
    this.builtChunkLayer.label = 'city-road-built-chunks';
    this.overlayGraphics.label = 'city-road-overlay';
    this.view.addChild(this.builtChunkLayer, this.overlayGraphics);
  }

  /** 仅刷新动态叠层（工地进度、完工闪光等），不重建分块索引也不标脏分块。 */
  refreshOverlay(snapshot: ReadonlyRoadRenderSnapshot | null): void {
    if (this.destroyed) return;
    this.snapshot = snapshot;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 更新只读模拟快照，标脏涉及分块与动态叠层；显式空数组 `[]` 仅刷新动态叠层。 */
  setSnapshot(
    snapshot: ReadonlyRoadRenderSnapshot | null,
    dirtyChunks?: readonly { cx: number; cy: number }[],
  ): void {
    if (this.destroyed) return;
    if (dirtyChunks?.length === 0) {
      this.refreshOverlay(snapshot);
      return;
    }
    const prevChunkKeys = new Set(this.indexed.byChunk.keys());
    this.snapshot = snapshot;
    this.indexed = indexSnapshotByChunk(snapshot);

    if (dirtyChunks && dirtyChunks.length > 0) {
      for (const c of dirtyChunks) {
        this.markChunkDirty(c.cx, c.cy);
      }
    } else {
      for (const key of prevChunkKeys) this.dirtyChunks.add(key);
      for (const key of this.indexed.byChunk.keys()) this.dirtyChunks.add(key);
    }

    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 更新建造/拆除交互预览（虚影、把手、新路口图标、匝道/立交、清森林与征收高亮）。 */
  setPreview(preview: RoadLayerPreviewInput | null): void {
    if (this.destroyed) return;
    this.preview = preview;
    this.overlayDirty = true;
    this.redrawOverlayIfNeeded();
  }

  /** 标脏指定 16×16 分块，等待可见时按需重绘。 */
  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed) return;
    if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) return;
    this.dirtyChunks.add(cy * CHUNKS_PER_AXIS + cx);
  }

  /** 根据可见分块与渲染模式更新分块可见性并按需重绘脏块。 */
  update(visibleChunks: readonly ChunkCoord[], renderMode: MapRenderMode): void {
    if (this.destroyed) return;
    this.redrawOverlayIfNeeded();

    if (renderMode === 'baked') {
      this.builtChunkLayer.visible = false;
      this.visibleChunkGraphicsCount = 0;
      return;
    }

    this.builtChunkLayer.visible = true;
    this.visibilityMask.fill(0);
    for (const chunk of visibleChunks) {
      this.visibilityMask[chunk.index] = 1;
      if (this.dirtyChunks.has(chunk.index)) {
        this.rebuildChunkGraphics(chunk.index);
      }
    }

    let visibleCount = 0;
    for (const [idx, g] of this.chunkGraphics) {
      const isVis = this.visibilityMask[idx] === 1;
      g.visible = isVis;
      if (isVis) visibleCount += 1;
    }
    this.visibleChunkGraphicsCount = visibleCount;
  }

  private redrawOverlayIfNeeded(): void {
    if (!this.overlayDirty) return;
    this.overlayDirty = false;
    redrawRoadOverlay(this.overlayGraphics, this.terrain, this.snapshot, this.preview);
  }

  private rebuildChunkGraphics(chunkIdx: number): void {
    this.dirtyChunks.delete(chunkIdx);
    const bucket = this.indexed.byChunk.get(chunkIdx);
    const existing = this.chunkGraphics.get(chunkIdx);

    if (!bucket) {
      if (existing) {
        existing.removeFromParent();
        existing.destroy();
        this.chunkGraphics.delete(chunkIdx);
      }
      return;
    }

    const g = existing ?? new Graphics();
    if (!existing) {
      this.chunkGraphics.set(chunkIdx, g);
      this.builtChunkLayer.addChild(g);
    }
    drawChunkBucket(g, this.terrain, chunkIdx, bucket, this.indexed);
  }

  /** 计算当前预览虚影端点把手的屏幕坐标列表（供 UI 叠加与命中测试）。 */
  getPreviewHandleScreenMarkers(camera: MapCamera): PreviewHandleScreenMarker[] {
    if (!this.preview) return [];
    const lift = this.preview.roadPreview?.elevated ? ELEVATED_VISUAL_OFFSET_Y : 0;
    return this.preview.handles.map((handle) => {
      const world = tileCenterToWorld(this.terrain, handle.x, handle.y, lift);
      const screen = camera.worldToScreen(world.x, world.y);
      return { handle, screenX: screen.x, screenY: screen.y };
    });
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
    const intersections = this.preview?.roadPreview?.intersections;
    if (!intersections || intersections.length === 0) return [];
    return intersections.map((inter) => {
      const world = tileCenterToWorld(this.terrain, inter.x, inter.y, 0);
      const screen: ScreenPoint = camera.worldToScreen(world.x, world.y - 10);
      return {
        tileIndex: inter.tileIndex,
        kind: inter.kind,
        valid: inter.valid,
        screenX: screen.x,
        screenY: screen.y,
      };
    });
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
      activeChunkGraphicsCount: this.chunkGraphics.size,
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
    for (const g of this.chunkGraphics.values()) {
      g.destroy();
    }
    this.chunkGraphics.clear();
    this.dirtyChunks.clear();
    this.overlayGraphics.destroy();
    this.view.destroy({ children: true });
  }
}
