import { describe, expect, it } from 'vitest';
import {
  accountDeleteRequestSchema,
  accountDeleteResultSchema,
  accountUpdateProfileRequestSchema,
  accountUpdateProfileResultSchema,
  activeCityBootstrapSchema,
  cityDeleteHistoryRequestSchema,
  cityDeleteHistoryResultSchema,
  cityEndReasonSchema,
  cityListRequestSchema,
  cityListResultSchema,
  cityRegisterVisitRequestSchema,
  cityRegisterVisitResultSchema,
  cityRenameRequestSchema,
  cityRenameResultSchema,
  citySyncResultSchema,
  endedCitySummarySchema,
  enterResultSchema,
  gameRequestSchema,
  historyCitySummarySchema,
  MAX_VISIT_FILE_LENGTH,
  MIN_PROTOCOL_VERSION,
  myCitySummarySchema,
  nameStatusSchema,
  PROTOCOL_VERSION,
  type CityEndReason,
  type HistoryCitySummary,
  type MyCitySummary,
} from './index';

function buildMyCitySummary(overrides: Partial<MyCitySummary> = {}): MyCitySummary {
  return {
    cityId: 'p_1_1',
    name: '青川市',
    nameStatus: 'approved',
    nameChangedAt: null,
    level: 4,
    population: 12_345,
    regionName: '青川地区',
    climate: 'temperate',
    visitFile: 'visit/p_1_1/12.bin.gz',
    terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
    terrainCacheKey: 'c_1_1_1_v1',
    terrainVersion: 1,
    ...overrides,
  };
}

function buildHistoryCitySummary(overrides: Partial<HistoryCitySummary> = {}): HistoryCitySummary {
  return {
    ...buildMyCitySummary({ cityId: 'p_1_0', name: '望海镇', level: 8, population: 64_200 }),
    endedAt: 1_700_000_000_000,
    endReason: 'player_ended',
    ...overrides,
  };
}

describe('协议 v14：我的城市、城市结束与账号', () => {
  it('nameStatusSchema 支持 violated 及原有全部状态，拒绝未知状态', () => {
    expect(nameStatusSchema.options).toEqual(['pending', 'approved', 'default', 'violated']);
    for (const status of ['pending', 'approved', 'default', 'violated'] as const) {
      expect(nameStatusSchema.parse(status)).toBe(status);
    }
    expect(nameStatusSchema.safeParse('banned').success).toBe(false);
  });

  it('cityEndReasonSchema 覆盖全部四种城市结束原因', () => {
    const reasons: readonly CityEndReason[] = [
      'inactive',
      'border_deadline',
      'bankrupt',
      'player_ended',
    ];
    expect(cityEndReasonSchema.options).toEqual(reasons);
    for (const reason of reasons) {
      expect(cityEndReasonSchema.parse(reason)).toBe(reason);
    }
    expect(cityEndReasonSchema.safeParse('manual').success).toBe(false);
  });

  it('校验 city.list 请求与响应（含在用城、无在用城与多座历史城）', () => {
    const req = { protocolVersion: PROTOCOL_VERSION, action: 'city.list' as const };
    expect(cityListRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse({ ...req, protocolVersion: MIN_PROTOCOL_VERSION })).toEqual({
      ...req,
      protocolVersion: MIN_PROTOCOL_VERSION,
    });

    const active = buildMyCitySummary({ nameChangedAt: 1_700_000_000_000 });
    const history = [
      buildHistoryCitySummary({ endReason: 'inactive', visitFile: undefined }),
      buildHistoryCitySummary({
        cityId: 'p_1_2',
        endReason: 'border_deadline',
        nameStatus: 'violated',
      }),
      buildHistoryCitySummary({ cityId: 'p_1_3', endReason: 'bankrupt' }),
    ];
    const res = {
      serverTime: 1_700_100_000_000,
      activeCity: active,
      historyCities: history,
    };
    expect(cityListResultSchema.parse(res)).toEqual(res);
    expect(
      cityListResultSchema.parse({
        serverTime: 1_700_100_000_000,
        activeCity: null,
        historyCities: [],
      }),
    ).toEqual({ serverTime: 1_700_100_000_000, activeCity: null, historyCities: [] });

    expect(myCitySummarySchema.safeParse(buildMyCitySummary({ level: 0 })).success).toBe(false);
    expect(myCitySummarySchema.safeParse(buildMyCitySummary({ level: 11 })).success).toBe(false);
    expect(myCitySummarySchema.safeParse(buildMyCitySummary({ population: -1 })).success).toBe(
      false,
    );
    expect(
      historyCitySummarySchema.safeParse({ ...buildHistoryCitySummary(), endReason: 'unknown' })
        .success,
    ).toBe(false);
  });

  it('校验 city.rename 请求与响应及边界拒绝', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'city.rename' as const,
      cityId: 'p_1_1',
      name: '星澜港',
    };
    expect(cityRenameRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    expect(cityRenameRequestSchema.safeParse({ ...req, cityId: '' }).success).toBe(false);
    expect(cityRenameRequestSchema.safeParse({ ...req, name: '' }).success).toBe(false);
    expect(cityRenameRequestSchema.safeParse({ ...req, name: 'a'.repeat(129) }).success).toBe(
      false,
    );

    const paidRes = {
      serverTime: 1_700_100_000_000,
      cityId: 'p_1_1',
      name: '星澜港',
      nameStatus: 'approved' as const,
      nameChangedAt: 1_700_100_000_000,
      feeCharged: 500_000,
      money: 2_500_000,
    };
    expect(cityRenameResultSchema.parse(paidRes)).toEqual(paidRes);

    // 违规强制免费改名时允许 nameChangedAt 仍为 null，且允许负资金
    const violatedFreeRes = {
      ...paidRes,
      nameChangedAt: null,
      feeCharged: 0,
      money: -120_000,
    };
    expect(cityRenameResultSchema.parse(violatedFreeRes)).toEqual(violatedFreeRes);
    expect(cityRenameResultSchema.safeParse({ ...paidRes, feeCharged: -1 }).success).toBe(false);
  });

  it('校验 city.deleteHistory 请求与响应', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'city.deleteHistory' as const,
      cityId: 'p_1_0',
    };
    expect(cityDeleteHistoryRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(cityDeleteHistoryRequestSchema.safeParse({ ...req, cityId: '' }).success).toBe(false);

    const res = { serverTime: 1_700_100_000_000, cityId: 'p_1_0', deleted: true as const };
    expect(cityDeleteHistoryResultSchema.parse(res)).toEqual(res);
    expect(cityDeleteHistoryResultSchema.safeParse({ ...res, deleted: false }).success).toBe(false);
  });

  it('校验 city.registerVisit 请求与响应及 visitFile 长度上限', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'city.registerVisit' as const,
      cityId: 'p_1_1',
      visitFile: 'visit/p_1_1/42.bin.gz',
      syncSeq: 42,
    };
    expect(cityRegisterVisitRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    expect(
      cityRegisterVisitRequestSchema.safeParse({
        ...req,
        visitFile: 'v'.repeat(MAX_VISIT_FILE_LENGTH),
      }).success,
    ).toBe(true);
    expect(
      cityRegisterVisitRequestSchema.safeParse({
        ...req,
        visitFile: 'v'.repeat(MAX_VISIT_FILE_LENGTH + 1),
      }).success,
    ).toBe(false);
    expect(cityRegisterVisitRequestSchema.safeParse({ ...req, visitFile: '' }).success).toBe(false);
    expect(cityRegisterVisitRequestSchema.safeParse({ ...req, syncSeq: -1 }).success).toBe(false);

    const res = {
      serverTime: 1_700_100_000_000,
      cityId: 'p_1_1',
      visitFile: 'visit/p_1_1/42.bin.gz',
      updated: true,
    };
    expect(cityRegisterVisitResultSchema.parse(res)).toEqual(res);
  });

  it('校验 account.updateProfile 至少提供昵称或头像之一及范围限制', () => {
    const nickOnly = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.updateProfile' as const,
      nickname: '海风市长',
    };
    const avatarOnly = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.updateProfile' as const,
      avatarId: 7,
    };
    const both = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.updateProfile' as const,
      nickname: '海风市长',
      avatarId: 12,
    };

    expect(accountUpdateProfileRequestSchema.parse(nickOnly)).toEqual(nickOnly);
    expect(accountUpdateProfileRequestSchema.parse(avatarOnly)).toEqual(avatarOnly);
    expect(accountUpdateProfileRequestSchema.parse(both)).toEqual(both);
    expect(gameRequestSchema.parse(both)).toEqual(both);

    // 两者皆缺时拒绝
    expect(
      accountUpdateProfileRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.updateProfile',
      }).success,
    ).toBe(false);
    expect(
      gameRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.updateProfile',
      }).success,
    ).toBe(false);

    // 头像越界与空昵称拒绝
    expect(
      accountUpdateProfileRequestSchema.safeParse({ ...avatarOnly, avatarId: 0 }).success,
    ).toBe(false);
    expect(
      accountUpdateProfileRequestSchema.safeParse({ ...avatarOnly, avatarId: 13 }).success,
    ).toBe(false);
    expect(accountUpdateProfileRequestSchema.safeParse({ ...nickOnly, nickname: '' }).success).toBe(
      false,
    );

    const res = {
      serverTime: 1_700_100_000_000,
      nickname: '海风市长',
      nameStatus: 'approved' as const,
      avatarId: 12,
    };
    expect(accountUpdateProfileResultSchema.parse(res)).toEqual(res);
    expect(accountUpdateProfileResultSchema.parse({ ...res, nickname: null })).toEqual({
      ...res,
      nickname: null,
    });
  });

  it('校验 account.delete 请求必须带 confirm: true', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'account.delete' as const,
      confirm: true as const,
    };
    expect(accountDeleteRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    expect(
      accountDeleteRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.delete',
        confirm: false,
      }).success,
    ).toBe(false);
    expect(
      accountDeleteRequestSchema.safeParse({
        protocolVersion: PROTOCOL_VERSION,
        action: 'account.delete',
      }).success,
    ).toBe(false);

    const res = { serverTime: 1_700_100_000_000, deleted: true as const };
    expect(accountDeleteResultSchema.parse(res)).toEqual(res);
    expect(accountDeleteResultSchema.safeParse({ ...res, deleted: false }).success).toBe(false);
  });

  it('v14 既有响应扩展字段全部可选且校验合法值', () => {
    const endedFull = {
      cityId: 'p_2_1',
      name: '明月湾',
      endReason: 'bankrupt',
      endedAt: 1_700_000_000_000,
      level: 6,
      population: 28_500,
      regionName: '青川地区',
      climate: 'cold' as const,
      visitFile: 'visit/p_2_1/99.bin.gz',
      terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
      terrainCacheKey: 'c_1_1_2_v1',
      terrainVersion: 1,
    };
    expect(endedCitySummarySchema.parse(endedFull)).toEqual(endedFull);

    // v13 精简 endedCity 仍完全兼容
    const endedV13 = {
      cityId: 'p_2_1',
      name: '明月湾',
      endReason: 'bankrupt',
      endedAt: 1_700_000_000_000,
    };
    expect(endedCitySummarySchema.parse(endedV13)).toEqual(endedV13);

    const enterV14 = {
      playerId: 'p_1',
      serverTime: 1_700_000_000_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 1,
      avatarId: 2,
      nickname: '水獭规划师',
      playerNameStatus: 'violated' as const,
      playerCityCount: 3,
      newPlayerPaused: false,
      state: 'city_ended' as const,
      endedCity: endedFull,
      guideConnectDone: false,
      tutorialEnabled: true,
    };
    expect(enterResultSchema.parse(enterV14)).toEqual(enterV14);
    expect(enterResultSchema.safeParse({ ...enterV14, guideConnectDone: 'true' }).success).toBe(
      false,
    );
    expect(enterResultSchema.safeParse({ ...enterV14, tutorialEnabled: 0 }).success).toBe(false);

    const bootstrapV14 = {
      cityId: 'p_1_1',
      slotId: 'c_1_1_1',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '东海联邦',
      climate: 'hot' as const,
      name: '青川市',
      nameStatus: 'violated' as const,
      nameChangedAt: 1_699_000_000_000,
      visitFile: 'visit/p_1_1/5.bin.gz',
      population: 9_800,
      level: 3,
      xp: 400,
      money: 1_000_000,
      creditsApplied: 1,
      pendingCredits: [],
      protectedUntil: 1_700_259_200_000,
      createdAt: 1_700_000_000_000,
      clockOrigin: 1_700_000_000_000,
      syncSeq: 5,
      terrainFileId: 'terrain/c1/v1/c_1_1_1.bin.gz',
      terrainCacheKey: 'c_1_1_1_v1',
      terrainVersion: 1,
      slotX: 1,
      slotY: 2,
    };
    expect(activeCityBootstrapSchema.parse(bootstrapV14)).toEqual(bootstrapV14);
    expect(activeCityBootstrapSchema.parse({ ...bootstrapV14, nameChangedAt: null })).toMatchObject(
      { nameChangedAt: null },
    );

    const syncResV14 = {
      serverTime: 1_700_100_000_000,
      syncSeq: 6,
      adjustDelta: 0,
      adjustPending: 0,
      cityInbox: {
        creditSeq: 1,
        portsVersion: 0,
        mailVersion: 0,
        adjustFlag: false,
        tollPending: 0,
      },
      newCredits: [],
      adResults: [],
      freeGrantRemaining: {},
      gameDate: 10,
      immediateOpResults: [],
      syncIntervalSec: 120,
      cityName: '青川市',
      cityNameStatus: 'violated' as const,
      playerNickname: null,
      playerNameStatus: 'violated' as const,
    };
    expect(citySyncResultSchema.parse(syncResV14)).toEqual(syncResV14);
  });
});
