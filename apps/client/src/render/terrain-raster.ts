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

type Rgb = readonly [r: number, g: number, b: number];

const CLIMATE_GRASS: Record<Climate, readonly Rgb[]> = {
  temperate: [
    [134, 192, 98],
    [150, 202, 112],
    [164, 198, 122],
    [176, 188, 138],
    [192, 194, 170],
  ],
  cold: [
    [114, 166, 132],
    [130, 178, 146],
    [150, 188, 164],
    [180, 206, 202],
    [220, 234, 240],
  ],
  hot: [
    [158, 184, 92],
    [176, 192, 102],
    [194, 184, 108],
    [206, 172, 116],
    [206, 164, 126],
  ],
};

const CLIMATE_FOREST: Record<Climate, Rgb> = {
  temperate: [54, 118, 60],
  cold: [44, 98, 74],
  hot: [72, 118, 54],
};

const MINERAL_TINTS: Record<number, Rgb> = {
  [MINERAL_STONE]: [172, 168, 158],
  [MINERAL_COAL]: [76, 78, 82],
  [MINERAL_IRON]: [166, 114, 86],
  [MINERAL_COPPER]: [110, 164, 144],
  [MINERAL_RARE]: [212, 184, 96],
  [MINERAL_MIXED]: [152, 142, 126],
};

const WATER_RIVER_NAV: Rgb = [70, 176, 230];
const WATER_RIVER_PLAIN: Rgb = [86, 162, 208];
const WATER_LAKE_COLOR: Rgb = [60, 144, 196];
const WATER_SEA_COLOR: Rgb = [42, 116, 168];
const SLOPE_EARTH_SUN: Rgb = [176, 164, 132];
const SLOPE_EARTH_SHADE: Rgb = [132, 120, 94];
const SLAB_SW_COLOR: Rgb = [148, 136, 108];
const SLAB_SE_COLOR: Rgb = [112, 102, 82];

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

function blendRgb(base: Rgb, tint: Rgb, ratio: number): Rgb {
  const inv = 1 - ratio;
  return [
    clampByte(base[0] * inv + tint[0] * ratio),
    clampByte(base[1] * inv + tint[1] * ratio),
    clampByte(base[2] * inv + tint[2] * ratio),
  ];
}

function adjustBrightness(rgb: Rgb, delta: number): Rgb {
  return [clampByte(rgb[0] + delta), clampByte(rgb[1] + delta), clampByte(rgb[2] + delta)];
}

function sampleTileHeight(
  heights: Uint8Array,
  vertexStride: number,
  tx: number,
  ty: number,
): { avgH: number; slopeShade: number; isSlope: boolean } {
  const row0 = ty * vertexStride + tx;
  const row1 = row0 + vertexStride;
  const h00 = heights[row0] ?? 0;
  const h10 = heights[row0 + 1] ?? 0;
  const h01 = heights[row1] ?? 0;
  const h11 = heights[row1 + 1] ?? 0;
  const avgH = (h00 + h10 + h01 + h11) / 4;
  const isSlope = h00 !== h10 || h00 !== h01 || h00 !== h11;
  const slopeShade = h10 - h00 + (h11 - h01) + (h01 - h00 + (h11 - h10));
  return { avgH, slopeShade, isSlope };
}

function resolveWaterColor(water: number, navigable: boolean, tx: number, ty: number): Rgb {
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
  climate: Climate,
  surfaceByte: number,
  heightInfo: { avgH: number; slopeShade: number; isSlope: boolean },
  tx: number,
  ty: number,
): Rgb {
  if (isSurfaceForest(surfaceByte)) {
    const base = CLIMATE_FOREST[climate];
    const canopyDelta = (((tx * 31 + ty * 17) & 3) - 1) * 9;
    return adjustBrightness(base, canopyDelta + Math.round(heightInfo.avgH * 3));
  }

  const palette = CLIMATE_GRASS[climate];
  const levelIdx = Math.max(0, Math.min(palette.length - 1, Math.round(heightInfo.avgH)));
  let color = palette[levelIdx] ?? palette[0] ?? ([134, 192, 98] as const);

  const grain = ((tx ^ ty) & 1) === 0 ? 3 : -2;
  color = adjustBrightness(color, grain);

  if (heightInfo.isSlope) {
    const earth = heightInfo.slopeShade >= 0 ? SLOPE_EARTH_SUN : SLOPE_EARTH_SHADE;
    color = blendRgb(color, earth, 0.48);
  }

  const mineral = decodeSurfaceMineral(surfaceByte);
  if (mineral !== MINERAL_NONE) {
    const tint = MINERAL_TINTS[mineral];
    if (tint) color = blendRgb(color, tint, 0.36);
  }
  return color;
}

function writePixel(
  pixels: Uint8Array,
  metrics: IsoDiamondMetrics,
  x: number,
  y: number,
  rgb: Rgb,
): void {
  if (x < 0 || x >= metrics.width || y < 0 || y >= metrics.height) return;
  const idx = (y * metrics.width + x) * 4;
  pixels[idx] = rgb[0];
  pixels[idx + 1] = rgb[1];
  pixels[idx + 2] = rgb[2];
  pixels[idx + 3] = 255;
}

function fillRect(
  pixels: Uint8Array,
  metrics: IsoDiamondMetrics,
  x: number,
  y: number,
  rect: { w: number; h: number; rgb: Rgb },
): void {
  for (let dy = 0; dy < rect.h; dy += 1) {
    for (let dx = 0; dx < rect.w; dx += 1) {
      writePixel(pixels, metrics, x + dx, y + dy, rect.rgb);
    }
  }
}

function drawBoundarySlab(
  pixels: Uint8Array,
  metrics: IsoDiamondMetrics,
  px: number,
  py: number,
  params: { basePy: number; stampW: number; rgb: Rgb },
): void {
  const bottomY = params.basePy + metrics.slabDepth;
  const skirtHeight = Math.max(1, bottomY - py);
  fillRect(pixels, metrics, px, py, { w: params.stampW, h: skirtHeight, rgb: params.rgb });
}

/**
 * 将 256×256 地形数据纯函数光栅化为等距菱形 RGBA 像素缓冲。
 * 零 DOM、零 CanvasRenderingContext2D、零逐格 Sprite，双端可单次上传纹理绘制。
 */
export function rasterizeTerrain(
  terrain: TerrainData,
  size: TerrainRasterSize = FULL_TERRAIN_RASTER_SIZE,
): TerrainRasterResult {
  const metrics = computeIsoMetrics(size);
  const pixels = new Uint8Array(metrics.width * metrics.height * 4);
  const mapSize = terrain.header.mapSize;
  const vertexStride = mapSize + 1;
  const stampW = Math.max(2, Math.ceil(((metrics.halfWidth * 2) / mapSize) * 1.2));
  const stampH = Math.max(2, Math.ceil(((metrics.halfHeight * 2) / mapSize) * 1.4));
  const cliffH = Math.max(1, Math.ceil(metrics.elevStep * 1.2));

  for (let ty = 0; ty < mapSize; ty += 1) {
    for (let tx = 0; tx < mapSize; tx += 1) {
      const surfaceByte = terrain.surface[ty * mapSize + tx] ?? 0;
      const water = decodeSurfaceWater(surfaceByte);
      const heightInfo = sampleTileHeight(terrain.heights, vertexStride, tx, ty);
      const rgb =
        water !== WATER_NONE
          ? resolveWaterColor(
              water,
              isNavigableTile(terrain.navigableBits, mapSize, tx, ty),
              tx,
              ty,
            )
          : resolveLandColor(terrain.header.climate, surfaceByte, heightInfo, tx, ty);

      const u = (tx + 0.5) / mapSize;
      const v = (ty + 0.5) / mapSize;
      const px = Math.round(metrics.originX + (u - v) * metrics.halfWidth) - Math.floor(stampW / 2);
      const basePy = Math.round(metrics.originY + (u + v) * metrics.halfHeight);
      const py = basePy - Math.round(heightInfo.avgH * metrics.elevStep);

      if (heightInfo.avgH > 0) {
        fillRect(pixels, metrics, px, py + stampH, {
          w: stampW,
          h: cliffH,
          rgb: SLOPE_EARTH_SHADE,
        });
      }
      if (ty === mapSize - 1) {
        drawBoundarySlab(pixels, metrics, px, py + 1, { basePy, stampW, rgb: SLAB_SW_COLOR });
      }
      if (tx === mapSize - 1) {
        drawBoundarySlab(pixels, metrics, px, py + 1, { basePy, stampW, rgb: SLAB_SE_COLOR });
      }
      fillRect(pixels, metrics, px, py, { w: stampW, h: stampH, rgb });
    }
  }

  return { pixels, width: metrics.width, height: metrics.height, metrics };
}
