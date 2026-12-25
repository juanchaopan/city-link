import type { TerrainData } from '@city-link/terrain/codec';
import { BufferImageSource, Container, Rectangle, Sprite, Texture } from 'pixi.js';
import { listChangedRoundaboutTiles } from './baked-road-color';
import {
  type ChunkCoord,
  computeVisibleChunks,
  DETAILED_CHUNK_HEIGHT,
  DETAILED_CHUNK_WIDTH,
  getChunkWorldBounds,
  isChunkInMap,
} from './chunk-bounds';
import {
  ATLAS_CELL_SIZE,
  BAKED_ATLAS_SIZE,
  BAKED_CONTENT_HEIGHT,
  BAKED_CONTENT_WIDTH,
  BAKED_SCALE_DIVISOR,
  bakeChunkPixels,
  type ChunkTerrainOverlay,
  rasterizeDetailedChunk,
} from './chunk-raster';
import { DirtyChunkQueue, MAX_BAKE_PER_FRAME } from './dirty-chunk-queue';
import { CHUNKS_PER_AXIS, type MapRenderMode, TOTAL_CHUNKS, type WorldBounds } from './map-camera';
import { chunkIndexOfTile } from './road-projection';

export {
  type ChunkCoord,
  computeVisibleChunks,
  DETAILED_CHUNK_HEIGHT,
  DETAILED_CHUNK_WIDTH,
  getChunkWorldBounds,
} from './chunk-bounds';
export {
  ATLAS_CELL_SIZE,
  BAKED_ATLAS_SIZE,
  bakeChunkPixels,
  type ChunkTerrainOverlay,
  MAX_ATLAS_DIMENSION,
  rasterizeDetailedChunk,
} from './chunk-raster';
export { DirtyChunkQueue, MAX_BAKE_PER_FRAME } from './dirty-chunk-queue';

/** 精细分块高清纹理 LRU 缓存上限，淘汰时立即释放显存。 */
export const DETAILED_CACHE_LIMIT = 36;

export interface ChunkAtlasStats {
  readonly visibleChunkCount: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly detailedCacheSize: number;
  readonly pendingDirtyCount: number;
}

interface DetailedCacheEntry {
  readonly chunkIndex: number;
  readonly sprite: Sprite;
  readonly texture: Texture;
  lastUsedFrame: number;
}

/** 256×256 地图 16×16 分块渲染管理器：单张 2048×2048 预画图集 + 精细分块按需 LRU 缓存。 */
export class ChunkAtlasMap {
  readonly view = new Container();
  private readonly terrain: TerrainData;
  private readonly bakedLayer = new Container();
  private readonly detailedLayer = new Container();
  private readonly atlasPixels: Uint8Array;
  private readonly atlasSource: BufferImageSource;
  private readonly bakedTextures: Texture[] = [];
  private readonly bakedSprites: Sprite[] = [];
  private readonly detailedContainers: Container[] = [];
  private readonly detailedCache = new Map<number, DetailedCacheEntry>();
  private readonly dirtyQueue = new DirtyChunkQueue();
  private readonly visibilityMask = new Uint8Array(TOTAL_CHUNKS);
  private overlay: ChunkTerrainOverlay | undefined;
  private frameCounter = 0;
  private visibleChunkCount = 0;
  private destroyed = false;

  constructor(terrain: TerrainData) {
    this.terrain = terrain;
    this.atlasPixels = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    this.atlasSource = new BufferImageSource({
      resource: this.atlasPixels,
      width: BAKED_ATLAS_SIZE,
      height: BAKED_ATLAS_SIZE,
      format: 'rgba8unorm',
      scaleMode: 'linear',
    });

    this.view.addChild(this.bakedLayer, this.detailedLayer);
    this.initChunkSlots();
    this.bakeAllNow();
  }

  private initChunkSlots(): void {
    for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
      for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
        const bounds = getChunkWorldBounds(cx, cy);
        const frame = new Rectangle(
          cx * ATLAS_CELL_SIZE,
          cy * ATLAS_CELL_SIZE,
          BAKED_CONTENT_WIDTH,
          BAKED_CONTENT_HEIGHT,
        );
        const subTexture = new Texture({ source: this.atlasSource, frame });
        const sprite = new Sprite(subTexture);
        sprite.position.set(bounds.minX, bounds.minY);
        sprite.scale.set(BAKED_SCALE_DIVISOR, BAKED_SCALE_DIVISOR);
        sprite.visible = false;

        this.bakedTextures.push(subTexture);
        this.bakedSprites.push(sprite);
        this.bakedLayer.addChild(sprite);

        const chunkContainer = new Container();
        chunkContainer.position.set(bounds.minX, bounds.minY);
        chunkContainer.visible = false;
        this.detailedContainers.push(chunkContainer);
        this.detailedLayer.addChild(chunkContainer);
      }
    }
  }

  /**
   * 设置分块光栅化的只读覆盖源（已清森林位图、环岛占地与预画道路颜色查询）。
   *
   * 环岛会占到中心格以外的分块，出现和消失时由这里把占地碰到的分块都标脏。
   */
  setOverlay(overlay: ChunkTerrainOverlay | null): void {
    const changedTiles = listChangedRoundaboutTiles(
      this.overlay?.roundabouts,
      overlay?.roundabouts,
    );
    this.overlay = overlay ?? undefined;
    for (const index of new Set(changedTiles.map(chunkIndexOfTile))) {
      this.markChunkDirty(index % CHUNKS_PER_AXIS, Math.floor(index / CHUNKS_PER_AXIS));
    }
  }

  /** 同步烘焙全部 256 块进单张 2048×2048 预画图集，保证首帧与视觉快照无空白。 */
  bakeAllNow(): void {
    if (this.destroyed) return;
    for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
      for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
        bakeChunkPixels(this.terrain, cx, cy, this.atlasPixels, this.overlay);
      }
    }
    this.atlasSource.update();
  }

  /** 将指定 16×16 分块标脏：立即释放旧精细缓存，并排入每帧最多 2 块的预画重绘队列。 */
  markChunkDirty(cx: number, cy: number): void {
    if (this.destroyed || !isChunkInMap(cx, cy)) return;
    const index = cy * CHUNKS_PER_AXIS + cx;
    this.evictDetailedEntry(index);
    this.dirtyQueue.markDirty(index);
  }

  /** 清空全部精细缓存并将全部 256 分块排入预画重绘队列（用于首次载入含数据存档或完整换档）。 */
  markAllChunksDirty(): void {
    if (this.destroyed) return;
    for (const key of Array.from(this.detailedCache.keys())) {
      this.evictDetailedEntry(key);
    }
    this.dirtyQueue.markAllDirty();
  }

  /** 仅在存在待重绘脏块时分帧烘焙最多 2 块并刷新图集，队列为空时 O(1) 返回 false。 */
  flushDirty(): boolean {
    if (this.destroyed || !this.dirtyQueue.hasDirty()) return false;
    const rebaked = this.dirtyQueue.flush(MAX_BAKE_PER_FRAME, (idx) => {
      const cx = idx % CHUNKS_PER_AXIS;
      const cy = Math.floor(idx / CHUNKS_PER_AXIS);
      bakeChunkPixels(this.terrain, cx, cy, this.atlasPixels, this.overlay);
    });
    if (rebaked > 0) {
      this.atlasSource.update();
      return true;
    }
    return false;
  }

  /** 按当前视口与渲染模式更新可见分块、分帧处理脏块并维护精细缓存上限。 */
  update(viewportWorldBounds: WorldBounds, renderMode: MapRenderMode): void {
    if (this.destroyed) return;
    this.frameCounter += 1;

    this.flushDirty();

    this.visibilityMask.fill(0);
    const visible = computeVisibleChunks(viewportWorldBounds, 1);
    for (const chunk of visible) {
      this.visibilityMask[chunk.index] = 1;
    }
    this.visibleChunkCount = visible.length;

    if (renderMode === 'baked') {
      this.applyBakedVisibility();
    } else {
      this.applyDetailedVisibility(visible);
    }
  }

  private applyBakedVisibility(): void {
    this.bakedLayer.visible = true;
    this.detailedLayer.visible = false;
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      const sprite = this.bakedSprites[i];
      if (sprite) sprite.visible = this.visibilityMask[i] === 1;
    }
  }

  private applyDetailedVisibility(visible: readonly ChunkCoord[]): void {
    this.bakedLayer.visible = false;
    this.detailedLayer.visible = true;

    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      const container = this.detailedContainers[i];
      if (container) container.visible = this.visibilityMask[i] === 1;
    }

    for (const chunk of visible) {
      this.ensureDetailedChunk(chunk);
    }
    this.trimDetailedCache();
  }

  private ensureDetailedChunk(chunk: ChunkCoord): void {
    const existing = this.detailedCache.get(chunk.index);
    if (existing) {
      existing.lastUsedFrame = this.frameCounter;
      return;
    }
    const container = this.detailedContainers[chunk.index];
    if (!container) return;

    const pixels = rasterizeDetailedChunk(this.terrain, chunk.cx, chunk.cy, this.overlay);
    const source = new BufferImageSource({
      resource: pixels,
      width: DETAILED_CHUNK_WIDTH,
      height: DETAILED_CHUNK_HEIGHT,
      format: 'rgba8unorm',
      scaleMode: 'linear',
    });
    const texture = new Texture({ source });
    const sprite = new Sprite(texture);
    container.addChild(sprite);

    this.detailedCache.set(chunk.index, {
      chunkIndex: chunk.index,
      sprite,
      texture,
      lastUsedFrame: this.frameCounter,
    });
  }

  private trimDetailedCache(): void {
    while (this.detailedCache.size > DETAILED_CACHE_LIMIT) {
      let victimKey = -1;
      let victimFrame = Number.POSITIVE_INFINITY;

      for (const [key, entry] of this.detailedCache) {
        if (this.visibilityMask[key] === 1) continue;
        if (entry.lastUsedFrame < victimFrame) {
          victimFrame = entry.lastUsedFrame;
          victimKey = key;
        }
      }
      if (victimKey < 0) break;
      this.evictDetailedEntry(victimKey);
    }
  }

  private evictDetailedEntry(chunkIndex: number): void {
    const entry = this.detailedCache.get(chunkIndex);
    if (!entry) return;
    this.detailedCache.delete(chunkIndex);
    entry.sprite.removeFromParent();
    entry.sprite.destroy({ texture: false });
    entry.texture.destroy(true);
  }

  getStats(): ChunkAtlasStats {
    return {
      visibleChunkCount: this.visibleChunkCount,
      atlasWidth: this.atlasSource.width,
      atlasHeight: this.atlasSource.height,
      detailedCacheSize: this.detailedCache.size,
      pendingDirtyCount: this.dirtyQueue.pendingCount,
    };
  }

  /** 彻底释放全部精细分块纹理、256 个子帧纹理、单张 2048×2048 源纹理与容器。 */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    for (const key of Array.from(this.detailedCache.keys())) {
      this.evictDetailedEntry(key);
    }
    for (const sprite of this.bakedSprites) {
      sprite.destroy({ texture: false });
    }
    for (const subTexture of this.bakedTextures) {
      subTexture.destroy(false);
    }
    this.bakedSprites.length = 0;
    this.bakedTextures.length = 0;
    this.detailedContainers.length = 0;
    this.atlasSource.destroy();
    this.view.destroy({ children: true });
  }
}
