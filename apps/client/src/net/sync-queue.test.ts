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
  isLateAccrualIgnored,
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

  it('拆批按成本估算器分摊中间批费用避免双扣，并支持拆分 *Remove、constructionsCancel 与超大 baselineRebuild', () => {
    const buildings = Array.from({ length: 1_500 }, (_, i) => makeBuilding(i + 1));
    const buildingsRemove = Array.from({ length: 2_300 }, (_, i) => i + 1);
    const cancelledIds = Array.from({ length: 650 }, (_, i) => i + 1);
    const borderCancelled = Array.from({ length: 120 }, (_, i) => i + 10_000);
    const draft = makeDraft({
      batchId: 'alloc-and-remove',
      moneyDelta: -40_000,
      expenseReported: 100_000,
      taxReportedByClass: { residential: 60_000, commercial: 0, industrial: 0, agricultural: 0 },
      xpDelta: 42,
      changes: {
        ...createEmptySyncChanges(),
        buildingsUpsert: buildings,
        buildingsRemove,
        constructionsCancel: {
          cancelledIds,
          clientCancelledBorderConstructionIds: borderCancelled,
        },
        roadsUpsert: [
          { id: 1, grade: 'two_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 },
        ],
      },
    });

    // 模拟成本估算器：每条 road 计 15_000，每栋楼计 100。
    const parts = splitSyncBatch({
      cityId: 'p1_1',
      draft,
      baseBatchId: 'alloc-and-remove',
      sentAt: 1_700_000_000_000,
      estimateChangesBuildCost: (changes) =>
        changes.roadsUpsert.length * 15_000 + changes.buildingsUpsert.length * 100,
    });

    expect(parts.length).toBeGreaterThan(2);
    let totalMoneyDelta = 0;
    let totalExpense = 0;
    let totalRemoved = 0;
    let totalCancelled = 0;
    let totalBorderCancelled = 0;

    for (const part of parts) {
      // 最坏情况 64 字符 sessionId、3 位 partIndex/partCount、10 位 creditsApplied 严格 <= 256 KB。
      const worstPayload = JSON.stringify({
        action: 'city.sync',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        sessionId: 's'.repeat(64),
        syncSeq: 999_999_999,
        ...part,
        partIndex: 999,
        partCount: 999,
        creditsApplied: 9_999_999_999,
      });
      expect(utf8ByteLength(worstPayload)).toBeLessThanOrEqual(MAX_SYNC_REQUEST_BYTES);
      expect(part.changes.buildingsRemove.length).toBeLessThanOrEqual(2_000);
      expect(part.changes.constructionsCancel.cancelledIds.length).toBeLessThanOrEqual(500);
      totalMoneyDelta += part.moneyDelta;
      totalExpense += part.expenseReported;
      totalRemoved += part.changes.buildingsRemove.length;
      totalCancelled += part.changes.constructionsCancel.cancelledIds.length;
      totalBorderCancelled +=
        part.changes.constructionsCancel.clientCancelledBorderConstructionIds.length;
    }

    // 资金和支出精确守恒，零双扣、零税收清零。
    expect(totalMoneyDelta).toBe(-40_000);
    expect(totalExpense).toBe(100_000);
    expect(parts[parts.length - 1]?.taxReportedByClass.residential).toBe(60_000);
    expect(totalRemoved).toBe(2_300);
    expect(totalCancelled).toBe(650);
    expect(totalBorderCancelled).toBe(120);

    // 超大 baselineRebuild.fullChanges 仅第 1 批带 baselineRebuild，后续分批作为普通增量 changes 叠加不覆盖前批。
    const rebuildParts = splitSyncBatch({
      cityId: 'p1_1',
      draft: makeDraft({
        moneyDelta: 0,
        expenseReported: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        xpDelta: 0,
        changes: createEmptySyncChanges(),
        baselineRebuild: {
          saveHash: 'a'.repeat(64),
          creditsApplied: 2,
          fullChanges: {
            ...createEmptySyncChanges(),
            zonePatches: [{ start: 0, count: 64, zone: 'residential', densityCap: 'low' }],
            buildingsUpsert: buildings,
          },
        },
      }),
      baseBatchId: 'rebuild-huge',
      sentAt: 1_700_000_000_000,
    });
    expect(rebuildParts.length).toBeGreaterThan(1);
    expect(rebuildParts[0]?.baselineRebuild).toBeDefined();
    expect(rebuildParts[0]?.baselineRebuild?.fullChanges.zonePatches).toHaveLength(1);
    let totalRebuildBuildings = 0;
    rebuildParts.forEach((part, idx) => {
      expect(part.partIndex).toBe(idx + 1);
      expect(part.partCount).toBe(rebuildParts.length);
      expect(part.moneyDelta).toBe(0);
      expect(part.expenseReported).toBe(0);
      expect(part.xpDelta).toBe(0);
      expect(part.taxReportedByClass).toEqual({
        residential: 0,
        commercial: 0,
        industrial: 0,
        agricultural: 0,
      });
      expect(
        utf8ByteLength(
          JSON.stringify({
            action: 'city.sync',
            protocolVersion: PROTOCOL_VERSION,
            cityId: 'p1_1',
            sessionId: 's'.repeat(64),
            syncSeq: 999_999_999,
            ...part,
          }),
        ),
      ).toBeLessThanOrEqual(MAX_SYNC_REQUEST_BYTES);
      if (idx === 0) {
        expect(part.baselineRebuild).toBeDefined();
        expect(part.changes.buildingsUpsert).toHaveLength(0);
        totalRebuildBuildings += part.baselineRebuild?.fullChanges.buildingsUpsert.length ?? 0;
      } else {
        expect(part.baselineRebuild).toBeUndefined();
        totalRebuildBuildings += part.changes.buildingsUpsert.length;
      }
    });
    expect(totalRebuildBuildings).toBe(1_500);
  });

  it('并发 clear + enqueue(B) 绝不误删新批次，dispose 后拒绝入队，cancelRetry 取消退避定时', async () => {
    let resolveFirst: (res: CitySyncResult) => void = () => undefined;
    const syncCity = vi
      .fn<(input: SyncCityInput) => Promise<CitySyncResult>>()
      .mockImplementationOnce(
        () =>
          new Promise<CitySyncResult>((resolve) => {
            resolveFirst = resolve;
          }),
      )
      .mockRejectedValueOnce(new GameClientError({ kind: 'network', message: 'offline' }));

    const cancelled: unknown[] = [];
    const queue = createSyncQueue({
      cityId: 'p1_race',
      client: { syncCity },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
      scheduleTimeout: (_fn, delay) => ({ delay }),
      cancelTimeout: (handle) => {
        cancelled.push(handle);
      },
    });

    queue.enqueue(makeDraft({ batchId: 'batch-A' }));
    const flushTask = queue.flush();
    // 请求 A 在途时执行 clear 并入队新批次 B。
    queue.clear();
    queue.enqueue(makeDraft({ batchId: 'batch-B' }));

    resolveFirst(makeSyncResult(1));
    await flushTask;

    // 批次 B 必须被保留并随后尝试发送（在 mock 第 2 次失败后仍在队列中），而非被 A 的成功回调误删。
    expect(queue.getPendingBatches().map((b) => b.batchId)).toEqual(['batch-B']);
    expect(syncCity).toHaveBeenCalledTimes(2);
    expect(syncCity).toHaveBeenNthCalledWith(2, expect.objectContaining({ batchId: 'batch-B' }));

    // cancelRetry 立即清理待触发退避定时器。
    const beforeCancel = cancelled.length;
    queue.cancelRetry();
    expect(cancelled.length).toBe(beforeCancel + 1);

    // dispose 后 enqueue 返回空且不再入队。
    queue.dispose();
    expect(queue.enqueue(makeDraft({ batchId: 'batch-C' }))).toEqual([]);
  });

  it('旧批次在途期间 clear + enqueue(baselineBatch) + flush：丢弃过期响应与错误并立即发出新队头', async () => {
    const scenarios = ['stale_success_with_adjust', 'stale_sync_conflict'] as const;

    for (const scenario of scenarios) {
      let resolveOld!: (res: CitySyncResult) => void;
      let rejectOld!: (err: unknown) => void;
      const syncCity = vi
        .fn<(input: SyncCityInput) => Promise<CitySyncResult>>()
        .mockImplementationOnce(
          () =>
            new Promise<CitySyncResult>((resolve, reject) => {
              resolveOld = resolve;
              rejectOld = reject;
            }),
        )
        .mockResolvedValueOnce(makeSyncResult(5));

      const onBatchSuccess = vi.fn();
      const onFatalError = vi.fn();
      const onRetryScheduled = vi.fn();
      const queue = createSyncQueue({
        cityId: `p1_gen_${scenario}`,
        client: { syncCity },
        storage: createMemoryKv(),
        getContext: () => ({ sessionId: 'sess-1', syncSeq: 2, creditsApplied: 1 }),
        onBatchSuccess,
        onFatalError,
        onRetryScheduled,
      });

      queue.enqueue(makeDraft({ batchId: 'old-stale' }));
      const firstFlush = queue.flush();

      // 旧请求仍在途时，重建基线清空队列并入队 baselineBatch 后调用 flush
      queue.clear();
      queue.enqueue(
        makeDraft({
          batchId: 'baseline-fresh',
          moneyDelta: 0,
          expenseReported: 0,
          xpDelta: 0,
          baselineRebuild: {
            saveHash: 'd'.repeat(64),
            creditsApplied: 1,
            fullChanges: createEmptySyncChanges(),
          },
        }),
      );
      const secondFlush = queue.flush();

      if (scenario === 'stale_success_with_adjust') {
        resolveOld({ ...makeSyncResult(3), adjustDelta: -500_000 });
      } else {
        rejectOld(
          new GameClientError({
            kind: 'server',
            code: 'SYNC_CONFLICT',
            requestId: 'req-stale',
            message: 'sync conflict',
          }),
        );
      }

      await Promise.all([firstFlush, secondFlush]);

      expect(syncCity).toHaveBeenCalledTimes(2);
      expect(syncCity).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ batchId: 'baseline-fresh' }),
      );
      expect(onFatalError).not.toHaveBeenCalled();
      expect(onRetryScheduled).not.toHaveBeenCalled();
      expect(onBatchSuccess).toHaveBeenCalledTimes(1);
      expect(onBatchSuccess).toHaveBeenCalledWith(
        expect.objectContaining({ syncSeq: 5, adjustDelta: 0 }),
        expect.objectContaining({ batchId: 'baseline-fresh' }),
      );
      expect(queue.getPendingBatches()).toHaveLength(0);
    }
  });

  it('baselineRebuild 拆批保留全量路网/设施/分区在第 1 批，后续分批仅含 0 造价 buildingsUpsert', () => {
    const buildings = Array.from({ length: 1_500 }, (_, i) => makeBuilding(i + 1));
    const mixedParts = splitSyncBatch({
      cityId: 'p1_1',
      draft: makeDraft({
        moneyDelta: 0,
        expenseReported: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        xpDelta: 0,
        changes: createEmptySyncChanges(),
        baselineRebuild: {
          saveHash: 'b'.repeat(64),
          creditsApplied: 1,
          fullChanges: {
            ...createEmptySyncChanges(),
            zonePatches: [{ start: 0, count: 64, zone: 'residential', densityCap: 'low' }],
            roadsUpsert: [
              { id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 },
            ],
            railsUpsert: [{ id: 20, tiles: [10, 11, 12], length: 3 }],
            objectsUpsert: [
              {
                id: 30,
                kind: 'public_service',
                subtype: 'hospital',
                level: 1,
                anchorX: 5,
                anchorY: 5,
                width: 3,
                depth: 3,
                status: 'active',
                startedAt: 1_700_000_000_000,
                finishAt: 1_700_000_180_000,
              },
            ],
            buildingsUpsert: buildings,
          },
        },
      }),
      baseBatchId: 'rb-keep-non-buildings',
      sentAt: 1_700_000_000_000,
    });

    expect(mixedParts.length).toBeGreaterThan(1);
    const headFull = mixedParts[0]?.baselineRebuild?.fullChanges;
    expect(headFull?.zonePatches).toHaveLength(1);
    expect(headFull?.roadsUpsert).toHaveLength(1);
    expect(headFull?.railsUpsert).toHaveLength(1);
    expect(headFull?.objectsUpsert).toHaveLength(1);
    for (const overflowPart of mixedParts.slice(1)) {
      expect(overflowPart.baselineRebuild).toBeUndefined();
      expect(overflowPart.changes.zonePatches).toHaveLength(0);
      expect(overflowPart.changes.roadsUpsert).toHaveLength(0);
      expect(overflowPart.changes.railsUpsert).toHaveLength(0);
      expect(overflowPart.changes.objectsUpsert).toHaveLength(0);
      expect(overflowPart.changes.constructionsUpsert).toHaveLength(0);
      expect(overflowPart.changes.buildingsUpsert.length).toBeGreaterThan(0);
    }
  });

  it('baselineRebuild 非建筑实体自身超 256 KB 时直出单批空 fullChanges，绝不拆作普通增量 changes', () => {
    const hugeRoads = Array.from({ length: 1_800 }, (_, i) => ({
      id: i + 1,
      grade: 'highway' as const,
      elevated: true,
      tiles: Array.from({ length: 20 }, (__, k) => i * 20 + k),
      length: 20,
    }));
    const fallbackParts = splitSyncBatch({
      cityId: 'p1_1',
      draft: makeDraft({
        moneyDelta: 0,
        expenseReported: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        xpDelta: 0,
        changes: createEmptySyncChanges(),
        baselineRebuild: {
          saveHash: 'c'.repeat(64),
          creditsApplied: 2,
          fullChanges: {
            ...createEmptySyncChanges(),
            roadsUpsert: hugeRoads,
            buildingsUpsert: [makeBuilding(1)],
          },
        },
      }),
      baseBatchId: 'rb-huge-non-buildings',
      sentAt: 1_700_000_000_000,
    });

    expect(fallbackParts).toHaveLength(1);
    expect(fallbackParts[0]?.partIndex).toBe(1);
    expect(fallbackParts[0]?.partCount).toBe(1);
    expect(fallbackParts[0]?.baselineRebuild).toEqual({
      saveHash: 'c'.repeat(64),
      creditsApplied: 2,
      fullChanges: createEmptySyncChanges(),
    });
    expect(fallbackParts[0]?.changes.roadsUpsert).toHaveLength(0);
    expect(fallbackParts[0]?.changes.buildingsUpsert).toHaveLength(0);
  });

  it('队列合并：10 秒全额撤销抵消未发创建批次（含 5s 完工刷新）并移除空批次，不影响无关操作', () => {
    const kv = createMemoryKv();
    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: { syncCity: vi.fn() },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
    });

    // 先入队一笔无关操作（不应受影响）
    queue.enqueue(
      makeDraft({
        batchId: 'unrelated-1',
        moneyDelta: -4_000,
        expenseReported: 4_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 1, grade: 'two_lane', elevated: false, tiles: [10], length: 1 }],
        },
      }),
    );

    // 建路批次（t=10s）
    queue.enqueue(
      makeDraft({
        batchId: 'build-road-2',
        moneyDelta: -16_000,
        expenseReported: 16_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 2, grade: 'two_lane', elevated: false, tiles: [20, 21, 22, 23], length: 4 },
          ],
          constructionsUpsert: [
            {
              id: 201,
              objectId: 2,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 16_000,
              startedAt: 10_000,
              finishAt: 15_000,
              undoUntil: 20_000,
            },
          ],
        },
      }),
    );

    // 中间插入 5s 完工后的纯状态刷新批次（t=16s）
    queue.enqueue(
      makeDraft({
        batchId: 'complete-road-2',
        moneyDelta: 0,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 2, grade: 'two_lane', elevated: false, tiles: [20, 21, 22, 23], length: 4 },
          ],
        },
      }),
    );
    expect(queue.getPendingBatches()).toHaveLength(3);

    // 10 秒内撤销（t=18s）：建路批次与完工刷新批次一并抵消移除，不产生新的取消批次
    const emitted = queue.enqueue(
      makeDraft({
        batchId: 'undo-road-2',
        moneyDelta: 16_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [2],
          constructionsCancel: { cancelledIds: [201], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted).toHaveLength(0);
    expect(queue.getPendingBatches().map((b) => b.batchId)).toEqual(['unrelated-1']);
  });

  it('队列合并：D8 按比例取消移除未发工单与新建道路，保留净扣款与净支出；严禁触碰 inFlight 批次', async () => {
    const kv = createMemoryKv();
    let resolveInFlight: ((res: CitySyncResult) => void) | null = null;
    const sent: SyncCityInput[] = [];
    const syncCity = vi.fn((input: SyncCityInput) => {
      sent.push(input);
      if (sent.length === 1) {
        return new Promise<CitySyncResult>((resolve) => {
          resolveInFlight = resolve;
        });
      }
      return Promise.resolve(makeSyncResult(sent.length));
    });

    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: { syncCity },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: sent.length, creditsApplied: 1 }),
    });

    // 批次 1：将被 flush 设为 inFlight
    queue.enqueue(
      makeDraft({
        batchId: 'inflight-build',
        moneyDelta: -40_000,
        expenseReported: 40_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2, 3, 4], length: 4 },
          ],
          constructionsUpsert: [
            {
              id: 1001,
              objectId: 10,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: 40_000,
              startedAt: 1_000,
              finishAt: 31_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );

    // 批次 2：未发送的离线四车道建造（40,000）
    queue.enqueue(
      makeDraft({
        batchId: 'offline-build',
        moneyDelta: -40_000,
        expenseReported: 40_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 11, grade: 'four_lane', elevated: false, tiles: [5, 6, 7, 8], length: 4 },
          ],
          constructionsUpsert: [
            {
              id: 1002,
              objectId: 11,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: 40_000,
              startedAt: 2_000,
              finishAt: 32_000,
              undoUntil: 12_000,
            },
          ],
        },
      }),
    );

    const flushPromise = queue.flush();
    expect(syncCity).toHaveBeenCalledTimes(1);

    // 对未发送的批次 2 执行 D8 按比例取消（退 20,000）-> 就地合并为净扣款 -20,000、无工单无路段
    const emittedD8 = queue.enqueue(
      makeDraft({
        batchId: 'd8-cancel-1002',
        moneyDelta: 20_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [11],
          constructionsCancel: { cancelledIds: [1002], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emittedD8).toHaveLength(0);
    const pendingMid = queue.getPendingBatches();
    expect(pendingMid[1]).toMatchObject({
      batchId: 'offline-build',
      moneyDelta: -20_000,
      expenseReported: 20_000,
    });
    expect(pendingMid[1]?.changes.roadsUpsert).toEqual([]);
    expect(pendingMid[1]?.changes.constructionsUpsert).toEqual([]);

    // 对正在 inFlight 的批次 1 执行撤销 -> 绝不篡改批次 1，撤销批次正常排入队尾等待紧接发送
    const emittedInFlightUndo = queue.enqueue(
      makeDraft({
        batchId: 'undo-inflight-1001',
        moneyDelta: 40_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [10],
          constructionsCancel: { cancelledIds: [1001], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emittedInFlightUndo).toHaveLength(1);
    expect(emittedInFlightUndo[0]?.batchId).toBe('undo-inflight-1001');

    (resolveInFlight as ((res: CitySyncResult) => void) | null)?.(makeSyncResult(1));
    await flushPromise;
    expect(sent.map((s) => s.batchId)).toEqual([
      'inflight-build',
      'offline-build',
      'undo-inflight-1001',
    ]);
  });

  it('携带 saveHeader 的压楼建路/拆分换级/拆除批次在 10 秒撤销后保留纯 saveHeader 空批且不丢失云档头；部分取消严禁丢弃实体恢复', () => {
    const kv = createMemoryKv();
    const queue = createSyncQueue({
      cityId: 'p1_hdr',
      client: { syncCity: vi.fn() },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
    });

    const saveHeader = {
      saveSeq: 1,
      saveFile: 'saves/p1_hdr/full.ctsv.gz',
      saveHash: 'a'.repeat(64),
      saveMoney: 484_000,
      schemaVersion: 2,
      configVersion: 1,
    };

    // 1) 携带 saveHeader 的压楼建路批次 + 10 秒撤销 -> 实体与资金抵消，保留纯 saveHeader 空批次
    queue.enqueue(
      makeDraft({
        batchId: 'expro-with-hdr',
        moneyDelta: -16_000,
        expenseReported: 16_000,
        xpDelta: 0,
        saveHeader,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 20, grade: 'two_lane', elevated: false, tiles: [10, 11, 12, 13], length: 4 },
          ],
          buildingsUpsert: [{ ...makeBuilding(500), status: 'vacating' }],
          constructionsUpsert: [
            {
              id: 2001,
              objectId: 20,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 16_000,
              startedAt: 1_000,
              finishAt: 121_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );
    const emittedUndo = queue.enqueue(
      makeDraft({
        batchId: 'undo-expro',
        moneyDelta: 16_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [20],
          buildingsUpsert: [{ ...makeBuilding(500), status: 'active' }],
          constructionsCancel: { cancelledIds: [2001], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emittedUndo).toHaveLength(0);
    const pending1 = queue.getPendingBatches();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]).toMatchObject({
      batchId: 'expro-with-hdr',
      moneyDelta: 0,
      expenseReported: 0,
      saveHeader,
    });
    expect(pending1[0]?.changes.roadsUpsert).toEqual([]);
    expect(pending1[0]?.changes.buildingsUpsert).toEqual([]);
    expect(pending1[0]?.changes.constructionsUpsert).toEqual([]);

    // 2) applyPartialCancelToTarget 硬守卫：若目标批次含税收/经验无法走全批次抵消，而撤销草稿携带实体恢复（buildingsUpsert / roadsUpsert / objectsUpsert），必须 passthrough 绝不丢弃实体恢复
    queue.clear();
    queue.enqueue(
      makeDraft({
        batchId: 'mixed-tax-and-split',
        moneyDelta: -10_000,
        expenseReported: 12_000,
        taxReportedByClass: { residential: 2_000, commercial: 0, industrial: 0, agricultural: 0 },
        xpDelta: 5,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [1],
          roadsUpsert: [
            { id: 2, grade: 'two_lane', elevated: false, tiles: [10, 11], length: 2 },
            { id: 3, grade: 'two_lane', elevated: false, tiles: [12, 13], length: 2 },
          ],
          constructionsUpsert: [
            {
              id: 3001,
              objectId: 3,
              kind: 'upgrade',
              fromLevel: 1,
              toLevel: 2,
              paid: 12_000,
              startedAt: 1_000,
              finishAt: 19_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );
    const passthroughDraft = queue.enqueue(
      makeDraft({
        batchId: 'undo-split-restore',
        moneyDelta: 12_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [2, 3],
          roadsUpsert: [
            { id: 1, grade: 'two_lane', elevated: false, tiles: [10, 11, 12, 13], length: 4 },
          ],
          constructionsCancel: { cancelledIds: [3001], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(passthroughDraft).toHaveLength(1);
    expect(queue.getPendingBatches().map((b) => b.batchId)).toEqual([
      'mixed-tax-and-split',
      'undo-split-restore',
    ]);
  });

  it('rolledBackForestTiles 精确扣减待发队列 clearedForestTiles，含桥四车道 D8 按比例取消不误清零', () => {
    const kv = createMemoryKv();
    const queue = createSyncQueue({
      cityId: 'p1_bridge_forest',
      client: { syncCity: vi.fn() },
      storage: kv,
      clearForestPerTile: 1_500,
      estimateChangesBuildCost: () => 100_000, // 无地形平地估值偏低，若盲猜会误将 6 格森林清零
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
    });

    // 4 格桥 (100,000) + 6 格平地森林四车道 (60,000 + 9,000) = 169,000
    queue.enqueue(
      makeDraft({
        batchId: 'bridge-forest-build',
        moneyDelta: -169_000,
        expenseReported: 169_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            {
              id: 88,
              grade: 'four_lane',
              elevated: false,
              tiles: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
              length: 10,
            },
          ],
          constructionsUpsert: [
            {
              id: 8801,
              objectId: 88,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: 169_000,
              startedAt: 1_000,
              finishAt: 49_000,
              undoUntil: 11_000,
            },
          ],
          clearedForestTiles: 6,
        },
      }),
    );

    // 第 12 秒 D8 取消退 126,750（<= 160,000 纯路造价下限），模拟层精确告知 rolledBackForestTiles: 0
    const emitted = queue.enqueue(
      makeDraft({
        batchId: 'd8-cancel-bridge-forest',
        moneyDelta: 126_750,
        expenseReported: 0,
        xpDelta: 0,
        rolledBackForestTiles: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [88],
          constructionsCancel: { cancelledIds: [8801], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted).toHaveLength(0);
    const merged = queue.getPendingBatches()[0];
    expect(merged).toMatchObject({
      batchId: 'bridge-forest-build',
      moneyDelta: -42_250,
      expenseReported: 42_250,
    });
    expect(merged?.changes.clearedForestTiles).toBe(6);
  });

  it('含 zonePatches 的批次或取消草稿严禁被合并抵消，完整保留分区补丁顺序', () => {
    const queue = createSyncQueue({
      cityId: 'p1_zone_no_coalesce',
      client: { syncCity: vi.fn().mockResolvedValue(makeSyncResult(1)) },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
    });

    queue.enqueue(
      makeDraft({
        batchId: 'zone-and-construction',
        moneyDelta: -5_000,
        expenseReported: 5_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          zonePatches: [{ start: 100, count: 9, zone: 'residential', densityCap: 'low' }],
          constructionsUpsert: [
            {
              id: 9001,
              objectId: 901,
              kind: 'demolish',
              fromLevel: 0,
              toLevel: 0,
              paid: 0,
              startedAt: 1_000,
              finishAt: 11_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );

    // 取消工单草稿命中含 zonePatches 的目标批次：不得抵消原批次，也不得破坏 zonePatches。
    const emitted1 = queue.enqueue(
      makeDraft({
        batchId: 'cancel-9001',
        moneyDelta: 0,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          constructionsCancel: { cancelledIds: [9001], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted1).toHaveLength(1);
    expect(queue.getPendingBatches()).toHaveLength(2);
    expect(queue.getPendingBatches()[0]?.changes.zonePatches).toEqual([
      { start: 100, count: 9, zone: 'residential', densityCap: 'low' },
    ]);

    // 含 zonePatches 的撤销草稿也不得进入抵消，按序入队。
    const emitted2 = queue.enqueue(
      makeDraft({
        batchId: 'zone-undo-with-patch',
        moneyDelta: 5_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          zonePatches: [],
          constructionsCancel: { cancelledIds: [9001], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted2).toHaveLength(1);
    expect(queue.getPendingBatches()).toHaveLength(3);
  });

  it('缺陷 8：划区后队列中已有落在该分区格内的 buildingsUpsert 时，拒绝剪枝抵消以防服务端孤儿楼脱节', () => {
    const kv = createMemoryKv();
    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: { syncCity: vi.fn() },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
    });

    // Batch 1: 划区 (x=10..11, y=10..11) -> start = 10*256+10 = 2570, count=2; 2826, count=2
    queue.enqueue(
      makeDraft({
        batchId: 'zone-brush-1',
        moneyDelta: -4_000,
        expenseReported: 4_000,
        xpDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        changes: {
          ...createEmptySyncChanges(),
          zonePatches: [
            { start: 10 * 256 + 10, count: 2, zone: 'residential', densityCap: 'low' },
            { start: 11 * 256 + 10, count: 2, zone: 'residential', densityCap: 'low' },
          ],
          constructionsUpsert: [
            {
              id: 500,
              objectId: 500,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 4_000,
              startedAt: 1_000,
              finishAt: 11_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );

    // Batch 2: 跨整点在该分区格内长出新楼 (10,10, 2×2)
    queue.enqueue(
      makeDraft({
        batchId: 'hourly-growth-1',
        moneyDelta: 0,
        expenseReported: 0,
        xpDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        changes: {
          ...createEmptySyncChanges(),
          buildingsUpsert: [
            {
              ...makeBuilding(900),
              anchorX: 10,
              anchorY: 10,
              width: 2,
              depth: 2,
              status: 'constructing',
            },
          ],
        },
      }),
    );

    // Batch 3: 10 秒内撤销划区（即使未带 buildingsRemove，也必须因后续批次 buildingsUpsert 重叠而拒绝抵消）
    const undoEmitted = queue.enqueue(
      makeDraft({
        batchId: 'zone-undo-1',
        moneyDelta: 4_000,
        expenseReported: 0,
        xpDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        changes: {
          ...createEmptySyncChanges(),
          zonePatches: [
            { start: 10 * 256 + 10, count: 2, zone: 'none', densityCap: 'low' },
            { start: 11 * 256 + 10, count: 2, zone: 'none', densityCap: 'low' },
          ],
          constructionsCancel: { cancelledIds: [500], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(undoEmitted).toHaveLength(1);
    expect(queue.getPendingBatches().map((b) => b.batchId)).toEqual([
      'zone-brush-1',
      'hourly-growth-1',
      'zone-undo-1',
    ]);
  });

  it('多批离线队列 attachTaxToHeadBatch 仅更新队尾预算且不向前倒灌覆盖前序批次历史预算', async () => {
    const sent: SyncCityInput[] = [];
    const queue = createSyncQueue({
      cityId: 'p1_budget_tail',
      client: {
        syncCity: vi.fn((input: SyncCityInput) => {
          sent.push(input);
          return Promise.resolve(makeSyncResult(sent.length));
        }),
      },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: sent.length, creditsApplied: 0 }),
    });

    const oldBudget = {
      police: 'low',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    } as const;
    const latestBudget = {
      police: 'high',
      fire: 'high',
      hospital: 'normal',
      school: 'low',
    } as const;

    queue.enqueue(makeDraft({ batchId: 'b1', budgetByService: oldBudget }));
    queue.enqueue(makeDraft({ batchId: 'b2', budgetByService: oldBudget }));

    const attached = queue.attachTaxToHeadBatch({
      moneyDelta: 500,
      taxReportedByClass: { residential: 500, commercial: 0, industrial: 0, agricultural: 0 },
      budgetByService: latestBudget,
    });
    expect(attached).toBe(true);

    await queue.flush();
    expect(sent).toHaveLength(2);
    expect(sent[0]?.budgetByService).toEqual(oldBudget);
    expect(sent[1]?.budgetByService).toEqual(latestBudget);
  });

  it('短工期完工刷新批带 budgetByService 时仍可被 10 秒撤销抵消，并保留最新预算', () => {
    const queue = createSyncQueue({
      cityId: 'p1_budget_completion_undo',
      client: { syncCity: vi.fn() },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
    });

    const budgetA = {
      police: 'normal',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    } as const;
    const budgetB = {
      police: 'high',
      fire: 'normal',
      hospital: 'normal',
      school: 'normal',
    } as const;

    queue.enqueue(
      makeDraft({
        batchId: 'unrelated-keep',
        moneyDelta: -4_000,
        expenseReported: 4_000,
        xpDelta: 0,
        budgetByService: budgetA,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 1, grade: 'two_lane', elevated: false, tiles: [10], length: 1 }],
        },
      }),
    );
    queue.enqueue(
      makeDraft({
        batchId: 'build-short',
        moneyDelta: -8_000,
        expenseReported: 8_000,
        xpDelta: 0,
        budgetByService: budgetA,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 2, grade: 'two_lane', elevated: false, tiles: [20, 21], length: 2 }],
          constructionsUpsert: [
            {
              id: 201,
              objectId: 2,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 8_000,
              startedAt: 10_000,
              finishAt: 15_000,
              undoUntil: 20_000,
            },
          ],
        },
      }),
    );
    // 5 秒完工刷新批同样携带 budgetByService
    queue.enqueue(
      makeDraft({
        batchId: 'complete-short',
        moneyDelta: 0,
        expenseReported: 0,
        xpDelta: 0,
        budgetByService: budgetB,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 2, grade: 'two_lane', elevated: false, tiles: [20, 21], length: 2 }],
        },
      }),
    );

    const emitted = queue.enqueue(
      makeDraft({
        batchId: 'undo-short',
        moneyDelta: 8_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [2],
          constructionsCancel: { cancelledIds: [201], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted).toHaveLength(0);
    const pending = queue.getPendingBatches();
    expect(pending.map((b) => b.batchId)).toEqual(['unrelated-keep']);
    expect(pending[0]?.budgetByService).toEqual(budgetB);
  });

  it('单批整批撤销与部分取消均不静默丢弃最新 budgetByService', () => {
    const budgetHigh = {
      police: 'high',
      fire: 'low',
      hospital: 'normal',
      school: 'normal',
    } as const;
    const budgetMax = { police: 'high', fire: 'high', hospital: 'high', school: 'high' } as const;

    // 场景 A：队列仅含单批建造（带最新预算）→ 10s 撤销保留轻量预算批
    const q1 = createSyncQueue({
      cityId: 'p1_undo_keep_budget',
      client: { syncCity: vi.fn() },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
    });
    q1.enqueue(
      makeDraft({
        batchId: 'only-build',
        moneyDelta: -10_000,
        expenseReported: 10_000,
        xpDelta: 0,
        budgetByService: budgetHigh,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 5, grade: 'two_lane', elevated: false, tiles: [30], length: 1 }],
          constructionsUpsert: [
            {
              id: 501,
              objectId: 5,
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
      }),
    );
    const emitted1 = q1.enqueue(
      makeDraft({
        batchId: 'only-undo',
        moneyDelta: 10_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [5],
          constructionsCancel: { cancelledIds: [501], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted1).toHaveLength(0);
    const pending1 = q1.getPendingBatches();
    expect(pending1).toHaveLength(1);
    expect(pending1[0]?.moneyDelta).toBe(0);
    expect(pending1[0]?.expenseReported).toBe(0);
    expect(pending1[0]?.changes.roadsUpsert).toHaveLength(0);
    expect(pending1[0]?.budgetByService).toEqual(budgetHigh);

    // 场景 B：部分取消合并时将 draft.budgetByService 覆写到 target 并同步刷新后续安全批
    const q2 = createSyncQueue({
      cityId: 'p1_partial_cancel_budget',
      client: { syncCity: vi.fn() },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
    });
    q2.enqueue(
      makeDraft({
        batchId: 'multi-build',
        moneyDelta: -40_000,
        expenseReported: 40_000,
        xpDelta: 0,
        budgetByService: budgetHigh,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 10, grade: 'four_lane', elevated: false, tiles: [1, 2], length: 2 },
            { id: 11, grade: 'four_lane', elevated: false, tiles: [3, 4], length: 2 },
          ],
          constructionsUpsert: [
            {
              id: 601,
              objectId: 10,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: 20_000,
              startedAt: 1_000,
              finishAt: 31_000,
              undoUntil: 11_000,
            },
            {
              id: 602,
              objectId: 11,
              kind: 'build',
              fromLevel: 0,
              toLevel: 2,
              paid: 20_000,
              startedAt: 1_000,
              finishAt: 31_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );
    q2.enqueue(makeDraft({ batchId: 'later-op', budgetByService: budgetHigh }));

    q2.enqueue(
      makeDraft({
        batchId: 'partial-cancel',
        moneyDelta: 15_000,
        expenseReported: 0,
        xpDelta: 0,
        budgetByService: budgetMax,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [10],
          constructionsCancel: { cancelledIds: [601], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    const pending2 = q2.getPendingBatches();
    expect(pending2).toHaveLength(2);
    expect(pending2[0]?.budgetByService).toEqual(budgetMax);
    expect(pending2[1]?.budgetByService).toEqual(budgetMax);
  });

  it('target 未删且队尾有带旧预算拆包批时追加全新 batchId 纯预算批且不克隆旧 tax/saveHeader', () => {
    const budgetOld = { police: 'low', fire: 'low', hospital: 'low', school: 'low' } as const;
    const budgetNew = { police: 'high', fire: 'high', hospital: 'high', school: 'high' } as const;

    const kvA = createMemoryKv();
    let seqA = 0;
    const qA = createSyncQueue({
      cityId: 'p1_preserve_budget_new_id',
      client: { syncCity: vi.fn() },
      storage: kvA,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
      maxRequestBytes: 1_800,
      generateBatchId: () => `gen_${String(++seqA)}`,
    });
    const saveHeader = {
      saveFile: 'saves/p1_preserve_budget_new_id/full.ctsv.gz',
      saveSeq: 1,
      saveHash: 'a'.repeat(64),
      saveMoney: 500_000,
      creditsApplied: 0,
      schemaVersion: 4,
      configVersion: 1,
    };
    const targetParts = qA.enqueue(
      makeDraft({
        batchId: 'target-with-header',
        moneyDelta: -10_000,
        expenseReported: 10_000,
        xpDelta: 0,
        saveHeader,
        budgetByService: budgetOld,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 5, grade: 'two_lane', elevated: false, tiles: [30], length: 1 }],
          constructionsUpsert: [
            {
              id: 701,
              objectId: 5,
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
      }),
    );
    expect(targetParts).toHaveLength(1);
    const manyRoads = Array.from({ length: 30 }, (_, idx) => ({
      id: 100 + idx,
      grade: 'two_lane' as const,
      elevated: false,
      tiles: [500 + idx * 3, 501 + idx * 3, 502 + idx * 3],
      length: 3,
    }));
    const splitParts = qA.enqueue(
      makeDraft({
        batchId: 'tail-split-old-budget',
        budgetByService: budgetOld,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: manyRoads,
        },
      }),
    );
    expect(splitParts.length).toBeGreaterThan(1);

    const emitted = qA.enqueue(
      makeDraft({
        batchId: 'undo-with-new-budget',
        moneyDelta: 10_000,
        expenseReported: 0,
        xpDelta: 0,
        budgetByService: budgetNew,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [5],
          constructionsCancel: { cancelledIds: [701], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(emitted).toHaveLength(1);
    const pendingA = qA.getPendingBatches();
    const head = pendingA[0];
    const tail = pendingA[pendingA.length - 1];
    if (!head || !tail) throw new Error('expected head and tail batches');
    expect(head.batchId).toBe('target-with-header');
    expect(head.saveHeader).toEqual(saveHeader);
    expect(tail.batchId).toBe('gen_1');
    expect(tail.saveHeader).toBeUndefined();
    expect(tail.baselineRebuild).toBeUndefined();
    expect(tail.immediateOps).toBeUndefined();
    expect(tail.moneyDelta).toBe(0);
    expect(tail.expenseReported).toBe(0);
    expect(tail.xpDelta).toBe(0);
    expect(tail.taxReportedByClass).toEqual({
      residential: 0,
      commercial: 0,
      industrial: 0,
      agricultural: 0,
    });
    expect(tail.changes.roadsUpsert).toHaveLength(0);
    expect(tail.budgetByService).toEqual(budgetNew);
    expect(new Set(pendingA.map((b) => b.batchId)).size).toBe(pendingA.length);
  });

  it('partCount > 1 的拆包完工刷新批引用目标对象时绝不被合并抵消或裁剪破坏', () => {
    const manyRoads = Array.from({ length: 30 }, (_, idx) => ({
      id: 100 + idx,
      grade: 'two_lane' as const,
      elevated: false,
      tiles: [500 + idx * 3, 501 + idx * 3, 502 + idx * 3],
      length: 3,
    }));
    const qB = createSyncQueue({
      cityId: 'p1_split_completion_no_prune',
      client: { syncCity: vi.fn() },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
      maxRequestBytes: 1_800,
    });
    const build9Parts = qB.enqueue(
      makeDraft({
        batchId: 'build-9',
        moneyDelta: -10_000,
        expenseReported: 10_000,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 9, grade: 'two_lane', elevated: false, tiles: [90], length: 1 }],
          constructionsUpsert: [
            {
              id: 801,
              objectId: 9,
              kind: 'build',
              fromLevel: 0,
              toLevel: 1,
              paid: 10_000,
              startedAt: 1_000,
              finishAt: 5_000,
              undoUntil: 11_000,
            },
          ],
        },
      }),
    );
    expect(build9Parts).toHaveLength(1);
    const splitRefresh = qB.enqueue(
      makeDraft({
        batchId: 'split-refresh',
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [
            { id: 9, grade: 'two_lane', elevated: false, tiles: [90], length: 1 },
            ...manyRoads,
          ],
        },
      }),
    );
    expect(splitRefresh.length).toBeGreaterThan(1);
    const beforeCount = qB.getPendingBatches().length;

    const cancelEmitted = qB.enqueue(
      makeDraft({
        batchId: 'undo-9',
        moneyDelta: 10_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [9],
          constructionsCancel: { cancelledIds: [801], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );
    expect(cancelEmitted).toHaveLength(1);
    expect(qB.getPendingBatches()).toHaveLength(beforeCount + 1);
    const keptRefreshParts = qB
      .getPendingBatches()
      .filter((b) => b.batchId.startsWith('split-refresh'));
    expect(keptRefreshParts).toHaveLength(splitRefresh.length);
    expect(keptRefreshParts.every((p) => p.partCount === splitRefresh.length)).toBe(true);
  });

  it('回归 #16b：多批队列中后批开启分税时仅写入队尾，不向前倒灌进市政厅在建的前置批次', async () => {
    const sent: SyncCityInput[] = [];
    const queue = createSyncQueue({
      cityId: 'p1_tax_split_no_backprop',
      client: {
        syncCity: vi.fn((input: SyncCityInput) => {
          sent.push(input);
          return Promise.resolve(makeSyncResult(sent.length));
        }),
      },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: sent.length, creditsApplied: 0 }),
    });

    const uniformTax = {
      residential: 'normal',
      commercial: 'normal',
      industrial: 'normal',
      agricultural: 'normal',
    } as const;
    const splitTax = {
      residential: 'low',
      commercial: 'high',
      industrial: 'normal',
      agricultural: 'low',
    } as const;

    queue.enqueue(makeDraft({ batchId: 'b0-city-hall-building', taxByClass: uniformTax }));
    queue.enqueue(makeDraft({ batchId: 'b1-city-hall-active', taxByClass: uniformTax }));

    const attached = queue.attachTaxToHeadBatch({
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      taxByClass: splitTax,
    });
    expect(attached).toBe(true);

    await queue.flush();
    expect(sent).toHaveLength(2);
    expect(sent[0]?.taxByClass).toEqual(uniformTax);
    expect(sent[1]?.taxByClass).toEqual(splitTax);
  });

  it('回归 #16c：整批抵消生成 policyOnlyBatch 时剔除 target 已被后批覆盖的旧政策，不复活旧 taxByClass', () => {
    const budgetOld = { police: 'low', fire: 'low', hospital: 'low', school: 'low' } as const;
    const taxOld = {
      residential: 'low',
      commercial: 'low',
      industrial: 'low',
      agricultural: 'low',
    } as const;
    const taxNew = {
      residential: 'high',
      commercial: 'high',
      industrial: 'high',
      agricultural: 'high',
    } as const;

    const queue = createSyncQueue({
      cityId: 'p1_policy_only_no_resurrect',
      client: { syncCity: vi.fn() },
      storage: createMemoryKv(),
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 0 }),
      maxRequestBytes: 1_800,
    });

    // 目标批次同时带旧 budgetOld 与旧 taxOld
    const targetParts = queue.enqueue(
      makeDraft({
        batchId: 'target-both-policies',
        moneyDelta: -10_000,
        expenseReported: 10_000,
        xpDelta: 0,
        budgetByService: budgetOld,
        taxByClass: taxOld,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: [{ id: 15, grade: 'two_lane', elevated: false, tiles: [50], length: 1 }],
          constructionsUpsert: [
            {
              id: 901,
              objectId: 15,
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
      }),
    );
    expect(targetParts).toHaveLength(1);

    // 后批为拆包批（不可直接挂载政策）且已携带最新 taxNew（覆盖了 taxOld），但不含 budgetByService
    const manyRoads = Array.from({ length: 30 }, (_, idx) => ({
      id: 200 + idx,
      grade: 'two_lane' as const,
      elevated: false,
      tiles: [800 + idx * 3, 801 + idx * 3, 802 + idx * 3],
      length: 3,
    }));
    const splitParts = queue.enqueue(
      makeDraft({
        batchId: 'tail-split-new-tax',
        taxByClass: taxNew,
        changes: {
          ...createEmptySyncChanges(),
          roadsUpsert: manyRoads,
        },
      }),
    );
    expect(splitParts.length).toBeGreaterThan(1);

    // 撤销 target-both-policies：仅应保留 budgetOld，严禁复活已被后批覆盖的 taxOld
    queue.enqueue(
      makeDraft({
        batchId: 'undo-target-both',
        moneyDelta: 10_000,
        expenseReported: 0,
        xpDelta: 0,
        changes: {
          ...createEmptySyncChanges(),
          roadsRemove: [15],
          constructionsCancel: { cancelledIds: [901], clientCancelledBorderConstructionIds: [] },
        },
      }),
    );

    const pending = queue.getPendingBatches();
    const policyTail = pending[pending.length - 1];
    expect(policyTail).toBeDefined();
    expect(policyTail?.budgetByService).toEqual(budgetOld);
    expect(policyTail?.taxByClass).toBeUndefined();
  });

  it('分片时 maintenanceReported 留在最后一片，造价分摊不挪用维护费', () => {
    const buildings = Array.from({ length: 1_500 }, (_, i) => makeBuilding(i + 1));
    const draft = makeDraft({
      batchId: 'split-maint',
      moneyDelta: 20_000 - 14_000 - 6_000,
      taxReportedByClass: { residential: 20_000, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 20_000,
      maintenanceReported: 6_000,
      xpDelta: 12,
      changes: {
        ...createEmptySyncChanges(),
        buildingsUpsert: buildings,
        roadsUpsert: [{ id: 88, grade: 'two_lane', elevated: false, tiles: [1, 2], length: 2 }],
        constructionsUpsert: [
          {
            id: 501,
            objectId: 88,
            kind: 'build',
            fromLevel: 0,
            toLevel: 1,
            paid: 14_000,
            startedAt: 1_000,
            finishAt: 6_000,
            undoUntil: 11_000,
          },
        ],
      },
    });
    const parts = splitSyncBatch({
      cityId: 'p1_1',
      draft,
      baseBatchId: 'split-maint',
      sentAt: 1_700_000_000_000,
      estimateChangesBuildCost: () => 14_000,
    });
    expect(parts.length).toBeGreaterThan(1);
    for (const part of parts.slice(0, -1)) {
      expect(part.maintenanceReported).toBe(0);
      expect(part.expenseReported).toBeLessThanOrEqual(14_000);
    }
    const tail = parts[parts.length - 1];
    expect(tail?.maintenanceReported).toBe(6_000);
    expect(tail?.expenseReported).toBeGreaterThanOrEqual(6_000);
    const totalExpense = parts.reduce((sum, p) => sum + p.expenseReported, 0);
    const totalDelta = parts.reduce((sum, p) => sum + p.moneyDelta, 0);
    expect(totalExpense).toBe(20_000);
    expect(totalDelta).toBe(0);
  });

  it('旧队列缺 maintenanceReported 时正常恢复；gatherPendingAccruals 归拢自动收支且 lateAccrual 正确判定', async () => {
    const kv = createMemoryKv();
    const legacyBatch = {
      batchId: 'legacy-1',
      partIndex: 1,
      partCount: 1,
      configVersion: 1,
      clientSentAt: 1_700_000_000_000,
      moneyDelta: -4_000,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 4_000,
      xpDelta: 0,
      creditsApplied: 1,
      changes: createEmptySyncChanges(),
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    };
    kv.set(buildSyncQueueStorageKey('p1_1'), JSON.stringify([legacyBatch]));

    const sent: SyncCityInput[] = [];
    let failFirst = true;
    const queue = createSyncQueue({
      cityId: 'p1_1',
      client: {
        syncCity: (input) => {
          sent.push(input);
          if (failFirst) {
            failFirst = false;
            return Promise.reject(new GameClientError({ kind: 'network', message: '断网' }));
          }
          return Promise.resolve(makeSyncResult(sent.length));
        },
      },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: 0, creditsApplied: 1 }),
      scheduleTimeout: () => 1,
      cancelTimeout: vi.fn(),
    });

    await queue.flush();
    queue.enqueue(
      makeDraft({
        batchId: 'later-accrual',
        moneyDelta: 7_000,
        taxReportedByClass: { residential: 10_000, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 3_000,
        maintenanceReported: 3_000,
        xpDelta: 9,
      }),
    );

    // 默认不合并进已尝试发过的 head
    queue.gatherPendingAccruals();
    expect(queue.getPendingBatches()[0]?.lateAccrual).toBeUndefined();

    // 离线回来允许归拢到已尝试发过的 head，并记下 lateAccrual
    queue.gatherPendingAccruals({ allowMergeIntoAttempted: true });
    const head = queue.getPendingBatches()[0];
    expect(head?.maintenanceReported).toBe(3_000);
    expect(head?.taxReportedByClass.residential).toBe(10_000);
    expect(head?.xpDelta).toBe(9);
    expect(head?.lateAccrual?.maintenanceReported).toBe(3_000);
    expect(queue.getPendingBatches()[1]?.maintenanceReported).toBe(0);

    await queue.flush();
    expect(sent[1]?.maintenanceReported).toBe(3_000);
    expect(sent[1]?.expenseReported).toBe(7_000);
    // 在线首次盖章（syncSeq 推进且未超离线门槛）：lateAccrual 已生效，非重放忽略
    expect(
      isLateAccrualIgnored(
        { serverTime: 100_000, syncSeq: 2, offlineClaim: undefined },
        { prevSyncSeq: 1, lastStampedServerTimeMs: 50_000 },
      ),
    ).toBe(false);
    // 距上次盖章已超离线门槛却无 offlineClaim：说明服务端重放了旧在线批，lateAccrual 被忽略
    expect(
      isLateAccrualIgnored(
        { serverTime: 800_000, syncSeq: 2, offlineClaim: undefined },
        { prevSyncSeq: 1, lastStampedServerTimeMs: 50_000 },
      ),
    ).toBe(true);
    // syncSeq <= prevSyncSeq：已盖章批次重启重放，lateAccrual 被忽略
    expect(
      isLateAccrualIgnored(
        { serverTime: 1_000, syncSeq: 1, offlineClaim: undefined },
        { prevSyncSeq: 1 },
      ),
    ).toBe(true);
    expect(
      isLateAccrualIgnored(
        {
          serverTime: 1_000,
          syncSeq: 2,
          offlineClaim: {
            id: 'p1_1_1',
            fromTime: 1,
            toTime: 1_000,
            capHours: 480,
            extraHours: 0,
            taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
            maintenance: 0,
            tollsShown: 0,
            doubled: false,
            extended: false,
          },
        },
        { prevSyncSeq: 1 },
      ),
    ).toBe(false);
    expect(
      isLateAccrualIgnored(
        {
          serverTime: 2_000,
          syncSeq: 2,
          offlineClaim: {
            id: 'p1_1_1',
            fromTime: 1,
            toTime: 1_000,
            capHours: 480,
            extraHours: 0,
            taxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
            maintenance: 0,
            tollsShown: 0,
            doubled: false,
            extended: false,
          },
        },
        { prevSyncSeq: 1 },
      ),
    ).toBe(true);
  });

  it('回归 #38 C9(a)/C11：gatherPendingAccruals 严禁改动在途队头，且 attempted 状态发包前落盘重启保留', async () => {
    const kv = createMemoryKv();
    let resolveInFlight!: (res: CitySyncResult) => void;
    const sent: SyncCityInput[] = [];
    const syncCity = vi
      .fn<(input: SyncCityInput) => Promise<CitySyncResult>>()
      .mockImplementationOnce(
        (input) =>
          new Promise<CitySyncResult>((resolve) => {
            sent.push(input);
            resolveInFlight = resolve;
          }),
      )
      .mockImplementation((input) => {
        sent.push(input);
        return Promise.resolve(makeSyncResult(sent.length));
      });

    const queue = createSyncQueue({
      cityId: 'p1_inflight_gather',
      client: { syncCity },
      storage: kv,
      getContext: () => ({ sessionId: 'sess-1', syncSeq: sent.length, creditsApplied: 1 }),
    });

    queue.enqueue(
      makeDraft({ batchId: 'b1-inflight', moneyDelta: -2_000, expenseReported: 2_000 }),
    );
    queue.enqueue(
      makeDraft({
        batchId: 'b2-accrual',
        moneyDelta: 7_000,
        taxReportedByClass: { residential: 10_000, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 3_000,
        maintenanceReported: 3_000,
        xpDelta: 15,
      }),
    );

    const flushPromise = queue.flush();
    expect(sent).toHaveLength(1);

    // 发包前 attempted 已落盘，模拟重启重建队列仍能识别 b1 为已尝试发出
    const persisted = JSON.parse(
      kv.get(buildSyncQueueStorageKey('p1_inflight_gather')) ?? '[]',
    ) as {
      batchId: string;
      attempted?: boolean;
    }[];
    expect(persisted[0]).toMatchObject({ batchId: 'b1-inflight', attempted: true });

    // b1 在途期间调用 gatherPendingAccruals(allowMergeIntoAttempted: true)：绝不剥离 b2 收支进 b1
    queue.gatherPendingAccruals({ allowMergeIntoAttempted: true });
    expect(queue.getPendingBatches()[0]?.lateAccrual).toBeUndefined();
    expect(queue.getPendingBatches()[1]?.taxReportedByClass.residential).toBe(10_000);
    expect(queue.getPendingBatches()[1]?.maintenanceReported).toBe(3_000);
    expect(queue.getPendingBatches()[1]?.xpDelta).toBe(15);

    resolveInFlight(makeSyncResult(1));
    await flushPromise;
    expect(sent).toHaveLength(2);
    expect(sent[1]?.batchId).toBe('b2-accrual');
    expect(sent[1]?.taxReportedByClass.residential).toBe(10_000);
    expect(sent[1]?.maintenanceReported).toBe(3_000);
    expect(sent[1]?.xpDelta).toBe(15);
  });
});
