import { CONFIG_VERSION } from '@city-link/sim';
import {
  accountCompleteConnectGuideResultSchema,
  enterResultSchema,
  MAX_SYNC_REQUEST_BYTES,
  MAX_SYNC_RESPONSE_BYTES,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  REQUIRED_PRIVACY_VERSION,
  sessionResumeResultSchema,
  type ActiveCityBootstrap,
  type CityListResult,
  type CityNeighborsResult,
  type CitySyncResult,
} from '@city-link/protocol';
import { describe, expect, it, vi } from 'vitest';
import type { CityService } from '../modules/city';
import type { IdentityService, PlayerDoc } from '../modules/identity';
import type { OpsService } from '../modules/ops';
import { AppError } from '../modules/shared';
import type { TradeService } from '../modules/trade';
import type { WorldService } from '../modules/world';
import { createSlidingWindowRateLimiter } from './rate-limiter';
import {
  createRouter,
  MAX_CITY_LIST_RESPONSE_BYTES,
  MAX_NEIGHBORS_RESPONSE_BYTES,
  type Services,
} from './router';

const caller = { openid: 'player-secret-openid', requestId: 'request-1' };

const samplePlayer: PlayerDoc = {
  id: 'player-1',
  kind: 'human',
  nickname: '',
  avatar_id: 4,
  name_status: 'default',
  privacy_version: 1,
  privacy_agreed_at: 100,
  created_at: 42,
  last_online_at: 42,
  status: 'active',
  city_id: null,
  city_count: 0,
  levels_rewarded: [],
  guide_connect_done: false,
};

function createStubServices(overrides: Partial<Services> = {}): Services {
  const ops: OpsService = {
    ping: () => ({ serverTime: 42 }),
    getConfigVersion: () => CONFIG_VERSION,
    checkConfigVersion(ver) {
      if (ver !== undefined && ver < CONFIG_VERSION - 1) {
        throw new AppError('CONFIG_OUTDATED', '配置过旧');
      }
    },
    isNewPlayerPaused: () => Promise.resolve(false),
    isInviteEnabled: () => Promise.resolve(true),
    isTutorialEnabled: () => Promise.resolve(true),
    getSyncIntervalSec: () => Promise.resolve(120),
    getRateLimitPerMin: () => Promise.resolve(60),
    getMaintenanceStatus: () => Promise.resolve({ active: false }),
    getMinClientVersion: () => Promise.resolve(null),
    getPauseBorderDeadlinesState: () => Promise.resolve({ active: false, pausedAt: null }),
    isBorderDeadlinesPaused: () => Promise.resolve(false),
    isSettlementEnabled: () => Promise.resolve(true),
    getSettlementCycleSec: () => Promise.resolve(1440),
    isAdEnabled: () => Promise.resolve(true),
    getAdMode: () => Promise.resolve('fallback'),
    isAdFreeGrantEnabled: () => Promise.resolve(true),
    getAdFreeGrantLimits: () =>
      Promise.resolve({
        video_money: 5,
        speed_up_construction: 5,
        reroll_slot: 3,
        double_offline: 2,
        extend_offline: 2,
        double_level_reward: 2,
      }),
    getAdDisabledPurposes: () => Promise.resolve([]),
    getSwitchesSnapshot: vi.fn(),
    setOpsSwitch: vi.fn(),
    getAdminStatus: vi.fn(),
    setBudgetConfig: vi.fn(),
    setFreeEnvConfig: vi.fn(),
    acknowledgeAlerts: vi.fn(),
    retryFailedJob: vi.fn(),
    runManualCostCheck: vi.fn(),
    runDailyCostMonitor: vi.fn(),
    invalidateSwitchCache: () => undefined,
    enqueueJob: vi.fn(),
    enqueueCityEndJob: vi.fn(),
    runTick: vi.fn(),
    createMail: vi.fn(),
    upsertFriendRequestMail: vi.fn(),
    resolveMailById: vi.fn(() => Promise.resolve(false)),
    deleteUnresolvedFriendRequestMailsFrom: vi.fn(() => Promise.resolve(0)),
    listMails: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        items: [],
        pendingCount: 0,
        unreadNoticeCount: 0,
        mailVersion: 1,
      }),
    ),
    markMailsRead: vi.fn(() => Promise.resolve({ serverTime: 42, updatedIds: [], mailVersion: 1 })),
    deleteMailsByPlayerBatch: vi.fn(() => Promise.resolve({ deleted: 0, hasMore: false })),
    deleteExpiredMailsBatch: vi.fn(() => Promise.resolve({ deleted: 0, hasMore: false })),
    deleteNotifyQuotasByPlayer: vi.fn(() => Promise.resolve(0)),
    subscribeNotifications: vi.fn(() =>
      Promise.resolve({ serverTime: 42, quotas: { borderDeadline: 1, bankruptDeadline: 0 } }),
    ),
  };

  const identity: IdentityService = {
    hashOpenid: (openid) => {
      let acc = 0x811c_9dc5;
      for (let i = 0; i < openid.length; i += 1) {
        acc = Math.imul(acc ^ openid.charCodeAt(i), 0x0100_0193) >>> 0;
      }
      return acc.toString(16).padStart(8, '0').repeat(8);
    },
    resolveOrCreatePlayer: () => Promise.resolve({ player: samplePlayer, serverTime: 42 }),
    findPlayerByOpenid: () => Promise.resolve(samplePlayer),
    requireExistingPlayer: () => Promise.resolve(samplePlayer),
    findPlayerById: () => Promise.resolve(samplePlayer),
    findPlayersByIds: () => Promise.resolve([samplePlayer]),
    agreePrivacy: (_openid, version) =>
      Promise.resolve({ privacyVersion: version, agreedAt: 42, serverTime: 42 }),
    completeConnectGuide: vi.fn(() =>
      Promise.resolve({ serverTime: 42, guideConnectDone: true as const }),
    ),
    updateProfile: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        nickname: '新昵称',
        nameStatus: 'approved' as const,
        avatarId: 6,
      }),
    ),
    deleteAccount: vi.fn(() => Promise.resolve({ serverTime: 42, deleted: true as const })),
    checkText: () => Promise.resolve('pass'),
    deleteOpenidMappingsByPlayerId: vi.fn(() => Promise.resolve(0)),
    deletePlayerSocialRecords: vi.fn(() => Promise.resolve()),
    deletePlayerById: vi.fn(() => Promise.resolve()),
    listInactivePlayers: vi.fn(() => Promise.resolve([])),
    listPlayersWithCityId: vi.fn(() => Promise.resolve([])),
    listHumanPlayersOnlineInRange: vi.fn(() => Promise.resolve([])),
    listHumanPlayersWithActiveCity: vi.fn(() => Promise.resolve([])),
    reconcilePlayerCityId: vi.fn(() => Promise.resolve(false)),
  };

  const world: WorldService = {
    ensureInitialCountry: vi.fn(),
    prepareCountry: vi.fn(),
    previewSlot: vi.fn(),
    selectSlot: vi.fn(),
    rerollSlot: vi.fn(),
    finalizeRerollHoldLimit: vi.fn(() => Promise.resolve()),
    releaseSlotOfferHold: vi.fn(() => Promise.resolve()),
    assertClaimableSlotOffer: vi.fn(),
    invalidateSlotOffer: vi.fn(),
    allocateReplacementSlot: vi.fn(),
    runOpenRegionBatch: vi.fn(),
    onCityCreated: vi.fn(),
    onCityEnded: vi.fn(() => Promise.resolve()),
    createInvite: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        code: 'AbCdEf123456',
        targetSlotId: 'c_1_1_2',
        expiresAt: 259_200_042,
        shareTitle: '青川市邀请你来做邻居',
        activeHoldCount: 1,
        maxHoldCount: 3,
        reused: false,
      }),
    ),
    evaluateInviteOnEnter: vi.fn(() =>
      Promise.resolve({ inviteOutcome: { status: 'expired_or_invalid' as const } }),
    ),
    findInvitationByCode: vi.fn(() => Promise.resolve(null)),
    tryConsumeInvitation: vi.fn(() => Promise.resolve(false)),
    ensureAcceptedFriendshipFromInvite: vi.fn(() => Promise.resolve()),
    requestFriend: vi.fn(() =>
      Promise.resolve({ serverTime: 42, friendStatus: 'pending_sent' as const }),
    ),
    respondFriend: vi.fn(() =>
      Promise.resolve({ serverTime: 42, friendStatus: 'accepted' as const, mailVersion: 1 }),
    ),
    listFriends: vi.fn(() => Promise.resolve({ serverTime: 42, friends: [] })),
    getFriendRelation: vi.fn(() => Promise.resolve({ friendStatus: 'none' as const })),
    getFriendRelationsWithTargets: vi.fn(() => Promise.resolve(new Map())),
    getRegionMap: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        region: {
          id: 'c_1_1',
          name: '平原',
          climate: 'temperate' as const,
          countryId: 'c_1',
          countryName: '华夏',
        },
        slots: [],
        crossRegionInviteSlots: [],
        links: [],
        activeHoldCount: 0,
        maxHoldCount: 3,
        friends: [],
      }),
    ),
    getCountryMap: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        country: { id: 'c_1', seq: 1, name: '华夏' },
        regions: [],
        gateways: [],
        riverPaths: [],
        hasCoast: false,
      }),
    ),
    findGatewayBetweenSlots: vi.fn(() => Promise.resolve(null)),
    findSlotById: vi.fn(),
    findSlotsByIds: vi.fn(() => Promise.resolve([])),
    getSlotContext: vi.fn(),
    getSlotContextsByIds: vi.fn(() => Promise.resolve(new Map())),
    getAdjacentSlots: vi.fn(),
    getRegionNeighborSlots: vi.fn(() => Promise.resolve([])),
    listCountries: vi.fn(() => Promise.resolve([])),
    findCountryById: vi.fn(() => Promise.resolve(null)),
    listRegionsByCountry: vi.fn(() => Promise.resolve([])),
    listDueSettlementRegions: vi.fn(() => Promise.resolve([])),
    claimRegionSettlementLease: vi.fn(() => Promise.resolve(false)),
    listSlotsByRegion: vi.fn(() => Promise.resolve([])),
    listSlotsByCountry: vi.fn(() => Promise.resolve([])),
    findRiverNetworkByCountry: vi.fn(() => Promise.resolve(null)),
    listGatewaysByCountry: vi.fn(() => Promise.resolve([])),
    purgePlayerSlotsAndOffers: vi.fn(() => Promise.resolve()),
    deleteExpiredSlotOffers: vi.fn(() => Promise.resolve({ deleted: 0, hasMore: false })),
    deleteExpiredInvitationsBatch: vi.fn(() => Promise.resolve({ deleted: 0, hasMore: false })),
    clearExpiredSlotHolds: vi.fn(() => Promise.resolve({ cleared: 0, hasMore: false })),
    listOccupiedSlotsPaginated: vi.fn(() => Promise.resolve([])),
    reconcileSlotState: vi.fn(() => Promise.resolve({ released: false })),
  };

  const city: CityService = {
    createCity: vi.fn(),
    enterCityBootstrap: () => Promise.resolve({ kind: 'none' }),
    resumeSession: vi.fn(() => Promise.resolve({ serverTime: 42, sessionId: 'sess-1' })),
    syncCity: vi.fn(),
    getCityNeighbors: vi.fn(() => Promise.resolve({ serverTime: 42, neighbors: [] })),
    visitCity: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        mode: 'grey' as const,
        cityId: 'p2_1',
        playerId: 'player-2',
        cityName: '临江城',
        cityNameStatus: 'approved' as const,
        ownerNickname: '临江',
        ownerAvatarId: 2,
        level: 2,
        regionId: 'c_1_1',
        regionName: '平原',
        climate: 'temperate' as const,
        syncSeq: 1,
        terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
        terrainCacheKey: 'c1_v1_c_1_1_2',
        terrainVersion: 1,
        friendStatus: 'none' as const,
        trunkLines: [],
      }),
    ),
    findCityById: vi.fn(() => Promise.resolve(null)),
    listCitiesByRegion: vi.fn(() => Promise.resolve([])),
    listCitiesByPlayerIds: vi.fn(() => Promise.resolve([])),
    listBorderPorts: vi.fn(() =>
      Promise.resolve({ serverTime: 42, portsVersion: 0, runningPort: null, pairs: [] }),
    ),
    checkBorderEdge: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        edge: 'N' as const,
        kind: 'highway' as const,
        pairId: null,
        allowed: false,
        blockReason: 'NO_NEIGHBOR' as const,
        allowedCellRanges: [],
      }),
    ),
    runBorderDeadlinesTick: vi.fn(() =>
      Promise.resolve({ processedDeadlines: 0, resumeCompleted: true }),
    ),
    runCityEnd: vi.fn(() => Promise.resolve(true)),
    runCityEndStep: vi.fn(() => Promise.resolve(true)),
    runCityEndFastPath: vi.fn(() => Promise.resolve()),
    prepareSlotActionForEndingCity: vi.fn(() => Promise.resolve('active' as const)),
    listMyCities: vi.fn(() =>
      Promise.resolve({ serverTime: 42, activeCity: null, historyCities: [] }),
    ),
    renameCity: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        cityId: 'p1_1',
        name: '新城市',
        nameStatus: 'approved' as const,
        nameChangedAt: 42,
        feeCharged: 0,
        money: 1_000_000,
      }),
    ),
    deleteHistoryCity: vi.fn(() =>
      Promise.resolve({ serverTime: 42, cityId: 'p1_1', deleted: true as const }),
    ),
    purgeHistoryCityWithFiles: vi.fn(() => Promise.resolve(true)),
    registerCityVisit: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        cityId: 'p1_1',
        visitFile: 'visit/p1_1/1.bin.gz',
        updated: true,
      }),
    ),
    updateCitySnapshotAvatar: vi.fn(() => Promise.resolve()),
    listCitiesByPlayer: vi.fn(() => Promise.resolve([])),
    listHistoryCitiesByPlayers: vi.fn(() => Promise.resolve([])),
    findCitiesByIds: vi.fn(() => Promise.resolve([])),
    listBorderPairsPaginated: vi.fn(() => Promise.resolve([])),
    reconcileBorderPairCities: vi.fn(() => Promise.resolve(false)),
    loadHourlyNotificationWork: vi.fn(),
    assertCityOwnership: vi.fn(),
    beginCityEnd: vi.fn(() => Promise.resolve(true)),
    markEndedCitiesSeen: vi.fn(() => Promise.resolve()),
    runCityMoveIn: vi.fn(),
    getNeighborCitySummaries: () => Promise.resolve(new Map()),
    findLatestHistoryCityName: () => Promise.resolve(null),
    levelUp: vi.fn(() =>
      Promise.resolve({
        serverTime: 42,
        level: 2,
        xp: 100,
        xpTotal: 100,
        rewardGranted: true,
        rewardMoney: 1_500_000,
        rewardMailId: 'level_reward_player-1_2',
        mailVersion: 1,
      }),
    ),
    bumpPlayerMailVersion: vi.fn(() => Promise.resolve(1)),
    getPlayerMailVersion: vi.fn(() => Promise.resolve(1)),
    listCitySummariesByRegion: vi.fn(() => Promise.resolve([])),
    listBorderPairsByRegion: vi.fn(() => Promise.resolve([])),
    incrementCityTollPending: vi.fn(() => Promise.resolve()),
    countActiveCitiesWithForeignGateway: vi.fn(() => Promise.resolve(0)),
    listSyncAuditsInTimeRange: vi.fn(() => Promise.resolve([])),
    listOnlineRegionIds: vi.fn(() => Promise.resolve([])),
    getCityAdInfo: vi.fn(() => Promise.resolve(null)),
    hasActiveConstruction: vi.fn(() => Promise.resolve(true)),
  };

  const trade: TradeService = {
    grantCredit: vi.fn(),
    listCredits: vi.fn(() => Promise.resolve({ serverTime: 42, credits: [], latestSeq: 0 })),
    createOfflineClaimWithCredit: vi.fn(),
    findOpenOfflineClaim: vi.fn(() => Promise.resolve(null)),
    collectOfflineClaim: vi.fn(() => Promise.resolve({ serverTime: 42, collected: true as const })),
    transferTollToCredit: vi.fn(),
    listVerifiedAdGrants: vi.fn(() => Promise.resolve([])),
    executeConfirmedAdGrants: vi.fn(() => Promise.resolve({ results: [], aborted: false })),
    getConstructionAdSpeedups: vi.fn(() => Promise.resolve({})),
    getFreeGrantRemaining: vi.fn(() => Promise.resolve({})),
    getAdRuntime: vi.fn(() =>
      Promise.resolve({
        adMode: 'fallback' as const,
        freeGrantEnabled: true,
        freeGrantRemaining: {},
        freeGrantLimits: {},
        disabledPurposes: [],
      }),
    ),
    beginAd: vi.fn(),
    verifyAdCallback: vi.fn(),
    completeAd: vi.fn(),
    freeClaimAd: vi.fn(),
    getAdStatus: vi.fn(),
    runStaleVerifiedAdGrantsTick: vi.fn(() => Promise.resolve({ executed: 0 })),
    findRegionResultById: vi.fn(() => Promise.resolve(null)),
    findLatestRegionResult: vi.fn(() => Promise.resolve(null)),
    claimLevelReward: vi.fn(),
    runDueRegionSettlements: vi.fn(() =>
      Promise.resolve({ settledRegions: 0, skippedRegions: 0, copiedRegions: 0 }),
    ),
    runNationalAggregation: vi.fn(() => Promise.resolve({ aggregatedCountries: 0 })),
    runDailyMaintenanceTrade: vi.fn(() =>
      Promise.resolve({ completed: true, updatedCountries: 0, deletedRegionResults: 0 }),
    ),
    deleteRewardsByPlayer: vi.fn(() => Promise.resolve(0)),
    anonymizePlayerGrantsBatch: vi.fn(() =>
      Promise.resolve({ anonymizedAdGrants: 0, anonymizedFreeGrants: 0, hasMore: false }),
    ),
    listOldCreditsBatch: vi.fn(() => Promise.resolve([])),
    deleteCreditsByIds: vi.fn(() => Promise.resolve(0)),
  };

  return { ops, identity, world, city, trade, ...overrides };
}

describe('入口路由与滑窗限流、维护模式', () => {
  it('把 ping 和 enter 路由到对应模块并兼容协议 v5 客户端，响应附带 syncIntervalSec 与 maintenance', async () => {
    const handle = createRouter(createStubServices());

    const currentPing = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    const prevPing = await handle(
      { action: 'ping', protocolVersion: MIN_PROTOCOL_VERSION },
      caller,
    );
    expect(currentPing).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });
    expect(prevPing).toEqual({ ok: true, data: { serverTime: 42 }, requestId: 'request-1' });

    const prevEnter = await handle(
      { action: 'enter', protocolVersion: MIN_PROTOCOL_VERSION },
      caller,
    );
    expect(prevEnter).toMatchObject({
      ok: true,
      requestId: 'request-1',
      data: {
        playerId: 'player-1',
        serverTime: 42,
        requiredPrivacyVersion: REQUIRED_PRIVACY_VERSION,
        state: 'new',
        syncIntervalSec: 120,
        maintenance: { active: false },
      },
    });
  });

  it('缺少 openid 或仅含空白时返回 UNAUTHORIZED', async () => {
    const services = createStubServices();
    const enterSpy = vi.spyOn(services.identity, 'resolveOrCreatePlayer');
    const handle = createRouter(services);

    await expect(
      handle(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        { openid: '', requestId: 'request-2' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-2' });

    await expect(
      handle(
        { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 1 },
        { openid: '   ', requestId: 'request-3' },
      ),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-3' });

    expect(enterSpy).not.toHaveBeenCalled();
  });

  it('协议版本过旧返回 CLIENT_OUTDATED，高于当前版本返回 BAD_REQUEST，配置版本过旧返回 CONFIG_OUTDATED', async () => {
    const handle = createRouter(createStubServices());
    const oldProtocol = MIN_PROTOCOL_VERSION - 1;
    const futureProtocol = PROTOCOL_VERSION + 1;

    await expect(
      handle({ action: 'ping', protocolVersion: oldProtocol }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CLIENT_OUTDATED' });
    await expect(
      handle({ action: 'removed', protocolVersion: oldProtocol }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CLIENT_OUTDATED' });
    await expect(
      handle({ action: 'ping', protocolVersion: futureProtocol }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'BAD_REQUEST' });

    const services = createStubServices();
    services.ops.checkConfigVersion = () => {
      throw new AppError('CONFIG_OUTDATED', '配置过旧');
    };
    const handleCfg = createRouter(services);
    await expect(
      handleCfg({ action: 'enter', protocolVersion: PROTOCOL_VERSION, configVersion: 1 }, caller),
    ).resolves.toMatchObject({ ok: false, code: 'CONFIG_OUTDATED' });
  });

  it('把领域错误映射为对应错误码，并把未知错误收敛为 INTERNAL 且不打印 openid', async () => {
    const services = createStubServices();
    vi.spyOn(services.world, 'previewSlot').mockRejectedValue(
      new AppError('WORLD_PREPARING', '规划中'),
    );
    const handle = createRouter(services);

    await expect(
      handle({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'WORLD_PREPARING', requestId: 'request-1' });

    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(services.identity, 'resolveOrCreatePlayer').mockRejectedValue(
      new Error('数据库连接失败'),
    );

    const response = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(response).toEqual({ ok: false, code: 'INTERNAL', requestId: 'request-1' });
    expect(log).toHaveBeenCalledOnce();
    const logged = String(log.mock.calls[0]?.[0] ?? '');
    expect(logged).toContain('request-1');
    expect(logged).toContain('enter');
    expect(logged).not.toContain(caller.openid);
    log.mockRestore();
  });

  it('实例内存滑窗限流：超限返回 RATE_LIMITED，滑出 60 秒窗口恢复，ping 不限流', async () => {
    let nowMs = 100_000;
    const services = createStubServices();
    services.ops.ping = () => ({ serverTime: nowMs });
    services.ops.getRateLimitPerMin = () => Promise.resolve(3);
    const handle = createRouter(services);

    for (let i = 0; i < 3; i += 1) {
      const ok = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
      expect(ok.ok).toBe(true);
    }
    const limited = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(limited).toEqual({ ok: false, code: 'RATE_LIMITED', requestId: 'request-1' });

    // ping 不受限流影响
    const pingRes = await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(pingRes.ok).toBe(true);

    // 另一玩家不受影响
    const otherPlayer = await handle(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION },
      { openid: 'other-player', requestId: 'req-other' },
    );
    expect(otherPlayer.ok).toBe(true);

    // 超过 60 秒窗口后恢复
    nowMs += 60_001;
    const recovered = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(recovered.ok).toBe(true);
  });

  it('滑窗限流器桶满时先清过期桶再淘汰最旧桶，确保桶数不超过上限', () => {
    const limiter = createSlidingWindowRateLimiter({ windowMs: 60_000, maxBuckets: 3 });
    expect(limiter.checkAndRecord('h1', 10, 1_000)).toBe(true);
    expect(limiter.checkAndRecord('h2', 10, 2_000)).toBe(true);
    expect(limiter.checkAndRecord('h3', 10, 3_000)).toBe(true);
    expect(limiter.size()).toBe(3);

    // 窗口内新桶触发淘汰最旧桶 h1
    expect(limiter.checkAndRecord('h4', 10, 4_000)).toBe(true);
    expect(limiter.size()).toBe(3);

    // 61 秒后清理过期桶
    expect(limiter.checkAndRecord('h5', 10, 70_000)).toBe(true);
    expect(limiter.size()).toBe(1);
  });

  it('维护开启时 ping 与 enter 放行且 enter 带 maintenance，其余写动作返回 MAINTENANCE 与 maintenanceUntil', async () => {
    const services = createStubServices();
    services.ops.getMaintenanceStatus = () => Promise.resolve({ active: true, until: '06:00' });
    const handle = createRouter(services);

    expect(
      await handle({ action: 'ping', protocolVersion: PROTOCOL_VERSION }, caller),
    ).toMatchObject({ ok: true });

    const enterRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(enterRes).toMatchObject({
      ok: true,
      data: { maintenance: { active: true, until: '06:00' } },
    });

    const blockedActions = [
      { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 1 },
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1' },
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1', name: '青川' },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        forceTakeover: true,
      },
      { action: 'credit.list', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1', afterSeq: 0 },
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
      {
        action: 'level.up',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        sessionId: 'sess-1',
      },
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION },
      { action: 'mail.markRead', protocolVersion: PROTOCOL_VERSION, mailIds: ['m1'] },
      { action: 'mail.claimReward', protocolVersion: PROTOCOL_VERSION, mailId: 'm1' },
      { action: 'ad.begin', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
      { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: 'g1' },
      { action: 'ad.freeClaim', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money' },
      { action: 'ad.status', protocolVersion: PROTOCOL_VERSION, adGrantId: 'g1' },
      { action: 'account.completeConnectGuide', protocolVersion: PROTOCOL_VERSION },
      {
        action: 'offline.collect',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        offlineClaimId: 'p1_1_100',
      },
    ];
    for (const req of blockedActions) {
      await expect(handle(req, caller)).resolves.toEqual({
        ok: false,
        code: 'MAINTENANCE',
        requestId: 'request-1',
        maintenanceUntil: '06:00',
      });
    }
  });

  it('credit.list 校验城市归属后转发至 trade.listCredits', async () => {
    const services = createStubServices();
    const ownershipSpy = vi.spyOn(services.city, 'assertCityOwnership');
    const listSpy = vi.spyOn(services.trade, 'listCredits');
    const handle = createRouter(services);

    const res = await handle(
      { action: 'credit.list', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1', afterSeq: 2 },
      caller,
    );
    expect(res).toEqual({
      ok: true,
      requestId: 'request-1',
      data: { serverTime: 42, credits: [], latestSeq: 0 },
    });
    expect(ownershipSpy).toHaveBeenCalledWith(samplePlayer, 'p1_1');
    expect(listSpy).toHaveBeenCalledWith('p1_1', 2);
  });

  it('offline.collect 转发至 trade.collectOfflineClaim 并透传领域错误', async () => {
    const services = createStubServices();
    const collectSpy = vi.spyOn(services.trade, 'collectOfflineClaim');
    const handle = createRouter(services);
    const request = {
      action: 'offline.collect',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      offlineClaimId: 'p1_1_100',
    };

    expect(await handle(request, caller)).toEqual({
      ok: true,
      requestId: 'request-1',
      data: { serverTime: 42, collected: true },
    });
    expect(collectSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      cityId: 'p1_1',
      offlineClaimId: 'p1_1_100',
    });

    collectSpy.mockRejectedValueOnce(new AppError('NOT_FOUND', '离线记录不存在'));
    expect(await handle(request, caller)).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('city.neighbors 校验登录后路由至 city.getCityNeighbors 并透传领域错误', async () => {
    const services = createStubServices();
    const neighborsSpy = vi.spyOn(services.city, 'getCityNeighbors');
    const handle = createRouter(services);

    const res = await handle(
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
      caller,
    );
    expect(res).toEqual({
      ok: true,
      requestId: 'request-1',
      data: { serverTime: 42, neighbors: [] },
    });
    expect(neighborsSpy).toHaveBeenCalledWith(samplePlayer, {
      action: 'city.neighbors',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
    });

    neighborsSpy.mockRejectedValueOnce(new AppError('ACCOUNT_RESTRICTED', '账号状态受限'));
    await expect(
      handle(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'ACCOUNT_RESTRICTED', requestId: 'request-1' });

    neighborsSpy.mockRejectedValueOnce(new AppError('NOT_FOUND', '城市不存在'));
    await expect(
      handle(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'other' },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'NOT_FOUND', requestId: 'request-1' });

    neighborsSpy.mockRejectedValueOnce(new AppError('CITY_ENDED', '城市已结束'));
    await expect(
      handle(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'ended' },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'CITY_ENDED', requestId: 'request-1' });
  });

  it('city.sync 请求超 256 KB 直接拒斥 BAD_REQUEST，回包超 512 KB 自动截断 newCredits 保证不超上限', async () => {
    const services = createStubServices();
    const syncSpy = vi.spyOn(services.city, 'syncCity');
    const handle = createRouter(services);

    // 1. 请求体积超过 MAX_SYNC_REQUEST_BYTES（256 KB） -> 直接返回 BAD_REQUEST 且不进入 syncCity
    const oversizedPayload = {
      action: 'city.sync',
      protocolVersion: PROTOCOL_VERSION,
      padding: 'x'.repeat(MAX_SYNC_REQUEST_BYTES),
    };
    const bigReqRes = await handle(oversizedPayload, caller);
    expect(bigReqRes).toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'request-1' });
    expect(syncSpy).not.toHaveBeenCalled();

    // 2. 回包超过 MAX_SYNC_RESPONSE_BYTES（512 KB） -> 截断 newCredits 使序列化体积 <= 512 KB
    const hugeSourceId = 's'.repeat(10_000);
    const hugeCredits = Array.from({ length: 80 }, (_, idx) => ({
      id: `toll:seq_${String(idx + 1)}`,
      seq: idx + 1,
      source: 'toll' as const,
      sourceId: `${hugeSourceId}_${String(idx + 1)}`,
      amount: 100,
      gameDate: 1,
      createdAt: 42,
    }));
    const oversizedResult: CitySyncResult = {
      serverTime: 42,
      syncSeq: 1,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: 80,
        portsVersion: 0,
        mailVersion: 0,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: hugeCredits,
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 1,
      immediateOpResults: [],
      syncIntervalSec: 120,
    };
    syncSpy.mockResolvedValueOnce(oversizedResult);

    const validSyncReq = {
      action: 'city.sync',
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      batchId: 'batch-cap-resp',
      partIndex: 1,
      partCount: 1,
      sessionId: 'sess-1',
      syncSeq: 0,
      configVersion: CONFIG_VERSION,
      clientSentAt: 42,
      moneyDelta: 0,
      taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
      expenseReported: 0,
      xpDelta: 0,
      creditsApplied: 0,
      changes: {
        zonePatches: [],
        buildingsUpsert: [],
        buildingsRemove: [],
        roadsUpsert: [],
        roadsRemove: [],
        railsUpsert: [],
        railsRemove: [],
        objectsUpsert: [],
        objectsRemove: [],
        constructionsUpsert: [],
        constructionsCancel: { cancelledIds: [], clientCancelledBorderConstructionIds: [] },
        clearedForestTiles: 0,
        opLogCount: 0,
        opLogDigest: '',
      },
      summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
    };

    const cappedRes = await handle(validSyncReq, caller);
    expect(cappedRes.ok).toBe(true);
    if (!cappedRes.ok) return;
    const responseBytes = new TextEncoder().encode(JSON.stringify(cappedRes)).byteLength;
    expect(responseBytes).toBeLessThanOrEqual(MAX_SYNC_RESPONSE_BYTES);
    const data = cappedRes.data as CitySyncResult;
    expect(data.newCredits.length).toBeGreaterThan(0);
    expect(data.newCredits.length).toBeLessThan(hugeCredits.length);
    expect(data.cityInbox.creditSeq).toBe(80);
  });

  it('city.neighbors 回包超 256 KB 自动裁剪各邻 trunkLines 尾部，保证严格不超上限', async () => {
    const services = createStubServices();
    const neighborsSpy = vi.spyOn(services.city, 'getCityNeighbors');
    const handle = createRouter(services);

    // 构造 4 邻各 40 条 × 250 点干线（序列化远超 256 KB）
    const heavyLinePoints = Array.from({ length: 250 }, (_, idx) => ({
      x: idx % 256,
      y: 100 + (idx % 2),
    }));
    const heavyLines = Array.from({ length: 40 }, () => ({
      kind: 'highway' as const,
      points: heavyLinePoints,
    }));
    const oversizedNeighbors: CityNeighborsResult = {
      serverTime: 42,
      neighbors: (['N', 'E', 'S', 'W'] as const).map((edge, idx) => ({
        edge,
        slotId: `c_1_1_${String(idx + 1)}`,
        slotX: idx,
        slotY: 0,
        terrainFileId: `terrain/c1/v1/c_1_1_${String(idx + 1)}.bin.gz`,
        terrainCacheKey: `c1_v1_c_1_1_${String(idx + 1)}`,
        terrainVersion: 1,
        status: 'occupied' as const,
        city: {
          cityId: `p_${String(idx + 1)}_1`,
          name: `邻城${String(idx + 1)}`,
          level: 3,
          avatarId: 2,
          protectedUntil: 0,
          trunkLines: heavyLines,
        },
      })),
    };
    const rawBytes = new TextEncoder().encode(
      JSON.stringify({ ok: true, data: oversizedNeighbors, requestId: caller.requestId }),
    ).byteLength;
    expect(rawBytes).toBeGreaterThan(MAX_NEIGHBORS_RESPONSE_BYTES);
    neighborsSpy.mockResolvedValueOnce(oversizedNeighbors);

    const cappedRes = await handle(
      { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
      caller,
    );
    expect(cappedRes.ok).toBe(true);
    if (!cappedRes.ok) return;

    const finalBytes = new TextEncoder().encode(JSON.stringify(cappedRes)).byteLength;
    expect(finalBytes).toBeLessThanOrEqual(MAX_NEIGHBORS_RESPONSE_BYTES);
    expect(finalBytes).toBeLessThanOrEqual(MAX_SYNC_RESPONSE_BYTES);

    const data = cappedRes.data as CityNeighborsResult;
    const totalKeptLines = data.neighbors.reduce(
      (sum, item) => sum + (item.city?.trunkLines.length ?? 0),
      0,
    );
    expect(totalKeptLines).toBeGreaterThan(0);
    expect(totalKeptLines).toBeLessThan(160);
    // 均衡裁剪尾部：4 邻均有保留头部干线
    for (const item of data.neighbors) {
      expect(item.city?.trunkLines.length).toBeGreaterThan(0);
    }

    // 即使清空全部 trunkLines 后响应体仍超 256 KB，也必须拒绝返回 INTERNAL 而不突破上限
    neighborsSpy.mockResolvedValueOnce({
      serverTime: 42,
      neighbors: [
        {
          edge: 'N',
          slotId: 'c_1_1_1',
          slotX: 0,
          slotY: 0,
          terrainFileId: 't'.repeat(MAX_NEIGHBORS_RESPONSE_BYTES),
          terrainCacheKey: 'c1_v1_c_1_1_1',
          terrainVersion: 1,
          status: 'empty',
        },
      ],
    });
    await expect(
      handle(
        { action: 'city.neighbors', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'INTERNAL', requestId: 'request-1' });
  });

  it('路由 level.up、mail.list、mail.markRead 与 mail.claimReward 到对应服务', async () => {
    const services = createStubServices();
    const resolvedMail = {
      id: 'level_reward_player-1_2',
      category: 'pending' as const,
      kind: 'level_reward' as const,
      payload: { level: 2, money: 1_500_000 },
      createdAt: 10,
      readAt: 42,
      resolvedAt: 42,
      expiresAt: 42 + 30 * 86_400_000,
      rewardClaimed: true,
    };
    const claimCredit = {
      id: 'level_reward:level_reward_player-1_2',
      seq: 2,
      source: 'level_reward' as const,
      sourceId: 'level_reward_player-1_2',
      amount: 1_500_000,
      gameDate: 0,
      createdAt: 42,
    };
    const claimSpy = vi.spyOn(services.trade, 'claimLevelReward').mockResolvedValueOnce({
      serverTime: 42,
      alreadyClaimed: false,
      credit: claimCredit,
      mail: resolvedMail,
      mailVersion: 1,
    });
    const listSpy = vi.spyOn(services.ops, 'listMails');
    const markSpy = vi.spyOn(services.ops, 'markMailsRead').mockResolvedValueOnce({
      serverTime: 42,
      updatedIds: ['m1'],
      mailVersion: 2,
    });
    const handle = createRouter(services);

    const lvlRes = await handle(
      { action: 'level.up', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1', sessionId: 's1' },
      caller,
    );
    expect(lvlRes).toMatchObject({ ok: true, data: { level: 2, rewardGranted: true } });

    const listRes = await handle(
      { action: 'mail.list', protocolVersion: PROTOCOL_VERSION, category: 'pending', limit: 20 },
      caller,
    );
    expect(listRes).toMatchObject({
      ok: true,
      data: { serverTime: 42, items: [], pendingCount: 0, unreadNoticeCount: 0, mailVersion: 1 },
    });
    expect(listSpy).toHaveBeenCalledWith(samplePlayer, { category: 'pending', limit: 20 });

    const markRes = await handle(
      { action: 'mail.markRead', protocolVersion: PROTOCOL_VERSION, mailIds: ['m1'] },
      caller,
    );
    expect(markRes).toMatchObject({
      ok: true,
      data: { serverTime: 42, updatedIds: ['m1'], mailVersion: 2 },
    });
    expect(markSpy).toHaveBeenCalledWith(samplePlayer, ['m1']);

    const claimRes = await handle(
      {
        action: 'mail.claimReward',
        protocolVersion: PROTOCOL_VERSION,
        mailId: 'level_reward_player-1_2',
      },
      caller,
    );
    expect(claimRes).toMatchObject({
      ok: true,
      data: {
        serverTime: 42,
        alreadyClaimed: false,
        credit: claimCredit,
        mail: resolvedMail,
        mailVersion: 1,
      },
    });
    expect(claimSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      mailId: 'level_reward_player-1_2',
    });
  });

  it('路由 border.list、border.checkEdge 与 notify.subscribe 并正确传参鉴权', async () => {
    const services = createStubServices();
    const listBorderSpy = vi.spyOn(services.city, 'listBorderPorts').mockResolvedValueOnce({
      serverTime: 42,
      portsVersion: 3,
      runningPort: null,
      pairs: [],
    });
    const checkEdgeSpy = vi.spyOn(services.city, 'checkBorderEdge').mockResolvedValueOnce({
      serverTime: 42,
      edge: 'E',
      kind: 'highway',
      pairId: 'c_1_1_1_c_1_1_2',
      allowed: true,
      allowedCellRanges: [{ start: 20, end: 80 }],
    });
    const subSpy = vi.spyOn(services.ops, 'subscribeNotifications').mockResolvedValueOnce({
      serverTime: 42,
      quotas: { borderDeadline: 2, bankruptDeadline: 1 },
    });
    const handle = createRouter(services);

    const listReq = {
      action: 'border.list' as const,
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
    };
    const listRes = await handle(listReq, caller);
    expect(listRes).toMatchObject({ ok: true, data: { portsVersion: 3, pairs: [] } });
    expect(listBorderSpy).toHaveBeenCalledWith(samplePlayer, listReq);

    const checkReq = {
      action: 'border.checkEdge' as const,
      protocolVersion: PROTOCOL_VERSION,
      cityId: 'p1_1',
      edge: 'E' as const,
      kind: 'highway' as const,
    };
    const checkRes = await handle(checkReq, caller);
    expect(checkRes).toMatchObject({ ok: true, data: { allowed: true } });
    expect(checkEdgeSpy).toHaveBeenCalledWith(samplePlayer, checkReq);

    const subRes = await handle(
      {
        action: 'notify.subscribe',
        protocolVersion: PROTOCOL_VERSION,
        acceptedTemplates: ['border_deadline', 'bankrupt_deadline'],
      },
      caller,
    );
    expect(subRes).toMatchObject({
      ok: true,
      data: { quotas: { borderDeadline: 2, bankruptDeadline: 1 } },
    });
    expect(subSpy).toHaveBeenCalledWith(
      samplePlayer,
      ['border_deadline', 'bankrupt_deadline'],
      caller.openid,
    );
  });

  it('路由 ad.begin / ad.complete / ad.freeClaim / ad.status 到 trade 服务，并为 enter / slot.preview / slot.select / city.sync 附带 adRuntime', async () => {
    const services = createStubServices();
    const sampleAdRuntime = {
      adMode: 'fallback' as const,
      freeGrantEnabled: true,
      freeGrantRemaining: { video_money: 4, reroll_slot: 3 },
      freeGrantLimits: { video_money: 5, reroll_slot: 3 },
      videoMoneyAmount: 240_000,
      disabledPurposes: [],
    };
    const adRuntimeSpy = vi
      .spyOn(services.trade, 'getAdRuntime')
      .mockResolvedValue(sampleAdRuntime);
    const beginSpy = vi.spyOn(services.trade, 'beginAd').mockResolvedValueOnce({
      serverTime: 42,
      adGrantId: 'grant-1',
      purpose: 'video_money',
      targetId: 'p1_1',
      adMode: 'fallback',
      videoMoneyAmount: 240_000,
      freeGrantRemaining: { video_money: 4 },
    });
    const completeSpy = vi.spyOn(services.trade, 'completeAd').mockResolvedValueOnce({
      serverTime: 42,
      status: 'executed',
      adGrantId: 'grant-1',
      purpose: 'video_money',
      targetId: 'p1_1',
      adRuntime: sampleAdRuntime,
    });
    const freeClaimSpy = vi.spyOn(services.trade, 'freeClaimAd').mockResolvedValueOnce({
      serverTime: 42,
      freeGrantId: 'fg-1',
      purpose: 'speed_up_construction',
      targetId: '600',
      speedupSec: 1800,
      adRuntime: sampleAdRuntime,
    });
    const statusSpy = vi.spyOn(services.trade, 'getAdStatus').mockResolvedValueOnce({
      serverTime: 42,
      status: 'pending',
      adGrantId: 'grant-1',
      purpose: 'video_money',
      targetId: 'p1_1',
      adRuntime: sampleAdRuntime,
    });
    const handle = createRouter(services);

    const beginRes = await handle(
      {
        action: 'ad.begin',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'video_money',
        cityId: 'p1_1',
        targetId: 'p1_1',
      },
      caller,
    );
    expect(beginRes).toMatchObject({ ok: true, data: { adGrantId: 'grant-1' } });
    expect(beginSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      purpose: 'video_money',
      cityId: 'p1_1',
      targetId: 'p1_1',
    });

    const completeRes = await handle(
      { action: 'ad.complete', protocolVersion: PROTOCOL_VERSION, adGrantId: 'grant-1' },
      caller,
    );
    expect(completeRes).toMatchObject({ ok: true, data: { status: 'executed' } });
    expect(completeSpy).toHaveBeenCalledWith({ player: samplePlayer, adGrantId: 'grant-1' });

    const freeRes = await handle(
      {
        action: 'ad.freeClaim',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'speed_up_construction',
        cityId: 'p1_1',
        targetId: '600',
      },
      caller,
    );
    expect(freeRes).toMatchObject({ ok: true, data: { freeGrantId: 'fg-1', speedupSec: 1800 } });
    expect(freeClaimSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      purpose: 'speed_up_construction',
      cityId: 'p1_1',
      targetId: '600',
    });

    const statusRes = await handle(
      { action: 'ad.status', protocolVersion: PROTOCOL_VERSION, adGrantId: 'grant-1' },
      caller,
    );
    expect(statusRes).toMatchObject({ ok: true, data: { status: 'pending' } });
    expect(statusSpy).toHaveBeenCalledWith({ player: samplePlayer, adGrantId: 'grant-1' });

    // enter (active_city) 携带 cityId / verifiedTaxByClass / verifiedHoursMilli / level 调用 getAdRuntime
    const tax = { residential: 1000, commercial: 2000, industrial: 500, agricultural: 200 };
    vi.spyOn(services.city, 'enterCityBootstrap').mockResolvedValueOnce({
      kind: 'active_city',
      sessionId: 'sess-enter',
      verifiedTaxByClass: tax,
      verifiedHoursMilli: 10_000,
      city: {
        cityId: 'p1_1',
        slotId: 'c_1_1_1',
        regionId: 'c_1_1',
        regionName: '平原',
        countryId: 'c_1',
        countryName: '青原国',
        climate: 'temperate',
        name: '青川',
        nameStatus: 'approved',
        level: 3,
        xp: 0,
        money: 0,
        creditsApplied: 0,
        pendingCredits: [],
        protectedUntil: 0,
        createdAt: 1,
        clockOrigin: 1,
        syncSeq: 0,
        terrainFileId: 't1',
        terrainCacheKey: 'k1',
        terrainVersion: 1,
        slotX: 0,
        slotY: 0,
      },
    });
    const enterRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(enterRes).toMatchObject({
      ok: true,
      data: { state: 'active_city', adRuntime: sampleAdRuntime },
    });
    expect(adRuntimeSpy).toHaveBeenCalledWith({
      playerId: samplePlayer.id,
      cityId: 'p1_1',
      verifiedTaxByClass: tax,
      verifiedHoursMilli: 10_000,
      level: 3,
    });

    // slot.preview 与 slot.select 附带 adRuntime
    const mockPreview = {
      serverTime: 42,
      previousSlotTaken: false,
      previousCityName: null,
      current: {
        offerId: 'off-1',
        slotId: 'c_1_1_1',
        regionId: 'c_1_1',
        regionName: '平原',
        countryId: 'c_1',
        countryName: '青原国',
        slotX: 0,
        slotY: 0,
        climate: 'temperate' as const,
        flags: { coastal: false, gateway: false, confluence: false, inland: true },
        hasMountain: false,
        hasForest: false,
        hasNavigableRiver: false,
        terrainScore: 500,
        terrainFileId: 't1',
        terrainCacheKey: 'k1',
        terrainVersion: 1,
        heldUntil: 1000,
        legacyStubs: [],
      },
      recentOffers: [],
      regionMini: {
        regionId: 'c_1_1',
        regionName: '平原',
        countryName: '青原国',
        climate: 'temperate' as const,
        currentX: 0,
        currentY: 0,
        cells: [],
      },
    };
    vi.spyOn(services.world, 'previewSlot').mockResolvedValueOnce(mockPreview);
    vi.spyOn(services.world, 'selectSlot').mockResolvedValueOnce(mockPreview);

    const previewRes = await handle(
      { action: 'slot.preview', protocolVersion: PROTOCOL_VERSION },
      caller,
    );
    expect(previewRes).toMatchObject({ ok: true, data: { adRuntime: sampleAdRuntime } });

    const selectRes = await handle(
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1' },
      caller,
    );
    expect(selectRes).toMatchObject({ ok: true, data: { adRuntime: sampleAdRuntime } });
  });

  it('enter 返回 playerNameStatus/playerCityCount，路由 city.list/deleteHistory/registerVisit，且 slot.preview 对 ending 城推进或报 WORLD_PREPARING', async () => {
    const services = createStubServices();
    const listSpy = vi.spyOn(services.city, 'listMyCities');
    const delSpy = vi.spyOn(services.city, 'deleteHistoryCity');
    const visitSpy = vi.spyOn(services.city, 'registerCityVisit');
    const handle = createRouter(services);

    const enterRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(enterRes).toMatchObject({
      ok: true,
      data: { playerNameStatus: 'default', playerCityCount: 0 },
    });

    expect(
      await handle({ action: 'city.list', protocolVersion: PROTOCOL_VERSION }, caller),
    ).toMatchObject({ ok: true, data: { activeCity: null, historyCities: [] } });
    expect(listSpy).toHaveBeenCalledWith(samplePlayer);

    expect(
      await handle(
        { action: 'city.deleteHistory', protocolVersion: PROTOCOL_VERSION, cityId: 'p1_1' },
        caller,
      ),
    ).toMatchObject({ ok: true, data: { cityId: 'p1_1', deleted: true } });
    expect(delSpy).toHaveBeenCalledWith(samplePlayer, 'p1_1');

    expect(
      await handle(
        {
          action: 'city.registerVisit',
          protocolVersion: PROTOCOL_VERSION,
          cityId: 'p1_1',
          visitFile: 'visit/p1_1/2.bin.gz',
          syncSeq: 2,
        },
        caller,
      ),
    ).toMatchObject({ ok: true, data: { cityId: 'p1_1', updated: true } });
    expect(visitSpy).toHaveBeenCalledWith(samplePlayer, {
      cityId: 'p1_1',
      visitFile: 'visit/p1_1/2.bin.gz',
      syncSeq: 2,
    });

    // player.city_id 仍指向 ending 城市且推进后仍未清空 -> 返回 WORLD_PREPARING
    const endingPlayer: PlayerDoc = { ...samplePlayer, city_id: 'p1_1' };
    vi.spyOn(services.identity, 'requireExistingPlayer').mockResolvedValueOnce(endingPlayer);
    vi.spyOn(services.city, 'prepareSlotActionForEndingCity').mockResolvedValueOnce('still_ending');
    vi.spyOn(services.identity, 'findPlayerById').mockResolvedValueOnce(endingPlayer);
    expect(
      await handle({ action: 'slot.preview', protocolVersion: PROTOCOL_VERSION }, caller),
    ).toEqual({ ok: false, code: 'WORLD_PREPARING', requestId: 'request-1' });
  });

  it('路由 city.rename、account.updateProfile 与 account.delete 到对应服务', async () => {
    const services = createStubServices();
    const renameSpy = vi.spyOn(services.city, 'renameCity');
    const profileSpy = vi.spyOn(services.identity, 'updateProfile');
    const deleteSpy = vi.spyOn(services.identity, 'deleteAccount');
    const handle = createRouter(services);

    expect(
      await handle(
        {
          action: 'city.rename',
          protocolVersion: PROTOCOL_VERSION,
          cityId: 'p1_1',
          name: '新城市',
        },
        caller,
      ),
    ).toMatchObject({ ok: true, data: { cityId: 'p1_1', name: '新城市', feeCharged: 0 } });
    expect(renameSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      openid: caller.openid,
      cityId: 'p1_1',
      name: '新城市',
    });

    expect(
      await handle(
        {
          action: 'account.updateProfile',
          protocolVersion: PROTOCOL_VERSION,
          nickname: '新昵称',
          avatarId: 6,
        },
        caller,
      ),
    ).toMatchObject({ ok: true, data: { nickname: '新昵称', avatarId: 6 } });
    expect(profileSpy).toHaveBeenCalledWith({
      player: samplePlayer,
      openid: caller.openid,
      nickname: '新昵称',
      avatarId: 6,
    });

    expect(
      await handle(
        { action: 'account.delete', protocolVersion: PROTOCOL_VERSION, confirm: true },
        caller,
      ),
    ).toMatchObject({ ok: true, data: { deleted: true } });
    expect(deleteSpy).toHaveBeenCalledWith(caller.openid);
  });

  it('v13 协议兼容：enter / session.resume / city.create 自动将 violated 降级为 default 并掩码城市名，v14 原样保留', async () => {
    const violatedPlayer: PlayerDoc = {
      ...samplePlayer,
      avatar_id: 5,
      nickname: '违规昵称',
      name_status: 'violated',
      city_id: 'player-1_1',
    };
    const violatedCityBootstrap: ActiveCityBootstrap = {
      cityId: 'player-1_1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '北区',
      countryId: 'c_1',
      countryName: '华夏',
      climate: 'temperate',
      name: '违规城名',
      nameStatus: 'violated',
      level: 1,
      xp: 0,
      money: 100_000,
      creditsApplied: 1,
      pendingCredits: [],
      protectedUntil: 1_000,
      createdAt: 42,
      clockOrigin: 0,
      syncSeq: 0,
      terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    };

    const services = createStubServices();
    services.identity.resolveOrCreatePlayer = () =>
      Promise.resolve({ player: violatedPlayer, serverTime: 42 });
    services.identity.requireExistingPlayer = () => Promise.resolve(violatedPlayer);
    services.city.enterCityBootstrap = () =>
      Promise.resolve({
        kind: 'active_city',
        sessionId: 'sess-v14',
        city: violatedCityBootstrap,
      });
    services.city.resumeSession = () =>
      Promise.resolve({
        serverTime: 42,
        sessionId: 'sess-v14',
        city: violatedCityBootstrap,
        playerNameStatus: 'violated',
      });
    services.city.createCity = () =>
      Promise.resolve({
        serverTime: 42,
        sessionId: 'sess-v14',
        alreadyCreated: true,
        usedDefaultName: false,
        city: violatedCityBootstrap,
      });
    const handle = createRouter(services);

    // 低于 MIN_PROTOCOL_VERSION 的客户端直接返回 CLIENT_OUTDATED
    const enterOutdated = await handle(
      { action: 'enter', protocolVersion: MIN_PROTOCOL_VERSION - 1 },
      caller,
    );
    expect(enterOutdated).toEqual({
      ok: false,
      code: 'CLIENT_OUTDATED',
      requestId: caller.requestId,
    });

    // 兼容窗口内（MIN_PROTOCOL_VERSION / PROTOCOL_VERSION）客户端：完整保留 violated 状态
    for (const protocolVersion of [MIN_PROTOCOL_VERSION, PROTOCOL_VERSION] as const) {
      const enterRes = await handle({ action: 'enter', protocolVersion }, caller);
      expect(enterRes).toMatchObject({
        ok: true,
        data: {
          playerNameStatus: 'violated',
          city: { name: '违规城名', nameStatus: 'violated' },
        },
      });
      const resumeRes = await handle(
        { action: 'session.resume', protocolVersion, cityId: 'player-1_1', forceTakeover: true },
        caller,
      );
      expect(resumeRes).toMatchObject({
        ok: true,
        data: {
          playerNameStatus: 'violated',
          city: { name: '违规城名', nameStatus: 'violated' },
        },
      });
      const createRes = await handle(
        { action: 'city.create', protocolVersion, slotId: 'c_1_1_1', name: '青川' },
        caller,
      );
      expect(createRes).toMatchObject({
        ok: true,
        data: {
          city: { name: '违规城名', nameStatus: 'violated' },
        },
      });
    }
  });

  it('city.list 回包超 256 KB 自动截断尾部较旧历史城，清空后仍超限时返回 INTERNAL', async () => {
    const services = createStubServices();
    const listSpy = vi.spyOn(services.city, 'listMyCities');
    const handle = createRouter(services);

    const longVisit = `cloud://env.bucket/visit/p1_1/${'9'.repeat(2_000)}.bin.gz`;
    const oversizedList: CityListResult = {
      serverTime: 42,
      activeCity: null,
      historyCities: Array.from({ length: 180 }, (_, idx) => ({
        cityId: `h_${String(idx)}`,
        name: `历史城${String(idx)}`,
        nameStatus: 'approved' as const,
        nameChangedAt: null,
        level: 3,
        population: 500 + idx,
        regionName: '平原',
        climate: 'temperate' as const,
        terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
        terrainCacheKey: 'c1_v1_c_1_1_1',
        terrainVersion: 1,
        visitFile: longVisit,
        endedAt: 100_000 - idx,
        endReason: 'player_ended' as const,
      })),
    };
    const rawBytes = new TextEncoder().encode(
      JSON.stringify({ ok: true, data: oversizedList, requestId: caller.requestId }),
    ).byteLength;
    expect(rawBytes).toBeGreaterThan(MAX_CITY_LIST_RESPONSE_BYTES);
    listSpy.mockResolvedValueOnce(oversizedList);

    const cappedRes = await handle(
      { action: 'city.list', protocolVersion: PROTOCOL_VERSION },
      caller,
    );
    expect(cappedRes.ok).toBe(true);
    if (!cappedRes.ok) return;
    const finalBytes = new TextEncoder().encode(JSON.stringify(cappedRes)).byteLength;
    expect(finalBytes).toBeLessThanOrEqual(MAX_CITY_LIST_RESPONSE_BYTES);
    const data = cappedRes.data as CityListResult;
    expect(data.historyCities.length).toBeGreaterThan(0);
    expect(data.historyCities.length).toBeLessThan(oversizedList.historyCities.length);
    expect(data.historyCities[0]?.cityId).toBe('h_0');

    // 清空 historyCities 后 activeCity 本身仍超上限 -> 返回 INTERNAL
    listSpy.mockResolvedValueOnce({
      serverTime: 42,
      activeCity: {
        cityId: 'p1_1',
        name: 'A',
        nameStatus: 'approved',
        nameChangedAt: null,
        level: 1,
        population: 0,
        regionName: '平原',
        climate: 'temperate',
        terrainFileId: 't'.repeat(MAX_CITY_LIST_RESPONSE_BYTES),
        terrainCacheKey: 'k1',
        terrainVersion: 1,
      },
      historyCities: [],
    });
    await expect(
      handle({ action: 'city.list', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'INTERNAL', requestId: 'request-1' });
  });

  it('路由全部 7 个社交/地图/参观动作，并透传 enter 与 city.create 的 inviteCode', async () => {
    const services = createStubServices();
    const handle = createRouter(services);

    const inviteSpy = vi.spyOn(services.world, 'createInvite');
    const regionSpy = vi.spyOn(services.world, 'getRegionMap');
    const countrySpy = vi.spyOn(services.world, 'getCountryMap');
    const reqFriendSpy = vi.spyOn(services.world, 'requestFriend');
    const respFriendSpy = vi.spyOn(services.world, 'respondFriend');
    const listFriendSpy = vi.spyOn(services.world, 'listFriends');
    const visitSpy = vi.spyOn(services.city, 'visitCity');
    const enterInviteSpy = vi.spyOn(services.world, 'evaluateInviteOnEnter');
    const createCitySpy = vi.spyOn(services.city, 'createCity');

    expect(
      (
        await handle(
          { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: 'InvCode12345' },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(enterInviteSpy).toHaveBeenCalledWith(samplePlayer, 'InvCode12345', {
      newPlayerPaused: false,
    });

    expect(
      (
        await handle(
          {
            action: 'city.create',
            protocolVersion: PROTOCOL_VERSION,
            slotId: 'c_1_1_2',
            name: '受邀城',
            inviteCode: 'InvCode12345',
          },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(createCitySpy).toHaveBeenCalledWith({
      player: samplePlayer,
      openid: caller.openid,
      slotId: 'c_1_1_2',
      name: '受邀城',
      inviteCode: 'InvCode12345',
    });

    expect(
      (
        await handle(
          { action: 'world.regionMap', protocolVersion: PROTOCOL_VERSION, regionId: 'c_1_1' },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(regionSpy).toHaveBeenCalledWith(samplePlayer, { regionId: 'c_1_1' });

    expect(
      (await handle({ action: 'world.countryMap', protocolVersion: PROTOCOL_VERSION }, caller)).ok,
    ).toBe(true);
    expect(countrySpy).toHaveBeenCalledWith(samplePlayer);

    expect(
      (
        await handle(
          { action: 'invite.create', protocolVersion: PROTOCOL_VERSION, targetSlotId: 'c_1_1_2' },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(inviteSpy).toHaveBeenCalledWith(samplePlayer, { targetSlotId: 'c_1_1_2' });

    expect(
      (
        await handle(
          {
            action: 'friend.request',
            protocolVersion: PROTOCOL_VERSION,
            targetPlayerId: 'player-2',
          },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(reqFriendSpy).toHaveBeenCalledWith(samplePlayer, 'player-2');

    expect(
      (
        await handle(
          {
            action: 'friend.respond',
            protocolVersion: PROTOCOL_VERSION,
            requesterPlayerId: 'player-2',
            accept: true,
            mailId: 'friend_req_player-2_player-1',
          },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(respFriendSpy).toHaveBeenCalledWith(samplePlayer, {
      requesterPlayerId: 'player-2',
      accept: true,
    });

    expect(
      (await handle({ action: 'friend.list', protocolVersion: PROTOCOL_VERSION }, caller)).ok,
    ).toBe(true);
    expect(listFriendSpy).toHaveBeenCalledWith(samplePlayer);

    expect(
      (
        await handle(
          {
            action: 'city.visit',
            protocolVersion: PROTOCOL_VERSION,
            cityId: 'p2_1',
            mode: 'grey',
          },
          caller,
        )
      ).ok,
    ).toBe(true);
    expect(visitSpy).toHaveBeenCalledWith(samplePlayer, { cityId: 'p2_1', mode: 'grey' });

    // 验证新增领域错误码透传
    inviteSpy.mockRejectedValueOnce(new AppError('HOLD_LIMIT_REACHED', '留位已满'));
    await expect(
      handle({ action: 'invite.create', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'HOLD_LIMIT_REACHED', requestId: 'request-1' });

    visitSpy.mockRejectedValueOnce(new AppError('FORBIDDEN', '无权参观'));
    await expect(
      handle(
        { action: 'city.visit', protocolVersion: PROTOCOL_VERSION, cityId: 'p2_1', mode: 'full' },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'FORBIDDEN', requestId: 'request-1' });
  });

  it('enter 携带 hotInviteOnly=true 且已有在用城时跳过 enterCityBootstrap，不旋转 session_id 并返回合法 EnterResult', async () => {
    const activePlayer = { ...samplePlayer, city_id: 'p1_1', city_count: 1 };
    const services = createStubServices();
    vi.spyOn(services.identity, 'resolveOrCreatePlayer').mockResolvedValue({
      player: activePlayer,
      serverTime: 42,
    });
    vi.spyOn(services.world, 'evaluateInviteOnEnter').mockResolvedValue({
      inviteOutcome: {
        status: 'friend_requested' as const,
        inviterPlayerId: 'player-2',
        inviterDisplayName: '星澜港',
        inviterAvatarId: 3,
        inviteCode: 'HotCode12345',
      },
    });
    const bootstrapSpy = vi.spyOn(services.city, 'enterCityBootstrap');
    const handle = createRouter(services);

    const res = await handle(
      {
        action: 'enter',
        protocolVersion: PROTOCOL_VERSION,
        inviteCode: 'HotCode12345',
        hotInviteOnly: true,
      },
      caller,
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const parsed = enterResultSchema.parse(res.data);
    expect(parsed.state).toBe('active_city');
    expect(parsed.sessionId).toBeUndefined();
    expect(parsed.city).toBeUndefined();
    expect(parsed.inviteOutcome?.status).toBe('friend_requested');
    expect(bootstrapSpy).not.toHaveBeenCalled();

    // 无在用城时仍走常规引导流程
    const newServices = createStubServices();
    const newBootstrapSpy = vi.spyOn(newServices.city, 'enterCityBootstrap');
    const newHandle = createRouter(newServices);
    const newRes = await newHandle(
      {
        action: 'enter',
        protocolVersion: PROTOCOL_VERSION,
        inviteCode: 'HotCode12345',
        hotInviteOnly: true,
      },
      caller,
    );
    expect(newRes.ok).toBe(true);
    expect(newBootstrapSpy).toHaveBeenCalledTimes(1);
  });

  it('account.completeConnectGuide 仅使用调用上下文 openid，透传领域错误并拒绝多余字段', async () => {
    const services = createStubServices();
    const completeSpy = vi.spyOn(services.identity, 'completeConnectGuide');
    const handle = createRouter(services);

    const okRes = await handle(
      { action: 'account.completeConnectGuide', protocolVersion: PROTOCOL_VERSION },
      caller,
    );
    expect(okRes.ok).toBe(true);
    if (!okRes.ok) return;
    expect(accountCompleteConnectGuideResultSchema.parse(okRes.data)).toEqual({
      serverTime: 42,
      guideConnectDone: true,
    });
    expect(completeSpy).toHaveBeenCalledWith(caller.openid);

    // 严格 schema 拒绝客户端伪造 playerId 等额外字段
    await expect(
      handle(
        {
          action: 'account.completeConnectGuide',
          protocolVersion: PROTOCOL_VERSION,
          playerId: 'other-player',
        },
        caller,
      ),
    ).resolves.toEqual({ ok: false, code: 'BAD_REQUEST', requestId: 'request-1' });

    completeSpy.mockRejectedValueOnce(new AppError('UNAUTHORIZED', '玩家尚未进入游戏'));
    await expect(
      handle({ action: 'account.completeConnectGuide', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'UNAUTHORIZED', requestId: 'request-1' });

    completeSpy.mockRejectedValueOnce(new AppError('ACCOUNT_RESTRICTED', '账号状态受限'));
    await expect(
      handle({ action: 'account.completeConnectGuide', protocolVersion: PROTOCOL_VERSION }, caller),
    ).resolves.toEqual({ ok: false, code: 'ACCOUNT_RESTRICTED', requestId: 'request-1' });
  });

  it('enter 全状态分支与 session.resume 均返回 guideConnectDone 与 tutorialEnabled', async () => {
    const activeCityStub: ActiveCityBootstrap = {
      cityId: 'p1_1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '平原',
      countryId: 'c_1',
      countryName: '华夏',
      climate: 'temperate',
      name: '青川市',
      nameStatus: 'approved',
      level: 1,
      xp: 0,
      money: 3_500_000,
      creditsApplied: 0,
      pendingCredits: [],
      protectedUntil: 1_000,
      createdAt: 42,
      clockOrigin: 42,
      syncSeq: 0,
      terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c1_v1_c_1_1_1',
      terrainVersion: 1,
      slotX: 0,
      slotY: 0,
    };

    const states = [
      {
        name: 'new',
        player: { ...samplePlayer, guide_connect_done: false },
        tutorialEnabled: true,
        bootstrap: { kind: 'none' as const },
        expectedState: 'new' as const,
      },
      {
        name: 'active_city',
        player: { ...samplePlayer, city_id: 'p1_1', city_count: 1, guide_connect_done: true },
        tutorialEnabled: false,
        bootstrap: {
          kind: 'active_city' as const,
          sessionId: 'sess-1',
          city: activeCityStub,
          verifiedTaxByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
          verifiedHoursMilli: 0,
        },
        expectedState: 'active_city' as const,
      },
      {
        name: 'city_ended',
        player: { ...samplePlayer, guide_connect_done: true },
        tutorialEnabled: true,
        bootstrap: {
          kind: 'city_ended' as const,
          endedCity: { cityId: 'p1_1', name: '旧城', endReason: 'bankrupt', endedAt: 40 },
        },
        expectedState: 'city_ended' as const,
      },
      {
        name: 'account_restricted',
        player: { ...samplePlayer, status: 'restricted' as const, guide_connect_done: false },
        tutorialEnabled: false,
        bootstrap: { kind: 'none' as const },
        expectedState: 'account_restricted' as const,
      },
    ];

    for (const item of states) {
      const services = createStubServices();
      vi.spyOn(services.identity, 'resolveOrCreatePlayer').mockResolvedValue({
        player: item.player,
        serverTime: 42,
      });
      vi.spyOn(services.ops, 'isTutorialEnabled').mockResolvedValue(item.tutorialEnabled);
      vi.spyOn(services.city, 'enterCityBootstrap').mockResolvedValue(item.bootstrap);
      const handle = createRouter(services);

      const enterRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
      expect(enterRes.ok).toBe(true);
      if (!enterRes.ok) return;
      const parsed = enterResultSchema.parse(enterRes.data);
      expect(parsed.state).toBe(item.expectedState);
      expect(parsed.guideConnectDone).toBe(item.player.guide_connect_done);
      expect(parsed.tutorialEnabled).toBe(item.tutorialEnabled);
    }

    const resumeServices = createStubServices();
    vi.spyOn(resumeServices.identity, 'requireExistingPlayer').mockResolvedValue({
      ...samplePlayer,
      guide_connect_done: true,
    });
    vi.spyOn(resumeServices.ops, 'isTutorialEnabled').mockResolvedValue(false);
    const resumeHandle = createRouter(resumeServices);
    const resumeRes = await resumeHandle(
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p1_1',
        sessionId: 'sess-1',
        forceTakeover: false,
      },
      caller,
    );
    expect(resumeRes.ok).toBe(true);
    if (!resumeRes.ok) return;
    const resumed = sessionResumeResultSchema.parse(resumeRes.data);
    expect(resumed.guideConnectDone).toBe(true);
    expect(resumed.tutorialEnabled).toBe(false);
  });

  it('invite_enabled=false 时 invite.create 返回 INVITE_DISABLED，enter(inviteCode) 放行且省略邀请结果', async () => {
    const services = createStubServices();
    vi.spyOn(services.ops, 'isInviteEnabled').mockResolvedValue(false);
    const createInviteSpy = vi.spyOn(services.world, 'createInvite');
    const evalInviteSpy = vi.spyOn(services.world, 'evaluateInviteOnEnter');
    const handle = createRouter(services);

    const inviteRes = await handle(
      { action: 'invite.create', protocolVersion: PROTOCOL_VERSION },
      caller,
    );
    expect(inviteRes).toEqual({
      ok: false,
      code: 'INVITE_DISABLED',
      requestId: 'request-1',
    });
    expect(createInviteSpy).not.toHaveBeenCalled();

    const enterRes = await handle(
      { action: 'enter', protocolVersion: PROTOCOL_VERSION, inviteCode: 'AbCdEf123456' },
      caller,
    );
    expect(enterRes.ok).toBe(true);
    if (!enterRes.ok) return;
    const enterData = enterResultSchema.parse(enterRes.data);
    expect(enterData.state).toBe('new');
    expect(enterData.inviteOutcome).toBeUndefined();
    expect(enterData.invitedSlot).toBeUndefined();
    expect(evalInviteSpy).not.toHaveBeenCalled();
  });

  it('min_client_version 覆写生效时拒绝低于覆写版本的客户端，允许当前版本', async () => {
    const services = createStubServices();
    vi.spyOn(services.ops, 'getMinClientVersion').mockResolvedValue(PROTOCOL_VERSION);
    const handle = createRouter(services);

    const outdated = await handle(
      { action: 'enter', protocolVersion: MIN_PROTOCOL_VERSION },
      caller,
    );
    expect(outdated).toEqual({
      ok: false,
      code: 'CLIENT_OUTDATED',
      requestId: 'request-1',
    });

    const current = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
    expect(current).toMatchObject({
      ok: true,
      requestId: 'request-1',
    });
  });

  it('玩家调用 ops.* 管理动作返回 FORBIDDEN，无 openid 调用 ops.* 返回 UNAUTHORIZED', async () => {
    const handle = createRouter(createStubServices());

    const playerCall = await handle(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      caller,
    );
    expect(playerCall).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      requestId: 'request-1',
    });

    const anonCall = await handle(
      { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
      { openid: '', requestId: 'request-anon' },
    );
    expect(anonCall).toEqual({
      ok: false,
      code: 'UNAUTHORIZED',
      requestId: 'request-anon',
    });
  });

  it('每个请求输出一条结构化 rpc_request 日志：携带 openidHash、durationMs 且绝不包含原始 openid', async () => {
    const services = createStubServices();
    let clock = 1_000;
    services.ops.ping = () => {
      clock += 5;
      return { serverTime: clock };
    };
    const expectedHash = services.identity.hashOpenid(caller.openid);
    const infoSpy = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const handle = createRouter(services);

    try {
      const okRes = await handle({ action: 'enter', protocolVersion: PROTOCOL_VERSION }, caller);
      expect(okRes.ok).toBe(true);
      expect(infoSpy).toHaveBeenCalledTimes(1);
      const okRaw = String(infoSpy.mock.calls[0]?.[0] ?? '');
      expect(okRaw).not.toContain(caller.openid);
      expect(JSON.parse(okRaw)).toEqual({
        level: 'info',
        event: 'rpc_request',
        requestId: caller.requestId,
        action: 'enter',
        openidHash: expectedHash,
        ok: true,
        durationMs: 10,
      });

      const forbiddenRes = await handle(
        { action: 'ops.getStatus', protocolVersion: PROTOCOL_VERSION },
        caller,
      );
      expect(forbiddenRes.ok).toBe(false);
      const errLogRaw = String(infoSpy.mock.calls[1]?.[0] ?? '');
      expect(errLogRaw).not.toContain(caller.openid);
      expect(JSON.parse(errLogRaw)).toEqual({
        level: 'info',
        event: 'rpc_request',
        requestId: caller.requestId,
        action: 'ops.getStatus',
        openidHash: expectedHash,
        ok: false,
        code: 'FORBIDDEN',
        durationMs: 5,
      });

      vi.spyOn(services.identity, 'resolveOrCreatePlayer').mockRejectedValueOnce(
        new Error('db timeout'),
      );
      const internalRes = await handle(
        { action: 'enter', protocolVersion: PROTOCOL_VERSION },
        caller,
      );
      expect(internalRes).toEqual({ ok: false, code: 'INTERNAL', requestId: caller.requestId });
      expect(errorSpy).toHaveBeenCalledTimes(1);
      const fatalRaw = String(errorSpy.mock.calls[0]?.[0] ?? '');
      expect(fatalRaw).not.toContain(caller.openid);
      const internalRpcRaw = String(infoSpy.mock.calls[2]?.[0] ?? '');
      expect(internalRpcRaw).not.toContain(caller.openid);
      expect(JSON.parse(internalRpcRaw)).toMatchObject({
        event: 'rpc_request',
        action: 'enter',
        openidHash: expectedHash,
        ok: false,
        code: 'INTERNAL',
      });
    } finally {
      infoSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
