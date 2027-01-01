import {
  cityCreateResultSchema,
  citySyncResultSchema,
  creditListResultSchema,
  enterResultSchema,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
  type CitySyncRequest,
  type SyncBuilding,
  type SyncChanges,
} from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  createInitialCitySave,
  encodeCitySave,
  encodeVerifiedState,
} from '@city-link/sim';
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
import { type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTerrainStorage } from '../../../adapters/memory/terrain-storage';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { createMemoryVerifiedStorage } from '../../../adapters/memory/verified-storage';
import { createMemoryWorldRepository } from '../../../adapters/memory/world-repository';
import { createGameApp, type GameApp } from '../../../app';
import { createMemoryServer, type MemoryServer } from '../../../memory';
import {
  buildConnectedBorderChanges,
  findDryBuildableBorderCell,
} from '../../../testing/border-test-helpers';
import { makeOrderedPairId } from '../../shared';
import type { VerifiedDataStorage } from '../repository/city-repository';
import { makeLineHeadMailId } from './city-border';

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

async function createPlayerCity(
  server: MemoryServer,
  openid: string,
  cityName: string,
): Promise<{ playerId: string; cityId: string; slotId: string; sessionId: string }> {
  const enterRes = await server.call(
    { action: 'enter', protocolVersion: PROTOCOL_VERSION },
    openid,
  );
  expect(enterRes.ok).toBe(true);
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
  expect(previewRes.ok).toBe(true);
  if (!previewRes.ok) throw new Error('preview failed');
  const slotId = slotPreviewResultSchema.parse(previewRes.data).current.slotId;

  const createRes = await server.call(
    { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId, name: cityName },
    openid,
  );
  expect(createRes.ok).toBe(true);
  if (!createRes.ok) throw new Error('city.create failed');
  const created = cityCreateResultSchema.parse(createRes.data);
  return { playerId, cityId: created.city.cityId, slotId, sessionId: created.sessionId };
}

function buildCustomApp(params: {
  db: MemoryDatabase;
  now: () => number;
  verifiedStorage?: VerifiedDataStorage;
  terrainStorage?: ReturnType<typeof createMemoryTerrainStorage>;
  conflictRetryDelayMs?: number;
}): GameApp {
  return createGameApp({
    now: params.now,
    generateId: createMemoryIdGenerator('custom'),
    hashOpenid: memoryHashOpenid,
    moderator: createMemoryContentModerator(),
    identityRepository: createMemoryIdentityRepository(params.db),
    terrainStorage: params.terrainStorage ?? createMemoryTerrainStorage(params.db),
    verifiedStorage: params.verifiedStorage ?? createMemoryVerifiedStorage(params.db),
    worldRepository: createMemoryWorldRepository(params.db),
    cityRepository: createMemoryCityRepository(params.db),
    tradeRepository: createMemoryTradeRepository(params.db),
    jobRepository: createMemoryJobQueueRepository(params.db),
    switchRepository: createMemoryOpsSwitchRepository(params.db),
    conflictRetryDelayMs: params.conflictRetryDelayMs ?? 1,
  });
}

function mustGet<T>(value: T | undefined, label: string): T {
  if (value === undefined) throw new Error(`missing ${label}`);
  return value;
}

function seedOfflineAndToll(server: MemoryServer, cityId: string): void {
  const cityDoc = mustGet(server.database.cities.get(cityId), 'city');
  cityDoc.verified_tax_by_class = {
    residential: 24_000,
    commercial: 0,
    industrial: 0,
    agricultural: 0,
  };
  cityDoc.verified_hours_milli = 2_000;
  const inbox = mustGet(server.database.cityInboxes.get(cityId), 'inbox');
  inbox.toll_pending = 8_000;
  inbox.toll_upto = 1;
}

function createRacedNeighborPair(params: {
  pairId: string;
  slotA: string;
  slotB: string;
  cityAId: string;
  cityBId: string;
  aSide: 'a' | 'b';
}) {
  const { pairId, slotA, slotB, cityAId, cityBId, aSide } = params;
  const bSide: 'a' | 'b' = aSide === 'a' ? 'b' : 'a';
  return {
    id: pairId,
    slot_a: slotA < slotB ? slotA : slotB,
    slot_b: slotA < slotB ? slotB : slotA,
    city_a: aSide === 'a' ? cityAId : cityBId,
    city_b: aSide === 'b' ? cityAId : cityBId,
    version: 2,
    ports: {
      highway: {
        cell: 105,
        side_a:
          bSide === 'a'
            ? { head: 'highway' as const, state: 'none' as const }
            : { head: 'none' as const, state: 'running' as const },
        side_b:
          bSide === 'b'
            ? { head: 'highway' as const, state: 'none' as const }
            : { head: 'none' as const, state: 'running' as const },
      },
    },
  };
}

describe('15 步盖章同步、并发交错、中断补做、线头信换主与校验截断', () => {
  it('重复 batchId 幂等原样回复（含当场操作清单结果不从 border_pair 反推）与乱序/旧 syncSeq 拒绝', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-dup-a', '星海市');
    const b = await createPlayerCity(server, 'openid-dup-b', '青山城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);

    // 跳过保护期并升至 7 级以修建高速边界线头
    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const cityA = server.database.cities.get(a.cityId);
    if (cityA) {
      cityA.last_sync_at = nowMs - 120_000;
      cityA.level = 7;
    }

    // 1. 未来 syncSeq -> BAD_REQUEST
    const futureRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-future',
        syncSeq: 5,
        clientSentAt: nowMs,
      }),
      'openid-dup-a',
    );
    expect(futureRes).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 2. 正常同步含当场 build_border（附正交贴边高速与主路网匝道）
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const req1 = makeSyncReq(
      {
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-1',
        syncSeq: 0,
        clientSentAt: nowMs,
      },
      {
        changes: emptyChanges(
          buildConnectedBorderChanges({
            edge: borderInfo.ourEdge,
            cell: borderInfo.cell,
            kind: 'highway',
            nowMs,
          }),
        ),
        immediateOps: [
          {
            opId: 'op-hw-1',
            type: 'build_border',
            pairId,
            kind: 'highway',
            cell: borderInfo.cell,
          },
        ],
      },
    );
    const res1 = await server.call(req1, 'openid-dup-a');
    expect(res1.ok).toBe(true);
    if (!res1.ok) return;
    const d1 = citySyncResultSchema.parse(res1.data);
    expect(d1.syncSeq).toBe(1);
    expect(d1.immediateOpResults).toEqual([
      { opId: 'op-hw-1', type: 'build_border', pairId, kind: 'highway', status: 'accepted' },
    ]);

    // 篡改 border_pair 后重发同一 batchId，必须仍按 last_batch_result 原样返回 accepted（不从 border_pair 推断）
    server.database.borderPairs.delete(pairId);
    const replay = await server.call(req1, 'openid-dup-a');
    expect(replay.ok).toBe(true);
    if (!replay.ok) return;
    const dReplay = citySyncResultSchema.parse(replay.data);
    expect(dReplay.syncSeq).toBe(1);
    expect(dReplay.immediateOpResults).toEqual(d1.immediateOpResults);

    // 3. 落后 syncSeq + 新 batchId（无 baselineRebuild） -> SYNC_CONFLICT
    const staleSeq = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-stale',
        syncSeq: 0,
        clientSentAt: nowMs + 1_000,
      }),
      'openid-dup-a',
    );
    expect(staleSeq).toMatchObject({ ok: false, code: 'SYNC_CONFLICT' });
  });

  it('换设备接管并发路径 A：设备 B 在设备 A 盖章前接管 → 设备 A 盖章失败、临时已核文件被删、返回 SESSION_EXPIRED、零副作用', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-path-a', '云帆城');
    const baseStorage = createMemoryVerifiedStorage(server.database);

    let takeoverFired = false;
    let uploadedTempPath = '';
    const interceptingStorage: VerifiedDataStorage = {
      read: (path) => baseStorage.read(path),
      async write(path, bytes) {
        const fileId = await baseStorage.write(path, bytes);
        uploadedTempPath = fileId;
        if (!takeoverFired) {
          takeoverFired = true;
          // 在设备 A 刚上传新已核文件、盖章之前，设备 B 强行接管会话（sync_seq 不递增）
          const resumeRes = await server.call(
            {
              action: 'session.resume',
              protocolVersion: PROTOCOL_VERSION,
              cityId: a.cityId,
              forceTakeover: true,
            },
            'openid-path-a',
          );
          expect(resumeRes.ok).toBe(true);
          if (resumeRes.ok) {
            expect(sessionResumeResultSchema.parse(resumeRes.data).city?.syncSeq).toBe(0);
          }
        }
        return fileId;
      },
      remove: (path) => baseStorage.remove(path),
      getTempFileUrl: (path) => baseStorage.getTempFileUrl(path),
    };

    const customApp = buildCustomApp({
      db: server.database,
      now: () => nowMs,
      verifiedStorage: interceptingStorage,
    });
    const player = server.database.players.get(a.playerId);
    if (!player) throw new Error('missing player');

    nowMs += 120_000;
    await expect(
      customApp.city.syncCity({
        player,
        request: makeSyncReq({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-a-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        }),
      }),
    ).rejects.toMatchObject({ code: 'SESSION_EXPIRED' });

    // 临时上传的带唯一尝试 ID 已核文件已被清理，sync_seq 仍为 0，无副作用
    expect(uploadedTempPath.startsWith(`verified/${a.cityId}/1_`)).toBe(true);
    expect(uploadedTempPath.endsWith('.ctvf.gz')).toBe(true);
    expect(server.database.verifiedFiles.has(uploadedTempPath)).toBe(false);
    expect(server.database.cities.get(a.cityId)?.sync_seq).toBe(0);
    expect(server.database.cities.get(a.cityId)?.last_batch_id).toBeNull();
  });

  it('换设备接管并发路径 B：设备 A 盖章后第 13 步暂停期间设备 B 接管并同步 → 设备 B 幂等补做并推进 sync_seq，设备 A 残余事务读到新 sync_seq 立即停手', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-path-b', '锦江城');
    seedOfflineAndToll(server, a.cityId);
    nowMs += 30 * 60_000;

    const baseTradeRepo = createMemoryTradeRepository(server.database);
    let paused = false;
    let releaseDeviceA!: () => void;
    const deviceAGate = new Promise<void>((resolve) => {
      releaseDeviceA = resolve;
    });

    const wrappedTradeRepo = {
      ...baseTradeRepo,
      async createOfflineClaimWithCredit(
        input: Parameters<typeof baseTradeRepo.createOfflineClaimWithCredit>[0],
      ) {
        if (!paused && input.cityGuard?.expectedSyncSeq === 1) {
          paused = true;
          await deviceAGate;
          const res = await baseTradeRepo.createOfflineClaimWithCredit(input);
          expect(res.status).toBe('stale');
          return res;
        }
        return baseTradeRepo.createOfflineClaimWithCredit(input);
      },
    };

    const appA = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('devA'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: createMemoryCityRepository(server.database),
      tradeRepository: wrappedTradeRepo,
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
    });

    const player = mustGet(server.database.players.get(a.playerId), 'player');
    const deviceAPromise = appA.city.syncCity({
      player,
      request: makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-dev-a',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });

    await new Promise((r) => setTimeout(r, 10));
    expect(mustGet(server.database.cities.get(a.cityId), 'city').sync_seq).toBe(1);
    expect(
      mustGet(server.database.cities.get(a.cityId), 'city').last_batch_result?.postCommitDone,
    ).toBe(false);

    const resumeB = await server.call(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        forceTakeover: true,
      },
      'openid-path-b',
    );
    expect(resumeB.ok).toBe(true);
    const sessionB = resumeB.ok ? sessionResumeResultSchema.parse(resumeB.data).sessionId : '';
    expect(mustGet(server.database.cities.get(a.cityId), 'city').sync_seq).toBe(1);
    expect(server.database.offlineClaims.size).toBe(1);

    nowMs += 60_000;
    const syncB = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: sessionB,
        batchId: 'batch-dev-b',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-path-b',
    );
    expect(syncB.ok).toBe(true);
    const cityAfterB = mustGet(server.database.cities.get(a.cityId), 'city');
    expect(cityAfterB.sync_seq).toBe(2);
    expect(cityAfterB.last_batch_result?.postCommitDone).toBe(true);

    releaseDeviceA();
    await deviceAPromise;
    expect(mustGet(server.database.cities.get(a.cityId), 'city').sync_seq).toBe(2);
    expect(server.database.offlineClaims.size).toBe(1);
    expect(server.database.credits.size).toBe(3);
    expect(mustGet(server.database.cityInboxes.get(a.cityId), 'inbox').toll_pending).toBe(0);
  });

  it('同会话盖章条件冲突：删临时已核文件并自动重试一次成功；两次均冲突返回 SYNC_CONFLICT', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-retry', '青原城');
    const player = server.database.players.get(a.playerId);
    if (!player) throw new Error('missing player');

    const baseCityRepo = createMemoryCityRepository(server.database);
    let failRemaining = 1;
    const flakyRepo = {
      ...baseCityRepo,
      async stampCitySync(input: Parameters<typeof baseCityRepo.stampCitySync>[0]) {
        if (failRemaining > 0) {
          failRemaining -= 1;
          return false;
        }
        return baseCityRepo.stampCitySync(input);
      },
    };

    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('retry'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: flakyRepo,
      tradeRepository: createMemoryTradeRepository(server.database),
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
      conflictRetryDelayMs: 1,
    });

    // 1. 冲突 1 次后自动重试成功
    nowMs += 120_000;
    const res1 = await app.city.syncCity({
      player,
      request: makeSyncReq({
        cityId: a.cityId,
        sessionId: a.sessionId,
        batchId: 'batch-retry-ok',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
    });
    expect(res1.syncSeq).toBe(1);

    // 2. 连续冲突 2 次 -> 删除临时文件并抛 SYNC_CONFLICT
    failRemaining = 2;
    nowMs += 120_000;
    await expect(
      app.city.syncCity({
        player,
        request: makeSyncReq({
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-retry-fail',
          syncSeq: 1,
          clientSentAt: nowMs,
        }),
      }),
    ).rejects.toMatchObject({ code: 'SYNC_CONFLICT' });
    const seq2Files = Array.from(server.database.verifiedFiles.keys()).filter((k) =>
      k.startsWith(`verified/${a.cityId}/2`),
    );
    expect(seq2Files).toHaveLength(0);
    expect(server.database.cities.get(a.cityId)?.sync_seq).toBe(1);
  });

  it('盖章后中断补做：模拟中断后下次 enter 与 city.sync 幂等补建 offline_claim、credit、border_pair 与 city_end', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-rec-a', '东岭城');
    const b = await createPlayerCity(server, 'openid-rec-b', '西岭城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    const recBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const recCell = recBorder.cell;
    const recChanges = buildConnectedBorderChanges({
      edge: recBorder.ourEdge,
      cell: recCell,
      kind: 'highway',
      nowMs,
      idBase: 5200,
    });
    const recState = createEmptyVerifiedState(CONFIG_VERSION);
    recState.syncSeq = 1;
    recState.roads = [...recChanges.roadsUpsert];
    recState.objects = [...recChanges.objectsUpsert];
    const recFileId = `verified/${a.cityId}/1_rec_seed.ctvf.gz`;
    server.database.verifiedFiles.set(recFileId, encodeVerifiedState(recState));
    cityA.level = 7;
    cityA.verified_file = recFileId;
    cityA.sync_seq = 1;
    cityA.last_sync_at = nowMs - 120_000;
    cityA.last_batch_id = 'batch-crashed';
    cityA.last_batch_result = {
      syncSeq: 1,
      adjustDelta: 0,
      gameDate: 2,
      offlineClaimDraft: {
        id: `${a.cityId}_${String(nowMs - 3_600_000)}`,
        city_id: a.cityId,
        from_time: nowMs - 3_600_000,
        to_time: nowMs - 120_000,
        cap_hours: 480,
        extra_hours: 240,
        tax_rate_by_class: cityA.tax_by_class,
        tax_by_class: { residential: 2_000, commercial: 0, industrial: 0, agricultural: 0 },
        maintenance: 100,
        tolls_shown: 0,
        total_tax: 2_000,
        game_date: 2,
      },
      cityEndReason: null,
      immediateOps: [
        {
          opId: 'op-rec-1',
          type: 'build_border',
          pairId,
          kind: 'highway',
          side: a.slotId < b.slotId ? 'a' : 'b',
          cell: recCell,
          status: 'accepted',
        },
      ],
      postCommitDone: false,
    };

    const enterRes = await server.call(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      'openid-rec-a',
    );
    expect(enterRes.ok).toBe(true);
    const newSessionId = enterRes.ok
      ? (enterResultSchema.parse(enterRes.data).sessionId ?? '')
      : '';
    expect(server.database.offlineClaims.size).toBe(1);
    expect(server.database.credits.size).toBe(3);
    expect(server.database.borderPairs.get(pairId)?.ports.highway?.cell).toBe(recCell);
    expect(server.database.cities.get(a.cityId)?.last_batch_result?.postCommitDone).toBe(false);

    const syncRes = await server.call(
      makeSyncReq({
        cityId: a.cityId,
        sessionId: newSessionId,
        batchId: 'batch-after-recovery',
        syncSeq: 1,
        clientSentAt: nowMs,
      }),
      'openid-rec-a',
    );
    expect(syncRes.ok).toBe(true);
    expect(server.database.offlineClaims.size).toBe(1);
    expect(server.database.credits.size).toBe(3);
    expect(server.database.cities.get(a.cityId)?.last_batch_result?.postCommitDone).toBe(true);

    // 模拟盖章后中断触发的 city_end 恢复：先验证守卫拒绝不误入队，再验证 bankrupt 恢复先转 ending 后入队
    const verifyEndRecovery = async (
      reason: 'border_deadline' | 'bankrupt',
      expectEnded: boolean,
    ) => {
      const fresh = server.database.cities.get(a.cityId);
      if (!fresh) throw new Error('missing freshCityA');
      fresh.last_batch_result = {
        syncSeq: fresh.sync_seq,
        adjustDelta: 0,
        gameDate: 2,
        offlineClaimDraft: null,
        cityEndReason: reason,
        ...(reason === 'border_deadline'
          ? {
              expiredBorderPort: {
                pairId,
                kind: 'highway' as const,
                side: a.slotId < b.slotId ? ('a' as const) : ('b' as const),
              },
            }
          : {}),
        immediateOps: [],
        postCommitDone: false,
      };
      const res = await server.call(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        'openid-rec-a',
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(enterResultSchema.parse(res.data).state).toBe(
          expectEnded ? 'city_ended' : 'active_city',
        );
      }
      expect(server.database.cities.get(a.cityId)?.status).toBe(expectEnded ? 'ending' : 'active');
      expect(server.database.jobs.has(`city_end_${a.cityId}`)).toBe(expectEnded);
    };

    await verifyEndRecovery('border_deadline', false);
    await verifyEndRecovery('bankrupt', true);
  });

  it('border_pair + 对方 ports_version+1 + 线头信 + running_port 同事务，且位置换主人后旧主人查不到、新主人原地覆写收到新未读信', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-owner-a', '北关城');
    const b = await createPlayerCity(server, 'openid-owner-b', '南关城');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const bSide: 'a' | 'b' = a.slotId < b.slotId ? 'b' : 'a';
    const mailId = makeLineHeadMailId(pairId, bSide, 'highway');

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const cityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    cityA.last_sync_at = nowMs - 60_000;
    cityA.level = 7;
    const borderInfo = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const cell1 = borderInfo.cell;

    const sync1 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-border-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges(
            buildConnectedBorderChanges({
              edge: borderInfo.ourEdge,
              cell: cell1,
              kind: 'highway',
              nowMs,
            }),
          ),
          immediateOps: [
            {
              opId: 'op-hw-b1',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: cell1,
            },
          ],
        },
      ),
      'openid-owner-a',
    );
    expect(sync1.ok).toBe(true);

    expect(server.database.cityInboxes.get(b.cityId)?.ports_version).toBe(1);
    expect(server.database.cityInboxes.get(b.cityId)?.mail_version).toBe(1);
    expect(server.database.cities.get(b.cityId)?.running_port).toEqual({
      pairId,
      kind: 'highway',
      side: bSide,
    });
    const mailForB = mustGet(server.database.mails.get(mailId), 'mailForB');
    expect(mailForB).toMatchObject({
      id: mailId,
      player_id: b.playerId,
      city_id: b.cityId,
      kind: 'border_stub',
      read_at: null,
      resolved_at: null,
    });
    mailForB.read_at = nowMs + 1_000;

    nowMs += 60_000;
    expect(await server.beginCityEnd(b.cityId, 'border_deadline')).toBe(true);
    expect(server.database.cities.get(b.cityId)?.status).toBe('ending');
    expect(server.database.cities.get(b.cityId)?.sync_seq).toBe(1);
    expect(server.database.citySummaries.get(b.cityId)?.ended).toBe(true);
    await server.app.city.runCityEnd(b.cityId, 'border_deadline');
    expect(
      Array.from(server.database.mails.values()).filter((m) => m.player_id === b.playerId),
    ).toHaveLength(0);
    expect(server.database.mails.get(mailId)?.resolved_at).toBe(nowMs);

    const endedSync = await server.call(
      makeSyncReq({
        cityId: b.cityId,
        sessionId: b.sessionId,
        batchId: 'batch-b-after-end',
        syncSeq: 0,
        clientSentAt: nowMs,
      }),
      'openid-owner-b',
    );
    expect(endedSync).toMatchObject({ ok: false, code: 'CITY_ENDED' });

    const slotB = mustGet(server.database.slots.get(b.slotId), 'slotB');
    slotB.free = true;
    slotB.city_id = null;
    const c = await createPlayerCity(server, 'openid-owner-c', '新南关城');
    expect(c.slotId).toBe(b.slotId);
    await server.runTick({ budgetMs: 2_000, openRegionBatchSize: 1 });

    nowMs += 60_000;
    const demolishRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-demolish-1',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [{ opId: 'op-demo-1', type: 'demolish_border', pairId, kind: 'highway' }],
        },
      ),
      'openid-owner-a',
    );
    expect(demolishRes.ok).toBe(true);

    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 5) * 86_400_000;
    cityA.last_sync_at = nowMs - 60_000;
    const sync2 = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-border-2',
          syncSeq: 2,
          clientSentAt: nowMs,
        },
        {
          immediateOps: [
            {
              opId: 'op-hw-c1',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: cell1,
            },
          ],
        },
      ),
      'openid-owner-a',
    );
    expect(sync2.ok).toBe(true);

    expect(server.database.mails.get(mailId)).toMatchObject({
      id: mailId,
      player_id: c.playerId,
      city_id: c.cityId,
      read_at: null,
      resolved_at: null,
      expires_at: null,
      created_at: nowMs,
    });
    expect(server.database.cityInboxes.get(c.cityId)?.mail_version).toBeGreaterThanOrEqual(1);
    expect(
      Array.from(server.database.mails.values()).filter((m) => m.player_id === b.playerId),
    ).toHaveLength(0);
  });

  it('并发修到边界被对方抢先：重跑检查失败后同事务记 cancelled_construction、本城 ports_version+1 并返回 TAKEN_BY_NEIGHBOR', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-race-a', '东港市');
    const b = await createPlayerCity(server, 'openid-race-b', '西港市');
    const pairId = makeOrderedPairId(a.slotId, b.slotId);
    const aSide: 'a' | 'b' = a.slotId < b.slotId ? 'a' : 'b';
    nowMs += (BALANCE_CONFIG_V1.time.newCityProtectionDays + 1) * 86_400_000;
    const raceCityA = mustGet(server.database.cities.get(a.cityId), 'cityA');
    raceCityA.last_sync_at = nowMs - 60_000;
    raceCityA.level = 7;

    const baseCityRepo = createMemoryCityRepository(server.database);
    const racedCityRepo = {
      ...baseCityRepo,
      async stampCitySync(input: Parameters<typeof baseCityRepo.stampCitySync>[0]) {
        const ok = await baseCityRepo.stampCitySync(input);
        if (ok) {
          server.database.borderPairs.set(
            pairId,
            createRacedNeighborPair({
              pairId,
              slotA: a.slotId,
              slotB: b.slotId,
              cityAId: a.cityId,
              cityBId: b.cityId,
              aSide,
            }),
          );
        }
        return ok;
      },
    };

    const app = createGameApp({
      now: () => nowMs,
      generateId: createMemoryIdGenerator('race'),
      hashOpenid: memoryHashOpenid,
      moderator: createMemoryContentModerator(),
      identityRepository: createMemoryIdentityRepository(server.database),
      terrainStorage: createMemoryTerrainStorage(server.database),
      verifiedStorage: createMemoryVerifiedStorage(server.database),
      worldRepository: createMemoryWorldRepository(server.database),
      cityRepository: racedCityRepo,
      tradeRepository: createMemoryTradeRepository(server.database),
      jobRepository: createMemoryJobQueueRepository(server.database),
      switchRepository: createMemoryOpsSwitchRepository(server.database),
    });

    const raceBorder = findDryBuildableBorderCell(server, a.slotId, b.slotId);
    const raceCell = raceBorder.cell;
    const playerA = mustGet(server.database.players.get(a.playerId), 'playerA');
    const res = await app.city.syncCity({
      player: playerA,
      request: makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-race-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          changes: emptyChanges({
            ...buildConnectedBorderChanges({
              edge: raceBorder.ourEdge,
              cell: raceCell,
              kind: 'highway',
              nowMs,
            }),
            constructionsUpsert: [
              {
                id: 777,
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
              opId: 'op-race-hw',
              type: 'build_border',
              pairId,
              kind: 'highway',
              cell: raceCell,
              constructionId: 777,
            },
          ],
        },
      ),
    });

    expect(res.immediateOpResults).toEqual([
      {
        opId: 'op-race-hw',
        type: 'build_border',
        pairId,
        kind: 'highway',
        status: 'cancelled',
        reasonCode: 'TAKEN_BY_NEIGHBOR',
      },
    ]);
    const pair = mustGet(server.database.borderPairs.get(pairId), 'pair');
    const port = mustGet(pair.ports.highway, 'highway');
    const ourPortSide = aSide === 'a' ? port.side_a : port.side_b;
    expect(ourPortSide.cancelled_construction).toBe(777);
    expect(server.database.cityInboxes.get(a.cityId)?.ports_version).toBe(1);
    expect(server.database.cities.get(a.cityId)?.last_batch_result?.immediateOps[0]).toMatchObject({
      status: 'cancelled',
      reasonCode: 'TAKEN_BY_NEIGHBOR',
    });
  });

  it('截断调整量资金守恒、sync_audit 累计、重建基线（saveHash 匹配通过 / 不匹配拒斥）与 credit.list', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const a = await createPlayerCity(server, 'openid-clip', '核验市');

    // 1. 虚报资金增量 + 虚报税收 -> 服务端截断返回负 adjustDelta 并记录 sync_audit
    nowMs += 120_000;
    const encodedSave = encodeCitySave(
      createInitialCitySave({ saveSeq: 1, money: 3_500_000, creditsApplied: 1, simTime: 0 }),
    );
    const saveFile = `saves/${a.cityId}/full.ctsv.gz`;
    server.database.verifiedFiles.set(saveFile, encodedSave.bytes);
    const saveHash = encodedSave.saveHash;
    const clippedRes = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-clip-1',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          moneyDelta: 99_999_999,
          taxReportedByClass: {
            residential: 5_000_000,
            commercial: 0,
            industrial: 0,
            agricultural: 0,
          },
          saveHeader: {
            saveSeq: 1,
            saveFile,
            saveHash,
            saveMoney: 3_500_000,
            schemaVersion: 1,
            configVersion: CONFIG_VERSION,
          },
        },
      ),
      'openid-clip',
    );
    expect(clippedRes.ok).toBe(true);
    if (!clippedRes.ok) return;
    const clipData = citySyncResultSchema.parse(clippedRes.data);
    expect(clipData.adjustDelta).toBeLessThan(0);
    // 资金守恒：opening credit (3_500_000) 单独累加到 city.money；本地无建筑税上限为 0，moneyDelta + adjustDelta === 0
    expect(99_999_999 + clipData.adjustDelta).toBe(0);
    expect(server.database.cities.get(a.cityId)?.money).toBe(BALANCE_CONFIG_V1.money.startingMoney);
    expect(clipData.cityInbox.adjustFlag).toBe(true);

    const audit = server.database.syncAudits.get(`${a.cityId}_0`);
    expect(audit).toMatchObject({ checks: 1, clips: 1 });
    expect(audit?.clipped_money).toBe(-clipData.adjustDelta);

    // 2. 重建基线：错误 saveHash -> BAD_REQUEST
    nowMs += 60_000;
    const badRebuild = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rebuild-bad',
          syncSeq: 1,
          clientSentAt: nowMs,
        },
        {
          baselineRebuild: {
            saveHash: 'b'.repeat(64),
            fullChanges: emptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-clip',
    );
    expect(badRebuild).toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    // 3. 重建基线：匹配 saveHash -> 成功重置已核数据并推进 syncSeq
    const okRebuild = await server.call(
      makeSyncReq(
        {
          cityId: a.cityId,
          sessionId: a.sessionId,
          batchId: 'batch-rebuild-ok',
          syncSeq: 0,
          clientSentAt: nowMs,
        },
        {
          baselineRebuild: {
            saveHash,
            fullChanges: emptyChanges(),
            creditsApplied: 1,
          },
        },
      ),
      'openid-clip',
    );
    expect(okRebuild.ok).toBe(true);
    if (!okRebuild.ok) return;
    expect(citySyncResultSchema.parse(okRebuild.data).syncSeq).toBe(2);
    expect(server.database.cities.get(a.cityId)?.money).toBe(3_500_000);

    // 4. credit.list 拉取入账记录
    const creditsRes = await server.call(
      {
        action: 'credit.list',
        protocolVersion: PROTOCOL_VERSION,
        cityId: a.cityId,
        afterSeq: 0,
      },
      'openid-clip',
    );
    expect(creditsRes.ok).toBe(true);
    if (!creditsRes.ok) return;
    const creditsData = creditListResultSchema.parse(creditsRes.data);
    expect(creditsData.credits).toHaveLength(1);
    expect(creditsData.latestSeq).toBe(1);
  });
});

describe('city.sync 分区与楼宇按需加载地形缓存（#31）', () => {
  function makeHouse(id: number, anchorX: number): SyncBuilding {
    return {
      id,
      type: 'residential',
      anchorX,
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
      residentsByEdu: [0, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'constructing',
      statusSince: 1_700_000_000_000,
    };
  }

  it('仅含 zonePatches 或 buildingsUpsert 的同步读取地形并命中 LRU 缓存，空变更不读取', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs });
    const created = await createPlayerCity(server, 'openid-zone-cache', '分区城');
    const db = server.database;
    const player = mustGet(db.players.get(created.playerId), 'player');
    const terrainStorage = createMemoryTerrainStorage(db);
    const getTerrainSpy = vi.spyOn(terrainStorage, 'getTerrainFile');
    const app = buildCustomApp({ db, now: () => nowMs, terrainStorage });

    let syncSeq = 0;
    const sync = async (batchId: string, changes: SyncChanges, target: GameApp = app) => {
      nowMs += 30_000;
      const result = await target.city.syncCity({
        player,
        request: makeSyncReq(
          {
            cityId: created.cityId,
            sessionId: created.sessionId,
            batchId,
            syncSeq,
            clientSentAt: nowMs,
          },
          { changes },
        ),
      });
      syncSeq = result.syncSeq;
    };

    await sync('b-empty', emptyChanges());
    expect(getTerrainSpy).toHaveBeenCalledTimes(0);

    await sync(
      'b-zone',
      emptyChanges({
        zonePatches: [{ start: 10 * 256 + 10, count: 4, zone: 'residential', densityCap: 'low' }],
      }),
    );
    expect(getTerrainSpy).toHaveBeenCalledTimes(1);

    await sync('b-building', emptyChanges({ buildingsUpsert: [makeHouse(1, 10)] }));
    expect(getTerrainSpy).toHaveBeenCalledTimes(1);

    const coldStorage = createMemoryTerrainStorage(db);
    const coldReadSpy = vi.spyOn(coldStorage, 'getTerrainFile');
    const coldApp = buildCustomApp({ db, now: () => nowMs, terrainStorage: coldStorage });
    await sync('b-cold', emptyChanges({ buildingsUpsert: [makeHouse(2, 12)] }), coldApp);
    expect(coldReadSpy).toHaveBeenCalledTimes(1);

    const summary = mustGet(db.citySummaries.get(created.cityId), 'summary');
    expect(summary.export_supply).toEqual({});
    expect(summary.verified_supply).toEqual({});
  });
});
