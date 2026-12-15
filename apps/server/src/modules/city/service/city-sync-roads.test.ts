import {
  cityCreateResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  decodeVerifiedState,
  encodeVerifiedState,
  TERRAIN_SURFACE,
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
import { createMemoryCityRepository } from '../../../adapters/memory/city-repository';
import { createMemoryContentModerator } from '../../../adapters/memory/content-moderator';
import { memoryHashOpenid } from '../../../adapters/memory/hash-openid';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import { createMemoryIdentityRepository } from '../../../adapters/memory/identity-repository';
import {
  createMemoryJobQueueRepository,
  createMemoryOpsSwitchRepository,
} from '../../../adapters/memory/ops-repository';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';

function emptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
  return {
    zonePatches: [],
    buildingsUpsert: [],
    buildingsRemove: [],
    roadsUpsert: [],
    roadsRemove: [],
    railsUpsert: [],
    railsRemove: [],
    objectsUpsert: [],
    objectsRemove: [],
    constructionsUpsert: [],
    constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
    clearedForestTiles: 0,
    opLogCount: 0,
    opLogDigest: '',
    ...overrides,
  };
}

function makeSyncReq(
  base: {
    cityId: string;
    sessionId: string;
    batchId: string;
    syncSeq: number;
    clientSentAt: number;
  },
  overrides: Partial<CitySyncRequest> = {},
): CitySyncRequest {
  return {
    action: 'city.sync',
    protocolVersion: PROTOCOL_VERSION,
    cityId: base.cityId,
    batchId: base.batchId,
    partIndex: 1,
    partCount: 1,
    sessionId: base.sessionId,
    syncSeq: base.syncSeq,
    configVersion: CONFIG_VERSION,
    clientSentAt: base.clientSentAt,
    moneyDelta: 0,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 0,
    xpDelta: 0,
    creditsApplied: 1,
    changes: emptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function buildControlledTerrainBytes(): Uint8Array {
  const heights = new Uint8Array((MAP_SIZE + 1) * (MAP_SIZE + 1));
  const surface = new Uint8Array(MAP_SIZE * MAP_SIZE);

  // 抬高 x >= 12, y in [8..12] 的顶点到 1，使 (11, 10) 为单轴直坡
  for (let vy = 8; vy <= 12; vy++) {
    for (let vx = 12; vx <= 18; vx++) {
      heights[vy * (MAP_SIZE + 1) + vx] = 1;
    }
  }
  // y = 20, x = 11..13 为 3 格河流（两岸 (10,20)/(14,20) 平地 h=0）
  for (let x = 11; x <= 13; x++) {
    surface[tileIndexOf(x, 20)] = TERRAIN_SURFACE.RIVER;
  }
  // (30, 30) 为湖泊
  surface[tileIndexOf(30, 30)] = TERRAIN_SURFACE.LAKE;
  // y = 5, x = 0..5 为 6 格原生森林
  for (let x = 0; x < 6; x++) {
    surface[tileIndexOf(x, 5)] = TERRAIN_SURFACE.FOREST;
  }

  const data: TerrainData = {
    header: {
      formatVersion: TERRAIN_FORMAT_VERSION,
      mapSize: MAP_SIZE,
      heightLevels: HEIGHT_LEVELS,
      slopeRun: SLOPE_RUN_TILES,
      riverWidth: NAVIGABLE_RIVER_WIDTH,
      climate: 'temperate',
      seed: 42,
      salt: 1,
      terrainScore: 8500,
      mineralArea: 120,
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

async function createCityOnServer(server: MemoryServer, openid: string, name: string) {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!enterRes.ok) throw new Error('enter failed');
  const playerId = enterResultSchema.parse(enterRes.data).playerId;

  await server.call(
    {
      action: 'privacy.agree',
      protocolVersion: PROTOCOL_VERSION,
      version: REQUIRED_PRIVACY_VERSION,
    },
    openid,
  );
  const previewRes = await server.call(
    { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  if (!previewRes.ok) throw new Error('slot.preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;

  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

function mustPresent<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${label}`);
  return value;
}

async function readVerifiedRoadIds(server: MemoryServer, cityId: string): Promise<number[]> {
  const cityDoc = mustPresent(server.database.cities.get(cityId), 'city');
  const fileId = mustPresent(cityDoc.verified_file, 'verified_file');
  const bytes = mustPresent(await server.downloadCloudFile(fileId), 'verified bytes');
  return decodeVerifiedState(bytes).roads.map((r) => r.id);
}

describe('city.sync 道路按需地形缓存与防作弊端到端验证（#30）', () => {
  it('无道路变更时 0 次地形存储读取且不增加额外 slot 读取；有道路变更时按需读取并命中 LRU 缓存', async () => {
    let nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const created = await createCityOnServer(baseServer, 'openid-road-cache', '缓存城');

    const db = baseServer.database;
    const slotDoc = db.slots.get(created.slotId);
    if (!slotDoc?.terrain_file_id) throw new Error('missing slot terrain_file_id');
    db.terrainFiles.set(slotDoc.terrain_file_id, buildControlledTerrainBytes());

    const terrainStorage = createMemoryTerrainStorage(db);
    const getTerrainSpy = vi.spyOn(terrainStorage, 'getTerrainFile');
    const worldRepo = createMemoryWorldRepository(db);
    const findSlotSpy = vi.spyOn(worldRepo, 'findSlotById');

    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('road'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(db),
      terrainStorage,
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: worldRepo,
      cityRepository: createMemoryCityRepository(db),
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
      conflictRetryDelayMs: 1,
    });
    const player = db.players.get(created.playerId);
    if (!player) throw new Error('missing player');

    // 1. 无道路、无清森林变更的同步：0 次地形存储读取，仅 1 次既有 slot 读取
    nowMs += 30_000;
    const syncNoRoad = await app.city.syncCity({
      player,
      request: makeSyncReq({
        cityId: created.cityId,
        sessionId: created.sessionId,
        batchId: 'b-no-road',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });
    expect(syncNoRoad.syncSeq).toBe(1);
    expect(getTerrainSpy).toHaveBeenCalledTimes(0);
    const slotReadsNoRoad = findSlotSpy.mock.calls.length;

    // 2. 首次带道路变更的同步：按需读取地形 1 次，且不增加额外 slot DB 读取
    findSlotSpy.mockClear();
    nowMs += 30_000;
    const twoLaneCost = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const syncRoad1 = await app.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-road-1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -(twoLaneCost * 2),
          expenseReported: twoLaneCost * 2,
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 1,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(2, 2), tileIndexOf(3, 2)],
                length: 2,
              },
            ],
          }),
        },
      ),
    });
    expect(syncRoad1.syncSeq).toBe(2);
    expect(syncRoad1.adjustDelta).toBe(0);
    expect(getTerrainSpy).toHaveBeenCalledTimes(1);
    expect(findSlotSpy.mock.calls.length).toBe(slotReadsNoRoad);

    // 3. 第二次带道路变更的同步：直接命中 LRU 缓存，地形存储读取仍为 1 次
    nowMs += 30_000;
    const road1HalfHourMaint = Math.floor(
      (2 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.dailyMaintenance) / 24 / 2,
    );
    const road2TotalExpense = twoLaneCost * 2 + road1HalfHourMaint;
    const syncRoad2 = await app.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-road-2',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -road2TotalExpense,
          expenseReported: road2TotalExpense,
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 2,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(2, 4), tileIndexOf(3, 4)],
                length: 2,
              },
            ],
          }),
        },
      ),
    });
    expect(syncRoad2.syncSeq).toBe(3);
    expect(syncRoad2.adjustDelta).toBe(0);
    expect(getTerrainSpy).toHaveBeenCalledTimes(1);
  });

  it('欠报坡地与过河桥建造费时返回准确负向 adjustDelta 并写入 sync_audit，同时拒绝越级高速与踩湖道路', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const created = await createCityOnServer(server, 'openid-road-audit', '核验城');
    const slotDoc = mustPresent(server.database.slots.get(created.slotId), 'slot');
    const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
    server.database.terrainFiles.set(terrainFileId, buildControlledTerrainBytes());

    const baseTwoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost; // 4_000
    // 坡路 (10,10)-(11,10)-(12,10)：2 平地 + 1 坡地(1.5×) = 14_000
    // 桥路 (10,20)..(14,20)：2 平地 + 3 河桥(2.5×) = 38_000
    // 清森林 4 格：4 * 1_500 = 6_000
    const trueCost = 14_000 + 38_000 + 4 * BALANCE_CONFIG_V1.money.clearForestPerTile;
    const reportedFlatCost = 8 * baseTwoLane; // 客户端谎报全部按平地算且漏报清森林

    nowMs += 30_000;
    const syncRaw = await server.call(
      makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-cheat-roads',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -reportedFlatCost,
          expenseReported: reportedFlatCost,
          changes: emptyChanges({
            roadsUpsert: [
              // 合法坡路
              {
                id: 10,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
                length: 3,
              },
              // 合法过河桥路
              {
                id: 11,
                grade: 'two_lane',
                elevated: false,
                tiles: [
                  tileIndexOf(10, 20),
                  tileIndexOf(11, 20),
                  tileIndexOf(12, 20),
                  tileIndexOf(13, 20),
                  tileIndexOf(14, 20),
                ],
                length: 5,
              },
              // Lv1 越级高速 -> 被拒绝不写入已核数据
              {
                id: 12,
                grade: 'highway',
                elevated: false,
                tiles: [tileIndexOf(40, 40), tileIndexOf(41, 40)],
                length: 2,
              },
              // 踩湖泊格 (30, 30) -> 被拒绝不写入已核数据
              {
                id: 13,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(29, 30), tileIndexOf(30, 30), tileIndexOf(31, 30)],
                length: 3,
              },
            ],
            clearedForestTiles: 4,
          }),
        },
      ),
      'openid-road-audit',
    );
    expect(syncRaw.ok).toBe(true);
    if (!syncRaw.ok) throw new Error('sync failed');
    const syncRes = citySyncResultSchema.parse(syncRaw.data);

    const expectedAdjust = reportedFlatCost - trueCost;
    expect(syncRes.adjustDelta).toBe(expectedAdjust);

    const audit = mustPresent(
      [...server.database.syncAudits.values()].find((a) => a.city_id === created.cityId),
      'sync_audit',
    );
    expect(audit.clips).toBe(1);
    expect(audit.clipped_money).toBe(-expectedAdjust);
    expect(audit.last_reasons).toContain('ROAD_REJECTED');
    expect(audit.last_reasons).toContain('EXPENSE_UNDERREPORTED');
    expect(audit.last_reasons).toContain('MONEY_DELTA_CAPPED');

    // 验证落盘的已核数据中仅保留合法路段 10 与 11，越级高速 12 与踩湖路段 13 未写入
    expect(await readVerifiedRoadIds(server, created.cityId)).toEqual([10, 11]);
  });

  it('C16：已配置地形服务与 terrain_file_id 但地形文件缺失或损坏时 fail-closed 返回 INTERNAL 错误，绝不跳过校验', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      let nowMs = 1_700_000_000_000;
      const server = createMemoryServer({ now: () => nowMs });
      const created = await createCityOnServer(server, 'openid-road-failclosed', '闭环城');
      const slotDoc = mustPresent(server.database.slots.get(created.slotId), 'slot');
      const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
      server.database.terrainFiles.delete(terrainFileId);

      nowMs += 30_000;
      const syncMissing = await server.call(
        makeSyncReq(
          {
            cityId: created.cityId,
            sessionId: created.sessionId,
            batchId: 'b-missing-terrain',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            moneyDelta: -8_000,
            expenseReported: 8_000,
            changes: emptyChanges({
              roadsUpsert: [
                {
                  id: 1,
                  grade: 'two_lane',
                  elevated: false,
                  tiles: [tileIndexOf(5, 5), tileIndexOf(6, 5)],
                  length: 2,
                },
              ],
            }),
          },
        ),
        'openid-road-failclosed',
      );
      expect(syncMissing.ok).toBe(false);
      if (!syncMissing.ok) {
        expect(syncMissing.code).toBe('INTERNAL');
      }
      // 城市 sync_seq 不得推进，非法/未核道路不得落盘
      expect(server.database.cities.get(created.cityId)?.sync_seq).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('仅提交纯 constructionsUpsert(kind=upgrade) 且无 roadsUpsert 时仍按需加载地形并核对坡地升级差价', async () => {
    let nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const created = await createCityOnServer(baseServer, 'openid-pure-upgrade', '坡路升级城');
    const db = baseServer.database;
    const slotDoc = mustPresent(db.slots.get(created.slotId), 'slot');
    const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
    db.terrainFiles.set(terrainFileId, buildControlledTerrainBytes());
    const cityDoc = mustPresent(db.cities.get(created.cityId), 'city');
    cityDoc.level = 4;

    // 1. 先通过 baseServer 建成 3 格坡路 (10,10)-(11,10)-(12,10)（2 平地 + 1 坡地 = 14_000）
    nowMs += 30_000;
    const buildRes = await baseServer.call(
      makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-build-slope',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -14_000,
          expenseReported: 14_000,
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 10,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(10, 10), tileIndexOf(11, 10), tileIndexOf(12, 10)],
                length: 3,
              },
            ],
          }),
        },
      ),
      'openid-pure-upgrade',
    );
    expect(buildRes.ok).toBe(true);

    // 2. 用全新 app 实例（空 LRU 缓存）发送仅含 constructionsUpsert(kind='upgrade') 且 roadsUpsert=[] 的同步
    const terrainStorage = createMemoryTerrainStorage(db);
    const getTerrainSpy = vi.spyOn(terrainStorage, 'getTerrainFile');
    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('up'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(db),
      terrainStorage,
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: createMemoryWorldRepository(db),
      cityRepository: createMemoryCityRepository(db),
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
      conflictRetryDelayMs: 1,
    });
    const player = mustPresent(db.players.get(created.playerId), 'player');

    // 坡路升四车道真实差价：2*(10_000-4_000) + (15_000-6_000) = 21_000；客户端谎报平地差价 18_000（欠报 3_000）
    const flatUpgradeDelta = 3 * (10_000 - 4_000);
    const syncUpgrade = await app.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-pure-upgrade',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -flatUpgradeDelta,
          expenseReported: flatUpgradeDelta,
          changes: emptyChanges({
            constructionsUpsert: [
              {
                id: 200,
                objectId: 10,
                kind: 'upgrade',
                fromLevel: 1,
                toLevel: 2,
                paid: flatUpgradeDelta,
                startedAt: nowMs,
                finishAt: nowMs + 18_000,
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
        },
      ),
    });

    expect(getTerrainSpy).toHaveBeenCalledTimes(1);
    expect(syncUpgrade.adjustDelta).toBe(-3_000);
  });

  it('普通设施新建与旧 CTVF 拆路/拆设施均按需加载地形（杜绝设施绕过清林费与拆除漏记已清森林）', async () => {
    let nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const created = await createCityOnServer(baseServer, 'openid-fac-remove-terrain', '清林拆除城');
    const db = baseServer.database;
    const slotDoc = mustPresent(db.slots.get(created.slotId), 'slot');
    const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
    db.terrainFiles.set(terrainFileId, buildControlledTerrainBytes());

    const makeFreshApp = () => {
      const terrainStorage = createMemoryTerrainStorage(db);
      const getTerrainSpy = vi.spyOn(terrainStorage, 'getTerrainFile');
      const app = createGameApp({
        now: () => nowMs,
        generateId: createMemoryIdGenerator('fr'),
        hashOpenid: memoryHashOpenid,
        moderator: createMemoryContentModerator(),
        identityRepository: createMemoryIdentityRepository(db),
        terrainStorage,
        verifiedStorage: createMemoryVerifiedStorage(db),
        worldRepository: createMemoryWorldRepository(db),
        cityRepository: createMemoryCityRepository(db),
        tradeRepository: createMemoryTradeRepository(db),
        jobRepository: createMemoryJobQueueRepository(db),
        switchRepository: createMemoryOpsSwitchRepository(db),
        conflictRetryDelayMs: 1,
      });
      return { app, getTerrainSpy };
    };
    const player = mustPresent(db.players.get(created.playerId), 'player');
    mustPresent(db.cities.get(created.cityId), 'city').level = 2;
    const policeCost = BALANCE_CONFIG_V1.money.publicServices.policeStation.buildCost;
    const perForest = BALANCE_CONFIG_V1.money.clearForestPerTile;

    // 1. 全新空缓存 app 同步普通设施（警局 2x2 落在 (0,5)-(1,6)，踩中 y=5 的 (0,5),(1,5) 共 2 格原生森林），客户端谎报 clearedForestTiles=0
    nowMs += 30_000;
    const { app: app1, getTerrainSpy: spy1 } = makeFreshApp();
    const resFac = await app1.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-fac-forest',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -policeCost,
          expenseReported: policeCost,
          changes: emptyChanges({
            objectsUpsert: [
              {
                id: 50,
                kind: 'public_service',
                subtype: 'policeStation',
                level: 1,
                anchorX: 0,
                anchorY: 5,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 30_000,
              },
            ],
            clearedForestTiles: 0,
          }),
        },
      ),
    });
    expect(spy1).toHaveBeenCalledTimes(1);
    expect(resFac.adjustDelta).toBe(-(2 * perForest));

    // 2. 铺设道路覆盖原生森林 (2,5)-(3,5)，然后把已核文件的 clearedForestRuns 清空以模拟旧版 CTVF
    const twoLane = BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost;
    const resRoad = await app1.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-road-forest',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -(2 * twoLane + 2 * perForest),
          expenseReported: 2 * twoLane + 2 * perForest,
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 60,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(2, 5), tileIndexOf(3, 5)],
                length: 2,
              },
            ],
            clearedForestTiles: 2,
          }),
        },
      ),
    });
    expect(resRoad.adjustDelta).toBe(0);

    // 模拟旧版 CTVF（尚无 clearedForestRuns，但道路 60 与设施 50 已存在于已核数据）
    const cityDoc = mustPresent(db.cities.get(created.cityId), 'city');
    const verifiedFile = mustPresent(cityDoc.verified_file, 'verified_file');
    const currentVerified = decodeVerifiedState(
      mustPresent(await baseServer.downloadCloudFile(verifiedFile), 'verified bytes'),
    );
    db.verifiedFiles.set(
      verifiedFile,
      encodeVerifiedState({ ...currentVerified, clearedForestRuns: [] }),
    );

    // 3. 全新空缓存 app 仅提交 roadsRemove=[60] 与 objectsRemove=[50] -> 必须按需加载地形并补记 (0..3, 5) 为已清森林
    const { app: app2, getTerrainSpy: spy2 } = makeFreshApp();
    const resRemove = await app2.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-remove-legacy',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            roadsRemove: [60],
            objectsRemove: [50],
          }),
        },
      ),
    });
    expect(spy2).toHaveBeenCalledTimes(1);
    expect(resRemove.syncSeq).toBe(3);

    const updatedFile = mustPresent(db.cities.get(created.cityId)?.verified_file, 'updated_file');
    const afterRemoveState = decodeVerifiedState(
      mustPresent(await baseServer.downloadCloudFile(updatedFile), 'afterRemove bytes'),
    );
    expect(afterRemoveState.clearedForestRuns).toEqual([{ start: tileIndexOf(0, 5), count: 4 }]);

    // 4. 在拆除原址重修道路与设施且 clearedForestTiles=0 -> 不二次收取清林费
    const resRebuild = await app2.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-rebuild-after-remove',
          syncSeq: 3,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -(policeCost + 2 * twoLane),
          expenseReported: policeCost + 2 * twoLane,
          changes: emptyChanges({
            objectsUpsert: [
              {
                id: 51,
                kind: 'public_service',
                subtype: 'policeStation',
                level: 1,
                anchorX: 0,
                anchorY: 5,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 30_000,
              },
            ],
            roadsUpsert: [
              {
                id: 61,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(2, 5), tileIndexOf(3, 5)],
                length: 2,
              },
            ],
            clearedForestTiles: 0,
          }),
        },
      ),
    });
    expect(resRebuild.adjustDelta).toBe(0);
  });

  it('仅提交伪装为 kind=build 的 constructionsUpsert 更新既有道路 upgrade 工程时仍按需加载地形并阻止缩短跨线桥工期', async () => {
    let nowMs = 1_700_000_000_000;
    const baseServer = createMemoryServer({ now: () => nowMs });
    const created = await createCityOnServer(baseServer, 'openid-spoof-build-upgrade', '跨线桥城');
    const db = baseServer.database;
    const slotDoc = mustPresent(db.slots.get(created.slotId), 'slot');
    const terrainFileId = mustPresent(slotDoc.terrain_file_id, 'terrain_file_id');
    db.terrainFiles.set(terrainFileId, buildControlledTerrainBytes());
    const cityDoc = mustPresent(db.cities.get(created.cityId), 'city');
    cityDoc.level = 7;

    // 1. 建地面高速 701 (48..52, 50) 与跨过它的两车道 702 (50, 49..51)
    const hwCost = 5 * BALANCE_CONFIG_V1.money.transportInfra.highwayGround.buildCost;
    const twoLaneOverpassCost =
      2 * BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost +
      Math.floor((BALANCE_CONFIG_V1.money.transportInfra.twoLaneRoad.buildCost * 25_000) / 10_000);
    const buildRoadsCost = hwCost + twoLaneOverpassCost;
    nowMs += 30_000;
    const resBuild = await baseServer.call(
      makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-build-cross',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -buildRoadsCost,
          expenseReported: buildRoadsCost,
          changes: emptyChanges({
            roadsUpsert: [
              {
                id: 701,
                grade: 'highway',
                elevated: false,
                tiles: [
                  tileIndexOf(48, 50),
                  tileIndexOf(49, 50),
                  tileIndexOf(50, 50),
                  tileIndexOf(51, 50),
                  tileIndexOf(52, 50),
                ],
                length: 5,
              },
              {
                id: 702,
                grade: 'two_lane',
                elevated: false,
                tiles: [tileIndexOf(50, 49), tileIndexOf(50, 50), tileIndexOf(50, 51)],
                length: 3,
              },
            ],
          }),
        },
      ),
      'openid-spoof-build-upgrade',
    );
    expect(resBuild.ok).toBe(true);

    // 2. 发起两车道 702 升四车道工程 7101（跨线桥权威工期 22s，差价 33_000）
    const upgradeStartedAt = nowMs;
    const upgradeDelta = 33_000;
    const resStartUpgrade = await baseServer.call(
      makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-start-upgrade',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: -upgradeDelta,
          expenseReported: upgradeDelta,
          changes: emptyChanges({
            constructionsUpsert: [
              {
                id: 7101,
                objectId: 702,
                kind: 'upgrade',
                fromLevel: 1,
                toLevel: 2,
                paid: upgradeDelta,
                startedAt: upgradeStartedAt,
                finishAt: upgradeStartedAt + 22_000,
                undoUntil: upgradeStartedAt + 10_000,
              },
            ],
          }),
        },
      ),
      'openid-spoof-build-upgrade',
    );
    expect(resStartUpgrade.ok).toBe(true);

    // 3. 全新空缓存 app 实例仅收到伪装为 kind='build' 的 constructionsUpsert，企图跳过地形加载并缩短工期到 18s
    nowMs += 5_000;
    const terrainStorage = createMemoryTerrainStorage(db);
    const getTerrainSpy = vi.spyOn(terrainStorage, 'getTerrainFile');
    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('sp'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(db),
      terrainStorage,
      verifiedStorage: createMemoryVerifiedStorage(db),
      worldRepository: createMemoryWorldRepository(db),
      cityRepository: createMemoryCityRepository(db),
      tradeRepository: createMemoryTradeRepository(db),
      jobRepository: createMemoryJobQueueRepository(db),
      switchRepository: createMemoryOpsSwitchRepository(db),
      conflictRetryDelayMs: 1,
    });
    const player = mustPresent(db.players.get(created.playerId), 'player');

    const resSpoof = await app.city.syncCity({
      player,
      request: makeSyncReq(
        {
          cityId: created.cityId,
          sessionId: created.sessionId,
          batchId: 'b-spoof-build-kind',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            constructionsUpsert: [
              {
                id: 7101,
                objectId: 702,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: upgradeDelta,
                startedAt: upgradeStartedAt,
                finishAt: upgradeStartedAt + 18_000,
                undoUntil: upgradeStartedAt + 10_000,
              },
            ],
          }),
        },
      ),
    });
    expect(resSpoof.syncSeq).toBe(3);
    expect(getTerrainSpy).toHaveBeenCalledTimes(1);

    const updatedFile = mustPresent(db.cities.get(created.cityId)?.verified_file, 'verified_file');
    const verifiedAfter = decodeVerifiedState(
      mustPresent(await baseServer.downloadCloudFile(updatedFile), 'verified bytes'),
    );
    expect(verifiedAfter.constructions.find((c) => c.id === 7101)?.finishAt).toBe(
      upgradeStartedAt + 22_000,
    );
  });
});
