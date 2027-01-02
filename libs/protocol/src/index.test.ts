import { describe, expect, it } from 'vitest';
import {
  accountCompleteConnectGuideRequestSchema,
  accountCompleteConnectGuideResultSchema,
  activeCityBootstrapSchema,
  cityCreateResultSchema,
  enterResultSchema,
  errorCodeSchema,
  gameRequestSchema,
  gameResponseSchema,
  isSupportedProtocolVersion,
  maintenanceStatusSchema,
  MAX_CITY_NAME_CODE_UNITS,
  MAX_GRAPHEME_CODE_POINTS,
  MIN_PROTOCOL_VERSION,
  pingResultSchema,
  privacyAgreeResultSchema,
  PROTOCOL_VERSION,
  RANDOM_CITY_NAMES,
  requestEnvelopeSchema,
  REQUIRED_PRIVACY_VERSION,
  RETRYABLE_ERRORS,
  sessionResumeResultSchema,
  slotPreviewResultSchema,
  slotSelectResultSchema,
  SYSTEM_AVATARS,
  validateCityName,
  type ActiveCityBootstrap,
  type ErrorCode,
  type RegionMiniCell,
  type SlotPreviewResult,
} from './index';

function buildCityBootstrap(overrides: Partial<ActiveCityBootstrap> = {}): ActiveCityBootstrap {
  return {
    cityId: 'p_1_1',
    slotId: 'c_1_1_1',
    regionId: 'c_1_1',
    regionName: '青川地区',
    countryId: 'c_1',
    countryName: '东海联邦',
    climate: 'temperate',
    name: '青川市',
    nameStatus: 'approved',
    level: 1,
    xp: 0,
    money: 0,
    creditsApplied: 0,
    pendingCredits: [
      {
        id: 'opening:p_1_1',
        seq: 1,
        source: 'opening',
        sourceId: 'p_1_1',
        amount: 3_500_000,
        gameDate: 1,
        createdAt: 1_700_000_000_000,
      },
    ],
    protectedUntil: 1_700_259_200_000,
    createdAt: 1_700_000_000_000,
    clockOrigin: 1_700_000_000_000,
    syncSeq: 0,
    terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c_1_1_1_v1',
    terrainVersion: 1,
    slotX: 0,
    slotY: 0,
    ...overrides,
  };
}

function buildRegionMiniCells(): RegionMiniCell[] {
  const cells: RegionMiniCell[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const seq = y * 4 + x + 1;
      cells.push({
        slotId: `c_1_1_${String(seq)}`,
        x,
        y,
        status: x === 0 && y === 0 ? 'current' : 'empty',
        coastal: y === 3,
        gateway: x === 3 && y === 1,
        hasRiver: x === 1,
        riverEdges: x === 1 ? ['N', 'S'] : [],
      });
    }
  }
  return cells;
}

function buildSlotPreviewResult(): SlotPreviewResult {
  return {
    serverTime: 1_700_000_000_000,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId: 'offer_1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '东海联邦',
      slotX: 0,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: true, confluence: false, inland: true },
      hasMountain: true,
      hasForest: true,
      hasNavigableRiver: true,
      terrainScore: 86,
      terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c_1_1_1_v1',
      terrainVersion: 1,
      heldUntil: 1_700_001_800_000,
      legacyStubs: [
        {
          edge: 'E',
          cell: 120,
          kind: 'highway',
          neighborAvatarId: 3,
          neighborName: '临江城',
        },
      ],
    },
    recentOffers: [
      {
        offerId: 'offer_1',
        slotId: 'c_1_1_1',
        regionName: '青川地区',
        slotX: 0,
        slotY: 0,
        climate: 'temperate',
        flags: { coastal: false, gateway: true, confluence: false, inland: true },
        heldUntil: 1_700_001_800_000,
      },
    ],
    regionMini: {
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryName: '东海联邦',
      climate: 'temperate',
      currentX: 0,
      currentY: 0,
      cells: buildRegionMiniCells(),
    },
  };
}

describe('游戏协议 v17', () => {
  it('协议版本为 17、最低兼容版本为 16、隐私版本为 1，接受 v16/v17 并拒绝 v15/v18', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect(MIN_PROTOCOL_VERSION).toBe(16);
    expect(REQUIRED_PRIVACY_VERSION).toBe(1);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(MIN_PROTOCOL_VERSION);

    expect(isSupportedProtocolVersion(16)).toBe(true);
    expect(isSupportedProtocolVersion(17)).toBe(true);
    expect(isSupportedProtocolVersion(15)).toBe(false);
    expect(isSupportedProtocolVersion(18)).toBe(false);
    expect(isSupportedProtocolVersion(-1)).toBe(false);
    expect(isSupportedProtocolVersion(16.5)).toBe(false);

    const legacyV16Ping = { action: 'ping', protocolVersion: 16 };
    const legacyV16Enter = { action: 'enter', protocolVersion: 16 };
    const legacyV16CreditList = {
      action: 'credit.list',
      protocolVersion: 16,
      cityId: 'p_1_1',
      afterSeq: 0,
    };
    expect(gameRequestSchema.parse(legacyV16Ping)).toEqual(legacyV16Ping);
    expect(gameRequestSchema.parse(legacyV16Enter)).toEqual(legacyV16Enter);
    expect(gameRequestSchema.parse(legacyV16CreditList)).toEqual(legacyV16CreditList);

    const outdatedV15Envelope = requestEnvelopeSchema.parse({
      action: 'ping',
      protocolVersion: 15,
    });
    expect(outdatedV15Envelope.protocolVersion).toBeLessThan(MIN_PROTOCOL_VERSION);
    expect(isSupportedProtocolVersion(outdatedV15Envelope.protocolVersion)).toBe(false);

    const futureV18Envelope = requestEnvelopeSchema.parse({ action: 'ping', protocolVersion: 18 });
    expect(futureV18Envelope.protocolVersion).toBeGreaterThan(PROTOCOL_VERSION);
    expect(isSupportedProtocolVersion(futureV18Envelope.protocolVersion)).toBe(false);

    expect(requestEnvelopeSchema.safeParse({ action: 'ping', protocolVersion: -1 }).success).toBe(
      false,
    );
  });

  it('包含全部 27 个统一错误码并正确划分可重试错误集', () => {
    const allCodes: readonly ErrorCode[] = [
      'BAD_REQUEST',
      'CLIENT_OUTDATED',
      'CONFIG_OUTDATED',
      'UNAUTHORIZED',
      'SESSION_EXPIRED',
      'CITY_ENDED',
      'SYNC_CONFLICT',
      'NAME_REJECTED',
      'SLOT_TAKEN',
      'WORLD_PREPARING',
      'NEW_PLAYER_PAUSED',
      'ACCOUNT_RESTRICTED',
      'NOT_FOUND',
      'RATE_LIMITED',
      'INTERNAL',
      'MAINTENANCE',
      'AD_DISABLED',
      'AD_LIMIT_REACHED',
      'AD_GRANT_NOT_FOUND',
      'AD_ALREADY_CONSUMED',
      'NO_ALTERNATIVE_SLOT',
      'HOLD_LIMIT_REACHED',
      'SLOT_UNAVAILABLE',
      'NO_ADJACENT_FREE_SLOT',
      'FRIEND_REQUEST_COOLDOWN',
      'FORBIDDEN',
      'INVITE_DISABLED',
    ];
    expect(errorCodeSchema.options).toEqual(allCodes);
    for (const code of allCodes) {
      expect(errorCodeSchema.parse(code)).toBe(code);
    }
    expect(errorCodeSchema.safeParse('UNKNOWN_CODE').success).toBe(false);

    expect(RETRYABLE_ERRORS).toEqual([
      'INTERNAL',
      'SYNC_CONFLICT',
      'WORLD_PREPARING',
      'RATE_LIMITED',
      'MAINTENANCE',
    ]);
    for (const code of allCodes) {
      const shouldRetry =
        code === 'INTERNAL' ||
        code === 'SYNC_CONFLICT' ||
        code === 'WORLD_PREPARING' ||
        code === 'RATE_LIMITED' ||
        code === 'MAINTENANCE';
      expect(RETRYABLE_ERRORS.includes(code)).toBe(shouldRetry);
    }
  });

  it('校验 36 个动作的合法请求', () => {
    const validRequests = [
      { protocolVersion: PROTOCOL_VERSION, action: 'ping' },
      { protocolVersion: PROTOCOL_VERSION, action: 'enter' },
      { protocolVersion: PROTOCOL_VERSION, action: 'enter', configVersion: 1 },
      { protocolVersion: PROTOCOL_VERSION, action: 'privacy.agree', version: 1 },
      { protocolVersion: PROTOCOL_VERSION, action: 'slot.preview' },
      { protocolVersion: PROTOCOL_VERSION, action: 'slot.select', slotId: 'c_1_1_1' },
      { protocolVersion: PROTOCOL_VERSION, action: 'city.create', slotId: 'c_1_1_1', name: '青川' },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'session.resume',
        cityId: 'p_1_1',
        sessionId: 'sess_1',
        forceTakeover: false,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'session.resume',
        cityId: 'p_1_1',
        forceTakeover: true,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.sync',
        cityId: 'p_1_1',
        batchId: 'batch_1',
        partIndex: 1,
        partCount: 1,
        sessionId: 'sess_1',
        syncSeq: 0,
        configVersion: 1,
        clientSentAt: 1_700_000_000_000,
        moneyDelta: 0,
        taxReportedByClass: { residential: 0, commercial: 0, industrial: 0, agricultural: 0 },
        expenseReported: 0,
        xpDelta: 0,
        creditsApplied: 0,
        changes: {
          zonePatches: [{ start: 0, count: 1, zone: 'residential', densityCap: 'low' }],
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
          clearedForestTiles: 1,
          opLogCount: 1,
          opLogDigest: 'abc',
        },
        summaryReport: { unmetDemand: {}, throughRouteCongestion: [] },
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'credit.list',
        cityId: 'p_1_1',
        afterSeq: 0,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.neighbors',
        cityId: 'p_1_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'level.up',
        cityId: 'p_1_1',
        sessionId: 'sess_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'mail.list',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'mail.markRead',
        mailIds: ['mail_1'],
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'mail.claimReward',
        mailId: 'level_reward_p_1_2',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'border.list',
        cityId: 'p_1_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'border.checkEdge',
        cityId: 'p_1_1',
        edge: 'E',
        kind: 'highway',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'notify.subscribe',
        acceptedTemplates: ['border_deadline'],
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'offline.collect',
        cityId: 'p_1_1',
        offlineClaimId: 'p_1_1_1700000000000',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'ad.begin',
        purpose: 'video_money',
        cityId: 'p_1_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'ad.complete',
        adGrantId: 'ag_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'ad.freeClaim',
        purpose: 'reroll_slot',
        targetId: 'c_1_1_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'ad.status',
        adGrantId: 'ag_1',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.list',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.rename',
        cityId: 'p_1_1',
        name: '临江城',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.deleteHistory',
        cityId: 'p_1_0',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.registerVisit',
        cityId: 'p_1_1',
        visitFile: 'visit/p_1_1/10.bin.gz',
        syncSeq: 10,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.updateProfile',
        nickname: '海风',
        avatarId: 5,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.delete',
        confirm: true,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.completeConnectGuide',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'world.regionMap',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'world.countryMap',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'invite.create',
        targetSlotId: 'c_1_1_2',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'friend.request',
        targetPlayerId: 'p_2',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'friend.respond',
        requesterPlayerId: 'p_2',
        accept: true,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'friend.list',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        action: 'city.visit',
        cityId: 'p_2_1',
        mode: 'full',
      },
    ];

    expect(new Set(validRequests.map(({ action }) => action)).size).toBe(36);
    expect(gameRequestSchema.options).toHaveLength(36);
    for (const request of validRequests) {
      expect(gameRequestSchema.parse(request)).toEqual(request);
    }
  });

  it('拒绝未知动作、缺版本与各类非法参数请求', () => {
    const invalidRequests: unknown[] = [
      { action: 'drop', protocolVersion: PROTOCOL_VERSION },
      { action: 'ping' },
      { action: 'enter', protocolVersion: PROTOCOL_VERSION, configVersion: 0 },
      { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION, version: 0 },
      { action: 'privacy.agree', protocolVersion: PROTOCOL_VERSION },
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: '' },
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: '', name: '青川' },
      { action: 'city.create', protocolVersion: PROTOCOL_VERSION, slotId: 'c_1_1_1' },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: '',
        forceTakeover: false,
      },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p_1_1',
        sessionId: '',
        forceTakeover: false,
      },
      { action: 'session.resume', protocolVersion: PROTOCOL_VERSION, cityId: 'p_1_1' },
      {
        action: 'slot.select',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 's'.repeat(129),
      },
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 's'.repeat(129),
        name: '青川',
      },
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 'c_1_1_1',
        name: 'a'.repeat(129),
      },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'c'.repeat(129),
        forceTakeover: false,
      },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p_1_1',
        sessionId: 'x'.repeat(129),
        forceTakeover: false,
      },
      {
        action: 'credit.list',
        protocolVersion: PROTOCOL_VERSION,
        cityId: '',
        afterSeq: 0,
      },
      {
        action: 'credit.list',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'p_1_1',
        afterSeq: -1,
      },
      {
        action: 'city.neighbors',
        protocolVersion: PROTOCOL_VERSION,
        cityId: '',
      },
      {
        action: 'city.neighbors',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'c'.repeat(129),
      },
      {
        action: 'account.completeConnectGuide',
        protocolVersion: PROTOCOL_VERSION,
        extra: true,
      },
    ];

    for (const request of invalidRequests) {
      expect(gameRequestSchema.safeParse(request).success).toBe(false);
    }

    const boundaryRequests = [
      { action: 'slot.select', protocolVersion: PROTOCOL_VERSION, slotId: 's'.repeat(128) },
      {
        action: 'city.create',
        protocolVersion: PROTOCOL_VERSION,
        slotId: 's'.repeat(128),
        name: 'a'.repeat(128),
      },
      {
        action: 'session.resume',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'c'.repeat(128),
        sessionId: 'x'.repeat(128),
        forceTakeover: false,
      },
      {
        action: 'city.neighbors',
        protocolVersion: PROTOCOL_VERSION,
        cityId: 'c'.repeat(128),
      },
    ];
    for (const request of boundaryRequests) {
      expect(gameRequestSchema.safeParse(request).success).toBe(true);
    }
  });

  it('校验 ping、enter 与 privacy.agree 返回结构并保持 v3 顶层字段兼容', () => {
    expect(pingResultSchema.parse({ serverTime: 1000 })).toEqual({ serverTime: 1000 });

    const activeEnter = {
      playerId: 'p_1',
      serverTime: 1_700_000_000_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 1,
      avatarId: 5,
      nickname: '海风',
      newPlayerPaused: false,
      state: 'active_city' as const,
      sessionId: 'sess_1',
      city: buildCityBootstrap(),
    };
    const parsedEnter = enterResultSchema.parse(activeEnter);
    expect(parsedEnter).toEqual(activeEnter);
    expect(parsedEnter.playerId).toBe('p_1');
    expect(parsedEnter.serverTime).toBe(1_700_000_000_000);

    const activeEnterV4 = {
      ...activeEnter,
      syncIntervalSec: 120,
      maintenance: { active: true, until: '05:30' },
      city: buildCityBootstrap({
        saveFile: 'saves/p_1_1/full.ctsv.gz',
        saveSeq: 3,
        saveHash: 'b'.repeat(64),
        saveMoney: 2_800_000,
        adjustPending: -1_500,
        needsBaselineRebuild: true,
      }),
    };
    expect(enterResultSchema.parse(activeEnterV4)).toEqual(activeEnterV4);
    const activeEnterV9 = {
      ...activeEnterV4,
      city: buildCityBootstrap({
        xpTotal: 1_250,
        taxByClass: {
          residential: 'normal',
          commercial: 'high',
          industrial: 'low',
          agricultural: 'normal',
        },
        bankruptSince: 1_700_000_000_000,
        bankruptDeadline: 1_700_043_200_000,
        bankruptOnlineLeftSec: 1_440,
        mailVersion: 7,
      }),
    };
    expect(enterResultSchema.parse(activeEnterV9)).toEqual(activeEnterV9);
    const activeEnterV10 = {
      ...activeEnterV9,
      city: buildCityBootstrap({
        portsVersion: 4,
        runningPort: { pairId: 'c_1_1_1_c_1_1_2', kind: 'highway', side: 'a' },
      }),
    };
    expect(enterResultSchema.parse(activeEnterV10)).toEqual(activeEnterV10);
    expect(
      activeCityBootstrapSchema.parse(
        buildCityBootstrap({
          bankruptSince: null,
          bankruptDeadline: null,
          bankruptOnlineLeftSec: null,
          portsVersion: 0,
          runningPort: null,
        }),
      ),
    ).toMatchObject({
      bankruptSince: null,
      bankruptDeadline: null,
      bankruptOnlineLeftSec: null,
      portsVersion: 0,
      runningPort: null,
    });
    expect(
      activeCityBootstrapSchema.safeParse(buildCityBootstrap({ portsVersion: -1 })).success,
    ).toBe(false);
    expect(
      activeCityBootstrapSchema.safeParse(
        buildCityBootstrap({
          runningPort: { pairId: '', kind: 'highway', side: 'a' },
        }),
      ).success,
    ).toBe(false);
    expect(
      activeCityBootstrapSchema.safeParse(buildCityBootstrap({ bankruptOnlineLeftSec: -1 }))
        .success,
    ).toBe(false);
    expect(
      activeCityBootstrapSchema.safeParse(buildCityBootstrap({ saveHash: 'invalid_hash' })).success,
    ).toBe(false);
    expect(maintenanceStatusSchema.parse({ active: false })).toEqual({ active: false });
    expect(maintenanceStatusSchema.safeParse({ active: true, until: 'x'.repeat(33) }).success).toBe(
      false,
    );

    const endedEnter = {
      playerId: 'p_2',
      serverTime: 1_700_000_000_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 0,
      avatarId: 12,
      nickname: null,
      newPlayerPaused: true,
      state: 'city_ended' as const,
      endedCity: {
        cityId: 'p_2_1',
        name: '明月湾',
        endReason: 'player_ended',
        endedAt: 1_699_999_000_000,
      },
    };
    expect(enterResultSchema.parse(endedEnter)).toEqual(endedEnter);
    expect(enterResultSchema.safeParse({ ...endedEnter, avatarId: 13 }).success).toBe(false);
    expect(activeCityBootstrapSchema.safeParse(buildCityBootstrap({ slotX: 4 })).success).toBe(
      false,
    );

    const agreed = {
      privacyVersion: 1,
      agreedAt: 1_700_000_000_000,
      serverTime: 1_700_000_000_000,
    };
    expect(privacyAgreeResultSchema.parse(agreed)).toEqual(agreed);
  });

  it('校验 slot.preview、slot.select、city.create 与 session.resume 返回结构', () => {
    const preview = buildSlotPreviewResult();
    expect(slotPreviewResultSchema.parse(preview)).toEqual(preview);
    expect(slotSelectResultSchema.parse(preview)).toEqual(preview);

    const badCells = {
      ...preview,
      regionMini: { ...preview.regionMini, cells: preview.regionMini.cells.slice(0, 15) },
    };
    expect(slotPreviewResultSchema.safeParse(badCells).success).toBe(false);

    const tooManyOffers = {
      ...preview,
      recentOffers: [
        ...preview.recentOffers,
        ...preview.recentOffers,
        ...preview.recentOffers,
        ...preview.recentOffers,
      ],
    };
    expect(slotPreviewResultSchema.safeParse(tooManyOffers).success).toBe(false);

    const created = {
      serverTime: 1_700_000_000_000,
      sessionId: 'sess_2',
      alreadyCreated: false,
      usedDefaultName: false,
      city: buildCityBootstrap(),
    };
    expect(cityCreateResultSchema.parse(created)).toEqual(created);

    const resumedLight = { serverTime: 1_700_000_000_000, sessionId: 'sess_2' };
    const resumedTakeover = {
      serverTime: 1_700_000_000_000,
      sessionId: 'sess_3',
      city: buildCityBootstrap(),
      syncIntervalSec: 120,
      maintenance: { active: false },
      guideConnectDone: true,
      tutorialEnabled: false,
    };
    expect(sessionResumeResultSchema.parse(resumedLight)).toEqual(resumedLight);
    expect(sessionResumeResultSchema.parse(resumedTakeover)).toEqual(resumedTakeover);
    expect(
      sessionResumeResultSchema.safeParse({ ...resumedLight, guideConnectDone: 'yes' }).success,
    ).toBe(false);
    expect(
      sessionResumeResultSchema.safeParse({ ...resumedLight, tutorialEnabled: 1 }).success,
    ).toBe(false);

    const completeGuideReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.completeConnectGuide' as const,
    };
    expect(accountCompleteConnectGuideRequestSchema.parse(completeGuideReq)).toEqual(
      completeGuideReq,
    );
    expect(
      accountCompleteConnectGuideRequestSchema.safeParse({ ...completeGuideReq, playerId: 'p_1' })
        .success,
    ).toBe(false);

    const completeGuideRes = { serverTime: 1_700_000_000_000, guideConnectDone: true as const };
    expect(accountCompleteConnectGuideResultSchema.parse(completeGuideRes)).toEqual(
      completeGuideRes,
    );
    expect(
      accountCompleteConnectGuideResultSchema.safeParse({
        serverTime: 1_700_000_000_000,
        guideConnectDone: false,
      }).success,
    ).toBe(false);
  });

  it('区分成功和失败响应（含维护预计时间）并从入口重导出名称工具与常量', () => {
    const success = { ok: true, data: { serverTime: 1 }, requestId: 'a' };
    const failure = { ok: false, code: 'SLOT_TAKEN', requestId: 'b' };
    const maintenanceFailure = {
      ok: false,
      code: 'MAINTENANCE',
      requestId: 'm',
      maintenanceUntil: '04:30',
    };

    expect(gameResponseSchema.parse(success)).toEqual(success);
    expect(gameResponseSchema.parse(failure)).toEqual(failure);
    expect(gameResponseSchema.parse(maintenanceFailure)).toEqual(maintenanceFailure);
    expect(
      gameResponseSchema.safeParse({
        ok: false,
        code: 'MAINTENANCE',
        requestId: 'm2',
        maintenanceUntil: 'x'.repeat(33),
      }).success,
    ).toBe(false);
    expect(gameResponseSchema.safeParse({ ok: false, requestId: 'c' }).success).toBe(false);

    expect(validateCityName('青川市').ok).toBe(true);
    expect(MAX_CITY_NAME_CODE_UNITS).toBe(96);
    expect(MAX_GRAPHEME_CODE_POINTS).toBe(16);
    expect(SYSTEM_AVATARS).toHaveLength(12);
    expect(RANDOM_CITY_NAMES).toHaveLength(32);
  });
});
