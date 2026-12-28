import { describe, expect, it } from 'vitest';
import {
  adBeginRequestSchema,
  adBeginResultSchema,
  adCompleteRequestSchema,
  adCompleteResultSchema,
  adCompleteStatusSchema,
  adFreeClaimRequestSchema,
  adFreeClaimResultSchema,
  adGrantPurposeSchema,
  adGrantStatusSchema,
  adModeSchema,
  adRuntimeSchema,
  adStatusRequestSchema,
  adStatusResultSchema,
  citySyncResultSchema,
  enterResultSchema,
  gameRequestSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  slotPreviewResultSchema,
  slotSelectResultSchema,
  type AdRuntime,
  type MailItem,
  type PendingCredit,
  type RegionMiniCell,
  type SlotPreviewResult,
} from './index';

function buildAdRuntime(overrides: Partial<AdRuntime> = {}): AdRuntime {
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
    videoMoneyAmount: 1_200_000,
    disabledPurposes: [],
    ...overrides,
  };
}

function buildPendingCredit(overrides: Partial<PendingCredit> = {}): PendingCredit {
  return {
    id: 'ad_money:grant_1',
    cityId: 'p_1_1',
    seq: 2,
    source: 'ad_money',
    sourceId: 'grant_1',
    amount: 1_200_000,
    gameDate: 5,
    createdAt: 1_700_000_000_000,
    ...overrides,
  };
}

function buildLevelRewardMail(overrides: Partial<MailItem> = {}): MailItem {
  return {
    id: 'level_reward_p_1_2',
    category: 'pending',
    kind: 'level_reward',
    payload: { level: 2, rewardMoney: 1_500_000, doubled: true },
    createdAt: 1_700_000_000_000,
    readAt: 1_700_000_001_000,
    resolvedAt: 1_700_000_002_000,
    expiresAt: 1_702_592_000_000,
    rewardClaimed: true,
    ...overrides,
  };
}

function buildSlotPreview(withAdRuntime = false): SlotPreviewResult {
  const cells: RegionMiniCell[] = [];
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      cells.push({
        slotId: `c_1_1_${String(y * 4 + x + 1)}`,
        x,
        y,
        status: x === 0 && y === 0 ? 'current' : 'empty',
        coastal: y === 3,
        gateway: false,
        hasRiver: false,
        riverEdges: [],
      });
    }
  }
  return {
    serverTime: 1_700_000_000_000,
    previousSlotTaken: false,
    previousCityName: null,
    current: {
      offerId: 'offer_2',
      slotId: 'c_1_1_2',
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryId: 'c_1',
      countryName: '东海联邦',
      slotX: 1,
      slotY: 0,
      climate: 'temperate',
      flags: { coastal: false, gateway: false, confluence: false, inland: true },
      hasMountain: false,
      hasForest: true,
      hasNavigableRiver: false,
      terrainScore: 80,
      terrainFileId: 'terrain/c1/v1/c_1_1_2.bin.gz',
      terrainCacheKey: 'c_1_1_2_v1',
      terrainVersion: 1,
      heldUntil: 1_700_001_800_000,
      legacyStubs: [],
    },
    recentOffers: [],
    regionMini: {
      regionId: 'c_1_1',
      regionName: '青川地区',
      countryName: '东海联邦',
      climate: 'temperate',
      currentX: 1,
      currentY: 0,
      cells,
    },
    ...(withAdRuntime ? { adRuntime: buildAdRuntime({ videoMoneyAmount: undefined }) } : {}),
  };
}

describe('激励视频协议 v12（ad.ts）', () => {
  it('校验 adMode 与 adRuntime 全部字段并拒绝非法值', () => {
    expect(adModeSchema.options).toEqual(['fallback', 'ssv']);
    expect(adModeSchema.safeParse('invalid').success).toBe(false);

    const full = buildAdRuntime({
      adMode: 'ssv',
      disabledPurposes: ['video_money', 'reroll_slot'],
    });
    expect(adRuntimeSchema.parse(full)).toEqual(full);

    const withoutVideoMoney = buildAdRuntime({ videoMoneyAmount: undefined });
    delete (withoutVideoMoney as { videoMoneyAmount?: number }).videoMoneyAmount;
    expect(adRuntimeSchema.parse(withoutVideoMoney)).toEqual(withoutVideoMoney);

    expect(adRuntimeSchema.safeParse({ ...full, videoMoneyAmount: -1 }).success).toBe(false);
    expect(
      adRuntimeSchema.safeParse({ ...full, freeGrantRemaining: { video_money: -1 } }).success,
    ).toBe(false);
    expect(adRuntimeSchema.safeParse({ ...full, freeGrantLimits: { '': 5 } }).success).toBe(false);
    expect(
      adRuntimeSchema.safeParse({ ...full, freeGrantLimits: { ['k'.repeat(65)]: 5 } }).success,
    ).toBe(false);
    expect(
      adRuntimeSchema.safeParse({ ...full, disabledPurposes: ['unknown_purpose'] }).success,
    ).toBe(false);
  });

  it('校验 ad.begin 请求与响应（覆盖全部 7 种用途及 v11/v12 兼容）', () => {
    for (const purpose of adGrantPurposeSchema.options) {
      const minimal = {
        action: 'ad.begin' as const,
        protocolVersion: PROTOCOL_VERSION,
        purpose,
      };
      expect(adBeginRequestSchema.parse(minimal)).toEqual(minimal);
      expect(gameRequestSchema.parse(minimal)).toEqual(minimal);
    }

    const withTargets = {
      action: 'ad.begin' as const,
      protocolVersion: MIN_PROTOCOL_VERSION,
      purpose: 'speed_up_construction' as const,
      cityId: 'p_1_1',
      targetId: '42',
    };
    expect(gameRequestSchema.parse(withTargets)).toEqual(withTargets);

    const invalidReqs: unknown[] = [
      { action: 'ad.begin', protocolVersion: PROTOCOL_VERSION, purpose: 'invalid' },
      { action: 'ad.begin', protocolVersion: PROTOCOL_VERSION, purpose: 'video_money', cityId: '' },
      {
        action: 'ad.begin',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'video_money',
        targetId: '',
      },
      {
        action: 'ad.begin',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'video_money',
        targetId: 'x'.repeat(129),
      },
    ];
    for (const req of invalidReqs) {
      expect(adBeginRequestSchema.safeParse(req).success).toBe(false);
    }

    const beginRes = {
      serverTime: 1_700_000_000_000,
      adGrantId: 'ag_1',
      purpose: 'video_money' as const,
      targetId: 'p_1_1',
      adMode: 'fallback' as const,
      videoMoneyAmount: 2_500_000,
      freeGrantRemaining: { video_money: 4 },
    };
    expect(adBeginResultSchema.parse(beginRes)).toEqual(beginRes);
    expect(
      adBeginResultSchema.parse({
        serverTime: 1_700_000_000_000,
        adGrantId: 'ag_2',
        purpose: 'reroll_slot',
        targetId: '',
        adMode: 'ssv',
        freeGrantRemaining: {},
      }),
    ).toMatchObject({ adGrantId: 'ag_2', targetId: '' });
    expect(adBeginResultSchema.safeParse({ ...beginRes, adGrantId: '' }).success).toBe(false);
    expect(adBeginResultSchema.safeParse({ ...beginRes, videoMoneyAmount: -10 }).success).toBe(
      false,
    );
  });

  it('校验 ad.complete 请求与响应（含全部用途产出与 pending 状态）', () => {
    expect(adCompleteStatusSchema.options).toEqual(['executed', 'pending']);
    const req = {
      action: 'ad.complete' as const,
      protocolVersion: PROTOCOL_VERSION,
      adGrantId: 'ag_1',
    };
    expect(adCompleteRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(adCompleteRequestSchema.safeParse({ ...req, adGrantId: '' }).success).toBe(false);

    const pendingRes = {
      serverTime: 1_700_000_000_000,
      status: 'pending' as const,
      adGrantId: 'ag_1',
      purpose: 'video_money' as const,
      targetId: 'p_1_1',
      adRuntime: buildAdRuntime({ adMode: 'ssv' }),
    };
    expect(adCompleteResultSchema.parse(pendingRes)).toEqual(pendingRes);

    const fullExecutedRes = {
      serverTime: 1_700_000_001_000,
      status: 'executed' as const,
      adGrantId: 'ag_2',
      purpose: 'double_level_reward' as const,
      targetId: 'level_reward_p_1_2',
      credit: buildPendingCredit({
        id: 'level_reward_double:level_reward_p_1_2',
        seq: 3,
        source: 'level_reward_double',
        sourceId: 'level_reward_p_1_2',
        amount: 1_500_000,
      }),
      extraCredit: buildPendingCredit({
        id: 'level_reward:level_reward_p_1_2',
        seq: 2,
        source: 'level_reward',
        sourceId: 'level_reward_p_1_2',
        amount: 1_500_000,
      }),
      speedupSec: 1_800,
      slotPreview: buildSlotPreview(true),
      mail: buildLevelRewardMail(),
      mailVersion: 4,
      offlineDoubled: true,
      offlineExtended: false,
      cityEndEnqueued: false,
      adRuntime: buildAdRuntime(),
    };
    expect(adCompleteResultSchema.parse(fullExecutedRes)).toEqual(fullExecutedRes);

    expect(adCompleteResultSchema.safeParse({ ...pendingRes, status: 'expired' }).success).toBe(
      false,
    );
    expect(adCompleteResultSchema.safeParse({ ...pendingRes, speedupSec: 0 }).success).toBe(false);
  });

  it('校验 ad.freeClaim 请求与响应', () => {
    const req = {
      action: 'ad.freeClaim' as const,
      protocolVersion: PROTOCOL_VERSION,
      purpose: 'double_level_reward' as const,
      cityId: 'p_1_1',
      targetId: 'level_reward_p_1_2',
    };
    expect(adFreeClaimRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(
      adFreeClaimRequestSchema.safeParse({
        action: 'ad.freeClaim',
        protocolVersion: PROTOCOL_VERSION,
        purpose: 'unknown',
      }).success,
    ).toBe(false);

    const res = {
      serverTime: 1_700_000_000_000,
      freeGrantId: 'p_1_double_level_reward_2026-12-28_1',
      purpose: 'double_level_reward' as const,
      targetId: 'level_reward_p_1_2',
      credit: buildPendingCredit({
        id: 'level_reward_double:level_reward_p_1_2',
        seq: 3,
        source: 'level_reward_double',
        sourceId: 'level_reward_p_1_2',
        amount: 1_500_000,
      }),
      extraCredit: buildPendingCredit({
        id: 'level_reward:level_reward_p_1_2',
        seq: 2,
        source: 'level_reward',
        sourceId: 'level_reward_p_1_2',
        amount: 1_500_000,
      }),
      mail: buildLevelRewardMail(),
      mailVersion: 5,
      adRuntime: buildAdRuntime(),
    };
    expect(adFreeClaimResultSchema.parse(res)).toEqual(res);
    expect(adFreeClaimResultSchema.safeParse({ ...res, freeGrantId: '' }).success).toBe(false);
  });

  it('校验 ad.status 请求与响应（覆盖 pending/executed/expired 三态）', () => {
    expect(adGrantStatusSchema.options).toEqual(['pending', 'executed', 'expired']);
    const req = {
      action: 'ad.status' as const,
      protocolVersion: PROTOCOL_VERSION,
      adGrantId: 'ag_9',
    };
    expect(adStatusRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(adStatusRequestSchema.safeParse({ ...req, adGrantId: 'a'.repeat(129) }).success).toBe(
      false,
    );

    for (const status of adGrantStatusSchema.options) {
      const res = {
        serverTime: 1_700_000_000_000,
        status,
        adGrantId: 'ag_9',
        purpose: 'end_city' as const,
        targetId: 'p_1_1',
        cityEndEnqueued: status === 'executed',
        adRuntime: buildAdRuntime({ adMode: 'ssv' }),
      };
      expect(adStatusResultSchema.parse(res)).toEqual(res);
    }
    expect(
      adStatusResultSchema.safeParse({
        serverTime: 1_700_000_000_000,
        status: 'cancelled',
        adGrantId: 'ag_9',
        purpose: 'end_city',
        targetId: 'p_1_1',
        adRuntime: buildAdRuntime(),
      }).success,
    ).toBe(false);
  });

  it('enter、city.sync 与 slot.preview/slot.select 响应均支持可选 adRuntime 且兼容 v11 缺省', () => {
    const adRuntime = buildAdRuntime();

    const enterBase = {
      playerId: 'p_1',
      serverTime: 1_700_000_000_000,
      configVersion: 1,
      requiredPrivacyVersion: 1,
      privacyVersion: 1,
      avatarId: 1,
      nickname: null,
      newPlayerPaused: false,
      state: 'new' as const,
    };
    expect(enterResultSchema.parse(enterBase)).toEqual(enterBase);
    expect(enterResultSchema.parse({ ...enterBase, adRuntime })).toEqual({
      ...enterBase,
      adRuntime,
    });

    const syncBase = {
      serverTime: 1_700_000_000_000,
      syncSeq: 1,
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
      freeGrantRemaining: { video_money: 5 },
      gameDate: 1,
      immediateOpResults: [],
      syncIntervalSec: 120,
    };
    expect(citySyncResultSchema.parse(syncBase)).toEqual(syncBase);
    expect(citySyncResultSchema.parse({ ...syncBase, adRuntime })).toEqual({
      ...syncBase,
      adRuntime,
    });

    const previewWithout = buildSlotPreview(false);
    const previewWith = buildSlotPreview(true);
    expect(slotPreviewResultSchema.parse(previewWithout)).toEqual(previewWithout);
    expect(slotPreviewResultSchema.parse(previewWith)).toEqual(previewWith);
    expect(slotSelectResultSchema.parse(previewWith)).toEqual(previewWith);
  });
});
