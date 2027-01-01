import {
  generateInviteCodeFromBytes,
  readWebCryptoRandomBytes,
  type IdGenerator,
} from '../../modules/shared';

/** 浏览器与测试可用的纯 JS 递增唯一编号生成器（不依赖 Node crypto）。 */
export function createMemoryIdGenerator(prefix = 'mem'): IdGenerator {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}_${String(seq)}`;
  };
}

/** 浏览器与内存测试可用的 12 位安全随机邀请码生成器（优先 Web Crypto，不依赖 Node API）。 */
export function createMemoryInviteCodeGenerator(): IdGenerator {
  return () => generateInviteCodeFromBytes(readWebCryptoRandomBytes);
}
