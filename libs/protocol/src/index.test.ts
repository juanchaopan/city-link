import { describe, expect, it } from 'vitest';
import {
  activeCityBootstrapSchema,
  cityCreateResultSchema,
  enterResultSchema,
  errorCodeSchema,
  gameRequestSchema,
  gameResponseSchema,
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

describe('游戏协议 v3', () => {
  it('协议版本为 3、最低兼容版本为 2、隐私版本为 1', () => {
    expect(PROTOCOL_VERSION).toBe(3);
    expect(MIN_PROTOCOL_VERSION).toBe(2);
    expect(REQUIRED_PRIVACY_VERSION).toBe(1);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(MIN_PROTOCOL_VERSION);

    const legacyPing = { action: 'ping', protocolVersion: 2 };
    const legacyEnter = { action: 'enter', protocolVersion: 2 };
    expect(gameRequestSchema.parse(legacyPing)).toEqual(legacyPing);
    expect(gameRequestSchema.parse(legacyEnter)).toEqual(legacyEnter);

    const outdatedEnvelope = requestEnvelopeSchema.parse({ action: 'ping', protocolVersion: 1 });
    expect(outdatedEnvelope.protocolVersion).toBeLessThan(MIN_PROTOCOL_VERSION);
    expect(requestEnvelopeSchema.safeParse({ action: 'ping', protocolVersion: -1 }).success).toBe(
      false,
    );
  });

  it('包含全部 15 个统一错误码并正确划分可重试错误集', () => {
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
    ]);
    for (const code of allCodes) {
      const shouldRetry =
        code === 'INTERNAL' ||
        code === 'SYNC_CONFLICT' ||
        code === 'WORLD_PREPARING' ||
        code === 'RATE_LIMITED';
      expect(RETRYABLE_ERRORS.includes(code)).toBe(shouldRetry);
    }
  });

  it('校验 7 个动作的合法请求', () => {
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
    ];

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
    ];
    for (const request of boundaryRequests) {
      expect(gameRequestSchema.safeParse(request).success).toBe(true);
    }
  });

  it('校验 ping、enter 与 privacy.agree 返回结构并保持 v2 顶层字段兼容', () => {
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
    };
    expect(sessionResumeResultSchema.parse(resumedLight)).toEqual(resumedLight);
    expect(sessionResumeResultSchema.parse(resumedTakeover)).toEqual(resumedTakeover);
  });

  it('区分成功和失败响应并从入口重导出名称工具与常量', () => {
    const success = { ok: true, data: { serverTime: 1 }, requestId: 'a' };
    const failure = { ok: false, code: 'SLOT_TAKEN', requestId: 'b' };

    expect(gameResponseSchema.parse(success)).toEqual(success);
    expect(gameResponseSchema.parse(failure)).toEqual(failure);
    expect(gameResponseSchema.safeParse({ ok: false, requestId: 'c' }).success).toBe(false);

    expect(validateCityName('青川市').ok).toBe(true);
    expect(MAX_CITY_NAME_CODE_UNITS).toBe(96);
    expect(MAX_GRAPHEME_CODE_POINTS).toBe(16);
    expect(SYSTEM_AVATARS).toHaveLength(12);
    expect(RANDOM_CITY_NAMES).toHaveLength(32);
  });
});
