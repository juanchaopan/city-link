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
export const SLOPE_EARTH_SHADE = packRgb(132, 120, 94);
export const SLAB_SW_COLOR = packRgb(148, 136, 108);
export const SLAB_SE_COLOR = packRgb(112, 102, 82);

/** 单格顶点高度与坡度方向采样结果（供复用对象原地写入，避免热循环分配）。 */
export interface TileElevationSample {
  readonly climate: Climate;
  avgH: number;
  slopeMode: number;
}

/** 2:1 等距菱形写入目标上下文。 */
export interface DiamondPixelTarget {
  readonly pixels: Uint8Array;
  readonly strideWidth: number;
  readonly clipX0: number;
  readonly clipY0: number;
  readonly clipX1: number;
  readonly clipY1: number;
}

type FillRectFn = (x: number, y: number, w: number, h: number, rgb: number) => void;

interface RasterLoopContext extends TileElevationSample {
  readonly heights: Uint8Array;
  readonly surface: Uint8Array;
  readonly navigableBits: Uint8Array;
  readonly metrics: IsoDiamondMetrics;
  readonly mapSize: number;
  readonly lastTile: number;
  readonly vertexStride: number;
  readonly stampW: number;
  readonly stampH: number;
  readonly halfStampW: number;
  readonly cliffH: number;
  readonly fillRect: FillRectFn;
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

export function blendRgb(base: number, tint: number, ratio: number): number {
  const inv = 1 - ratio;
  const r = clampByte(((base >> 16) & 0xff) * inv + ((tint >> 16) & 0xff) * ratio);
  const g = clampByte(((base >> 8) & 0xff) * inv + ((tint >> 8) & 0xff) * ratio);
  const b = clampByte((base & 0xff) * inv + (tint & 0xff) * ratio);
  return (r << 16) | (g << 8) | b;
}

export function adjustBrightness(rgb: number, delta: number): number {
  const r = clampByte(((rgb >> 16) & 0xff) + delta);
  const g = clampByte(((rgb >> 8) & 0xff) + delta);
  const b = clampByte((rgb & 0xff) + delta);
  return (r << 16) | (g << 8) | b;
}

function readHeight(heights: Uint8Array, index: number): number {
  return heights[index] ?? 0;
}

/** 采样单个地块的平均高程与坡度光照方向（原地写入 out，热循环零分配）。 */
export function sampleTileElevation(
  heights: Uint8Array,
  vertexStride: number,
  tx: number,
  ty: number,
  out: TileElevationSample,
): void {
  const row0 = ty * vertexStride + tx;
  const row1 = row0 + vertexStride;
  const h00 = readHeight(heights, row0);
  const h10 = readHeight(heights, row0 + 1);
  const h01 = readHeight(heights, row1);
  const h11 = readHeight(heights, row1 + 1);
  out.avgH = (h00 + h10 + h01 + h11) / 4;
  if (h00 === h10 && h00 === h01 && h00 === h11) {
    out.slopeMode = 0;
    return;
  }
  const slopeShade = h10 - h00 + (h11 - h01) + (h01 - h00 + (h11 - h10));
  out.slopeMode = slopeShade >= 0 ? 1 : -1;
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
  elevation: TileElevationSample,
  surfaceByte: number,
  tx: number,
  ty: number,
): number {
  const climate = elevation.climate;
  if (isSurfaceForest(surfaceByte)) {
    const canopyDelta = (((tx * 31 + ty * 17) & 3) - 1) * 9;
    return adjustBrightness(CLIMATE_FOREST[climate], canopyDelta + Math.round(elevation.avgH * 3));
  }

  const palette = CLIMATE_GRASS[climate];
  const levelIdx = Math.max(0, Math.min(palette.length - 1, Math.round(elevation.avgH)));
  let color = palette[levelIdx] ?? palette[0] ?? FALLBACK_GRASS_COLOR;
  color = adjustBrightness(color, ((tx ^ ty) & 1) === 0 ? 3 : -2);

  if (elevation.slopeMode !== 0) {
    const earth = elevation.slopeMode > 0 ? SLOPE_EARTH_SUN : SLOPE_EARTH_SHADE;
    color = blendRgb(color, earth, 0.48);
  }

  const mineral = decodeSurfaceMineral(surfaceByte);
  if (mineral !== MINERAL_NONE) {
    const tint = MINERAL_TINTS[mineral] ?? -1;
    if (tint >= 0) color = blendRgb(color, tint, 0.36);
  }
  return color;
}

/** 按气候、地表编码、通航标记与高程样本计算单格地形 RGB 颜色（零临时对象分配）。 */
export function resolveTerrainTileColor(
  elevation: TileElevationSample,
  surfaceByte: number,
  navigable: boolean,
  tx: number,
  ty: number,
): number {
  const water = decodeSurfaceWater(surfaceByte);
  if (water !== WATER_NONE) {
    return resolveWaterColor(water, navigable, tx, ty);
  }
  return resolveLandColor(elevation, surfaceByte, tx, ty);
}

/** 向 RGBA 缓冲写入一条裁剪后的水平不透明像素线段。 */
export function fillPixelSpan(
  target: DiamondPixelTarget,
  y: number,
  x0: number,
  x1: number,
  rgb: number,
): void {
  if (y < target.clipY0 || y >= target.clipY1) return;
  const cx0 = x0 < target.clipX0 ? target.clipX0 : x0;
  const cx1 = x1 > target.clipX1 ? target.clipX1 : x1;
  if (cx0 >= cx1) return;

  const r = (rgb >> 16) & 0xff;
  const g = (rgb >> 8) & 0xff;
  const b = rgb & 0xff;
  const pixels = target.pixels;
  let idx = (y * target.strideWidth + cx0) * 4;
  for (let px = cx0; px < cx1; px += 1) {
    pixels[idx] = r;
    pixels[idx + 1] = g;
    pixels[idx + 2] = b;
    pixels[idx + 3] = 255;
    idx += 4;
  }
}

/**
 * 在 RGBA 缓冲中无裂缝光栅化单个 2:1 等距菱形。
 * tileH 必须为正偶数（如 4 或 16），对应菱形宽 2*tileH。
 */
export function fillIsoDiamond(
  target: DiamondPixelTarget,
  topX: number,
  topY: number,
  tileH: number,
  rgb: number,
): void {
  const halfH = tileH >> 1;
  for (let ry = 0; ry < tileH; ry += 1) {
    const halfSpan = (ry < halfH ? ry + 1 : tileH - ry) * 2;
    fillPixelSpan(target, topY + ry, topX - halfSpan, topX + halfSpan, rgb);
  }
}

/** 绘制等距菱形下半边（用于垂直立面与边界底板叠层）。 */
export function fillIsoLowerHalf(
  target: DiamondPixelTarget,
  topX: number,
  topY: number,
  tileH: number,
  rgb: number,
): void {
  const halfH = tileH >> 1;
  for (let ry = halfH; ry < tileH; ry += 1) {
    const halfSpan = (tileH - ry) * 2;
    fillPixelSpan(target, topY + ry, topX - halfSpan, topX + halfSpan, rgb);
  }
}

function createRectFiller(pixels: Uint8Array, width: number, height: number): FillRectFn {
  const target: DiamondPixelTarget = {
    pixels,
    strideWidth: width,
    clipX0: 0,
    clipY0: 0,
    clipX1: width,
    clipY1: height,
  };
  return (x, y, w, h, rgb) => {
    for (let py = y; py < y + h; py += 1) {
      fillPixelSpan(target, py, x, x + w, rgb);
    }
  };
}

function rasterizeTile(ctx: RasterLoopContext, tx: number, ty: number): void {
  const { metrics, mapSize, stampW, stampH, fillRect } = ctx;
  const surfaceByte = ctx.surface[ty * mapSize + tx] ?? 0;
  sampleTileElevation(ctx.heights, ctx.vertexStride, tx, ty, ctx);

  const rgb = resolveTerrainTileColor(
    ctx,
    surfaceByte,
    isNavigableTile(ctx.navigableBits, mapSize, tx, ty),
    tx,
    ty,
  );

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
    climate: terrain.header.climate,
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
