import type { OpenidCipher } from '../../modules/shared';

const CIPHER_VERSION = 'v1_mem';
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const HEX_PATTERN = /^[0-9a-f]+$/i;

function fnv32Bytes(bytes: Uint8Array, seed: number): number {
  let hash = seed >>> 0;
  for (const byte of bytes) {
    hash ^= byte;
    hash = Math.imul(hash, FNV_PRIME) >>> 0;
  }
  return hash >>> 0;
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder().decode(bytes);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (const b of bytes) {
    out += b.toString(16).padStart(2, '0');
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || (hex.length > 0 && !HEX_PATTERN.test(hex))) return null;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function xorKeystream(data: Uint8Array, keySeed: number, nonce: number): Uint8Array {
  const out = new Uint8Array(data.length);
  let state = (keySeed ^ nonce ^ 0x9e3779b9) >>> 0;
  for (let i = 0; i < data.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    out[i] = (data[i] ?? 0) ^ ((state >>> 16) & 0xff);
  }
  return out;
}

function computeTag(keySeed: number, nonce: number, body: Uint8Array): string {
  const h1 = fnv32Bytes(body, (keySeed ^ nonce) >>> 0);
  const h2 = fnv32Bytes(body, (Math.imul(keySeed, 31) ^ (nonce >>> 1)) >>> 0);
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`;
}

function parseMemoryCipherParts(
  cipherText: string,
): { nonce: number; tagHex: string; body: Uint8Array } | null {
  const parts = cipherText.split(':');
  if (parts.length !== 4 || parts[0] !== CIPHER_VERSION) return null;
  const [, nonceHex, tagHex, bodyHex] = parts;
  if (nonceHex?.length !== 8 || !HEX_PATTERN.test(nonceHex) || tagHex?.length !== 16) return null;
  if (bodyHex === undefined) return null;
  const body = hexToBytes(bodyHex);
  if (!body) return null;
  return { nonce: Number.parseInt(nonceHex, 16) >>> 0, tagHex, body };
}

/** 浏览器与单测可用的纯 JS 密文加解密器，仅用于内存适配器（零明文落库、不依赖 node:crypto）。 */
export function createMemoryOpenidCipher(salt = 'city-link-memory-openid-salt'): OpenidCipher {
  const keySeed = fnv32Bytes(encodeUtf8(`city-link:wx_notify_openid_enc:${salt}`), FNV_OFFSET);
  let counter = 1;

  return {
    encrypt(openid: string): string {
      const nonce = (Math.imul(counter, 2654435761) ^ keySeed) >>> 0;
      counter += 1;
      const body = xorKeystream(encodeUtf8(openid), keySeed, nonce);
      const tagHex = computeTag(keySeed, nonce, body);
      return `${CIPHER_VERSION}:${nonce.toString(16).padStart(8, '0')}:${tagHex}:${bytesToHex(body)}`;
    },

    decrypt(cipherText: string): string | null {
      const parsed = parseMemoryCipherParts(cipherText);
      if (!parsed) return null;
      if (computeTag(keySeed, parsed.nonce, parsed.body) !== parsed.tagHex) return null;
      return decodeUtf8(xorKeystream(parsed.body, keySeed, parsed.nonce));
    },
  };
}
