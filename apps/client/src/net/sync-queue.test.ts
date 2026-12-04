import {
  type CitySyncResult,
  MAX_SYNC_REQUEST_BYTES,
  PROTOCOL_VERSION,
  type SyncBuilding,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { KeyValueStorage } from '../platform/types';
import { GameClientError, type SyncCityInput } from './game-client';
import {
  buildSyncQueueStorageKey,
  computeRetryBackoffMs,
  createEmptySyncChanges,
  createSyncQueue,
  splitSyncBatch,
  SYNC_RETRY_BASE_MS,
  SYNC_RETRY_MAX_MS,
  type SyncBatchDraft,
  utf8ByteLength,
} from './sync-queue';

function createMemoryKv(): KeyValueStorage & { dump: Map<string, string> } {
  const dump = new Map<string, string>();
  return {
    dump,
    get: (k) => dump.get(k) ?? null,
    set: (k, v) => {
      dump.set(k, v);
    },
    remove: (k) => {
      dump.delete(k);
    },
  };
}

function makeSyncResult(syncSeq: number): CitySyncResult {
  return {
    serverTime: 1_700_000_000_000 + syncSeq * 1_000,
    syncSeq,
    adjustDelta: 0,
    adjustPending: 0,
    cityInbox: { creditSeq: 0, portsVersion: 0, mailVersion: 0, adjustFlag: false, tollPending: 0 },
    newCredits: [],
    adResults: [],
    freeGrantRemaining: {},
    gameDate: 1,
    immediateOpResults: [],
    syncIntervalSec: 120,
  };
}

function makeDraft(overrides: Partial<SyncBatchDraft> = {}): SyncBatchDraft {
  return {
    configVersion: 1,
    moneyDelta: -10_000,
    taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
    expenseReported: 10_000,
    xpDelta: 5,
    creditsApplied: 1,
    changes: createEmptySyncChanges(),
    summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    ...overrides,
  };
}

function makeBuilding(id: number): SyncBuilding {
  return {
    id,
    type: 'residential',
    anchorX: id % 240,
    anchorY: Math.floor(id / 240) % 240,
    width: 2,
    depth: 2,
    doorRoadId: 1,
    category: 'res_apartment_standard_block',
    variant: id % 4,
    styleSeed: id * 17,
    growthCount: 1,
    density: 'low',
    stars: 1,
    residentsByEdu: [10, 5, 2, 1],
    jobsByStars: [0, 0, 0, 0],
    status: 'active',
    statusSince: 1_700_000_000_000,
  };
}

describe('SyncQueue 离线同步队列', () => {
  it('单飞锁保证同一时刻最多一个 city.sync 在途，并发 flush 合并串行执行', async () => {
    const kv = createMemoryKv();
    let syncSeq = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const resolvers: ((res: CitySyncResult) => void)[] = [];
    const sentBatches: string[] = [];

    const syncCity = vi.fn((input: SyncCityInput) => {
      sentBatches.push(input.batchId);
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise<CitySyncResult>((resolve) => {
        resolvers.push((res) => {
          inFlight -= 1;
          resolve(res);
        });
      });
    });

    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: { syncCity },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq, creditsApplied: 1 }),
      onBatchSuccess: (res) => {
        syncSeq = res.syncSeq;
      },
    });

    queue.enqueue(makeDraft({ batchId: 'batch-1' }));
    queue.enqueue(makeDraft({ batchId: 'batch-2' }));

    const p1 = queue.flush();
    const p2 = queue.flush();
    const p3 = queue.flush();

    expect(syncCity).toHaveBeenCalledTimes(1);
    expect(maxInFlight).toBe(1);
    expect(queue.getState().isSyncing).toBe(true);

    resolvers[0]?.(makeSyncResult(1));
    await vi.waitFor(() => {
      expect(syncCity).toHaveBeenCalledTimes(2);
    });
    expect(maxInFlight).toBe(1);
    expect(syncCity).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ batchId: 'batch-2', syncSeq: 1 }),
    );

    resolvers[1]?.(makeSyncResult(2));
    await Promise.all([p1, p2, p3]);

    expect(sentBatches).toEqual(['batch-1', 'batch-2']);
    expect(queue.getPendingBatches()).toHaveLength(0);
    expect(queue.getState().isSyncing).toBe(false);
    expect(kv.get(buildSyncQueueStorageKey('p1_1'))).toBeNull();
  });

  it('断网重进后按 cityId 恢复持久化离线队列，并保持稳定 batchId', async () => {
    const kv = createMemoryKv();
    const firstClient = {
      syncCity: vi.fn(() =>
        Promise.reject(new GameClientError({ kind: 'network', message: '断网' })),
      ),
    };
    const q1 = createSyncQueue({
      cityId: 'city-A',
      client: firstClient,
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 3, creditsApplied: 1 }),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });
    q1.enqueue(makeDraft({ batchId: 'stable-batch-A' }));
    await q1.flush();
    q1.dispose();

    // 另一座城市隔离存储键。
    const otherCityQ = createSyncQueue({
      cityId: 'city-B',
      client: { syncCity: vi.fn() },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-b', syncSeq: 0, creditsApplied: 0 }),
    });
    expect(otherCityQ.getPendingBatches()).toHaveLength(0);

    // 同城市重启恢复队列并携带完全相同的 batchId 成功补传。
    const recoveredSync = vi.fn(() => Promise.resolve(makeSyncResult(4)));
    const q2 = createSyncQueue({
      cityId: 'city-A',
      client: { syncCity: recoveredSync },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-2', syncSeq: 3, creditsApplied: 1 }),
    });
    expect(q2.getPendingBatches()).toHaveLength(1);
    expect(q2.getPendingBatches()[0]?.batchId).toBe('stable-batch-A');

    await q2.flush();
    expect(recoveredSync).toHaveBeenCalledWith(
      expect.objectContaining({
        cityId: 'city-A',
        batchId: 'stable-batch-A',
        sessionId: 'sess-2',
        syncSeq: 3,
      }),
    );
    expect(q2.getPendingBatches()).toHaveLength(0);
  });

  it('超过 256 KB 的大批次自动按对象列表拆分为有序分批，每批 <= 256 KB 且无丢失', () => {
    const buildings = Array.from({ length: 1_500 }, (_, i) => makeBuilding(i + 1));
    const draft = makeDraft({
      batchId: 'huge-offline',
      moneyDelta: 55_000,
      xpDelta: 88,
      changes: {
        ...createEmptySyncChanges(),
        buildingsUpsert: buildings,
        zonePatches: [{ start: 0, count: 16, zone: 'residential', densityCap: 'medium' }],
        roadsUpsert: [
          { id: 9001, grade: 'two_lane', elevated: false, tiles: [1, 2, 3], length: 3 },
        ],
      },
    });

    const parts = splitSyncBatch({
      cityId: 'p1_1',
      draft,
      baseBatchId: 'huge-offline',
      sentAt: 1_700_000_000_000,
    });

    expect(parts.length).toBeGreaterThan(1);
    const collectedBuildingIds: number[] = [];
    let totalZonePatches = 0;
    let totalRoads = 0;

    parts.forEach((part, idx) => {
      expect(part.partIndex).toBe(idx + 1);
      expect(part.partCount).toBe(parts.length);
      expect(part.batchId).toBe(`huge-offline:p${String(idx + 1)}`);
      const serialized = JSON.stringify({
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        sessionId: 'sess-demo',
        syncSeq: idx,
        ...part,
      });
      expect(utf8ByteLength(serialized)).toBeLessThanOrEqual(MAX_SYNC_REQUEST_BYTES);
      for (const b of part.changes.buildingsUpsert) collectedBuildingIds.push(b.id);
      totalZonePatches += part.changes.zonePatches.length;
      totalRoads += part.changes.roadsUpsert.length;
    });

    expect(collectedBuildingIds).toHaveLength(1_500);
    expect(collectedBuildingIds[0]).toBe(1);
    expect(collectedBuildingIds[1_499]).toBe(1_500);
    expect(totalZonePatches).toBe(1);
    expect(totalRoads).toBe(1);
    // 资金和经验差量归并到最后一批上报，避免前序分批重复计账。
    expect(parts[0]?.moneyDelta).toBe(0);
    expect(parts[parts.length - 1]?.moneyDelta).toBe(55_000);
    expect(parts[parts.length - 1]?.xpDelta).toBe(88);
  });

  it('可重试错误按 2s→4s→8s→16s→32s→60s 封顶指数退避，resetBackoffAndFlush 立即重试', async () => {
    expect(computeRetryBackoffMs(1, () => 0)).toBe(SYNC_RETRY_BASE_MS);
    expect(computeRetryBackoffMs(2, () => 0)).toBe(4_000);
    expect(computeRetryBackoffMs(3, () => 0)).toBe(8_000);
    expect(computeRetryBackoffMs(4, () => 0)).toBe(16_000);
    expect(computeRetryBackoffMs(5, () => 0)).toBe(32_000);
    expect(computeRetryBackoffMs(6, () => 0)).toBe(SYNC_RETRY_MAX_MS);
    expect(computeRetryBackoffMs(9, () => 0)).toBe(SYNC_RETRY_MAX_MS);

    const scheduled: { delay: number; fn: () => void }[] = [];
    const cancelled: unknown[] = [];
    const retryDelays: number[] = [];
    let callCount = 0;

    const syncCity = vi.fn<(input: SyncCityInput) => Promise<CitySyncResult>>(() => {
      callCount += 1;
      if (callCount <= 6) {
        return Promise.reject(
          new GameClientError({
            kind: 'server',
            code: callCount === 1 ? 'MAINTENANCE' : 'RATE_LIMITED',
            maintenanceUntil: callCount === 1 ? '18:00' : undefined,
            requestId: `r-${String(callCount)}`,
            message: 'retryable',
          }),
        );
      }
      return Promise.resolve(makeSyncResult(1));
    });

    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: { syncCity },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
      jitterMs: () => 0,
      scheduleTimeout: (fn, delay) => {
        const entry = { delay, fn };
        scheduled.push(entry);
        return entry;
      },
      cancelTimeout: (handle) => {
        cancelled.push(handle);
      },
      onRetryScheduled: (_err, delayMs) => {
        retryDelays.push(delayMs);
      },
    });

    queue.enqueue(makeDraft({ batchId: 'retry-batch' }));
    await queue.flush();
    for (let i = 0; i < 5; i += 1) {
      const next = scheduled[scheduled.length - 1];
      next?.fn();
      await vi.waitFor(() => {
        expect(retryDelays).toHaveLength(i + 2);
      });
    }

    expect(retryDelays).toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000]);
    // 每次重试都携带完全一致的 batchId。
    for (const call of syncCity.mock.calls) {
      expect(call[0].batchId).toBe('retry-batch');
    }

    // 前台唤醒或网络恢复调用 resetBackoffAndFlush，取消旧定时器并立刻成功补发。
    await queue.resetBackoffAndFlush();
    expect(cancelled.length).toBeGreaterThan(0);
    expect(queue.getPendingBatches()).toHaveLength(0);
    expect(queue.getState().retryAttempt).toBe(0);
  });

  it('不可重试错误立即停止重试并回调上层；CITY_ENDED 清空该城持久化队列', async () => {
    const fatalCodes = [
      'SESSION_EXPIRED',
      'CITY_ENDED',
      'CLIENT_OUTDATED',
      'CONFIG_OUTDATED',
      'UNAUTHORIZED',
      'ACCOUNT_RESTRICTED',
    ] as const;

    for (const code of fatalCodes) {
      const kv = createMemoryKv();
      const scheduleTimeout = vi.fn();
      const onFatalError = vi.fn();
      const queue = createSyncQueue({
        cityId: `city-${code}`,
        client: {
          syncCity: vi.fn(() =>
            Promise.reject(
              new GameClientError({ kind: 'server', code, requestId: 'f1', message: code }),
            ),
          ),
        },
        storage: kv,
        getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
        scheduleTimeout,
        onFatalError,
      });

      queue.enqueue(makeDraft({ batchId: `b-${code}` }));
      await queue.flush();

      expect(scheduleTimeout).not.toHaveBeenCalled();
      expect(onFatalError).toHaveBeenCalledTimes(1);
      expect(onFatalError).toHaveBeenCalledWith(
        expect.objectContaining({ code, retryable: false }),
        expect.objectContaining({ batchId: `b-${code}` }),
      );

      if (code === 'CITY_ENDED') {
        expect(queue.getPendingBatches()).toHaveLength(0);
        expect(kv.get(buildSyncQueueStorageKey(`city-${code}`))).toBeNull();
      } else {
        expect(queue.getPendingBatches()).toHaveLength(1);
      }
    }
  });
});
