import type {
  EdgeDirection,
  FriendRelationStatus,
  NeighborCitySummary,
  NeighborOverview,
  NeighborSlotStatus,
} from '@city-link/protocol';
import {
  type Climate,
  decodeSurfaceWater,
  decodeTerrain,
  isNavigableTile,
  isSurfaceForest,
  type TerrainData,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import type { GameClient } from '../net/game-client';

/** 邻居地形降采样倍率（256×256 → 64×64）。 */
export const NEIGHBOR_DOWNSAMPLE_FACTOR = 4;

/** 4 倍降采样后的邻居地形（64×64 格 + 65×65 高度顶点）。 */
export interface DownsampledTerrain {
  readonly size: number;
  readonly climate: Climate;
  readonly heights: Uint8Array;
  readonly surface: Uint8Array;
  readonly navigable: Uint8Array;
}

export type NeighborTerrainStatus = 'idle' | 'loading' | 'ready' | 'error';

/** 地图边缘邻居灰色画面渲染所需的单向数据项。 */
export interface NeighborMapEntry {
  readonly edge: EdgeDirection;
  readonly slotId: string;
  readonly slotX: number;
  readonly slotY: number;
  readonly status: NeighborSlotStatus;
  readonly city?: NeighborCitySummary;
  readonly gatewayId?: string;
  readonly regionId?: string;
  readonly regionName?: string;
  readonly terrain: DownsampledTerrain | null;
  readonly terrainStatus: NeighborTerrainStatus;
}

export type NeighborLoaderClient = Pick<
  GameClient,
  'getCityNeighbors' | 'downloadTerrain' | 'evictTerrainCache'
>;

export interface LoadNeighborsOptions {
  readonly client: NeighborLoaderClient;
  readonly cityId: string;
  readonly onUpdate?: (entries: readonly NeighborMapEntry[]) => void;
  readonly isStale?: () => boolean;
}

export interface LoadNeighborsResult {
  readonly ok: boolean;
  readonly entries: readonly NeighborMapEntry[];
}

function surfacePriority(surfaceByte: number, navigable: boolean): number {
  if (navigable) return 5;
  const water = decodeSurfaceWater(surfaceByte);
  if (water === WATER_RIVER) return 4;
  if (water === WATER_LAKE) return 3;
  if (water === WATER_SEA) return 2;
  if (isSurfaceForest(surfaceByte)) return 1;
  return 0;
}

function sampleBlock4x(
  terrain: TerrainData,
  srcSize: number,
  dx: number,
  dy: number,
): { surfaceByte: number; navigable: 0 | 1 } {
  const baseX = dx * NEIGHBOR_DOWNSAMPLE_FACTOR;
  const baseY = dy * NEIGHBOR_DOWNSAMPLE_FACTOR;
  let bestPriority = -1;
  let bestSurface = WATER_NONE;
  let hasNavigable: 0 | 1 = 0;

  for (let oy = 0; oy < NEIGHBOR_DOWNSAMPLE_FACTOR; oy += 1) {
    const sy = baseY + oy;
    const rowOffset = sy * srcSize;
    for (let ox = 0; ox < NEIGHBOR_DOWNSAMPLE_FACTOR; ox += 1) {
      const sx = baseX + ox;
      const rawSurface = terrain.surface[rowOffset + sx] ?? WATER_NONE;
      const nav = isNavigableTile(terrain.navigableBits, srcSize, sx, sy);
      if (nav) hasNavigable = 1;
      const prio = surfacePriority(rawSurface, nav);
      if (prio > bestPriority) {
        bestPriority = prio;
        bestSurface =
          nav && decodeSurfaceWater(rawSurface) === WATER_NONE ? WATER_RIVER : rawSurface;
      }
    }
  }

  return { surfaceByte: bestSurface, navigable: hasNavigable };
}

/**
 * 将 256×256 地形 4 倍降采样为 64×64：
 * - 高度取 65×65 对应 4×4 顶点值；
 * - 地表优先保留通航河 / 河 / 湖 / 海，其次森林，最后陆地；
 * - 通航标记对 4×4 格按位或汇总为 0/1。
 */
export function downsampleTerrain4x(terrain: TerrainData): DownsampledTerrain {
  const srcSize = terrain.header.mapSize;
  if (srcSize < NEIGHBOR_DOWNSAMPLE_FACTOR || srcSize % NEIGHBOR_DOWNSAMPLE_FACTOR !== 0) {
    throw new Error(`Invalid terrain mapSize for 4x downsample: ${String(srcSize)}`);
  }

  const dstSize = srcSize / NEIGHBOR_DOWNSAMPLE_FACTOR;
  const srcVertexStride = srcSize + 1;
  const dstVertexStride = dstSize + 1;
  const heights = new Uint8Array(dstVertexStride * dstVertexStride);

  for (let vy = 0; vy <= dstSize; vy += 1) {
    const srcRow = vy * NEIGHBOR_DOWNSAMPLE_FACTOR * srcVertexStride;
    const dstRow = vy * dstVertexStride;
    for (let vx = 0; vx <= dstSize; vx += 1) {
      heights[dstRow + vx] = terrain.heights[srcRow + vx * NEIGHBOR_DOWNSAMPLE_FACTOR] ?? 0;
    }
  }

  const tileCount = dstSize * dstSize;
  const surface = new Uint8Array(tileCount);
  const navigable = new Uint8Array(tileCount);

  for (let dy = 0; dy < dstSize; dy += 1) {
    const dstRow = dy * dstSize;
    for (let dx = 0; dx < dstSize; dx += 1) {
      const sample = sampleBlock4x(terrain, srcSize, dx, dy);
      surface[dstRow + dx] = sample.surfaceByte;
      navigable[dstRow + dx] = sample.navigable;
    }
  }

  return {
    size: dstSize,
    climate: terrain.header.climate,
    heights,
    surface,
    navigable,
  };
}

function toInitialEntry(item: NeighborOverview): NeighborMapEntry {
  return {
    edge: item.edge,
    slotId: item.slotId,
    slotX: item.slotX,
    slotY: item.slotY,
    status: item.status,
    ...(item.city ? { city: item.city } : {}),
    ...(item.gatewayId ? { gatewayId: item.gatewayId } : {}),
    ...(item.regionId ? { regionId: item.regionId } : {}),
    ...(item.regionName ? { regionName: item.regionName } : {}),
    terrain: null,
    terrainStatus: 'loading',
  };
}

async function fetchSingleNeighborTerrain(
  client: NeighborLoaderClient,
  item: NeighborOverview,
): Promise<DownsampledTerrain | null> {
  let bytes: Uint8Array;
  try {
    bytes = await client.downloadTerrain(item.terrainFileId, item.terrainCacheKey);
  } catch {
    return null;
  }

  try {
    const decoded = decodeTerrain(bytes);
    return downsampleTerrain4x(decoded);
  } catch {
    client.evictTerrainCache(item.terrainCacheKey);
    return null;
  }
}

/** 本地乐观更新四邻列表中指定玩家的好友关系状态（供 G4b / I1 / I3c 联动同步）。 */
export function updateNeighborFriendStatus(
  entries: readonly NeighborMapEntry[],
  targetPlayerId: string,
  patch: {
    readonly friendStatus: FriendRelationStatus;
    readonly friendCooldownDaysLeft?: number;
  },
): readonly NeighborMapEntry[] {
  let changed = false;
  const next: NeighborMapEntry[] = [];
  for (const entry of entries) {
    if (entry.city?.playerId !== targetPlayerId) {
      next.push(entry);
      continue;
    }
    changed = true;
    const nextCity: NeighborCitySummary = {
      ...entry.city,
      friendStatus: patch.friendStatus,
    };
    if (patch.friendCooldownDaysLeft !== undefined) {
      nextCity.friendCooldownDaysLeft = patch.friendCooldownDaysLeft;
    } else {
      delete nextCity.friendCooldownDaysLeft;
    }
    next.push({ ...entry, city: nextCity });
  }
  return changed ? next : entries;
}

/**
 * 并发拉取并降采样一座城市最多 4 个相邻位置的公开摘要与地形。
 * 单个邻居地形损坏会清除该缓存键并降级为 error；网络失败或离线时静默返回 ok=false，不抛未捕获异常。
 */
export async function loadNeighborsForCity(
  options: LoadNeighborsOptions,
): Promise<LoadNeighborsResult> {
  const { client, cityId, onUpdate, isStale } = options;
  let listResult: { neighbors: NeighborOverview[] };
  try {
    listResult = await client.getCityNeighbors(cityId);
  } catch {
    return { ok: false, entries: [] };
  }
  if (isStale?.()) {
    return { ok: false, entries: [] };
  }

  const entries: NeighborMapEntry[] = listResult.neighbors.map(toInitialEntry);
  onUpdate?.(entries.slice());

  await Promise.all(
    listResult.neighbors.map(async (item, index) => {
      const downsampled = await fetchSingleNeighborTerrain(client, item);
      if (isStale?.()) return;
      const current = entries[index];
      if (!current) return;
      entries[index] = downsampled
        ? { ...current, terrain: downsampled, terrainStatus: 'ready' }
        : { ...current, terrain: null, terrainStatus: 'error' };
      onUpdate?.(entries.slice());
    }),
  );

  if (isStale?.()) {
    return { ok: false, entries: [] };
  }
  return { ok: true, entries: entries.slice() };
}
