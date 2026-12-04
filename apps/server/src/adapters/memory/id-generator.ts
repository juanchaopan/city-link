import type { IdGenerator } from '../../modules/shared';

/** 浏览器与测试可用的纯 JS 递增唯一编号生成器（不依赖 Node crypto）。 */
export function createMemoryIdGenerator(prefix = 'mem'): IdGenerator {
  let seq = 0;
  return () => {
    seq += 1;
    return `${prefix}_${String(seq)}`;
  };
}
