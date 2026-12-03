import { describe, expect, it } from 'vitest';
import { createCloudbaseOpenidHasher } from './hash-openid';

describe('云开发 openid 加盐哈希', () => {
  it('缺少或空白 OPENID_HASH_SALT 时抛出明确错误', () => {
    expect(() => createCloudbaseOpenidHasher({})).toThrow('缺少环境变量 OPENID_HASH_SALT');
    expect(() => createCloudbaseOpenidHasher({ OPENID_HASH_SALT: '   ' })).toThrow(
      '缺少环境变量 OPENID_HASH_SALT',
    );
  });

  it('相同盐值和 openid 结果确定，不同盐值不同且不含原 openid', () => {
    const hashA = createCloudbaseOpenidHasher({ OPENID_HASH_SALT: 'salt-a' });
    const hashA2 = createCloudbaseOpenidHasher({ OPENID_HASH_SALT: '  salt-a  ' });
    const hashB = createCloudbaseOpenidHasher({ OPENID_HASH_SALT: 'salt-b' });

    const openid = 'o-secret-openid-123';
    const digestA = hashA(openid);
    const digestA2 = hashA2(openid);
    const digestB = hashB(openid);

    expect(digestA).toBe(digestA2);
    expect(digestA).not.toBe(digestB);
    expect(digestA).toMatch(/^[0-9a-f]{64}$/);
    expect(digestA).not.toContain(openid);
  });
});
