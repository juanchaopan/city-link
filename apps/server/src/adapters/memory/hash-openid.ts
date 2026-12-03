import type { OpenidHasher } from '../../modules/identity/repository/identity-repository';

const HASH_PREFIX = 'mem_';
const SEED_HIGH = 0x811c9dc5;
const SEED_LOW = 0x9e3779b1;
const PRIME_HIGH = 0x01000193;
const PRIME_LOW = 0x85ebca6b;

function fnv32(input: string, seed: number, prime: number): string {
  let hash = seed >>> 0;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, prime) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** 浏览器与单测可用的纯 JS 确定性哈希，仅用于内存适配器。 */
export const memoryHashOpenid: OpenidHasher = (openid) =>
  `${HASH_PREFIX}${fnv32(openid, SEED_HIGH, PRIME_HIGH)}${fnv32(openid, SEED_LOW, PRIME_LOW)}`;
