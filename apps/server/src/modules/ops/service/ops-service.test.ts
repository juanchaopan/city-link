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
    const ops = createOpsService(() => 1234);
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
});
