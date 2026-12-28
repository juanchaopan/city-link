import type {
  AdBeginResult,
  AdCompleteResult,
  AdFreeClaimResult,
  AdRuntime,
  AdStatusResult,
  MailItem,
  PendingCredit,
  SlotPreviewResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { GameClientError } from '../net/game-client';
import {
  type AdClient,
  createRewardedAdController,
  type PendingAdMoneyState,
  type RewardedVideoAdPlayOutcome,
  type RewardedVideoAdPort,
} from './rewarded-ad-controller';

const BASE_NOW = 1_700_000_000_000;

function makeAdRuntime(overrides: Partial<AdRuntime> = {}): AdRuntime {
  return {
    adMode: 'fallback',
    freeGrantEnabled: true,
    freeGrantRemaining: {
      video_money: 5,
      speed_up_construction: 5,
      reroll_slot: 3,
      double_offline: 2,
      extend_offline: 2,
      double_level_reward: 2,
    },
    freeGrantLimits: {
      video_money: 5,
      speed_up_construction: 5,
      reroll_slot: 3,
      double_offline: 2,
      extend_offline: 2,
      double_level_reward: 2,
    },
    videoMoneyAmount: 2_500_000,
    disabledPurposes: [],
    ...overrides,
  };
}

function makeCredit(overrides: Partial<PendingCredit> = {}): PendingCredit {
  return {
    id: 'ad_money:adg-1',
    seq: 2,
    source: 'ad_money',
    sourceId: 'adg-1',
    amount: 2_500_000,
    gameDate: 1,
    createdAt: BASE_NOW,
    ...overrides,
  };
}

function makeSlotPreview(): SlotPreviewResult {
  return {
    serverTime: BASE_NOW,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId: 'offer-2',
      slotId: 'c_1_1_2',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '华夏联邦',
      slotX: 1,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      hasMountain: false,
      hasForest: true,
      hasNavigableRiver: false,
      terrainScore: 76,
      terrainFileId: 'cloud://terrain/c1/v1/c_1_1_2.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_2',
      terrainVersion: 1,
      heldUntil: BASE_NOW + 1_800_000,
      legacyStubs: [],
    },
    recentOffers: [],
    regionMini: {
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryName: '华夏联邦',
      climate: 'temperate',
      currentX: 1,
      currentY: 0,
      cells: Array.from({ length: 16 }, (_, idx) => ({
        slotId: `c_1_1_${String(idx + 1)}`,
        x: idx % 4,
        y: Math.floor(idx / 4),
        status: idx === 1 ? 'current' : 'empty',
        coastal: false,
        gateway: false,
        hasRiver: false,
        riverEdges: [],
      })),
    },
  };
}

function makeRewardMail(): MailItem {
  return {
    id: 'level_reward_p1_2',
    category: 'pending',
    kind: 'level_reward',
    payload: { level: 2, money: 1_500_000 },
    createdAt: BASE_NOW,
    readAt: BASE_NOW,
    resolvedAt: BASE_NOW,
    expiresAt: BASE_NOW + 30 * 86_400_000,
    rewardClaimed: true,
  };
}

function makeMocks(
  options: {
    configured?: boolean;
    playOutcome?: RewardedVideoAdPlayOutcome;
    adRuntime?: AdRuntime;
  } = {},
) {
  let configured = options.configured ?? true;
  const runtime = options.adRuntime ?? makeAdRuntime();
  const adBegin = vi.fn<AdClient['adBegin']>(({ purpose, targetId }) =>
    Promise.resolve<AdBeginResult>({
      serverTime: BASE_NOW,
      adGrantId: `adg-${purpose}`,
      purpose,
      targetId: targetId ?? 'city-1',
      adMode: runtime.adMode,
      ...(purpose === 'video_money' ? { videoMoneyAmount: runtime.videoMoneyAmount } : {}),
      freeGrantRemaining: { ...runtime.freeGrantRemaining },
    }),
  );
  const adComplete = vi.fn<AdClient['adComplete']>((adGrantId) =>
    Promise.resolve<AdCompleteResult>({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId,
      purpose: 'video_money',
      targetId: 'city-1',
      credit: makeCredit({ id: `ad_money:${adGrantId}`, sourceId: adGrantId }),
      adRuntime: makeAdRuntime({
        ...runtime,
        freeGrantRemaining: { ...runtime.freeGrantRemaining, video_money: 4 },
      }),
    }),
  );
  const adFreeClaim = vi.fn<AdClient['adFreeClaim']>(({ purpose, targetId }) =>
    Promise.resolve<AdFreeClaimResult>({
      serverTime: BASE_NOW,
      freeGrantId: `fg-${purpose}`,
      purpose,
      targetId: targetId ?? 'city-1',
      adRuntime: makeAdRuntime({
        ...runtime,
        freeGrantRemaining: {
          ...runtime.freeGrantRemaining,
          ...(purpose !== 'end_city'
            ? { [purpose]: Math.max(0, (runtime.freeGrantRemaining[purpose] ?? 1) - 1) }
            : {}),
        },
      }),
    }),
  );
  const adStatus = vi.fn<AdClient['adStatus']>((adGrantId) =>
    Promise.resolve<AdStatusResult>({
      serverTime: BASE_NOW,
      status: 'pending',
      adGrantId,
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: runtime,
    }),
  );

  const showRewardedVideoAd = vi.fn<RewardedVideoAdPort['showRewardedVideoAd']>(() =>
    Promise.resolve(options.playOutcome ?? { status: 'completed' }),
  );
  const adPort: RewardedVideoAdPort = {
    isRewardedVideoAdConfigured: () => configured,
    showRewardedVideoAd,
  };

  return {
    client: { adBegin, adComplete, adFreeClaim, adStatus },
    adPort,
    showRewardedVideoAd,
    setConfigured: (val: boolean) => {
      configured = val;
    },
  };
}

describe('统一激励广告控制器（RewardedAdController）', () => {
  it('覆盖全部 7 种用途在退路模式下的完整执行与产出分发（含 double_level_reward 双笔按 seq 入账）', async () => {
    const mocks = makeMocks();
    const appliedCredits: PendingCredit[][] = [];
    const speedups: { targetId: string; speedupSec: number }[] = [];
    const slotPreviews: SlotPreviewResult[] = [];
    const mails: { mail: MailItem; version?: number }[] = [];
    const offlineEvents: { targetId: string; doubled?: boolean; extended?: boolean }[] = [];
    const endedCities: string[] = [];

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => BASE_NOW,
      initialAdRuntime: makeAdRuntime(),
      onApplyCredits: (credits) => {
        appliedCredits.push([...credits]);
      },
      onSpeedupApplied: (ev) => {
        speedups.push({ targetId: ev.targetId, speedupSec: ev.speedupSec });
      },
      onSlotPreviewUpdated: (preview) => {
        slotPreviews.push(preview);
      },
      onMailUpdated: (mail, version) => {
        mails.push({ mail, version });
      },
      onOfflineUpdated: (ev) => {
        offlineEvents.push(ev);
      },
      onCityEndEnqueued: (cityId) => {
        endedCities.push(cityId);
      },
    });

    // 1. video_money
    const r1 = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(r1).toMatchObject({ status: 'completed', mode: 'video', purpose: 'video_money' });
    expect(appliedCredits[0]?.[0]?.amount).toBe(2_500_000);
    expect(controller.getPendingMoney()?.phase).toBe('credited');

    // 2. speed_up_construction
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-speed_up_construction',
      purpose: 'speed_up_construction',
      targetId: '88',
      speedupSec: 1800,
      adRuntime: makeAdRuntime(),
    });
    const r2 = await controller.trigger({
      purpose: 'speed_up_construction',
      cityId: 'city-1',
      targetId: '88',
      isOnline: true,
    });
    expect(r2).toMatchObject({ status: 'completed', speedupSec: 1800, targetId: '88' });
    expect(speedups).toEqual([{ targetId: '88', speedupSec: 1800 }]);

    // 3. reroll_slot
    const preview = makeSlotPreview();
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-reroll_slot',
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
      slotPreview: preview,
      adRuntime: makeAdRuntime(),
    });
    const r3 = await controller.trigger({
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
      isOnline: true,
    });
    expect(r3).toMatchObject({ status: 'completed', purpose: 'reroll_slot', slotPreview: preview });
    expect(slotPreviews).toHaveLength(1);

    // 4. double_level_reward（同时应用 extraCredit 基础奖与 credit 翻倍奖，且严格按 seq 升序）
    const baseCredit = makeCredit({
      id: 'level_reward:level_reward_p1_2',
      seq: 5,
      source: 'level_reward',
      sourceId: 'level_reward_p1_2',
      amount: 1_500_000,
    });
    const doubleCredit = makeCredit({
      id: 'level_reward_double:level_reward_p1_2',
      seq: 6,
      source: 'level_reward_double',
      sourceId: 'level_reward_p1_2',
      amount: 1_500_000,
    });
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-double_level_reward',
      purpose: 'double_level_reward',
      targetId: 'level_reward_p1_2',
      credit: doubleCredit,
      extraCredit: baseCredit,
      mail: makeRewardMail(),
      mailVersion: 7,
      adRuntime: makeAdRuntime(),
    });
    const r4 = await controller.trigger({
      purpose: 'double_level_reward',
      targetId: 'level_reward_p1_2',
      isOnline: true,
    });
    expect(r4).toMatchObject({ status: 'completed', purpose: 'double_level_reward' });
    expect(appliedCredits[1]?.map((c) => [c.seq, c.source])).toEqual([
      [5, 'level_reward'],
      [6, 'level_reward_double'],
    ]);
    expect(mails).toEqual([{ mail: makeRewardMail(), version: 7 }]);

    // 5. double_offline
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-double_offline',
      purpose: 'double_offline',
      targetId: 'city-1_1000',
      credit: makeCredit({ id: 'offline_double:city-1_1000', seq: 7, source: 'offline_double' }),
      offlineDoubled: true,
      adRuntime: makeAdRuntime(),
    });
    const r5 = await controller.trigger({
      purpose: 'double_offline',
      cityId: 'city-1',
      targetId: 'city-1_1000',
      isOnline: true,
    });
    expect(r5).toMatchObject({ status: 'completed', offlineDoubled: true });

    // 6. extend_offline
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-extend_offline',
      purpose: 'extend_offline',
      targetId: 'city-1_1000',
      credit: makeCredit({ id: 'offline_extend:city-1_1000', seq: 8, source: 'offline_extend' }),
      offlineExtended: true,
      adRuntime: makeAdRuntime(),
    });
    const r6 = await controller.trigger({
      purpose: 'extend_offline',
      cityId: 'city-1',
      targetId: 'city-1_1000',
      isOnline: true,
    });
    expect(r6).toMatchObject({ status: 'completed', offlineExtended: true });
    expect(offlineEvents).toEqual([
      { targetId: 'city-1_1000', doubled: true },
      { targetId: 'city-1_1000', extended: true },
    ]);

    // 7. end_city
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'executed',
      adGrantId: 'adg-end_city',
      purpose: 'end_city',
      targetId: 'city-1',
      cityEndEnqueued: true,
      adRuntime: makeAdRuntime(),
    });
    const r7 = await controller.trigger({
      purpose: 'end_city',
      cityId: 'city-1',
      targetId: 'city-1',
      isOnline: true,
    });
    expect(r7).toMatchObject({ status: 'completed', cityEndEnqueued: true });
    expect(endedCities).toEqual(['city-1']);

    // 核对每次视频播放均透传了正确的 playerId 与 adGrantId
    expect(mocks.showRewardedVideoAd).toHaveBeenCalledTimes(7);
    expect(mocks.showRewardedVideoAd).toHaveBeenNthCalledWith(1, {
      adGrantId: 'adg-video_money',
      playerId: 'player-1',
      purpose: 'video_money',
    });
  });

  it('SSV 模式下轻查 adStatus 确认成功，且确认前严禁调用 onApplyCredits（到账中资金不可花/不算红线）', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv', videoMoneyAmount: 3_600_000 });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    const appliedCredits: PendingCredit[] = [];
    const phases: (string | null)[] = [];
    let currentTime = BASE_NOW;

    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: currentTime,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });
    mocks.client.adStatus
      .mockResolvedValueOnce({
        serverTime: currentTime + 2_500,
        status: 'pending',
        adGrantId: 'adg-video_money',
        purpose: 'video_money',
        targetId: 'city-1',
        adRuntime: ssvRuntime,
      })
      .mockResolvedValueOnce({
        serverTime: currentTime + 5_000,
        status: 'executed',
        adGrantId: 'adg-video_money',
        purpose: 'video_money',
        targetId: 'city-1',
        credit: makeCredit({
          id: 'ad_money:adg-video_money',
          seq: 10,
          sourceId: 'adg-video_money',
          amount: 3_600_000,
        }),
        adRuntime: ssvRuntime,
      });

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => currentTime,
      sleep: (ms) => {
        // 每次等待期间资金绝对不能提前入账
        expect(appliedCredits).toHaveLength(0);
        expect(controller.getPendingMoney()?.phase).toBe('pending');
        currentTime += ms;
        return Promise.resolve();
      },
      initialAdRuntime: ssvRuntime,
      onApplyCredits: (credits) => {
        appliedCredits.push(...credits);
      },
    });
    controller.subscribe(() => {
      phases.push(controller.getPendingMoney()?.phase ?? null);
    });

    const outcome = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(outcome).toMatchObject({ status: 'completed', adGrantId: 'adg-video_money' });
    expect(mocks.client.adStatus).toHaveBeenCalledTimes(2);
    expect(appliedCredits).toHaveLength(1);
    expect(appliedCredits[0]?.amount).toBe(3_600_000);
    expect(phases).toContain('pending');
    expect(controller.getPendingMoney()?.phase).toBe('credited');
  });

  it('SSV 等待期间由 city.sync 的 onSyncAdResults 提前带回结果时立即短路成功且不重复触发加速', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv' });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    const appliedCredits: PendingCredit[] = [];
    const speedups: number[] = [];

    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });

    let sleepStarted: (() => void) | null = null;
    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => BASE_NOW,
      // 模拟永不自动结束的 sleep，验证 onSyncAdResults 能立即唤醒短路
      sleep: () =>
        new Promise<void>(() => {
          sleepStarted?.();
        }),
      initialAdRuntime: ssvRuntime,
      onApplyCredits: (credits) => {
        appliedCredits.push(...credits);
      },
      onSpeedupApplied: (ev) => {
        speedups.push(ev.speedupSec);
      },
    });

    const waitSleep = new Promise<void>((resolve) => {
      sleepStarted = resolve;
    });
    const pendingOutcome = controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await waitSleep;

    // 同步提前带回结果
    const syncedCredit = makeCredit({
      id: 'ad_money:adg-video_money',
      seq: 12,
      sourceId: 'adg-video_money',
      amount: 2_500_000,
    });
    controller.onSyncAdResults(
      [
        {
          adGrantId: 'adg-video_money',
          purpose: 'video_money',
          targetId: 'city-1',
          creditSeq: 12,
        },
        {
          adGrantId: 'adg-background-speedup',
          purpose: 'speed_up_construction',
          targetId: '55',
          speedupSec: 1800,
        },
      ],
      [syncedCredit],
      ssvRuntime,
    );

    const outcome = await pendingOutcome;
    expect(outcome).toMatchObject({
      status: 'completed',
      adGrantId: 'adg-video_money',
      credit: syncedCredit,
    });
    // 未发起任何多余的 adStatus 轮询
    expect(mocks.client.adStatus).not.toHaveBeenCalled();
    expect(appliedCredits).toEqual([syncedCredit]);
    expect(controller.getPendingMoney()?.phase).toBe('credited');

    // 重复收到同一条 adGrantId 加速结果时幂等不重复触发
    controller.onSyncAdResults([
      {
        adGrantId: 'adg-background-speedup',
        purpose: 'speed_up_construction',
        targetId: '55',
        speedupSec: 1800,
      },
    ]);
    expect(speedups).toEqual([1800]);
  });

  it('SSV 超时仍未确认时 B6a 经 faded_out 静默清空，绝不加钱且不调用 onApplyCredits', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv', videoMoneyAmount: 1_800_000 });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    const onApplyCredits = vi.fn();
    const observedPending: (PendingAdMoneyState | null)[] = [];
    let currentTime = BASE_NOW;

    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: currentTime,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });
    mocks.client.adStatus.mockResolvedValue({
      serverTime: currentTime,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => currentTime,
      sleep: (ms) => {
        currentTime += ms;
        return Promise.resolve();
      },
      initialAdRuntime: ssvRuntime,
      onApplyCredits,
    });
    controller.subscribe(() => {
      observedPending.push(controller.getPendingMoney());
    });

    const outcome = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(outcome).toEqual({
      status: 'pending_timeout',
      purpose: 'video_money',
      adGrantId: 'adg-video_money',
    });
    expect(mocks.client.adStatus).toHaveBeenCalledTimes(3);
    expect(onApplyCredits).not.toHaveBeenCalled();
    expect(observedPending.some((s) => s?.phase === 'pending')).toBe(true);
    expect(observedPending.some((s) => s?.phase === 'faded_out')).toBe(true);
    expect(controller.getPendingMoney()).toBeNull();
  });

  it('中途关闭视频静默返回 dismissed、无奖励、不触发 adComplete 且释放锁', async () => {
    const mocks = makeMocks({ playOutcome: { status: 'dismissed' } });
    const onApplyCredits = vi.fn();

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      onApplyCredits,
      initialAdRuntime: makeAdRuntime(),
    });

    const res = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(res).toEqual({ status: 'dismissed', purpose: 'video_money' });
    expect(mocks.client.adComplete).not.toHaveBeenCalled();
    expect(onApplyCredits).not.toHaveBeenCalled();
    expect(controller.getPendingMoney()).toBeNull();
    expect(controller.isBusy()).toBe(false);
  });

  it('广告不可用自动切换为 B6b 直接领取，且 end_city 不受 freeGrantEnabled 与每日限次限制', async () => {
    const mocks = makeMocks({
      playOutcome: { status: 'unavailable', reason: 'load_failed' },
      adRuntime: makeAdRuntime({ videoMoneyAmount: 2_500_000 }),
    });
    const onApplyCredits = vi.fn();
    mocks.client.adFreeClaim.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      freeGrantId: 'fg-money-1',
      purpose: 'video_money',
      targetId: 'city-1',
      credit: makeCredit({
        id: 'free_grant:fg-money-1',
        seq: 3,
        source: 'free_grant',
        sourceId: 'fg-money-1',
      }),
      adRuntime: makeAdRuntime({
        freeGrantRemaining: { video_money: 4 },
      }),
    });

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      initialAdRuntime: makeAdRuntime(),
      onApplyCredits,
    });

    // 触发前为 video 模式
    expect(controller.getTouchpointState('video_money', { isOnline: true })).toMatchObject({
      mode: 'video',
      remaining: 5,
      limit: 5,
      videoMoneyAmount: 2_500_000,
    });

    // 播放返回 unavailable -> 自动标记不可用并顺畅走 adFreeClaim
    const r1 = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(r1).toMatchObject({
      status: 'completed',
      mode: 'free_claim',
      freeGrantId: 'fg-money-1',
    });
    expect(onApplyCredits).toHaveBeenCalledTimes(1);
    expect(controller.isVideoAdAvailable()).toBe(false);

    // 按钮已自动切换为 free_claim 态并展示最新剩余次数
    expect(controller.getTouchpointState('video_money', { isOnline: true })).toMatchObject({
      mode: 'free_claim',
      remaining: 4,
    });

    // 即使运营关闭 freeGrantEnabled 且其他次数归零，end_city 仍可无限次 free_claim
    controller.updateAdRuntime(
      makeAdRuntime({
        freeGrantEnabled: false,
        freeGrantRemaining: { video_money: 0 },
      }),
    );
    expect(controller.getTouchpointState('video_money', { isOnline: true })).toMatchObject({
      mode: 'disabled',
      disabledReason: 'free_disabled',
    });
    expect(controller.getTouchpointState('end_city', { isOnline: true })).toEqual({
      purpose: 'end_city',
      mode: 'free_claim',
      busy: false,
    });

    mocks.client.adFreeClaim.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      freeGrantId: 'fg-end-1',
      purpose: 'end_city',
      targetId: 'city-1',
      cityEndEnqueued: true,
      adRuntime: makeAdRuntime({ freeGrantEnabled: false }),
    });
    const rEnd = await controller.trigger({
      purpose: 'end_city',
      cityId: 'city-1',
      targetId: 'city-1',
      isOnline: true,
    });
    expect(rEnd).toMatchObject({
      status: 'completed',
      mode: 'free_claim',
      cityEndEnqueued: true,
    });
  });

  it('防连点锁、断网拒绝、运营禁用拒绝与保底金额回退展示均按规则生效', async () => {
    let resolveAdPlay: ((outcome: RewardedVideoAdPlayOutcome) => void) | null = null;
    const mocks = makeMocks();
    mocks.showRewardedVideoAd.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveAdPlay = resolve;
        }),
    );

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
    });

    // 未收到服务端 videoMoneyAmount 时按等级回退至 BALANCE_CONFIG_V1 保底值
    expect(
      controller.getTouchpointState('video_money', { isOnline: true, cityLevel: 4 }),
    ).toMatchObject({
      mode: 'video',
      videoMoneyAmount: BALANCE_CONFIG_V1.money.videoMoneyFloors[3],
    });

    // 断网拒绝
    expect(controller.getTouchpointState('video_money', { isOnline: false })).toMatchObject({
      mode: 'disabled',
      disabledReason: 'offline',
    });
    await expect(
      controller.trigger({ purpose: 'video_money', cityId: 'city-1', isOnline: false }),
    ).resolves.toEqual({ status: 'disabled', purpose: 'video_money', reason: 'offline' });

    // 运营关闭单触点拒绝
    controller.updateAdRuntime(makeAdRuntime({ disabledPurposes: ['reroll_slot'] }));
    await expect(controller.trigger({ purpose: 'reroll_slot', isOnline: true })).resolves.toEqual({
      status: 'disabled',
      purpose: 'reroll_slot',
      reason: 'purpose_disabled',
    });

    // 并发连点锁定
    const first = controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(resolveAdPlay).not.toBeNull();
    });
    expect(controller.isBusy()).toBe(true);
    expect(controller.getTouchpointState('video_money', { isOnline: true })).toMatchObject({
      mode: 'disabled',
      busy: true,
      disabledReason: 'busy',
    });
    expect(controller.getTouchpointState('end_city', { isOnline: true })).toMatchObject({
      mode: 'disabled',
      busy: false,
      disabledReason: 'busy',
    });

    // 第二次触发立即返回 busy
    await expect(
      controller.trigger({ purpose: 'video_money', cityId: 'city-1', isOnline: true }),
    ).resolves.toEqual({ status: 'busy', purpose: 'video_money' });

    (resolveAdPlay as ((o: RewardedVideoAdPlayOutcome) => void) | null)?.({ status: 'completed' });
    await expect(first).resolves.toMatchObject({ status: 'completed' });
    expect(controller.isBusy()).toBe(false);
  });

  it('播放期触发 notifyCityEnded 或服务端返回 CITY_ENDED 时丢弃奖励、清空到账中并回调 onCityEnded', async () => {
    // 场景 A：播放期间外部通知城市已结束
    let resolvePlay: ((outcome: RewardedVideoAdPlayOutcome) => void) | null = null;
    const mocksA = makeMocks();
    mocksA.showRewardedVideoAd.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolvePlay = resolve;
        }),
    );
    const onApplyCreditsA = vi.fn();
    const onCityEndedA = vi.fn();
    const controllerA = createRewardedAdController({
      client: mocksA.client,
      adPort: mocksA.adPort,
      getPlayerId: () => 'player-1',
      initialAdRuntime: makeAdRuntime(),
      onApplyCredits: onApplyCreditsA,
      onCityEnded: onCityEndedA,
    });

    const taskA = controllerA.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(resolvePlay).not.toBeNull();
    });
    controllerA.notifyCityEnded();
    (resolvePlay as ((o: RewardedVideoAdPlayOutcome) => void) | null)?.({ status: 'completed' });

    await expect(taskA).resolves.toEqual({ status: 'city_ended', purpose: 'video_money' });
    expect(mocksA.client.adComplete).not.toHaveBeenCalled();
    expect(onApplyCreditsA).not.toHaveBeenCalled();
    expect(onCityEndedA).toHaveBeenCalledTimes(1);
    expect(controllerA.getPendingMoney()).toBeNull();

    // 场景 B：adComplete 返回 CITY_ENDED 错误码
    const mocksB = makeMocks();
    const cityEndedErr = new GameClientError({
      kind: 'server',
      code: 'CITY_ENDED',
      requestId: 'req-end',
      message: 'CITY_ENDED (req-end)',
    });
    mocksB.client.adComplete.mockRejectedValueOnce(cityEndedErr);
    const onApplyCreditsB = vi.fn();
    const onCityEndedB = vi.fn();
    const controllerB = createRewardedAdController({
      client: mocksB.client,
      adPort: mocksB.adPort,
      getPlayerId: () => 'player-1',
      initialAdRuntime: makeAdRuntime(),
      onApplyCredits: onApplyCreditsB,
      onCityEnded: onCityEndedB,
    });

    const resB = await controllerB.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(resB).toEqual({ status: 'city_ended', purpose: 'video_money' });
    expect(onApplyCreditsB).not.toHaveBeenCalled();
    expect(onCityEndedB).toHaveBeenCalledWith(cityEndedErr);
    expect(controllerB.getPendingMoney()).toBeNull();
  });

  it('退路模式下今日次数归零时返回 limit_reached，且服务端返回 AD_LIMIT_REACHED 时同步更新剩余次数', async () => {
    const mocks = makeMocks({
      adRuntime: makeAdRuntime({
        adMode: 'fallback',
        freeGrantRemaining: { video_money: 0 },
      }),
    });
    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      initialAdRuntime: makeAdRuntime({
        adMode: 'fallback',
        freeGrantRemaining: { video_money: 0 },
      }),
    });

    expect(controller.getTouchpointState('video_money', { isOnline: true })).toMatchObject({
      mode: 'disabled',
      disabledReason: 'limit_reached',
      remaining: 0,
    });
    await expect(
      controller.trigger({ purpose: 'video_money', cityId: 'city-1', isOnline: true }),
    ).resolves.toEqual({ status: 'disabled', purpose: 'video_money', reason: 'limit_reached' });

    // 若本地仍有 1 次但服务端返回 AD_LIMIT_REACHED，客户端本地配额同步归 0 并返回中文文案
    controller.updateAdRuntime(
      makeAdRuntime({ adMode: 'fallback', freeGrantRemaining: { video_money: 1 } }),
    );
    mocks.client.adComplete.mockRejectedValueOnce(
      new GameClientError({
        kind: 'server',
        code: 'AD_LIMIT_REACHED',
        requestId: 'req-limit',
        message: 'AD_LIMIT_REACHED (req-limit)',
      }),
    );
    const failed = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(failed).toMatchObject({
      status: 'failed',
      purpose: 'video_money',
      userMessage: '今日次数已用完',
    });
    expect(controller.getAdRuntime().freeGrantRemaining.video_money).toBe(0);
    expect(controller.getPendingMoney()).toBeNull();
  });

  it('模式从 fallback 切换到 ssv 边界时仅发送一次 adComplete 并直接转入 adStatus 轮询确认', async () => {
    const fallbackRuntime = makeAdRuntime({ adMode: 'fallback' });
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv' });
    const mocks = makeMocks({ adRuntime: fallbackRuntime });
    let currentTime = BASE_NOW;

    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: currentTime,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });
    mocks.client.adStatus.mockResolvedValueOnce({
      serverTime: currentTime + 2_500,
      status: 'executed',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      credit: makeCredit({ id: 'ad_money:adg-video_money', sourceId: 'adg-video_money' }),
      adRuntime: ssvRuntime,
    });

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => currentTime,
      sleep: (ms) => {
        currentTime += ms;
        return Promise.resolve();
      },
      initialAdRuntime: fallbackRuntime,
    });

    const outcome = await controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    expect(outcome).toMatchObject({ status: 'completed', adGrantId: 'adg-video_money' });
    expect(mocks.client.adComplete).toHaveBeenCalledTimes(1);
    expect(mocks.client.adStatus).toHaveBeenCalledTimes(1);
  });

  it('视频播放期间 city.sync 提前带回结果时立即短路成功并补齐全部领域回调（video_money/double_offline/extend_offline/end_city）', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv' });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    const appliedCredits: PendingCredit[] = [];
    const offlineEvents: { targetId: string; doubled?: boolean; extended?: boolean }[] = [];
    const endedCities: string[] = [];

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => BASE_NOW,
      initialAdRuntime: ssvRuntime,
      onApplyCredits: (credits) => {
        appliedCredits.push(...credits);
      },
      onOfflineUpdated: (ev) => {
        offlineEvents.push(ev);
      },
      onCityEndEnqueued: (cityId) => {
        endedCities.push(cityId);
      },
    });

    const cases: readonly {
      purpose: 'video_money' | 'double_offline' | 'extend_offline' | 'end_city';
      targetId: string;
      credit?: PendingCredit;
      expectedFlags: Record<string, unknown>;
    }[] = [
      {
        purpose: 'video_money',
        targetId: 'city-1',
        credit: makeCredit({
          id: 'ad_money:adg-video_money',
          seq: 21,
          sourceId: 'adg-video_money',
          amount: 2_500_000,
        }),
        expectedFlags: {},
      },
      {
        purpose: 'double_offline',
        targetId: 'city-1_2000',
        credit: makeCredit({
          id: 'offline_double:city-1_2000',
          seq: 22,
          source: 'offline_double',
          sourceId: 'adg-double_offline',
          amount: 800_000,
        }),
        expectedFlags: { offlineDoubled: true },
      },
      {
        purpose: 'extend_offline',
        targetId: 'city-1_2000',
        credit: makeCredit({
          id: 'offline_extend:city-1_2000',
          seq: 23,
          source: 'offline_extend',
          sourceId: 'adg-extend_offline',
          amount: 600_000,
        }),
        expectedFlags: { offlineExtended: true },
      },
      {
        purpose: 'end_city',
        targetId: 'city-1',
        expectedFlags: { cityEndEnqueued: true },
      },
    ];

    for (const c of cases) {
      let finishPlay: ((o: RewardedVideoAdPlayOutcome) => void) | null = null;
      mocks.showRewardedVideoAd.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishPlay = resolve;
          }),
      );
      const pending = controller.trigger({
        purpose: c.purpose,
        cityId: 'city-1',
        targetId: c.targetId,
        isOnline: true,
      });
      await vi.waitFor(() => {
        expect(finishPlay).not.toBeNull();
      });

      const adGrantId = `adg-${c.purpose}`;
      // 视频尚未关闭时 city.sync 提前送达执行结果
      controller.onSyncAdResults(
        [
          {
            adGrantId,
            purpose: c.purpose,
            targetId: c.targetId,
            ...(c.credit ? { creditSeq: c.credit.seq } : {}),
          },
        ],
        c.credit ? [c.credit] : [],
        ssvRuntime,
      );

      (finishPlay as ((o: RewardedVideoAdPlayOutcome) => void) | null)?.({ status: 'completed' });
      const outcome = await pending;
      expect(outcome).toMatchObject({
        status: 'completed',
        mode: 'video',
        purpose: c.purpose,
        targetId: c.targetId,
        adGrantId,
        ...(c.credit ? { credit: c.credit } : {}),
        ...c.expectedFlags,
      });
    }

    expect(mocks.client.adComplete).not.toHaveBeenCalled();
    expect(mocks.client.adStatus).not.toHaveBeenCalled();
    expect(appliedCredits).toHaveLength(3);
    expect(offlineEvents).toEqual([
      { targetId: 'city-1_2000', doubled: true },
      { targetId: 'city-1_2000', extended: true },
    ]);
    expect(endedCities).toEqual(['city-1']);

    // 重复收到同一批同步结果时领域回调防重不重复触发
    controller.onSyncAdResults([
      { adGrantId: 'adg-double_offline', purpose: 'double_offline', targetId: 'city-1_2000' },
      { adGrantId: 'adg-extend_offline', purpose: 'extend_offline', targetId: 'city-1_2000' },
      { adGrantId: 'adg-end_city', purpose: 'end_city', targetId: 'city-1' },
    ]);
    expect(offlineEvents).toHaveLength(2);
    expect(endedCities).toHaveLength(1);
  });

  it('adComplete 或 adStatus 抛错时若 syncMatch 已命中，优先短路返回 completed 且触发领域回调', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv' });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    const offlineEvents: { targetId: string; doubled?: boolean; extended?: boolean }[] = [];
    const endedCities: string[] = [];

    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => BASE_NOW,
      sleep: () => Promise.resolve(),
      initialAdRuntime: ssvRuntime,
      onOfflineUpdated: (ev) => {
        offlineEvents.push(ev);
      },
      onCityEndEnqueued: (cityId) => {
        endedCities.push(cityId);
      },
    });

    // 场景 1：adComplete 在途时 sync 送达 double_offline，随后 adComplete 网络抛错
    let rejectComplete: ((err: unknown) => void) | null = null;
    mocks.client.adComplete.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectComplete = reject;
        }),
    );
    const p1 = controller.trigger({
      purpose: 'double_offline',
      cityId: 'city-1',
      targetId: 'city-1_3000',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(rejectComplete).not.toBeNull();
    });
    controller.onSyncAdResults([
      { adGrantId: 'adg-double_offline', purpose: 'double_offline', targetId: 'city-1_3000' },
    ]);
    (rejectComplete as ((e: unknown) => void) | null)?.(
      new GameClientError({ kind: 'network', message: 'network drop' }),
    );
    await expect(p1).resolves.toMatchObject({
      status: 'completed',
      purpose: 'double_offline',
      targetId: 'city-1_3000',
      offlineDoubled: true,
    });
    expect(offlineEvents).toEqual([{ targetId: 'city-1_3000', doubled: true }]);

    // 场景 2：adStatus 在途时 sync 送达 end_city，随后 adStatus 抛错
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'pending',
      adGrantId: 'adg-end_city',
      purpose: 'end_city',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });
    let rejectStatus: ((err: unknown) => void) | null = null;
    mocks.client.adStatus.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectStatus = reject;
        }),
    );
    const p2 = controller.trigger({
      purpose: 'end_city',
      cityId: 'city-1',
      targetId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(rejectStatus).not.toBeNull();
    });
    controller.onSyncAdResults([
      { adGrantId: 'adg-end_city', purpose: 'end_city', targetId: 'city-1' },
    ]);
    (rejectStatus as ((e: unknown) => void) | null)?.(
      new GameClientError({ kind: 'timeout', message: 'status timeout' }),
    );
    await expect(p2).resolves.toMatchObject({
      status: 'completed',
      purpose: 'end_city',
      targetId: 'city-1',
      cityEndEnqueued: true,
    });
    expect(endedCities).toEqual(['city-1']);
  });

  it('播放期调用 abortInFlight 中止在途流程，播完后不发 adComplete/adFreeClaim/adStatus 且清空到账中', async () => {
    let finishPlay: ((o: RewardedVideoAdPlayOutcome) => void) | null = null;
    const mocks = makeMocks();
    mocks.showRewardedVideoAd.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishPlay = resolve;
        }),
    );
    const onApplyCredits = vi.fn();
    const onCityEnded = vi.fn();
    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      initialAdRuntime: makeAdRuntime(),
      onApplyCredits,
      onCityEnded,
    });

    const pending = controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(finishPlay).not.toBeNull();
    });
    expect(controller.isBusy()).toBe(true);

    // 模拟播放期间收到 SESSION_EXPIRED 触发 abortInFlight
    controller.abortInFlight();
    expect(controller.isBusy()).toBe(false);
    expect(controller.getPendingMoney()).toBeNull();

    (finishPlay as ((o: RewardedVideoAdPlayOutcome) => void) | null)?.({ status: 'completed' });
    await expect(pending).resolves.toEqual({ status: 'dismissed', purpose: 'video_money' });
    expect(mocks.client.adComplete).not.toHaveBeenCalled();
    expect(mocks.client.adFreeClaim).not.toHaveBeenCalled();
    expect(mocks.client.adStatus).not.toHaveBeenCalled();
    expect(onApplyCredits).not.toHaveBeenCalled();
    expect(onCityEnded).not.toHaveBeenCalled();
    expect(controller.getPendingMoney()).toBeNull();
  });

  it('dispose() 立即取消在途 SSV setTimeout 定时器且不再发出后续 adStatus 请求', async () => {
    const ssvRuntime = makeAdRuntime({ adMode: 'ssv' });
    const mocks = makeMocks({ adRuntime: ssvRuntime });
    mocks.client.adComplete.mockResolvedValueOnce({
      serverTime: BASE_NOW,
      status: 'pending',
      adGrantId: 'adg-video_money',
      purpose: 'video_money',
      targetId: 'city-1',
      adRuntime: ssvRuntime,
    });

    const scheduled: { readonly handle: symbol; readonly fn: () => void; readonly ms: number }[] =
      [];
    const cancelled: unknown[] = [];
    const controller = createRewardedAdController({
      client: mocks.client,
      adPort: mocks.adPort,
      getPlayerId: () => 'player-1',
      now: () => BASE_NOW,
      scheduleTimeout: (fn, ms) => {
        const handle = Symbol('ssv-timer');
        scheduled.push({ handle, fn, ms });
        return handle;
      },
      cancelTimeout: (handle) => {
        cancelled.push(handle);
      },
      initialAdRuntime: ssvRuntime,
    });

    const pending = controller.trigger({
      purpose: 'video_money',
      cityId: 'city-1',
      isOnline: true,
    });
    await vi.waitFor(() => {
      expect(scheduled).toHaveLength(1);
    });

    controller.dispose();
    expect(cancelled).toEqual([scheduled[0]?.handle]);
    await expect(pending).resolves.toEqual({ status: 'dismissed', purpose: 'video_money' });

    // 即使外部误触发已取消的回调，也绝不再发 adStatus
    scheduled[0]?.fn();
    await Promise.resolve();
    expect(mocks.client.adStatus).not.toHaveBeenCalled();
  });
});
