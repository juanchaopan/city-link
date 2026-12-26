import { describe, expect, it, vi } from 'vitest';
import {
  makeBorderTestSession,
  makeMemoryTestStorage,
  TEST_BORDER_BASE_TIME,
} from './border-test-helpers';
import { createBuildController } from './build-controller';
import { createMailController } from './mail-controller';
import {
  createNotifySubscribeController,
  DEFAULT_SUBSCRIBE_TEMPLATES,
  type SubscribeMoment,
} from './notify-subscribe';
import {
  buildFirstConnectStubGuideKey,
  buildFirstPortSubscribeKey,
  hasPromptedFirstPortSubscribe,
  hasSeenFirstConnectStubGuide,
  markFirstConnectStubGuideSeen,
  markFirstPortSubscribePrompted,
} from './player-hints';

const BASE_TIME = TEST_BORDER_BASE_TIME;
const makeMemoryStorage = makeMemoryTestStorage;

describe('按玩家本地 KV 一次性提示与统一订阅授权控制器', () => {
  it('按 playerId 隔离持久化首次“去接上”引导与首次造码头/货运站订阅标记（换城不重复）', () => {
    const storage = makeMemoryStorage();

    expect(buildFirstConnectStubGuideKey('p1')).toBe('citylink:hint:first_connect_stub:p1');
    expect(buildFirstPortSubscribeKey('p1')).toBe('citylink:hint:first_port_subscribe:p1');

    expect(hasSeenFirstConnectStubGuide(storage, 'p1')).toBe(false);
    expect(hasSeenFirstConnectStubGuide(storage, 'p2')).toBe(false);
    markFirstConnectStubGuideSeen(storage, 'p1');
    expect(hasSeenFirstConnectStubGuide(storage, 'p1')).toBe(true);
    expect(hasSeenFirstConnectStubGuide(storage, 'p2')).toBe(false);

    expect(hasPromptedFirstPortSubscribe(storage, 'p1')).toBe(false);
    markFirstPortSubscribePrompted(storage, 'p1');
    expect(hasPromptedFirstPortSubscribe(storage, 'p1')).toBe(true);
    expect(hasPromptedFirstPortSubscribe(storage, 'p2')).toBe(false);

    // 空 playerId 安全空操作
    markFirstConnectStubGuideSeen(storage, '');
    markFirstPortSubscribePrompted(storage, '');
    expect(hasSeenFirstConnectStubGuide(storage, '')).toBe(false);
    expect(hasPromptedFirstPortSubscribe(storage, '')).toBe(false);
  });

  it('覆盖 4 个自动触发时刻与设置页手动再授权；同意后上报 notify.subscribe 并累加配额', async () => {
    const storage = makeMemoryStorage();
    const subscribeNotify = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        quotas: { borderDeadline: 2, bankruptDeadline: 1 },
      }),
    );
    const requestSubscribeMessage = vi.fn(() =>
      Promise.resolve(['border_deadline', 'bankrupt_deadline'] as const),
    );
    const onQuotasUpdated = vi.fn();

    const ctrl = createNotifySubscribeController({
      requestSubscribeMessage,
      client: { subscribeNotify },
      storage,
      getPlayerId: () => 'player_1',
      getIsOnline: () => true,
      onQuotasUpdated,
    });

    const moments: readonly SubscribeMoment[] = [
      'guide_end',
      'claim_level_reward',
      'first_dock_or_freight',
      'claim_offline',
      'manual_settings',
    ];
    for (const moment of moments) {
      const res = await ctrl.triggerSubscribe(moment);
      expect(res.ok).toBe(true);
      expect(res.moment).toBe(moment);
      expect(res.acceptedTemplates).toEqual(DEFAULT_SUBSCRIBE_TEMPLATES);
      expect(res.quotas).toEqual({ borderDeadline: 2, bankruptDeadline: 1 });
    }
    expect(subscribeNotify).toHaveBeenCalledTimes(5);
    expect(onQuotasUpdated).toHaveBeenCalledTimes(5);
    expect(ctrl.getLastQuotas()).toEqual({ borderDeadline: 2, bankruptDeadline: 1 });

    // first_dock_or_freight 第二次触发必须被去重跳过（不再弹窗、不发请求）
    const secondPort = await ctrl.triggerSubscribe('first_dock_or_freight');
    expect(secondPort).toEqual({
      ok: true,
      moment: 'first_dock_or_freight',
      acceptedTemplates: [],
      skippedReason: 'already_prompted',
    });
    expect(requestSubscribeMessage).toHaveBeenCalledTimes(5);
    expect(subscribeNotify).toHaveBeenCalledTimes(5);
    expect(ctrl.hasPromptedFirstPortSubscribe()).toBe(true);
  });

  it('断网、拒绝授权、缺少请求器或服务端报错均静默降级不抛错，且断网不提前消耗首次码头标记', async () => {
    const storage = makeMemoryStorage();
    let online = false;
    const subscribeNotify = vi.fn(() => Promise.reject(new Error('server fail')));
    const requestSubscribeMessage = vi.fn(() => Promise.resolve([] as const));

    const ctrl = createNotifySubscribeController({
      requestSubscribeMessage,
      client: { subscribeNotify },
      storage,
      getPlayerId: () => 'player_offline',
      getIsOnline: () => online,
    });

    // 断网直接跳过，不弹窗也不消耗首次码头标记
    const offlineRes = await ctrl.triggerSubscribe('first_dock_or_freight');
    expect(offlineRes.skippedReason).toBe('offline');
    expect(requestSubscribeMessage).not.toHaveBeenCalled();
    expect(hasPromptedFirstPortSubscribe(storage, 'player_offline')).toBe(false);

    // 恢复在线但玩家拒绝所有模板 -> 标记已提示，不上报 notify.subscribe
    online = true;
    const declinedRes = await ctrl.triggerSubscribe('first_dock_or_freight');
    expect(declinedRes.skippedReason).toBe('no_accepted_templates');
    expect(hasPromptedFirstPortSubscribe(storage, 'player_offline')).toBe(true);
    expect(subscribeNotify).not.toHaveBeenCalled();

    // 玩家同意但服务端失败 -> 静默返回 ok=false, skippedReason='error' 不抛错
    requestSubscribeMessage.mockResolvedValueOnce(['border_deadline'] as unknown as readonly []);
    const errRes = await ctrl.triggerSubscribe('manual_settings');
    expect(errRes.ok).toBe(false);
    expect(errRes.skippedReason).toBe('error');

    // 无 requestSubscribeMessage 时静默跳过
    const noReqCtrl = createNotifySubscribeController({
      client: { subscribeNotify },
      storage,
      getPlayerId: () => 'player_no_req',
      getIsOnline: () => true,
    });
    await expect(noReqCtrl.triggerSubscribe('guide_end')).resolves.toMatchObject({
      ok: true,
      skippedReason: 'no_requester',
    });
  });

  it('领取未领升级奖励与首次造货运站自动接入对应订阅授权触点', async () => {
    const storage = makeMemoryStorage();
    const subscribeNotify = vi.fn(() =>
      Promise.resolve({
        serverTime: BASE_TIME,
        quotas: { borderDeadline: 1, bankruptDeadline: 1 },
      }),
    );
    const requestSubscribeMessage = vi.fn(() => Promise.resolve(['border_deadline'] as const));
    const notifyCtrl = createNotifySubscribeController({
      requestSubscribeMessage,
      client: { subscribeNotify },
      storage,
      getPlayerId: () => 'player_hook',
      getIsOnline: () => true,
    });

    const session = makeBorderTestSession({ level: 3, money: 5_000_000 });

    // 1. 领升级奖励成功触发 claim_level_reward；重复领取 alreadyClaimed=true 不再触发
    const mailItem = {
      id: 'level_reward_p1_2',
      category: 'pending' as const,
      kind: 'level_reward' as const,
      payload: { level: 2, money: 500_000 },
      createdAt: BASE_TIME,
      readAt: null,
      resolvedAt: null,
      expiresAt: null,
      rewardClaimed: false,
    };
    const claimMailReward = vi
      .fn()
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        alreadyClaimed: false,
        credit: {
          id: 'level_reward:level_reward_p1_2',
          seq: 1,
          source: 'level_reward' as const,
          sourceId: 'level_reward_p1_2',
          amount: 500_000,
          gameDate: 0,
          createdAt: BASE_TIME,
        },
        mail: { ...mailItem, resolvedAt: BASE_TIME, rewardClaimed: true },
        mailVersion: 1,
      })
      .mockResolvedValueOnce({
        serverTime: BASE_TIME,
        alreadyClaimed: true,
        credit: {
          id: 'level_reward:level_reward_p1_2',
          seq: 1,
          source: 'level_reward' as const,
          sourceId: 'level_reward_p1_2',
          amount: 500_000,
          gameDate: 0,
          createdAt: BASE_TIME,
        },
        mail: { ...mailItem, resolvedAt: BASE_TIME, rewardClaimed: true },
        mailVersion: 1,
      });
    const mailCtrl = createMailController({
      session,
      client: {
        listMails: vi.fn(),
        markMailsRead: vi.fn(),
        claimMailReward,
      },
      getIsOnline: () => true,
      onLevelRewardClaimed: () => {
        void notifyCtrl.triggerSubscribe('claim_level_reward');
      },
    });
    await mailCtrl.claimLevelReward('level_reward_p1_2');
    await Promise.resolve();
    expect(subscribeNotify).toHaveBeenCalledTimes(1);

    await mailCtrl.claimLevelReward('level_reward_p1_2');
    await Promise.resolve();
    expect(subscribeNotify).toHaveBeenCalledTimes(1);

    // 2. 建造货运站触发 first_dock_or_freight 且第二次建造不再重复触发
    const build = createBuildController({
      session,
      onTransportHubBuilt: () => {
        void notifyCtrl.triggerSubscribe('first_dock_or_freight');
      },
      nowMs: () => BASE_TIME,
    });
    // 先修一条笔直铁路并让其完工
    build.selectTool('rail_track');
    build.beginStroke(20, 20);
    build.updateStroke(32, 20);
    build.endStroke();
    const railCommit = build.confirmPreview(BASE_TIME);
    expect(railCommit.ok).toBe(true);
    session.stepFrame(BASE_TIME + 3_600_000);

    // 在 (20, 20) 放第一座货运站
    build.selectTool('rail_freight_station');
    const st1Preview = build.setRailStationAnchor(20, 20);
    expect(st1Preview?.canConfirm).toBe(true);
    const st1Commit = build.confirmPreview(BASE_TIME + 3_600_000);
    expect(st1Commit.ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeNotify).toHaveBeenCalledTimes(2);

    // 在 (26, 20) 放第二座货运站不再触发
    build.selectTool('rail_freight_station');
    const st2Preview = build.setRailStationAnchor(26, 20);
    expect(st2Preview?.canConfirm).toBe(true);
    const st2Commit = build.confirmPreview(BASE_TIME + 3_600_000);
    expect(st2Commit.ok).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(subscribeNotify).toHaveBeenCalledTimes(2);
  });
});
