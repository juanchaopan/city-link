import type { NeighborOverview } from '@city-link/protocol';
import {
  decodeSurfaceWater,
  encodeSurfaceByte,
  encodeTerrain,
  HEIGHT_LEVELS,
  isSurfaceForest,
  MAP_SIZE,
  MINERAL_NONE,
  NAVIGABLE_RIVER_WIDTH,
  packNavigableBits,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
  WATER_LAKE,
  WATER_NONE,
  WATER_RIVER,
  WATER_SEA,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import { GameClientError } from '../net/game-client';
import {
  downsampleTerrain4x,
  loadNeighborsForCity,
  type NeighborLoaderClient,
  type NeighborMapEntry,
  updateNeighborFriendStatus,
} from './neighbor-loader';

function makeTerrain(
  mapSize = MAP_SIZE,
  setup?: (heights: Uint8Array, surface: Uint8Array, navBytes: Uint8Array) => void,
): TerrainData {
  const v = mapSize + 1;
  const tiles = mapSize * mapSize;
  const heights = new Uint8Array(v * v);
  const surface = new Uint8Array(tiles);
  const navBytes = new Uint8Array(tiles);
  setup?.(heights, surface, navBytes);

  return {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 123,
      salt: 0,
      terrainScore: 80,
      mineralArea: 10,
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      terrainVersion: TERRAIN_VERSION,
    },
    heights,
    surface,
    navigableBits: packNavigableBits(navBytes),
    edgeBuildableBits: new Uint8Array((mapSize >> 3) * 4),
  };
}

describe('邻居地形 4 倍降采样（downsampleTerrain4x）', () => {
  it('将 256×256 地形降采样为 64×64，顶点高度按 4×4 步长采样且水体/森林/通航按优先级保留', () => {
    const terrain = makeTerrain(MAP_SIZE, (heights, surface, navBytes) => {
      // 顶点高度：设置 (0,0)=1, (4,0)=2, (256,256)=4
      heights[0] = 1;
      heights[4] = 2;
      heights[MAP_SIZE * (MAP_SIZE + 1) + MAP_SIZE] = 4;

      // 块 (0, 0)：同时含森林与通航河（仅 1 格通航河），应保留通航河与 navigable=1
      surface[0 * MAP_SIZE + 0] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
      surface[2 * MAP_SIZE + 3] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);
      navBytes[2 * MAP_SIZE + 3] = 1;

      // 块 (1, 0)：同时含普通河与湖泊，应保留河流且 navigable=0
      surface[0 * MAP_SIZE + 4] = encodeSurfaceByte(WATER_LAKE, false, MINERAL_NONE);
      surface[1 * MAP_SIZE + 5] = encodeSurfaceByte(WATER_RIVER, false, MINERAL_NONE);

      // 块 (2, 0)：含海洋与森林，应保留海洋
      surface[0 * MAP_SIZE + 8] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
      surface[3 * MAP_SIZE + 11] = encodeSurfaceByte(WATER_SEA, false, MINERAL_NONE);

      // 块 (3, 0)：仅含森林与普通陆地，应保留森林
      surface[1 * MAP_SIZE + 13] = encodeSurfaceByte(WATER_NONE, true, MINERAL_NONE);
    });

    const ds = downsampleTerrain4x(terrain);
    expect(ds.size).toBe(64);
    expect(ds.climate).toBe('temperate');
    expect(ds.heights.length).toBe(65 * 65);
    expect(ds.surface.length).toBe(64 * 64);
    expect(ds.navigable.length).toBe(64 * 64);

    // 高度顶点采样
    expect(ds.heights[0]).toBe(1);
    expect(ds.heights[1]).toBe(2);
    expect(ds.heights[64 * 65 + 64]).toBe(4);

    // 块 (0,0)：通航河优先
    expect(decodeSurfaceWater(ds.surface[0] ?? 0)).toBe(WATER_RIVER);
    expect(ds.navigable[0]).toBe(1);

    // 块 (1,0)：普通河优先于湖
    expect(decodeSurfaceWater(ds.surface[1] ?? 0)).toBe(WATER_RIVER);
    expect(ds.navigable[1]).toBe(0);

    // 块 (2,0)：海洋优先于森林
    expect(decodeSurfaceWater(ds.surface[2] ?? 0)).toBe(WATER_SEA);
    expect(ds.navigable[2]).toBe(0);

    // 块 (3,0)：森林优先于陆地
    expect(isSurfaceForest(ds.surface[3] ?? 0)).toBe(true);
    expect(ds.navigable[3]).toBe(0);

    // 块 (4,0)：纯陆地
    expect(decodeSurfaceWater(ds.surface[4] ?? 0)).toBe(WATER_NONE);
    expect(isSurfaceForest(ds.surface[4] ?? 0)).toBe(false);
    expect(ds.navigable[4]).toBe(0);
  });

  it('非 4 的倍数尺寸输入抛错', () => {
    const broken = makeTerrain(16);
    broken.header.mapSize = 10;
    expect(() => downsampleTerrain4x(broken)).toThrow('Invalid terrain mapSize');
  });
});

describe('邻居加载编排（loadNeighborsForCity）', () => {
  const validGzBytes = encodeTerrain(makeTerrain(MAP_SIZE));

  function makeNeighborOverview(overrides: Partial<NeighborOverview> = {}): NeighborOverview {
    return {
      edge: 'N',
      slotId: 'c_1_1_2',
      slotX: 1,
      slotY: 0,
      terrainFileId: 'cloud://terrain/c_1_1_2.bin.gz',
      terrainCacheKey: 'k_2',
      terrainVersion: 1,
      status: 'occupied',
      city: {
        cityId: 'city-n',
        name: '北岭城',
        level: 3,
        avatarId: 2,
        protectedUntil: 1_700_259_200_000,
        trunkLines: [
          {
            kind: 'highway',
            points: [
              { x: 10, y: 255 },
              { x: 10, y: 120 },
            ],
          },
        ],
      },
      ...overrides,
    };
  }

  it('并发下载并降采样多个邻居；单个邻居地形损坏时清除缓存并标 error，不影响其他邻居', async () => {
    const north = makeNeighborOverview({ edge: 'N', slotId: 's_n', terrainCacheKey: 'k_n' });
    const east = makeNeighborOverview({
      edge: 'E',
      slotId: 's_e',
      slotX: 2,
      slotY: 1,
      terrainFileId: 'cloud://terrain/corrupt.bin.gz',
      terrainCacheKey: 'k_corrupt',
      status: 'empty',
      city: undefined,
    });
    const south = makeNeighborOverview({
      edge: 'S',
      slotId: 's_s',
      slotX: 1,
      slotY: 2,
      terrainFileId: 'cloud://terrain/fail.bin.gz',
      terrainCacheKey: 'k_fail',
      status: 'empty',
      city: undefined,
    });

    const evictTerrainCache = vi.fn();
    const client: NeighborLoaderClient = {
      getCityNeighbors: vi.fn(() =>
        Promise.resolve({ serverTime: 1_700_000_000_000, neighbors: [north, east, south] }),
      ),
      downloadTerrain: vi.fn((fileId: string) => {
        if (fileId.includes('corrupt')) {
          return Promise.resolve(new Uint8Array([0x1f, 0x8b, 0xff, 0x00]));
        }
        if (fileId.includes('fail')) {
          return Promise.reject(new GameClientError({ kind: 'network', message: '下载超时' }));
        }
        return Promise.resolve(validGzBytes);
      }),
      evictTerrainCache,
    };

    const snapshots: (readonly NeighborMapEntry[])[] = [];
    const result = await loadNeighborsForCity({
      client,
      cityId: 'city-self',
      onUpdate: (entries) => {
        snapshots.push(entries);
      },
    });

    expect(result.ok).toBe(true);
    expect(result.entries).toHaveLength(3);
    expect(snapshots.length).toBeGreaterThanOrEqual(2);

    const nEntry = result.entries.find((e) => e.edge === 'N');
    const eEntry = result.entries.find((e) => e.edge === 'E');
    const sEntry = result.entries.find((e) => e.edge === 'S');

    expect(nEntry?.terrainStatus).toBe('ready');
    expect(nEntry?.terrain?.size).toBe(64);
    expect(nEntry?.city?.name).toBe('北岭城');

    // 损坏地形：标记 error 且精准清理该 cacheKey
    expect(eEntry?.terrainStatus).toBe('error');
    expect(eEntry?.terrain).toBeNull();
    expect(evictTerrainCache).toHaveBeenCalledTimes(1);
    expect(evictTerrainCache).toHaveBeenCalledWith('k_corrupt');

    // 网络下载失败：标记 error 但不误删已有缓存
    expect(sEntry?.terrainStatus).toBe('error');
    expect(sEntry?.terrain).toBeNull();
  });

  it('getCityNeighbors 网络异常时静默降级返回 ok=false，不抛未捕获异常', async () => {
    const client: NeighborLoaderClient = {
      getCityNeighbors: vi.fn(() =>
        Promise.reject(new GameClientError({ kind: 'network', message: '断网' })),
      ),
      downloadTerrain: vi.fn(),
      evictTerrainCache: vi.fn(),
    };

    const result = await loadNeighborsForCity({ client, cityId: 'city-self' });
    expect(result).toEqual({ ok: false, entries: [] });
    expect(client.downloadTerrain).not.toHaveBeenCalled();
  });

  it('isStale 返回 true 时中止后续状态回调并返回 ok=false', async () => {
    let stale = false;
    const onUpdate = vi.fn();
    const client: NeighborLoaderClient = {
      getCityNeighbors: vi.fn(() =>
        Promise.resolve({ serverTime: 1, neighbors: [makeNeighborOverview()] }),
      ),
      downloadTerrain: vi.fn(() => {
        stale = true;
        return Promise.resolve(validGzBytes);
      }),
      evictTerrainCache: vi.fn(),
    };

    const result = await loadNeighborsForCity({
      client,
      cityId: 'city-self',
      isStale: () => stale,
      onUpdate,
    });
    expect(result).toEqual({ ok: false, entries: [] });
    // 仅初始 loading 列表触发过 1 次，过期后不再触发 ready 更新
    expect(onUpdate).toHaveBeenCalledTimes(1);
  });

  it('透传 playerId/friendStatus/friendCooldownDaysLeft 并支持 updateNeighborFriendStatus 乐观更新', async () => {
    const north = makeNeighborOverview({
      edge: 'N',
      city: {
        cityId: 'city-n',
        name: '北岭城',
        level: 3,
        avatarId: 2,
        protectedUntil: 1_700_259_200_000,
        trunkLines: [],
        playerId: 'player-n',
        friendStatus: 'cooldown',
        friendCooldownDaysLeft: 5,
      },
    });
    const client: NeighborLoaderClient = {
      getCityNeighbors: vi.fn(() =>
        Promise.resolve({ serverTime: 1_700_000_000_000, neighbors: [north] }),
      ),
      downloadTerrain: vi.fn(() => Promise.resolve(validGzBytes)),
      evictTerrainCache: vi.fn(),
    };

    const result = await loadNeighborsForCity({ client, cityId: 'city-self' });
    expect(result.ok).toBe(true);
    expect(result.entries[0]?.city).toMatchObject({
      playerId: 'player-n',
      friendStatus: 'cooldown',
      friendCooldownDaysLeft: 5,
    });

    const updated = updateNeighborFriendStatus(result.entries, 'player-n', {
      friendStatus: 'pending_sent',
    });
    expect(updated).not.toBe(result.entries);
    expect(updated[0]?.city?.friendStatus).toBe('pending_sent');
    expect(updated[0]?.city?.friendCooldownDaysLeft).toBeUndefined();

    // 不存在的玩家不产生冗余拷贝
    expect(updateNeighborFriendStatus(updated, 'player-other', { friendStatus: 'accepted' })).toBe(
      updated,
    );
  });
});
