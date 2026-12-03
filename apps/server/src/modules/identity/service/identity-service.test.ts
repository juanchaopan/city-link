import { describe, expect, it, vi } from 'vitest';
import { memoryHashOpenid } from '../../../adapters/memory/hash-openid';
import { createMemoryIdentityRepository } from '../../../adapters/memory/identity-repository';
import type { IdentityRepository } from '../repository/identity-repository';
import { createIdentityService } from './identity-service';

describe('身份服务', () => {
  it('首次进入按加盐哈希建档并返回玩家编号和服务端时间', async () => {
    const repository = createMemoryIdentityRepository();
    const createSpy = vi.spyOn(repository, 'createPlayerWithOpenid');
    const nowMs = Date.parse('2026-11-01T10:00:00+08:00');
    const service = createIdentityService({
      repository,
      hashOpenid: memoryHashOpenid,
      now: () => nowMs,
    });

    const result = await service.enter('wx-openid-alpha');

    expect(result).toEqual({ playerId: 'player-1', serverTime: nowMs });
    expect(createSpy).toHaveBeenCalledOnce();
    const [storedHash, record] = createSpy.mock.calls[0] ?? [];
    expect(storedHash).toBe(memoryHashOpenid('wx-openid-alpha'));
    expect(storedHash).not.toContain('wx-openid-alpha');
    expect(record).toEqual({
      kind: 'human',
      nickname: '',
      avatar_id: 1,
      name_status: 'default',
      created_at: nowMs,
      last_online_at: nowMs,
      status: 'active',
      city_id: null,
      city_count: 0,
      levels_rewarded: [],
      guide_connect_done: false,
    });
  });

  it('同一 openid 在同一北京时间自然日再次进入直接读回且不重写活跃时间', async () => {
    const repository = createMemoryIdentityRepository();
    const createSpy = vi.spyOn(repository, 'createPlayerWithOpenid');
    const updateSpy = vi.spyOn(repository, 'updateLastOnlineAt');
    let currentTime = Date.parse('2026-11-01T00:05:00+08:00');
    const service = createIdentityService({
      repository,
      hashOpenid: memoryHashOpenid,
      now: () => currentTime,
    });

    const first = await service.enter('wx-openid-same');
    currentTime = Date.parse('2026-11-01T23:59:59+08:00');
    const second = await service.enter('wx-openid-same');

    expect(second.playerId).toBe(first.playerId);
    expect(second.serverTime).toBe(currentTime);
    expect(createSpy).toHaveBeenCalledOnce();
    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('跨北京时间自然日再次进入时更新 last_online_at', async () => {
    const repository = createMemoryIdentityRepository();
    const updateSpy = vi.spyOn(repository, 'updateLastOnlineAt');
    let currentTime = Date.parse('2026-11-01T23:59:59+08:00');
    const service = createIdentityService({
      repository,
      hashOpenid: memoryHashOpenid,
      now: () => currentTime,
    });

    const first = await service.enter('wx-openid-cross-day');
    currentTime = Date.parse('2026-11-02T00:00:01+08:00');
    const second = await service.enter('wx-openid-cross-day');

    expect(second).toEqual({ playerId: first.playerId, serverTime: currentTime });
    expect(updateSpy).toHaveBeenCalledOnce();
    expect(updateSpy).toHaveBeenCalledWith(first.playerId, currentTime);

    const stored = await repository.findPlayerByOpenidHash(memoryHashOpenid('wx-openid-cross-day'));
    expect(stored?.last_online_at).toBe(currentTime);
  });

  it('跨零点乱序请求早于已有活跃自然日时不倒退覆写 last_online_at', async () => {
    const repository = createMemoryIdentityRepository();
    const updateSpy = vi.spyOn(repository, 'updateLastOnlineAt');
    const laterTime = Date.parse('2026-11-02T00:00:01+08:00');
    const earlierTime = Date.parse('2026-11-01T23:59:59+08:00');
    let currentTime = laterTime;
    const service = createIdentityService({
      repository,
      hashOpenid: memoryHashOpenid,
      now: () => currentTime,
    });

    const first = await service.enter('wx-openid-skew');
    currentTime = earlierTime;
    const second = await service.enter('wx-openid-skew');

    expect(second).toEqual({ playerId: first.playerId, serverTime: earlierTime });
    expect(updateSpy).not.toHaveBeenCalled();

    const stored = await repository.findPlayerByOpenidHash(memoryHashOpenid('wx-openid-skew'));
    expect(stored?.last_online_at).toBe(laterTime);
  });

  it('不同 openid 会建立彼此独立的玩家档案', async () => {
    const repository = createMemoryIdentityRepository();
    const service = createIdentityService({
      repository,
      hashOpenid: memoryHashOpenid,
      now: () => 1_700_000_000_000,
    });

    const first = await service.enter('wx-openid-1');
    const second = await service.enter('wx-openid-2');

    expect(first.playerId).not.toBe(second.playerId);
  });

  it('并发首次进入触发 openid_exists 冲突时回退重读同一玩家档案', async () => {
    const backing = createMemoryIdentityRepository();
    const openid = 'wx-openid-race';
    const openidHash = memoryHashOpenid(openid);
    const firstTime = Date.parse('2026-11-01T23:59:59+08:00');
    const secondTime = Date.parse('2026-11-02T00:00:01+08:00');

    let findCount = 0;
    const racingRepo: IdentityRepository = {
      async findPlayerByOpenidHash(hash) {
        findCount += 1;
        // 模拟两台设备同时首次进入：第一次读未命中，随后另一台设备先完成了写入。
        if (findCount === 1) {
          await backing.createPlayerWithOpenid(hash, {
            kind: 'human',
            nickname: '',
            avatar_id: 1,
            name_status: 'default',
            created_at: firstTime,
            last_online_at: firstTime,
            status: 'active',
            city_id: null,
            city_count: 0,
            levels_rewarded: [],
            guide_connect_done: false,
          });
          return null;
        }
        return backing.findPlayerByOpenidHash(hash);
      },
      createPlayerWithOpenid: (hash, player) => backing.createPlayerWithOpenid(hash, player),
      updateLastOnlineAt: (playerId, lastOnlineAt) =>
        backing.updateLastOnlineAt(playerId, lastOnlineAt),
    };
    const updateSpy = vi.spyOn(racingRepo, 'updateLastOnlineAt');
    const service = createIdentityService({
      repository: racingRepo,
      hashOpenid: memoryHashOpenid,
      now: () => secondTime,
    });

    const result = await service.enter(openid);
    const existing = await backing.findPlayerByOpenidHash(openidHash);

    expect(existing).not.toBeNull();
    expect(result).toEqual({ playerId: existing?.id, serverTime: secondTime });
    expect(updateSpy).toHaveBeenCalledWith(existing?.id, secondTime);
  });

  it('openid 为空或仅含空白时拒绝执行', async () => {
    const service = createIdentityService({
      repository: createMemoryIdentityRepository(),
      hashOpenid: memoryHashOpenid,
      now: () => 1_700_000_000_000,
    });

    await expect(service.enter('')).rejects.toThrow('缺少玩家身份标识');
    await expect(service.enter('   ')).rejects.toThrow('缺少玩家身份标识');
  });

  it('并发冲突后若重读不到玩家档案则抛出错误', async () => {
    const brokenRepo: IdentityRepository = {
      findPlayerByOpenidHash: () => Promise.resolve(null),
      createPlayerWithOpenid: () => Promise.resolve({ created: false, reason: 'openid_exists' }),
      updateLastOnlineAt: () => Promise.resolve(),
    };
    const service = createIdentityService({
      repository: brokenRepo,
      hashOpenid: memoryHashOpenid,
      now: () => 1_700_000_000_000,
    });

    await expect(service.enter('wx-openid-missing')).rejects.toThrow(
      '玩家映射已存在但读取玩家档案失败',
    );
  });
});
