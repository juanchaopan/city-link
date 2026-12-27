import type { Climate } from '@city-link/protocol';
import type { SimTerrainView } from '@city-link/sim';
import { decodeTerrain } from '@city-link/terrain/codec';
import { AppError } from '../../shared';

/** 云函数实例内允许缓存的解码地形视图上限（约 8 MB 内存上界）。 */
export const MAX_CACHED_TERRAINS = 64;

/** 云函数实例内允许缓存的位置气候条目上限（槽位气候不可变，每条仅几十字节）。 */
export const MAX_CACHED_SLOT_CLIMATES = 512;

/** 将压缩地形二进制解码并裁剪为 `libs/sim` 所需的轻量只读视图（释放非校验字段）。 */
export function decodeTerrainView(bytes: Uint8Array): SimTerrainView {
  const decoded = decodeTerrain(bytes);
  return {
    size: decoded.header.mapSize,
    heights: decoded.heights,
    surface: decoded.surface,
    navigableBits: decoded.navigableBits,
    coastal: decoded.header.flags.coastal,
  };
}

/**
 * 基于 `Map` 迭代顺序的有界 LRU 地形视图内存缓存（含同键在途并发去重）。
 *
 * 地形文件按 `terrainFileId` 不可变，仅在道路/清森林同步时按需加载；
 * 读取缺失或解码失败时 fail-closed 抛出可重试 `AppError('INTERNAL', ...)`，绝不静默跳过校验。
 * 不使用任何 Node 专有 API，兼容浏览器内存后端与微信云函数。
 */
export class TerrainViewCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, SimTerrainView>();
  private readonly inflight = new Map<string, Promise<SimTerrainView>>();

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

  private async loadAndDecode(
    terrainFileId: string,
    loadBytes: (fileId: string) => Promise<Uint8Array | null>,
  ): Promise<SimTerrainView> {
    try {
      const bytes = await loadBytes(terrainFileId);
      if (!bytes) {
        throw new Error(`terrain file missing: ${terrainFileId}`);
      }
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
      if (error instanceof AppError) throw error;
      throw new AppError('INTERNAL', '地形数据暂不可用，请重试');
    } finally {
      this.inflight.delete(terrainFileId);
    }
  }

  /** 命中直接返回；未命中时合并同键在途加载并在失败时 fail-closed 抛出可重试错误。 */
  async getOrLoad(
    terrainFileId: string,
    loadBytes: (fileId: string) => Promise<Uint8Array | null>,
  ): Promise<SimTerrainView> {
    const hit = this.get(terrainFileId);
    if (hit) return hit;

    const pending = this.inflight.get(terrainFileId);
    if (pending) return pending;

    const task = this.loadAndDecode(terrainFileId, loadBytes);
    this.inflight.set(terrainFileId, task);
    return task;
  }
}

/**
 * 基于 `Map` 迭代顺序的有界 LRU 槽位气候缓存（`slotId -> climate`）。
 *
 * 槽位所属地区气候创建后不可变，实例内轻缓存避免设施核验产生额外数据库读取。
 */
export class SlotClimateCache {
  private readonly maxEntries: number;
  private readonly entries = new Map<string, Climate>();

  constructor(maxEntries = MAX_CACHED_SLOT_CLIMATES) {
    this.maxEntries = Math.max(1, Math.trunc(maxEntries));
  }

  get size(): number {
    return this.entries.size;
  }

  has(slotId: string): boolean {
    return this.entries.has(slotId);
  }

  get(slotId: string): Climate | undefined {
    const cached = this.entries.get(slotId);
    if (!cached) return undefined;
    this.entries.delete(slotId);
    this.entries.set(slotId, cached);
    return cached;
  }

  set(slotId: string, climate: Climate): void {
    if (this.entries.has(slotId)) {
      this.entries.delete(slotId);
    }
    this.entries.set(slotId, climate);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done) break;
      this.entries.delete(oldest.value);
    }
  }

  clear(): void {
    this.entries.clear();
  }
}
