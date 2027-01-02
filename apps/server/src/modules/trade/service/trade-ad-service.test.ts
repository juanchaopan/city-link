import type { AdGrantPurpose, AdMode, SlotPreviewResult, TaxByClass } from '@city-link/protocol';
import { BALANCE_CONFIG_V1, computeVideoMoneyAmount } from '@city-link/sim';
import { describe, expect, it, vi } from 'vitest';
import { createMemoryIdGenerator } from '../../../adapters/memory/id-generator';
import { createMemoryDatabase, type MemoryDatabase } from '../../../adapters/memory/store';
import { createMemoryTradeRepository } from '../../../adapters/memory/trade-repository';
import { makeOfflineClaim } from '../../../testing/trade-ad-harness';
import type { CityDoc } from '../../city/repository/city-repository';
import type { PlayerDoc } from '../../identity';
import { AppError, DEFAULT_FREE_GRANT_LIMITS, type LimitedAdPurposeKey } from '../../shared';
import type { TradeAdCityInfo, TradeAdOpsPort, TradeAdWorldPort } from './trade-ad-target';
import { createTradeService } from './trade-service';

const OFFLINE_CLAIM_ID = 'p1_1_offline_1';

function makePlayer(overrides: Partial<PlayerDoc> = {}): PlayerDoc {
  return {
    id: 'p1',
    kind: 'human',
    nickname: '规划师',
    avatar_id: 1,
    name_status: 'approved',
    privacy_version: 1,
    privacy_agreed_at: 1_000,
    created_at: 1_000,
    last_online_at: 1_000,
    status: 'active',
    city_id: 'p1_1',
    city_count: 1,
    levels_rewarded: [],
    guide_connect_done: false,
    ...overrides,
  };
}

function makeSlotPreview(slotId = 'c_1_1_2', offerId = 'offer-2'): SlotPreviewResult {
  return {
    serverTime: 1_700_000_000_000,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId,
      slotId,
      regionId: 'c_1_1',
      regionName: '第一地区',
      countryId: 'c_1',
      countryName: '第一国家',
      slotX: 1,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      hasMountain: false,
      hasForest: false,
      hasNavigableRiver: false,
      terrainScore: 80,
      terrainFileId: 'memory://t',
      terrainCacheKey: 'c1/v1/c_1_1_2',
      terrainVersion: 1,
      heldUntil: 1_700_001_800_000,
      legacyStubs: [],
    },
    recentOffers: [],
    regionMini: {
      regionId: 'c_1_1',
      regionName: '第一地区',
      countryName: '第一国家',
      climate: 'temperate',
      currentX: 1,
      currentY: 0,
      cells: [],
    },
  };
}

interface AdTestRigOptions {
  nowMs?: number;
  adEnabled?: boolean;
  adMode?: AdMode;
  freeGrantEnabled?: boolean;
  limits?: Partial<Record<LimitedAdPurposeKey, number>>;
  disabledPurposes?: AdGrantPurpose[];
  verifiedTaxByClass?: TaxByClass;
  verifiedHoursMilli?: number;
  level?: number;
  cityStatus?: 'active' | 'ending' | 'history';
  activeConstructions?: Set<number>;
  rerollError?: AppError;
}

function seedRigFixtures(
  db: MemoryDatabase,
  nowMs: number,
  cityStatus: 'active' | 'ending' | 'history',
): void {
  db.cities.set('p1_1', {
    id: 'p1_1',
    player_id: 'p1',
    status: cityStatus,
    sync_seq: 1,
    last_offline_claim_id: OFFLINE_CLAIM_ID,
  } as CityDoc);
  db.cityInboxes.set('p1_1', {
    id: 'p1_1',
    city_id: 'p1_1',
    credit_seq: 1,
    ports_version: 0,
    mail_version: 1,
    adjust_flag: false,
    toll_pending: 0,
    toll_upto: 0,
    toll_credited_at: 0,
  });
  db.creditCounters.set('p1_1', { id: 'p1_1', city_id: 'p1_1', next_seq: 2 });
  db.rewards.set('level_reward_p1_2', {
    id: 'level_reward_p1_2',
    mail_id: 'level_reward_p1_2',
    player_id: 'p1',
    city_id: 'p1_1',
    level: 2,
    money: 1_500_000,
    claimed_at: null,
    doubled: false,
    created_at: nowMs - 10_000,
  });
  db.mails.set('level_reward_p1_2', {
    id: 'level_reward_p1_2',
    player_id: 'p1',
    city_id: 'p1_1',
    category: 'pending',
    kind: 'level_reward',
    payload: { level: 2, money: 1_500_000 },
    created_at: nowMs - 10_000,
    read_at: null,
    resolved_at: null,
    expires_at: null,
  });
  db.offlineClaims.set(
    OFFLINE_CLAIM_ID,
    makeOfflineClaim({
      id: OFFLINE_CLAIM_ID,
      from_time: nowMs - 720 * 60_000,
      to_time: nowMs,
      tax_by_class: { residential: 48_000, commercial: 24_000, industrial: 0, agricultural: 0 },
      maintenance: 5_000,
    }),
  );
}

function createRigCityInfo(options: AdTestRigOptions): TradeAdCityInfo {
  const cityStatus = options.cityStatus ?? 'active';
  return {
    id: 'p1_1',
    playerId: 'p1',
    status: cityStatus,
    level: options.level ?? 2,
    gameDate: 10,
    verifiedTaxByClass: options.verifiedTaxByClass ?? {
      residential: 60_000,
      commercial: 40_000,
      industrial: 20_000,
      agricultural: 0,
    },
    verifiedHoursMilli: options.verifiedHoursMilli ?? 1_000,
    isEndingOrEnded: cityStatus !== 'active',
    lastOfflineClaimId: OFFLINE_CLAIM_ID,
  };
}

function createRigState(options: AdTestRigOptions) {
  return {
    adEnabled: options.adEnabled ?? true,
    adMode: options.adMode ?? 'fallback',
    freeGrantEnabled: options.freeGrantEnabled ?? true,
    limits: { ...DEFAULT_FREE_GRANT_LIMITS, ...options.limits },
    disabledPurposes: [...(options.disabledPurposes ?? [])],
    enqueuedCityEnds: [] as { cityId: string; endReason: string }[],
    releasedHolds: [] as { playerId: string; slotId: string; offerId: string }[],
    finalizedHoldLimits: [] as string[],
    rerollCount: 0,
    latestPreview: null as SlotPreviewResult | null,
  };
}

function createAdTestRig(options: AdTestRigOptions = {}) {
  let nowMs = options.nowMs ?? Date.UTC(2026, 11, 28, 4, 0, 0);
  const db: MemoryDatabase = createMemoryDatabase();
  const player = makePlayer();
  db.players.set(player.id, { ...player });

  const cityInfo = createRigCityInfo(options);
  seedRigFixtures(db, nowMs, cityInfo.status);
  const state = createRigState(options);

  const getAdMode = vi.fn(() => Promise.resolve(state.adMode));
  const getCityAdInfo = vi.fn((cityId: string) =>
    Promise.resolve(cityId === cityInfo.id ? { ...cityInfo } : null),
  );
  const adOps: TradeAdOpsPort = {
    isAdEnabled: () => Promise.resolve(state.adEnabled),
    getAdMode,
    isAdFreeGrantEnabled: () => Promise.resolve(state.freeGrantEnabled),
    getAdFreeGrantLimits: () => Promise.resolve({ ...state.limits }),
    getAdDisabledPurposes: () => Promise.resolve([...state.disabledPurposes]),
    isNewPlayerPaused: () => Promise.resolve(false),
    enqueueCityEndJob: (cityId, endReason) => {
      state.enqueuedCityEnds.push({ cityId, endReason });
      return Promise.resolve();
    },
  };

  const adWorld: TradeAdWorldPort = {
    previewSlot: () => {
      if (state.latestPreview) return Promise.resolve(state.latestPreview);
      return Promise.resolve(makeSlotPreview('c_1_1_2', 'offer-preview'));
    },
    rerollSlot: () => {
      if (options.rerollError) return Promise.reject(options.rerollError);
      state.rerollCount += 1;
      const preview = makeSlotPreview(
        `c_1_1_${String(state.rerollCount + 1)}`,
        `offer-${String(state.rerollCount)}`,
      );
      state.latestPreview = preview;
      return Promise.resolve(preview);
    },
    finalizeRerollHoldLimit: (playerId) => {
      state.finalizedHoldLimits.push(playerId);
      return Promise.resolve();
    },
    releaseSlotOfferHold: (playerId, slotId, offerId) => {
      state.releasedHolds.push({ playerId, slotId, offerId });
      return Promise.resolve();
    },
  };

  const repository = createMemoryTradeRepository(db);
  const trade = createTradeService({
    repository,
    now: () => nowMs,
    generateId: createMemoryIdGenerator('ad'),
    adCity: {
      getCityAdInfo,
      findLatestHistoryCityName: () => Promise.resolve('旧港市'),
      hasActiveConstruction: options.activeConstructions
        ? (_cityId, constructionId) =>
            Promise.resolve(options.activeConstructions?.has(constructionId) ?? false)
        : undefined,
      getPlayerMailVersion: (cityId) =>
        Promise.resolve(cityId ? (db.cityInboxes.get(cityId)?.mail_version ?? 0) : 0),
    },
    adWorld,
    adOps,
    adIdentity: {
      findPlayerById: (pid) => Promise.resolve(db.players.get(pid) ?? null),
    },
  });

  return {
    db,
    repository,
    player,
    cityInfo,
    state,
    trade,
    spies: { getAdMode, getCityAdInfo },
    getNow: () => nowMs,
    advanceTime: (deltaMs: number) => {
      nowMs += deltaMs;
    },
  };
}

describe('激励视频业务服务（trade-ad-service）', () => {
  it('退路模式（fallback）完整走通全部 7 种用途，按服务端公式算视频资金并共享每日限次', async () => {
    const rig = createAdTestRig({ adMode: 'fallback' });
    const expectedMoney = computeVideoMoneyAmount(
      rig.cityInfo.verifiedTaxByClass,
      rig.cityInfo.verifiedHoursMilli,
      rig.cityInfo.level,
    );
    expect(expectedMoney).toBe(120_000 * 48); // 高税城高于 2 级保底 2_500_000

    // 1. video_money
    const beginMoney = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    expect(beginMoney.videoMoneyAmount).toBe(expectedMoney);
    const doneMoney = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: beginMoney.adGrantId,
    });
    expect(doneMoney).toMatchObject({
      status: 'executed',
      credit: { source: 'ad_money', amount: expectedMoney },
    });
    expect(doneMoney.adRuntime.freeGrantRemaining.video_money).toBe(4);
    // 重复 completeAd -> AD_ALREADY_CONSUMED
    await expect(
      rig.trade.completeAd({ player: rig.player, adGrantId: beginMoney.adGrantId }),
    ).rejects.toMatchObject({ code: 'AD_ALREADY_CONSUMED' });

    // 2. speed_up_construction（退路不应在 free_grant 重复累计加速秒数）
    const beginSp = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'speed_up_construction',
      targetId: '42',
    });
    const doneSp = await rig.trade.completeAd({ player: rig.player, adGrantId: beginSp.adGrantId });
    expect(doneSp).toMatchObject({ status: 'executed', speedupSec: 1_800 });
    expect((await rig.trade.getConstructionAdSpeedups('p1_1'))[42]).toBe(1_800);

    // 3. double_level_reward
    const beginLvl = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'double_level_reward',
      targetId: 'level_reward_p1_2',
    });
    const doneLvl = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: beginLvl.adGrantId,
    });
    expect(doneLvl).toMatchObject({
      status: 'executed',
      credit: { source: 'level_reward_double', amount: 1_500_000 },
      extraCredit: { source: 'level_reward', amount: 1_500_000 },
      mail: { id: 'level_reward_p1_2', rewardClaimed: true },
      mailVersion: 2,
    });

    // 4 & 5. double_offline + extend_offline
    const beginOffD = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'double_offline',
      targetId: OFFLINE_CLAIM_ID,
    });
    const doneOffD = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: beginOffD.adGrantId,
    });
    expect(doneOffD).toMatchObject({
      status: 'executed',
      offlineDoubled: true,
      credit: { source: 'offline_double', amount: 72_000 },
    });

    const beginOffE = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'extend_offline',
      targetId: OFFLINE_CLAIM_ID,
    });
    const doneOffE = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: beginOffE.adGrantId,
    });
    expect(doneOffE).toMatchObject({
      status: 'executed',
      offlineExtended: true,
      credit: { source: 'offline_extend', amount: 72_000 }, // 已翻倍后延长双倍入账 36_000 * 2
    });

    // 6. end_city（不消耗每日配额，单事务原子写入 job_queue 与 ad_grant）
    const beginEnd = await rig.trade.beginAd({ player: rig.player, purpose: 'end_city' });
    const doneEnd = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: beginEnd.adGrantId,
    });
    expect(doneEnd).toMatchObject({ status: 'executed', cityEndEnqueued: true });
    expect(rig.db.jobs.get('city_end_p1_1')).toMatchObject({
      kind: 'city_end',
      key: 'p1_1',
      state: 'pending',
      payload: { cityId: 'p1_1', endReason: 'player_ended' },
    });
    expect(rig.state.enqueuedCityEnds).toEqual([]);

    // 7. reroll_slot（选址态玩家）
    const selectingPlayer = makePlayer({ id: 'p_sel', city_id: null, city_count: 0 });
    rig.db.players.set('p_sel', selectingPlayer);
    const beginReroll = await rig.trade.beginAd({
      player: selectingPlayer,
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
    });
    const doneReroll = await rig.trade.completeAd({
      player: selectingPlayer,
      adGrantId: beginReroll.adGrantId,
    });
    expect(doneReroll).toMatchObject({
      status: 'executed',
      slotPreview: { current: { slotId: 'c_1_1_2' } },
    });
    expect(doneReroll.adRuntime.freeGrantRemaining.reroll_slot).toBe(2);
  });

  it('翻倍、延长只认最近一张还没收下的离线记录，收下前已经开始的视频照常执行', async () => {
    const rig = createAdTestRig({ adMode: 'fallback' });
    const { player } = rig;
    rig.db.offlineClaims.set('p1_1_offline_0', makeOfflineClaim({ id: 'p1_1_offline_0' }));
    const target = { player, purpose: 'double_offline' as const, targetId: OFFLINE_CLAIM_ID };
    const consumed = { code: 'AD_ALREADY_CONSUMED' };

    const older = { ...target, targetId: 'p1_1_offline_0' };
    await expect(rig.trade.beginAd(older)).rejects.toMatchObject(consumed);
    await expect(rig.trade.freeClaimAd(older)).rejects.toMatchObject(consumed);

    const started = await rig.trade.beginAd(target);
    expect(
      await rig.trade.collectOfflineClaim({
        player,
        cityId: 'p1_1',
        offlineClaimId: OFFLINE_CLAIM_ID,
      }),
    ).toEqual({ serverTime: rig.getNow(), collected: true });

    for (const purpose of ['double_offline', 'extend_offline'] as const) {
      await expect(rig.trade.beginAd({ ...target, purpose })).rejects.toMatchObject(consumed);
      await expect(rig.trade.freeClaimAd({ ...target, purpose })).rejects.toMatchObject(consumed);
    }
    expect(rig.db.freeGrants.size).toBe(0);
    expect(rig.db.credits.size).toBe(0);

    const done = await rig.trade.completeAd({ player, adGrantId: started.adGrantId });
    expect(done).toMatchObject({
      status: 'executed',
      offlineDoubled: true,
      credit: { source: 'offline_double', amount: 72_000 },
    });
  });

  it('直接领取核对完、写入前离线记录被收下时，不入账并退回当天次数', async () => {
    const rig = createAdTestRig({ limits: { double_offline: 1 } });
    const claimSlot = rig.repository.claimFreeGrantSlot.bind(rig.repository);
    vi.spyOn(rig.repository, 'claimFreeGrantSlot').mockImplementationOnce(async (input) => {
      const claimed = await claimSlot(input);
      await rig.repository.collectOfflineClaim({
        playerId: 'p1',
        cityId: 'p1_1',
        offlineClaimId: OFFLINE_CLAIM_ID,
        nowMs: rig.getNow(),
      });
      return claimed;
    });

    await expect(
      rig.trade.freeClaimAd({
        player: rig.player,
        purpose: 'double_offline',
        targetId: OFFLINE_CLAIM_ID,
      }),
    ).rejects.toMatchObject({ code: 'AD_ALREADY_CONSUMED' });
    expect(rig.db.credits.size).toBe(0);
    expect(rig.db.freeGrants.size).toBe(0);
    expect(rig.db.offlineClaims.get(OFFLINE_CLAIM_ID)).toMatchObject({
      doubled: false,
      claimed_at: rig.getNow(),
    });
  });

  it('collectOfflineClaim 把归属不符和城市已结束转成 NOT_FOUND 与 CITY_ENDED', async () => {
    const rig = createAdTestRig();
    const request = { cityId: 'p1_1', offlineClaimId: OFFLINE_CLAIM_ID };
    await expect(
      rig.trade.collectOfflineClaim({ ...request, player: makePlayer({ id: 'p_other' }) }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const ended = createAdTestRig({ cityStatus: 'history' });
    await expect(
      ended.trade.collectOfflineClaim({ ...request, player: ended.player }),
    ).rejects.toMatchObject({ code: 'CITY_ENDED' });
  });

  it('SSV 模式不信任客户端完成上报，仅在回调核验后经 completeAd / getAdStatus 执行且不消耗每日配额', async () => {
    const rig = createAdTestRig({ adMode: 'ssv' });
    const begin = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });

    // 未收到 SSV 回调时 completeAd 与 getAdStatus 均返回 pending 且不发奖
    const pendingComplete = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: begin.adGrantId,
    });
    expect(pendingComplete.status).toBe('pending');
    expect(pendingComplete.credit).toBeUndefined();

    const pendingStatus = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: begin.adGrantId,
    });
    expect(pendingStatus.status).toBe('pending');

    // SSV 回调确认
    const verified = await rig.trade.verifyAdCallback({
      adGrantId: begin.adGrantId,
      playerId: rig.player.id,
      transactionId: 'wx-tx-001',
      nowMs: rig.getNow() + 500,
    });
    expect(verified.status).toBe('verified');

    // getAdStatus 立即执行且不消耗 free_grant 次数
    const executed = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: begin.adGrantId,
    });
    expect(executed).toMatchObject({
      status: 'executed',
      credit: { source: 'ad_money', amount: 120_000 * 48 },
    });
    expect(executed.adRuntime.freeGrantRemaining.video_money).toBe(5);

    // 再次 getAdStatus 返回已执行摘要；被新 beginAd 作废的旧记录返回 expired
    const recheck = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: begin.adGrantId,
    });
    expect(recheck.status).toBe('executed');

    const b1 = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    const expiredStatus = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: b1.adGrantId,
    });
    expect(expiredStatus.status).toBe('expired');
    await expect(
      rig.trade.completeAd({ player: rig.player, adGrantId: b1.adGrantId }),
    ).rejects.toMatchObject({ code: 'AD_GRANT_NOT_FOUND' });
  });

  it('直接领取（freeClaimAd）覆盖所有用途、开关拦截、限次耗尽、工地加速合并与换位置无候选不扣次', async () => {
    const rig = createAdTestRig({ limits: { video_money: 1, reroll_slot: 1 } });

    // video_money 直接领取第 1 次成功，第 2 次 AD_LIMIT_REACHED
    const fc1 = await rig.trade.freeClaimAd({ player: rig.player, purpose: 'video_money' });
    expect(fc1.credit).toMatchObject({ source: 'free_grant', amount: 120_000 * 48 });
    expect(fc1.adRuntime.freeGrantRemaining.video_money).toBe(0);
    await expect(
      rig.trade.freeClaimAd({ player: rig.player, purpose: 'video_money' }),
    ).rejects.toMatchObject({ code: 'AD_LIMIT_REACHED' });

    // speed_up_construction 直接领取写入 free_grant.speedup_sec 并汇总进 getConstructionAdSpeedups
    const fcSp = await rig.trade.freeClaimAd({
      player: rig.player,
      purpose: 'speed_up_construction',
      targetId: '88',
    });
    expect(fcSp.speedupSec).toBe(BALANCE_CONFIG_V1.time.operation.videoSpeedUpReductionSec);
    expect((await rig.trade.getConstructionAdSpeedups('p1_1'))[88]).toBe(1_800);

    // freeGrantEnabled=false 时拦截普通用途，但 end_city 始终放行且不限次
    rig.state.freeGrantEnabled = false;
    await expect(
      rig.trade.freeClaimAd({
        player: rig.player,
        purpose: 'double_level_reward',
        targetId: 'level_reward_p1_2',
      }),
    ).rejects.toMatchObject({ code: 'AD_DISABLED' });

    const end1 = await rig.trade.freeClaimAd({ player: rig.player, purpose: 'end_city' });
    expect(end1.cityEndEnqueued).toBe(true);
    expect(rig.db.cities.get('p1_1')).toMatchObject({
      status: 'ending',
      end_reason: 'player_ended',
      end_step: 1,
    });
    expect(rig.db.jobs.get('city_end_p1_1')).toMatchObject({
      state: 'pending',
      payload: { cityId: 'p1_1', endReason: 'player_ended' },
    });
    // 同一已结束城再次调用返回 CITY_ENDED，但新开第二座活跃城在 freeGrantEnabled=false 时仍不限次放行
    await expect(
      rig.trade.freeClaimAd({ player: rig.player, purpose: 'end_city' }),
    ).rejects.toMatchObject({ code: 'CITY_ENDED' });

    rig.db.cities.set('p1_2', {
      id: 'p1_2',
      player_id: 'p1',
      status: 'active',
      sync_seq: 0,
    } as CityDoc);
    rig.spies.getCityAdInfo.mockImplementation((cityId: string) => {
      if (cityId === 'p1_2') {
        return Promise.resolve({ ...rig.cityInfo, id: 'p1_2', status: 'active' });
      }
      return Promise.resolve(cityId === rig.cityInfo.id ? { ...rig.cityInfo } : null);
    });
    const end2 = await rig.trade.freeClaimAd({
      player: { ...rig.player, city_id: 'p1_2' },
      purpose: 'end_city',
      cityId: 'p1_2',
    });
    expect(end2.cityEndEnqueued).toBe(true);
    expect(rig.db.cities.get('p1_2')).toMatchObject({ status: 'ending', end_step: 1 });

    // disabledPurposes 拦截包括 end_city 在内的触点
    rig.state.disabledPurposes = ['end_city', 'video_money'];
    await expect(
      rig.trade.beginAd({ player: rig.player, purpose: 'video_money' }),
    ).rejects.toMatchObject({ code: 'AD_DISABLED' });
    await expect(
      rig.trade.freeClaimAd({ player: rig.player, purpose: 'end_city' }),
    ).rejects.toMatchObject({ code: 'AD_DISABLED' });

    // reroll_slot 无可用候选抛 NO_ALTERNATIVE_SLOT 且不消耗次数
    const noAltRig = createAdTestRig({
      limits: { reroll_slot: 1 },
      rerollError: new AppError('NO_ALTERNATIVE_SLOT', '当前暂无其他可切换的空位'),
    });
    const selPlayer = makePlayer({ id: 'p_sel2', city_id: null, city_count: 0 });
    noAltRig.db.players.set('p_sel2', selPlayer);
    await expect(
      noAltRig.trade.freeClaimAd({
        player: selPlayer,
        purpose: 'reroll_slot',
        targetId: 'c_1_1_1',
      }),
    ).rejects.toMatchObject({ code: 'NO_ALTERNATIVE_SLOT' });
    const rtAfter = await noAltRig.trade.getAdRuntime({ playerId: 'p_sel2' });
    expect(rtAfter.freeGrantRemaining.reroll_slot).toBe(1);
  });

  it('校验归属、已取消工地、城市已结束与 executeConfirmedAdGrants 服务端视频资金计算', async () => {
    const rig = createAdTestRig({ activeConstructions: new Set([10]) });
    await expect(
      rig.trade.beginAd({
        player: rig.player,
        purpose: 'speed_up_construction',
        targetId: '999',
      }),
    ).rejects.toMatchObject({ code: 'AD_GRANT_NOT_FOUND' });
    await expect(
      rig.trade.beginAd({
        player: rig.player,
        purpose: 'speed_up_construction',
        targetId: 'abc',
      }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    // 另一玩家尝试操作 p1_1 -> NOT_FOUND
    const stranger = makePlayer({ id: 'p_other', city_id: 'p1_1' });
    await expect(
      rig.trade.beginAd({ player: stranger, purpose: 'video_money', cityId: 'p1_1' }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    // 城市已结束 -> CITY_ENDED
    const endedRig = createAdTestRig({ cityStatus: 'history' });
    await expect(
      endedRig.trade.beginAd({ player: endedRig.player, purpose: 'video_money' }),
    ).rejects.toMatchObject({ code: 'CITY_ENDED' });

    // executeConfirmedAdGrants 使用传入的 verifiedTaxByClass + verifiedHoursMilli 算视频资金
    const highTax: TaxByClass = {
      residential: 100_000,
      commercial: 50_000,
      industrial: 0,
      agricultural: 0,
    };
    const begin = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.verifyAdCallback({
      adGrantId: begin.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-sync-1',
      nowMs: rig.getNow(),
    });
    const synced = await rig.trade.executeConfirmedAdGrants({
      playerId: rig.player.id,
      cityId: 'p1_1',
      level: 1,
      gameDate: 10,
      verifiedTaxByClass: highTax,
      verifiedHoursMilli: 1_000,
    });
    expect(synced.aborted).toBe(false);
    expect(synced.results).toHaveLength(1);
    const createdCredit = rig.db.credits.get(`ad_money:${begin.adGrantId}`);
    expect(createdCredit?.amount).toBe(150_000 * 48);

    // EMA 稳态（verifiedHoursMilli = 103_874，累计税 1_038_740 -> 每小时 10_000 -> 1 级保底 1_200_000）
    const emaBegin = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.verifyAdCallback({
      adGrantId: emaBegin.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-sync-ema',
      nowMs: rig.getNow(),
    });
    const emaSynced = await rig.trade.executeConfirmedAdGrants({
      playerId: rig.player.id,
      cityId: 'p1_1',
      level: 1,
      gameDate: 10,
      verifiedTaxByClass: {
        residential: 400_000,
        commercial: 300_000,
        industrial: 200_000,
        agricultural: 138_740,
      },
      verifiedHoursMilli: 103_874,
    });
    expect(emaSynced.results).toHaveLength(1);
    expect(rig.db.credits.get(`ad_money:${emaBegin.adGrantId}`)?.amount).toBe(
      BALANCE_CONFIG_V1.money.videoMoneyFloors[0],
    );
  });

  it('runStaleVerifiedAdGrantsTick 仅执行已确认超过 2 分钟的记录、隔离单条失败并遵守预算', async () => {
    const rig = createAdTestRig({ adMode: 'ssv' });
    const now0 = rig.getNow();

    // 1. 超过 2 分钟的 video_money 与 end_city 应自动执行
    const bMoney = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.verifyAdCallback({
      adGrantId: bMoney.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-stale-money',
      nowMs: now0,
    });
    const bEnd = await rig.trade.beginAd({ player: rig.player, purpose: 'end_city' });
    await rig.trade.verifyAdCallback({
      adGrantId: bEnd.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-stale-end',
      nowMs: now0 + 1_000,
    });
    // 2. 不满 2 分钟的 speed_up_construction 不应提前执行
    const bFresh = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'speed_up_construction',
      targetId: '55',
    });
    await rig.trade.verifyAdCallback({
      adGrantId: bFresh.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-fresh',
      nowMs: now0 + 100_000,
    });

    rig.advanceTime(130_000);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tickRes = await rig.trade.runStaleVerifiedAdGrantsTick({
      nowMs: rig.getNow(),
      budgetDeadlineMs: rig.getNow() + 5_000,
    });
    warnSpy.mockRestore();

    expect(tickRes.executed).toBe(2);
    expect(rig.db.adGrants.get(bMoney.adGrantId)?.state).toBe('executed');
    expect(rig.db.adGrants.get(bEnd.adGrantId)?.state).toBe('executed');
    expect(rig.db.jobs.get('city_end_p1_1')).toMatchObject({
      kind: 'city_end',
      key: 'p1_1',
      state: 'pending',
      payload: { cityId: 'p1_1', endReason: 'player_ended' },
    });
    expect(rig.db.adGrants.get(bFresh.adGrantId)?.state).toBe('verified');
  });

  it('freeClaimAd / completeAd / getAdStatus 复用已读 ops 快照与城市税信息，不重复查库', async () => {
    const rig = createAdTestRig({ adMode: 'fallback' });

    // 1. freeClaimAd：单次查 adOps 与 getCityAdInfo，loadAdRuntime 复用不重查
    rig.spies.getAdMode.mockClear();
    rig.spies.getCityAdInfo.mockClear();
    const freeRes = await rig.trade.freeClaimAd({ player: rig.player, purpose: 'video_money' });
    expect(freeRes.adRuntime.videoMoneyAmount).toBe(
      computeVideoMoneyAmount(
        rig.cityInfo.verifiedTaxByClass,
        rig.cityInfo.verifiedHoursMilli,
        rig.cityInfo.level,
      ),
    );
    expect(rig.spies.getAdMode).toHaveBeenCalledTimes(1);
    expect(rig.spies.getCityAdInfo).toHaveBeenCalledTimes(1);

    // 2. completeAd（fallback）：单次查 adOps 与 getCityAdInfo
    const begin = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    rig.spies.getAdMode.mockClear();
    rig.spies.getCityAdInfo.mockClear();
    const compRes = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: begin.adGrantId,
    });
    expect(compRes.status).toBe('executed');
    expect(compRes.adRuntime.videoMoneyAmount).toBe(
      computeVideoMoneyAmount(
        rig.cityInfo.verifiedTaxByClass,
        rig.cityInfo.verifiedHoursMilli,
        rig.cityInfo.level,
      ),
    );
    expect(rig.spies.getAdMode).toHaveBeenCalledTimes(1);
    expect(rig.spies.getCityAdInfo).toHaveBeenCalledTimes(1);

    // 3. getAdStatus（verified -> executed）：单次查 adOps 与 getCityAdInfo
    rig.state.adMode = 'ssv';
    const beginSsv = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.verifyAdCallback({
      adGrantId: beginSsv.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-reuse-1',
      nowMs: rig.getNow(),
    });
    rig.spies.getAdMode.mockClear();
    rig.spies.getCityAdInfo.mockClear();
    const statusRes = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: beginSsv.adGrantId,
    });
    expect(statusRes.status).toBe('executed');
    expect(rig.spies.getAdMode).toHaveBeenCalledTimes(1);
    expect(rig.spies.getCityAdInfo).toHaveBeenCalledTimes(1);
  });

  it('[C2] tick 终结前 20 条永久不可执行的 verified 记录并顺利推进执行第 21 条，不发生队头阻塞', async () => {
    const rig = createAdTestRig({ adMode: 'ssv' });
    const verifiedAt0 = rig.getNow();

    // 1. 造 20 条永久不可执行记录（混合已结束城、已开城 reroll、已消费离线卡）
    rig.db.cities.set('p1_ended', {
      id: 'p1_ended',
      player_id: 'p1',
      status: 'history',
      sync_seq: 1,
    } as CityDoc);
    const consumedClaim = rig.db.offlineClaims.get(OFFLINE_CLAIM_ID);
    if (consumedClaim) consumedClaim.doubled = true;

    for (let i = 0; i < 20; i += 1) {
      const id = `stale_poison_${String(i)}`;
      if (i < 7) {
        rig.db.adGrants.set(id, {
          id,
          player_id: 'p1',
          city_id: 'p1_ended',
          purpose: 'video_money',
          target_id: 'p1_ended',
          state: 'verified',
          transaction_id: `tx_poison_${String(i)}`,
          shown_at: verifiedAt0 - 1_000,
          verified_at: verifiedAt0 + i,
          executed_at: null,
          result: null,
        });
      } else if (i < 14) {
        rig.db.adGrants.set(id, {
          id,
          player_id: 'p1', // p1 已开城（city_id = 'p1_1'）
          city_id: '',
          purpose: 'reroll_slot',
          target_id: 'c_1_1_1',
          state: 'verified',
          transaction_id: `tx_poison_${String(i)}`,
          shown_at: verifiedAt0 - 1_000,
          verified_at: verifiedAt0 + i,
          executed_at: null,
          result: null,
        });
      } else {
        rig.db.adGrants.set(id, {
          id,
          player_id: 'p1',
          city_id: 'p1_1',
          purpose: 'double_offline',
          target_id: OFFLINE_CLAIM_ID, // 已 doubled
          state: 'verified',
          transaction_id: `tx_poison_${String(i)}`,
          shown_at: verifiedAt0 - 1_000,
          verified_at: verifiedAt0 + i,
          executed_at: null,
          result: null,
        });
      }
    }

    // 2. 第 21 条为正常待发钱
    rig.db.adGrants.set('stale_valid_21', {
      id: 'stale_valid_21',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'video_money',
      target_id: 'p1_1',
      state: 'verified',
      transaction_id: 'tx_valid_21',
      shown_at: verifiedAt0 - 1_000,
      verified_at: verifiedAt0 + 100,
      executed_at: null,
      result: null,
    });

    rig.advanceTime(130_000);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const tickRes = await rig.trade.runStaleVerifiedAdGrantsTick({
      nowMs: rig.getNow(),
      budgetDeadlineMs: rig.getNow() + 5_000,
    });
    warnSpy.mockRestore();

    expect(tickRes.executed).toBe(1);
    for (let i = 0; i < 20; i += 1) {
      expect(rig.db.adGrants.get(`stale_poison_${String(i)}`)?.state).toBe('cancelled');
    }
    expect(rig.db.adGrants.get('stale_valid_21')?.state).toBe('executed');
    expect(rig.db.credits.has('ad_money:stale_valid_21')).toBe(true);
  });

  it('[C3] SSV 模式下 city.sync/tick 抢先执行后，ad.complete 幂等返回且与 ad.status 一样完整回放 credit/mail/slotPreview', async () => {
    const rig = createAdTestRig({ adMode: 'ssv' });

    // 1. video_money：先由 city.sync (executeConfirmedAdGrants) 执行
    const bMoney = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await rig.trade.verifyAdCallback({
      adGrantId: bMoney.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-c3-money',
      nowMs: rig.getNow(),
    });
    await rig.trade.executeConfirmedAdGrants({
      playerId: rig.player.id,
      cityId: 'p1_1',
      level: rig.cityInfo.level,
      gameDate: 10,
      verifiedTaxByClass: rig.cityInfo.verifiedTaxByClass,
      verifiedHoursMilli: rig.cityInfo.verifiedHoursMilli,
    });
    const replayCompleteMoney = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: bMoney.adGrantId,
    });
    expect(replayCompleteMoney).toMatchObject({
      status: 'executed',
      credit: { id: `ad_money:${bMoney.adGrantId}`, amount: 120_000 * 48 },
    });
    const replayStatusMoney = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: bMoney.adGrantId,
    });
    expect(replayStatusMoney).toMatchObject({
      status: 'executed',
      credit: { id: `ad_money:${bMoney.adGrantId}`, amount: 120_000 * 48 },
    });

    // 2. double_level_reward：先由 tick 执行
    const bLvl = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'double_level_reward',
      targetId: 'level_reward_p1_2',
    });
    await rig.trade.verifyAdCallback({
      adGrantId: bLvl.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-c3-lvl',
      nowMs: rig.getNow(),
    });
    rig.advanceTime(130_000);
    await rig.trade.runStaleVerifiedAdGrantsTick({
      nowMs: rig.getNow(),
      budgetDeadlineMs: rig.getNow() + 5_000,
    });
    const replayCompleteLvl = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: bLvl.adGrantId,
    });
    expect(replayCompleteLvl).toMatchObject({
      status: 'executed',
      credit: { source: 'level_reward_double', amount: 1_500_000 },
      extraCredit: { source: 'level_reward', amount: 1_500_000 },
      mail: { id: 'level_reward_p1_2', rewardClaimed: true },
      mailVersion: 2,
    });
    const replayStatusLvl = await rig.trade.getAdStatus({
      player: rig.player,
      adGrantId: bLvl.adGrantId,
    });
    expect(replayStatusLvl).toMatchObject({
      status: 'executed',
      credit: { source: 'level_reward_double', amount: 1_500_000 },
      extraCredit: { source: 'level_reward', amount: 1_500_000 },
      mail: { id: 'level_reward_p1_2', rewardClaimed: true },
      mailVersion: 2,
    });

    // 3. reroll_slot：先由 tick 执行
    const selPlayer = makePlayer({ id: 'p_sel_c3', city_id: null, city_count: 0 });
    rig.db.players.set(selPlayer.id, selPlayer);
    const bReroll = await rig.trade.beginAd({
      player: selPlayer,
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
    });
    await rig.trade.verifyAdCallback({
      adGrantId: bReroll.adGrantId,
      playerId: selPlayer.id,
      transactionId: 'tx-c3-reroll',
      nowMs: rig.getNow(),
    });
    rig.advanceTime(130_000);
    await rig.trade.runStaleVerifiedAdGrantsTick({
      nowMs: rig.getNow(),
      budgetDeadlineMs: rig.getNow() + 5_000,
    });
    const replayCompleteReroll = await rig.trade.completeAd({
      player: selPlayer,
      adGrantId: bReroll.adGrantId,
    });
    expect(replayCompleteReroll).toMatchObject({
      status: 'executed',
      slotPreview: { current: { slotId: 'c_1_1_2' } },
    });
    const replayStatusReroll = await rig.trade.getAdStatus({
      player: selPlayer,
      adGrantId: bReroll.adGrantId,
    });
    expect(replayStatusReroll).toMatchObject({
      status: 'executed',
      slotPreview: { current: { slotId: 'c_1_1_2' } },
    });
  });

  it('[C4] end_city 在单事务内原子同写 job_queue 与 ad_grant；已 cancelled 的凭据绝不入队', async () => {
    const rig = createAdTestRig({ adMode: 'fallback' });
    const bCancelled = await rig.trade.beginAd({ player: rig.player, purpose: 'end_city' });
    // 新 beginAd 作废旧 pending
    const bActive = await rig.trade.beginAd({ player: rig.player, purpose: 'end_city' });
    expect(rig.db.adGrants.get(bCancelled.adGrantId)?.state).toBe('cancelled');

    await expect(
      rig.trade.completeAd({ player: rig.player, adGrantId: bCancelled.adGrantId }),
    ).rejects.toMatchObject({ code: 'AD_GRANT_NOT_FOUND' });
    expect(rig.db.jobs.has('city_end_p1_1')).toBe(false);

    // SSV 经 city.sync (executeConfirmedAdGrants) 原子同成（无 adOps 仍可入队）
    await rig.trade.verifyAdCallback({
      adGrantId: bActive.adGrantId,
      playerId: rig.player.id,
      transactionId: 'tx-end-sync',
      nowMs: rig.getNow(),
    });
    const synced = await rig.trade.executeConfirmedAdGrants({
      playerId: rig.player.id,
      cityId: 'p1_1',
      level: 2,
      gameDate: 10,
    });
    expect(synced.results).toHaveLength(1);
    expect(rig.db.adGrants.get(bActive.adGrantId)?.state).toBe('executed');
    expect(rig.db.jobs.get('city_end_p1_1')).toMatchObject({
      kind: 'city_end',
      key: 'p1_1',
      state: 'pending',
      payload: { cityId: 'p1_1', endReason: 'player_ended' },
    });
  });

  it('[C5] 事务抛异常时完整释放 free_grant 配额与新留位，不破坏既有留位', async () => {
    const rig = createAdTestRig({ adMode: 'fallback', limits: { video_money: 1, reroll_slot: 1 } });
    const txSpy = vi
      .spyOn(rig.repository, 'executeAdGrantTransaction')
      .mockRejectedValueOnce(new Error('db_tx_boom'))
      .mockRejectedValueOnce(new Error('db_tx_boom_reroll'));

    // 1. video_money 事务抛异常 -> free_grant 配额释放
    const bMoney = await rig.trade.beginAd({ player: rig.player, purpose: 'video_money' });
    await expect(
      rig.trade.completeAd({ player: rig.player, adGrantId: bMoney.adGrantId }),
    ).rejects.toThrow('db_tx_boom');
    expect(rig.db.freeGrants.size).toBe(0);
    const rtMoney = await rig.trade.getAdRuntime({ playerId: rig.player.id });
    expect(rtMoney.freeGrantRemaining.video_money).toBe(1);

    // 2. reroll_slot 事务抛异常 -> free_grant 与新留位均释放，且未提前淘汰旧留位
    const selPlayer = makePlayer({ id: 'p_sel_c5', city_id: null, city_count: 0 });
    rig.db.players.set(selPlayer.id, selPlayer);
    const bReroll = await rig.trade.beginAd({
      player: selPlayer,
      purpose: 'reroll_slot',
      targetId: 'c_1_1_1',
    });
    await expect(
      rig.trade.completeAd({ player: selPlayer, adGrantId: bReroll.adGrantId }),
    ).rejects.toThrow('db_tx_boom_reroll');
    expect(rig.db.freeGrants.size).toBe(0);
    expect(rig.state.releasedHolds).toEqual([
      { playerId: 'p_sel_c5', slotId: 'c_1_1_2', offerId: 'offer-1' },
    ]);
    expect(rig.state.finalizedHoldLimits).toEqual([]);
    txSpy.mockRestore();

    // 3. freeClaimAd 事务抛异常 -> free_grant 配额释放
    const freeSpy = vi
      .spyOn(rig.repository, 'executeFreeGrantPurposeTransaction')
      .mockRejectedValueOnce(new Error('free_tx_boom'));
    await expect(
      rig.trade.freeClaimAd({ player: rig.player, purpose: 'video_money' }),
    ).rejects.toThrow('free_tx_boom');
    expect(rig.db.freeGrants.size).toBe(0);
    freeSpy.mockRestore();
  });

  it('[C6] validateSpeedupTarget 与 getConstructionAdSpeedups 严格校验安全整数且不截断非法 target_id', async () => {
    const rig = createAdTestRig({ adMode: 'fallback' });

    for (const badId of ['1000000000000000000000', '4294967296', '0', '-5', '01', '1e+21']) {
      await expect(
        rig.trade.beginAd({
          player: rig.player,
          purpose: 'speed_up_construction',
          targetId: badId,
        }),
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }

    // 库内直接写入非纯十进制或超上界的 target_id，getConstructionAdSpeedups 必须忽略而不截断为工地 1
    rig.db.adGrants.set('bad_sp_1', {
      id: 'bad_sp_1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'speed_up_construction',
      target_id: '1e+21',
      state: 'executed',
      transaction_id: null,
      shown_at: rig.getNow(),
      verified_at: null,
      executed_at: rig.getNow(),
      result: { speedupSec: 1_800 },
    });
    rig.db.freeGrants.set('bad_fg_1', {
      id: 'bad_fg_1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'speed_up_construction',
      target_id: '1abc',
      date: '2026-12-28',
      seq: 1,
      speedup_sec: 1_800,
    });
    rig.db.freeGrants.set('ok_fg_1', {
      id: 'ok_fg_1',
      player_id: 'p1',
      city_id: 'p1_1',
      purpose: 'speed_up_construction',
      target_id: '77',
      date: '2026-12-28',
      seq: 2,
      speedup_sec: 1_800,
    });

    const speedups = await rig.trade.getConstructionAdSpeedups('p1_1');
    expect(speedups).toEqual({ 77: 1_800 });
    expect(speedups[1]).toBeUndefined();
  });

  it('ad_enabled=false 时拦截非 end_city 的 ad.begin 与 ad.complete，但放行 end_city 与独立的 ad.freeClaim', async () => {
    const rig = createAdTestRig({ adEnabled: true, adMode: 'fallback', freeGrantEnabled: true });

    // 先在开启时为 video_money 创建一条 pending grant
    const pendingMoney = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'video_money',
    });

    // 关闭激励视频总开关
    rig.state.adEnabled = false;

    // 1. 非 end_city 的 ad.begin 与 ad.complete 均返回 AD_DISABLED
    await expect(
      rig.trade.beginAd({ player: rig.player, purpose: 'video_money' }),
    ).rejects.toMatchObject({ code: 'AD_DISABLED' });
    await expect(
      rig.trade.completeAd({ player: rig.player, adGrantId: pendingMoney.adGrantId }),
    ).rejects.toMatchObject({ code: 'AD_DISABLED' });

    // 2. ad_free_grant_enabled=true 时 ad.freeClaim 不受 ad_enabled 阻断
    const freeRes = await rig.trade.freeClaimAd({
      player: rig.player,
      purpose: 'video_money',
    });
    expect(freeRes.purpose).toBe('video_money');
    expect(freeRes.credit?.amount).toBeGreaterThan(0);

    // 3. end_city 的 ad.begin 与 ad.complete 永不阻断（REQ-027 防死锁）
    const endBegin = await rig.trade.beginAd({
      player: rig.player,
      purpose: 'end_city',
    });
    expect(endBegin.purpose).toBe('end_city');
    const endComplete = await rig.trade.completeAd({
      player: rig.player,
      adGrantId: endBegin.adGrantId,
    });
    expect(endComplete.status).toBe('executed');
    expect(endComplete.cityEndEnqueued).toBe(true);
  });
});
