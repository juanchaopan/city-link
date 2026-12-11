import type { SimTerrainView } from '@city-link/sim';
import { decodeTerrain } from '@city-link/terrain/codec';

/** 云函数实例内允许缓存的解码地形视图上限（约 8 MB 内存上界）。 */
export const MAX_CACHED_TERRAINS = 64;

/** 将压缩地形二进制解码并裁剪为 `libs/sim` 所需的轻量只读视图（释放非校验字段）。 */
export function decodeTerrainView(bytes: Uint8Array): SimTerrainView {
  const decoded = decodeTerrain(bytes);
  return {
    size: decoded.header.mapSize,
    heights: decoded.heights,
    surface: decoded.surface,
  };
}

/**
 * 基于 `Map` 迭代顺序的有界 LRU 地形视图内存缓存。
 *
 * 地形文件按 `terrainFileId` 不可变，仅在道路/清森林同步时按需加载；
 * 不使用任何 Node 专有 API，兼容浏览器内存后端与微信云函数。
 */
export class TerrainViewCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, SimTerrainView>();

  constructor(maxEntries = MAX_CACHED_TERRAINS) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  has(terrainFileId: string): boolean {
    return this.entries.has(terrainFileId);
  }

  get(terrainFileId: string): SimTerrainView | undefined {
    const cached = this.entries.get(terrainFileId);
    if (!cached) return undefined;
    this.entries.delete(terrainFileId);
    this.entries.set(terrainFileId, cached);
    return cached;
  }

  set(terrainFileId: string, view: SimTerrainView): void {
    if (this.entries.has(terrainFileId)) {
      this.entries.delete(terrainFileId);
    }
    this.entries.set(terrainFileId, view);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  /** 命中直接返回；未命中时按需加载并解码，缺失或异常时安全降级返回 `undefined`。 */
  async getOrLoad(
    terrainFileId: string,
    loadBytes: (fileId: string) => Promise<Uint8Array | null>,
  ): Promise<SimTerrainView | undefined> {
    const hit = this.get(terrainFileId);
    if (hit) return hit;

    try {
      const bytes = await loadBytes(terrainFileId);
      if (!bytes) return undefined;
      const view = decodeTerrainView(bytes);
      this.set(terrainFileId, view);
      return view;
    } catch (error) {
      console.warn(
        JSON.stringify({
          level: 'warn',
          event: 'terrain_view_load_failed',
          terrainFileId,
          message: error instanceof Error ? error.message : String(error),
        }),
      );
      return undefined;
    }
  }
}
