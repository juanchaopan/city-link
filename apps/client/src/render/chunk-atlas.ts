import {
  decodeSurfaceMineral,
  decodeSurfaceWater,
  encodeSurfaceByte,
  isNavigableTile,
  isSurfaceForest,
  type TerrainData,
  WATER_NONE,
} from '@city-link/terrain/codec';
import { BufferImageSource, Container, Rectangle, Sprite, Texture } from 'pixi.js';
import {
  CHUNK_TILES,
  CHUNKS_PER_AXIS,
  ELEV_STEP,
  type MapRenderMode,
  MAX_HEIGHT_LEVEL,
  TILE_H,
  TILE_W,
  tileToWorld,
  TOTAL_CHUNKS,
  type WorldBounds,
} from './map-camera';
import {
  adjustBrightness,
  blendRgb,
  type DiamondPixelTarget,
  fillIsoDiamond,
  fillIsoLowerHalf,
  resolveTerrainTileColor,
  sampleTileElevation,
  SLAB_SE_COLOR,
  SLAB_SW_COLOR,
  SLOPE_EARTH_SHADE,
  type TileElevationSample,
} from './terrain-raster';

/** 预画分块图集边长（单张 2048×2048，严格不超过 4096×4096 硬件上限）。 */
export const BAKED_ATLAS_SIZE = 2048;
export const MAX_ATLAS_DIMENSION = 4096;

/** 单块在 2048×2048 预画图集中的网格槽位尺寸（16×128 = 2048）。 */
export const ATLAS_CELL_SIZE = 128;

/** 脏块队列每帧最多重绘的分块数，避免单帧掉帧。 */
export const MAX_BAKE_PER_FRAME = 2;

/** 精细模式下单个 16×16 分块的 1:1 等距像素缓冲尺寸。 */
export const DETAILED_CHUNK_WIDTH = CHUNK_TILES * TILE_W;
export const CHUNK_TOP_PAD = MAX_HEIGHT_LEVEL * ELEV_STEP;
export const CHUNK_SLAB_DEPTH = 8;
export const DETAILED_CHUNK_HEIGHT = CHUNK_TOP_PAD + CHUNK_TILES * TILE_H + CHUNK_SLAB_DEPTH;

/** 预画图集槽位内有效等距内容尺寸（1/4 精确整除缩放：512×288 → 128×72）。 */
const BAKED_SCALE_DIVISOR = 4;
const BAKED_CONTENT_WIDTH = DETAILED_CHUNK_WIDTH / BAKED_SCALE_DIVISOR;
const BAKED_CONTENT_HEIGHT = DETAILED_CHUNK_HEIGHT / BAKED_SCALE_DIVISOR;
const BAKED_TILE_H = TILE_H / BAKED_SCALE_DIVISOR;
const BAKED_ELEV_STEP = ELEV_STEP / BAKED_SCALE_DIVISOR;
const BAKED_TOP_PAD = CHUNK_TOP_PAD / BAKED_SCALE_DIVISOR;
const BAKED_SLAB_DEPTH = CHUNK_SLAB_DEPTH / BAKED_SCALE_DIVISOR;

/** 精细分块高清纹理 LRU 缓存上限，淘汰时立即释放显存。 */
export const DETAILED_CACHE_LIMIT = 36;

const CHUNK_HALF_WORLD_W = DETAILED_CHUNK_WIDTH / 2;
const CHUNK_HALF_WORLD_H = (CHUNK_TILES * TILE_H) / 2;

export interface ChunkCoord {
  readonly cx: number;
  readonly cy: number;
  readonly index: number;
}

export interface ChunkAtlasStats {
  readonly visibleChunkCount: number;
  readonly atlasWidth: number;
  readonly atlasHeight: number;
  readonly detailedCacheSize: number;
  readonly pendingDirtyCount: number;
}

/** 分块光栅化只读覆盖信息：已清森林位图、分区底色网格与预画档道路/楼宇快速着色回调。 */
export interface ChunkTerrainOverlay {
  readonly clearedForestBits?: Uint8Array;
  readonly zoneGrid?: Uint8Array;
  readonly densityGrid?: Uint8Array;
  readonly getBakedRoadColor?: (tileIndex: number) => number;
  /** 预画档稳定楼宇 2.5D 轮廓查询：打包整数 `((liftPx & 0x7f) << 24) | rgb`，无楼返回 `-1`。 */
  readonly getBakedBuildingColor?: (tileIndex: number) => number;
}

interface ChunkRasterParams {
  readonly target: DiamondPixelTarget;
  readonly originX: number;
  readonly originY: number;
  readonly tileH: number;
  readonly elevStep: number;
  readonly slabDepth: number;
  readonly overlay?: ChunkTerrainOverlay;
  readonly drawBakedRoads?: boolean;
}

interface DetailedCacheEntry {
  readonly chunkIndex: number;
  readonly sprite: Sprite;
  readonly texture: Texture;
  lastUsedFrame: number;
}

function computeChunkWorldBounds(cx: number, cy: number): WorldBounds {
  const anchor = tileToWorld(cx * CHUNK_TILES, cy * CHUNK_TILES, 0);
  return {
    minX: anchor.x - CHUNK_HALF_WORLD_W,
    maxX: anchor.x + CHUNK_HALF_WORLD_W,
    minY: anchor.y - CHUNK_TOP_PAD,
    maxY: anchor.y + CHUNK_TILES * TILE_H + CHUNK_SLAB_DEPTH,
  };
}

function buildChunkWorldBounds(): readonly WorldBounds[] {
  const bounds: WorldBounds[] = [];
  for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
    for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
      bounds.push(computeChunkWorldBounds(cx, cy));
    }
  }
  return bounds;
}

const CHUNK_WORLD_BOUNDS: readonly WorldBounds[] = buildChunkWorldBounds();

/** 计算第 (cx, cy) 个 16×16 分块包含最大高度与底板厚度后的世界包围盒（复用静态预计算表）。 */
export function getChunkWorldBounds(cx: number, cy: number): WorldBounds {
  if (cx >= 0 && cx < CHUNKS_PER_AXIS && cy >= 0 && cy < CHUNKS_PER_AXIS) {
    const cached = CHUNK_WORLD_BOUNDS[cy * CHUNKS_PER_AXIS + cx];
    if (cached) return cached;
  }
  return computeChunkWorldBounds(cx, cy);
}

function boundsIntersect(a: WorldBounds, b: WorldBounds): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minY <= b.maxY && a.maxY >= b.minY;
}

/** 按当前世界视口包围盒反算可见的 16×16 分块（外扩 marginChunks 块缓冲，按画家顺序输出）。 */
export function computeVisibleChunks(
  viewportWorldBounds: WorldBounds,
  marginChunks = 1,
): ChunkCoord[] {
  const padChunks = Math.max(0, marginChunks);
  const padX = padChunks * CHUNK_HALF_WORLD_W;
  const padY = padChunks * CHUNK_HALF_WORLD_H;
  const expanded: WorldBounds = {
    minX: viewportWorldBounds.minX - padX,
    maxX: viewportWorldBounds.maxX + padX,
    minY: viewportWorldBounds.minY - padY,
    maxY: viewportWorldBounds.maxY + padY,
  };

  const visible: ChunkCoord[] = [];
  for (let cy = 0; cy < CHUNKS_PER_AXIS; cy += 1) {
    const rowBase = cy * CHUNKS_PER_AXIS;
    for (let cx = 0; cx < CHUNKS_PER_AXIS; cx += 1) {
      const index = rowBase + cx;
      const bounds = CHUNK_WORLD_BOUNDS[index];
      if (bounds && boundsIntersect(bounds, expanded)) {
        visible.push({ cx, cy, index });
      }
    }
  }
  return visible;
}

/** 脏块去重队列：保证每帧最多重绘 maxPerFrame（默认 2）块。 */
export class DirtyChunkQueue {
  private readonly flags = new Uint8Array(TOTAL_CHUNKS);
  private readonly queue: number[] = [];
  private head = 0;

  get pendingCount(): number {
    return this.queue.length - this.head;
  }

  hasDirty(): boolean {
    return this.pendingCount > 0;
  }

  markDirty(index: number): void {
    if (index < 0 || index >= TOTAL_CHUNKS) return;
    if (this.flags[index] === 1) return;
    this.flags[index] = 1;
    this.queue.push(index);
  }

  markAllDirty(): void {
    for (let i = 0; i < TOTAL_CHUNKS; i += 1) {
      this.markDirty(i);
    }
  }

  flush(maxPerFrame: number | undefined, bakeFn: (index: number) => void): number {
    const budget = Math.max(0, Math.floor(maxPerFrame ?? MAX_BAKE_PER_FRAME));
    let baked = 0;
    while (baked < budget && this.head < this.queue.length) {
      const idx = this.queue[this.head] ?? -1;
      this.head += 1;
      if (idx < 0 || this.flags[idx] === 0) continue;
      this.flags[idx] = 0;
      bakeFn(idx);
      baked += 1;
    }
    if (this.head >= this.queue.length) {
      this.queue.length = 0;
      this.head = 0;
    }
    return baked;
  }
}

function clearAtlasSlot(atlasPixels: Uint8Array, slotX: number, slotY: number): void {
  for (let row = 0; row < ATLAS_CELL_SIZE; row += 1) {
    const start = ((slotY + row) * BAKED_ATLAS_SIZE + slotX) * 4;
    atlasPixels.fill(0, start, start + ATLAS_CELL_SIZE * 4);
  }
}

function drawTileVerticalDrop(
  target: DiamondPixelTarget,
  topX: number,
  topY: number,
  tileH: number,
  drop: { depth: number; rgb: number },
): void {
  for (let d = 1; d <= drop.depth; d += 1) {
    fillIsoLowerHalf(target, topX, topY + d, tileH, drop.rgb);
  }
}

function isBitCleared(bits: Uint8Array | undefined, tileIndex: number): boolean {
  if (!bits) return false;
  return ((bits[tileIndex >> 3] ?? 0) & (1 << (tileIndex & 7))) !== 0;
}

function resolveEffectiveSurfaceByte(
  rawSurface: number,
  tileIndex: number,
  clearedForestBits?: Uint8Array,
): number {
  if (
    isBitCleared(clearedForestBits, tileIndex) &&
    decodeSurfaceWater(rawSurface) === WATER_NONE &&
    isSurfaceForest(rawSurface)
  ) {
    return encodeSurfaceByte(WATER_NONE, false, decodeSurfaceMineral(rawSurface));
  }
  return rawSurface;
}

const ZONE_GROUND_RGB: readonly number[] = [
  -1,
  0x4caf50, // 1: residential 住宅绿
  0x3b82f6, // 2: commercial 商业蓝
  0xeab308, // 3: industrial 工业黄
  0xb07d44, // 4: agricultural 农业棕
];

const ZONE_DENSITY_ALPHA: readonly number[] = [0.36, 0.44, 0.52];
const ZONE_SLOPE_FADED_ALPHA = 0.16;

function resolveZoneTintAlpha(
  zoneCode: number,
  slopeMode: number,
  tileIndex: number,
  densityGrid?: Uint8Array,
): number {
  if (slopeMode !== 0 && zoneCode !== 4) return ZONE_SLOPE_FADED_ALPHA;
  const densityCode = densityGrid?.[tileIndex] ?? 0;
  return ZONE_DENSITY_ALPHA[densityCode] ?? 0.36;
}

function applyZoneGroundTint(
  baseRgb: number,
  surfaceByte: number,
  slopeMode: number,
  tileIndex: number,
  overlay?: ChunkTerrainOverlay,
): number {
  const zoneGrid = overlay?.zoneGrid;
  if (!zoneGrid || decodeSurfaceWater(surfaceByte) !== WATER_NONE) return baseRgb;
  const zoneCode = zoneGrid[tileIndex] ?? 0;
  const tintRgb = ZONE_GROUND_RGB[zoneCode] ?? -1;
  if (tintRgb < 0) return baseRgb;
  return blendRgb(
    baseRgb,
    tintRgb,
    resolveZoneTintAlpha(zoneCode, slopeMode, tileIndex, overlay.densityGrid),
  );
}

function drawBakedBuildingStamp(
  params: ChunkRasterParams,
  topX: number,
  topY: number,
  packed: number,
): void {
  const roofRgb = packed & 0xff_ffff;
  const liftPx = Math.max(1, (packed >>> 24) & 0x7f);
  const wallRgb = adjustBrightness(roofRgb, -42);
  const roofTopY = topY - liftPx;
  for (let d = 1; d <= liftPx; d += 1) {
    fillIsoLowerHalf(params.target, topX, roofTopY + d, params.tileH, wallRgb);
  }
  fillIsoDiamond(params.target, topX, roofTopY, params.tileH, roofRgb);
}

function paintTileWithOverlay(
  params: ChunkRasterParams,
  topX: number,
  topY: number,
  rgb: number,
  tileIndex: number,
): void {
  fillIsoDiamond(params.target, topX, topY, params.tileH, rgb);
  if (!params.drawBakedRoads) return;
  if (params.overlay?.getBakedRoadColor) {
    const roadRgb = params.overlay.getBakedRoadColor(tileIndex);
    if (roadRgb >= 0) {
      const insetH = Math.max(2, (params.tileH - 2) & ~1);
      const insetTopY = topY + ((params.tileH - insetH) >> 1);
      fillIsoDiamond(params.target, topX, insetTopY, insetH, roadRgb);
      return;
    }
  }
  if (params.overlay?.getBakedBuildingColor) {
    const packed = params.overlay.getBakedBuildingColor(tileIndex);
    if (packed >= 0) {
      drawBakedBuildingStamp(params, topX, topY, packed);
    }
  }
}

function drawTileElevationDrops(
  params: ChunkRasterParams,
  geom: {
    tx: number;
    ty: number;
    lastTile: number;
    topX: number;
    topY: number;
    baseTopY: number;
    avgH: number;
    cliffDepth: number;
  },
): void {
  if (geom.avgH > 0) {
    drawTileVerticalDrop(params.target, geom.topX, geom.topY, params.tileH, {
      depth: geom.cliffDepth,
      rgb: SLOPE_EARTH_SHADE,
    });
  }
  if (geom.ty === geom.lastTile) {
    drawTileVerticalDrop(params.target, geom.topX, geom.topY, params.tileH, {
      depth: Math.max(1, geom.baseTopY + params.slabDepth - geom.topY),
      rgb: SLAB_SW_COLOR,
    });
  }
  if (geom.tx === geom.lastTile) {
    drawTileVerticalDrop(params.target, geom.topX, geom.topY, params.tileH, {
      depth: Math.max(1, geom.baseTopY + params.slabDepth - geom.topY),
      rgb: SLAB_SE_COLOR,
    });
  }
}

function rasterizeChunkTiles(
  terrain: TerrainData,
  cx: number,
  cy: number,
  params: ChunkRasterParams,
): void {
  const mapSize = terrain.header.mapSize;
  const lastTile = mapSize - 1;
  const vertexStride = mapSize + 1;
  const baseTx = cx * CHUNK_TILES;
  const baseTy = cy * CHUNK_TILES;
  const halfTileW = params.tileH;
  const halfTileH = params.tileH >> 1;
  const cliffDepth = Math.max(1, Math.ceil(params.elevStep));
  const sample: TileElevationSample = { climate: terrain.header.climate, avgH: 0, slopeMode: 0 };

  for (let ly = 0; ly < CHUNK_TILES; ly += 1) {
    const ty = baseTy + ly;
    if (ty >= mapSize) break;
    const rowOffset = ty * mapSize;

    for (let lx = 0; lx < CHUNK_TILES; lx += 1) {
      const tx = baseTx + lx;
      if (tx >= mapSize) break;

      const tileIndex = rowOffset + tx;
      sampleTileElevation(terrain.heights, vertexStride, tx, ty, sample);
      const surfaceByte = resolveEffectiveSurfaceByte(
        terrain.surface[tileIndex] ?? 0,
        tileIndex,
        params.overlay?.clearedForestBits,
      );
      const nav = isNavigableTile(terrain.navigableBits, mapSize, tx, ty);
      const baseRgb = resolveTerrainTileColor(sample, surfaceByte, nav, tx, ty);
      const rgb = applyZoneGroundTint(
        baseRgb,
        surfaceByte,
        sample.slopeMode,
        tileIndex,
        params.overlay,
      );

      const topX = params.originX + (lx - ly) * halfTileW;
      const baseTopY = params.originY + (lx + ly) * halfTileH;
      const topY = baseTopY - Math.round(sample.avgH * params.elevStep);
      drawTileElevationDrops(params, {
        tx,
        ty,
        lastTile,
        topX,
        topY,
        baseTopY,
        avgH: sample.avgH,
        cliffDepth,
      });
      paintTileWithOverlay(params, topX, topY, rgb, tileIndex);
    }
  }
}

/** 纯函数将单个 16×16 分块的等距地形烘焙写入 2048×2048 RGBA 预画图集的对应 128×128 槽位。 */
export function bakeChunkPixels(
  terrain: TerrainData,
  cx: number,
  cy: number,
  atlasPixels: Uint8Array,
  overlay?: ChunkTerrainOverlay,
): void {
  if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) return;
  const slotX = cx * ATLAS_CELL_SIZE;
  const slotY = cy * ATLAS_CELL_SIZE;
  clearAtlasSlot(atlasPixels, slotX, slotY);

  rasterizeChunkTiles(terrain, cx, cy, {
    target: {
      pixels: atlasPixels,
      strideWidth: BAKED_ATLAS_SIZE,
      clipX0: slotX,
      clipY0: slotY,
      clipX1: slotX + BAKED_CONTENT_WIDTH,
      clipY1: slotY + BAKED_CONTENT_HEIGHT,
    },
    originX: slotX + BAKED_CONTENT_WIDTH / 2,
    originY: slotY + BAKED_TOP_PAD,
    tileH: BAKED_TILE_H,
    elevStep: BAKED_ELEV_STEP,
    slabDepth: BAKED_SLAB_DEPTH,
    overlay,
    drawBakedRoads: true,
  });
}

/** 纯函数将单个 16×16 分块光栅化为 512×288 高清 RGBA 像素缓冲（精细分块模式）。 */
export function rasterizeDetailedChunk(
  terrain: TerrainData,
  cx: number,
  cy: number,
  overlay?: ChunkTerrainOverlay,
): Uint8Array {
  const pixels = new Uint8Array(DETAILED_CHUNK_WIDTH * DETAILED_CHUNK_HEIGHT * 4);
  if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) {
    return pixels;
  }

  rasterizeChunkTiles(terrain, cx, cy, {
    target: {
      pixels,
      strideWidth: DETAILED_CHUNK_WIDTH,
      clipX0: 0,
      clipY0: 0,
      clipX1: DETAILED_CHUNK_WIDTH,
      clipY1: DETAILED_CHUNK_HEIGHT,
    },
    originX: DETAILED_CHUNK_WIDTH / 2,
    originY: CHUNK_TOP_PAD,
    tileH: TILE_H,
    elevStep: ELEV_STEP,
    slabDepth: CHUNK_SLAB_DEPTH,
    overlay,
    drawBakedRoads: false,
  });
  return pixels;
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

  /** 设置分块光栅化的只读覆盖源（已清森林位图与预画道路颜色查询）。 */
  setOverlay(overlay: ChunkTerrainOverlay | null): void {
    this.overlay = overlay ?? undefined;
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
    if (this.destroyed) return;
    if (cx < 0 || cx >= CHUNKS_PER_AXIS || cy < 0 || cy >= CHUNKS_PER_AXIS) return;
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
