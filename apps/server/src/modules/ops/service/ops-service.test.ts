import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@city-link/protocol';
import { CONFIG_VERSION } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import {
  createMemoryJobQueueRepository,
  createMemoryOpsSwitchRepository,
} from '../../../adapters/memory/ops-repository';
import { createMemoryDatabase } from '../../../adapters/memory/store';
import { createOpsService, type TickHandlers } from './ops-service';

describe('运营服务', () => {
  it('ping 返回服务器时间，并按 CONFIG_VERSION - 1 校验配置版本', () => {
    const ops = createOpsService({ now: () => 1234 });
    expect(ops.ping()).toEqual({ serverTime: 1234 });
    expect(ops.getConfigVersion()).toBe(CONFIG_VERSION);

    expect(() => {
      ops.checkConfigVersion(CONFIG_VERSION);
    }).not.toThrow();
    expect(() => {
      ops.checkConfigVersion(CONFIG_VERSION - 1);
    }).not.toThrow();
    expect(() => {
      ops.checkConfigVersion(CONFIG_VERSION - 2);
    }).toThrow(expect.objectContaining({ code: 'CONFIG_OUTDATED' }));
  });

  it('ops_switch 在实例内缓存 60 秒，过期后重新读取', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const getSpy = vi.spyOn(switchRepo, 'getSwitch');
    let nowMs = 10_000;
    const ops = createOpsService({ now: () => nowMs, switchRepository: switchRepo });

    expect(await ops.isNewPlayerPaused()).toBe(false);
    expect(getSpy).toHaveBeenCalledTimes(1);

    await switchRepo.setSwitch('new_player_paused', true, nowMs);
    nowMs += 30_000;
    expect(await ops.isNewPlayerPaused()).toBe(false);
    expect(getSpy).toHaveBeenCalledTimes(1);

    nowMs += 31_000;
    expect(await ops.isNewPlayerPaused()).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it('job_queue 按 kind_key 幂等入队，tick 优先跑 city_move_in 再跑 open_region 并遵守预算', async () => {
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    let nowMs = 1_000_000;
    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('worker'),
    });

    const first = await ops.enqueueJob('city_move_in', 'city_1', { cityId: 'city_1' });
    const dup = await ops.enqueueJob('city_move_in', 'city_1', { cityId: 'city_1' });
    expect(dup.id).toBe(first.id);
    expect(db.jobs.size).toBe(1);

    const order: string[] = [];
    let remaining = 2;
    const handlers: TickHandlers = {
      ensureInitialCountry: () =>
        Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: true }),
      runCityMoveIn: (cityId) => {
        order.push(`move_in:${cityId}`);
        nowMs += 500;
        return Promise.resolve();
      },
      runPrepareCountry: (seq) =>
        Promise.resolve({ firstRegionId: `c_${String(seq)}_1`, needsOpenRegion: true }),
      runOpenRegionBatch: (regionId, batchSize) => {
        order.push(`open:${regionId}:${String(batchSize)}`);
        remaining -= 1;
        nowMs += 1_000;
        return Promise.resolve({
          completed: remaining <= 0,
          generatedCount: batchSize,
          remainingCount: remaining,
        });
      },
    };

    const firstTick = await ops.runTick({ budgetMs: 1_200, openRegionBatchSize: 1 }, handlers);
    expect(order).toEqual(['move_in:city_1', 'open:c_1_1:1']);
    expect(firstTick.executedMoveIns).toBe(1);
    expect(firstTick.generatedSlots).toBe(1);
    expect(firstTick.openedRegions).toBe(0);
    expect(db.jobs.get('open_region_c_1_1')?.state).toBe('pending');

    const secondTick = await ops.runTick({ budgetMs: 1_800, openRegionBatchSize: 1 }, handlers);
    expect(secondTick.openedRegions).toBe(1);
    expect(db.jobs.get('open_region_c_1_1')?.state).toBe('done');
  });

  it('失败任务在单次 tick 内只计 1 次失败并进入指数退避，跨过退避期后才允许重试', async () => {
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    let nowMs = 1_000_000;
    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('worker'),
    });

    await ops.enqueueJob('city_move_in', 'city_fail', { cityId: 'city_fail' });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    let attempts = 0;
    const handlers: TickHandlers = {
      ensureInitialCountry: () =>
        Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
      runCityMoveIn: () => {
        attempts += 1;
        return Promise.reject(new Error('transient db failure'));
      },
      runPrepareCountry: () => Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
      runOpenRegionBatch: () =>
        Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
    };

    // 预算充足，但单次 tick 绝不重复抢同一个失败任务，不会瞬间耗尽 5 次重试
    await ops.runTick({ budgetMs: 10_000, openRegionBatchSize: 1 }, handlers);
    expect(attempts).toBe(1);
    const jobAfterFirst = db.jobs.get('city_move_in_city_fail');
    expect(jobAfterFirst?.retries).toBe(1);
    expect(jobAfterFirst?.state).toBe('pending');
    expect(jobAfterFirst?.lease_until).toBe(nowMs + 60_000);

    // 退避期内再次 tick 不会重试
    nowMs += 30_000;
    await ops.runTick({ budgetMs: 10_000, openRegionBatchSize: 1 }, handlers);
    expect(attempts).toBe(1);

    // 跨过退避期后允许第 2 次重试
    nowMs += 30_000;
    await ops.runTick({ budgetMs: 10_000, openRegionBatchSize: 1 }, handlers);
    expect(attempts).toBe(2);
    expect(db.jobs.get('city_move_in_city_fail')?.retries).toBe(2);
    expect(db.jobs.get('city_move_in_city_fail')?.lease_until).toBe(nowMs + 120_000);

    warnSpy.mockRestore();
  });

  it('tick 执行 prepare_country 任务并自动入队新国家第 1 地区的 open_region', async () => {
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    let nowMs = 2_000_000;
    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('worker'),
    });

    await ops.enqueueJob('prepare_country', 'c_2', { countrySeq: 2 });
    const preparedSeqs: number[] = [];
    const handlers: TickHandlers = {
      ensureInitialCountry: () =>
        Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
      runCityMoveIn: () => Promise.resolve(),
      runPrepareCountry: (seq) => {
        preparedSeqs.push(seq);
        nowMs += 100;
        return Promise.resolve({ firstRegionId: `c_${String(seq)}_1`, needsOpenRegion: true });
      },
      runOpenRegionBatch: () => {
        nowMs += 200;
        return Promise.resolve({ completed: false, generatedCount: 1, remainingCount: 15 });
      },
    };

    const tick = await ops.runTick({ budgetMs: 1_000, openRegionBatchSize: 1 }, handlers);
    expect(preparedSeqs).toEqual([2]);
    expect(db.jobs.get('prepare_country_c_2')?.state).toBe('done');
    expect(db.jobs.has('open_region_c_2_1')).toBe(true);
    expect(tick.generatedSlots).toBe(1);
  });

  it('ops_switch 正确读取并夹紧 sync_interval_sec、rate_limit_per_min 与 maintenance，并支持幂等入队 city_end', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const jobRepo = createMemoryJobQueueRepository(db);
    const nowMs = 5_000;
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      jobRepository: jobRepo,
    });

    // 默认值
    expect(await ops.getSyncIntervalSec()).toBe(120);
    expect(await ops.getRateLimitPerMin()).toBe(60);
    expect(await ops.getMaintenanceStatus()).toEqual({ active: false });

    // 超界夹紧与维护对象解析
    await switchRepo.setSwitch('sync_interval_sec', 5, nowMs);
    await switchRepo.setSwitch('rate_limit_per_min', 99_999, nowMs);
    await switchRepo.setSwitch('maintenance', { active: true, until: '05:30' }, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.getSyncIntervalSec()).toBe(15);
    expect(await ops.getRateLimitPerMin()).toBe(6_000);
    expect(await ops.getMaintenanceStatus()).toEqual({ active: true, until: '05:30' });

    await switchRepo.setSwitch('sync_interval_sec', 9_999, nowMs);
    await switchRepo.setSwitch('rate_limit_per_min', 2, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.getSyncIntervalSec()).toBe(3_600);
    expect(await ops.getRateLimitPerMin()).toBe(10);

    // city_end 按 city_end_${cityId} 幂等入队
    const j1 = await ops.enqueueCityEndJob('p1_1', 'bankrupt');
    const j2 = await ops.enqueueCityEndJob('p1_1', 'bankrupt');
    expect(j1.id).toBe('city_end_p1_1');
    expect(j2.id).toBe('city_end_p1_1');
    expect(db.jobs.size).toBe(1);
  });

  it('ops_switch 正确读取 settlement_enabled（默认 true）与 settlement_cycle_sec（[60, 86400]），tick 按顺序调度结算、汇总与 04:00 维护', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const jobRepo = createMemoryJobQueueRepository(db);
    // 2026-12-27 04:05 北京时间 = 2026-12-26 20:05 UTC
    let nowMs = Date.UTC(2026, 11, 26, 20, 5, 0);
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('ops-trade'),
    });

    // 默认值
    expect(await ops.isSettlementEnabled()).toBe(true);
    expect(await ops.getSettlementCycleSec()).toBe(1_440);

    // 边界夹紧与停用开关
    await switchRepo.setSwitch('settlement_enabled', false, nowMs);
    await switchRepo.setSwitch('settlement_cycle_sec', 10, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.isSettlementEnabled()).toBe(false);
    expect(await ops.getSettlementCycleSec()).toBe(60);

    await switchRepo.setSwitch('settlement_enabled', true, nowMs);
    await switchRepo.setSwitch('settlement_cycle_sec', 200_000, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.isSettlementEnabled()).toBe(true);
    expect(await ops.getSettlementCycleSec()).toBe(86_400);

    // 验证 tick 严格执行顺序：border -> settlement -> national -> job_queue(daily_maintenance)
    const order: string[] = [];
    const handlers: TickHandlers = {
      ensureInitialCountry: () =>
        Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
      runCityMoveIn: () => Promise.resolve(),
      runPrepareCountry: () => Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
      runOpenRegionBatch: () =>
        Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
      runBorderDeadlinesTick: () => {
        order.push('border');
        return Promise.resolve({ processedDeadlines: 1, resumeCompleted: true });
      },
      runRegionSettlementsTick: (inp) => {
        order.push(`settle:${String(inp.settlementCycleSec)}`);
        return Promise.resolve({ settledRegions: 2, skippedRegions: 0, copiedRegions: 0 });
      },
      runNationalAggregationTick: () => {
        order.push('national');
        return Promise.resolve({ aggregatedCountries: 1 });
      },
      runDailyMaintenanceTrade: () => {
        order.push('daily_maint');
        return Promise.resolve({ completed: true, updatedCountries: 1, deletedRegionResults: 3 });
      },
    };

    const res = await ops.runTick({ budgetMs: 5_000 }, handlers);
    expect(order).toEqual(['border', 'settle:86400', 'national', 'daily_maint']);
    expect(res).toMatchObject({
      processedDeadlines: 1,
      settledRegions: 2,
      aggregatedCountries: 1,
      executedDailyMaintenance: 1,
    });
    expect(db.jobs.get('daily_maint_20261227')?.state).toBe('done');

    // settlement_enabled=false 时同时跳过 runRegionSettlementsTick 与 runNationalAggregationTick
    order.length = 0;
    await switchRepo.setSwitch('settlement_enabled', false, nowMs);
    ops.invalidateSwitchCache();
    nowMs += 60_000;
    const res2 = await ops.runTick({ budgetMs: 5_000 }, handlers);
    expect(order).toEqual(['border']);
    expect(res2.settledRegions).toBe(0);
    expect(res2.aggregatedCountries).toBe(0);
    expect(res2.executedDailyMaintenance).toBe(0);
  });

  it('settlement_enabled=false 时 tick 同时跳过地区结算与国家汇总（0 次调用）', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const nowMs = Date.UTC(2027, 0, 5, 10, 0, 0);
    await switchRepo.setSwitch('settlement_enabled', false, nowMs);
    const ops = createOpsService({ now: () => nowMs, switchRepository: switchRepo });

    const settleSpy = vi.fn(() =>
      Promise.resolve({ settledRegions: 3, skippedRegions: 0, copiedRegions: 0 }),
    );
    const nationalSpy = vi.fn(() => Promise.resolve({ aggregatedCountries: 2 }));
    const res = await ops.runTick(
      { budgetMs: 5_000 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        runRegionSettlementsTick: settleSpy,
        runNationalAggregationTick: nationalSpy,
      },
    );

    expect(settleSpy).not.toHaveBeenCalled();
    expect(nationalSpy).not.toHaveBeenCalled();
    expect(res.settledRegions).toBe(0);
    expect(res.aggregatedCountries).toBe(0);
  });

  it('C10/C12/C13: 每日维护分段续跑不消耗 retries、预算耗尽直接短路结算/汇总、单阶段抛错不阻断后续阶段', async () => {
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    // 2026-12-27 04:10 北京时间
    let nowMs = Date.UTC(2026, 11, 26, 20, 10, 0);
    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('ops-resilient'),
    });
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    // 1. C13: border 阶段耗尽预算后，结算和汇总直接短路 0 调用
    const settleSpy = vi.fn(() =>
      Promise.resolve({ settledRegions: 1, skippedRegions: 0, copiedRegions: 0 }),
    );
    const aggSpy = vi.fn(() => Promise.resolve({ aggregatedCountries: 1 }));
    await ops.runTick(
      { budgetMs: 500 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        runBorderDeadlinesTick: () => {
          nowMs += 600;
          return Promise.resolve({ processedDeadlines: 1, resumeCompleted: true });
        },
        runRegionSettlementsTick: settleSpy,
        runNationalAggregationTick: aggSpy,
      },
    );
    expect(settleSpy).not.toHaveBeenCalled();
    expect(aggSpy).not.toHaveBeenCalled();

    // 2. C10 + C12: 结算和汇总阶段抛错被隔离，不影响 daily_maintenance 分段 reschedule 续跑与后续完成
    const seenCursors: unknown[] = [];
    let maintStep = 0;
    const baseHandlers: TickHandlers = {
      ensureInitialCountry: () =>
        Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
      runCityMoveIn: () => Promise.resolve(),
      runPrepareCountry: () => Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
      runOpenRegionBatch: () =>
        Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
      runRegionSettlementsTick: () => Promise.reject(new Error('settle boom')),
      runNationalAggregationTick: () => Promise.reject(new Error('agg boom')),
      runDailyMaintenanceTrade: (input) => {
        seenCursors.push(input.cursor);
        maintStep += 1;
        if (maintStep === 1) {
          return Promise.resolve({
            completed: false,
            updatedCountries: 2,
            deletedRegionResults: 0,
            nextCursor: { phase: 'foreign_market', countrySeqAfter: 2 },
          });
        }
        if (maintStep === 2) {
          return Promise.resolve({
            completed: false,
            updatedCountries: 1,
            deletedRegionResults: 100,
            nextCursor: { phase: 'cleanup' },
          });
        }
        return Promise.resolve({
          completed: true,
          updatedCountries: 0,
          deletedRegionResults: 20,
        });
      },
    };

    const t1 = await ops.runTick({ budgetMs: 5_000 }, baseHandlers);
    expect(t1.executedDailyMaintenance).toBe(0);
    const job1 = db.jobs.get('daily_maint_20261227');
    expect(job1).toMatchObject({
      state: 'pending',
      retries: 0,
      step: 1,
      payload: { beijingDate: '20261227', cursor: { phase: 'foreign_market', countrySeqAfter: 2 } },
    });

    const t2 = await ops.runTick({ budgetMs: 5_000 }, baseHandlers);
    expect(t2.executedDailyMaintenance).toBe(0);
    expect(db.jobs.get('daily_maint_20261227')).toMatchObject({
      state: 'pending',
      retries: 0,
      step: 2,
      payload: { beijingDate: '20261227', cursor: { phase: 'cleanup' } },
    });

    const t3 = await ops.runTick({ budgetMs: 5_000 }, baseHandlers);
    expect(t3.executedDailyMaintenance).toBe(1);
    expect(db.jobs.get('daily_maint_20261227')?.state).toBe('done');
    expect(seenCursors).toEqual([
      undefined,
      { phase: 'foreign_market', countrySeqAfter: 2 },
      { phase: 'cleanup' },
    ]);
    warnSpy.mockRestore();
  });

  it('ops_switch 正确读取与缓存 4 个广告开关，tick 第 4 步按顺序执行并隔离异常', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const jobRepo = createMemoryJobQueueRepository(db);
    // 2026-12-28 04:15 北京时间
    let nowMs = Date.UTC(2026, 11, 27, 20, 15, 0);
    const ops = createOpsService({
      now: () => nowMs,
      switchRepository: switchRepo,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('ops-ad'),
    });

    // 1. 默认值校验
    expect(await ops.getAdMode()).toBe('fallback');
    expect(await ops.isAdFreeGrantEnabled()).toBe(true);
    expect(await ops.getAdFreeGrantLimits()).toEqual({
      video_money: 5,
      speed_up_construction: 5,
      reroll_slot: 3,
      double_offline: 2,
      extend_offline: 2,
      double_level_reward: 2,
    });
    expect(await ops.getAdDisabledPurposes()).toEqual([]);

    // 2. 写入新开关：60 秒缓存内读旧值，清除/过期后读新值并过滤非法值
    await switchRepo.setSwitch('ad_mode', 'ssv', nowMs);
    await switchRepo.setSwitch('ad_free_grant_enabled', false, nowMs);
    await switchRepo.setSwitch(
      'ad_free_grant_limits',
      { video_money: 8, reroll_slot: -3, unknown_key: 99 },
      nowMs,
    );
    await switchRepo.setSwitch(
      'ad_disabled_purposes',
      ['video_money', 'invalid_purpose', 'video_money', 'end_city'],
      nowMs,
    );
    expect(await ops.getAdMode()).toBe('fallback'); // 仍在 60s 缓存期内

    nowMs += 61_000;
    expect(await ops.getAdMode()).toBe('ssv');
    expect(await ops.isAdFreeGrantEnabled()).toBe(false);
    expect(await ops.getAdFreeGrantLimits()).toEqual({
      video_money: 8,
      speed_up_construction: 5,
      reroll_slot: 0,
      double_offline: 2,
      extend_offline: 2,
      double_level_reward: 2,
    });
    expect(await ops.getAdDisabledPurposes()).toEqual(['video_money', 'end_city']);

    // 3. tick 第 4 步顺序：national_aggregation -> pending_ad_grants -> job_queue(daily_maintenance)
    const order: string[] = [];
    const tick1 = await ops.runTick(
      { budgetMs: 5_000 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        runNationalAggregationTick: () => {
          order.push('national');
          return Promise.resolve({ aggregatedCountries: 1 });
        },
        runPendingAdGrantsTick: () => {
          order.push('pending_ad_grants');
          return Promise.resolve({ executed: 3 });
        },
        runDailyMaintenanceTrade: () => {
          order.push('daily_maint');
          return Promise.resolve({ completed: true, updatedCountries: 0, deletedRegionResults: 0 });
        },
      },
    );
    expect(order).toEqual(['national', 'pending_ad_grants', 'daily_maint']);
    expect(tick1.executedAdGrants).toBe(3);

    // 4. pending_ad_grants 阶段抛错被隔离，不阻断后续 job_queue
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    await ops.enqueueJob('city_move_in', 'city_after_ad_err', { cityId: 'city_after_ad_err' });
    const tick2 = await ops.runTick(
      { budgetMs: 5_000 },
      {
        ensureInitialCountry: () =>
          Promise.resolve({ firstRegionId: 'c_1_1', needsOpenRegion: false }),
        runCityMoveIn: () => Promise.resolve(),
        runPrepareCountry: () =>
          Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
        runOpenRegionBatch: () =>
          Promise.resolve({ completed: true, generatedCount: 0, remainingCount: 0 }),
        runPendingAdGrantsTick: () => Promise.reject(new Error('ad fallback boom')),
      },
    );
    warnSpy.mockRestore();
    expect(tick2.executedAdGrants).toBe(0);
    expect(tick2.executedMoveIns).toBe(1);
  });

  it('city_end 透传 budgetDeadlineMs：返回 false 时 rescheduleJob（不消耗 retries），返回 true 时 completeJob', async () => {
    const db = createMemoryDatabase();
    const jobRepo = createMemoryJobQueueRepository(db);
    const nowMs = 3_000_000;
    const ops = createOpsService({
      now: () => nowMs,
      jobRepository: jobRepo,
      generateId: createMemoryIdGenerator('ops-end'),
    });

    await ops.enqueueCityEndJob('p1_1', 'bankrupt');
    const seenDeadlines: (number | undefined)[] = [];
    let callCount = 0;
    const noopInit = { firstRegionId: 'c_1_1', needsOpenRegion: false };
    const noopOpen = { completed: true, generatedCount: 0, remainingCount: 0 };
    const cityEndHandlers: TickHandlers = {
      ensureInitialCountry: () => Promise.resolve(noopInit),
      runCityMoveIn: () => Promise.resolve(),
      runPrepareCountry: () => Promise.resolve({ firstRegionId: 'c_2_1', needsOpenRegion: false }),
      runOpenRegionBatch: () => Promise.resolve(noopOpen),
      runCityEnd: (_cityId, _reason, budgetDeadlineMs) => {
        seenDeadlines.push(budgetDeadlineMs);
        callCount += 1;
        return Promise.resolve(callCount >= 2);
      },
    };

    const t1 = await ops.runTick({ budgetMs: 1_500 }, cityEndHandlers);
    expect(t1.executedCityEnds).toBe(0);
    expect(seenDeadlines[0]).toBe(nowMs + 1_500);
    expect(db.jobs.get('city_end_p1_1')).toMatchObject({
      state: 'pending',
      step: 1,
      retries: 0,
    });

    const t2 = await ops.runTick({ budgetMs: 1_500 }, cityEndHandlers);
    expect(t2.executedCityEnds).toBe(1);
    expect(seenDeadlines[1]).toBe(nowMs + 1_500);
    expect(db.jobs.get('city_end_p1_1')?.state).toBe('done');
  });

  it('isTutorialEnabled 默认 true，仅显式配置 false 关闭，并遵守 60 秒开关缓存', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const getSpy = vi.spyOn(switchRepo, 'getSwitch');
    let nowMs = 50_000;
    const ops = createOpsService({ now: () => nowMs, switchRepository: switchRepo });

    expect(await ops.isTutorialEnabled()).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(1);

    await switchRepo.setSwitch('tutorial_enabled', false, nowMs);
    nowMs += 30_000;
    expect(await ops.isTutorialEnabled()).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(1);

    nowMs += 31_000;
    expect(await ops.isTutorialEnabled()).toBe(false);
    expect(getSpy).toHaveBeenCalledTimes(2);

    await switchRepo.setSwitch('tutorial_enabled', 'false', nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.isTutorialEnabled()).toBe(true);

    await switchRepo.setSwitch('tutorial_enabled', true, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.isTutorialEnabled()).toBe(true);
  });

  it('invite_enabled、ad_enabled 与 min_client_version 遵守 60 秒缓存、边界夹紧与快照读取', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const getSpy = vi.spyOn(switchRepo, 'getSwitch');
    let nowMs = 100_000;
    const ops = createOpsService({ now: () => nowMs, switchRepository: switchRepo });

    expect(await ops.isInviteEnabled()).toBe(true);
    expect(await ops.isAdEnabled()).toBe(true);
    expect(await ops.getMinClientVersion()).toBeNull();
    expect(getSpy).toHaveBeenCalledTimes(3);

    await switchRepo.setSwitch('invite_enabled', false, nowMs);
    await switchRepo.setSwitch('ad_enabled', false, nowMs);
    await switchRepo.setSwitch('min_client_version', PROTOCOL_VERSION, nowMs);

    // 60 秒缓存期内命中缓存
    nowMs += 30_000;
    expect(await ops.isInviteEnabled()).toBe(true);
    expect(await ops.isAdEnabled()).toBe(true);
    expect(await ops.getMinClientVersion()).toBeNull();
    expect(getSpy).toHaveBeenCalledTimes(3);

    // 超过 60 秒重新读取
    nowMs += 31_000;
    expect(await ops.isInviteEnabled()).toBe(false);
    expect(await ops.isAdEnabled()).toBe(false);
    expect(await ops.getMinClientVersion()).toBe(PROTOCOL_VERSION);
    expect(getSpy).toHaveBeenCalledTimes(6);

    // min_client_version 夹紧与清零
    await switchRepo.setSwitch('min_client_version', 999, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.getMinClientVersion()).toBe(PROTOCOL_VERSION);

    await switchRepo.setSwitch('min_client_version', 1, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.getMinClientVersion()).toBe(MIN_PROTOCOL_VERSION);

    await switchRepo.setSwitch('min_client_version', 0, nowMs);
    ops.invalidateSwitchCache();
    expect(await ops.getMinClientVersion()).toBeNull();

    const snapshot = await ops.getSwitchesSnapshot();
    expect(snapshot).toMatchObject({
      new_player_paused: false,
      invite_enabled: false,
      settlement_enabled: true,
      ad_enabled: false,
      tutorial_enabled: true,
      min_client_version: null,
    });
    expect(Object.keys(snapshot)).toHaveLength(15);
  });

  it('setOpsSwitch 强校验开关值、仅失效当前键缓存，且 pause_border_deadlines 关闭时保留 pausedAt', async () => {
    const db = createMemoryDatabase();
    const switchRepo = createMemoryOpsSwitchRepository(db);
    const getSpy = vi.spyOn(switchRepo, 'getSwitch');
    let nowMs = 200_000;
    const ops = createOpsService({ now: () => nowMs, switchRepository: switchRepo });

    // 预热 invite_enabled 与 ad_enabled 缓存
    expect(await ops.isInviteEnabled()).toBe(true);
    expect(await ops.isAdEnabled()).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(2);

    // 仅更新 invite_enabled：立即失效 invite_enabled 缓存，但保留 ad_enabled 缓存
    const updatedInvite = await ops.setOpsSwitch('invite_enabled', false);
    expect(updatedInvite).toEqual({ key: 'invite_enabled', value: false, updatedAt: 200_000 });
    expect(await ops.isInviteEnabled()).toBe(false);
    expect(await ops.isAdEnabled()).toBe(true);
    expect(getSpy).toHaveBeenCalledTimes(3);

    // pause_border_deadlines: true 记录 pausedAt，重复开启/关闭再重开均保留原 pausedAt 供 tick 补回完整暂停时长
    nowMs = 210_000;
    const paused = await ops.setOpsSwitch('pause_border_deadlines', true);
    expect(paused).toEqual({
      key: 'pause_border_deadlines',
      value: { active: true, pausedAt: 210_000 },
      updatedAt: 210_000,
    });
    nowMs = 230_000;
    const repeatedPause = await ops.setOpsSwitch('pause_border_deadlines', true);
    expect(repeatedPause).toEqual({
      key: 'pause_border_deadlines',
      value: { active: true, pausedAt: 210_000 },
      updatedAt: 230_000,
    });
    nowMs = 240_000;
    const repeatedObjPause = await ops.setOpsSwitch('pause_border_deadlines', {
      active: true,
      pausedAt: null,
    });
    expect(repeatedObjPause).toEqual({
      key: 'pause_border_deadlines',
      value: { active: true, pausedAt: 210_000 },
      updatedAt: 240_000,
    });
    nowMs = 250_000;
    const resumed = await ops.setOpsSwitch('pause_border_deadlines', false);
    expect(resumed).toEqual({
      key: 'pause_border_deadlines',
      value: { active: false, pausedAt: 210_000 },
      updatedAt: 250_000,
    });
    nowMs = 260_000;
    const rePausedBeforeTick = await ops.setOpsSwitch('pause_border_deadlines', true);
    expect(rePausedBeforeTick).toEqual({
      key: 'pause_border_deadlines',
      value: { active: true, pausedAt: 210_000 },
      updatedAt: 260_000,
    });
    expect(await ops.getPauseBorderDeadlinesState()).toEqual({
      active: true,
      pausedAt: 210_000,
    });

    // ad_free_grant_limits 支持部分更新并保留其余默认值
    const limitsRes = await ops.setOpsSwitch('ad_free_grant_limits', { video_money: 9 });
    expect(limitsRes.value).toMatchObject({ video_money: 9, reroll_slot: 3 });

    // 非法输入一律抛出 BAD_REQUEST 且不落库
    await expect(ops.setOpsSwitch('invite_enabled', 'false')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(ops.setOpsSwitch('sync_interval_sec', 5)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(ops.setOpsSwitch('ad_disabled_purposes', ['end_city'])).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      ops.setOpsSwitch('min_client_version', PROTOCOL_VERSION + 1),
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(ops.setOpsSwitch('unknown_key' as never, true)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
  });
});
