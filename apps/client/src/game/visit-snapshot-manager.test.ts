import {
  addRoadSegment,
  buildVisitSnapshotFromSave,
  createCitySimState,
  decodeVisitSnapshot,
  encodeVisitSnapshot,
  exportCitySave,
  SIM_MAP_SIZE,
  tileIndexOf,
} from '@city-link/sim';
import {
  encodeTerrain,
  HEIGHT_LEVELS,
  MAP_SIZE,
  NAVIGABLE_RIVER_WIDTH,
  SLOPE_RUN_TILES,
  TERRAIN_FORMAT_VERSION,
  TERRAIN_VERSION,
  type TerrainData,
} from '@city-link/terrain/codec';
import { describe, expect, it, vi } from 'vitest';
import type { SaveBinaryStorage, SaveCloudStorage } from './save-manager';
import { buildVisitSnapshotPath, createVisitSnapshotManager } from './visit-snapshot-manager';

function createMemoryBinaryStorage(): SaveBinaryStorage {
  const store = new Map<string, Uint8Array>();
  return {
    readLocalBytes: (key) => store.get(key)?.slice() ?? null,
    writeLocalBytes: (key, bytes) => {
      store.set(key, bytes.slice());
    },
    removeLocalBytes: (key) => {
      store.delete(key);
    },
  };
}

function createMemoryCloudStorage(): SaveCloudStorage & {
  readonly files: Map<string, Uint8Array>;
} {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    uploadCloudFile: vi.fn((cloudPath: string, bytes: Uint8Array) => {
      files.set(cloudPath, bytes.slice());
      return Promise.resolve(cloudPath);
    }),
    downloadCloudFile: vi.fn((fileIdOrPath: string) => {
      const hit = files.get(fileIdOrPath);
      if (!hit) return Promise.reject(new Error(`missing cloud file: ${fileIdOrPath}`));
      return Promise.resolve(hit.slice());
    }),
  };
}

function makeSampleSave(saveSeq = 3) {
  const state = createCitySimState({ level: 3, money: 1_234_500 });
  state.saveSeq = saveSeq;
  addRoadSegment(state, {
    grade: 'two_lane',
    elevated: false,
    tiles: [tileIndexOf(10, 10, SIM_MAP_SIZE), tileIndexOf(11, 10, SIM_MAP_SIZE)],
  });
  return exportCitySave(state);
}

function makeEncodedTerrain(seed = 55): Uint8Array {
  const v = MAP_SIZE + 1;
  const tiles = MAP_SIZE * MAP_SIZE;
  const terrain: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed,
      salt: 0,
      terrainScore: 80,
      mineralArea: 100,
      flags: { coastal: true, gateway: false, confluence: false, inland: false },
      terrainVersion: TERRAIN_VERSION,
    },
    heights: new Uint8Array(v * v),
    surface: new Uint8Array(tiles),
    navigableBits: new Uint8Array(tiles >> 3),
    edgeBuildableBits: new Uint8Array((MAP_SIZE >> 3) * 4),
  };
  return encodeTerrain(terrain);
}

describe('参观快照管理器（CTVS v1）', () => {
  it('按 visit/<cityId>/<syncSeq>.bin.gz 上传、登记并跳过同 syncSeq/gameDay 的重复上传', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const binaryStorage = createMemoryBinaryStorage();
    const registerVisitSnapshot = vi.fn(
      (input: { cityId: string; visitFile: string; syncSeq: number }) =>
        Promise.resolve({
          serverTime: 1_700_000_000_000,
          cityId: input.cityId,
          visitFile: input.visitFile,
          updated: true,
        }),
    );
    const manager = createVisitSnapshotManager({
      client: { registerVisitSnapshot },
      cloudStorage,
      binaryStorage,
    });

    const save = makeSampleSave(4);
    const expectedPath = buildVisitSnapshotPath('p1_1', 4);
    expect(expectedPath).toBe('visit/p1_1/4.bin.gz');

    const first = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 4,
      save,
      level: 3,
      climate: 'temperate',
      gameDay: 2,
    });
    expect(first.uploaded).toBe(true);
    expect(first.skipped).toBe(false);
    expect(first.visitFile).toBe(expectedPath);
    expect(first.updatedOnServer).toBe(true);
    expect(cloudStorage.uploadCloudFile).toHaveBeenCalledTimes(1);
    expect(registerVisitSnapshot).toHaveBeenCalledWith({
      cityId: 'p1_1',
      visitFile: expectedPath,
      syncSeq: 4,
    });

    // 验证云端落盘字节是合法的 CTVS v1
    const uploadedBytes = cloudStorage.files.get(expectedPath);
    expect(uploadedBytes).toBeDefined();
    const decoded = decodeVisitSnapshot(uploadedBytes ?? new Uint8Array());
    expect(decoded.level).toBe(3);
    expect(decoded.roads).toHaveLength(1);

    // 同一 (syncSeq, gameDay) 无变化时跳过重复上传
    const dup = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 4,
      save,
      level: 3,
      climate: 'temperate',
      gameDay: 2,
    });
    expect(dup.uploaded).toBe(false);
    expect(dup.skipped).toBe(true);
    expect(cloudStorage.uploadCloudFile).toHaveBeenCalledTimes(1);

    // 游戏日推进或强制上传时重新上传
    const nextDay = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 4,
      save,
      level: 3,
      climate: 'temperate',
      gameDay: 3,
    });
    expect(nextDay.uploaded).toBe(true);
    expect(cloudStorage.uploadCloudFile).toHaveBeenCalledTimes(2);

    const forced = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 4,
      save,
      level: 3,
      climate: 'temperate',
      gameDay: 3,
      force: true,
    });
    expect(forced.uploaded).toBe(true);
    expect(cloudStorage.uploadCloudFile).toHaveBeenCalledTimes(3);
  });

  it('tryUploadVisitSnapshot 吞掉上传/登记异常且仍返回本地构造的快照，绝不阻塞主流程', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const registerVisitSnapshot = vi.fn(() => Promise.reject(new Error('network down')));
    const manager = createVisitSnapshotManager({
      client: { registerVisitSnapshot },
      cloudStorage,
    });

    const result = await manager.tryUploadVisitSnapshot({
      cityId: 'p1_2',
      syncSeq: 1,
      save: makeSampleSave(1),
      level: 2,
      climate: 'cold',
      force: true,
    });
    expect(result.uploaded).toBe(false);
    expect(result.visitFile).toBeNull();
    expect(result.snapshot).not.toBeNull();
    expect(result.snapshot?.level).toBe(2);
    expect(result.snapshot?.climate).toBe('cold');
  });

  it('loadVisitSnapshot 命中内存与二进制缓存，缺失或损坏文件安全返回 null', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const binaryStorage = createMemoryBinaryStorage();
    const save = makeSampleSave(7);
    const snap = buildVisitSnapshotFromSave(save, { level: 4, climate: 'hot' });
    const bytes = encodeVisitSnapshot(snap);
    cloudStorage.files.set('visit/p1_9/7.bin.gz', bytes);

    const manager = createVisitSnapshotManager({
      client: { registerVisitSnapshot: vi.fn() },
      cloudStorage,
      binaryStorage,
    });

    // 首次从云存储下载并解码
    const loaded1 = await manager.loadVisitSnapshot('visit/p1_9/7.bin.gz');
    expect(loaded1?.level).toBe(4);
    expect(loaded1?.climate).toBe('hot');
    expect(cloudStorage.downloadCloudFile).toHaveBeenCalledTimes(1);

    // 第二次命中内存缓存
    const loaded2 = await manager.loadVisitSnapshot('visit/p1_9/7.bin.gz');
    expect(loaded2?.level).toBe(4);
    expect(cloudStorage.downloadCloudFile).toHaveBeenCalledTimes(1);

    // 清理内存缓存后命中本地二进制缓存，无需再请求云端
    manager.clearCache();
    const loaded3 = await manager.loadVisitSnapshot('visit/p1_9/7.bin.gz');
    expect(loaded3?.level).toBe(4);
    expect(cloudStorage.downloadCloudFile).toHaveBeenCalledTimes(1);

    // 缺失文件安全返回 null
    await expect(manager.loadVisitSnapshot('visit/p1_9/missing.bin.gz')).resolves.toBeNull();

    // 损坏二进制安全返回 null
    cloudStorage.files.set('visit/p1_9/corrupt.bin.gz', new Uint8Array([1, 2, 3]));
    await expect(manager.loadVisitSnapshot('visit/p1_9/corrupt.bin.gz')).resolves.toBeNull();
  });

  it('loadCityTerrainForVisit 支持地形缓存、云下载与失败返回 null', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const binaryStorage = createMemoryBinaryStorage();
    const terrainBytes = makeEncodedTerrain(77);
    cloudStorage.files.set('cloud://terrain/c1/v1/c_1_1_1.bin.gz', terrainBytes);

    const manager = createVisitSnapshotManager({
      client: { registerVisitSnapshot: vi.fn() },
      cloudStorage,
      binaryStorage,
    });

    const t1 = await manager.loadCityTerrainForVisit({
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
    });
    expect(t1?.header.seed).toBe(77);
    expect(cloudStorage.downloadCloudFile).toHaveBeenCalledTimes(1);

    // 清空内存缓存后命中二进制缓存
    manager.clearCache();
    const t2 = await manager.loadCityTerrainForVisit({
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
    });
    expect(t2?.header.seed).toBe(77);
    expect(cloudStorage.downloadCloudFile).toHaveBeenCalledTimes(1);

    // 缺失地形安全返回 null
    await expect(
      manager.loadCityTerrainForVisit({
        terrainFileId: 'cloud://terrain/missing.bin.gz',
        terrainCacheKey: 'missing_key',
      }),
    ).resolves.toBeNull();
  });

  it('reg.updated 为 false 时不把被拒的旧快照写入 reg.visitFile 缓存，也不更新 lastUploads', async () => {
    const cloudStorage = createMemoryCloudStorage();
    const binaryStorage = createMemoryBinaryStorage();

    // 云端已存在更新版本的快照（level 8, syncSeq 10）
    const newerSave = makeSampleSave(10);
    const newerSnap = buildVisitSnapshotFromSave(newerSave, { level: 8, climate: 'hot' });
    const newerFile = 'visit/p1_1/10.bin.gz';
    cloudStorage.files.set(newerFile, encodeVisitSnapshot(newerSnap));

    const registerVisitSnapshot = vi.fn(() =>
      Promise.resolve({
        serverTime: 1_700_000_000_000,
        cityId: 'p1_1',
        visitFile: newerFile,
        updated: false,
      }),
    );
    const manager = createVisitSnapshotManager({
      client: { registerVisitSnapshot },
      cloudStorage,
      binaryStorage,
    });

    // 上传较旧的 syncSeq=5 快照（level 2），服务端拒绝覆盖并返回更新的 visitFile
    const olderSave = makeSampleSave(5);
    const res = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 5,
      save: olderSave,
      level: 2,
      climate: 'temperate',
      gameDay: 1,
    });
    expect(res.updatedOnServer).toBe(false);
    expect(res.visitFile).toBe(newerFile);

    // 绝不能把被拒的 level 2 快照写入 newerFile 的内存缓存
    expect(manager.getCachedSnapshot(newerFile)).toBeNull();
    // 后续加载 newerFile 必须从云端拿到真正的 level 8 快照
    const loaded = await manager.loadVisitSnapshot(newerFile);
    expect(loaded?.level).toBe(8);
    expect(loaded?.climate).toBe('hot');

    // lastUploads 未被错误更新，再次尝试同 (syncSeq, gameDay) 上传不会被错误跳过
    const retry = await manager.uploadVisitSnapshot({
      cityId: 'p1_1',
      syncSeq: 5,
      save: olderSave,
      level: 2,
      climate: 'temperate',
      gameDay: 1,
    });
    expect(retry.skipped).toBe(false);
    expect(registerVisitSnapshot).toHaveBeenCalledTimes(2);
  });
});
