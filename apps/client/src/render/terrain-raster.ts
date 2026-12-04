import {
  type Climate,
  computeTerrainSummary,
  decodeSurfaceMineral,
  decodeSurfaceWater,
  decodeTerrain,
  type EdgeDirection,
  isNavigableTile,
  isSurfaceForest,
  MINERAL_COAL,
  MINERAL_COPPER,
  MINERAL_IRON,
  MINERAL_MIXED,
  MINERAL_NONE,
  MINERAL_RARE,
  MINERAL_STONE,
  type TerrainData,
  type TerrainSummary,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';

export interface TerrainRasterSize {
  readonly width: number;
  readonly height: number;
}

/** 256×256 全景等距地形的标准像素缓冲尺寸。 */
export const FULL_TERRAIN_RASTER_SIZE: TerrainRasterSize = { width: 512, height: 288 };

/** A1b 底部最近看过卡片的地形缩略图尺寸。 */
export const THUMB_TERRAIN_RASTER_SIZE: TerrainRasterSize = { width: 128, height: 72 };

/** 等距菱形投影的像素几何参数，用于将边界线头精确贴合到地形边缘。 */
export interface IsoDiamondMetrics {
  readonly width: number;
  readonly height: number;
  readonly originX: number;
  readonly originY: number;
  readonly halfWidth: number;
  readonly halfHeight: number;
  readonly elevStep: number;
  readonly slabDepth: number;
}

export interface TerrainRasterResult {
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly metrics: IsoDiamondMetrics;
}

function packRgb(r: number, g: number, b: number): number {
  return (r << 16) | (g << 8) | b;
}

const CLIMATE_GRASS: Record<Climate, readonly number[]> = {
  temperate: [
    packRgb(134, 192, 98),
    packRgb(150, 202, 112),
    packRgb(164, 198, 122),
    packRgb(176, 188, 138),
    packRgb(192, 194, 170),
  ],
  cold: [
    packRgb(114, 166, 132),
    packRgb(130, 178, 146),
    packRgb(150, 188, 164),
    packRgb(180, 206, 202),
    packRgb(220, 234, 240),
  ],
  hot: [
    packRgb(158, 184, 92),
    packRgb(176, 192, 102),
    packRgb(194, 184, 108),
    packRgb(206, 172, 116),
    packRgb(206, 164, 126),
  ],
};

const CLIMATE_FOREST: Record<Climate, number> = {
  temperate: packRgb(54, 118, 60),
  cold: packRgb(44, 98, 74),
  hot: packRgb(72, 118, 54),
};

const MINERAL_TINTS = new Int32Array(8).fill(-1);
MINERAL_TINTS[MINERAL_STONE] = packRgb(172, 168, 158);
MINERAL_TINTS[MINERAL_COAL] = packRgb(76, 78, 82);
MINERAL_TINTS[MINERAL_IRON] = packRgb(166, 114, 86);
MINERAL_TINTS[MINERAL_COPPER] = packRgb(110, 164, 144);
MINERAL_TINTS[MINERAL_RARE] = packRgb(212, 184, 96);
MINERAL_TINTS[MINERAL_MIXED] = packRgb(152, 142, 126);

const FALLBACK_GRASS_COLOR = packRgb(134, 192, 98);
const WATER_RIVER_NAV = packRgb(70, 176, 230);
const WATER_RIVER_PLAIN = packRgb(86, 162, 208);
const WATER_LAKE_COLOR = packRgb(60, 144, 196);
const WATER_SEA_COLOR = packRgb(42, 116, 168);
const SLOPE_EARTH_SUN = packRgb(176, 164, 132);
const SLOPE_EARTH_SHADE = packRgb(132, 120, 94);
const SLAB_SW_COLOR = packRgb(148, 136, 108);
const SLAB_SE_COLOR = packRgb(112, 102, 82);

type FillRectFn = (x: number, y: number, w: number, h: number, rgb: number) => void;

interface RasterLoopContext {
  readonly heights: Uint8Array;
  readonly surface: Uint8Array;
  readonly navigableBits: Uint8Array;
  readonly grassPalette: readonly number[];
  readonly forestColor: number;
  readonly metrics: IsoDiamondMetrics;
  readonly mapSize: number;
  readonly lastTile: number;
  readonly vertexStride: number;
  readonly stampW: number;
  readonly stampH: number;
  readonly halfStampW: number;
  readonly cliffH: number;
  readonly fillRect: FillRectFn;
  avgH: number;
  slopeMode: number;
}

/** 经由 render 层转发地形解码，遵守客户端仅 game/render 可运行时引用 codec 的分层规则。 */
export function decodeTerrainBytes(gzBytes: Uint8Array): TerrainData {
  return decodeTerrain(gzBytes);
}

/** 经由 render 层转发地形摘要统计，遵守客户端仅 game/render 可运行时引用 codec 的分层规则。 */
export function summarizeTerrain(terrain: TerrainData): TerrainSummary {
  return computeTerrainSummary(terrain);
}

/** 计算给定像素尺寸下的等距菱形投影几何参数。 */
export function computeIsoMetrics(size: TerrainRasterSize): IsoDiamondMetrics {
  const width = Math.max(16, Math.floor(size.width));
  const height = Math.max(16, Math.floor(size.height));
  const diamondWidth = Math.max(8, (width - 4) & ~1);
  const diamondHeight = Math.floor(diamondWidth / 2);
  const elevStep = Math.max(1, Math.round(height / 80));
  const slabDepth = Math.max(3, Math.round(height * 0.035));
  const originX = Math.floor(width / 2);
  const verticalPad = Math.max(0, height - diamondHeight - slabDepth);
  const originY = Math.max(elevStep * 4, Math.floor(verticalPad / 2) + elevStep * 2);

  return {
    width,
    height,
    originX,
    originY,
    halfWidth: diamondWidth / 2,
    halfHeight: diamondHeight / 2,
    elevStep,
    slabDepth,
  };
}

/** 将城市某条边界上的格坐标投影到等距菱形像素坐标系。 */
export function projectTerrainEdgePoint(
  edge: EdgeDirection,
  cell: number,
  mapSize: number,
  metrics: IsoDiamondMetrics,
): { x: number; y: number } {
  const clamped = Math.max(0, Math.min(mapSize - 1, cell));
  const t = (clamped + 0.5) / mapSize;
  let u = t;
  let v = 0;

  if (edge === 'E') {
    u = 1;
    v = t;
  } else if (edge === 'S') {
    u = t;
    v = 1;
  } else if (edge === 'W') {
    u = 0;
    v = t;
  }

  return {
    x: Math.round(metrics.originX + (u - v) * metrics.halfWidth),
    y: Math.round(metrics.originY + (u + v) * metrics.halfHeight),
  };
}

function clampByte(value: number): number {
  if (value <= 0) return 0;
  if (value >= 255) return 255;
  return Math.round(value);
}

function blendRgb(base: number, tint: number, ratio: number): number {
  const inv = 1 - ratio;
  const r = clampByte(((base >> 16) & 0xff) * inv + ((tint >> 16) & 0xff) * ratio);
  const g = clampByte(((base >> 8) & 0xff) * inv + ((tint >> 8) & 0xff) * ratio);
  const b = clampByte((base & 0xff) * inv + (tint & 0xff) * ratio);
  return (r << 16) | (g << 8) | b;
}

function adjustBrightness(rgb: number, delta: number): number {
  const r = clampByte(((rgb >> 16) & 0xff) + delta);
  const g = clampByte(((rgb >> 8) & 0xff) + delta);
  const b = clampByte((rgb & 0xff) + delta);
  return (r << 16) | (g << 8) | b;
}

function readHeight(heights: Uint8Array, index: number): number {
  return heights[index] ?? 0;
}

function updateTileSample(ctx: RasterLoopContext, tx: number, ty: number): void {
  const row0 = ty * ctx.vertexStride + tx;
  const row1 = row0 + ctx.vertexStride;
  const h00 = readHeight(ctx.heights, row0);
  const h10 = readHeight(ctx.heights, row0 + 1);
  const h01 = readHeight(ctx.heights, row1);
  const h11 = readHeight(ctx.heights, row1 + 1);
  ctx.avgH = (h00 + h10 + h01 + h11) / 4;
  if (h00 === h10 && h00 === h01 && h00 === h11) {
    ctx.slopeMode = 0;
    return;
  }
  const slopeShade = h10 - h00 + (h11 - h01) + (h01 - h00 + (h11 - h10));
  ctx.slopeMode = slopeShade >= 0 ? 1 : -1;
}

function resolveWaterColor(water: number, navigable: boolean, tx: number, ty: number): number {
  if (water === WATER_RIVER) {
    const base = navigable ? WATER_RIVER_NAV : WATER_RIVER_PLAIN;
    return adjustBrightness(base, ((tx + ty) & 1) === 0 ? 8 : -4);
  }
  if (water === WATER_LAKE) {
    return adjustBrightness(WATER_LAKE_COLOR, ((tx ^ ty) & 1) === 0 ? 4 : -4);
  }
  if (water === WATER_SEA) {
    return adjustBrightness(WATER_SEA_COLOR, ((tx + ty) & 2) === 0 ? 5 : -3);
  }
  return WATER_LAKE_COLOR;
}

function resolveLandColor(
  ctx: RasterLoopContext,
  surfaceByte: number,
  tx: number,
  ty: number,
): number {
  if (isSurfaceForest(surfaceByte)) {
    const canopyDelta = (((tx * 31 + ty * 17) & 3) - 1) * 9;
    return adjustBrightness(ctx.forestColor, canopyDelta + Math.round(ctx.avgH * 3));
  }

  const palette = ctx.grassPalette;
  const levelIdx = Math.max(0, Math.min(palette.length - 1, Math.round(ctx.avgH)));
  let color = palette[levelIdx] ?? palette[0] ?? FALLBACK_GRASS_COLOR;
  color = adjustBrightness(color, ((tx ^ ty) & 1) === 0 ? 3 : -2);

  if (ctx.slopeMode !== 0) {
    const earth = ctx.slopeMode > 0 ? SLOPE_EARTH_SUN : SLOPE_EARTH_SHADE;
    color = blendRgb(color, earth, 0.48);
  }

  const mineral = decodeSurfaceMineral(surfaceByte);
  if (mineral !== MINERAL_NONE) {
    const tint = MINERAL_TINTS[mineral] ?? -1;
    if (tint >= 0) color = blendRgb(color, tint, 0.36);
  }
  return color;
}

function createRectFiller(pixels: Uint8Array, width: number, height: number): FillRectFn {
  return (x, y, w, h, rgb) => {
    const x0 = x < 0 ? 0 : x;
    const y0 = y < 0 ? 0 : y;
    const x1 = x + w > width ? width : x + w;
    const y1 = y + h > height ? height : y + h;
    if (x0 >= x1 || y0 >= y1) return;

    const r = (rgb >> 16) & 0xff;
    const g = (rgb >> 8) & 0xff;
    const b = rgb & 0xff;
    for (let py = y0; py < y1; py += 1) {
      let idx = (py * width + x0) * 4;
      for (let px = x0; px < x1; px += 1) {
        pixels[idx] = r;
        pixels[idx + 1] = g;
        pixels[idx + 2] = b;
        pixels[idx + 3] = 255;
        idx += 4;
      }
    }
  };
}

function rasterizeTile(ctx: RasterLoopContext, tx: number, ty: number): void {
  const { metrics, mapSize, stampW, stampH, fillRect } = ctx;
  const surfaceByte = ctx.surface[ty * mapSize + tx] ?? 0;
  const water = decodeSurfaceWater(surfaceByte);
  updateTileSample(ctx, tx, ty);

  const rgb =
    water !== WATER_NONE
      ? resolveWaterColor(water, isNavigableTile(ctx.navigableBits, mapSize, tx, ty), tx, ty)
      : resolveLandColor(ctx, surfaceByte, tx, ty);

  const u = (tx + 0.5) / mapSize;
  const v = (ty + 0.5) / mapSize;
  const px = Math.round(metrics.originX + (u - v) * metrics.halfWidth) - ctx.halfStampW;
  const basePy = Math.round(metrics.originY + (u + v) * metrics.halfHeight);
  const py = basePy - Math.round(ctx.avgH * metrics.elevStep);

  if (ctx.avgH > 0) {
    fillRect(px, py + stampH, stampW, ctx.cliffH, SLOPE_EARTH_SHADE);
  }
  if (ty === ctx.lastTile) {
    fillRect(px, py + 1, stampW, Math.max(1, basePy + metrics.slabDepth - (py + 1)), SLAB_SW_COLOR);
  }
  if (tx === ctx.lastTile) {
    fillRect(px, py + 1, stampW, Math.max(1, basePy + metrics.slabDepth - (py + 1)), SLAB_SE_COLOR);
  }
  fillRect(px, py, stampW, stampH, rgb);
}

/**
 * 将 256×256 地形数据纯函数光栅化为等距菱形 RGBA 像素缓冲。
 * 零 DOM、零 CanvasRenderingContext2D、零逐格 Sprite，热循环内零临时对象分配。
 */
export function rasterizeTerrain(
  terrain: TerrainData,
  size: TerrainRasterSize = FULL_TERRAIN_RASTER_SIZE,
): TerrainRasterResult {
  const metrics = computeIsoMetrics(size);
  const pixels = new Uint8Array(metrics.width * metrics.height * 4);
  const mapSize = terrain.header.mapSize;
  const stampW = Math.max(2, Math.ceil(((metrics.halfWidth * 2) / mapSize) * 1.2));
  const stampH = Math.max(2, Math.ceil(((metrics.halfHeight * 2) / mapSize) * 1.4));

  const ctx: RasterLoopContext = {
    heights: terrain.heights,
    surface: terrain.surface,
    navigableBits: terrain.navigableBits,
    grassPalette: CLIMATE_GRASS[terrain.header.climate],
    forestColor: CLIMATE_FOREST[terrain.header.climate],
    metrics,
    mapSize,
    lastTile: mapSize - 1,
    vertexStride: mapSize + 1,
    stampW,
    stampH,
    halfStampW: Math.floor(stampW / 2),
    cliffH: Math.max(1, Math.ceil(metrics.elevStep * 1.2)),
    fillRect: createRectFiller(pixels, metrics.width, metrics.height),
    avgH: 0,
    slopeMode: 0,
  };

  for (let ty = 0; ty < mapSize; ty += 1) {
    for (let tx = 0; tx < mapSize; tx += 1) {
      rasterizeTile(ctx, tx, ty);
    }
  }

  return { pixels, width: metrics.width, height: metrics.height, metrics };
}
