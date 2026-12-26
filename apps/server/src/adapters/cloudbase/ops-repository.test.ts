import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobDoc } from '../../modules/ops/repository/ops-repository';

const opsState = vi.hoisted(() => ({
  jobs: new Map<string, Record<string, unknown>>(),
  switches: new Map<string, Record<string, unknown>>(),
  mails: new Map<string, Record<string, unknown>>(),
  notifyQuotas: new Map<string, Record<string, unknown>>(),
  mailQueryMaxLimit: 1000,
  subscribeSendSpy: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

function matchesFieldCond(actual: unknown, expected: unknown): boolean {
  if (typeof expected === 'object' && expected !== null && '$lte' in expected) {
    const bound = (expected as { $lte: number }).$lte;
    return typeof actual === 'number' && actual <= bound;
  }
  if (typeof expected === 'object' && expected !== null && '$in' in expected) {
    return (expected as { $in: unknown[] }).$in.includes(actual);
  }
  return actual === expected;
}

function matchJobCondition(doc: Record<string, unknown>, cond: Record<string, unknown>): boolean {
  for (const [k, v] of Object.entries(cond)) {
    if (k === '$or' && Array.isArray(v)) {
      if (!v.some((sub) => matchJobCondition(doc, sub as Record<string, unknown>))) return false;
      continue;
    }
    if (!matchesFieldCond(doc[k], v)) return false;
  }
  return true;
}

function getStore(name: string): Map<string, Record<string, unknown>> {
  if (name === 'ops_switch') return opsState.switches;
  if (name === 'mail') return opsState.mails;
  if (name === 'wx_notify_quota') return opsState.notifyQuotas;
  return opsState.jobs;
}

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    openapi: {
      subscribeMessage: {
        send: (...args: unknown[]) => opsState.subscribeSendSpy(...args),
      },
    },
    database: () => ({
      command: {
        lte: (v: unknown) => ({ $lte: v }),
        in: (v: readonly unknown[]) => ({ $in: v }),
        or: (list: readonly Record<string, unknown>[]) => ({ $or: list }),
      },
      collection: (name: string) => ({
        add: ({ data }: { data: Record<string, unknown> }) => {
          const id = String(data._id);
          if (getStore(name).has(id)) return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
          getStore(name).set(id, { ...data });
          return Promise.resolve({ _id: id });
        },
        doc: (id: string) => ({
          get: () => {
            const doc = getStore(name).get(id);
            if (!doc) return Promise.reject(new Error('document does not exist'));
            return Promise.resolve({ data: { ...doc } });
          },
          set: ({ data }: { data: Record<string, unknown> }) => {
            getStore(name).set(id, { _id: id, ...data });
            return Promise.resolve({ stats: { updated: 1 } });
          },
        }),
        where: (cond: Record<string, unknown>) => {
          let orderField = 'updated_at';
          let orderDir: 'asc' | 'desc' = 'asc';
          let limitCount = 1000;
          const query = {
            orderBy: (field: string, order: 'asc' | 'desc') => {
              orderField = field;
              orderDir = order;
              return query;
            },
            limit: (max: number) => {
              limitCount = name === 'mail' ? Math.min(max, opsState.mailQueryMaxLimit) : max;
              return query;
            },
            get: () => {
              const items = Array.from(getStore(name).values())
                .filter((d) => matchJobCondition(d, cond))
                .sort((a, b) => {
                  const diff = Number(a[orderField] ?? 0) - Number(b[orderField] ?? 0);
                  return orderDir === 'desc' ? -diff : diff;
                })
                .slice(0, limitCount);
              return Promise.resolve({ data: items.map((d) => ({ ...d })) });
            },
            update: ({ data }: { data: Record<string, unknown> }) => {
              let updated = 0;
              for (const doc of getStore(name).values()) {
                if (matchJobCondition(doc, cond)) {
                  Object.assign(doc, data);
                  updated += 1;
                }
              }
              return Promise.resolve({ stats: { updated } });
            },
          };
          return query;
        },
      }),
      runTransaction: async <T>(run: (tx: unknown) => Promise<T>): Promise<T> =>
        run({
          collection: (name: string) => ({
            doc: (id: string) => ({
              get: () => {
                const doc = getStore(name).get(id);
                if (!doc) return Promise.reject(new Error('document does not exist'));
                return Promise.resolve({ data: { ...doc } });
              },
              update: ({ data }: { data: Record<string, unknown> }) => {
                const doc = getStore(name).get(id);
                if (doc) Object.assign(doc, data);
                return Promise.resolve({ stats: { updated: doc ? 1 : 0 } });
              },
            }),
            add: ({ data }: { data: Record<string, unknown> }) => {
              const id = String(data._id);
              if (getStore(name).has(id)) return Promise.reject(new Error('DOCUMENT_ID_EXIST'));
              getStore(name).set(id, { ...data });
              return Promise.resolve({ _id: id });
            },
          }),
        }),
    }),
  },
}));

import {
  createCloudbaseJobQueueRepository,
  createCloudbaseMailRepository,
  createCloudbaseNotifyQuotaRepository,
  createCloudbaseOpsSwitchRepository,
  createCloudbaseWeChatSubscribeSender,
} from './ops-repository';

function sampleJob(id: string): JobDoc {
  return {
    id,
    kind: 'city_move_in',
    key: id.replace('city_move_in_', ''),
    step: 0,
    state: 'pending',
    payload: {},
    lease_until: 0,
    owner: null,
    retries: 0,
    updated_at: 1_000,
  };
}

describe('云开发 ops 仓储', () => {
  beforeEach(() => {
    opsState.jobs.clear();
    opsState.switches.clear();
    opsState.mails.clear();
    opsState.notifyQuotas.clear();
    opsState.mailQueryMaxLimit = 1000;
    opsState.subscribeSendSpy.mockReset();
  });

  it('幂等入队、支持失败退避 lease_until、跳过 excludeIds 并完成/重排任务', async () => {
    const repo = createCloudbaseJobQueueRepository();
    const first = await repo.enqueueJob(sampleJob('city_move_in_c1'));
    const dup = await repo.enqueueJob({ ...sampleJob('city_move_in_c1'), retries: 99 });
    expect(dup.retries).toBe(first.retries);

    // 抢占任务并标记失败退避至 61_000
    const claimed = await repo.acquireNextJob('city_move_in', 'w1', 31_000, 1_000);
    expect(claimed?.id).toBe('city_move_in_c1');

    await repo.failJob('city_move_in_c1', 'w1', {
      retries: 1,
      state: 'pending',
      leaseUntil: 61_000,
      updatedAt: 1_000,
    });

    // 退避期内不可被抢占
    expect(await repo.acquireNextJob('city_move_in', 'w2', 40_000, 10_000)).toBeNull();

    // excludeIds 指定跳过该任务
    expect(
      await repo.acquireNextJob('city_move_in', 'w2', 91_000, 61_000, new Set(['city_move_in_c1'])),
    ).toBeNull();

    // 跨过退避期后可重新抢占、重排并最终完成
    const retried = await repo.acquireNextJob('city_move_in', 'w2', 91_000, 61_000);
    expect(retried?.retries).toBe(1);

    await repo.rescheduleJob('city_move_in_c1', 'w2', {
      step: 1,
      payload: { left: 1 },
      updatedAt: 62_000,
    });
    const finalClaim = await repo.acquireNextJob('city_move_in', 'w3', 92_000, 62_000);
    expect(finalClaim?.step).toBe(1);

    await repo.completeJob('city_move_in_c1', 'w3', 63_000);
    expect(opsState.jobs.get('city_move_in_c1')?.state).toBe('done');
  });

  it('ops_switch 读写开关文档', async () => {
    const repo = createCloudbaseOpsSwitchRepository();
    expect(await repo.getSwitch('new_player_paused')).toBeNull();
    await repo.setSwitch('new_player_paused', true, 5_000);
    expect(await repo.getSwitch('new_player_paused')).toEqual({
      key: 'new_player_paused',
      value: true,
      updated_at: 5_000,
    });
  });

  it('mail 仓储支持幂等建信、分栏查询防截断早期 pending、严格校验归属的批量已读', async () => {
    const repo = createCloudbaseMailRepository();
    const pendingMail = {
      id: 'level_reward_p1_2',
      player_id: 'p1',
      city_id: 'p1_1',
      category: 'pending' as const,
      kind: 'level_reward' as const,
      payload: { level: 2, money: 1_500_000 },
      created_at: 1_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    };
    const noticeMail = {
      id: 'notice_1',
      player_id: 'p1',
      city_id: null,
      category: 'notice' as const,
      kind: 'announcement' as const,
      payload: { title: '公告' },
      created_at: 2_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    };

    expect((await repo.createMailIdempotent(pendingMail)).created).toBe(true);
    expect((await repo.createMailIdempotent(pendingMail)).created).toBe(false);
    expect((await repo.createMailIdempotent(noticeMail)).created).toBe(true);

    // 越权或包含不存在 ID -> 直接抛 NOT_FOUND 且零部分写入
    await expect(
      repo.markMailsRead('p1', ['notice_1', 'missing_id'], 5_000, 9_000),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(repo.markMailsRead('p2', ['notice_1'], 5_000, 9_000)).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(opsState.mails.get('notice_1')?.read_at).toBeNull();

    const updated = await repo.markMailsRead('p1', ['notice_1', 'level_reward_p1_2'], 5_000, 9_000);
    expect(updated.sort()).toEqual(['level_reward_p1_2', 'notice_1']);
    expect(opsState.mails.get('notice_1')?.expires_at).toBe(9_000);
    expect(opsState.mails.get('level_reward_p1_2')?.expires_at).toBeNull();

    // 重复标记本人已读信 -> 不抛错，返回空数组
    expect(await repo.markMailsRead('p1', ['notice_1'], 6_000, 10_000)).toEqual([]);

    // 120 封较新 notice 信在单路查询限 100 条下，分两路按 category 查询仍完整拉回早期 pending 信
    opsState.mailQueryMaxLimit = 100;
    for (let i = 0; i < 120; i += 1) {
      await repo.createMailIdempotent({
        id: `notice_flood_${String(i)}`,
        player_id: 'p1',
        city_id: null,
        category: 'notice',
        kind: 'announcement',
        payload: { title: `公告 ${String(i)}` },
        created_at: 10_000 + i,
        read_at: null,
        resolved_at: null,
        expires_at: null,
      });
    }
    const listed = await repo.listMailsByPlayer('p1');
    expect(listed.some((m) => m.id === 'level_reward_p1_2')).toBe(true);
  });

  it('wx_notify_quota 仓储支持累加、扣减、清零与读取，WeChatSubscribeSender 在模板未配置时跳过、配置时调用云调用', async () => {
    const quotaRepo = createCloudbaseNotifyQuotaRepository();
    const added1 = await quotaRepo.incrementQuotas({
      playerId: 'p1',
      counts: { border_deadline: 2 },
      openid: 'wx_openid_1',
      nowMs: 1_000,
    });
    expect(added1[0]).toMatchObject({ remaining: 2, last_sent_beijing_date: null });
    const added2 = await quotaRepo.incrementQuotas({
      playerId: 'p1',
      counts: { border_deadline: 1 },
      openid: 'wx_openid_1',
      nowMs: 2_000,
    });
    expect(added2[0]?.remaining).toBe(3);

    const consumed = await quotaRepo.consumeQuotaOnSent({
      playerId: 'p1',
      template: 'border_deadline',
      beijingDate: '20260510',
      nowMs: 3_000,
    });
    expect(consumed).toBe(true);
    const list = await quotaRepo.findByPlayer('p1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      template: 'border_deadline',
      remaining: 2,
      last_sent_beijing_date: '20260510',
    });

    await quotaRepo.incrementQuotas({
      playerId: 'p2',
      counts: { bankrupt_deadline: 1 },
      openid: 'wx_openid_2',
      nowMs: 3_500,
    });
    expect(await quotaRepo.findByPlayers([])).toEqual([]);
    const batchQuotas = await quotaRepo.findByPlayers(['p1', 'p2', 'p1']);
    expect(batchQuotas).toHaveLength(2);
    expect(batchQuotas.map((q) => q.player_id).sort()).toEqual(['p1', 'p2']);

    await quotaRepo.zeroQuotaOnFailure('p1', 'border_deadline', 4_000);
    expect((await quotaRepo.findByPlayer('p1'))[0]?.remaining).toBe(0);

    // 微信订阅发送器：未配置环境变量时安全跳过
    const prevBorderEnv = process.env.WX_SUBSCRIBE_TMPL_BORDER;
    delete process.env.WX_SUBSCRIBE_TMPL_BORDER;
    const sender = createCloudbaseWeChatSubscribeSender();
    const skipped = await sender.send({
      playerId: 'p1',
      openid: 'wx_openid_1',
      template: 'border_deadline',
      title: '线头提醒',
      detail: '还有 1 天',
      deadlineAt: 5_000,
    });
    expect(skipped).toMatchObject({ ok: true, skipped: true });
    expect(opsState.subscribeSendSpy).not.toHaveBeenCalled();

    // 配置模板 ID 后调用 openapi.subscribeMessage.send；失败时返回 { ok: false }
    process.env.WX_SUBSCRIBE_TMPL_BORDER = 'tmpl_border_1';
    opsState.subscribeSendSpy.mockResolvedValueOnce({ errCode: 0 });
    const okRes = await sender.send({
      playerId: 'p1',
      openid: 'wx_openid_1',
      template: 'border_deadline',
      title: '线头提醒',
      detail: '还有 1 天',
      deadlineAt: 5_000,
    });
    expect(okRes).toEqual({ ok: true });
    expect(opsState.subscribeSendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ touser: 'wx_openid_1', templateId: 'tmpl_border_1' }),
    );

    opsState.subscribeSendSpy.mockRejectedValueOnce(new Error('43101 user refuse'));
    const failRes = await sender.send({
      playerId: 'p1',
      openid: 'wx_openid_1',
      template: 'border_deadline',
      title: '线头提醒',
      detail: '还有 1 天',
      deadlineAt: 5_000,
    });
    expect(failRes).toMatchObject({ ok: false, error: '43101 user refuse' });

    if (prevBorderEnv === undefined) delete process.env.WX_SUBSCRIBE_TMPL_BORDER;
    else process.env.WX_SUBSCRIBE_TMPL_BORDER = prevBorderEnv;
  });
});
