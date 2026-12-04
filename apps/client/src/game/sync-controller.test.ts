import type { CitySyncResult, PendingCredit } from '@city-link/protocol';
import { createInitialCitySave, encodeCitySave } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { GameClientError, type SyncCityInput } from '../net/game-client';
import type { SaveBinaryStorage, SaveCloudStorage, SaveKvStorage } from './save-manager';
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
});
