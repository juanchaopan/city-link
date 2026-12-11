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
    expect(Object.keys(view).sort()).toEqual(['heights', 'size', 'surface']);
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

  it('存储缺失或解码失败时安全降级返回 undefined 且不缓存失败项', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const cache = new TerrainViewCache();

      const missing = await cache.getOrLoad('missing', () => Promise.resolve(null));
      expect(missing).toBeUndefined();
      expect(cache.size).toBe(0);

      const corrupt = await cache.getOrLoad('corrupt', () =>
        Promise.resolve(new Uint8Array([1, 2, 3])),
      );
      expect(corrupt).toBeUndefined();
      expect(cache.size).toBe(0);

      const rejected = await cache.getOrLoad('boom', () => Promise.reject(new Error('io timeout')));
      expect(rejected).toBeUndefined();
      expect(cache.size).toBe(0);
      expect(warnSpy).toHaveBeenCalledTimes(2);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
