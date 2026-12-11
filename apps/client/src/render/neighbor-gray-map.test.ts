import {
  encodeSurfaceByte,
  MINERAL_NONE,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
} from '@city-link/terrain/codec';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { DownsampledTerrain, NeighborMapEntry } from '../game/neighbor-loader';
import { collectTexts, installMockCanvasAdapter } from '../ui/test-helpers';
import { MAP_SIZE, MapCamera, tileToWorld } from './map-camera';
import {
  getNeighborCenterWorld,
  getNeighborTileOffset,
  NEIGHBOR_TILE_OFFSETS,
  NeighborGrayMap,
  neighborTileToWorld,
  rasterizeGrayNeighborTerrain,
} from './neighbor-gray-map';

function makeDownsampledTerrain(
  fill: (ctx: {
    size: number;
    heights: Uint8Array;
    surface: Uint8Array;
    navigable: Uint8Array;
  }) => void,
): DownsampledTerrain {
  const size = 64;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navigable = new Uint8Array(size * size);
  fill({ size, heights, surface, navigable });
  return { size, climate: 'temperate', heights, surface, navigable };
}

function samplePixel(raster: { pixels: Uint8Array; width: number }, x: number, y: number) {
  const offset = (y * raster.width + x) * 4;
  return {
    r: raster.pixels[offset] ?? 0,
    g: raster.pixels[offset + 1] ?? 0,
    b: raster.pixels[offset + 2] ?? 0,
    a: raster.pixels[offset + 3] ?? 0,
  };
}

describe('neighbor-gray-map 四邻世界对齐、64×64 灰阶地形光栅与浮标渲染', () => {
  let restoreCanvas: (() => void) | null = null;

  beforeAll(() => {
    restoreCanvas = installMockCanvasAdapter();
  });

  afterAll(() => {
    restoreCanvas?.();
  });

  it('四邻格偏移与共享边世界坐标与本城四条边界严格无缝贴合', () => {
    expect(NEIGHBOR_TILE_OFFSETS).toEqual({
      N: { tx: 0, ty: -256 },
      E: { tx: 256, ty: 0 },
      S: { tx: 0, ty: 256 },
      W: { tx: -256, ty: 0 },
    });
    expect(getNeighborTileOffset('N')).toEqual({ tx: 0, ty: -256 });

    // 北邻南边 (tx, 256) 贴合本城北边 (tx, 0)。
    expect(neighborTileToWorld('N', 120, MAP_SIZE)).toEqual(tileToWorld(120, 0));
    // 东邻西边 (0, ty) 贴合本城东边 (256, ty)。
    expect(neighborTileToWorld('E', 0, 88)).toEqual(tileToWorld(MAP_SIZE, 88));
    // 南邻北边 (tx, 0) 贴合本城南边 (tx, 256)。
    expect(neighborTileToWorld('S', 64, 0)).toEqual(tileToWorld(64, MAP_SIZE));
    // 西邻东边 (256, ty) 贴合本城西边 (0, ty)。
    expect(neighborTileToWorld('W', MAP_SIZE, 200)).toEqual(tileToWorld(0, 200));

    expect(getNeighborCenterWorld('E')).toEqual(tileToWorld(MAP_SIZE + 128, 128));
  });

  it('64×64 灰阶地形光栅化：陆地与森林均呈低饱和中性灰、河流呈灰蓝色且外角透明', () => {
    const landAndForest = makeDownsampledTerrain(({ surface }) => {
      // 即便地表标记为森林，灰色画面也绝不画高饱和绿色。
      surface.fill(encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE));
    });
    const riverTerrain = makeDownsampledTerrain(({ surface, navigable }) => {
      surface.fill(encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE));
      navigable.fill(1);
    });
    const lakeTerrain = makeDownsampledTerrain(({ surface }) => {
      surface.fill(encodeSurfaceByte(WATER_LAKE, false, MINERAL_NONE));
    });

    const landRaster = rasterizeGrayNeighborTerrain(landAndForest);
    const riverRaster = rasterizeGrayNeighborTerrain(riverTerrain);
    const lakeRaster = rasterizeGrayNeighborTerrain(lakeTerrain);

    expect(landRaster.width).toBe(512);
    expect(landRaster.worldScale).toBe(16);

    const cx = Math.floor(landRaster.originX);
    const cy = Math.floor(landRaster.originY + 128);
    const landPx = samplePixel(landRaster, cx, cy);
    const riverPx = samplePixel(riverRaster, cx, cy);
    const lakePx = samplePixel(lakeRaster, cx, cy);
    const cornerPx = samplePixel(landRaster, 0, 0);

    // 菱形外角透明，中心不透明。
    expect(cornerPx.a).toBe(0);
    expect(landPx.a).toBe(255);
    expect(riverPx.a).toBe(255);

    // 陆地呈低饱和中性灰，无高饱和绿色。
    expect(Math.abs(landPx.r - landPx.g)).toBeLessThanOrEqual(10);
    expect(Math.abs(landPx.g - landPx.b)).toBeLessThanOrEqual(12);
    expect(landPx.g - landPx.r).toBeLessThan(10);

    // 河流与湖泊呈灰蓝色（蓝通道明显高于红通道，但仍保持低饱和）。
    expect(riverPx.b).toBeGreaterThan(riverPx.r + 20);
    expect(riverPx.b - riverPx.r).toBeLessThan(65);
    expect(lakePx.b).toBeGreaterThan(lakePx.r + 20);
  });

  it('NeighborGrayMap 正确渲染占用邻居（干线/名牌/保护期）、空白邻居与缺失地形占位', () => {
    const downsampled = makeDownsampledTerrain(() => undefined);
    const onTapNeighbor = vi.fn();
    const map = new NeighborGrayMap({
      onTapNeighbor,
      now: () => 1_000_000,
    });

    const entries: NeighborMapEntry[] = [
      {
        edge: 'N',
        slotId: 'slot-n',
        slotX: 1,
        slotY: 0,
        status: 'occupied',
        city: {
          cityId: 'city-n',
          name: '北岭',
          level: 8,
          avatarId: 3,
          protectedUntil: 2_000_000,
          trunkLines: [
            {
              kind: 'highway',
              points: [
                { x: 120, y: 200 },
                { x: 120, y: 255 },
              ],
            },
            {
              kind: 'rail',
              points: [
                { x: 60, y: 180 },
                { x: 160, y: 220 },
              ],
            },
          ],
        },
        terrain: downsampled,
        terrainStatus: 'ready',
      },
      {
        edge: 'E',
        slotId: 'slot-e',
        slotX: 2,
        slotY: 1,
        status: 'empty',
        terrain: null,
        terrainStatus: 'error',
      },
    ];

    map.setNeighbors(entries);
    expect(map.getSlotCount()).toBe(2);

    const texts = collectTexts(map.badgeLayer);
    expect(texts).toContain('北岭 · Lv8');
    expect(texts).toContain('空白');
    expect(texts).toContain('芽');

    // 将镜头移至北邻中心，确认北邻名牌投影到屏幕中央并可见。
    const camera = new MapCamera({ width: 390, height: 844 });
    const northCenter = getNeighborCenterWorld('N');
    camera.setInstant(northCenter.x, northCenter.y, 0.42);
    map.updateScreenLayout(camera);

    const northBadge = map.badgeLayer.children.find((c) => c.label === 'neighbor-badge-N');
    expect(northBadge?.visible).toBe(true);
    expect(northBadge?.x).toBe(195);
    expect(northBadge?.y).toBe(422);

    map.destroy();
    map.destroy(); // 幂等销毁
  });
});
