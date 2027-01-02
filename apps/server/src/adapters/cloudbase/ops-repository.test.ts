import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { JobDoc } from '../../modules/ops/repository/ops-repository';
import { FakeCloudDatabase } from '../../testing/fake-cloud-database';

const fake = new FakeCloudDatabase();
const subscribeSendSpy = vi.fn<(...args: unknown[]) => Promise<unknown>>();

vi.mock('wx-server-sdk', () => ({
  default: {
    DYNAMIC_CURRENT_ENV: 'current',
    init: vi.fn(),
    openapi: {
      subscribeMessage: { send: (...args: unknown[]) => subscribeSendSpy(...args) },
    },
    database: () => fake,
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
    fake.reset();
    subscribeSendSpy.mockReset();
  });

  it('幂等入队、支持失败退避 lease_until、跳过 excludeIds 并完成/重排任务', async () => {
    const repo = createCloudbaseJobQueueRepository();
    const jobs = fake.table('job_queue');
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
    expect(finalClaim).toMatchObject({ step: 1, payload: { left: 1 } });

    await repo.completeJob('city_move_in_c1', 'w3', 63_000);
    expect(jobs.get('city_move_in_c1')?.state).toBe('done');

    // city_end 完成后若再次入队（如前次竞态空跑完成），重新打开为 pending，任务内容整体换成这一次的
    await repo.enqueueJob({
      ...sampleJob('city_end_c2'),
      kind: 'city_end',
      key: 'c2',
      payload: { cityId: 'c2', endReason: 'border_deadline', remainingCount: 3 },
    });
    const endClaim = await repo.acquireNextJob('city_end', 'w4', 99_000, 64_000);
    expect(endClaim?.id).toBe('city_end_c2');
    await repo.completeJob('city_end_c2', 'w4', 65_000);
    expect(jobs.get('city_end_c2')?.state).toBe('done');
    const reopened = await repo.enqueueJob({
      ...sampleJob('city_end_c2'),
      kind: 'city_end',
      key: 'c2',
      payload: { cityId: 'c2', endReason: 'bankrupt' },
      updated_at: 70_000,
    });
    expect(reopened.state).toBe('pending');
    expect(reopened.payload).toEqual({ cityId: 'c2', endReason: 'bankrupt' });

    // getJobSummary 与 retryFailedJob 契约校验
    await repo.enqueueJob({
      ...sampleJob('city_move_in_fail_1'),
      state: 'failed',
      retries: 5,
      updated_at: 80_000,
    });
    const summary = await repo.getJobSummary();
    expect(summary).toMatchObject({ pendingCount: 1, failedCount: 1 });
    expect(summary.failedJobs[0]).toMatchObject({ id: 'city_move_in_fail_1', retries: 5 });

    expect(await repo.retryFailedJob('missing_job', 90_000)).toBe('not_found');
    expect(await repo.retryFailedJob('city_end_c2', 90_000)).toBe('not_failed');
    expect(await repo.retryFailedJob('city_move_in_fail_1', 90_000)).toBe('retried');
    expect(jobs.get('city_move_in_fail_1')).toMatchObject({
      state: 'pending',
      retries: 0,
      lease_until: 0,
      owner: null,
      updated_at: 90_000,
    });
  });

  it('ops_switch 读写与 CAS 条件更新开关文档', async () => {
    const repo = createCloudbaseOpsSwitchRepository();
    expect(await repo.getSwitch('new_player_paused')).toBeNull();
    await repo.setSwitch('new_player_paused', true, 5_000);
    expect(await repo.getSwitch('new_player_paused')).toEqual({
      key: 'new_player_paused',
      value: true,
      updated_at: 5_000,
    });

    await repo.setSwitch('pause_border_deadlines', { active: false, pausedAt: 10_000 }, 11_000);
    expect(
      await repo.compareAndSetSwitch(
        'pause_border_deadlines',
        (val) => (val as { pausedAt?: number } | undefined)?.pausedAt === 99_999,
        { active: false, pausedAt: null },
        12_000,
      ),
    ).toBe(false);
    expect((await repo.getSwitch('pause_border_deadlines'))?.value).toEqual({
      active: false,
      pausedAt: 10_000,
    });
    expect(
      await repo.compareAndSetSwitch(
        'pause_border_deadlines',
        (val) => (val as { pausedAt?: number } | undefined)?.pausedAt === 10_000,
        { active: false, pausedAt: null },
        13_000,
      ),
    ).toBe(true);
    expect((await repo.getSwitch('pause_border_deadlines'))?.value).toEqual({
      active: false,
      pausedAt: null,
    });
  });

  it('mail 仓储支持幂等建信、分栏查询防截断早期 pending、严格校验归属的批量已读', async () => {
    const repo = createCloudbaseMailRepository();
    const mails = fake.table('mail');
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
    expect(mails.get('notice_1')?.read_at).toBeNull();

    const updated = await repo.markMailsRead('p1', ['notice_1', 'level_reward_p1_2'], 5_000, 9_000);
    expect(updated.sort()).toEqual(['level_reward_p1_2', 'notice_1']);
    expect(mails.get('notice_1')?.expires_at).toBe(9_000);
    expect(mails.get('level_reward_p1_2')?.expires_at).toBeNull();

    // 重复标记本人已读信 -> 不抛错，返回空数组
    expect(await repo.markMailsRead('p1', ['notice_1'], 6_000, 10_000)).toEqual([]);

    // 较新的 notice 信比单路查询的上限 1000 条还多时，分两路按 category 查询仍完整拉回早期 pending 信
    for (let i = 0; i < 1_020; i += 1) {
      const id = `notice_flood_${String(i)}`;
      mails.set(id, {
        _id: id,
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

  it('wx_notify_quota 仅存 openid_enc、单事务原子预占跨模板限额、归零与失败清 openid_enc，WeChatSubscribeSender 暴露 isConfigured', async () => {
    const quotaRepo = createCloudbaseNotifyQuotaRepository();
    const quotas = fake.table('wx_notify_quota');
    const added1 = await quotaRepo.incrementQuotas({
      playerId: 'p1',
      counts: { border_deadline: 1, bankrupt_deadline: 1 },
      openidEnc: 'v1:enc_p1',
      nowMs: 1_000,
    });
    expect(added1.find((d) => d.template === 'border_deadline')).toMatchObject({
      remaining: 1,
      last_sent_beijing_date: null,
      openid_enc: 'v1:enc_p1',
    });
    // 绝不落库明文 openid 字段
    expect(quotas.get('p1_border_deadline')).toBeDefined();
    expect(quotas.get('p1_border_deadline')).not.toHaveProperty('openid');

    // 仅剩 1 次且要求 minRemaining=2（第 1/3 天保护）-> 预占拒绝
    expect(
      await quotaRepo.claimDailyQuotaTx({
        playerId: 'p1',
        template: 'border_deadline',
        beijingDate: '20260510',
        minRemaining: 2,
        nowMs: 2_000,
      }),
    ).toEqual({ claimed: false });

    // 第 6 天（minRemaining=1）预占成功：归零后库内 openid_enc 同步置空，同时返回待发密文
    const claimed = await quotaRepo.claimDailyQuotaTx({
      playerId: 'p1',
      template: 'border_deadline',
      beijingDate: '20260510',
      minRemaining: 1,
      nowMs: 3_000,
    });
    expect(claimed).toEqual({ claimed: true, openidEnc: 'v1:enc_p1', remainingAfter: 0 });
    expect(quotas.get('p1_border_deadline')).toMatchObject({
      remaining: 0,
      last_sent_beijing_date: '20260510',
      openid_enc: null,
    });

    // 同北京日跨模板再预占 bankrupt_deadline -> 必须拒绝（每玩家每天最多 1 条）
    expect(
      await quotaRepo.claimDailyQuotaTx({
        playerId: 'p1',
        template: 'bankrupt_deadline',
        beijingDate: '20260510',
        minRemaining: 1,
        nowMs: 3_500,
      }),
    ).toEqual({ claimed: false });

    await quotaRepo.incrementQuotas({
      playerId: 'p2',
      counts: { bankrupt_deadline: 2 },
      openidEnc: 'v1:enc_p2',
      nowMs: 3_600,
    });
    expect(await quotaRepo.findByPlayers([])).toEqual([]);
    const batchQuotas = await quotaRepo.findByPlayers(['p1', 'p2', 'p1']);
    expect(batchQuotas).toHaveLength(3);

    // 失败清零同时清除 openid_enc
    await quotaRepo.zeroQuotaOnFailure('p2', 'bankrupt_deadline', 4_000);
    expect((await quotaRepo.findByPlayer('p2'))[0]).toMatchObject({
      remaining: 0,
      openid_enc: null,
    });

    // 微信订阅发送器：未配置环境变量时 isConfigured=false 且安全跳过
    const prevBorderEnv = process.env.WX_SUBSCRIBE_TMPL_BORDER;
    delete process.env.WX_SUBSCRIBE_TMPL_BORDER;
    const sender = createCloudbaseWeChatSubscribeSender();
    expect(sender.isConfigured('border_deadline')).toBe(false);
    const message = {
      playerId: 'p1',
      openid: 'wx_openid_1',
      template: 'border_deadline',
      title: '线头提醒',
      detail: '还有 1 天',
      deadlineAt: 5_000,
    } as const;
    expect(await sender.send(message)).toMatchObject({ ok: true, skipped: true });
    expect(subscribeSendSpy).not.toHaveBeenCalled();

    // 配置模板 ID 后 isConfigured=true 并调用 openapi.subscribeMessage.send；失败时返回 { ok: false }
    process.env.WX_SUBSCRIBE_TMPL_BORDER = 'tmpl_border_1';
    expect(sender.isConfigured('border_deadline')).toBe(true);
    subscribeSendSpy.mockResolvedValueOnce({ errCode: 0 });
    expect(await sender.send(message)).toEqual({ ok: true });
    expect(subscribeSendSpy).toHaveBeenCalledWith(
      expect.objectContaining({ touser: 'wx_openid_1', templateId: 'tmpl_border_1' }),
    );

    subscribeSendSpy.mockRejectedValueOnce(new Error('43101 user refuse'));
    expect(await sender.send(message)).toMatchObject({ ok: false, error: '43101 user refuse' });

    if (prevBorderEnv === undefined) delete process.env.WX_SUBSCRIBE_TMPL_BORDER;
    else process.env.WX_SUBSCRIBE_TMPL_BORDER = prevBorderEnv;
  });

  it('mail 批量删除（按玩家与按过期保护 pending）及 notifyQuota.deleteByPlayer 契约', async () => {
    const mailRepo = createCloudbaseMailRepository();
    const quotaRepo = createCloudbaseNotifyQuotaRepository();
    const mails = fake.table('mail');

    mails.set('m_p1_a', {
      _id: 'm_p1_a',
      player_id: 'p1',
      city_id: null,
      category: 'notice',
      kind: 'announcement',
      payload: {},
      created_at: 1_000,
      read_at: 2_000,
      resolved_at: null,
      expires_at: 5_000,
    });
    mails.set('m_p2_exp', {
      _id: 'm_p2_exp',
      player_id: 'p2',
      city_id: null,
      category: 'notice',
      kind: 'announcement',
      payload: {},
      created_at: 1_000,
      read_at: 2_000,
      resolved_at: null,
      expires_at: 5_000,
    });
    mails.set('m_p2_pending', {
      _id: 'm_p2_pending',
      player_id: 'p2',
      city_id: null,
      category: 'pending',
      kind: 'level_reward',
      payload: {},
      created_at: 1_000,
      read_at: null,
      resolved_at: null,
      expires_at: 5_000,
    });

    expect(await mailRepo.deleteMailsByPlayerBatch('p1', 10)).toEqual({
      deleted: 1,
      hasMore: false,
    });
    expect(mails.has('m_p1_a')).toBe(false);

    expect(await mailRepo.deleteExpiredMailsBatch(6_000, 10)).toEqual({
      deleted: 1,
      hasMore: false,
    });
    expect(mails.has('m_p2_exp')).toBe(false);
    expect(mails.has('m_p2_pending')).toBe(true);

    await quotaRepo.incrementQuotas({
      playerId: 'p1',
      counts: { border_deadline: 1, bankrupt_deadline: 2 },
      openidEnc: 'v1:enc',
      nowMs: 1_000,
    });
    expect(await quotaRepo.deleteByPlayer('p1')).toBe(2);
    expect(await quotaRepo.findByPlayer('p1')).toEqual([]);
  });

  it('mail 仓储支持好友申请信确定性原地刷新、条件标记解决及注销清理未解决申请信', async () => {
    const mailRepo = createCloudbaseMailRepository();
    const mailId = 'friend_req_p1_p2';

    // 1. 首次创建好友申请信
    await mailRepo.upsertFriendRequestMail({
      id: mailId,
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p1', requesterNickname: '海獭' },
      created_at: 10_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    // 2. 条件标记已解决：非本人返回 false，本人首次返回 true，重复返回 false
    expect(await mailRepo.resolveMailById(mailId, 'p1', 12_000, 99_000)).toBe(false);
    expect(await mailRepo.resolveMailById(mailId, 'p2', 12_000, 99_000)).toBe(true);
    expect(await mailRepo.resolveMailById(mailId, 'p2', 13_000, 99_000)).toBe(false);
    expect(fake.table('mail').get(mailId)).toMatchObject({
      resolved_at: 12_000,
      expires_at: 99_000,
    });

    // 3. 冷却期满后原地刷新同 _id 好友申请信：覆盖 created_at 并清空 read_at/resolved_at/expires_at
    await mailRepo.upsertFriendRequestMail({
      id: mailId,
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p1', requesterNickname: '海獭新名' },
      created_at: 50_000,
      read_at: 11_000,
      resolved_at: 12_000,
      expires_at: 99_000,
    });
    expect(fake.table('mail').get(mailId)).toMatchObject({
      created_at: 50_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
      payload: { requesterPlayerId: 'p1', requesterNickname: '海獭新名' },
    });

    // 4. 注销清理该申请人发出的未解决好友申请信，保留已解决的与他人的
    await mailRepo.upsertFriendRequestMail({
      id: 'friend_req_p1_p3',
      player_id: 'p3',
      city_id: 'p3_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p1', requesterNickname: '海獭新名' },
      created_at: 51_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    await mailRepo.resolveMailById('friend_req_p1_p3', 'p3', 52_000, 99_000);
    await mailRepo.upsertFriendRequestMail({
      id: 'friend_req_p9_p2',
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'friend_request',
      payload: { requesterPlayerId: 'p9', requesterNickname: '他人' },
      created_at: 51_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });

    expect(await mailRepo.deleteUnresolvedFriendRequestMailsFrom('p1')).toBe(1);
    expect(fake.table('mail').has(mailId)).toBe(false);
    expect(fake.table('mail').has('friend_req_p1_p3')).toBe(true);
    expect(fake.table('mail').has('friend_req_p9_p2')).toBe(true);

    // 5. resolveMailById 仅核销 friend_request 且匹配 requesterPlayerId，严禁误核销奖励/线头/他人申请信
    await mailRepo.createMailIdempotent({
      id: 'level_reward_p2_2',
      player_id: 'p2',
      city_id: 'p2_1',
      category: 'pending',
      kind: 'level_reward',
      payload: { level: 2, amount: 10_000 },
      created_at: 52_000,
      read_at: null,
      resolved_at: null,
      expires_at: null,
    });
    expect(await mailRepo.resolveMailById('level_reward_p2_2', 'p2', 60_000, 99_000)).toBe(false);
    expect(fake.table('mail').get('level_reward_p2_2')?.resolved_at).toBeNull();
    expect(
      await mailRepo.resolveMailById('friend_req_p9_p2', 'p2', 60_000, 99_000, {
        kind: 'friend_request',
        requesterPlayerId: 'p1',
      }),
    ).toBe(false);
    expect(fake.table('mail').get('friend_req_p9_p2')?.resolved_at).toBeNull();
    expect(
      await mailRepo.resolveMailById('friend_req_p9_p2', 'p2', 60_000, 99_000, {
        kind: 'friend_request',
        requesterPlayerId: 'p9',
      }),
    ).toBe(true);
  });
});
