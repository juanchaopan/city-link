import {
  type Climate,
  encodeSurfaceByte,
  MINERAL_IRON,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import { describe, expect, it } from 'vitest';
import {
  computeIsoMetrics,
  FULL_TERRAIN_RASTER_SIZE,
  projectTerrainEdgePoint,
  rasterizeTerrain,
  THUMB_TERRAIN_RASTER_SIZE,
} from './terrain-raster';

function makeTestTerrain(
  climate: Climate,
  configure?: (ctx: {
    size: number;
    heights: Uint8Array;
    surface: Uint8Array;
    navBytes: Uint8Array;
  }) => void,
): TerrainData {
  const size = 32;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navBytes = new Uint8Array(size * size);
  const edgeBuildableBits = new Uint8Array((size >> 3) * 4);

  configure?.({ size, heights, surface, navBytes });

  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate,
      seed: 42,
      salt: 0,
      terrainScore: 800,
      mineralArea: 0,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navBytes),
    edgeBuildableBits,
  };
}

function readRgba(
  pixels: Uint8Array,
  width: number,
  x: number,
  y: number,
): [number, number, number, number] {
  const idx = (y * width + x) * 4;
  return [pixels[idx] ?? 0, pixels[idx + 1] ?? 0, pixels[idx + 2] ?? 0, pixels[idx + 3] ?? 0];
}

describe('terrain-raster 纯函数等距光栅化', () => {
  it('输出精确的全景与缩略图 RGBA 像素缓冲尺寸，且菱形内不透明、外角透明', () => {
    const terrain = makeTestTerrain('temperate');
    const full = rasterizeTerrain(terrain, FULL_TERRAIN_RASTER_SIZE);
    expect(full.width).toBe(FULL_TERRAIN_RASTER_SIZE.width);
    expect(full.height).toBe(FULL_TERRAIN_RASTER_SIZE.height);
    expect(full.pixels.byteLength).toBe(
      FULL_TERRAIN_RASTER_SIZE.width * FULL_TERRAIN_RASTER_SIZE.height * 4,
    );

    const centerY = Math.round(full.metrics.originY + full.metrics.halfHeight);
    expect(readRgba(full.pixels, full.width, full.metrics.originX, centerY)[3]).toBe(255);
    expect(readRgba(full.pixels, full.width, 0, 0)[3]).toBe(0);
    expect(readRgba(full.pixels, full.width, full.width - 1, 0)[3]).toBe(0);

    const thumb = rasterizeTerrain(terrain, THUMB_TERRAIN_RASTER_SIZE);
    expect(thumb.pixels.byteLength).toBe(
      THUMB_TERRAIN_RASTER_SIZE.width * THUMB_TERRAIN_RASTER_SIZE.height * 4,
    );
  });

  it('按寒冷、温和、炎热气候呈现明显可区分的陆地色差', () => {
    const cold = rasterizeTerrain(makeTestTerrain('cold'), THUMB_TERRAIN_RASTER_SIZE);
    const temperate = rasterizeTerrain(makeTestTerrain('temperate'), THUMB_TERRAIN_RASTER_SIZE);
    const hot = rasterizeTerrain(makeTestTerrain('hot'), THUMB_TERRAIN_RASTER_SIZE);

    const cx = cold.metrics.originX;
    const cy = Math.round(cold.metrics.originY + cold.metrics.halfHeight);
    const cRgb = readRgba(cold.pixels, cold.width, cx, cy);
    const tRgb = readRgba(temperate.pixels, temperate.width, cx, cy);
    const hRgb = readRgba(hot.pixels, hot.width, cx, cy);

    expect(cRgb[2]).toBeGreaterThan(tRgb[2]);
    expect(hRgb[0]).toBeGreaterThan(tRgb[0]);
    expect(tRgb[1]).toBeGreaterThan(cRgb[1]);
  });

  it('正确为通航河流、湖泊、海洋、森林与矿产着色', () => {
    const plain = rasterizeTerrain(makeTestTerrain('temperate'), THUMB_TERRAIN_RASTER_SIZE);
    const river = rasterizeTerrain(
      makeTestTerrain('temperate', ({ surface, navBytes }) => {
        surface.fill(encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE));
        navBytes.fill(1);
      }),
      THUMB_TERRAIN_RASTER_SIZE,
    );
    const lake = rasterizeTerrain(
      makeTestTerrain('temperate', ({ surface }) => {
        surface.fill(encodeSurfaceByte(WATER_LAKE, false, MINERAL_NONE));
      }),
      THUMB_TERRAIN_RASTER_SIZE,
    );
    const sea = rasterizeTerrain(
      makeTestTerrain('temperate', ({ surface }) => {
        surface.fill(encodeSurfaceByte(WATER_SEA, false, MINERAL_NONE));
      }),
      THUMB_TERRAIN_RASTER_SIZE,
    );
    const forest = rasterizeTerrain(
      makeTestTerrain('temperate', ({ surface }) => {
        surface.fill(encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE));
      }),
      THUMB_TERRAIN_RASTER_SIZE,
    );
    const mineral = rasterizeTerrain(
      makeTestTerrain('temperate', ({ surface }) => {
        surface.fill(encodeSurfaceByte(WATER_NONE, false, MINERAL_IRON));
      }),
      THUMB_TERRAIN_RASTER_SIZE,
    );

    const cx = plain.metrics.originX;
    const cy = Math.round(plain.metrics.originY + plain.metrics.halfHeight);
    const plainPx = readRgba(plain.pixels, plain.width, cx, cy);
    const riverPx = readRgba(river.pixels, river.width, cx, cy);
    const lakePx = readRgba(lake.pixels, lake.width, cx, cy);
    const seaPx = readRgba(sea.pixels, sea.width, cx, cy);
    const forestPx = readRgba(forest.pixels, forest.width, cx, cy);
    const mineralPx = readRgba(mineral.pixels, mineral.width, cx, cy);

    expect(riverPx[2]).toBeGreaterThan(riverPx[0] + 100);
    expect(lakePx[2]).toBeGreaterThan(lakePx[0] + 80);
    expect(seaPx[2]).toBeGreaterThan(seaPx[0] + 80);
    expect(riverPx[2]).toBeGreaterThan(seaPx[2]);
    expect(forestPx[1]).toBeLessThan(plainPx[1] - 40);
    expect(mineralPx[0]).not.toBe(plainPx[0]);
  });

  it('边界线头坐标投影在四条边及越界输入下均保持在像素缓冲安全范围内', () => {
    const metrics = computeIsoMetrics(FULL_TERRAIN_RASTER_SIZE);
    for (const edge of ['N', 'E', 'S', 'W'] as const) {
      for (const cell of [-5, 0, 128, 255, 400]) {
        const pt = projectTerrainEdgePoint(edge, cell, 256, metrics);
        expect(pt.x).toBeGreaterThanOrEqual(0);
        expect(pt.x).toBeLessThan(metrics.width);
        expect(pt.y).toBeGreaterThanOrEqual(0);
        expect(pt.y).toBeLessThan(metrics.height);
      }
    }
  });

  it('带高程、阳坡/阴坡、矿物与边缘裙边的复合地形光栅化结果确定且逐像素一致', () => {
    const complex = makeTestTerrain('temperate', ({ size, heights, surface, navBytes }) => {
      const stride = size + 1;
      for (let y = 0; y <= size; y += 1) {
        for (let x = 0; x <= size; x += 1) {
          heights[y * stride + x] = (x + y) % 5;
        }
      }
      for (let ty = 0; ty < size; ty += 1) {
        for (let tx = 0; tx < size; tx += 1) {
          const idx = ty * size + tx;
          if (tx < 4) {
            surface[idx] = encodeSurfaceByte(WATER_SEA, false, MINERAL_NONE);
          } else if (ty === 10) {
            surface[idx] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
            navBytes[idx] = tx % 2;
          } else if (tx > 20 && ty > 20) {
            surface[idx] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
          } else if (tx % 5 === 0) {
            surface[idx] = encodeSurfaceByte(WATER_NONE, false, MINERAL_IRON);
          }
        }
      }
    });

    const first = rasterizeTerrain(complex, THUMB_TERRAIN_RASTER_SIZE);
    const second = rasterizeTerrain(complex, THUMB_TERRAIN_RASTER_SIZE);
    expect(first.pixels).toEqual(second.pixels);

    let opaqueCount = 0;
    for (let i = 3; i < first.pixels.length; i += 4) {
      if (first.pixels[i] === 255) opaqueCount += 1;
    }
    expect(opaqueCount).toBeGreaterThan(1_000);
  });
});
