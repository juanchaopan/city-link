import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import type { OpenidCipher } from '../../modules/shared';

const SALT_ENV_NAME = 'OPENID_HASH_SALT';
const KEY_DOMAIN_PREFIX = 'city-link:wx_notify_openid_enc:';
const CIPHER_VERSION = 'v1';
const IV_BYTES = 12;
const AUTH_TAG_BYTES = 16;
const HEX_PATTERN = /^[0-9a-f]+$/i;

function deriveAes256Key(salt: string): Buffer {
  return createHash('sha256').update(`${KEY_DOMAIN_PREFIX}${salt}`, 'utf8').digest();
}

function isValidHex(text: string, expectedBytes?: number): boolean {
  if (expectedBytes !== undefined && text.length !== expectedBytes * 2) return false;
  if (text.length % 2 !== 0) return false;
  return text.length === 0 || HEX_PATTERN.test(text);
}

/** 基于给定盐值构造 AES-256-GCM 加解密器（密文格式 `v1:<ivHex>:<tagHex>:<cipherHex>`）。 */
export function createAesGcmOpenidCipher(salt: string): OpenidCipher {
  const trimmed = salt.trim();
  if (trimmed.length === 0) {
    throw new Error(`缺少环境变量 ${SALT_ENV_NAME}`);
  }
  const key = deriveAes256Key(trimmed);

  return {
    encrypt(openid: string): string {
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: AUTH_TAG_BYTES });
      const encrypted = Buffer.concat([cipher.update(openid, 'utf8'), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${CIPHER_VERSION}:${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
    },

    decrypt(cipherText: string): string | null {
      const parts = cipherText.split(':');
      if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) return null;
      const [, ivHex, tagHex, bodyHex] = parts;
      if (
        !ivHex ||
        !tagHex ||
        bodyHex === undefined ||
        !isValidHex(ivHex, IV_BYTES) ||
        !isValidHex(tagHex, AUTH_TAG_BYTES) ||
        !isValidHex(bodyHex)
      ) {
        return null;
      }
      try {
        const iv = Buffer.from(ivHex, 'hex');
        const tag = Buffer.from(tagHex, 'hex');
        const body = Buffer.from(bodyHex, 'hex');
        const decipher = createDecipheriv('aes-256-gcm', key, iv, {
          authTagLength: AUTH_TAG_BYTES,
        });
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(body), decipher.final()]).toString('utf8');
      } catch {
        return null;
      }
    },
  };
}

/** 从云函数环境变量 `OPENID_HASH_SALT` 派生密钥，创建云开发订阅消息 openid 密文加解密器。 */
export function createCloudbaseOpenidCipher(
  env: Readonly<Record<string, string | undefined>> = process.env,
): OpenidCipher {
  return createAesGcmOpenidCipher(env[SALT_ENV_NAME] ?? '');
}
