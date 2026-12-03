import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NewPlayerRecord } from '../../modules/identity/repository/identity-repository';

interface FakeCollectionState {
  docs: Map<string, Record<string, unknown>>;
}

interface MockState {
  collections: Map<string, FakeCollectionState>;
  transactionError: Error | null;
  updateCalls: { collection: string; id: string; data: Record<string, unknown> }[];
}

const mockState: MockState = vi.hoisted(() => ({
  collections: new Map<string, FakeCollectionState>(),
  transactionError: null,
  updateCalls: [],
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
      collection: (name: string) => ({
        where: (condition: Record<string, unknown>) => ({
          limit: () => ({
            get: () => {
              const id = condition._id;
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
        if (mockState.transactionError !== null) {
          throw mockState.transactionError;
        }
        const staged: { collection: string; id: string; doc: Record<string, unknown> }[] = [];
        const tx = {
          collection: (name: string) => ({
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
        await run(tx);
        for (const item of staged) {
          getCollection(item.collection).docs.set(item.id, item.doc);
        }
      },
    }),
  },
}));

import { createCloudbaseIdentityRepository } from './identity-repository';

const samplePlayer: NewPlayerRecord = {
  kind: 'human',
  nickname: '',
  avatar_id: 1,
  name_status: 'default',
  created_at: 1_700_000_000_000,
  last_online_at: 1_700_000_000_000,
  status: 'active',
  city_id: null,
  city_count: 0,
  levels_rewarded: [],
  guide_connect_done: false,
};

describe('云开发 identity 仓储', () => {
  beforeEach(() => {
    mockState.collections.clear();
    mockState.transactionError = null;
    mockState.updateCalls.length = 0;
  });

  it('在事务里写入 player_openid 与 player，并支持按哈希查回', async () => {
    const repo = createCloudbaseIdentityRepository();

    expect(await repo.findPlayerByOpenidHash('hash-1')).toBeNull();

    const created = await repo.createPlayerWithOpenid('hash-1', samplePlayer);
    expect(created.created).toBe(true);
    if (!created.created) return;

    expect(created.player.id.length).toBeGreaterThan(0);
    expect(getCollection('player_openid').docs.get('hash-1')).toEqual({
      _id: 'hash-1',
      player_id: created.player.id,
    });

    const found = await repo.findPlayerByOpenidHash('hash-1');
    expect(found).toEqual(created.player);
  });

  it('重复主键或事务冲突错误转为 openid_exists', async () => {
    const repo = createCloudbaseIdentityRepository();
    await repo.createPlayerWithOpenid('hash-dup', samplePlayer);

    const duplicate = await repo.createPlayerWithOpenid('hash-dup', samplePlayer);
    expect(duplicate).toEqual({ created: false, reason: 'openid_exists' });

    mockState.transactionError = new Error('E11000 duplicate key error collection');
    await expect(repo.createPlayerWithOpenid('hash-e11000', samplePlayer)).resolves.toEqual({
      created: false,
      reason: 'openid_exists',
    });

    mockState.transactionError = Object.assign(new Error('事务写冲突'), {
      errCode: -502003,
      errMsg: 'TransactionConflict',
    });
    await expect(repo.createPlayerWithOpenid('hash-conflict', samplePlayer)).resolves.toEqual({
      created: false,
      reason: 'openid_exists',
    });
  });

  it('其他数据库错误原样抛出', async () => {
    const repo = createCloudbaseIdentityRepository();
    mockState.transactionError = new Error('数据库连接超时');

    await expect(repo.createPlayerWithOpenid('hash-err', samplePlayer)).rejects.toThrow(
      '数据库连接超时',
    );
  });

  it('updateLastOnlineAt 更新 player 集合对应文档的活跃时间', async () => {
    const repo = createCloudbaseIdentityRepository();
    const created = await repo.createPlayerWithOpenid('hash-touch', samplePlayer);
    expect(created.created).toBe(true);
    if (!created.created) return;

    await repo.updateLastOnlineAt(created.player.id, 1_700_100_000_000);

    expect(mockState.updateCalls).toEqual([
      {
        collection: 'player',
        id: created.player.id,
        data: { last_online_at: 1_700_100_000_000 },
      },
    ]);
    const updated = await repo.findPlayerByOpenidHash('hash-touch');
    expect(updated?.last_online_at).toBe(1_700_100_000_000);
  });
});
