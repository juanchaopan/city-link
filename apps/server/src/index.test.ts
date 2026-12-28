import { createHash } from 'node:crypto';
import { enterResultSchema, PROTOCOL_VERSION } from '@city-link/protocol';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const envAndDb = vi.hoisted(() => {
  process.env.OPENID_HASH_SALT = 'unit-test-salt';
  process.env.AD_CALLBACK_TOKEN = 'index-test-ad-token';
  process.env.TICK_BUDGET_MS = '500';
  process.env.OPEN_REGION_BATCH_SIZE = '1';
  const store = new Map<string, Map<string, Record<string, unknown>>>();
  const wxContext = { OPENID: 'player-openid', SOURCE: 'wx_client' };
  const table = (name: string) => {
    let docs = store.get(name);
    if (!docs) {
      docs = new Map();
      store.set(name, docs);
    }
    return docs;
  };
  return { store, table, wxContext };
});

function matchesField(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$lte' in expected) {
    const bound = (expected as { $lte: number }).$lte;
    return typeof actual === 'number' && actual <= bound;
  }
  return actual === expected;
}

function matchCondition(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(cond)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchCondition(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (k === '$and' && Array.isArray(v)) {
      if (!v.every((sub) => matchCondition(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (!matchesField(doc[k], v)) return false;
  }
  return true;
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    getWXContext: () => ({ ...envAndDb.wxContext }),
    uploadFile: ({ cloudPath }: { cloudPath: string }) =>
      Promise.resolve({ fileID: `cloud://${cloudPath}` }),
    database: () => ({
      command: {
        gt: (v: unknown) => ({ $gt: v }),
        lte: (v: unknown) => ({ $lte: v }),
        in: (v: unknown) => ({ $in: v }),
        inc: (v: number) => ({ $inc: v }),
        and: (list: unknown[]) => ({ $and: list }),
        or: (list: unknown[]) => ({ $or: list }),
      },
      collection: (name: string) => ({
        where: (condition: Record<string, unknown>) => {
          const query = {
            orderBy: () => query,
            limit: () => query,
            get: () => {
              const items = Array.from(envAndDb.table(name).values()).filter((d) =>
                matchCondition(d, condition),
              );
              return Promise.resolve({ data: items });
            },
            update: ({ data }: { data: Record<string, unknown> }) => {
              let updated = 0;
              for (const doc of envAndDb.table(name).values()) {
                if (matchCondition(doc, condition)) {
                  Object.assign(doc, data);
                  updated += 1;
                }
              }
              return Promise.resolve({ stats: { updated } });
            },
          };
          return query;
        },
        doc: (id: string) => ({
          get: () => {
            const doc = envAndDb.table(name).get(id);
            return Promise.resolve({ data: doc ?? null });
          },
          update: ({ data }: { data: Record<string, unknown> }) => {
            const doc = envAndDb.table(name).get(id);
            if (doc) Object.assign(doc, data);
            return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
          },
          set: ({ data }: { data: Record<string, unknown> }) => {
            envAndDb.table(name).set(id, { _id: id, ...data });
            return Promise.resolve({ stats: { updated: 1 } });
          },
        }),
        add: ({ data }: { data: Record<string, unknown> }) => {
          const id = String(data._id);
          if (envAndDb.table(name).has(id)) {
            return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
          }
          envAndDb.table(name).set(id, { ...data });
          return Promise.resolve({ _id: id });
        },
      }),
      runTransaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> =>
        run({
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => Promise.resolve({ data: envAndDb.table(name).get(id) ?? null }),
              update: ({ data }: { data: Record<string, unknown> }) => {
                const doc = envAndDb.table(name).get(id);
                if (doc) Object.assign(doc, data);
                return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
              },
            }),
            add: ({ data }: { data: Record<string, unknown> }) => {
              const id = String(data._id);
              envAndDb.table(name).set(id, { ...data });
              return Promise.resolve({ _id: id });
            },
          }),
        }),
    }),
  },
}));

import { main } from './index';

describe('云函数入口', () => {
  beforeEach(() => {
    envAndDb.store.clear();
    envAndDb.wxContext.OPENID = 'player-openid';
    envAndDb.wxContext.SOURCE = 'wx_client';
  });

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
    if (!('ok' in first) || !first.ok || !('ok' in second) || !second.ok) return;

    const firstEnter = enterResultSchema.parse(first.data);
    const secondEnter = enterResultSchema.parse(second.data);
    expect(secondEnter.playerId).toBe(firstEnter.playerId);
    expect(envAndDb.table('player_openid').has('player-openid')).toBe(false);
    expect(envAndDb.table('player_openid').size).toBe(1);
  });

  it('拒绝带真实 OPENID 或非定时触发来源的伪造 Timer 事件（返回 BAD_REQUEST）', async () => {
    envAndDb.wxContext.OPENID = 'player-openid';
    envAndDb.wxContext.SOURCE = 'wx_client';
    const spoofed = await main({ Type: 'Timer', TriggerName: 'tick' }, { request_id: 'spoof-1' });
    expect(spoofed).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'spoof-1' });
    expect(envAndDb.table('country').size).toBe(0);

    envAndDb.wxContext.OPENID = '';
    envAndDb.wxContext.SOURCE = 'wx_http';
    const wrongSource = await main(
      { Type: 'Timer', TriggerName: 'tick' },
      { request_id: 'spoof-2' },
    );
    expect(wrongSource).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'spoof-2' });
    expect(envAndDb.table('country').size).toBe(0);
  });

  it('仅无 OPENID 且为真实定时触发器时执行 tick 并初始化第 1 国家与推进 open_region 任务', async () => {
    envAndDb.wxContext.OPENID = '';
    envAndDb.wxContext.SOURCE = 'wx_trigger';
    const response = await main({ Type: 'Timer', TriggerName: 'tick' }, { request_id: 'timer-1' });

    expect(response).toMatchObject({ ok: true, requestId: 'timer-1' });
    expect(envAndDb.table('country').has('c_1')).toBe(true);
    expect(envAndDb.table('job_queue').has('open_region_c_1_1')).toBe(true);
  });

  it('无 OPENID 时将 HTTP /adCallback 事件转交激励广告回调处理器，带 OPENID 时拒绝', async () => {
    const timestamp = '1700000010';
    const nonce = 'nonce-idx';
    const echostr = 'echo-index-ok';
    const signature = createHash('sha256')
      .update(['index-test-ad-token', timestamp, nonce].sort().join(''), 'utf8')
      .digest('hex');
    const httpEvent = {
      httpMethod: 'GET',
      path: '/adCallback',
      queryStringParameters: { signature, timestamp, nonce, echostr },
    };

    envAndDb.wxContext.OPENID = '';
    envAndDb.wxContext.SOURCE = 'wx_http';
    const okRes = await main(httpEvent, { request_id: 'http-1' });
    expect(okRes).toEqual({
      statusCode: 200,
      headers: { 'content-type': 'text/plain; charset=utf-8' },
      body: echostr,
    });

    // 带真实玩家 OPENID 伪造 HTTP 回调事件必须走普通 RPC 并返回 BAD_REQUEST
    envAndDb.wxContext.OPENID = 'player-openid';
    envAndDb.wxContext.SOURCE = 'wx_client';
    const spoofed = await main(httpEvent, { request_id: 'http-spoof' });
    expect(spoofed).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'http-spoof' });
  });
});
