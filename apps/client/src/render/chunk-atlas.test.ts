import {
  encodeSurfaceByte,
  MINERAL_IRON,
  MINERAL_NONE,
  packNavigableBits,
  type TerrainData,
  WATER_NONE,
  WATER_RIVER,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import {
  ATLAS_CELL_SIZE,
  BAKED_ATLAS_SIZE,
  bakeChunkPixels,
  ChunkAtlasMap,
  computeVisibleChunks,
  DETAILED_CACHE_LIMIT,
  DETAILED_CHUNK_HEIGHT,
  DETAILED_CHUNK_WIDTH,
  DirtyChunkQueue,
  getChunkWorldBounds,
  MAX_ATLAS_DIMENSION,
  MAX_BAKE_PER_FRAME,
  rasterizeDetailedChunk,
} from './chunk-atlas';
import { createCityMapView } from './city-map-view';
import { CITY_CENTER_WORLD, MAP_SIZE, MapCamera, TOTAL_CHUNKS, ZOOM_TIERS } from './map-camera';

function fillTestHeights(heights: Uint8Array, size: number): void {
  const stride = size + 1;
  for (let y = 121; y < 140; y += 1) {
    for (let x = 121; x < 140; x += 1) {
      heights[y * stride + x] = 2;
    }
  }
}

function fillTestSurface(surface: Uint8Array, navBytes: Uint8Array, size: number): void {
  for (let ty = 0; ty < size; ty += 1) {
    const row = ty * size;
    for (let tx = 60; tx < 65; tx += 1) {
      surface[row + tx] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
      navBytes[row + tx] = 1;
    }
  }
  for (let ty = 0; ty < 32; ty += 1) {
    const row = ty * size;
    for (let tx = 0; tx < 32; tx += 1) {
      surface[row + tx] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
    }
  }
  surface[128 * size + 128] = encodeSurfaceByte(WATER_NONE, false, MINERAL_IRON);
}

function makeTerrain256(): TerrainData {
  const size = MAP_SIZE;
  const heights = new Uint8Array((size + 1) * (size + 1));
  const surface = new Uint8Array(size * size);
  const navBytes = new Uint8Array(size * size);
  const edgeBuildableBits = new Uint8Array((size >> 3) * 4);

  fillTestHeights(heights, size);
  fillTestSurface(surface, navBytes, size);

  return {
    header: {
      formatVersion: 1,
      mapSize: size,
      heightLevels: 5,
      slopeRun: 1,
      riverWidth: 5,
      climate: 'temperate',
      seed: 101,
      salt: 0,
      terrainScore: 850,
      mineralArea: 120,
      flags: { coastal: false, gateway: true, confluence: false, inland: false },
      terrainVersion: 1,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navBytes),
    edgeBuildableBits,
  };
}

function countOpaquePixelsInSlot(atlasPixels: Uint8Array, cx: number, cy: number): number {
  const x0 = cx * ATLAS_CELL_SIZE;
  const y0 = cy * ATLAS_CELL_SIZE;
  let count = 0;
  for (let y = y0; y < y0 + ATLAS_CELL_SIZE; y += 1) {
    for (let x = x0; x < x0 + ATLAS_CELL_SIZE; x += 1) {
      if (atlasPixels[(y * BAKED_ATLAS_SIZE + x) * 4 + 3] === 255) {
        count += 1;
      }
    }
  }
  return count;
}

describe('chunk-atlas 16×16 分块视野剔除、2048 预画图集与脏块分帧队列', () => {
  it('视野到 16×16 分块换算仅返回相交分块并剔除越界视野', () => {
    const chunk0 = getChunkWorldBounds(0, 0);
    expect(chunk0.maxX - chunk0.minX).toBe(DETAILED_CHUNK_WIDTH);
    expect(chunk0.maxY - chunk0.minY).toBe(DETAILED_CHUNK_HEIGHT);

    // 完全在城市范围外的视口应剔除全部 256 块。
    const farAway = computeVisibleChunks({
      minX: 20_000,
      maxX: 21_000,
      minY: 20_000,
      maxY: 21_000,
    });
    expect(farAway).toHaveLength(0);

    // 街道档近景视口仅包含少量中心附近分块，远小于全城 256 块。
    const camera = new MapCamera({ width: 390, height: 844 });
    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.street);
    const streetVisible = computeVisibleChunks(camera.getViewportWorldBounds(), 1);
    expect(streetVisible.length).toBeGreaterThan(0);
    expect(streetVisible.length).toBeLessThan(64);
    for (const c of streetVisible) {
      expect(c.cx).toBeGreaterThanOrEqual(0);
      expect(c.cx).toBeLessThan(16);
      expect(c.cy).toBeGreaterThanOrEqual(0);
      expect(c.cy).toBeLessThan(16);
    }

    // 覆盖全城的大视口返回全部 256 块。
    const fullVisible = computeVisibleChunks(
      { minX: -5000, maxX: 5000, minY: -500, maxY: 5000 },
      0,
    );
    expect(fullVisible).toHaveLength(TOTAL_CHUNKS);
  });

  it('图集尺寸严格为 2048×2048 且不超过 4096×4096 上限，脏块队列每帧最多重绘 2 块', () => {
    expect(BAKED_ATLAS_SIZE).toBe(2048);
    expect(BAKED_ATLAS_SIZE).toBeLessThanOrEqual(MAX_ATLAS_DIMENSION);
    expect(MAX_BAKE_PER_FRAME).toBe(2);

    const queue = new DirtyChunkQueue();
    queue.markDirty(3);
    queue.markDirty(3); // 去重
    queue.markDirty(7);
    queue.markDirty(12);
    queue.markDirty(19);
    queue.markDirty(-1); // 越界忽略
    queue.markDirty(TOTAL_CHUNKS); // 越界忽略
    expect(queue.pendingCount).toBe(4);

    const processed: number[] = [];
    const baked1 = queue.flush(undefined, (idx) => processed.push(idx));
    expect(baked1).toBe(2);
    expect(processed).toEqual([3, 7]);
    expect(queue.pendingCount).toBe(2);

    const baked2 = queue.flush(MAX_BAKE_PER_FRAME, (idx) => processed.push(idx));
    expect(baked2).toBe(2);
    expect(processed).toEqual([3, 7, 12, 19]);
    expect(queue.hasDirty()).toBe(false);
  });

  it('单块预画烘焙与精细分块光栅化输出非空不透明地形且槽位互不串扰', () => {
    const terrain = makeTerrain256();
    const atlasPixels = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);

    bakeChunkPixels(terrain, 4, 4, atlasPixels);
    expect(countOpaquePixelsInSlot(atlasPixels, 4, 4)).toBeGreaterThan(2000);
    // 相邻槽位未被误写。
    expect(countOpaquePixelsInSlot(atlasPixels, 5, 4)).toBe(0);
    expect(countOpaquePixelsInSlot(atlasPixels, 4, 5)).toBe(0);

    const detailed = rasterizeDetailedChunk(terrain, 8, 8);
    expect(detailed.byteLength).toBe(DETAILED_CHUNK_WIDTH * DETAILED_CHUNK_HEIGHT * 4);
    let opaqueDetailed = 0;
    for (let i = 3; i < detailed.length; i += 4) {
      if (detailed[i] === 255) opaqueDetailed += 1;
    }
    expect(opaqueDetailed).toBeGreaterThan(40_000);
  });

  it('ChunkAtlasMap 与 CityMapView 正确维护 2048×2048 图集、精细缓存淘汰、分帧脏块与销毁', () => {
    const terrain = makeTerrain256();
    const chunkMap = new ChunkAtlasMap(terrain);
    const camera = new MapCamera({ width: 390, height: 844 });

    chunkMap.update(camera.getViewportWorldBounds(), 'baked');
    const bakedStats = chunkMap.getStats();
    expect(bakedStats.atlasWidth).toBe(2048);
    expect(bakedStats.atlasHeight).toBe(2048);
    expect(bakedStats.visibleChunkCount).toBeGreaterThan(0);
    expect(bakedStats.visibleChunkCount).toBeLessThan(TOTAL_CHUNKS);
    expect(bakedStats.detailedCacheSize).toBe(0);

    // 切到精细模式并多点移动视野，验证按需光栅化与 LRU 上限控制。
    camera.setInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.closeup);
    for (let i = 0; i < 6; i += 1) {
      camera.setInstant(-1500 + i * 600, 1200 + i * 250, ZOOM_TIERS.closeup);
      chunkMap.update(camera.getViewportWorldBounds(), 'detailed');
    }
    expect(chunkMap.getStats().detailedCacheSize).toBeGreaterThan(0);
    expect(chunkMap.getStats().detailedCacheSize).toBeLessThanOrEqual(DETAILED_CACHE_LIMIT);

    // 标脏 5 块，单次 update 只重绘 2 块。
    for (let cx = 0; cx < 5; cx += 1) {
      chunkMap.markChunkDirty(cx, 0);
    }
    chunkMap.update(camera.getViewportWorldBounds(), 'baked');
    expect(chunkMap.getStats().pendingDirtyCount).toBe(3);

    chunkMap.destroy();
    chunkMap.destroy(); // 幂等销毁

    // CityMapView 完整组装与统计口径校验。
    const mapView = createCityMapView({
      terrain,
      viewport: { width: 390, height: 844 },
    });
    const stats = mapView.getRenderStats();
    expect(stats.atlasWidth).toBe(2048);
    expect(stats.atlasHeight).toBe(2048);
    expect(stats.atlasWidth).toBeLessThanOrEqual(MAX_ATLAS_DIMENSION);
    expect(stats.renderMode).toBe('baked');
    expect(stats.zoomTier).toBe('district');
    expect(stats.visibleChunkCount).toBeGreaterThan(0);

    mapView.setCameraInstant(CITY_CENTER_WORLD.x, CITY_CENTER_WORLD.y, ZOOM_TIERS.street);
    expect(mapView.getRenderStats().renderMode).toBe('detailed');

    mapView.flyToOverview();
    mapView.update(400);
    expect(mapView.getRenderStats().zoomTier).toBe('overview');
    expect(mapView.getRenderStats().renderMode).toBe('baked');

    mapView.destroy();
  });

  it('预计算静态包围盒零分配、flushDirty 队列为空 O(1) 返回且镜头静止帧不触发重算同步', () => {
    // 静态预计算表：同一 (cx, cy) 返回完全相同的 WorldBounds 对象引用
    expect(getChunkWorldBounds(3, 5)).toBe(getChunkWorldBounds(3, 5));
    expect(getChunkWorldBounds(0, 0)).toBe(getChunkWorldBounds(0, 0));

    const terrain = makeTerrain256();
    const chunkMap = new ChunkAtlasMap(terrain);
    expect(chunkMap.flushDirty()).toBe(false);
    chunkMap.markChunkDirty(1, 1);
    expect(chunkMap.flushDirty()).toBe(true);
    expect(chunkMap.flushDirty()).toBe(false);
    chunkMap.destroy();

    const onCameraChange = vi.fn();
    const mapView = createCityMapView({
      terrain,
      viewport: { width: 390, height: 844 },
      onCameraChange,
    });
    const chunkUpdateSpy = vi.spyOn(ChunkAtlasMap.prototype, 'update');
    const flushSpy = vi.spyOn(ChunkAtlasMap.prototype, 'flushDirty');

    // 镜头静止帧：仅调 flushDirty，不调用 ChunkAtlasMap.update 与 onCameraChange
    mapView.update(16);
    mapView.update(16);
    expect(chunkUpdateSpy).not.toHaveBeenCalled();
    expect(flushSpy).toHaveBeenCalledTimes(2);
    expect(onCameraChange).not.toHaveBeenCalled();

    // 触发飞行动画帧：调用同步与 onCameraChange
    mapView.flyToOverview();
    mapView.update(100);
    expect(chunkUpdateSpy).toHaveBeenCalledTimes(1);
    expect(onCameraChange).toHaveBeenCalledTimes(1);

    chunkUpdateSpy.mockRestore();
    flushSpy.mockRestore();
    mapView.destroy();
  });

  function countSlotRgbDiffPixels(a: Uint8Array, b: Uint8Array): number {
    let diff = 0;
    for (let y = 0; y < ATLAS_CELL_SIZE; y += 1) {
      for (let x = 0; x < ATLAS_CELL_SIZE; x += 1) {
        const off = (y * BAKED_ATLAS_SIZE + x) * 4;
        if (a[off] !== b[off] || a[off + 1] !== b[off + 1] || a[off + 2] !== b[off + 2]) {
          diff += 1;
        }
      }
    }
    return diff;
  }

  function makeClearedChunk0Bits(): Uint8Array {
    const bits = new Uint8Array((MAP_SIZE * MAP_SIZE) >> 3);
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const idx = y * MAP_SIZE + x;
        bits[idx >> 3] = (bits[idx >> 3] ?? 0) | (1 << (idx & 7));
      }
    }
    return bits;
  }

  it('已清森林位图与已建道路覆写生效，markChunkDirty 在 MAX_BAKE_PER_FRAME=2 预算内更新预画图集', () => {
    const terrain = makeTerrain256();
    const atlasBefore = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    bakeChunkPixels(terrain, 0, 0, atlasBefore);

    const clearedBits = makeClearedChunk0Bits();
    const atlasAfter = new Uint8Array(BAKED_ATLAS_SIZE * BAKED_ATLAS_SIZE * 4);
    bakeChunkPixels(terrain, 0, 0, atlasAfter, {
      clearedForestBits: clearedBits,
      getBakedRoadColor: (idx) => (idx === 5 * MAP_SIZE + 5 ? 0x353f48 : -1),
    });

    expect(countSlotRgbDiffPixels(atlasBefore, atlasAfter)).toBeGreaterThan(500);

    const detailedForest = rasterizeDetailedChunk(terrain, 0, 0);
    const detailedCleared = rasterizeDetailedChunk(terrain, 0, 0, {
      clearedForestBits: clearedBits,
    });
    let detailedDiff = 0;
    for (let i = 0; i < detailedForest.length; i += 4) {
      if (detailedForest[i] !== detailedCleared[i]) detailedDiff += 1;
    }
    expect(detailedDiff).toBeGreaterThan(10_000);
  });
});
