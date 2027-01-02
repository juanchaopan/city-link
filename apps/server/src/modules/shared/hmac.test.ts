import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  buildAdminSigningString,
  canonicalJsonStringify,
  constantTimeEqualHex,
  hmacSha256Hex,
  sha256Hex,
  signAdminRequest,
  utf8ByteLength,
} from './hmac';

describe('纯 TS SHA-256、HMAC-SHA256 与规范化 JSON 签名工具', () => {
  it('sha256Hex 与 Node crypto.createHash(sha256) 对齐（含空串、中文、emoji、长文本）', () => {
    const vectors = [
      '',
      'abc',
      'hello city-link',
      '城市首席规划师 🏙️🚇',
      'x'.repeat(55),
      'x'.repeat(56),
      'x'.repeat(64),
      'a'.repeat(1_500),
    ];
    for (const input of vectors) {
      const expected = createHash('sha256').update(input, 'utf8').digest('hex');
      expect(sha256Hex(input)).toBe(expected);
    }
  });

  it('hmacSha256Hex 与 Node crypto.createHmac(sha256) 对齐（含短密钥、超 64 字节长密钥与多字节 UTF-8）', () => {
    const cases: readonly [string, string][] = [
      ['short-key', ''],
      ['admin-secret-key-123456', 'admin\n1700000000000\nnonce-12345678\nops.getStatus\nabcdef'],
      ['中文密钥🔑', '消息内容-中文-🚀'],
      ['k'.repeat(64), 'exact-block-key'],
      ['k'.repeat(131), 'long-key-exceeding-64-bytes-hashed-first'],
    ];
    for (const [secret, message] of cases) {
      const expected = createHmac('sha256', secret).update(message, 'utf8').digest('hex');
      expect(hmacSha256Hex(secret, message)).toBe(expected);
    }
  });

  it('canonicalJsonStringify 递归按字典序稳定排序并跳过 undefined 字段', () => {
    const a = {
      z: 1,
      a: { d: true, b: [1, undefined, { y: '2', x: null }], c: undefined },
      skip: undefined,
    };
    const b = {
      a: { b: [1, undefined, { x: null, y: '2' }], d: true },
      z: 1,
    };
    expect(canonicalJsonStringify(a)).toBe(
      '{"a":{"b":[1,null,{"x":null,"y":"2"}],"d":true},"z":1}',
    );
    expect(canonicalJsonStringify(a)).toBe(canonicalJsonStringify(b));
  });

  it('constantTimeEqualHex 严格比对长度与每一位字符', () => {
    const digest = sha256Hex('sample');
    expect(constantTimeEqualHex(digest, digest)).toBe(true);
    expect(constantTimeEqualHex(digest, `${digest.slice(0, -1)}0`)).toBe(false);
    expect(constantTimeEqualHex(digest, digest.slice(0, -1))).toBe(false);
    expect(constantTimeEqualHex('', '')).toBe(true);
  });

  it('signAdminRequest 生成与字段顺序无关且移除顶层 adminAuth 的规范签名', () => {
    const secret = 'ops-hmac-test-secret-key';
    const payloadA = {
      protocolVersion: 17,
      action: 'ops.setSwitch',
      key: 'invite_enabled',
      value: false,
    };
    const payloadB = {
      value: false,
      key: 'invite_enabled',
      action: 'ops.setSwitch',
      protocolVersion: 17,
    };
    const signedA = signAdminRequest(payloadA, {
      secret,
      timestamp: 1_750_000_000_000,
      nonce: 'nonce_abcdefgh',
    });
    const signedB = signAdminRequest(payloadB, {
      secret,
      timestamp: 1_750_000_000_000,
      nonce: 'nonce_abcdefgh',
    });
    expect(signedA.adminAuth.signature).toBe(signedB.adminAuth.signature);
    expect(signedA.adminAuth.signature).toMatch(/^[0-9a-f]{64}$/);

    // 传入已包含 adminAuth 的对象重新构造签名原串，结果保持完全一致
    const s1 = buildAdminSigningString(payloadA, {
      actor: 'admin',
      timestamp: 1_750_000_000_000,
      nonce: 'nonce_abcdefgh',
      action: 'ops.setSwitch',
    });
    const s2 = buildAdminSigningString(signedA, {
      actor: 'admin',
      timestamp: 1_750_000_000_000,
      nonce: 'nonce_abcdefgh',
      action: 'ops.setSwitch',
    });
    expect(s1).toBe(s2);
    expect(utf8ByteLength('城市A🚀')).toBe(11);
  });

  it('顶层 __proto__ 属性保留为自有键参与规范化排序与哈希计算，严禁因原型赋值被静默丢弃', () => {
    const params = {
      actor: 'admin',
      timestamp: 1_750_000_000_000,
      nonce: 'nonce_proto_0001',
      action: 'ops.getStatus',
    };
    const base = JSON.parse('{"protocolVersion":17,"action":"ops.getStatus"}') as Record<
      string,
      unknown
    >;
    const withNullProto = JSON.parse(
      '{"__proto__":null,"protocolVersion":17,"action":"ops.getStatus"}',
    ) as Record<string, unknown>;
    const withObjProto = JSON.parse(
      '{"__proto__":{"evil":true},"protocolVersion":17,"action":"ops.getStatus"}',
    ) as Record<string, unknown>;

    const sBase = buildAdminSigningString(base, params);
    const sNull = buildAdminSigningString(withNullProto, params);
    const sObj = buildAdminSigningString(withObjProto, params);

    expect(sNull).not.toBe(sBase);
    expect(sObj).not.toBe(sBase);
    expect(sObj).not.toBe(sNull);

    // 验证 __proto__ 按字典序排在 action 之前（ASCII '_' = 95 < 'a' = 97）
    const nullProtoMap = Object.create(null) as Record<string, unknown>;
    nullProtoMap.action = 'ops.getStatus';
    Object.defineProperty(nullProtoMap, '__proto__', { value: null, enumerable: true });
    expect(canonicalJsonStringify(nullProtoMap)).toBe(
      '{"__proto__":null,"action":"ops.getStatus"}',
    );
  });
});
