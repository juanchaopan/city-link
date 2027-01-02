import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import { FakeCloudDatabase } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();

vi.mock('wx-server-sdk', () => ({
  default: { DYNAMIC_CURRENT_ENV: 'current', init: vi.fn(), database: () => fake },
}));

import { createCloudbaseIdentityRepository } from './identity-repository';

/** 让之后的事务一开始就带着这个错误失败。 */
function rejectTransactions(error: unknown): void {
  fake.onCall = ({ op }) => {
    if (op === 'transaction') throw error as Error;
  };
}

function makeSamplePlayer(id: string): PlayerDoc {
  return {
    id,
    kind: 'human',
    nickname: '',
    avatar_id: 3,
    name_status: 'default',
    privacy_version: 0,
    privacy_agreed_at: null,
    created_at: 1_700_000_000_000,
    last_online_at: 1_700_000_000_000,
    status: 'active',
    city_id: null,
    city_count: 0,
    levels_rewarded: [],
    guide_connect_done: false,
  };
}

describe('云开发 identity 仓储', () => {
  beforeEach(() => {
    fake.reset();
  });

  it('在事务里写入 player_openid 与 player，并支持按哈希和玩家编号查回', async () => {
    const repo = createCloudbaseIdentityRepository();

    expect(await repo.findPlayerByOpenidHash('hash-1')).toBeNull();

    const sample = makeSamplePlayer('player-1');
    const created = await repo.createPlayerWithOpenid('hash-1', sample);
    expect(created.created).toBe(true);
    if (!created.created) return;

    expect(created.player).toEqual(sample);
    expect(fake.table('player_openid').get('hash-1')).toEqual({
      _id: 'hash-1',
      player_id: 'player-1',
    });

    expect(await repo.findPlayerByOpenidHash('hash-1')).toEqual(sample);
    expect(await repo.findPlayerById('player-1')).toEqual(sample);
  });

  it('重复主键或事务冲突错误转为 openid_exists', async () => {
    const repo = createCloudbaseIdentityRepository();
    await repo.createPlayerWithOpenid('hash-dup', makeSamplePlayer('player-dup'));

    const duplicate = await repo.createPlayerWithOpenid(
      'hash-dup',
      makeSamplePlayer('player-dup-2'),
    );
    expect(duplicate).toEqual({ created: false, reason: 'openid_exists' });

    const conflictErrors: { hash: string; error: unknown }[] = [
      { hash: 'hash-e11000', error: new Error('E11000 duplicate key error collection') },
      {
        hash: 'hash-tx-code',
        error: { code: 'DATABASE_TRANSACTION_CONFLICT', message: 'database transaction conflict' },
      },
      {
        hash: 'hash-sdk-tx',
        error: { errCode: -501001, errMsg: 'database transaction conflict' },
      },
      {
        hash: 'hash-already-exist',
        error: Object.assign(new Error('document already exist'), { errCode: -502001 }),
      },
    ];

    for (const { hash, error } of conflictErrors) {
      rejectTransactions(error);
      await expect(repo.createPlayerWithOpenid(hash, makeSamplePlayer('p-err'))).resolves.toEqual({
        created: false,
        reason: 'openid_exists',
      });
    }
  });

  it('通用数据库错误、权限拒绝及含 11000 的普通错误原样抛出', async () => {
    const repo = createCloudbaseIdentityRepository();
    const nonConflictErrors: { hash: string; error: Error }[] = [
      { hash: 'hash-timeout', error: new Error('数据库连接超时') },
      {
        hash: 'hash-502001',
        error: Object.assign(new Error('database request fail'), { errCode: -502001 }),
      },
      {
        hash: 'hash-502003',
        error: Object.assign(new Error('database permission denied'), { errCode: -502003 }),
      },
      { hash: 'hash-11000-ms', error: new Error('timeout after 11000ms') },
    ];

    for (const { hash, error } of nonConflictErrors) {
      rejectTransactions(error);
      await expect(repo.createPlayerWithOpenid(hash, makeSamplePlayer('p-err'))).rejects.toBe(
        error,
      );
    }
  });

  it('updateLastOnlineAt、updatePrivacyAgreement 与 markConnectGuideDone 更新对应字段', async () => {
    const repo = createCloudbaseIdentityRepository();
    const created = await repo.createPlayerWithOpenid(
      'hash-touch',
      makeSamplePlayer('player-touch'),
    );
    expect(created.created).toBe(true);
    if (!created.created) return;

    await repo.updateLastOnlineAt('player-touch', 1_700_100_000_000);
    await repo.updatePrivacyAgreement('player-touch', 1, 1_700_200_000_000);
    await repo.markConnectGuideDone('player-touch');

    const updated = await repo.findPlayerByOpenidHash('hash-touch');
    expect(updated?.last_online_at).toBe(1_700_100_000_000);
    expect(updated?.privacy_version).toBe(1);
    expect(updated?.privacy_agreed_at).toBe(1_700_200_000_000);
    expect(updated?.guide_connect_done).toBe(true);
  });

  it('findPlayersByIds 空数组直接返回且非空使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseIdentityRepository();
    await repo.createPlayerWithOpenid('hash-a', makeSamplePlayer('player-a'));
    await repo.createPlayerWithOpenid('hash-b', makeSamplePlayer('player-b'));

    const queries: unknown[] = [];
    fake.onCall = ({ where }) => queries.push(where);
    expect(await repo.findPlayersByIds([])).toEqual([]);
    expect(queries).toEqual([]);

    const found = await repo.findPlayersByIds(['player-a', 'player-b', 'player-a', 'missing']);
    expect(found).toHaveLength(2);
    expect(found.map((p) => p.id).sort()).toEqual(['player-a', 'player-b']);
    expect(queries).toEqual([{ _id: { $in: ['player-a', 'player-b', 'missing'] } }]);
  });

  it('findPlayersByIds 超过 100 个 ID 时按 100 条分片查询且不截断结果', async () => {
    const repo = createCloudbaseIdentityRepository();
    const ids: string[] = [];
    for (let i = 0; i < 205; i += 1) {
      const id = `player_chunk_${String(i).padStart(3, '0')}`;
      ids.push(id);
      fake.table('player').set(id, { ...makeSamplePlayer(id), _id: id });
    }

    const batchSizes: number[] = [];
    fake.onCall = ({ where }) => {
      const inList = (where?._id as { $in?: unknown[] } | undefined)?.$in;
      if (Array.isArray(inList)) batchSizes.push(inList.length);
    };

    const found = await repo.findPlayersByIds([...ids, ids[0] ?? '']);
    expect(found).toHaveLength(205);
    expect(batchSizes).toEqual([100, 100, 5]);
  });

  it('findPlayerById 与 findPlayerByOpenidHash 兼容缺失 levels_rewarded 与 guide_connect_done 的旧文档', async () => {
    const repo = createCloudbaseIdentityRepository();
    const legacy = makeSamplePlayer('player-legacy');
    const raw: Record<string, unknown> = { ...legacy, _id: legacy.id };
    delete raw.id;
    delete raw.levels_rewarded;
    delete raw.guide_connect_done;
    fake.table('player').set(legacy.id, raw);
    fake.table('player_openid').set('hash-legacy', { _id: 'hash-legacy', player_id: legacy.id });

    const loaded = await repo.findPlayerById(legacy.id);
    const loadedByHash = await repo.findPlayerByOpenidHash('hash-legacy');
    expect(loaded?.levels_rewarded).toEqual([]);
    expect(loaded?.guide_connect_done).toBe(false);
    expect(loadedByHash?.guide_connect_done).toBe(false);
  });

  it('updatePlayerProfile、beginAccountDeleteTransaction、社交清理与维护查询/对账契约', async () => {
    const repo = createCloudbaseIdentityRepository();
    const p1 = { ...makeSamplePlayer('p_del'), city_id: 'p_del_1', last_online_at: 1_000 };
    const p2 = { ...makeSamplePlayer('p_keep'), city_id: null, last_online_at: 9_000 };
    await repo.createPlayerWithOpenid('hash_del', p1);
    await repo.createPlayerWithOpenid('hash_keep', p2);

    // 1. updatePlayerProfile 修改昵称与头像（事务冲突 1 次后重试成功）
    fake.failTransactions(1);
    const updated = await repo.updatePlayerProfile({
      playerId: 'p_del',
      nickname: '松鼠市长',
      nameStatus: 'approved',
      avatarId: 8,
    });
    expect(updated).toMatchObject({ nickname: '松鼠市长', name_status: 'approved', avatar_id: 8 });
    expect(await repo.updatePlayerProfile({ playerId: 'missing', avatarId: 2 })).toBeNull();

    // 2. listInactivePlayers / listPlayersWithCityId / reconcilePlayerCityId
    expect(
      (
        await repo.listInactivePlayers({
          lastOnlineAtLte: 5_000,
          requireActiveCity: true,
          limit: 10,
        })
      ).map((p) => p.id),
    ).toEqual(['p_del']);
    expect((await repo.listPlayersWithCityId(10)).map((p) => p.id)).toEqual(['p_del']);
    expect(await repo.reconcilePlayerCityId('p_del', 'wrong_city', null)).toBe(false);
    expect(await repo.reconcilePlayerCityId('p_del', 'p_del_1', 'p_del_2')).toBe(true);
    expect(fake.table('player').get('p_del')?.city_id).toBe('p_del_2');

    // 3. beginAccountDeleteTransaction 单事务置 deleting、立即删 player_openid 并入队 account_delete
    fake.failTransactions(1);
    const delTx = await repo.beginAccountDeleteTransaction({
      openidHash: 'hash_del',
      playerId: 'p_del',
      nowMs: 20_000,
    });
    expect(delTx).toEqual({ began: true, cityId: 'p_del_2' });
    expect(fake.table('player_openid').has('hash_del')).toBe(false);
    expect(fake.table('player').get('p_del')?.status).toBe('deleting');
    expect(fake.table('job_queue').get('account_delete_p_del')).toMatchObject({
      kind: 'account_delete',
      key: 'p_del',
      state: 'pending',
    });

    // 重复调用幂等返回 began: false
    expect(
      await repo.beginAccountDeleteTransaction({
        openidHash: 'hash_del',
        playerId: 'p_del',
        nowMs: 21_000,
      }),
    ).toEqual({ began: false, cityId: null });

    // 4. 社交记录与兜底 openid 清理（含集合不存在异常容错）及删除 player 文档
    fake.table('friendship').set('fr_1', { _id: 'fr_1', player_a: 'p_del', player_b: 'p_keep' });
    fake
      .table('invitation')
      .set('in_1', { _id: 'in_1', inviter_player_id: 'p_del', used_by: null });
    await repo.deletePlayerSocialRecords('p_del');
    expect(fake.table('friendship').size).toBe(0);
    expect(fake.table('invitation').size).toBe(0);

    fake.onCall = ({ collection }) => {
      if (collection === 'friendship') {
        throw Object.assign(new Error('database collection not exists'), { errCode: -502005 });
      }
    };
    await expect(repo.deletePlayerSocialRecords('p_del')).resolves.toBeUndefined();
    fake.onCall = null;

    fake.table('player_openid').set('hash_orphan', { _id: 'hash_orphan', player_id: 'p_del' });
    expect(await repo.deleteOpenidMappingsByPlayerId('p_del')).toBe(1);
    await repo.deletePlayerById('p_del');
    expect(fake.table('player').has('p_del')).toBe(false);
  });

  it('并发注销与重新注册：旧玩家已 deleting 或映射已归属新玩家时，beginAccountDeleteTransaction 绝不误删新玩家 openid 映射', async () => {
    const repo = createCloudbaseIdentityRepository();
    await repo.createPlayerWithOpenid('hash_re', makeSamplePlayer('p_old'));

    // 首次注销成功并解绑 hash_re
    expect(
      await repo.beginAccountDeleteTransaction({
        openidHash: 'hash_re',
        playerId: 'p_old',
        nowMs: 1_000,
      }),
    ).toEqual({ began: true, cityId: null });
    expect(fake.table('player_openid').has('hash_re')).toBe(false);

    // 玩家立即用同一 openid 重新注册为 p_new
    expect(await repo.createPlayerWithOpenid('hash_re', makeSamplePlayer('p_new'))).toMatchObject({
      created: true,
    });
    expect(fake.table('player_openid').get('hash_re')).toEqual({
      _id: 'hash_re',
      player_id: 'p_new',
    });

    // 迟到的旧玩家并发注销重试必须直接返回 began: false 且保留 p_new 的 player_openid 映射
    expect(
      await repo.beginAccountDeleteTransaction({
        openidHash: 'hash_re',
        playerId: 'p_old',
        nowMs: 2_000,
      }),
    ).toEqual({ began: false, cityId: null });
    expect(fake.table('player_openid').get('hash_re')).toEqual({
      _id: 'hash_re',
      player_id: 'p_new',
    });

    // 即使存在尚未 deleting 的 p_other 误传他人 openidHash，也不得删除归属 p_new 的映射
    fake.table('player').set('p_other', { ...makeSamplePlayer('p_other'), _id: 'p_other' });
    expect(
      await repo.beginAccountDeleteTransaction({
        openidHash: 'hash_re',
        playerId: 'p_other',
        nowMs: 3_000,
      }),
    ).toEqual({ began: true, cityId: null });
    expect(fake.table('player_openid').get('hash_re')).toEqual({
      _id: 'hash_re',
      player_id: 'p_new',
    });
  });

  it('restricted 账号调用 beginAccountDeleteTransaction 返回 reason=restricted，不删映射、不改状态且不入队任务', async () => {
    const repo = createCloudbaseIdentityRepository();
    const restrictedPlayer: PlayerDoc = {
      ...makeSamplePlayer('p_restricted'),
      status: 'restricted',
      city_id: 'p_restricted_1',
    };
    await repo.createPlayerWithOpenid('hash_restricted', restrictedPlayer);

    expect(
      await repo.beginAccountDeleteTransaction({
        openidHash: 'hash_restricted',
        playerId: 'p_restricted',
        nowMs: 5_000,
      }),
    ).toEqual({ began: false, cityId: null, reason: 'restricted' });

    expect(fake.table('player_openid').get('hash_restricted')).toEqual({
      _id: 'hash_restricted',
      player_id: 'p_restricted',
    });
    expect(fake.table('player').get('p_restricted')?.status).toBe('restricted');
    expect(fake.table('job_queue').has('account_delete_p_restricted')).toBe(false);
  });

  it('listHumanPlayersOnlineInRange 与 listHumanPlayersWithActiveCity 严格过滤 kind=human 并支持游标分页', async () => {
    const repo = createCloudbaseIdentityRepository();
    await repo.createPlayerWithOpenid('h1', {
      ...makeSamplePlayer('p_h1'),
      kind: 'human',
      last_online_at: 1_500,
      city_id: 'p_h1_1',
    });
    await repo.createPlayerWithOpenid('h2', {
      ...makeSamplePlayer('p_h2'),
      kind: 'human',
      last_online_at: 1_800,
      city_id: null,
    });
    await repo.createPlayerWithOpenid('b1', {
      ...makeSamplePlayer('p_b1'),
      kind: 'bot',
      last_online_at: 1_600,
      city_id: 'p_b1_1',
    });

    const page1 = await repo.listHumanPlayersOnlineInRange({
      startMs: 1_000,
      endMs: 2_000,
      limit: 1,
    });
    expect(page1).toEqual([{ id: 'p_h1', city_id: 'p_h1_1' }]);
    const page2 = await repo.listHumanPlayersOnlineInRange({
      startMs: 1_000,
      endMs: 2_000,
      limit: 1,
      afterId: 'p_h1',
    });
    expect(page2).toEqual([{ id: 'p_h2', city_id: null }]);

    const activeHumans = await repo.listHumanPlayersWithActiveCity(10);
    expect(activeHumans).toEqual([{ id: 'p_h1', city_id: 'p_h1_1' }]);
  });
});
