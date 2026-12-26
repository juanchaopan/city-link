import { describe, expect, it } from 'vitest';
import {
  gameRequestSchema,
  levelUpRequestSchema,
  levelUpResultSchema,
  mailCategorySchema,
  mailClaimRewardRequestSchema,
  mailClaimRewardResultSchema,
  mailItemSchema,
  mailKindSchema,
  mailListRequestSchema,
  mailListResultSchema,
  mailMarkReadRequestSchema,
  mailMarkReadResultSchema,
  mailPayloadSchema,
  MAX_MAIL_LIST_LIMIT,
  MAX_MAIL_MARK_READ_IDS,
  MAX_MAIL_PAYLOAD_KEY_LENGTH,
  MAX_MAIL_PAYLOAD_KEYS,
  MAX_MAIL_PAYLOAD_STRING_LENGTH,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  taxRateByClassSchema,
  type MailItem,
  type MailKind,
} from './index';

function buildRewardMail(overrides: Partial<MailItem> = {}): MailItem {
  return {
    id: 'level_reward_p_1_2',
    category: 'pending',
    kind: 'level_reward',
    payload: { level: 2, money: 500_000 },
    createdAt: 1_700_000_000_000,
    readAt: null,
    resolvedAt: null,
    expiresAt: null,
    rewardClaimed: false,
    ...overrides,
  };
}

describe('协议 v9 等级升级、四类税率与站内信契约', () => {
  it('四类税率档位 taxRateByClassSchema 复用低/正常/高三档并拒绝缺字段或非法档位', () => {
    const valid = {
      residential: 'low' as const,
      commercial: 'normal' as const,
      industrial: 'high' as const,
      agricultural: 'normal' as const,
    };
    expect(taxRateByClassSchema.parse(valid)).toEqual(valid);
    expect(taxRateByClassSchema.safeParse({ ...valid, residential: 'extreme' }).success).toBe(
      false,
    );
    expect(
      taxRateByClassSchema.safeParse({
        residential: 'normal',
        commercial: 'normal',
        industrial: 'normal',
      }).success,
    ).toBe(false);
  });

  it('校验 level.up 请求与响应的合法边界与非法输入', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'level.up' as const,
      cityId: 'p_1_1',
      sessionId: 'sess_1',
    };
    expect(levelUpRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);

    // 兼容上一版协议号（v8）
    const v8Req = { ...req, protocolVersion: MIN_PROTOCOL_VERSION };
    expect(gameRequestSchema.parse(v8Req)).toEqual(v8Req);

    for (const bad of [
      { ...req, cityId: '' },
      { ...req, sessionId: '' },
      { ...req, cityId: 'c'.repeat(129) },
      { ...req, sessionId: 's'.repeat(129) },
    ]) {
      expect(levelUpRequestSchema.safeParse(bad).success).toBe(false);
    }

    const grantedResult = {
      serverTime: 1_700_000_000_000,
      level: 2,
      xp: 120,
      xpTotal: 120,
      rewardGranted: true,
      rewardMoney: 500_000,
      rewardMailId: 'level_reward_p_1_2',
      mailVersion: 1,
    };
    expect(levelUpResultSchema.parse(grantedResult)).toEqual(grantedResult);

    const noRewardResult = {
      serverTime: 1_700_000_000_000,
      level: 10,
      xp: 100_000,
      xpTotal: 120_000,
      rewardGranted: false,
      rewardMoney: 0,
      rewardMailId: null,
      mailVersion: 5,
    };
    expect(levelUpResultSchema.parse(noRewardResult)).toEqual(noRewardResult);

    // 等级越界（0 / 11）、负数经验或奖励字段前后不一致均被拒绝
    for (const badRes of [
      { ...grantedResult, level: 0 },
      { ...grantedResult, level: 11 },
      { ...grantedResult, xp: -1 },
      { ...grantedResult, xpTotal: -1 },
      { ...grantedResult, rewardMoney: -1 },
      { ...grantedResult, mailVersion: -1 },
      { ...grantedResult, rewardGranted: true, rewardMailId: null },
      { ...noRewardResult, rewardGranted: false, rewardMoney: 100 },
      { ...noRewardResult, rewardGranted: false, rewardMailId: 'level_reward_p_1_10' },
    ]) {
      expect(levelUpResultSchema.safeParse(badRes).success).toBe(false);
    }
  });

  it('校验站内信分类、全部 10 种类型、分类匹配及附加数据体积上限', () => {
    expect(mailCategorySchema.options).toEqual(['pending', 'notice']);
    const pendingKinds: readonly MailKind[] = ['level_reward', 'border_stub', 'friend_request'];
    const noticeKinds: readonly MailKind[] = [
      'neighbor_connected',
      'neighbor_removed',
      'neighbor_ended',
      'neighbor_moved_in',
      'legacy_stub_started',
      'protection_ending',
      'announcement',
    ];
    expect(mailKindSchema.options).toEqual([...pendingKinds, ...noticeKinds]);

    for (const kind of pendingKinds) {
      const item = buildRewardMail({ id: `mail_${kind}`, category: 'pending', kind });
      expect(mailItemSchema.parse(item)).toEqual(item);
      // 待处理类型放入通知栏必须被拒
      expect(mailItemSchema.safeParse({ ...item, category: 'notice' }).success).toBe(false);
    }

    for (const kind of noticeKinds) {
      const item: MailItem = {
        id: `mail_${kind}`,
        category: 'notice',
        kind,
        payload: { title: '系统通知', body: '内容文本', x: 12, urgent: false, extra: null },
        createdAt: 1_700_000_000_000,
        readAt: 1_700_000_005_000,
        resolvedAt: null,
        expiresAt: 1_702_592_000_000,
      };
      expect(mailItemSchema.parse(item)).toEqual(item);
      // 通知类型放入待处理栏必须被拒
      expect(mailItemSchema.safeParse({ ...item, category: 'pending' }).success).toBe(false);
    }

    // 附加数据边界：刚好达到上限允许，超出键数/键长/值长或含嵌套对象/NaN 被拒
    const maxPayload: Record<string, string> = {};
    for (let i = 0; i < MAX_MAIL_PAYLOAD_KEYS; i += 1) {
      maxPayload[`k_${String(i)}`] = 'v';
    }
    expect(mailPayloadSchema.safeParse(maxPayload).success).toBe(true);
    expect(mailPayloadSchema.safeParse({ ...maxPayload, overflow: 'x' }).success).toBe(false);
    expect(
      mailPayloadSchema.safeParse({ ['k'.repeat(MAX_MAIL_PAYLOAD_KEY_LENGTH)]: 'ok' }).success,
    ).toBe(true);
    expect(
      mailPayloadSchema.safeParse({ ['k'.repeat(MAX_MAIL_PAYLOAD_KEY_LENGTH + 1)]: 'no' }).success,
    ).toBe(false);
    expect(
      mailPayloadSchema.safeParse({ body: 'a'.repeat(MAX_MAIL_PAYLOAD_STRING_LENGTH) }).success,
    ).toBe(true);
    expect(
      mailPayloadSchema.safeParse({ body: 'a'.repeat(MAX_MAIL_PAYLOAD_STRING_LENGTH + 1) }).success,
    ).toBe(false);
    expect(mailPayloadSchema.safeParse({ nested: { a: 1 } }).success).toBe(false);
    expect(mailPayloadSchema.safeParse({ badNum: Number.POSITIVE_INFINITY }).success).toBe(false);
    expect(mailPayloadSchema.safeParse({ '': 'empty-key' }).success).toBe(false);
  });

  it('校验 mail.list 请求与响应的合法边界与非法输入', () => {
    expect(MAX_MAIL_LIST_LIMIT).toBe(100);

    const minimalReq = { protocolVersion: PROTOCOL_VERSION, action: 'mail.list' as const };
    const filteredReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'mail.list' as const,
      category: 'pending' as const,
      limit: MAX_MAIL_LIST_LIMIT,
    };
    expect(gameRequestSchema.parse(minimalReq)).toEqual(minimalReq);
    expect(gameRequestSchema.parse(filteredReq)).toEqual(filteredReq);
    expect(mailListRequestSchema.safeParse({ ...minimalReq, limit: 1 }).success).toBe(true);

    for (const badReq of [
      { ...minimalReq, category: 'archive' },
      { ...minimalReq, limit: 0 },
      { ...minimalReq, limit: MAX_MAIL_LIST_LIMIT + 1 },
      { ...minimalReq, limit: 1.5 },
    ]) {
      expect(mailListRequestSchema.safeParse(badReq).success).toBe(false);
    }

    const res = {
      serverTime: 1_700_000_000_000,
      items: [buildRewardMail()],
      pendingCount: 1,
      unreadNoticeCount: 2,
      mailVersion: 3,
    };
    expect(mailListResultSchema.parse(res)).toEqual(res);

    const tooManyItems = Array.from({ length: MAX_MAIL_LIST_LIMIT + 1 }, (_, i) =>
      buildRewardMail({ id: `m_${String(i)}` }),
    );
    expect(mailListResultSchema.safeParse({ ...res, items: tooManyItems }).success).toBe(false);
    expect(mailListResultSchema.safeParse({ ...res, pendingCount: -1 }).success).toBe(false);
  });

  it('校验 mail.markRead 请求与响应的合法边界与非法输入', () => {
    expect(MAX_MAIL_MARK_READ_IDS).toBe(50);

    const maxIds = Array.from({ length: MAX_MAIL_MARK_READ_IDS }, (_, i) => `mail_${String(i)}`);
    const validReq = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'mail.markRead' as const,
      mailIds: maxIds,
    };
    expect(gameRequestSchema.parse(validReq)).toEqual(validReq);

    for (const badReq of [
      { ...validReq, mailIds: [] },
      { ...validReq, mailIds: [''] },
      { ...validReq, mailIds: [...maxIds, 'overflow'] },
      { ...validReq, mailIds: ['m'.repeat(129)] },
    ]) {
      expect(mailMarkReadRequestSchema.safeParse(badReq).success).toBe(false);
    }

    const validRes = {
      serverTime: 1_700_000_000_000,
      updatedIds: ['mail_0', 'mail_1'],
      mailVersion: 4,
    };
    expect(mailMarkReadResultSchema.parse(validRes)).toEqual(validRes);
    expect(
      mailMarkReadResultSchema.safeParse({ ...validRes, updatedIds: [...maxIds, 'overflow'] })
        .success,
    ).toBe(false);
  });

  it('校验 mail.claimReward 请求与响应的合法边界与非法输入', () => {
    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'mail.claimReward' as const,
      mailId: 'level_reward_p_1_2',
    };
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(mailClaimRewardRequestSchema.safeParse({ ...req, mailId: '' }).success).toBe(false);
    expect(
      mailClaimRewardRequestSchema.safeParse({ ...req, mailId: 'm'.repeat(129) }).success,
    ).toBe(false);

    const claimedMail = buildRewardMail({
      readAt: 1_700_000_010_000,
      resolvedAt: 1_700_000_010_000,
      expiresAt: 1_702_592_010_000,
      rewardClaimed: true,
    });
    const res = {
      serverTime: 1_700_000_010_000,
      alreadyClaimed: false,
      credit: {
        id: 'level_reward:level_reward_p_1_2',
        seq: 2,
        source: 'level_reward' as const,
        sourceId: 'level_reward_p_1_2',
        amount: 500_000,
        gameDate: 5,
        createdAt: 1_700_000_010_000,
      },
      mail: claimedMail,
      mailVersion: 2,
    };
    expect(mailClaimRewardResultSchema.parse(res)).toEqual(res);
    const resWithCityId = {
      ...res,
      credit: { ...res.credit, cityId: 'p_1_1' },
    };
    expect(mailClaimRewardResultSchema.parse(resWithCityId)).toEqual(resWithCityId);
    expect(
      mailClaimRewardResultSchema.safeParse({ ...res, credit: { ...res.credit, cityId: '' } })
        .success,
    ).toBe(false);
    expect(mailClaimRewardResultSchema.parse({ ...res, alreadyClaimed: true })).toEqual({
      ...res,
      alreadyClaimed: true,
    });
    expect(
      mailClaimRewardResultSchema.safeParse({ ...res, credit: { ...res.credit, seq: 0 } }).success,
    ).toBe(false);
  });
});
