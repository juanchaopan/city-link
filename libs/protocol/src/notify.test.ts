import { describe, expect, it } from 'vitest';
import {
  gameRequestSchema,
  MAX_NOTIFY_SUBSCRIBE_TEMPLATES,
  MIN_PROTOCOL_VERSION,
  notifyQuotasSchema,
  notifySubscribeRequestSchema,
  notifySubscribeResultSchema,
  notifyTemplateSchema,
  PROTOCOL_VERSION,
} from './index';

describe('微信订阅消息协议 v10（notify.ts）', () => {
  it('校验 notify.subscribe 模板枚举、请求长度边界（1..8）与 v9 兼容', () => {
    expect(MAX_NOTIFY_SUBSCRIBE_TEMPLATES).toBe(8);
    expect(notifyTemplateSchema.options).toEqual(['border_deadline', 'bankrupt_deadline']);

    const req = {
      protocolVersion: PROTOCOL_VERSION,
      action: 'notify.subscribe' as const,
      acceptedTemplates: ['border_deadline' as const, 'bankrupt_deadline' as const],
    };
    expect(notifySubscribeRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse(req)).toEqual(req);
    expect(gameRequestSchema.parse({ ...req, protocolVersion: MIN_PROTOCOL_VERSION })).toEqual({
      ...req,
      protocolVersion: MIN_PROTOCOL_VERSION,
    });

    const maxTemplates = Array.from({ length: MAX_NOTIFY_SUBSCRIBE_TEMPLATES }, (_, idx) =>
      idx % 2 === 0 ? ('border_deadline' as const) : ('bankrupt_deadline' as const),
    );
    expect(
      notifySubscribeRequestSchema.safeParse({ ...req, acceptedTemplates: maxTemplates }).success,
    ).toBe(true);

    for (const badReq of [
      { ...req, acceptedTemplates: [] },
      { ...req, acceptedTemplates: [...maxTemplates, 'border_deadline'] },
      { ...req, acceptedTemplates: ['unknown_template'] },
      { protocolVersion: PROTOCOL_VERSION, action: 'notify.subscribe' },
    ]) {
      expect(notifySubscribeRequestSchema.safeParse(badReq).success).toBe(false);
    }
  });

  it('校验 notify.subscribe 响应配额非负整数边界', () => {
    const validRes = {
      serverTime: 1_700_000_000_000,
      quotas: {
        borderDeadline: 3,
        bankruptDeadline: 0,
      },
    };
    expect(notifySubscribeResultSchema.parse(validRes)).toEqual(validRes);
    expect(notifyQuotasSchema.parse(validRes.quotas)).toEqual(validRes.quotas);

    for (const badRes of [
      { ...validRes, serverTime: -1 },
      { ...validRes, quotas: { borderDeadline: -1, bankruptDeadline: 0 } },
      { ...validRes, quotas: { borderDeadline: 0, bankruptDeadline: 1.5 } },
      { ...validRes, quotas: { borderDeadline: 1 } },
    ]) {
      expect(notifySubscribeResultSchema.safeParse(badRes).success).toBe(false);
    }
  });
});
