import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';

interface FakeCollectionState {
  docs: Map<string, Record<string, unknown>>;
}

interface MockState {
  collections: Map<string, FakeCollectionState>;
  transactionRejection: (() => Promise<never>) | null;
  updateCalls: { collection: string; id: string; data: Record<string, unknown> }[];
  whereInCalls: number;
}

const mockState: MockState = vi.hoisted(() => ({
  collections: new Map<string, FakeCollectionState>(),
  transactionRejection: null,
  updateCalls: [],
  whereInCalls: 0,
}));

function getCollection(name: string): FakeCollectionState {
  let state = mockState.collections.get(name);
  if (!state) {
    state = { docs: new Map() };
    mockState.collections.set(name, state);
  }
  return state;
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    database: () => ({
      command: {
        in: (values: readonly unknown[]) => ({ $in: values }),
      },
      collection: (name: string) => ({
        where: (condition: Record<string, unknown>) => ({
          limit: () => ({
            get: () => {
              const id = condition._id;
              if (typeof id === 'object' && id !== null && '$in' in id) {
                mockState.whereInCalls += 1;
                const ids = (id as { $in: unknown[] }).$in;
                const data = Array.from(getCollection(name).docs.values()).filter((doc) =>
                  ids.includes(doc._id),
                );
                return Promise.resolve({ data });
              }
              if (typeof id !== 'string') return Promise.resolve({ data: [] });
              const found = getCollection(name).docs.get(id);
              return Promise.resolve({ data: found ? [found] : [] });
            },
          }),
        }),
        doc: (id: string) => ({
          update: ({ data }: { data: Record<string, unknown> }) => {
            mockState.updateCalls.push({ collection: name, id, data });
            const existing = getCollection(name).docs.get(id);
            if (existing) {
              Object.assign(existing, data);
            }
            return Promise.resolve({ stats: { updated: existing ? 1 : 0 } });
          },
        }),
      }),
      runTransaction: async (run: (tx: unknown) => Promise<unknown>) => {
        if (mockState.transactionRejection !== null) {
          await mockState.transactionRejection();
        }
        const staged: { collection: string; id: string; doc: Record<string, unknown> }[] = [];
        const tx = {
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => {
                const found = getCollection(name).docs.get(id);
                if (!found) return Promise.reject(new Error('document does not exist'));
                return Promise.resolve({ data: { ...found } });
              },
              update: ({ data }: { data: Record<string, unknown> }) => {
                const existing = getCollection(name).docs.get(id);
                if (existing) Object.assign(existing, data);
                return Promise.resolve({ stats: { updated: existing ? 1 : 0 } });
              },
            }),
            add: ({ data }: { data: Record<string, unknown> }) => {
              const id = String(data._id);
              if (getCollection(name).docs.has(id)) {
                return Promise.reject(
                  Object.assign(new Error('DOCUMENT_ID_EXIST'), { errCode: -502001 }),
                );
              }
              staged.push({ collection: name, id, doc: { ...data } });
              return Promise.resolve({ _id: id });
            },
          }),
        };
        const result = await run(tx);
        for (const item of staged) {
          getCollection(item.collection).docs.set(item.id, item.doc);
        }
        return result;
      },
    }),
  },
}));

import { createCloudbaseIdentityRepository } from './identity-repository';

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
    mockState.collections.clear();
    mockState.transactionRejection = null;
    mockState.updateCalls.length = 0;
    mockState.whereInCalls = 0;
  });

  it('在事务里写入 player_openid 与 player，并支持按哈希和玩家编号查回', async () => {
    const repo = createCloudbaseIdentityRepository();

    expect(await repo.findPlayerByOpenidHash('hash-1')).toBeNull();

    const sample = makeSamplePlayer('player-1');
    const created = await repo.createPlayerWithOpenid('hash-1', sample);
    expect(created.created).toBe(true);
    if (!created.created) return;

    expect(created.player).toEqual(sample);
    expect(getCollection('player_openid').docs.get('hash-1')).toEqual({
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
      mockState.transactionRejection = vi.fn<() => Promise<never>>().mockRejectedValue(error);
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
      mockState.transactionRejection = vi.fn<() => Promise<never>>().mockRejectedValue(error);
      await expect(repo.createPlayerWithOpenid(hash, makeSamplePlayer('p-err'))).rejects.toBe(
        error,
      );
    }
  });

  it('updateLastOnlineAt 与 updatePrivacyAgreement 更新对应字段', async () => {
    const repo = createCloudbaseIdentityRepository();
    const created = await repo.createPlayerWithOpenid(
      'hash-touch',
      makeSamplePlayer('player-touch'),
    );
    expect(created.created).toBe(true);
    if (!created.created) return;

    await repo.updateLastOnlineAt('player-touch', 1_700_100_000_000);
    await repo.updatePrivacyAgreement('player-touch', 1, 1_700_200_000_000);

    const updated = await repo.findPlayerByOpenidHash('hash-touch');
    expect(updated?.last_online_at).toBe(1_700_100_000_000);
    expect(updated?.privacy_version).toBe(1);
    expect(updated?.privacy_agreed_at).toBe(1_700_200_000_000);
  });

  it('findPlayersByIds 空数组直接返回且非空使用单次 _.in 批量查询', async () => {
    const repo = createCloudbaseIdentityRepository();
    expect(await repo.findPlayersByIds([])).toEqual([]);
    expect(mockState.whereInCalls).toBe(0);

    const p1 = makeSamplePlayer('player-a');
    const p2 = makeSamplePlayer('player-b');
    await repo.createPlayerWithOpenid('hash-a', p1);
    await repo.createPlayerWithOpenid('hash-b', p2);

    const found = await repo.findPlayersByIds(['player-a', 'player-b', 'player-a', 'missing']);
    expect(found).toHaveLength(2);
    expect(found.map((p) => p.id).sort()).toEqual(['player-a', 'player-b']);
    expect(mockState.whereInCalls).toBe(1);
  });

  it('claimPlayerLevelRewardFlag 原子判重并兼容缺失 levels_rewarded 的旧文档', async () => {
    const repo = createCloudbaseIdentityRepository();
    const legacy = makeSamplePlayer('player-legacy');
    const raw: Record<string, unknown> = { ...legacy, _id: legacy.id };
    delete raw.id;
    delete raw.levels_rewarded;
    getCollection('player').docs.set(legacy.id, raw);

    const loaded = await repo.findPlayerById(legacy.id);
    expect(loaded?.levels_rewarded).toEqual([]);

    expect(await repo.claimPlayerLevelRewardFlag(legacy.id, 2)).toBe(true);
    expect(await repo.claimPlayerLevelRewardFlag(legacy.id, 2)).toBe(false);
    expect(await repo.claimPlayerLevelRewardFlag(legacy.id, 3)).toBe(true);
    expect((await repo.findPlayerById(legacy.id))?.levels_rewarded).toEqual([2, 3]);
  });
});
