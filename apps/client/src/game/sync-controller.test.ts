import type {
  CitySyncResult,
  PendingCredit,
  SyncBuilding,
  SyncRoadSegment,
} from '@city-link/protocol';
import { createMemoryServer } from '@city-link/server/memory';
import {
  BALANCE_CONFIG_V1,
  CONFIG_VERSION,
  createEmptyVerifiedState,
  createInitialCitySave,
  encodeCitySave,
  estimateChangesBuildCostFloor,
  SIM_MAP_SIZE,
  TERRAIN_SURFACE,
  tileIndexOf,
  upsertBuilding,
  verifySyncBatch,
} from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { buildSyncQueueStorageKey } from '../net/sync-queue';
import { createGameClient, GameClientError, type SyncCityInput } from '../net/game-client';
import { createBuildController } from './build-controller';
import { createCitySimSession } from './city-sim-bridge';
import type { SaveBinaryStorage, SaveCloudStorage, SaveKvStorage } from './save-manager';
import { createStartFlow } from './start-flow';
import { createSyncController } from './sync-controller';

function createTestKv(): SaveKvStorage {
  const map = new Map<string, string>();
  return {
    get: (k) => map.get(k) ?? null,
    set: (k, v) => {
      map.set(k, v);
    },
    remove: (k) => {
      map.delete(k);
    },
  };
}

function createTestBinary(): SaveBinaryStorage {
  const map = new Map<string, Uint8Array>();
  return {
    readLocalBytes: (k) => map.get(k)?.slice() ?? null,
    writeLocalBytes: (k, bytes) => {
      map.set(k, bytes.slice());
    },
    removeLocalBytes: (k) => {
      map.delete(k);
    },
  };
}

function createTestCloud(): SaveCloudStorage & { files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    uploadCloudFile: vi.fn((cloudPath: string, bytes: Uint8Array) => {
      files.set(cloudPath, bytes.slice());
      return Promise.resolve(`cloud://${cloudPath}`);
    }),
    downloadCloudFile: vi.fn((fileIdOrPath: string) => {
      const key = fileIdOrPath.replace(/^cloud:\/\//, '');
      const hit = files.get(key);
      if (!hit) return Promise.reject(new Error(`missing ${fileIdOrPath}`));
      return Promise.resolve(hit.slice());
    }),
  };
}

function makeSyncResult(overrides: Partial<CitySyncResult> = {}): CitySyncResult {
  return {
    serverTime: 1_700_000_120_000,
    syncSeq: 1,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: { creditSeq: 1, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 1,
    immediateOpResults: [],
    syncIntervalSec: 120,
    ...overrides,
  };
}

describe('SyncController 城市同步主控器', () => {
  it('按默认 120s 周期同步并随服务端 syncIntervalSec 动态调整，退后台立即上传并同步', async () => {
    const scheduled: { delay: number; fn: () => void }[] = [];
    const cloud = createTestCloud();
    let nowMs = 1_700_000_000_000;

    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(makeSyncResult({ syncSeq: 1, syncIntervalSec: 60 }))
      .mockResolvedValueOnce(makeSyncResult({ syncSeq: 2, syncIntervalSec: 60 }));

    const controller = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage: cloud,
      now: () => nowMs,
      scheduleTimeout: (fn, delay) => {
        const entry = { delay, fn };
        scheduled.push(entry);
        return entry;
      },
      cancelTimeout: vi.fn(),
    });

    controller.start();
    expect(scheduled[0]?.delay).toBe(120_000);

    // 触发第一次周期同步，响应下发 syncIntervalSec = 60。
    scheduled[0]?.fn();
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(1);
    });
    await vi.waitFor(() => {
      expect(scheduled[scheduled.length - 1]?.delay).toBe(60_000);
    });
    expect(controller.getStatus().syncIntervalSec).toBe(60);

    // 标脏后退后台：先上传完整存档，再立即同步且附带 saveHeader。
    nowMs += 30_000;
    controller.saveManager.markDirty();
    await controller.onHide();

    expect(cloud.uploadCloudFile).toHaveBeenCalledTimes(1);
    expect(syncCity).toHaveBeenCalledTimes(2);
    const secondCall = syncCity.mock.calls[1]?.[0] as SyncCityInput;
    expect(secondCall.saveHeader?.saveFile).toBe('cloud://saves/p1_1/full.ctsv.gz');
    expect(controller.saveManager.getPendingSaveHeader()).toBeNull();
    controller.dispose();
  });

  it('按 seq 升序去重计入 newCredits，并与 adjustDelta 一起在 1.2 秒内静默平滑展示', async () => {
    const nowMs = 10_000;
    const credits: PendingCredit[] = [
      {
        id: 'toll:p1_1_3',
        seq: 3,
        source: 'toll',
        sourceId: 'p1_1_3',
        amount: 30_000,
        gameDate: 2,
        createdAt: 10_000,
      },
      {
        id: 'opening:p1_1',
        seq: 1,
        source: 'opening',
        sourceId: 'p1_1',
        amount: 3_500_000,
        gameDate: 0,
        createdAt: 1_000,
      },
      {
        id: 'offline:p1_1_2',
        seq: 2,
        source: 'offline',
        sourceId: 'p1_1_2',
        amount: 90_000,
        gameDate: 1,
        createdAt: 5_000,
      },
    ];

    const syncCity = vi
      .fn()
      .mockResolvedValueOnce(
        makeSyncResult({ syncSeq: 1, newCredits: credits, adjustDelta: -60_000 }),
      )
      .mockResolvedValueOnce(makeSyncResult({ syncSeq: 2 }));

    const controller = createSyncController({
      cityId: 'p1_1',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      now: () => nowMs,
    });

    await controller.syncNow();
    // 跳过 seq=1，累加 seq=2 (90_000) + seq=3 (30_000) + adjustDelta (-60_000) = +60_000。
    expect(controller.getStatus().creditsApplied).toBe(3);
    expect(controller.getStatus().money).toBe(3_560_000);
    expect(controller.getStatus().displayMoney).toBe(3_500_000);

    // 600ms 过渡中点，1200ms 精确收敛。
    expect(controller.tick(10_600)).toBe(3_530_000);
    expect(controller.getStatus().displayMoney).toBe(3_530_000);
    expect(controller.tick(11_200)).toBe(3_560_000);
    expect(controller.getStatus().displayMoney).toBe(3_560_000);

    // 下次同步上报最新 creditsApplied = 3。
    await controller.syncNow();
    expect(syncCity).toHaveBeenNthCalledWith(2, expect.objectContaining({ creditsApplied: 3 }));
    controller.dispose();
  });

  it('saveSeq < syncSeq 时从云端下载完整存档、对齐资金与未计入 credit 并提交 baselineRebuild', async () => {
    const cloud = createTestCloud();
    const save = createInitialCitySave({
      saveSeq: 2,
      money: 2_800_000,
      creditsApplied: 2,
    });
    save.zonePatches.push({ start: 0, count: 10, zone: 'residential', densityCap: 'low' });
    const encoded = encodeCitySave(save);
    cloud.files.set('saves/p1_9/full.ctsv.gz', encoded.bytes);

    const listCredits = vi.fn(() =>
      Promise.resolve({
        serverTime: 1_700_000_200_000,
        credits: [
          {
            id: 'toll:3',
            seq: 3,
            source: 'toll' as const,
            sourceId: 't3',
            amount: 150_000,
            gameDate: 3,
            createdAt: 1_700_000_100_000,
          },
        ],
        latestSeq: 3,
      }),
    );
    const syncCity = vi.fn<(input: SyncCityInput) => Promise<CitySyncResult>>(() =>
      Promise.resolve(makeSyncResult({ syncSeq: 6 })),
    );
    const onBaselineLoaded = vi.fn();

    const controller = createSyncController({
      cityId: 'p1_9',
      sessionId: 'sess-9',
      syncSeq: 5,
      saveSeq: 2,
      saveFile: 'cloud://saves/p1_9/full.ctsv.gz',
      saveMoney: 2_800_000,
      needsBaselineRebuild: true,
      money: 0,
      creditsApplied: 0,
      client: { syncCity, listCredits },
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage: cloud,
      onBaselineLoaded,
    });

    const ok = await controller.rebuildBaseline();
    expect(ok).toBe(true);
    expect(onBaselineLoaded).toHaveBeenCalledTimes(1);
    expect(listCredits).toHaveBeenCalledWith({ cityId: 'p1_9', afterSeq: 2 });

    // 资金对齐服务端 saveMoney (2_800_000) + 未计入 credit (150_000) = 2_950_000。
    expect(controller.getStatus().money).toBe(2_950_000);
    expect(controller.getStatus().displayMoney).toBe(2_950_000);
    expect(controller.getStatus().creditsApplied).toBe(3);
    expect(controller.getStatus().syncSeq).toBe(6);

    const callArg = syncCity.mock.calls[0]?.[0];
    expect(callArg?.creditsApplied).toBe(3);
    expect(callArg?.baselineRebuild?.saveHash).toBe(encoded.saveHash);
    expect(callArg?.baselineRebuild?.creditsApplied).toBe(2);
    expect(callArg?.baselineRebuild?.fullChanges.zonePatches).toHaveLength(1);
    controller.dispose();
  });

  it('断网本地生效并入队，维护态保留队列并暴露 maintenanceUntil，前台唤醒自动补传', async () => {
    const syncCity = vi
      .fn()
      .mockRejectedValueOnce(
        new GameClientError({
          kind: 'server',
          code: 'MAINTENANCE',
          maintenanceUntil: '16:30',
          requestId: 'm1',
          message: 'MAINTENANCE (m1)',
        }),
      )
      .mockResolvedValueOnce(makeSyncResult({ syncSeq: 1 }));

    const controller = createSyncController({
      cityId: 'p1_4',
      sessionId: 'sess-4',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    controller.enqueueLocalChanges({ moneyDelta: -25_000, expenseReported: 25_000 });
    expect(controller.getStatus().money).toBe(3_475_000);
    expect(controller.getStatus().pendingBatchCount).toBe(1);

    await controller.syncNow();
    expect(controller.getStatus()).toMatchObject({
      connectionStatus: 'maintenance',
      maintenanceUntil: '16:30',
      pendingBatchCount: 1,
      lastErrorCode: 'MAINTENANCE',
    });

    // 前台恢复立即重置退避并补传成功。
    await controller.onShow();
    expect(controller.getStatus()).toMatchObject({
      connectionStatus: 'online',
      pendingBatchCount: 0,
      syncSeq: 1,
    });
    expect(controller.getStatus().maintenanceUntil).toBeUndefined();
    controller.dispose();
  });

  it('处理 CLIENT_OUTDATED / CONFIG_OUTDATED 强制更新与兼容新版本小卡的稍后关闭', async () => {
    const onFatalError = vi.fn();
    const controller = createSyncController({
      cityId: 'p1_5',
      sessionId: 'sess-5',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: {
        syncCity: vi.fn(() =>
          Promise.reject(
            new GameClientError({
              kind: 'server',
              code: 'CLIENT_OUTDATED',
              requestId: 'u1',
              message: 'CLIENT_OUTDATED (u1)',
            }),
          ),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: createTestKv(),
      onFatalError,
    });

    controller.notifyAppUpdateReady();
    expect(controller.getStatus()).toMatchObject({
      updatePrompt: 'optional',
      updateReason: 'app_update',
    });

    controller.dismissOptionalUpdate();
    expect(controller.getStatus().updatePrompt).toBe('none');

    await controller.syncNow();
    expect(controller.getStatus()).toMatchObject({
      updatePrompt: 'required',
      updateReason: 'client_outdated',
      lastErrorCode: 'CLIENT_OUTDATED',
    });
    expect(onFatalError).toHaveBeenCalledTimes(1);

    // 强制更新态不可通过 dismissOptionalUpdate 关闭。
    controller.dismissOptionalUpdate();
    expect(controller.getStatus().updatePrompt).toBe('required');
    controller.dispose();
  });

  it('超过 256 KB 分批拆包注入真实成本估算器，与服务端 verifySyncBatch 逐批闭环零双扣', async () => {
    const roads: SyncRoadSegment[] = Array.from({ length: 4 }, (_, i) => ({
      id: i + 1,
      grade: 'two_lane',
      elevated: false,
      tiles: [i * 10 + 1, i * 10 + 2, i * 10 + 3],
      length: 3,
    }));
    const buildings: SyncBuilding[] = Array.from({ length: 1_500 }, (_, i) => ({
      id: i + 1,
      type: 'residential',
      anchorX: (i * 2) % 250,
      anchorY: Math.floor((i * 2) / 250) * 2,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'res_apartment_standard_block',
      variant: i % 4,
      styleSeed: i + 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: 1_700_000_000_000,
    }));
    const totalBuildCost = estimateChangesBuildCostFloor({
      zonePatches: [],
      buildingsUpsert: buildings,
      buildingsRemove: [],
      roadsUpsert: roads,
      roadsRemove: [],
      railsUpsert: [],
      railsRemove: [],
      objectsUpsert: [],
      objectsRemove: [],
      constructionsUpsert: [],
      constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
      clearedForestTiles: 0,
      opLogCount: 1,
      opLogDigest: 'd1',
    });

    const sentInputs: SyncCityInput[] = [];
    let verifiedState = createEmptyVerifiedState(1);
    let serverMoney = 3_500_000;
    let syncSeq = 0;

    const syncCity = vi.fn((input: SyncCityInput) => {
      sentInputs.push(input);
      const res = verifySyncBatch({
        verifiedState,
        cityMeta: {
          level: 1,
          xp: 0,
          money: serverMoney,
          creditsApplied: 1,
          lastSyncAt: 1_700_000_000_000,
          taxByClass: {
            residential: 'normal',
            commercial: 'normal',
            industrial: 'normal',
            agricultural: 'normal',
          },
          budgetByService: {
            police: 'normal',
            fire: 'normal',
            hospital: 'normal',
            school: 'normal',
          },
          verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
          verifiedHoursMilli: 0,
          isBot: false,
        },
        request: {
          action: 'city.sync',
          protocolVersion: 1,
          ...input,
        },
        serverNow: 1_700_000_120_000,
        newlyAppliedCredits: [],
      });
      expect(res.adjustDelta).toBe(0);
      verifiedState = res.nextVerifiedState;
      serverMoney += input.moneyDelta + res.adjustDelta;
      syncSeq += 1;
      return Promise.resolve(makeSyncResult({ syncSeq, adjustDelta: res.adjustDelta }));
    });

    const controller = createSyncController({
      cityId: 'p1_split',
      sessionId: 'sess-split',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
    });

    const parts = controller.enqueueLocalChanges({
      moneyDelta: -totalBuildCost,
      expenseReported: totalBuildCost,
      changes: { roadsUpsert: roads, buildingsUpsert: buildings },
    });
    expect(parts.length).toBeGreaterThan(1);

    await controller.syncNow();
    expect(sentInputs.length).toBe(parts.length);
    expect(serverMoney).toBe(3_500_000 - totalBuildCost);
    expect(controller.getStatus().money).toBe(3_500_000 - totalBuildCost);
    controller.dispose();
  });

  it('runBaselineRebuild 失败不抛未捕获拒绝并路由错误，stop/dispose 后中止在途重建并取消重试定时', async () => {
    let rejectDownload: (err: Error) => void = () => undefined;
    const cloud: SaveCloudStorage = {
      uploadCloudFile: vi.fn(() => Promise.reject(new Error('upload failed'))),
      downloadCloudFile: vi.fn(
        () =>
          new Promise<Uint8Array>((_resolve, reject) => {
            rejectDownload = reject;
          }),
      ),
    };
    const cancelled: unknown[] = [];
    const onFatalError = vi.fn();

    const controller = createSyncController({
      cityId: 'p1_err',
      sessionId: 'sess-err',
      syncSeq: 5,
      saveSeq: 2,
      needsBaselineRebuild: true,
      money: 3_500_000,
      creditsApplied: 1,
      client: {
        syncCity: vi.fn(() =>
          Promise.reject(new GameClientError({ kind: 'network', message: 'net err' })),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: createTestKv(),
      cloudStorage: cloud,
      scheduleTimeout: (_fn, delay) => ({ delay }),
      cancelTimeout: (h) => {
        cancelled.push(h);
      },
      onFatalError,
    });

    const rebuildPromise = controller.rebuildBaseline();
    rejectDownload(new Error('cloud 503'));
    await expect(rebuildPromise).resolves.toBe(false);
    expect(controller.getStatus().connectionStatus).toBe('offline');

    // 不可重试错误经 handleFatalSyncError 路由。
    (cloud.downloadCloudFile as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'CLIENT_OUTDATED',
        requestId: 'rb-outdated',
        message: 'CLIENT_OUTDATED',
      }),
    );
    await expect(controller.rebuildBaseline()).resolves.toBe(false);
    expect(controller.getStatus().updatePrompt).toBe('required');
    expect(onFatalError).toHaveBeenCalledTimes(1);

    // stop() 与 setUpdateRequired() 停掉挂起的退避重试。
    const c2 = createSyncController({
      cityId: 'p1_stop',
      sessionId: 'sess-stop',
      syncSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: {
        syncCity: vi.fn(() =>
          Promise.reject(new GameClientError({ kind: 'network', message: 'offline' })),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: createTestKv(),
      scheduleTimeout: (_fn, delay) => ({ delay }),
      cancelTimeout: (h) => {
        cancelled.push(h);
      },
    });
    c2.enqueueLocalChanges({ moneyDelta: -1_000, expenseReported: 1_000 });
    await c2.syncNow();
    const cancelCountBeforeStop = cancelled.length;
    c2.stop();
    expect(cancelled.length).toBeGreaterThan(cancelCountBeforeStop);

    // enqueueLocalChanges 不重复发布快照，相同快照跳过 store.set。
    const listener = vi.fn();
    c2.store.subscribe(listener);
    c2.enqueueLocalChanges({ moneyDelta: -500, expenseReported: 500 });
    expect(listener).toHaveBeenCalledTimes(1);

    c2.setExternalConnectionStatus('maintenance', '04:00');
    expect(c2.getStatus()).toMatchObject({
      connectionStatus: 'maintenance',
      maintenanceUntil: '04:00',
    });
    const callsAfterMaint = listener.mock.calls.length;
    c2.setExternalConnectionStatus('maintenance', '04:00');
    expect(listener.mock.calls.length).toBe(callsAfterMaint);

    controller.dispose();
    c2.dispose();
  });

  it('resumeOnlineSession 更新会话与新入账并立即刷新离线队列', async () => {
    const syncCity = vi.fn(() => Promise.resolve(makeSyncResult({ syncSeq: 3 })));
    const controller = createSyncController({
      cityId: 'p1_resume',
      sessionId: null,
      syncSeq: 1,
      money: 3_500_000,
      creditsApplied: 1,
      initialOffline: true,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    controller.enqueueLocalChanges({ moneyDelta: -10_000, expenseReported: 10_000 });
    expect(controller.getStatus().pendingBatchCount).toBe(1);
    expect(syncCity).not.toHaveBeenCalled();

    await controller.resumeOnlineSession({
      sessionId: 'sess-online',
      syncSeq: 2,
      syncIntervalSec: BALANCE_CONFIG_V1.time.syncIntervalSec,
      pendingCredits: [
        {
          id: 'opening:1',
          seq: 1,
          source: 'opening',
          sourceId: '1',
          amount: 3_500_000,
          gameDate: 0,
          createdAt: 1_000,
        },
        {
          id: 'toll:2',
          seq: 2,
          source: 'toll',
          sourceId: '2',
          amount: 50_000,
          gameDate: 1,
          createdAt: 2_000,
        },
      ],
    });

    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(syncCity).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'sess-online', syncSeq: 2, creditsApplied: 2 }),
    );
    expect(controller.getStatus()).toMatchObject({
      connectionStatus: 'online',
      pendingBatchCount: 0,
      syncSeq: 3,
      creditsApplied: 2,
      money: 3_540_000,
    });
    controller.dispose();
  });

  it('runBaselineRebuild 重置前清空滞留旧离线队列，且超大存档发单批空 fullChanges 交由服务端读云档解码', async () => {
    const cloud = createTestCloud();
    const save = createInitialCitySave({
      saveSeq: 3,
      money: 2_600_000,
      creditsApplied: 1,
    });
    // 构造超过 256 KB 的满城存档（1500 栋建筑）。
    save.buildings = Array.from({ length: 1_500 }, (_, i) => ({
      id: i + 1,
      type: 'residential' as const,
      anchorX: (i * 2) % 250,
      anchorY: Math.floor((i * 2) / 250) * 2,
      width: 2,
      depth: 2,
      doorRoadId: 1,
      category: 'res_apartment_standard_block',
      variant: i % 4,
      styleSeed: i + 1,
      growthCount: 1,
      density: 'low' as const,
      stars: 1,
      residentsByEdu: [10, 0, 0, 0] as [number, number, number, number],
      jobsByStars: [0, 0, 0, 0] as [number, number, number, number],
      status: 'active' as const,
      statusSince: 1_700_000_000_000,
    }));
    const encoded = encodeCitySave(save);
    cloud.files.set('saves/p1_full/full.ctsv.gz', encoded.bytes);

    const sentBatches: SyncCityInput[] = [];
    const syncCity = vi.fn((input: SyncCityInput) => {
      sentBatches.push(input);
      return Promise.resolve(makeSyncResult({ syncSeq: 8 }));
    });

    const controller = createSyncController({
      cityId: 'p1_full',
      sessionId: 'sess-full',
      syncSeq: 7,
      saveSeq: 3,
      saveFile: 'saves/p1_full/full.ctsv.gz',
      saveMoney: 2_600_000,
      money: 1_900_000,
      creditsApplied: 1,
      client: {
        syncCity,
        listCredits: vi.fn(() =>
          Promise.resolve({ serverTime: 1_700_000_200_000, credits: [], latestSeq: 1 }),
        ),
      },
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage: cloud,
    });

    // 先堆积两笔过时的离线批次。
    controller.enqueueLocalChanges({
      batchId: 'stale-old-1',
      moneyDelta: -50_000,
      expenseReported: 50_000,
    });
    controller.enqueueLocalChanges({
      batchId: 'stale-old-2',
      moneyDelta: -30_000,
      expenseReported: 30_000,
    });
    expect(controller.getStatus().pendingBatchCount).toBe(2);

    const ok = await controller.rebuildBaseline();
    expect(ok).toBe(true);
    // 旧批次已被彻底清空，仅发送 1 批重建基线请求，且超大存档发空 fullChanges 交由服务端读云档解码。
    expect(sentBatches).toHaveLength(1);
    expect(sentBatches[0]?.batchId).not.toContain('stale-old');
    expect(sentBatches[0]?.partIndex).toBe(1);
    expect(sentBatches[0]?.partCount).toBe(1);
    expect(sentBatches[0]?.baselineRebuild?.saveHash).toBe(encoded.saveHash);
    expect(sentBatches[0]?.baselineRebuild?.fullChanges.buildingsUpsert).toHaveLength(0);
    expect(controller.getStatus().money).toBe(2_600_000);
    expect(controller.getStatus().pendingBatchCount).toBe(0);
    controller.dispose();
  });

  it('端到端（StartFlow + SyncController + MemoryServer）：新开城 350 万首次同步后重登资金精准一致且云存档上传重建闭环', async () => {
    let nowMs = 1_700_000_000_000;
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const createFlow = () =>
      createStartFlow({
        client: createGameClient({
          callGame: (req) => server.call(req, 'openid-e2e-money'),
          downloadTerrain: async (fileId) => {
            const bytes = await server.readTerrainFile(fileId);
            if (!bytes) throw new Error(`missing terrain ${fileId}`);
            return bytes;
          },
          evictTerrainCache: () => undefined,
        }),
        storage: createTestKv(),
        binaryStorage: createTestBinary(),
        cloudStorage: {
          uploadCloudFile: (cloudPath, bytes) => server.uploadCloudFile(cloudPath, bytes),
          downloadCloudFile: async (fileIdOrPath) => {
            const bytes = await server.downloadCloudFile(fileIdOrPath);
            if (!bytes) throw new Error(`missing cloud file ${fileIdOrPath}`);
            return bytes;
          },
        },
        now: () => nowMs,
        scheduleTimeout: () => 1,
        cancelTimeout: () => undefined,
      });

    const flow1 = createFlow();
    await flow1.start();
    expect(flow1.store.get().screen).toBe('privacy');
    await flow1.agree();
    expect(flow1.store.get().screen).toBe('preview');
    flow1.confirmSlot();
    flow1.setInputText('端到端市');
    await flow1.submitName();

    const cityState1 = flow1.store.get();
    if (cityState1.screen !== 'city') throw new Error('expected city screen');
    const cityId = cityState1.city.cityId;
    expect(cityState1.money).toBe(BALANCE_CONFIG_V1.money.startingMoney);

    // 首次 city.sync（moneyDelta: 0, creditsApplied: 1）
    nowMs += 60_000;
    const sync1 = flow1.getSyncController();
    if (!sync1) throw new Error('expected sync controller');
    await sync1.syncNow();

    expect(server.database.cities.get(cityId)).toMatchObject({
      money: BALANCE_CONFIG_V1.money.startingMoney,
      credits_applied: 1,
      sync_seq: 1,
    });

    // 上传云存档并随同步上报 saveHeader，校验标准相对路径 saves/<cityId>/full.ctsv.gz 通过服务端校验。
    nowMs += 60_000;
    sync1.saveManager.markDirty();
    await sync1.onHide();
    expect(server.database.cities.get(cityId)).toMatchObject({
      save_file: `saves/${cityId}/full.ctsv.gz`,
      save_money: BALANCE_CONFIG_V1.money.startingMoney,
    });
    flow1.dispose();

    // 模拟重登（全新客户端实例发起 enter）：资金精准等于 3_500_000，pendingCredits 为空。
    nowMs += 60_000;
    const flow2 = createFlow();
    await flow2.start();
    const cityState2 = flow2.store.get();
    if (cityState2.screen !== 'city') throw new Error('expected city screen on relogin');
    expect(cityState2.city.money).toBe(BALANCE_CONFIG_V1.money.startingMoney);
    expect(cityState2.city.pendingCredits).toEqual([]);
    expect(cityState2.city.creditsApplied).toBe(1);
    expect(cityState2.city.saveSeq).toBe(cityState2.city.syncSeq);
    expect(cityState2.city.needsBaselineRebuild).toBe(false);
    expect(cityState2.money).toBe(BALANCE_CONFIG_V1.money.startingMoney);
    flow2.dispose();
  });

  it('syncSeq = 1 且 saveSeq = 0 但无 saveFile 时，start() 不下载云存档且保持 online 状态', async () => {
    const cloud = createTestCloud();
    const syncCity = vi.fn(() => Promise.resolve(makeSyncResult({ syncSeq: 2 })));
    const listCredits = vi.fn();

    const controller = createSyncController({
      cityId: 'p1_nosave',
      sessionId: 'sess-nosave',
      syncSeq: 1,
      saveSeq: 0,
      money: 3_500_000,
      creditsApplied: 1,
      client: { syncCity, listCredits },
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage: cloud,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    controller.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(cloud.downloadCloudFile).not.toHaveBeenCalled();
    expect(syncCity).not.toHaveBeenCalled();
    expect(controller.getStatus().connectionStatus).toBe('online');
    controller.dispose();
  });

  it('端到端（SyncController + MemoryServer）：baselineRebuild 预拉 seq=2 期间并发写入 seq=3 不丢钱且下次同步双端精准对齐 3_650_000', async () => {
    let nowMs = 1_700_000_000_000;
    const openid = 'openid-e2e-rb-concurrent-credit';
    const server = createMemoryServer({ now: () => nowMs, conflictRetryDelayMs: 1 });
    const baseClient = createGameClient({
      callGame: (req) => server.call(req, openid),
      downloadTerrain: async (fileId) => {
        const bytes = await server.readTerrainFile(fileId);
        if (!bytes) throw new Error(`missing terrain ${fileId}`);
        return bytes;
      },
      evictTerrainCache: () => undefined,
    });
    const cloudStorage: SaveCloudStorage = {
      uploadCloudFile: (cloudPath, bytes) => server.uploadCloudFile(cloudPath, bytes),
      downloadCloudFile: async (fileIdOrPath) => {
        const bytes = await server.downloadCloudFile(fileIdOrPath);
        if (!bytes) throw new Error(`missing cloud file ${fileIdOrPath}`);
        return bytes;
      },
    };

    // 1. 开新城并上传 creditsApplied=1, saveMoney=3_500_000 的云存档
    const flow = createStartFlow({
      client: baseClient,
      storage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: () => undefined,
    });
    await flow.start();
    await flow.agree();
    flow.confirmSlot();
    flow.setInputText('并发对齐城');
    await flow.submitName();

    const cityState = flow.store.get();
    if (cityState.screen !== 'city') throw new Error('expected city screen');
    const cityId = cityState.city.cityId;
    const sessionId = cityState.sessionId;
    const firstSync = flow.getSyncController();
    if (!firstSync) throw new Error('expected sync controller');
    nowMs += 60_000;
    firstSync.saveManager.markDirty();
    await firstSync.onHide();
    const savedCityDoc = server.database.cities.get(cityId);
    if (!savedCityDoc?.save_file) throw new Error('expected cloud save file');
    flow.dispose();

    // 2. 服务端写入 seq=2 (+50_000)；包装 syncCity 在 baselineRebuild 送达前并发写入 seq=3 (+100_000)
    await server.app.trade.grantCredit({
      cityId,
      source: 'toll',
      sourceId: 'e2e-toll-2',
      amount: 50_000,
      gameDate: 1,
      nowMs,
    });
    let concurrentCreditInjected = false;
    const racingClient = {
      listCredits: (input: Parameters<typeof baseClient.listCredits>[0]) =>
        baseClient.listCredits(input),
      async syncCity(input: SyncCityInput) {
        if (input.baselineRebuild && !concurrentCreditInjected) {
          concurrentCreditInjected = true;
          await server.app.trade.grantCredit({
            cityId,
            source: 'toll',
            sourceId: 'e2e-toll-3',
            amount: 100_000,
            gameDate: 1,
            nowMs: nowMs + 1_000,
          });
        }
        return baseClient.syncCity(input);
      },
    };

    // 3. 新设备 SyncController 执行 rebuildBaseline：先读到 seq=2，送达时服务端已有 seq=3
    nowMs += 60_000;
    const rebuildCtrl = createSyncController({
      cityId,
      sessionId,
      syncSeq: savedCityDoc.sync_seq,
      saveSeq: 0,
      saveFile: savedCityDoc.save_file,
      saveMoney: BALANCE_CONFIG_V1.money.startingMoney,
      needsBaselineRebuild: true,
      money: 0,
      creditsApplied: 0,
      client: racingClient,
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: () => undefined,
    });

    expect(await rebuildCtrl.rebuildBaseline()).toBe(true);
    // 服务端盖章核销到 seq=2 (3_550_000)，并通过 newCredits 将 seq=3 (+100_000) 下发给客户端
    expect(server.database.cities.get(cityId)).toMatchObject({
      money: 3_550_000,
      credits_applied: 2,
    });
    // 客户端已平滑累加 seq=3 至 3_650_000 / creditsApplied=3
    expect(rebuildCtrl.getStatus()).toMatchObject({
      money: 3_650_000,
      creditsApplied: 3,
    });
    expect(rebuildCtrl.getStatus().displayMoney).toBe(3_550_000);
    expect(rebuildCtrl.tick(nowMs + 1_200)).toBe(3_650_000);

    // 4. 下一次常规同步上报 creditsApplied=3，服务端核销 seq=3 并精准对齐 3_650_000
    nowMs += 60_000;
    await rebuildCtrl.syncNow();
    expect(server.database.cities.get(cityId)).toMatchObject({
      money: 3_650_000,
      credits_applied: 3,
    });
    rebuildCtrl.dispose();
  });

  it('端到端同步：120s 周期内建+撤、离线建+D8 取消、已同步工单在线撤销即时同步全程经 verifySyncBatch 核验 adjustDelta === 0', async () => {
    const createFlatView = () => {
      const heights = new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1));
      const surface = new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE);
      heights.fill(1);
      surface.fill(TERRAIN_SURFACE.LAND);
      return { size: SIM_MAP_SIZE, heights, surface };
    };
    const terrain = createFlatView();

    const createVerifyHarness = (initialMoney: number, startTime: number) => {
      let verified = createEmptyVerifiedState();
      let serverMoney = initialMoney;
      let lastSyncAt = startTime;
      let syncSeq = 0;
      const adjustDeltas: number[] = [];
      const calls: SyncCityInput[] = [];

      const syncCity = vi.fn((input: SyncCityInput) => {
        calls.push(input);
        const now = currentNowMs;
        const res = verifySyncBatch({
          verifiedState: verified,
          cityMeta: {
            level: 4,
            xp: 0,
            money: serverMoney,
            creditsApplied: 1,
            lastSyncAt,
            taxByClass: {
              residential: 'normal',
              commercial: 'normal',
              industrial: 'normal',
              agricultural: 'normal',
            },
            budgetByService: {
              police: 'normal',
              fire: 'normal',
              hospital: 'normal',
              school: 'normal',
            },
            verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
            verifiedHoursMilli: 0,
            isBot: false,
          },
          request: {
            action: 'city.sync',
            protocolVersion: 5,
            cityId: input.cityId,
            batchId: input.batchId,
            partIndex: input.partIndex,
            partCount: input.partCount,
            sessionId: input.sessionId,
            syncSeq: input.syncSeq,
            configVersion: input.configVersion,
            clientSentAt: input.clientSentAt,
            moneyDelta: input.moneyDelta,
            taxReportedByClass: input.taxReportedByClass,
            expenseReported: input.expenseReported,
            xpDelta: input.xpDelta,
            creditsApplied: input.creditsApplied,
            changes: input.changes,
            summaryReport: input.summaryReport,
          },
          serverNow: now,
          newlyAppliedCredits: [],
          terrain,
        });
        verified = res.nextVerifiedState;
        serverMoney = res.nextMoney;
        lastSyncAt = now;
        syncSeq += 1;
        adjustDeltas.push(res.adjustDelta);
        return Promise.resolve(
          makeSyncResult({
            serverTime: now,
            syncSeq,
            adjustDelta: res.adjustDelta,
          }),
        );
      });

      return {
        syncCity,
        calls,
        adjustDeltas,
        getState: () => ({ verified, serverMoney, syncSeq }),
      };
    };

    // 场景 1：正常 120s 周期同步内：t=10s 建两车道 -> t=13s 撤销 -> t=120s 周期同步
    let currentNowMs = 1_700_000_000_000;
    const h1 = createVerifyHarness(500_000, currentNowMs);
    const timers1: { delay: number; fn: () => void }[] = [];
    const sync1 = createSyncController({
      cityId: 'c1',
      sessionId: 's1',
      syncSeq: 0,
      money: 500_000,
      creditsApplied: 1,
      client: { syncCity: h1.syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      now: () => currentNowMs,
      scheduleTimeout: (fn, delay) => {
        const entry = { delay, fn };
        timers1.push(entry);
        return entry;
      },
      cancelTimeout: vi.fn(),
    });
    const sim1 = createCitySimSession({ terrain, money: 500_000, level: 4 });
    const build1 = createBuildController({
      session: sim1,
      syncController: sync1,
      nowMs: () => currentNowMs,
    });
    sync1.start();

    currentNowMs += 10_000; // t=10s 建 4 格两车道 (16,000)
    build1.selectTool('two_lane');
    build1.beginStroke(10, 10);
    build1.updateStroke(13, 10);
    build1.endStroke();
    expect(build1.confirmPreview(currentNowMs).ok).toBe(true);
    expect(sync1.getStatus().pendingBatchCount).toBe(1);

    currentNowMs += 3_000; // t=13s 10 秒内撤销 -> 本地未发队列直接抵消，不发多余请求
    expect(build1.undoLast(currentNowMs).ok).toBe(true);
    expect(sync1.getStatus().pendingBatchCount).toBe(0);
    expect(h1.syncCity).toHaveBeenCalledTimes(0);

    currentNowMs += 107_000; // t=120s 触发周期同步
    timers1[0]?.fn();
    await vi.waitFor(() => {
      expect(h1.syncCity).toHaveBeenCalledTimes(1);
    });
    expect(h1.adjustDeltas).toEqual([0]);
    expect(h1.getState().serverMoney).toBe(500_000);
    expect(sync1.getStatus().money).toBe(500_000);
    expect(sim1.getState().money).toBe(500_000);
    expect(h1.getState().verified.roads).toHaveLength(0);
    sync1.dispose();

    // 场景 2：离线建四车道 (30s, 40,000) -> t=15s D8 按比例取消 (退 20,000) -> t=120s 联网同步
    currentNowMs = 1_700_000_000_000;
    const h2 = createVerifyHarness(500_000, currentNowMs);
    const sync2 = createSyncController({
      cityId: 'c2',
      sessionId: null,
      initialOffline: true,
      syncSeq: 0,
      money: 500_000,
      creditsApplied: 1,
      client: { syncCity: h2.syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      now: () => currentNowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    const sim2 = createCitySimSession({ terrain, money: 500_000, level: 4 });
    const build2 = createBuildController({
      session: sim2,
      syncController: sync2,
      nowMs: () => currentNowMs,
    });

    build2.selectTool('four_lane');
    build2.beginStroke(10, 10);
    build2.updateStroke(13, 10);
    build2.endStroke();
    const built2 = build2.confirmPreview(currentNowMs);
    expect(built2.ok).toBe(true);
    if (!built2.ok) return;

    currentNowMs += 15_000; // t=15s 离线 D8 取消退 50% (20,000)
    const cancelled2 = build2.cancelConstructionSite(
      built2.createdConstructionIds[0] ?? 0,
      currentNowMs,
    );
    expect(cancelled2).toMatchObject({ ok: true, fullRefund: false, refunded: 20_000 });
    expect(h2.syncCity).toHaveBeenCalledTimes(0);

    currentNowMs += 105_000; // t=120s 恢复联网同步
    await sync2.resumeOnlineSession({ sessionId: 's2', syncSeq: 0 });
    expect(h2.syncCity).toHaveBeenCalledTimes(1);
    expect(h2.adjustDeltas).toEqual([0]);
    expect(h2.getState().serverMoney).toBe(480_000);
    expect(sync2.getStatus().money).toBe(480_000);
    expect(sim2.getState().money).toBe(480_000);
    expect(h2.getState().verified.roads).toHaveLength(0);
    expect(h2.getState().verified.constructions).toHaveLength(0);
    sync2.dispose();

    // 场景 3：建路先同步给服务端 -> 3 秒后在线撤销 -> 立即触发同步且服务端核验 adjustDelta === 0
    currentNowMs = 1_700_000_000_000;
    const h3 = createVerifyHarness(500_000, currentNowMs);
    const sync3 = createSyncController({
      cityId: 'c3',
      sessionId: 's3',
      syncSeq: 0,
      money: 500_000,
      creditsApplied: 1,
      client: { syncCity: h3.syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      now: () => currentNowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    const sim3 = createCitySimSession({ terrain, money: 500_000, level: 4 });
    const build3 = createBuildController({
      session: sim3,
      syncController: sync3,
      nowMs: () => currentNowMs,
    });

    currentNowMs += 10_000;
    build3.selectTool('two_lane');
    build3.beginStroke(10, 10);
    build3.updateStroke(13, 10);
    build3.endStroke();
    expect(build3.confirmPreview(currentNowMs).ok).toBe(true);
    // 先把建路批次同步给服务端
    await sync3.syncNow();
    expect(h3.syncCity).toHaveBeenCalledTimes(1);
    expect(h3.getState().serverMoney).toBe(484_000);

    // 3 秒后在线撤销 -> 无需等 120s 周期，立即自动触发第二次 syncCity
    currentNowMs += 3_000;
    expect(build3.undoLast(currentNowMs).ok).toBe(true);
    await vi.waitFor(() => {
      expect(h3.syncCity).toHaveBeenCalledTimes(2);
    });
    expect(h3.adjustDeltas).toEqual([0, 0]);
    expect(h3.getState().serverMoney).toBe(500_000);
    expect(sync3.getStatus().money).toBe(500_000);
    expect(sim3.getState().money).toBe(500_000);
    expect(h3.getState().verified.roads).toHaveLength(0);
    sync3.dispose();
  });

  it('端到端同步：携带 saveHeader 的压楼建路/拆段换级/拆除 + 10 秒撤销不丢恢复与 saveHeader；4 格过河桥 + 6 格森林 D8 取消重修全程 adjustDelta === 0', async () => {
    let currentNowMs = 1_700_000_000_000;
    const heights = new Uint8Array((SIM_MAP_SIZE + 1) * (SIM_MAP_SIZE + 1));
    const surface = new Uint8Array(SIM_MAP_SIZE * SIM_MAP_SIZE);
    heights.fill(1);
    surface.fill(TERRAIN_SURFACE.LAND);
    for (let x = 21; x <= 24; x++) {
      surface[tileIndexOf(x, 20, SIM_MAP_SIZE)] = TERRAIN_SURFACE.RIVER;
    }
    for (let x = 26; x <= 31; x++) {
      surface[tileIndexOf(x, 20, SIM_MAP_SIZE)] = TERRAIN_SURFACE.FOREST;
    }
    const terrain = { size: SIM_MAP_SIZE, heights, surface };

    let verified = createEmptyVerifiedState();
    let serverMoney = 1_000_000;
    let syncSeq = 0;
    const seenSaveHeaders: string[] = [];
    const adjustDeltas: number[] = [];

    const syncCity = vi.fn((input: SyncCityInput) => {
      if (input.saveHeader) seenSaveHeaders.push(input.saveHeader.saveHash);
      const res = verifySyncBatch({
        verifiedState: verified,
        cityMeta: {
          level: 4,
          xp: 0,
          money: serverMoney,
          creditsApplied: 1,
          lastSyncAt: currentNowMs,
          taxByClass: {
            residential: 'normal',
            commercial: 'normal',
            industrial: 'normal',
            agricultural: 'normal',
          },
          budgetByService: {
            police: 'normal',
            fire: 'normal',
            hospital: 'normal',
            school: 'normal',
          },
          verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
          verifiedHoursMilli: 0,
          isBot: false,
        },
        request: {
          action: 'city.sync',
          protocolVersion: 5,
          cityId: input.cityId,
          batchId: input.batchId,
          partIndex: input.partIndex,
          partCount: input.partCount,
          sessionId: input.sessionId,
          syncSeq: input.syncSeq,
          configVersion: input.configVersion,
          clientSentAt: input.clientSentAt,
          moneyDelta: input.moneyDelta,
          taxReportedByClass: input.taxReportedByClass,
          expenseReported: input.expenseReported,
          xpDelta: input.xpDelta,
          creditsApplied: input.creditsApplied,
          changes: input.changes,
          summaryReport: input.summaryReport,
          ...(input.saveHeader ? { saveHeader: input.saveHeader } : {}),
        },
        serverNow: currentNowMs,
        newlyAppliedCredits: [],
        terrain,
      });
      verified = res.nextVerifiedState;
      serverMoney = res.nextMoney;
      syncSeq += 1;
      adjustDeltas.push(res.adjustDelta);
      return Promise.resolve(
        makeSyncResult({ serverTime: currentNowMs, syncSeq, adjustDelta: res.adjustDelta }),
      );
    });

    const sync = createSyncController({
      cityId: 'c_r2_e2e',
      sessionId: 's_r2_e2e',
      syncSeq: 0,
      money: 1_000_000,
      creditsApplied: 1,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      binaryStorage: createTestBinary(),
      cloudStorage: createTestCloud(),
      now: () => currentNowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    const sim = createCitySimSession({ terrain, money: 1_000_000, level: 4 });
    const build = createBuildController({
      session: sim,
      syncController: sync,
      nowMs: () => currentNowMs,
    });
    const stagePendingSaveHeader = async (): Promise<string> => {
      sync.saveManager.markDirty();
      const hdr = await sync.saveManager.uploadSave(
        createInitialCitySave({
          configVersion: 1,
          saveSeq: syncSeq,
          money: serverMoney,
          creditsApplied: 1,
        }),
      );
      return hdr.saveHash;
    };
    const drawRoad = (
      grade: 'two_lane' | 'four_lane',
      x0: number,
      y0: number,
      x1: number,
      y1: number,
    ) => {
      build.selectTool(grade);
      build.beginStroke(x0, y0);
      build.updateStroke(x1, y1);
      build.endStroke();
    };

    const b701: SyncBuilding = {
      id: 701,
      type: 'residential',
      anchorX: 11,
      anchorY: 10,
      width: 2,
      depth: 2,
      doorRoadId: 0,
      category: 'res',
      variant: 1,
      styleSeed: 1,
      growthCount: 1,
      density: 'low',
      stars: 1,
      residentsByEdu: [10, 0, 0, 0],
      jobsByStars: [0, 0, 0, 0],
      status: 'active',
      statusSince: currentNowMs,
    };
    upsertBuilding(sim.getState(), b701);
    verified.zonePatches = [
      {
        start: tileIndexOf(11, 10, SIM_MAP_SIZE),
        count: 2,
        zone: 'residential',
        densityCap: 'low',
      },
      {
        start: tileIndexOf(11, 11, SIM_MAP_SIZE),
        count: 2,
        zone: 'residential',
        densityCap: 'low',
      },
    ];
    verified.buildings = [b701];

    // 1a) 带 pending saveHeader 的压楼建路 -> 10 秒撤销
    const exproHash = await stagePendingSaveHeader();
    currentNowMs += 2_000;
    drawRoad('two_lane', 10, 10, 13, 10);
    expect(build.confirmPreview(currentNowMs).ok).toBe(true);
    expect(sim.getState().buildings.get(701)?.status).toBe('vacating');
    currentNowMs += 3_000;
    expect(build.undoLast(currentNowMs).ok).toBe(true);
    await sync.syncNow();
    expect(verified.buildings.find((b) => b.id === 701)?.status).toBe('active');
    expect(verified.roads).toHaveLength(0);
    expect(seenSaveHeaders).toContain(exproHash);

    // 1b) 带 pending saveHeader 的拆段换级 + 推土机拆除 -> 10 秒撤销
    currentNowMs += 2_000;
    drawRoad('two_lane', 10, 30, 13, 30);
    expect(build.confirmPreview(currentNowMs).ok).toBe(true);
    currentNowMs += 10_000;
    sim.stepFrame(currentNowMs);
    await sync.syncNow();
    const baseRoadId = verified.roads[0]?.id;

    const splitHash = await stagePendingSaveHeader();
    currentNowMs += 2_000;
    drawRoad('four_lane', 12, 30, 15, 30);
    expect(build.confirmPreview(currentNowMs).ok).toBe(true);
    currentNowMs += 3_000;
    expect(build.undoLast(currentNowMs).ok).toBe(true);
    await sync.syncNow();
    expect(verified.roads.map((r) => r.id)).toEqual([baseRoadId]);
    expect(seenSaveHeaders).toContain(splitHash);

    const demoHash = await stagePendingSaveHeader();
    currentNowMs += 2_000;
    build.selectTool('demolish');
    build.tapDemolishTile(11, 10);
    expect(build.confirmDemolish(currentNowMs).ok).toBe(true);
    currentNowMs += 3_000;
    expect(build.undoLast(currentNowMs).ok).toBe(true);
    await sync.syncNow();
    expect(verified.buildings.find((b) => b.id === 701)?.status).toBe('active');
    expect(seenSaveHeaders).toContain(demoHash);

    // 2) 4 格过河桥 + 6 格平地森林四车道 -> 第 12 秒 D8 按比例取消 -> 队列合并保留 6 格森林 -> 同址重修同步全程 adjustDelta === 0
    currentNowMs += 5_000;
    drawRoad('four_lane', 20, 20, 31, 20);
    const bridgeBuild = build.confirmPreview(currentNowMs);
    expect(bridgeBuild.ok).toBe(true);
    if (!bridgeBuild.ok) return;

    currentNowMs += 12_000;
    const bridgeCancel = build.cancelConstructionSite(
      bridgeBuild.createdConstructionIds[0] ?? 0,
      currentNowMs,
    );
    expect(bridgeCancel).toMatchObject({
      ok: true,
      fullRefund: false,
      syncDelta: { rolledBackForestTiles: 0 },
    });
    await sync.syncNow();
    expect(verified.paidForestCredit).toBe(6);
    expect(serverMoney).toBe(sim.getState().money);

    currentNowMs += 5_000;
    drawRoad('four_lane', 20, 20, 31, 20);
    expect(build.getSnapshot(currentNowMs).roadPreview?.clearedForestTiles).toHaveLength(0);
    expect(build.confirmPreview(currentNowMs).ok).toBe(true);
    await sync.syncNow();
    expect(adjustDeltas.every((d) => d === 0)).toBe(true);
    expect(verified.paidForestCredit).toBe(0);
    expect(serverMoney).toBe(sim.getState().money);
    sync.dispose();
  });

  it('recordLocalTaxAccrual 不拆独立批次、首发送失败重试不丢不重，且不影响已入队操作', async () => {
    let attempts = 0;
    const seenTax: number[] = [];
    const seenBatchIds: string[] = [];
    const syncCity = vi.fn((req: SyncCityInput) => {
      attempts += 1;
      seenBatchIds.push(req.batchId);
      seenTax.push(
        req.taxReportedByClass.residential +
          req.taxReportedByClass.commercial +
          req.taxReportedByClass.industrial +
          req.taxReportedByClass.agricultural,
      );
      if (attempts === 1) {
        return Promise.reject(new GameClientError({ kind: 'network', message: 'offline' }));
      }
      return Promise.resolve(makeSyncResult({ syncSeq: attempts }));
    });

    const controller = createSyncController({
      cityId: 'p1_tax_retry',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 100_000,
      creditsApplied: 0,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    // 先入队一笔修路操作（-5_000）
    controller.enqueueLocalChanges({ moneyDelta: -5_000, expenseReported: 5_000 });
    expect(controller.getStatus().pendingBatchCount).toBe(1);
    expect(controller.getStatus().money).toBe(95_000);

    // 两次整点税累计（+1_200, +1_800）-> 立即更新逻辑资金至 98_000，不增加队列批次数
    controller.recordLocalTaxAccrual({
      moneyDelta: 1_200,
      taxByClass: { residential: 1_200, commercial: 0, industrial: 0, agricultural: 0 },
    });
    controller.recordLocalTaxAccrual({
      moneyDelta: 1_800,
      taxByClass: { residential: 1_000, commercial: 800, industrial: 0, agricultural: 0 },
    });
    expect(controller.getStatus().pendingBatchCount).toBe(1);
    expect(controller.getStatus().money).toBe(98_000);

    // 首次同步网络失败：已合并进首批（tax=3_000, moneyDelta=-2_000），保留原 batchId 待重试
    await controller.syncNow();
    expect(attempts).toBe(1);
    expect(seenTax).toEqual([3_000]);
    expect(controller.getStatus().pendingBatchCount).toBe(1);

    // 退避重试前又产生第 3 小时税 +500：不得污染已发过一次的 batchId，但需持久化入队并随本次恢复紧随发出
    controller.recordLocalTaxAccrual({
      moneyDelta: 500,
      taxByClass: { residential: 500, commercial: 0, industrial: 0, agricultural: 0 },
    });
    expect(controller.getStatus().money).toBe(98_500);

    // 重试恢复：第 1 批以相同 batchId 与原税额 3_000 成功确认，随后紧接以新 batchId 自动发出 +500
    await controller.onNetworkOnline();
    expect(attempts).toBe(3);
    expect(seenBatchIds[1]).toBe(seenBatchIds[0]);
    expect(seenBatchIds[2]).not.toBe(seenBatchIds[0]);
    expect(seenTax).toEqual([3_000, 3_000, 500]);
    expect(controller.getStatus().pendingBatchCount).toBe(0);
    expect(controller.getStatus().money).toBe(98_500);

    controller.dispose();
  });

  it('队头处于 inFlight 或 attempted 时调用 onHide/syncNow：待发税收立即持久化入队且不污染旧 batchId，并优先附着到后续未发批次', async () => {
    const kv = createTestKv();
    let resolveFirst!: (res: CitySyncResult) => void;
    const sent: SyncCityInput[] = [];
    const syncCity = vi
      .fn<(input: SyncCityInput) => Promise<CitySyncResult>>()
      .mockImplementationOnce(
        (input) =>
          new Promise<CitySyncResult>((resolve) => {
            sent.push(input);
            resolveFirst = resolve;
          }),
      )
      .mockImplementation((input) => {
        sent.push(input);
        return Promise.resolve(makeSyncResult({ syncSeq: sent.length }));
      });

    const controller = createSyncController({
      cityId: 'p1_tax_inflight',
      sessionId: 'sess-1',
      syncSeq: 0,
      money: 100_000,
      creditsApplied: 0,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: kv,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    // 场景 A：队头批次 1 在途（inFlight）时累计整点税 +700 并退后台 onHide()
    controller.enqueueLocalChanges({
      batchId: 'op-inflight-1',
      moneyDelta: -4_000,
      expenseReported: 4_000,
    });
    const firstFlush = controller.syncNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.batchId).toBe('op-inflight-1');

    controller.recordLocalTaxAccrual({
      moneyDelta: 700,
      taxByClass: { residential: 700, commercial: 0, industrial: 0, agricultural: 0 },
    });
    const hidePromise = controller.onHide();

    // 在途请求返回前：待发税收已立即作为新批次持久化写入 kvStorage（防进程回收丢税），且未污染 op-inflight-1
    await vi.waitFor(() => {
      const persistedRaw = kv.get(buildSyncQueueStorageKey('p1_tax_inflight'));
      expect(persistedRaw).not.toBeNull();
      const persisted = JSON.parse(persistedRaw ?? '[]') as {
        batchId: string;
        moneyDelta: number;
        taxReportedByClass: { residential: number };
      }[];
      expect(persisted).toHaveLength(2);
      expect(persisted[0]?.batchId).toBe('op-inflight-1');
      expect(persisted[0]?.taxReportedByClass.residential).toBe(0);
      expect(persisted[1]?.batchId).not.toBe('op-inflight-1');
      expect(persisted[1]?.moneyDelta).toBe(700);
      expect(persisted[1]?.taxReportedByClass.residential).toBe(700);
    });

    resolveFirst(makeSyncResult({ syncSeq: 1 }));
    await Promise.all([firstFlush, hidePromise]);

    expect(sent).toHaveLength(2);
    expect(sent[1]?.batchId).not.toBe('op-inflight-1');
    expect(sent[1]?.taxReportedByClass.residential).toBe(700);
    expect(controller.getStatus().pendingBatchCount).toBe(0);
    controller.dispose();

    // 场景 B：队头为 attempted 且队尾已有未发批次 B2 时，待发税收跳过队头直接附着到 B2，不拆出第 3 批
    const sent2: SyncCityInput[] = [];
    let attempt2 = 0;
    const syncCity2 = vi.fn((input: SyncCityInput) => {
      attempt2 += 1;
      sent2.push(input);
      if (attempt2 === 1) {
        return Promise.reject(new GameClientError({ kind: 'network', message: 'offline' }));
      }
      return Promise.resolve(makeSyncResult({ syncSeq: attempt2 }));
    });
    const c2 = createSyncController({
      cityId: 'p1_tax_second_batch',
      sessionId: 'sess-2',
      syncSeq: 0,
      money: 100_000,
      creditsApplied: 0,
      client: { syncCity: syncCity2, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    c2.enqueueLocalChanges({
      batchId: 'head-attempted',
      moneyDelta: -2_000,
      expenseReported: 2_000,
    });
    await c2.syncNow();
    expect(sent2).toHaveLength(1);

    c2.enqueueLocalChanges({ batchId: 'tail-fresh', moneyDelta: -1_000, expenseReported: 1_000 });
    c2.recordLocalTaxAccrual({
      moneyDelta: 400,
      taxByClass: { residential: 400, commercial: 0, industrial: 0, agricultural: 0 },
    });
    await c2.syncNow();

    expect(sent2).toHaveLength(3);
    expect(sent2[1]?.batchId).toBe('head-attempted');
    expect(sent2[1]?.taxReportedByClass.residential).toBe(0);
    expect(sent2[2]?.batchId).toBe('tail-fresh');
    expect(sent2[2]?.moneyDelta).toBe(-600);
    expect(sent2[2]?.taxReportedByClass.residential).toBe(400);
    expect(c2.getStatus().pendingBatchCount).toBe(0);
    c2.dispose();
  });

  it('调预算→建造→10 秒撤销与多批离线队列调预算均保证最新 budgetByService 到达服务端不回滚', async () => {
    const sent: SyncCityInput[] = [];
    const syncCity = vi.fn((input: SyncCityInput) => {
      sent.push(input);
      return Promise.resolve(makeSyncResult({ syncSeq: sent.length }));
    });
    const controller = createSyncController({
      cityId: 'p1_budget_undo_e2e',
      sessionId: 'sess-b1',
      syncSeq: 0,
      money: 200_000,
      creditsApplied: 0,
      client: { syncCity, listCredits: vi.fn() },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    const budgetHigh = {
      police: 'high',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    } as const;
    controller.recordBudgetByServiceChange(budgetHigh);
    controller.enqueueLocalChanges({
      batchId: 'build-1',
      moneyDelta: -10_000,
      expenseReported: 10_000,
      changes: {
        roadsUpsert: [{ id: 7, grade: 'two_lane', elevated: false, tiles: [10], length: 1 }],
        constructionsUpsert: [
          {
            id: 701,
            objectId: 7,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 10_000,
            startedAt: 1_000,
            finishAt: 11_000,
            undoUntil: 11_000,
          },
        ],
      },
    });
    // 10 秒撤销：撤销了建造批次，但刚刚调整的预算不得静默丢弃
    controller.enqueueLocalChanges({
      batchId: 'undo-1',
      moneyDelta: 10_000,
      expenseReported: 0,
      changes: {
        roadsRemove: [7],
        constructionsCancel: { cancelledIds: [701], clientCancelledBorderConstructionIds: [] },
      },
    });

    await controller.syncNow();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.moneyDelta).toBe(0);
    expect(sent[0]?.changes.roadsUpsert).toHaveLength(0);
    expect(sent[0]?.budgetByService).toEqual(budgetHigh);

    // 多批离线队列后再调新预算：最终发到服务端的尾批必须为最新预算
    const budgetFinal = {
      police: 'low',
      fire: 'high',
      hospital: 'high',
      school: 'low',
    } as const;
    controller.enqueueLocalChanges({
      batchId: 'offline-op-1',
      moneyDelta: -4_000,
      expenseReported: 4_000,
      budgetByService: budgetHigh,
    });
    controller.enqueueLocalChanges({
      batchId: 'offline-op-2',
      moneyDelta: -4_000,
      expenseReported: 4_000,
      budgetByService: budgetHigh,
    });
    controller.recordBudgetByServiceChange(budgetFinal);
    await controller.syncNow();

    expect(sent).toHaveLength(3);
    expect(sent[1]?.budgetByService).toEqual(budgetHigh);
    expect(sent[2]?.budgetByService).toEqual(budgetFinal);
    controller.dispose();
  });

  it('回归 #3：单条跳号 PendingCredit 不提前推过空洞，自动补拉中间入账且不重复加钱', async () => {
    const credit2: PendingCredit = {
      id: 'c_2',
      seq: 2,
      source: 'toll',
      sourceId: 't_2',
      amount: 200_000,
      gameDate: 1,
      createdAt: 1_700_000_001_000,
    };
    const credit3: PendingCredit = {
      id: 'c_3',
      seq: 3,
      source: 'level_reward',
      sourceId: 'level_reward_p1_2',
      amount: 500_000,
      gameDate: 1,
      createdAt: 1_700_000_002_000,
    };

    let resolveGapFetch!: (res: {
      serverTime: number;
      credits: PendingCredit[];
      latestSeq: number;
    }) => void;
    const listCredits = vi.fn(
      () =>
        new Promise<{ serverTime: number; credits: PendingCredit[]; latestSeq: number }>(
          (resolve) => {
            resolveGapFetch = resolve;
          },
        ),
    );
    const controller = createSyncController({
      cityId: 'p1_credit_gap',
      sessionId: 'sess-gap',
      syncSeq: 0,
      money: 1_000_000,
      creditsApplied: 1,
      client: { syncCity: vi.fn(), listCredits },
      kvStorage: createTestKv(),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    // 收到跳号 seq=3（缺 seq=2）：立即入账 500_000，但水位线仍停在 1，并异步触发补拉 afterSeq=1
    expect(controller.applyExternalCredit(credit3, true)).toBe(500_000);
    expect(controller.getStatus().creditsApplied).toBe(1);
    expect(controller.getStatus().money).toBe(1_500_000);
    expect(listCredits).toHaveBeenCalledTimes(1);
    expect(listCredits).toHaveBeenCalledWith({ cityId: 'p1_credit_gap', afterSeq: 1 });

    // 重复收到 seq=3 不得重复加钱
    expect(controller.applyExternalCredit(credit3, true)).toBe(0);
    expect(controller.getStatus().money).toBe(1_500_000);

    // 补拉返回 [seq=2, seq=3]：仅补入 seq=2 (+200_000)，不重复加 seq=3，水位线安全推进到 3
    resolveGapFetch({ serverTime: 1_700_000_003_000, credits: [credit2, credit3], latestSeq: 3 });
    await vi.waitFor(() => {
      expect(controller.getStatus().creditsApplied).toBe(3);
    });
    expect(controller.getStatus().money).toBe(1_700_000);
    controller.dispose();
  });

  it('回归 #17：rebuildBaseline 先发布最新快照再调用 onBaselineLoaded，回调内读取 getStatus 已对齐新基线', async () => {
    const save = createInitialCitySave({
      configVersion: CONFIG_VERSION,
      saveSeq: 5,
      money: 2_000_000,
      creditsApplied: 2,
    });
    const encoded = encodeCitySave(save);
    const credit3: PendingCredit = {
      id: 'c_base_3',
      seq: 3,
      source: 'toll',
      sourceId: 't_3',
      amount: 150_000,
      gameDate: 2,
      createdAt: 1_700_000_010_000,
    };
    const seenInCallback: { money: number; creditsApplied: number }[] = [];

    const controller = createSyncController({
      cityId: 'p1_baseline_order',
      sessionId: 'sess-base',
      syncSeq: 6,
      money: 500_000,
      creditsApplied: 0,
      saveFile: 'saves/p1_baseline_order/full.ctsv.gz',
      saveSeq: 5,
      needsBaselineRebuild: true,
      client: {
        syncCity: vi.fn(() => Promise.resolve(makeSyncResult({ syncSeq: 7 }))),
        listCredits: vi.fn(() =>
          Promise.resolve({ serverTime: 1_700_000_011_000, credits: [credit3], latestSeq: 3 }),
        ),
      },
      kvStorage: createTestKv(),
      cloudStorage: {
        uploadCloudFile: vi.fn(() => Promise.resolve('saves/p1_baseline_order/full.ctsv.gz')),
        downloadCloudFile: vi.fn(() => Promise.resolve(encoded.bytes)),
      },
      onBaselineLoaded: () => {
        const snap = controller.getStatus();
        seenInCallback.push({ money: snap.money, creditsApplied: snap.creditsApplied });
      },
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    const ok = await controller.rebuildBaseline();
    expect(ok).toBe(true);
    expect(seenInCallback).toEqual([{ money: 2_150_000, creditsApplied: 3 }]);
    controller.dispose();
  });

  it('回归 #38 C11：盖章丢包重启后重放不重复扣离线维护费与 adjustDelta，且不静默吞掉新并入离线经验', async () => {
    const kv = createTestKv();
    let nowMs = 1_700_000_000_000;
    const offlineClaim = {
      id: 'p1_c11_claim',
      fromTime: nowMs - 900_000,
      toTime: nowMs,
      capHours: 480,
      extraHours: 0,
      taxByClass: { residential: 48_000, commercial: 0, industrial: 0, agricultural: 0 },
      maintenance: 8_000,
      tollsShown: 0,
      doubled: false,
      extended: false,
    };

    // 会话 1：发包到达服务端盖章（syncSeq=6），但回包丢了且进程重启
    const c1 = createSyncController({
      cityId: 'p1_c11',
      sessionId: 'sess-1',
      syncSeq: 5,
      money: 500_000,
      creditsApplied: 1,
      client: {
        syncCity: vi.fn(() =>
          Promise.reject(new GameClientError({ kind: 'network', message: '丢包' })),
        ),
        listCredits: vi.fn(),
      },
      kvStorage: kv,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    c1.enqueueLocalChanges({ batchId: 'b1-stamped', moneyDelta: 0, expenseReported: 0 });
    await c1.syncNow();
    c1.dispose();

    // 会话 2：重启后 enter 已返回服务端盖章后的 syncSeq=6 与终值资金 472_000（已含 adjustDelta -20_000 与 -maintenance 8_000）
    nowMs += 60_000;
    const sent2: SyncCityInput[] = [];
    const c2 = createSyncController({
      cityId: 'p1_c11',
      sessionId: 'sess-2',
      syncSeq: 6,
      money: 472_000,
      creditsApplied: 2,
      client: {
        syncCity: vi.fn((input: SyncCityInput) => {
          sent2.push(input);
          if (input.batchId === 'b1-stamped') {
            return Promise.resolve(
              makeSyncResult({
                serverTime: nowMs,
                syncSeq: 6,
                adjustDelta: -20_000,
                offlineClaim,
              }),
            );
          }
          return Promise.resolve(makeSyncResult({ serverTime: nowMs, syncSeq: 7 }));
        }),
        listCredits: vi.fn(),
      },
      kvStorage: kv,
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    // 重启后离线补算新产生 120 人口经验，随离线段归拢触发同步
    c2.recordLocalXpAccrual(120);
    await c2.syncNow(undefined, { gatherForOfflineGap: true });

    // b1 命中重放（syncSeq=6 <= 6）：绝不重复扣 adjustDelta 和 maintenance；被忽略的 120 经验立刻随新批次补发
    expect(c2.getStatus().money).toBe(472_000);
    expect(sent2).toHaveLength(2);
    expect(sent2[0]?.batchId).toBe('b1-stamped');
    expect(sent2[1]?.batchId).not.toBe('b1-stamped');
    expect(sent2[1]?.xpDelta).toBe(120);
    expect(c2.getStatus().pendingBatchCount).toBe(0);
    c2.dispose();
  });

  it('回归 #38 C9(a)/C9(b)：在途并发归拢不丢收支，在线首传带 lateAccrual 不重复上报，旧在线重放立即补发', async () => {
    let nowMs = 1_700_000_000_000;

    // 1) 在途并发归拢：B1 在途时调用 syncNow({ gatherForOfflineGap: true }) 不丢失 B2 收支
    let resolveB1!: (res: CitySyncResult) => void;
    const sentA: SyncCityInput[] = [];
    const cA = createSyncController({
      cityId: 'p1_c9a',
      sessionId: 'sess-a',
      syncSeq: 0,
      money: 200_000,
      creditsApplied: 1,
      client: {
        syncCity: vi
          .fn<(input: SyncCityInput) => Promise<CitySyncResult>>()
          .mockImplementationOnce(
            (input) =>
              new Promise<CitySyncResult>((resolve) => {
                sentA.push(input);
                resolveB1 = resolve;
              }),
          )
          .mockImplementation((input) => {
            sentA.push(input);
            return Promise.resolve(makeSyncResult({ serverTime: nowMs, syncSeq: sentA.length }));
          }),
        listCredits: vi.fn(),
      },
      kvStorage: createTestKv(),
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    cA.enqueueLocalChanges({ batchId: 'b1-flight', moneyDelta: -1_000, expenseReported: 1_000 });
    const p1 = cA.syncNow();
    cA.recordLocalTaxAccrual({
      moneyDelta: 5_000,
      taxByClass: { residential: 5_000, commercial: 0, industrial: 0, agricultural: 0 },
    });
    cA.recordLocalXpAccrual(33);
    const p2 = cA.syncNow(undefined, { gatherForOfflineGap: true });
    resolveB1(makeSyncResult({ serverTime: nowMs, syncSeq: 1 }));
    await Promise.all([p1, p2]);
    expect(sentA).toHaveLength(2);
    expect(sentA[1]?.taxReportedByClass.residential).toBe(5_000);
    expect(sentA[1]?.xpDelta).toBe(33);
    cA.dispose();

    // 2) C9(b)：未到服务端的 attempted B1 并入 lateAccrual 后在 600s 内在线首次盖章（offlineClaim: undefined），绝不误判重报
    const sentB: SyncCityInput[] = [];
    let attemptB = 0;
    const cB = createSyncController({
      cityId: 'p1_c9b',
      sessionId: 'sess-b',
      syncSeq: 0,
      money: 200_000,
      creditsApplied: 1,
      client: {
        syncCity: vi.fn((input: SyncCityInput) => {
          attemptB += 1;
          sentB.push(input);
          if (attemptB === 1) {
            return Promise.reject(
              new GameClientError({ kind: 'network', message: '未到达服务端' }),
            );
          }
          return Promise.resolve(
            makeSyncResult({
              serverTime: nowMs,
              syncSeq: sentB.length - 1,
              offlineClaim: undefined,
            }),
          );
        }),
        listCredits: vi.fn(),
      },
      kvStorage: createTestKv(),
      now: () => nowMs,
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    cB.enqueueLocalChanges({ batchId: 'b1-online', moneyDelta: -1_000, expenseReported: 1_000 });
    await cB.syncNow();
    nowMs += 30_000;
    cB.recordLocalTaxAccrual({
      moneyDelta: 4_000,
      taxByClass: { residential: 4_000, commercial: 0, industrial: 0, agricultural: 0 },
    });
    cB.recordLocalXpAccrual(18);
    await cB.syncNow(undefined, { gatherForOfflineGap: true });
    expect(sentB).toHaveLength(2);
    expect(sentB[1]?.taxReportedByClass.residential).toBe(4_000);
    expect(sentB[1]?.xpDelta).toBe(18);
    // 再次同步不应重复上报已生效的 4_000 税和 18 经验
    await cB.syncNow();
    expect(sentB).toHaveLength(3);
    expect(sentB[2]?.taxReportedByClass.residential).toBe(0);
    expect(sentB[2]?.xpDelta).toBe(0);
    cB.dispose();
  });
});
