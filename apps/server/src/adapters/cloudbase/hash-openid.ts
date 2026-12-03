import { createHmac } from 'node:crypto';
import type { OpenidHasher } from '../../modules/identity/repository/identity-repository';

const SALT_ENV_NAME = 'OPENID_HASH_SALT';

/** 从云函数环境变量读取加盐密钥，生成 HMAC-SHA256 的 openid 哈希函数。 */
export function createCloudbaseOpenidHasher(
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpenidHasher {
  const salt = env[SALT_ENV_NAME]?.trim() ?? '';
  if (salt.length === 0) {
    throw new Error(`缺少环境变量 ${SALT_ENV_NAME}`);
  }

  return (openid) => createHmac('sha256', salt).update(openid).digest('hex');
}
