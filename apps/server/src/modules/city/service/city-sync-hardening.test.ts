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
  createInitialCitySave,
  decodeVerifiedState,
  encodeCitySave,
  tileIndexOf,
  validateFacilityTerrain,
} from '@city-link/sim';
import { describe, expect, it } from 'vitest';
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
import {
  buildConnectBorderChanges,
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { AppError, makeOrderedPairId } from '../../shared';
import type {
  CityRepository,
  LastBatchImmediateOpRecord,
  VerifiedDataStorage,
} from '../repository/city-repository';
import {
  getConnectBorderDurationMs,
  isImmediateOpAlreadyApplied,
  makeLineHeadMailId,
} from './city-border';
import { buildVerifiedFilePath } from './city-sync';
import { decodeTerrainView } from './terrain-cache';

function findFlatRectOnSlot(
  server: MemoryServer,
  slotId: string,
  width: number,
  depth: number,
): { anchorX: number; anchorY: number } {
  const slot = mustGet(server.database.slots.get(slotId), 'slot');
  const bytes = mustGet(
    server.database.terrainFiles.get(mustGet(slot.terrain_file_id ?? undefined, 'terrain_file_id')),
    'terrainBytes',
  );
  const view = decodeTerrainView(bytes);
  for (let y = 2; y <= view.size - depth - 2; y += 2) {
    for (let x = 2; x <= view.size - width - 2; x += 2) {
      if (validateFacilityTerrain(view, { anchorX: x, anchorY: y, width, depth }, 'flat_land').ok) {
        return { anchorX: x, anchorY: y };
      }
    }
  }
  throw new Error(`未在位置 ${slotId} 找到 ${String(width)}×${String(depth)} 平地`);
}

function findAdjacentFlatRoadTiles(
  view: ReturnType<typeof decodeTerrainView>,
  anchorX: number,
  anchorY: number,
  width: number,
  depth: number,
): [number, number] | null {
  for (let dx = 0; dx + 1 < width; dx++) {
    for (const ry of [anchorY - 1, anchorY + depth]) {
      const rx = anchorX + dx;
      if (
        validateFacilityTerrain(view, { anchorX: rx, anchorY: ry, width: 2, depth: 1 }, 'flat_land')
          .ok
      ) {
        return [tileIndexOf(rx, ry), tileIndexOf(rx + 1, ry)];
      }
    }
  }
  for (let dy = 0; dy + 1 < depth; dy++) {
    for (const rx of [anchorX - 1, anchorX + width]) {
      const ry = anchorY + dy;
      if (
        validateFacilityTerrain(view, { anchorX: rx, anchorY: ry, width: 1, depth: 2 }, 'flat_land')
          .ok
      ) {
        return [tileIndexOf(rx, ry), tileIndexOf(rx, ry + 1)];
      }
    }
  }
  return null;
}

function findRiverPortSpotOnSlot(
  server: MemoryServer,
  slotId: string,
  avoid: { anchorX: number; anchorY: number; width: number; depth: number },
): { anchorX: number; anchorY: number; roadTiles: [number, number] } {
  const slot = mustGet(server.database.slots.get(slotId), 'slot');
  const bytes = mustGet(
    server.database.terrainFiles.get(mustGet(slot.terrain_file_id ?? undefined, 'terrain_file_id')),
    'terrainBytes',
  );
  const view = decodeTerrainView(bytes);
  for (let y = 3; y <= view.size - 5; y++) {
    for (let x = 3; x <= view.size - 6; x++) {
      const overlapsAvoid =
        x < avoid.anchorX + avoid.width + 1 &&
        x + 3 > avoid.anchorX - 1 &&
        y < avoid.anchorY + avoid.depth + 1 &&
        y + 2 > avoid.anchorY - 1;
      if (overlapsAvoid) continue;
      if (
        !validateFacilityTerrain(
          view,
          { anchorX: x, anchorY: y, width: 3, depth: 2 },
          'adjacent_navigable_river',
        ).ok
      ) {
        continue;
      }
      const roadTiles = findAdjacentFlatRoadTiles(view, x, y, 3, 2);
      if (roadTiles !== null) return { anchorX: x, anchorY: y, roadTiles };
    }
  }
  throw new Error(`未在位置 ${slotId} 找到可建内河码头的临通航河平地`);
}

function makeEmptyChanges(overrides: Partial<SyncChanges> = {}): SyncChanges {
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

function makeSyncRequest(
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
    changes: makeEmptyChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

async function setupCity(server: MemoryServer, openid: string, name: string) {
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
  if (!previewRes.ok) throw new Error('preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;
  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name },
    openid,
  );
  if (!createRes.ok) throw new Error('create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

function createAppWithOverrides(params: {
  server: MemoryServer;
  now: () => number;
  verifiedStorage?: VerifiedDataStorage;
  cityRepository?: CityRepository;
  idPrefix?: string;
}) {
  const db = params.server.database;
  return createGameApp({
    now: params.now,
    generateId: createMemoryIdGenerator(params.idPrefix ?? 'ovr'),
    hashOpenid: memoryHashOpenid,
    moderator: createMemoryContentModerator(),
    identityRepository: createMemoryIdentityRepository(db),
    terrainStorage: createMemoryTerrainStorage(db),
    verifiedStorage: params.verifiedStorage ?? createMemoryVerifiedStorage(db),
    worldRepository: createMemoryWorldRepository(db),
    cityRepository: params.cityRepository ?? createMemoryCityRepository(db),
    tradeRepository: createMemoryTradeRepository(db),
    jobRepository: createMemoryJobQueueRepository(db),
    switchRepository: createMemoryOpsSwitchRepository(db),
    conflictRetryDelayMs: 1,
  });
}

function mustGet<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function seedExecutedSpeedupGrants(
  server: MemoryServer,
  playerId: string,
  cityId: string,
  nowMs: number,
): void {
  const entries = [
    { id: 'ad-spd-dock', targetId: '3010', shownAt: nowMs - 50_000 },
    { id: 'ad-spd-reward-1', targetId: '3020', shownAt: nowMs - 50_000 },
    { id: 'ad-spd-reward-2', targetId: '3020', shownAt: nowMs - 49_000 },
  ];
  for (const item of entries) {
    server.database.adGrants.set(item.id, {
      id: item.id,
      player_id: playerId,
      city_id: cityId,
      purpose: 'speed_up_construction',
      target_id: item.targetId,
      state: 'executed',
      transaction_id: `tx-${item.id}`,
      shown_at: item.shownAt,
      verified_at: item.shownAt + 5_000,
      executed_at: item.shownAt + 10_000,
      result: { speedupSec: 1_800 },
    });
  }
}

async function assertInvalidSavePathsRejected(
  server: MemoryServer,
  city: { cityId: string; sessionId: string },
  openid: string,
  nowMs: number,
): Promise<void> {
  const badPaths = [
    `saves/${city.cityId}/../other/full.ctsv.gz`,
    'saves/other_city/full.ctsv.gz',
    'cloud://env/saves/other_city/full.ctsv.gz',
  ];
  for (const badPath of badPaths) {
    const badRes = await server.call(
      makeSyncRequest(
        {
          cityId: city.cityId,
          sessionId: city.sessionId,
          batchId: `batch-bad-${badPath}`,
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          saveHeader: {
            saveSeq: 1,
            saveFile: badPath,
            saveHash: 'a'.repeat(64),
            saveMoney: 100,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      openid,
    );
    expect(badRes).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  }
}

function assertNullFieldDoesNotSkipRecovery(
  adjacentPairId: string,
  a: { slotId: string; cityId: string },
  b: { slotId: string; cityId: string },
): void {
  const nullFieldOp = {
    opId: 'op-null-check',
    type: 'connect_border',
    pairId: adjacentPairId,
    kind: 'highway',
    side: 'b',
    status: 'accepted',
    constructionId: null as unknown as number,
  } as LastBatchImmediateOpRecord;
  expect(
    isImmediateOpAlreadyApplied(nullFieldOp, {
      id: adjacentPairId,
      slot_a: a.slotId,
      slot_b: b.slotId,
      city_a: a.cityId,
      city_b: b.cityId,
      version: 1,
      ports: {
        highway: {
          cell: 100,
          side_a: { head: 'highway', state: 'none' },
          side_b: { head: 'none', state: 'running', cancelled_construction: null },
        },
      },
    }),
  ).toBe(false);
}

describe('服务端同步安全、并发与边界加固回归测试', () => {
  it('并发唯一已核路径防误删、持久化 fileID、盖章抛错清理临时文件，且 sync_seq>0 缺文件必抛 INTERNAL', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-vf-1', '星港城');
    const player = server.database.players.get(a.playerId);
    if (!player) throw new Error('missing player');

    expect(buildVerifiedFilePath(a.cityId, 1, 'att1')).toBe(`verified/${a.cityId}/1_att1.ctvf.gz`);

    // 1. 两个并发请求同在 syncSeq=0 上传已核文件：胜出者先盖章，落败者清理自身文件不得删毁胜出者文件
    const baseStorage = createMemoryVerifiedStorage(server.database);
    const writtenIds: string[] = [];
    let winnerStamped = false;
    const cloudLikeStorage: VerifiedDataStorage = {
      read: (fileId) => baseStorage.read(fileId),
      async write(path, bytes) {
        const cloudFileId = `cloud://env/${path}`;
        await baseStorage.write(cloudFileId, bytes);
        writtenIds.push(cloudFileId);
        return cloudFileId;
      },
      remove: (fileId) => baseStorage.remove(fileId),
      getTempFileUrl: (fileId) => baseStorage.getTempFileUrl(fileId),
    };

    const baseCityRepo = createMemoryCityRepository(server.database);
    let loserBlocked = false;
    let releaseLoser!: () => void;
    const loserGate = new Promise<void>((resolve) => {
      releaseLoser = resolve;
    });

    const racingCityRepo: CityRepository = {
      ...baseCityRepo,
      async stampCitySync(input) {
        if (!loserBlocked && input.patch.last_batch_id === 'batch-loser') {
          loserBlocked = true;
          await loserGate;
        }
        const ok = await baseCityRepo.stampCitySync(input);
        if (ok && input.patch.last_batch_id === 'batch-winner') {
          winnerStamped = true;
          releaseLoser();
        }
        return ok;
      },
    };

    const app = createAppWithOverrides({
      server,
      now: () => nowMs,
      verifiedStorage: cloudLikeStorage,
      cityRepository: racingCityRepo,
      idPrefix: 'racevf',
    });

    nowMs += 120_000;
    const loserPromise = app.city.syncCity({
      player,
      request: makeSyncRequest({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-loser',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });
    const winnerPromise = app.city.syncCity({
      player,
      request: makeSyncRequest({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-winner',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });

    const winnerRes = await winnerPromise;
    expect(winnerStamped).toBe(true);
    expect(winnerRes.syncSeq).toBe(1);
    await expect(loserPromise).rejects.toMatchObject({ code: 'SYNC_CONFLICT' });

    const persistedFileId = server.database.cities.get(a.cityId)?.verified_file ?? '';
    expect(persistedFileId.startsWith(`cloud://env/verified/${a.cityId}/1_`)).toBe(true);
    // 胜出者的已核文件完好无损，落败者的临时文件已删除
    expect(server.database.verifiedFiles.has(persistedFileId)).toBe(true);
    for (const id of writtenIds) {
      if (id !== persistedFileId) {
        expect(server.database.verifiedFiles.has(id)).toBe(false);
      }
    }

    // 2. stampCitySync 抛出异常时也必须清理刚上传的临时文件
    const throwingRepo: CityRepository = {
      ...baseCityRepo,
      stampCitySync: () => Promise.reject(new Error('db write timeout')),
    };
    const throwingApp = createAppWithOverrides({
      server,
      now: () => nowMs,
      verifiedStorage: cloudLikeStorage,
      cityRepository: throwingRepo,
      idPrefix: 'throwvf',
    });
    const beforeCount = writtenIds.length;
    await expect(
      throwingApp.city.syncCity({
        player,
        request: makeSyncRequest({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-throw-stamp',
          syncSeq: 1,
          clientSentAt: nowMs + 10_000,
        }),
      }),
    ).rejects.toThrow('db write timeout');
    const leakedId = writtenIds[beforeCount] ?? '';
    expect(leakedId.length).toBeGreaterThan(0);
    expect(server.database.verifiedFiles.has(leakedId)).toBe(false);

    // 3. 当 sync_seq > 0 && verified_file !== null 且文件丢失时，必须抛 INTERNAL，严禁静默清空已核数据
    server.database.verifiedFiles.delete(persistedFileId);
    await expect(
      app.city.syncCity({
        player,
        request: makeSyncRequest({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-missing-vf',
          syncSeq: 1,
          clientSentAt: nowMs + 20_000,
        }),
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('saveHeader 路径与金额夹紧、creditsApplied 夹紧、中间分批保留 last_sync_at、baselineRebuild 验真实存档并防双算入账', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-sec-sync', '海湾城');

    // 1. 拒绝非法 saveHeader.saveFile（路径穿越 / 他城路径）
    nowMs += 60_000;
    await assertInvalidSavePathsRejected(server, a, 'openid-sec-sync', nowMs);

    // 2. 分批同步中间批（partIndex=1, partCount=2）：保留 city.last_sync_at 不变；同时验证 creditsApplied 夹紧
    const initialLastSyncAt = mustGet(server.database.cities.get(a.cityId), 'city').last_sync_at;
    const part1Res = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-part-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          partIndex: 1,
          partCount: 2,
          creditsApplied: 999_999,
          moneyDelta: 0,
        },
      ),
      'openid-sec-sync',
    );
    expect(part1Res.ok).toBe(true);
    expect(mustGet(server.database.cities.get(a.cityId), 'city').last_sync_at).toBe(
      initialLastSyncAt,
    );
    expect(mustGet(server.database.cities.get(a.cityId), 'city').credits_applied).toBe(1);
    expect(mustGet(server.database.cities.get(a.cityId), 'city').money).toBe(
      BALANCE_CONFIG_V1.money.startingMoney,
    );

    // 3. 尾批（partIndex=2, partCount=2）：推进 last_sync_at，并上报真实存档 + 夸大 saveMoney -> 夹紧到已核资金
    mustGet(server.database.cities.get(a.cityId), 'cityForPolice').level = 2;
    const policePos = findFlatRectOnSlot(server, a.slotId, 2, 2);
    const saveData = createInitialCitySave({
      saveSeq: 2,
      money: 3_500_000,
      creditsApplied: 1,
      simTime: 0,
    });
    saveData.objects.push({
      id: 201,
      kind: 'public_service',
      subtype: 'policeStation',
      level: 1,
      anchorX: policePos.anchorX,
      anchorY: policePos.anchorY,
      width: 2,
      depth: 2,
      status: 'active',
      startedAt: nowMs - 10_000,
      finishAt: nowMs + 20_000,
    });
    const encodedSave = encodeCitySave(saveData);
    const cloudSaveFile = `cloud://env-prod/saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(cloudSaveFile, encodedSave.bytes);

    nowMs += 60_000;
    const part2Res = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-part-2',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          partIndex: 2,
          partCount: 2,
          creditsApplied: 1,
          saveHeader: {
            saveSeq: 2,
            saveFile: cloudSaveFile,
            saveHash: encodedSave.saveHash,
            saveMoney: 999_999_999,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      'openid-sec-sync',
    );
    expect(part2Res.ok).toBe(true);
    const cityAfterPart2 = mustGet(server.database.cities.get(a.cityId), 'cityAfterPart2');
    expect(cityAfterPart2.last_sync_at).toBe(nowMs);
    expect(cityAfterPart2.save_money).toBe(BALANCE_CONFIG_V1.money.startingMoney);
    expect(cityAfterPart2.save_credits_applied).toBe(1);

    // 4. 发放第 2 笔入账（seq=2）并验证 baselineRebuild 禁止回退 creditsApplied、拒篡改字节流、接受真实存档且不双算
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'ad-seq-2',
      amount: 500_000,
      gameDate: 1,
      nowMs,
    });

    const rollbackRebuild = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-rollback',
          syncSeq: 1,
          clientSentAt: nowMs + 10_000,
        },
        {
          baselineRebuild: {
            saveHash: encodedSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 0,
          },
        },
      ),
      'openid-sec-sync',
    );
    expect(rollbackRebuild).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const tampered = encodedSave.bytes.slice();
    tampered[0] = (tampered[0] ?? 0) ^ 0xff;
    server.database.verifiedFiles.set(cloudSaveFile, tampered);
    const tamperedRebuild = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-tampered',
          syncSeq: 1,
          clientSentAt: nowMs + 15_000,
        },
        {
          baselineRebuild: {
            saveHash: encodedSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-sec-sync',
    );
    expect(tamperedRebuild).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    server.database.verifiedFiles.set(cloudSaveFile, encodedSave.bytes);
    const okRebuild = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-ok',
          syncSeq: 1,
          clientSentAt: nowMs + 20_000,
        },
        {
          creditsApplied: 2,
          baselineRebuild: {
            saveHash: encodedSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-sec-sync',
    );
    expect(okRebuild.ok).toBe(true);
    if (!okRebuild.ok) return;
    expect(citySyncResultSchema.parse(okRebuild.data).newCredits).toHaveLength(0);
    const cityAfterRb = mustGet(server.database.cities.get(a.cityId), 'cityAfterRb');
    expect(cityAfterRb.money).toBe(BALANCE_CONFIG_V1.money.startingMoney + 500_000);
    expect(cityAfterRb.credits_applied).toBe(2);

    const verifiedBytes = mustGet(
      server.database.verifiedFiles.get(mustGet(cityAfterRb.verified_file ?? undefined, 'vf')),
      'verifiedBytes',
    );
    const state = decodeVerifiedState(verifiedBytes);
    expect(state.objects).toHaveLength(1);
    expect(state.objects[0]).toMatchObject({ id: 201, status: 'active' });
  });

  it('接管并发顺序：先原子换 session_id 阻断旧设备盖章，再补做并用最新 CityDoc 构造 bootstrap；已结束城返回 city_ended', async () => {
    const nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-takeover-ord', '顺风城');
    const baseRepo = createMemoryCityRepository(server.database);

    const events: string[] = [];
    const spyingRepo: CityRepository = {
      ...baseRepo,
      async updateCitySessionIfActive(cityId, sessionId, sessionAt) {
        events.push('updateCitySessionIfActive');
        return baseRepo.updateCitySessionIfActive(cityId, sessionId, sessionAt);
      },
    };
    const baseTradeRepo = createMemoryTradeRepository(server.database);
    const spyingTradeRepo = {
      ...baseTradeRepo,
      async createOfflineClaimWithCredit(
        input: Parameters<typeof baseTradeRepo.createOfflineClaimWithCredit>[0],
      ) {
        events.push('recoverPendingPostCommit');
        return baseTradeRepo.createOfflineClaimWithCredit(input);
      },
    };

    const cityDoc = server.database.cities.get(a.cityId);
    if (!cityDoc) throw new Error('missing city');
    cityDoc.sync_seq = 3;
    cityDoc.last_batch_result = {
      syncSeq: 3,
      adjustDelta: 0,
      gameDate: 1,
      offlineClaimDraft: {
        id: `${a.cityId}_${String(nowMs - 3_600_000)}`,
        city_id: a.cityId,
        from_time: nowMs - 3_600_000,
        to_time: nowMs,
        cap_hours: 480,
        extra_hours: 240,
        tax_rate_by_class: cityDoc.tax_by_class,
        tax_by_class: { residential: 1_000, commercial: 0, industrial: 0, agricultural: 0 },
        maintenance: 0,
        tolls_shown: 0,
        total_tax: 1_000,
        game_date: 1,
      },
      cityEndReason: null,
      immediateOps: [],
      postCommitDone: false,
    };

    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('ord'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: spyingRepo,
      tradeRepository: spyingTradeRepo,
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
    });

    const player = server.database.players.get(a.playerId);
    if (!player) throw new Error('missing player');

    const resumed = await app.city.resumeSession({
      player,
      cityId: a.cityId,
      forceTakeover: true,
    });
    expect(events).toEqual(['updateCitySessionIfActive', 'recoverPendingPostCommit']);
    expect(resumed.city?.syncSeq).toBe(3);

    // 城市结束时，enter 返回 city_ended 并清理未完 postCommitDone 标记
    cityDoc.status = 'ending';
    cityDoc.end_reason = 'bankrupt';
    cityDoc.ended_at = nowMs + 1_000;
    const enterEnded = await app.city.enterCityBootstrap(player);
    expect(enterEnded.kind).toBe('city_ended');
    expect(server.database.cities.get(a.cityId)?.last_batch_result?.postCommitDone).toBe(true);
  });

  it('immediateOps 严格拒非相邻/非规范序/假工期/无现存线头拆除，不落库 undefined，第 7 步补做完结冻结接线头', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-bdr-a', '左城');
    const b = await setupCity(server, 'openid-bdr-b', '右城');
    await setupCity(server, 'openid-bdr-c', '远城');
    await setupCity(server, 'openid-bdr-d', '更远城');
    await setupCity(server, 'openid-bdr-e', '下排城');
    const f = await setupCity(server, 'openid-bdr-f', '斜角城');

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    mustGet(server.database.cities.get(a.cityId), 'cityA').last_sync_at = nowMs - 60_000;
    mustGet(server.database.cities.get(b.cityId), 'cityB').last_sync_at = nowMs - 60_000;

    const adjacentPairId = makeOrderedPairId(a.slotId, b.slotId);
    const rejRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-bdr-rej',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-reversed',
              type: 'build_border',
              pairId: `${b.slotId}_${a.slotId}`,
              kind: 'highway',
              cell: 100,
            },
            {
              opId: 'op-diagonal',
              type: 'build_border',
              pairId: makeOrderedPairId(a.slotId, f.slotId),
              kind: 'highway',
              cell: 100,
            },
            {
              opId: 'op-demo-missing',
              type: 'demolish_border',
              pairId: adjacentPairId,
              kind: 'highway',
            },
          ],
        },
      ),
      'openid-bdr-a',
    );
    expect(rejRes.ok).toBe(true);
    if (!rejRes.ok) return;
    const rejData = citySyncResultSchema.parse(rejRes.data);
    expect(rejData.immediateOpResults.map((r) => [r.opId, r.status, r.reasonCode])).toEqual([
      ['op-reversed', 'rejected', 'CELL_UNBUILDABLE'],
      ['op-diagonal', 'rejected', 'CELL_UNBUILDABLE'],
      ['op-demo-missing', 'rejected', 'CELL_UNBUILDABLE'],
    ]);

    const storedOp = mustGet(
      mustGet(server.database.cities.get(a.cityId), 'cityA').last_batch_result?.immediateOps[2],
      'storedOp',
    );
    expect('cell' in storedOp).toBe(false);
    expect('constructionId' in storedOp).toBe(false);
    assertNullFieldDoesNotSkipRecovery(adjacentPairId, a, b);

    mustGet(server.database.cities.get(a.cityId), 'cityA').level = 7;
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const buildCell = borderInfo.cell;
    const buildRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-a-build',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(
            buildConnectedBorderChanges({
              edge: borderInfo.ourEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
          ),
          immediateOps: [
            {
              opId: 'op-a-build',
              type: 'build_border',
              pairId: adjacentPairId,
              kind: 'highway',
              cell: buildCell,
            },
          ],
        },
      ),
      'openid-bdr-a',
    );
    expect(buildRes.ok).toBe(true);

    const connectRes = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'batch-b-connect',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...buildConnectBorderChanges({
              edge: borderInfo.neighborEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
            constructionsUpsert: [
              {
                id: 701,
                objectId: 6001,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
                startedAt: nowMs,
                finishAt: nowMs + getConnectBorderDurationMs('highway'),
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-b-connect',
              type: 'connect_border',
              pairId: adjacentPairId,
              kind: 'highway',
              constructionId: 701,
              schemeFinishAt: 0,
            },
          ],
        },
      ),
      'openid-bdr-b',
    );
    expect(connectRes.ok).toBe(true);
    const hwPort = mustGet(
      mustGet(server.database.borderPairs.get(adjacentPairId), 'pair').ports.highway,
      'highway',
    );
    expect(hwPort.side_b.state).toBe('frozen');
    expect(hwPort.side_b.connect_finish).toBe(nowMs + getConnectBorderDurationMs('highway'));

    nowMs += getConnectBorderDurationMs('highway') + 1_000;
    const lastBatchB = mustGet(
      mustGet(server.database.cities.get(b.cityId), 'cityB').last_batch_result ?? undefined,
      'lastBatchB',
    );
    lastBatchB.postCommitDone = false;
    const finishRes = await server.call(
      makeSyncRequest({
        cityId: b.cityId,
        sessionId: b.sessionId,
        batchId: 'batch-b-recheck',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-bdr-b',
    );
    expect(finishRes.ok).toBe(true);
    expect(server.database.borderPairs.get(adjacentPairId)?.ports.highway?.side_b.state).toBe(
      'connected',
    );
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
  });

  it('第 13 步版本冲突耗尽保留 postCommitDone=false；freshPair=null 时仍更新 last_batch_result 为 cancelled', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-p13-a', '甲城');
    const b = await setupCity(server, 'openid-p13-b', '乙城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const buildCell = borderInfo.cell;

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const conflictCityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    conflictCityA.last_sync_at = nowMs - 60_000;
    conflictCityA.level = 7;
    const playerA = mustGet(server.database.players.get(a.playerId), 'playerA');

    const baseRepo = createMemoryCityRepository(server.database);
    const conflictApp = createAppWithOverrides({
      server,
      now: () => nowMs,
      cityRepository: {
        ...baseRepo,
        applyBorderPairMutationTx: () => Promise.resolve({ status: 'version_conflict' }),
      },
    });
    await conflictApp.city.syncCity({
      player: playerA,
      request: makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-p13-conflict',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...buildConnectedBorderChanges({
              edge: borderInfo.ourEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
            constructionsUpsert: [
              {
                id: 811,
                objectId: 5002,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: 105_000,
                startedAt: nowMs,
                finishAt: nowMs + 180_000,
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-conflict-1',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: buildCell,
              constructionId: 811,
            },
          ],
        },
      ),
    });
    expect(
      mustGet(server.database.cities.get(a.cityId), 'cityA').last_batch_result?.postCommitDone,
    ).toBe(false);

    mustGet(server.database.cities.get(b.cityId), 'cityB').protected_until = nowMs + 86_400_000;
    const recoveryApp = createAppWithOverrides({
      server,
      now: () => nowMs,
      cityRepository: baseRepo,
    });
    expect((await recoveryApp.city.enterCityBootstrap(playerA)).kind).toBe('active_city');
    expect(
      mustGet(server.database.cities.get(a.cityId), 'cityA').last_batch_result?.immediateOps[0],
    ).toMatchObject({
      opId: 'op-conflict-1',
      status: 'cancelled',
      reasonCode: 'NEIGHBOR_PROTECTED',
    });

    // freshPair === null 时也必须建档落库 cancelled_construction，确保超过 10 秒撤销窗仍可凭服务端记录全额退款
    const createdPair = mustGet(server.database.borderPairs.get(pairId), 'createdPair');
    const aSideDoc =
      createdPair.city_a === a.cityId
        ? createdPair.ports.highway?.side_a
        : createdPair.ports.highway?.side_b;
    expect(createdPair.version).toBe(1);
    expect(aSideDoc?.cancelled_construction).toBe(811);
  });

  it('city_summary 夹紧 unmet_demand 与 through_routes 并从已核设施派生 docks/facilities/reward_attraction，内存适配器拒已结束邻居且保护新主信', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-sum-a', '港口城');
    const b = await setupCity(server, 'openid-sum-b', '临城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const hwBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const railBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId, hwBorder.cell);
    const buildCell = hwBorder.cell;

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    cityA.level = 7;
    cityA.last_sync_at = nowMs - 60_000;
    mustGet(server.database.regions.get(cityA.region_id), 'regionA').climate = 'cold';
    const icePos = findFlatRectOnSlot(server, a.slotId, 4, 4);
    const dockPos = findRiverPortSpotOnSlot(server, a.slotId, { ...icePos, width: 4, depth: 4 });
    seedExecutedSpeedupGrants(server, a.playerId, a.cityId, nowMs);

    const hwChanges = buildConnectedBorderChanges({
      edge: hwBorder.ourEdge,
      cell: hwBorder.cell,
      kind: 'highway',
      nowMs,
      idBase: 7100,
    });
    const railChanges = buildConnectedBorderChanges({
      edge: railBorder.ourEdge,
      cell: railBorder.cell,
      kind: 'rail',
      nowMs,
      idBase: 7200,
      stationDepth: railBorder.stationDepth,
      roadSideOffset: railBorder.roadSideOffset,
    });

    const syncRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-sum-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            roadsUpsert: [
              ...hwChanges.roadsUpsert,
              ...railChanges.roadsUpsert,
              {
                id: 7301,
                grade: 'two_lane',
                elevated: false,
                tiles: dockPos.roadTiles,
                length: 2,
              },
            ],
            railsUpsert: [...railChanges.railsUpsert],
            objectsUpsert: [
              ...hwChanges.objectsUpsert,
              ...railChanges.objectsUpsert,
              {
                id: 301,
                kind: 'transport_facility',
                subtype: 'riverPort',
                level: 1,
                anchorX: dockPos.anchorX,
                anchorY: dockPos.anchorY,
                width: 3,
                depth: 2,
                status: 'active',
                startedAt: nowMs - 50_000,
                finishAt: nowMs - 10_000,
              },
              {
                id: 302,
                kind: 'reward_building',
                subtype: 'ice_world',
                level: 1,
                anchorX: icePos.anchorX,
                anchorY: icePos.anchorY,
                width: 4,
                depth: 4,
                status: 'active',
                startedAt: nowMs - 50_000,
                finishAt: nowMs - 10_000,
              },
            ],
            constructionsUpsert: [
              {
                id: 3010,
                objectId: 301,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: BALANCE_CONFIG_V1.money.hubs.riverPort.buildCost,
                startedAt: nowMs - 50_000,
                finishAt: nowMs - 10_000,
                undoUntil: nowMs - 40_000,
              },
              {
                id: 3020,
                objectId: 302,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: BALANCE_CONFIG_V1.money.rewardPriceTiers.medium,
                startedAt: nowMs - 50_000,
                finishAt: nowMs - 10_000,
                undoUntil: nowMs - 40_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-sum-hw',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: buildCell,
            },
            {
              opId: 'op-sum-rail',
              type: 'build_border',
              pairId,
              kind: 'rail',
              cell: railBorder.cell,
            },
          ],
          summaryReport: {
            unmetDemand: { consumerGood: 999_999, agriculture: 500_000 },
            throughRouteCongestion: [
              {
                fromPairId: pairId,
                fromKind: 'highway',
                toPairId: pairId,
                toKind: 'rail',
                factorMilli: 88_888,
              },
              {
                fromPairId: 'fake_pair',
                fromKind: 'highway',
                toPairId: pairId,
                toKind: 'rail',
                factorMilli: 2_000,
              },
            ],
          },
        },
      ),
      'openid-sum-a',
    );
    expect(syncRes.ok).toBe(true);

    const summary = mustGet(server.database.citySummaries.get(a.cityId), 'summary');
    expect(summary.unmet_demand).toEqual({ consumerGood: 0, agriculture: 0 });
    // REQ-015 严格隔离公路网与铁路网且仅计两边已接好同种接口对：跨网与伪造接口对不进入 through_routes
    expect(summary.through_routes).toEqual([]);
    expect(summary.slot_id).toBe(a.slotId);
    expect(summary.docks).toBe(1);
    expect(summary.facilities).toMatchObject({ riverPort: 1, ice_world: 1 });
    expect(summary.reward_attraction).toBe(550);

    const bSide: 'a' | 'b' = a.slotId < b.slotId ? 'b' : 'a';
    const mailId = makeLineHeadMailId(pairId, bSide, 'highway');
    mustGet(server.database.mails.get(mailId), 'mail').city_id = 'new_owner_city';
    const prevPortsVersionA = mustGet(
      server.database.cityInboxes.get(a.cityId),
      'inboxA',
    ).ports_version;
    expect(await server.beginCityEnd(b.cityId, 'bankrupt')).toBe(true);
    await server.app.city.runCityEnd(b.cityId, 'bankrupt');
    expect(mustGet(server.database.mails.get(mailId), 'mail').city_id).toBe('new_owner_city');
    expect(mustGet(server.database.cityInboxes.get(a.cityId), 'inboxA').ports_version).toBe(
      prevPortsVersionA + 1,
    );

    const currentPair = mustGet(server.database.borderPairs.get(pairId), 'pair');
    const memRepo = createMemoryCityRepository(server.database);
    const conflict = await memRepo.applyBorderPairMutationTx({
      actorCityId: a.cityId,
      expectedSyncSeq: 1,
      pairId,
      expectedVersion: currentPair.version,
      nextPair: { ...currentPair, version: currentPair.version + 1 },
      notifyCityId: null,
      lineHeadMail: null,
      runningPortUpdate: {
        targetCityId: b.cityId,
        expectedRunningPort: null,
        nextRunningPort: { pairId, kind: 'highway', side: bSide },
      },
    });
    expect(conflict).toEqual({ status: 'running_port_conflict' });
  });

  it('无云档降级拆批重建基线：仅第 1 批带 baselineRebuild，第 2 批增量 changes 叠加不覆盖前批数据', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-split-rb', '多批重建城');
    const saveHash = 'c'.repeat(64);
    const cityDoc = mustGet(server.database.cities.get(a.cityId), 'city');
    cityDoc.save_hash = saveHash;
    cityDoc.save_money = BALANCE_CONFIG_V1.money.startingMoney;
    cityDoc.save_credits_applied = 1;
    cityDoc.sync_seq = 3;

    // 第 1 批（part 1/2）：携带 baselineRebuild，写入分区和第 1 栋住宅
    nowMs += 60_000;
    const part1 = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'rb-multi:p1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          partIndex: 1,
          partCount: 2,
          baselineRebuild: {
            saveHash,
            creditsApplied: 1,
            fullChanges: makeEmptyChanges({
              zonePatches: [
                { start: 10 * 256 + 10, count: 4, zone: 'residential', densityCap: 'low' },
                { start: 11 * 256 + 10, count: 4, zone: 'residential', densityCap: 'low' },
              ],
              buildingsUpsert: [
                {
                  id: 1,
                  type: 'residential',
                  anchorX: 10,
                  anchorY: 10,
                  width: 2,
                  depth: 2,
                  doorRoadId: 1,
                  category: 'residential',
                  variant: 0,
                  styleSeed: 1,
                  growthCount: 1,
                  density: 'low',
                  stars: 1,
                  residentsByEdu: [8, 0, 0, 0],
                  jobsByStars: [0, 0, 0, 0],
                  status: 'active',
                  statusSince: nowMs,
                },
              ],
            }),
          },
        },
      ),
      'openid-split-rb',
    );
    expect(part1.ok).toBe(true);
    if (!part1.ok) return;
    const seqAfterPart1 = citySyncResultSchema.parse(part1.data).syncSeq;

    // 第 2 批（part 2/2）：不带 baselineRebuild，作为普通 changes 追加第 2 栋住宅
    const part2 = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'rb-multi:p2',
          syncSeq: seqAfterPart1,
          clientSentAt: nowMs,
        },
        {
          partIndex: 2,
          partCount: 2,
          changes: makeEmptyChanges({
            buildingsUpsert: [
              {
                id: 2,
                type: 'residential',
                anchorX: 12,
                anchorY: 10,
                width: 2,
                depth: 2,
                doorRoadId: 1,
                category: 'residential',
                variant: 1,
                styleSeed: 2,
                growthCount: 1,
                density: 'low',
                stars: 1,
                residentsByEdu: [8, 0, 0, 0],
                jobsByStars: [0, 0, 0, 0],
                status: 'active',
                statusSince: nowMs,
              },
            ],
          }),
        },
      ),
      'openid-split-rb',
    );
    expect(part2.ok).toBe(true);
    if (!part2.ok) return;
    expect(citySyncResultSchema.parse(part2.data).adjustDelta).toBe(0);

    const cityFinal = mustGet(server.database.cities.get(a.cityId), 'cityFinal');
    expect(cityFinal.money).toBe(BALANCE_CONFIG_V1.money.startingMoney);
    const vfBytes = mustGet(
      server.database.verifiedFiles.get(mustGet(cityFinal.verified_file ?? undefined, 'vf')),
      'vfBytes',
    );
    const state = decodeVerifiedState(vfBytes);
    expect(state.buildings.map((b) => b.id)).toEqual([1, 2]);
    expect(state.totals.totalPopulation).toBe(16);
  });

  it('云存档读取抛错或缺失且发空 fullChanges 时必须抛 INTERNAL 且绝不清空原已核数据', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-save-err', '云档保护城');
    const player = mustGet(server.database.players.get(a.playerId), 'player');

    const saveData = createInitialCitySave({
      saveSeq: 1,
      money: BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: 1,
      simTime: 0,
    });
    const encodedSave = encodeCitySave(saveData);
    const cloudSaveFile = `cloud://env-prod/saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(cloudSaveFile, encodedSave.bytes);

    // 先写入一座已有设施与存档头，形成非空已核状态
    nowMs += 60_000;
    mustGet(server.database.cities.get(a.cityId), 'cityForSaveErr').level = 2;
    const seedPolicePos = findFlatRectOnSlot(server, a.slotId, 2, 2);
    const initRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-seed-big-city',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            objectsUpsert: [
              {
                id: 501,
                kind: 'public_service',
                subtype: 'policeStation',
                level: 1,
                anchorX: seedPolicePos.anchorX,
                anchorY: seedPolicePos.anchorY,
                width: 2,
                depth: 2,
                status: 'constructing',
                startedAt: nowMs,
                finishAt: nowMs + 60_000,
              },
            ],
          }),
          saveHeader: {
            saveSeq: 1,
            saveFile: cloudSaveFile,
            saveHash: encodedSave.saveHash,
            saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      'openid-save-err',
    );
    expect(initRes.ok).toBe(true);
    const seededCity = mustGet(server.database.cities.get(a.cityId), 'seededCity');
    const seededVfId = mustGet(seededCity.verified_file ?? undefined, 'seededVfId');

    // 1. 云存储读取抛 INTERNAL 异常：不得吞错回退空 fullChanges
    const baseStorage = createMemoryVerifiedStorage(server.database);
    const flakyStorage: VerifiedDataStorage = {
      ...baseStorage,
      async read(fileId) {
        if (fileId === cloudSaveFile) {
          throw new AppError('INTERNAL', '云存储下载超时');
        }
        return baseStorage.read(fileId);
      },
    };
    const flakyApp = createAppWithOverrides({
      server,
      now: () => nowMs,
      verifiedStorage: flakyStorage,
    });
    nowMs += 30_000;
    await expect(
      flakyApp.city.syncCity({
        player,
        request: makeSyncRequest(
          {
            cityId: a.cityId,
            sessionId: a.sessionId,
            batchId: 'batch-rb-read-throw',
            syncSeq: 0,
            clientSentAt: nowMs,
          },
          {
            baselineRebuild: {
              saveHash: encodedSave.saveHash,
              fullChanges: makeEmptyChanges(),
              creditsApplied: 1,
            },
          },
        ),
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });

    // 2. 云存档缺失（storage.read 返回 null）且客户端发空 fullChanges：必须抛 INTERNAL 且保留原已核设施
    server.database.verifiedFiles.delete(cloudSaveFile);
    const missingRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-missing-save',
          syncSeq: 0,
          clientSentAt: nowMs + 10_000,
        },
        {
          baselineRebuild: {
            saveHash: encodedSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-save-err',
    );
    expect(missingRes).toMatchObject({ ok: false, code: 'INTERNAL' });

    const untouchedCity = mustGet(server.database.cities.get(a.cityId), 'untouchedCity');
    expect(untouchedCity.sync_seq).toBe(1);
    expect(untouchedCity.verified_file).toBe(seededVfId);
    const untouchedState = decodeVerifiedState(
      mustGet(server.database.verifiedFiles.get(seededVfId), 'untouchedVf'),
    );
    expect(untouchedState.objects.map((o) => o.id)).toEqual([501]);
  });

  it('存档异步上传期间收到新入账 seq=2：saveHeader 携带真实 creditsApplied 且换设备重建基线成功含 seq=2', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-save-credit-race', '入账竞态城');

    // 1. 客户端在 creditsApplied=1 时拍下完整存档并异步上传到云存储
    const snapshot = createInitialCitySave({
      saveSeq: 2,
      money: BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: 1,
      simTime: 0,
    });
    const encoded = encodeCitySave(snapshot);
    const cloudSaveFile = `cloud://env-prod/saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(cloudSaveFile, encoded.bytes);

    // 2. 上传期间服务端发放第 2 笔入账（seq=2, +100_000）
    nowMs += 60_000;
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'ad_money',
      sourceId: 'ad-race-2',
      amount: 100_000,
      gameDate: 1,
      nowMs,
    });

    // 3. 客户端已计入 seq=2 后上报 city.sync（creditsApplied=2），附带该快照的 saveHeader（creditsApplied=1）
    const syncRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-race-sync',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          saveHeader: {
            saveSeq: 2,
            saveFile: cloudSaveFile,
            saveHash: encoded.saveHash,
            saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
            creditsApplied: 1,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      'openid-save-credit-race',
    );
    expect(syncRes.ok).toBe(true);
    const cityAfterSync = mustGet(server.database.cities.get(a.cityId), 'cityAfterSync');
    expect(cityAfterSync.save_credits_applied).toBe(1);
    expect(cityAfterSync.money).toBe(BALANCE_CONFIG_V1.money.startingMoney + 100_000);

    // 4. 即使历史旧数据里 city.save_credits_applied 偏大为 2，换设备按云存档触发重建基线也必须以受 SHA-256 保护的存档头 creditsApplied=1 恢复，不抛 BAD_REQUEST 也不丢钱
    cityAfterSync.save_credits_applied = 2;
    nowMs += 60_000;
    const rbRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-race-rebuild',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          baselineRebuild: {
            saveHash: encoded.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-save-credit-race',
    );
    expect(rbRes.ok).toBe(true);
    const cityAfterRb = mustGet(server.database.cities.get(a.cityId), 'cityAfterRb');
    expect(cityAfterRb.credits_applied).toBe(2);
    expect(cityAfterRb.money).toBe(BALANCE_CONFIG_V1.money.startingMoney + 100_000);
  });

  it('connect_border 冻结到 connect_finish 后，无路网改动的常规同步自动转 connected 并释放 running_port', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-port-fin-a', '西城');
    const b = await setupCity(server, 'openid-port-fin-b', '东城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const buildCell = borderInfo.cell;

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const finCityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    finCityA.last_sync_at = nowMs - 60_000;
    finCityA.level = 7;
    mustGet(server.database.cities.get(b.cityId), 'cityB').last_sync_at = nowMs - 60_000;

    // A 对 B 修高速线头，B 收到 running_port
    const buildRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-fin-a-build',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(
            buildConnectedBorderChanges({
              edge: borderInfo.ourEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
          ),
          immediateOps: [
            {
              opId: 'op-fin-a-build',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: buildCell,
            },
          ],
        },
      ),
      'openid-port-fin-a',
    );
    expect(buildRes.ok).toBe(true);
    expect(server.database.cities.get(b.cityId)?.running_port).not.toBeNull();

    // B 发起 connect_border 进入 frozen（postCommitDone 正常为 true）
    const connectRes = await server.call(
      makeSyncRequest(
        {
          cityId: b.cityId,
          sessionId: b.sessionId,
          batchId: 'batch-fin-b-connect',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges({
            ...buildConnectBorderChanges({
              edge: borderInfo.neighborEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
            constructionsUpsert: [
              {
                id: 1002,
                objectId: 6001,
                kind: 'build',
                fromLevel: 0,
                toLevel: 1,
                paid: BALANCE_CONFIG_V1.money.transportInfra.ramp.buildCost,
                startedAt: nowMs,
                finishAt: nowMs + getConnectBorderDurationMs('highway'),
                undoUntil: nowMs + 10_000,
              },
            ],
          }),
          immediateOps: [
            {
              opId: 'op-fin-b-connect',
              type: 'connect_border',
              pairId,
              kind: 'highway',
              constructionId: 1002,
            },
          ],
        },
      ),
      'openid-port-fin-b',
    );
    expect(connectRes.ok).toBe(true);
    const cityB = mustGet(server.database.cities.get(b.cityId), 'cityB');
    expect(cityB.last_batch_result?.postCommitDone).toBe(true);
    expect(cityB.running_port).not.toBeNull();

    // 工期结束后发一次完全无路网改动的常规同步 -> 自动转 connected 且释放 running_port
    nowMs += getConnectBorderDurationMs('highway') + 1_000;
    const regularSync = await server.call(
      makeSyncRequest({
        cityId: b.cityId,
        sessionId: b.sessionId,
        batchId: 'batch-fin-b-regular',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-port-fin-b',
    );
    expect(regularSync.ok).toBe(true);
    expect(server.database.borderPairs.get(pairId)?.ports.highway?.side_b.state).toBe('connected');
    expect(server.database.cities.get(b.cityId)?.running_port).toBeNull();
  });

  it('邻居 build_border 使本城获得 running_port（不在本城 verifiedState.ports），超 7 天 + 1 小时宽限后常规同步触发 city_end', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await setupCity(server, 'openid-port-exp-a', '发线城');
    const b = await setupCity(server, 'openid-port-exp-b', '过期城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const buildCell = borderInfo.cell;

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const expCityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    expCityA.last_sync_at = nowMs - 60_000;
    expCityA.level = 7;
    mustGet(server.database.cities.get(b.cityId), 'cityB').last_sync_at = nowMs - 60_000;

    // A 对 B 修高速线头；B 从未主动上报过该接口，因此不在 B 的 verifiedState.ports 中，但 B.running_port 非空
    const buildRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-exp-a-build',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: makeEmptyChanges(
            buildConnectedBorderChanges({
              edge: borderInfo.ourEdge,
              cell: buildCell,
              kind: 'highway',
              nowMs,
            }),
          ),
          immediateOps: [
            {
              opId: 'op-exp-a-build',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: buildCell,
            },
          ],
        },
      ),
      'openid-port-exp-a',
    );
    expect(buildRes.ok).toBe(true);
    expect(server.database.cities.get(b.cityId)?.running_port).not.toBeNull();

    // 推进超过 7 天截止 + 1 小时宽限，B 发一次无路网改动的常规同步
    nowMs +=
      BALANCE_CONFIG_V1.time.borderStubDeadlineDays * 86_400_000 +
      BALANCE_CONFIG_V1.time.borderStubGraceSec * 1_000 +
      1_000;
    const expSync = await server.call(
      makeSyncRequest({
        cityId: b.cityId,
        sessionId: b.sessionId,
        batchId: 'batch-exp-b-regular',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      'openid-port-exp-b',
    );
    expect(expSync).toMatchObject({ ok: false, code: 'CITY_ENDED' });

    const endJob = Array.from(server.database.jobs.values()).find(
      (job) => job.kind === 'city_end' && job.payload.cityId === b.cityId,
    );
    expect(endJob).toBeDefined();
    expect(endJob?.payload.endReason).toBe('border_deadline');
    expect(server.database.cities.get(b.cityId)?.status).toBe('ending');
    expect(server.database.cities.get(b.cityId)?.last_batch_result?.cityEndReason).toBe(
      'border_deadline',
    );
  });

  it('无云存档推进 sync_seq 不误触发重建基线；紧贴同序号上报存档自动对齐 save_seq；后续未传存档推进则触发重建', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-baseline-flag';
    const a = await setupCity(server, openid, '基线城');

    const enterActive = async () => {
      const res = await server.call({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, openid);
      if (!res.ok) throw new Error('enter failed');
      const parsed = enterResultSchema.parse(res.data);
      return {
        city: mustGet(parsed.city, 'enter.city'),
        sessionId: mustGet(parsed.sessionId, 'enter.sessionId'),
      };
    };

    // 1. 无云存档推进 sync_seq = 1 后重进 enter：needsBaselineRebuild 必须为 false 且无 saveFile
    nowMs += 60_000;
    const sync1 = await server.call(
      makeSyncRequest({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-bl-1',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      openid,
    );
    expect(sync1.ok).toBe(true);

    const enter1 = await enterActive();
    expect(enter1.city.syncSeq).toBe(1);
    expect(enter1.city.saveFile).toBeUndefined();
    expect(enter1.city.needsBaselineRebuild).toBe(false);

    // 2. 携带 saveHeader.saveSeq === city.sync_seq (= 1) 同步推进至 sync_seq = 2：save_seq 对齐为 2，enter 无需重建
    const saveData = createInitialCitySave({
      saveSeq: 1,
      money: BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: 1,
    });
    const encodedSave = encodeCitySave(saveData);
    const saveFile = `saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(saveFile, encodedSave.bytes);

    nowMs += 60_000;
    const sync2 = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: enter1.sessionId,
          batchId: 'batch-bl-2',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          saveHeader: {
            saveSeq: 1,
            saveFile,
            saveHash: encodedSave.saveHash,
            saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      openid,
    );
    expect(sync2.ok).toBe(true);

    const enter2 = await enterActive();
    expect(enter2.city.syncSeq).toBe(2);
    expect(enter2.city.saveSeq).toBe(2);
    expect(enter2.city.needsBaselineRebuild).toBe(false);

    // 3. 后续不传云存档再次同步推进 sync_seq = 3：此时存在已登记云存档且 saveSeq(2) < syncSeq(3)，enter 触发重建
    nowMs += 60_000;
    const sync3 = await server.call(
      makeSyncRequest({
        cityId: a.cityId,
        sessionId: enter2.sessionId,
        batchId: 'batch-bl-3',
        syncSeq: 2,
        clientSentAt: nowMs,
      }),
      openid,
    );
    expect(sync3.ok).toBe(true);

    const enter3 = await enterActive();
    expect(enter3.city.syncSeq).toBe(3);
    expect(enter3.city.saveSeq).toBe(2);
    expect(enter3.city.needsBaselineRebuild).toBe(true);
  });

  it('summaryReport.unmetDemand 传入原型链键名时同步不抛 INTERNAL 且摘要结果不含非法原型属性', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-proto-summary';
    const a = await setupCity(server, openid, '摘要安全城');

    nowMs += 60_000;
    const poisonedDemand: Record<string, number> = {
      toString: 100,
      constructor: 50,
      valueOf: 30,
      consumerGood: 10,
    };
    const res = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-proto-demand',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          summaryReport: {
            unmetDemand: poisonedDemand,
            throughRouteCongestion: [],
          },
        },
      ),
      openid,
    );
    expect(res.ok).toBe(true);

    const summary = mustGet(server.database.citySummaries.get(a.cityId), 'citySummary');
    const unmetDemand = mustGet(summary.unmet_demand, 'unmet_demand');
    expect(Object.hasOwn(unmetDemand, 'toString')).toBe(false);
    expect(Object.hasOwn(unmetDemand, 'constructor')).toBe(false);
    expect(Object.hasOwn(unmetDemand, 'valueOf')).toBe(false);
    expect(Object.hasOwn(unmetDemand, '__proto__')).toBe(false);
    expect(Object.hasOwn(unmetDemand, 'prototype')).toBe(false);
    expect(Object.hasOwn(unmetDemand, 'consumerGood')).toBe(true);
  });

  it('baselineRebuild 期间并发写入新入账 seq=3：服务端仅核销至客户端上报的 seq=2，通过 newCredits 下发 seq=3 且下次同步精准闭环', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-rb-concurrent-credit';
    const a = await setupCity(server, openid, '并发入账城');

    const saveData = createInitialCitySave({
      saveSeq: 1,
      money: BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: 1,
      simTime: 0,
    });
    const encodedSave = encodeCitySave(saveData);
    const cloudSaveFile = `cloud://env-prod/saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(cloudSaveFile, encodedSave.bytes);

    nowMs += 60_000;
    const initRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-cc-init',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          saveHeader: {
            saveSeq: 1,
            saveFile: cloudSaveFile,
            saveHash: encodedSave.saveHash,
            saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
            creditsApplied: 1,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      openid,
    );
    expect(initRes.ok).toBe(true);

    // 服务端先后写入 seq=2 (+50_000) 与并发 seq=3 (+100_000)；客户端预拉时仅读到 seq=2
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'toll',
      sourceId: 'toll-cc-2',
      amount: 50_000,
      gameDate: 1,
      nowMs,
    });
    await server.app.trade.grantCredit({
      cityId: a.cityId,
      source: 'toll',
      sourceId: 'toll-cc-3',
      amount: 100_000,
      gameDate: 1,
      nowMs: nowMs + 1_000,
    });

    nowMs += 60_000;
    const rbRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-cc-rebuild',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 2,
          baselineRebuild: {
            saveHash: encodedSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      openid,
    );
    expect(rbRes.ok).toBe(true);
    if (!rbRes.ok) return;
    const rbParsed = citySyncResultSchema.parse(rbRes.data);
    expect(rbParsed.newCredits.map((c) => [c.seq, c.amount])).toEqual([[3, 100_000]]);
    expect(mustGet(server.database.cities.get(a.cityId), 'cityAfterRb')).toMatchObject({
      money: BALANCE_CONFIG_V1.money.startingMoney + 50_000,
      credits_applied: 2,
    });

    // 客户端平滑计入 seq=3 后发起下次同步（creditsApplied=3）
    nowMs += 60_000;
    const nextRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rb-cc-next',
          syncSeq: rbParsed.syncSeq,
          clientSentAt: nowMs,
        },
        { creditsApplied: 3 },
      ),
      openid,
    );
    expect(nextRes.ok).toBe(true);
    if (!nextRes.ok) return;
    expect(citySyncResultSchema.parse(nextRes.data).newCredits).toEqual([]);
    expect(mustGet(server.database.cities.get(a.cityId), 'cityAfterNext')).toMatchObject({
      money: BALANCE_CONFIG_V1.money.startingMoney + 150_000,
      credits_applied: 3,
    });
  });

  it('防作弊：上传含未到完工时刻 active 设施的云存档执行 baselineRebuild，服务端强制降级为 constructing', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const openid = 'openid-rb-premature-save';
    const a = await setupCity(server, openid, '防绕过工期城');

    // 客户端本地构造 startedAt = nowMs + 60_000（医院 180 秒未完工）却写成 status: 'active' 的云存档
    mustGet(server.database.cities.get(a.cityId), 'cityForHospital').level = 4;
    const hospPos = findFlatRectOnSlot(server, a.slotId, 3, 3);
    nowMs += 60_000;
    const cheatSave = createInitialCitySave({
      saveSeq: 1,
      money: BALANCE_CONFIG_V1.money.startingMoney,
      creditsApplied: 1,
      simTime: 0,
    });
    cheatSave.objects.push({
      id: 401,
      kind: 'public_service',
      subtype: 'hospital',
      level: 1,
      anchorX: hospPos.anchorX,
      anchorY: hospPos.anchorY,
      width: 3,
      depth: 3,
      status: 'active',
      startedAt: nowMs,
      finishAt: nowMs + 180_000,
    });
    const encodedCheatSave = encodeCitySave(cheatSave);
    const cloudSaveFile = `cloud://env-prod/saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(cloudSaveFile, encodedCheatSave.bytes);

    const regRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-cheat-save-reg',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          saveHeader: {
            saveSeq: 1,
            saveFile: cloudSaveFile,
            saveHash: encodedCheatSave.saveHash,
            saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
            creditsApplied: 1,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      openid,
    );
    expect(regRes.ok).toBe(true);

    // 仅过 30 秒（医院工期 180 秒远未完成）即发起 baselineRebuild
    nowMs += 30_000;
    const rbRes = await server.call(
      makeSyncRequest(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-cheat-save-rb',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          creditsApplied: 1,
          baselineRebuild: {
            saveHash: encodedCheatSave.saveHash,
            fullChanges: makeEmptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      openid,
    );
    expect(rbRes.ok).toBe(true);

    const cityAfterRb = mustGet(server.database.cities.get(a.cityId), 'cityAfterRb');
    const vfBytes = mustGet(
      server.database.verifiedFiles.get(mustGet(cityAfterRb.verified_file ?? undefined, 'vf')),
      'vfBytes',
    );
    const state = decodeVerifiedState(vfBytes);
    expect(state.objects).toHaveLength(1);
    expect(state.objects[0]).toMatchObject({ id: 401, status: 'constructing' });
  });
});
