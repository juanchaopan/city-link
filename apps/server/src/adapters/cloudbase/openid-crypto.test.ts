import { describe, expect, it } from 'vitest';
import { createMemoryOpenidCipher } from '../memory/openid-crypto';
import { createAesGcmOpenidCipher, createCloudbaseOpenidCipher } from './openid-crypto';

describe('wx_notify_quota openid_enc 加解密', () => {
  it('CloudBase AES-256-GCM 使用随机 IV、绝不含明文、支持往返解密并拒绝篡改与错盐', () => {
    const cipher = createAesGcmOpenidCipher('test-salt-2026');
    const otherCipher = createAesGcmOpenidCipher('another-salt-2026');
    const plain = 'oWx_secret_openid_123456_中文';

    const enc1 = cipher.encrypt(plain);
    const enc2 = cipher.encrypt(plain);
    expect(enc1).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(enc2).toMatch(/^v1:[0-9a-f]{24}:[0-9a-f]{32}:[0-9a-f]+$/);
    expect(enc1).not.toBe(enc2);
    expect(enc1).not.toContain(plain);
    expect(enc1).not.toContain('oWx_secret');

    expect(cipher.decrypt(enc1)).toBe(plain);
    expect(cipher.decrypt(enc2)).toBe(plain);
    expect(otherCipher.decrypt(enc1)).toBeNull();

    // 篡改 tag 或密文任意字节 -> 认证失败返回 null
    const [ver = '', ivHex = '', tagHex = '', bodyHex = ''] = enc1.split(':');
    const flippedTag = `${tagHex.startsWith('0') ? '1' : '0'}${tagHex.slice(1)}`;
    const flippedBody = `${bodyHex.startsWith('0') ? '1' : '0'}${bodyHex.slice(1)}`;
    expect(cipher.decrypt(`${ver}:${ivHex}:${flippedTag}:${bodyHex}`)).toBeNull();
    expect(cipher.decrypt(`${ver}:${ivHex}:${tagHex}:${flippedBody}`)).toBeNull();
    expect(cipher.decrypt('invalid-format')).toBeNull();
    expect(cipher.decrypt('v2:00:00:00')).toBeNull();
  });

  it('createCloudbaseOpenidCipher 读取 OPENID_HASH_SALT，缺失时抛错', () => {
    expect(() => createCloudbaseOpenidCipher({})).toThrow('OPENID_HASH_SALT');
    const cipher = createCloudbaseOpenidCipher({ OPENID_HASH_SALT: 'env-salt' });
    const enc = cipher.encrypt('wx-user-01');
    expect(cipher.decrypt(enc)).toBe('wx-user-01');
  });

  it('内存适配器纯 JS 加解密器不落明文并拒绝篡改', () => {
    const cipher = createMemoryOpenidCipher('mem-salt');
    const plain = 'openid-local-secret-99';
    const enc1 = cipher.encrypt(plain);
    const enc2 = cipher.encrypt(plain);
    expect(enc1).not.toBe(enc2);
    expect(enc1).not.toContain(plain);
    expect(cipher.decrypt(enc1)).toBe(plain);
    expect(cipher.decrypt(enc2)).toBe(plain);
    expect(cipher.decrypt(`${enc1}ff`)).toBeNull();
  });
});
