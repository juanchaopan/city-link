import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  WATER_RIVER,
  type TerrainData,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import { AppError } from '../../shared';
import { decodeTerrainView, MAX_CACHED_TERRAINS, TerrainViewCache } from './terrain-cache';

function makeEncodedTerrain(seed: number, riverTile?: number): Uint8Array {
  const heights = new Uint8Array((MAP_SIZE + 1) * (MAP_SIZE + 1));
  const surface = new Uint8Array(MAP_SIZE * MAP_SIZE);
  heights[10 * (MAP_SIZE + 1) + 10] = seed % 3;
  if (riverTile !== undefined) {
    surface[riverTile] = WATER_RIVER;
  }
  const data: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed,
      salt: 1,
      terrainScore: 8000,
      mineralArea: 100,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights,
    surface,
    navigableBits: new Uint8Array((MAP_SIZE * MAP_SIZE) / 8),
    edgeBuildableBits: new Uint8Array((MAP_SIZE * 4) / 8),
  };
  return encodeTerrain(data);
}

function makeDummyView(markerHeight: number) {
  const heights = new Uint8Array((MAP_SIZE + 1) * (MAP_SIZE + 1));
  heights[0] = markerHeight;
  return {
    size: MAP_SIZE,
    heights,
    surface: new Uint8Array(MAP_SIZE * MAP_SIZE),
  };
}

describe('TerrainViewCache', () => {
  it('decodeTerrainView 解码压缩地形并仅保留轻量 SimTerrainView 字段', () => {
    const riverIdx = 20 * MAP_SIZE + 15;
    const bytes = makeEncodedTerrain(2, riverIdx);
    const view = decodeTerrainView(bytes);

    expect(view.size).toBe(MAP_SIZE);
    expect(view.heights.length).toBe((MAP_SIZE + 1) * (MAP_SIZE + 1));
    expect(view.surface.length).toBe(MAP_SIZE * MAP_SIZE);
    expect(view.heights[10 * (MAP_SIZE + 1) + 10]).toBe(2);
    expect(view.surface[riverIdx]).toBe(WATER_RIVER);
    expect(Object.keys(view).sort()).toEqual([
      'coastal',
      'heights',
      'navigableBits',
      'size',
      'surface',
    ]);
  });

  it('同 terrainFileId 命中缓存零重复读取与解压，并按 LRU 淘汰最久未用项', async () => {
    const cache = new TerrainViewCache(2);
    const bytesA = makeEncodedTerrain(1);
    const bytesB = makeEncodedTerrain(2);
    const bytesC = makeEncodedTerrain(1);
    const byId = new Map<string, Uint8Array>([
      ['t-a', bytesA],
      ['t-b', bytesB],
      ['t-c', bytesC],
    ]);
    const loader = vi.fn((id: string) => Promise.resolve(byId.get(id) ?? null));

    const firstA = await cache.getOrLoad('t-a', loader);
    const secondA = await cache.getOrLoad('t-a', loader);
    expect(firstA).toBeDefined();
    expect(secondA).toBe(firstA);
    expect(loader).toHaveBeenCalledTimes(1);

    await cache.getOrLoad('t-b', loader);
    expect(cache.size).toBe(2);

    // 再次访问 t-a 使其成为最近使用，t-b 成为最久未用
    expect(cache.get('t-a')).toBe(firstA);

    // 写入 t-c 后应淘汰 t-b 而保留 t-a 与 t-c
    await cache.getOrLoad('t-c', loader);
    expect(cache.size).toBe(2);
    expect(cache.has('t-a')).toBe(true);
    expect(cache.has('t-b')).toBe(false);
    expect(cache.has('t-c')).toBe(true);
    expect(loader).toHaveBeenCalledTimes(3);
  });

  it('默认严格受 MAX_CACHED_TERRAINS (64) 容量上限约束', () => {
    expect(MAX_CACHED_TERRAINS).toBe(64);
    const cache = new TerrainViewCache();

    for (let i = 0; i < 80; i++) {
      cache.set(`terrain-${String(i)}`, makeDummyView(i % 5));
      expect(cache.size).toBeLessThanOrEqual(MAX_CACHED_TERRAINS);
    }

    expect(cache.size).toBe(MAX_CACHED_TERRAINS);
    for (let i = 0; i < 16; i++) {
      expect(cache.has(`terrain-${String(i)}`)).toBe(false);
    }
    for (let i = 16; i < 80; i++) {
      expect(cache.has(`terrain-${String(i)}`)).toBe(true);
    }
  });

  it('存储缺失、解码失败或 I/O 异常时 fail-closed 抛出可重试 INTERNAL 错误且不缓存失败项，并去重同键并发在途加载（C16）', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const cache = new TerrainViewCache();

      await expect(cache.getOrLoad('missing', () => Promise.resolve(null))).rejects.toMatchObject({
        code: 'INTERNAL',
        message: '地形数据暂不可用，请重试',
      });
      expect(cache.size).toBe(0);

      await expect(
        cache.getOrLoad('corrupt', () => Promise.resolve(new Uint8Array([1, 2, 3]))),
      ).rejects.toBeInstanceOf(AppError);
      expect(cache.size).toBe(0);

      await expect(
        cache.getOrLoad('boom', () => Promise.reject(new Error('io timeout'))),
      ).rejects.toMatchObject({
        code: 'INTERNAL',
        message: '地形数据暂不可用，请重试',
      });
      expect(cache.size).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(3);

      // 并发请求同一 terrainFileId 时合并为单次加载与解码
      const bytes = makeEncodedTerrain(3);
      let resolveLoad!: (value: Uint8Array | null) => void;
      const loader = vi.fn(
        () =>
          new Promise<Uint8Array | null>((resolve) => {
            resolveLoad = resolve;
          }),
      );
      const p1 = cache.getOrLoad('concurrent-1', loader);
      const p2 = cache.getOrLoad('concurrent-1', loader);
      const p3 = cache.getOrLoad('concurrent-1', loader);
      expect(loader).toHaveBeenCalledTimes(1);
      resolveLoad(bytes);
      const [v1, v2, v3] = await Promise.all([p1, p2, p3]);
      expect(v1).toBe(v2);
      expect(v2).toBe(v3);
      expect(cache.size).toBe(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
