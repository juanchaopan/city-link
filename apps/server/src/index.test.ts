import { enterResultSchema, PROTOCOL_VERSION } from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';

const envAndDb = vi.hoisted(() => {
  process.env.OPENID_HASH_SALT = 'unit-test-salt';
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const table = (name: string) => {
    let docs = store.get(name);
    if (!docs) {
      docs = new Map();
      store.set(name, docs);
    }
    return docs;
  };
  return { table };
});

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    getWXContext: () => ({ OPENID: 'player-openid' }),
    database: () => ({
      collection: (name: string) => ({
        where: ({ _id }: { _id: string }) => ({
          limit: () => ({
            get: () => {
              const doc = envAndDb.table(name).get(_id);
              return Promise.resolve({ data: doc ? [doc] : [] });
            },
          }),
        }),
        doc: (id: string) => ({
          update: ({ data }: { data: Record<string, unknown> }) => {
            const doc = envAndDb.table(name).get(id);
            if (doc) Object.assign(doc, data);
            return Promise.resolve({ stats: { updated: 1 } });
          },
        }),
      }),
      runTransaction: async (run: (tx: unknown) => Promise<unknown>) => {
        await run({
          collection: (name: string) => ({
            add: ({ data }: { data: Record<string, unknown> }) => {
              envAndDb.table(name).set(String(data._id), { ...data });
              return Promise.resolve({ _id: data._id });
            },
          }),
        });
      },
    }),
  },
}));

import { main } from './index';

describe('云函数入口', () => {
  it('响应 ping 并带上平台的请求编号', async () => {
    const response = await main(
      { action: 'ping', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-1' },
    );

    expect(response).toMatchObject({ ok: true, requestId: 'request-1' });
  });

  it('响应 enter 并在重复进入时返回同一玩家编号，且不落库原文 openid', async () => {
    const first = await main(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-2' },
    );
    const second = await main(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { request_id: 'request-3' },
    );

    expect(first).toMatchObject({ ok: true, requestId: 'request-2' });
    expect(second).toMatchObject({ ok: true, requestId: 'request-3' });
    if (!first.ok || !second.ok) return;

    const firstEnter = enterResultSchema.parse(first.data);
    const secondEnter = enterResultSchema.parse(second.data);
    expect(secondEnter.playerId).toBe(firstEnter.playerId);
    expect(envAndDb.table('player_openid').has('player-openid')).toBe(false);
    expect(envAndDb.table('player_openid').size).toBe(1);
  });
});
