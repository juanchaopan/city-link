/** 把一个 16×16 分块的地形画成像素：缩小时用的预画图集槽位，和放大时用的精细分块。 */

import {
  decodeSurfaceMineral,
  decodeSurfaceWater,
  encodeSurfaceByte,
  isNavigableTile,
  isSurfaceForest,
  type TerrainData,
  WATER_NONE,
} from '@city-link/terrain/codec';
import type { RoundaboutCover } from './baked-road-color';
import {
  CHUNK_SLAB_DEPTH,
  CHUNK_TOP_PAD,
  DETAILED_CHUNK_HEIGHT,
  DETAILED_CHUNK_WIDTH,
  isChunkInMap,
} from './chunk-bounds';
import { CHUNK_TILES, ELEV_STEP, TILE_H } from './map-camera';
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

/** 预画图集槽位内有效等距内容尺寸（1/4 精确整除缩放：512×288 → 128×72）。 */
export const BAKED_SCALE_DIVISOR = 4;
export const BAKED_CONTENT_WIDTH = DETAILED_CHUNK_WIDTH / BAKED_SCALE_DIVISOR;
export const BAKED_CONTENT_HEIGHT = DETAILED_CHUNK_HEIGHT / BAKED_SCALE_DIVISOR;
const BAKED_TILE_H = TILE_H / BAKED_SCALE_DIVISOR;
const BAKED_ELEV_STEP = ELEV_STEP / BAKED_SCALE_DIVISOR;
const BAKED_TOP_PAD = CHUNK_TOP_PAD / BAKED_SCALE_DIVISOR;
const BAKED_SLAB_DEPTH = CHUNK_SLAB_DEPTH / BAKED_SCALE_DIVISOR;

/** 分块光栅化只读覆盖信息：已清森林位图、环岛占地、分区底色网格与预画档道路/楼宇快速着色回调。 */
export interface ChunkTerrainOverlay {
  readonly clearedForestBits?: Uint8Array;
  readonly roundabouts?: RoundaboutCover;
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
  readonly drawBakedObjects: boolean;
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

/** 清掉的森林和被环岛占着的森林都按空地画；占着的只是不画，环岛拆掉以后树还在。 */
function resolveEffectiveSurfaceByte(
  rawSurface: number,
  tileIndex: number,
  overlay?: ChunkTerrainOverlay,
): number {
  if (!isSurfaceForest(rawSurface) || decodeSurfaceWater(rawSurface) !== WATER_NONE) {
    return rawSurface;
  }
  const isHidden =
    isBitCleared(overlay?.clearedForestBits, tileIndex) ||
    overlay?.roundabouts?.clearedTiles.has(tileIndex);
  return isHidden
    ? encodeSurfaceByte(WATER_NONE, false, decodeSurfaceMineral(rawSurface))
    : rawSurface;
}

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

/** 预画档的环岛、道路和楼，一格只画其中一样。 */
function paintBakedObject(
  params: ChunkRasterParams,
  overlay: ChunkTerrainOverlay,
  topX: number,
  topY: number,
  tileIndex: number,
): void {
  const { target, tileH } = params;
  const ringRgb = overlay.roundabouts?.bakedColors.get(tileIndex);
  if (ringRgb !== undefined) {
    fillIsoDiamond(target, topX, topY, tileH, ringRgb);
    return;
  }
  const roadRgb = overlay.getBakedRoadColor?.(tileIndex) ?? -1;
  if (roadRgb >= 0) {
    const insetH = Math.max(2, (tileH - 2) & ~1);
    fillIsoDiamond(target, topX, topY + ((tileH - insetH) >> 1), insetH, roadRgb);
    return;
  }
  const packed = overlay.getBakedBuildingColor?.(tileIndex) ?? -1;
  if (packed >= 0) drawBakedBuildingStamp(params, topX, topY, packed);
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
  const { overlay } = params;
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
      const rawSurface = terrain.surface[tileIndex] ?? 0;
      const surfaceByte = resolveEffectiveSurfaceByte(rawSurface, tileIndex, overlay);
      const nav = isNavigableTile(terrain.navigableBits, mapSize, tx, ty);
      const baseRgb = resolveTerrainTileColor(sample, surfaceByte, nav, tx, ty);
      const rgb = applyZoneGroundTint(baseRgb, surfaceByte, sample.slopeMode, tileIndex, overlay);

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
      fillIsoDiamond(params.target, topX, topY, params.tileH, rgb);
      if (params.drawBakedObjects && overlay) {
        paintBakedObject(params, overlay, topX, topY, tileIndex);
      }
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
  if (!isChunkInMap(cx, cy)) return;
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
    drawBakedObjects: true,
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
  if (!isChunkInMap(cx, cy)) return pixels;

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
    drawBakedObjects: false,
  });
  return pixels;
}
