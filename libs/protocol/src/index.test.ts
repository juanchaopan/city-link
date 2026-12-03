import { describe, expect, it } from 'vitest';
import {
  enterResultSchema,
  errorCodeSchema,
  gameRequestSchema,
  gameResponseSchema,
  MIN_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  requestEnvelopeSchema,
  RETRYABLE_ERRORS,
} from './index';

describe('游戏协议', () => {
  it('协议版本为 2 且最低兼容版本为 1', () => {
    expect(PROTOCOL_VERSION).toBe(2);
    expect(MIN_PROTOCOL_VERSION).toBe(1);
    expect(PROTOCOL_VERSION).toBeGreaterThanOrEqual(MIN_PROTOCOL_VERSION);

    const legacyPing = { action: 'ping', protocolVersion: 1 };
    expect(gameRequestSchema.parse(legacyPing)).toEqual(legacyPing);
    expect(legacyPing.protocolVersion).toBeGreaterThanOrEqual(MIN_PROTOCOL_VERSION);

    const outdatedEnvelope = requestEnvelopeSchema.parse({ action: 'ping', protocolVersion: 0 });
    expect(outdatedEnvelope.protocolVersion).toBeLessThan(MIN_PROTOCOL_VERSION);
    expect(requestEnvelopeSchema.safeParse({ action: 'ping', protocolVersion: -1 }).success).toBe(
      false,
    );
  });

  it('接受带协议版本的 ping 与 enter 请求', () => {
    const pingRequest = { action: 'ping', protocolVersion: PROTOCOL_VERSION };
    const enterRequest = { action: 'enter', protocolVersion: PROTOCOL_VERSION };

    expect(gameRequestSchema.parse(pingRequest)).toEqual(pingRequest);
    expect(gameRequestSchema.parse(enterRequest)).toEqual(enterRequest);
  });

  it('拒绝未知 action 和缺少版本的请求', () => {
    expect(gameRequestSchema.safeParse({ action: 'drop', protocolVersion: 1 }).success).toBe(false);
    expect(
      gameRequestSchema.safeParse({ action: 'drop', protocolVersion: PROTOCOL_VERSION }).success,
    ).toBe(false);
    expect(gameRequestSchema.safeParse({ action: 'ping' }).success).toBe(false);
    expect(gameRequestSchema.safeParse({ action: 'enter' }).success).toBe(false);
  });

  it('校验 enter 返回结果', () => {
    const valid = { playerId: 'p_1', serverTime: 1000 };

    expect(enterResultSchema.parse(valid)).toEqual(valid);
    expect(enterResultSchema.safeParse({ playerId: '', serverTime: 1000 }).success).toBe(false);
    expect(enterResultSchema.safeParse({ playerId: 'p_1', serverTime: '1000' }).success).toBe(
      false,
    );
  });

  it('不认识的 action 也能读出协议版本', () => {
    const envelope = requestEnvelopeSchema.parse({ action: 'removed', protocolVersion: 0 });
    expect(envelope.protocolVersion).toBe(0);
  });

  it('识别 UNAUTHORIZED 且不将其加入可重试错误列表', () => {
    expect(errorCodeSchema.parse('UNAUTHORIZED')).toBe('UNAUTHORIZED');
    expect(RETRYABLE_ERRORS).toEqual(['INTERNAL']);
    expect(RETRYABLE_ERRORS).not.toContain('UNAUTHORIZED');
  });

  it('区分成功和失败的响应', () => {
    const success = { ok: true, data: { serverTime: 1 }, requestId: 'a' };
    const failure = { ok: false, code: 'INTERNAL', requestId: 'b' };
    const unauthorized = { ok: false, code: 'UNAUTHORIZED', requestId: 'u' };

    expect(gameResponseSchema.parse(success)).toEqual(success);
    expect(gameResponseSchema.parse(failure)).toEqual(failure);
    expect(gameResponseSchema.parse(unauthorized)).toEqual(unauthorized);
    expect(gameResponseSchema.safeParse({ ok: false, requestId: 'c' }).success).toBe(false);
  });
});
