import { pickDefaultAvatarId, REQUIRED_PRIVACY_VERSION } from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryContentModerator } from '../../../adapters/memory/content-moderator';
import { memoryHashOpenid } from '../../../adapters/memory/hash-openid';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import { createMemoryIdentityRepository } from '../../../adapters/memory/identity-repository';
import { AppError } from '../../shared';
import type { IdentityRepository } from '../repository/identity-repository';
import { createIdentityService } from './identity-service';

function makeService(
  repository: IdentityRepository,
  now: () => number,
  generateId = createMemoryIdGenerator('player'),
) {
  return createIdentityService({
    repository,
    hashOpenid: memoryHashOpenid,
    moderator: createMemoryContentModerator(),
    generateId,
    now,
  });
}

describe('身份服务', () => {
  it('首次进入按加盐哈希建档、分配确定性动物头像且初始隐私版本为 0', async () => {
    const repository = createMemoryIdentityRepository();
    const createSpy = vi.spyOn(repository, 'createPlayerWithOpenid');
    const nowMs = Date.parse('2026-11-01T10:00:00+08:00');
    const service = makeService(repository, () => nowMs);

    const { player, serverTime } = await service.resolveOrCreatePlayer('wx-openid-alpha');

    expect(serverTime).toBe(nowMs);
    expect(player.id).toBe('player_1');
    expect(player.avatar_id).toBe(pickDefaultAvatarId('player_1'));
    expect(player.privacy_version).toBe(0);
    expect(player.privacy_agreed_at).toBeNull();
    expect(createSpy).toHaveBeenCalledOnce();
    const [storedHash] = createSpy.mock.calls[0] ?? [];
    expect(storedHash).toBe(memoryHashOpenid('wx-openid-alpha'));
    expect(storedHash).not.toContain('wx-openid-alpha');
  });

  it('同一 openid 在同一北京时间自然日再次进入不重写活跃时间，跨北京时间自然日才更新', async () => {
    const repository = createMemoryIdentityRepository();
    const updateSpy = vi.spyOn(repository, 'updateLastOnlineAt');
    let currentTime = Date.parse('2026-11-01T00:05:00+08:00');
    const service = makeService(repository, () => currentTime);

    const first = await service.resolveOrCreatePlayer('wx-openid-day');
    currentTime = Date.parse('2026-11-01T23:59:59+08:00');
    const sameDay = await service.resolveOrCreatePlayer('wx-openid-day');

    expect(sameDay.player.id).toBe(first.player.id);
    expect(updateSpy).not.toHaveBeenCalled();

    currentTime = Date.parse('2026-11-02T00:00:01+08:00');
    const nextDay = await service.resolveOrCreatePlayer('wx-openid-day');
    expect(nextDay.player.last_online_at).toBe(currentTime);
    expect(updateSpy).toHaveBeenCalledOnce();
    expect(updateSpy).toHaveBeenCalledWith(first.player.id, currentTime);
  });

  it('跨零点乱序请求早于已有活跃自然日时不倒退覆写 last_online_at', async () => {
    const repository = createMemoryIdentityRepository();
    const updateSpy = vi.spyOn(repository, 'updateLastOnlineAt');
    const laterTime = Date.parse('2026-11-02T00:00:01+08:00');
    const earlierTime = Date.parse('2026-11-01T23:59:59+08:00');
    let currentTime = laterTime;
    const service = makeService(repository, () => currentTime);

    await service.resolveOrCreatePlayer('wx-openid-skew');
    currentTime = earlierTime;
    await service.resolveOrCreatePlayer('wx-openid-skew');

    expect(updateSpy).not.toHaveBeenCalled();
  });

  it('并发首次进入触发 openid_exists 冲突时回退重读同一玩家档案', async () => {
    const backing = createMemoryIdentityRepository();
    const openid = 'wx-openid-race';
    const openidHash = memoryHashOpenid(openid);
    const firstTime = Date.parse('2026-11-01T23:59:59+08:00');
    const secondTime = Date.parse('2026-11-02T00:00:01+08:00');

    let findCount = 0;
    const racingRepo: IdentityRepository = {
      ...backing,
      async findPlayerByOpenidHash(hash) {
        findCount += 1;
        if (findCount === 1) {
          await backing.createPlayerWithOpenid(hash, {
            id: 'raced-player-1',
            kind: 'human',
            nickname: '',
            avatar_id: pickDefaultAvatarId('raced-player-1'),
            name_status: 'default',
            privacy_version: 0,
            privacy_agreed_at: null,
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
    };
    const updateSpy = vi.spyOn(racingRepo, 'updateLastOnlineAt');
    const service = makeService(racingRepo, () => secondTime);

    const { player } = await service.resolveOrCreatePlayer(openid);
    const existing = await backing.findPlayerByOpenidHash(openidHash);

    expect(player.id).toBe(existing?.id);
    expect(updateSpy).toHaveBeenCalledWith('raced-player-1', secondTime);
  });

  it('agreePrivacy 校验版本号并落库 privacy_version 与 privacy_agreed_at', async () => {
    const repository = createMemoryIdentityRepository();
    const nowMs = 1_700_000_000_000;
    const service = makeService(repository, () => nowMs);

    await expect(service.agreePrivacy('wx-openid-p', REQUIRED_PRIVACY_VERSION + 1)).rejects.toThrow(
      AppError,
    );

    const result = await service.agreePrivacy('wx-openid-p', REQUIRED_PRIVACY_VERSION);
    expect(result).toEqual({
      privacyVersion: REQUIRED_PRIVACY_VERSION,
      agreedAt: nowMs,
      serverTime: nowMs,
    });

    const stored = await repository.findPlayerByOpenidHash(memoryHashOpenid('wx-openid-p'));
    expect(stored?.privacy_version).toBe(REQUIRED_PRIVACY_VERSION);
    expect(stored?.privacy_agreed_at).toBe(nowMs);
  });

  it('openid 为空时抛出 UNAUTHORIZED', async () => {
    const service = makeService(createMemoryIdentityRepository(), () => 1_700_000_000_000);
    await expect(service.resolveOrCreatePlayer('   ')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  });

  it('completeConnectGuide 首次写入 guide_connect_done，二次调用幂等跳过写库', async () => {
    const repository = createMemoryIdentityRepository();
    const markSpy = vi.spyOn(repository, 'markConnectGuideDone');
    let nowMs = 1_700_000_000_000;
    const service = makeService(repository, () => nowMs);

    const { player } = await service.resolveOrCreatePlayer('wx-openid-guide');
    expect(player.guide_connect_done).toBe(false);

    nowMs += 5_000;
    const first = await service.completeConnectGuide('wx-openid-guide');
    expect(first).toEqual({ serverTime: nowMs, guideConnectDone: true });
    expect(markSpy).toHaveBeenCalledTimes(1);
    expect(markSpy).toHaveBeenCalledWith(player.id);

    const stored = await repository.findPlayerById(player.id);
    expect(stored?.guide_connect_done).toBe(true);

    nowMs += 5_000;
    const second = await service.completeConnectGuide('wx-openid-guide');
    expect(second).toEqual({ serverTime: nowMs, guideConnectDone: true });
    expect(markSpy).toHaveBeenCalledTimes(1);
  });

  it('completeConnectGuide 对空 openid 或未建档返回 UNAUTHORIZED，对受限或注销中账号返回 ACCOUNT_RESTRICTED', async () => {
    const repository = createMemoryIdentityRepository();
    const markSpy = vi.spyOn(repository, 'markConnectGuideDone');
    const nowMs = 1_700_000_000_000;
    const service = makeService(repository, () => nowMs);

    await expect(service.completeConnectGuide('   ')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
    await expect(service.completeConnectGuide('wx-openid-missing')).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    const restrictedOpenid = 'wx-openid-restricted';
    await repository.createPlayerWithOpenid(memoryHashOpenid(restrictedOpenid), {
      id: 'player-restricted',
      kind: 'human',
      nickname: '',
      avatar_id: 1,
      name_status: 'default',
      privacy_version: 1,
      privacy_agreed_at: nowMs,
      created_at: nowMs,
      last_online_at: nowMs,
      status: 'restricted',
      city_id: null,
      city_count: 0,
      levels_rewarded: [],
      guide_connect_done: false,
    });
    await expect(service.completeConnectGuide(restrictedOpenid)).rejects.toMatchObject({
      code: 'ACCOUNT_RESTRICTED',
    });

    const deletingOpenid = 'wx-openid-deleting';
    await repository.createPlayerWithOpenid(memoryHashOpenid(deletingOpenid), {
      id: 'player-deleting',
      kind: 'human',
      nickname: '',
      avatar_id: 2,
      name_status: 'default',
      privacy_version: 1,
      privacy_agreed_at: nowMs,
      created_at: nowMs,
      last_online_at: nowMs,
      status: 'deleting',
      city_id: null,
      city_count: 0,
      levels_rewarded: [],
      guide_connect_done: false,
    });
    await expect(service.completeConnectGuide(deletingOpenid)).rejects.toMatchObject({
      code: 'ACCOUNT_RESTRICTED',
    });
    expect(markSpy).not.toHaveBeenCalled();
  });
});
