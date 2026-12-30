import { describe, expect, it } from 'vitest';
import { EXPECTED_SIM_GOLDEN_HASH } from './golden-expected';
import { runSimGoldenSuite } from './golden-suite';

/** 同一个进程里连做两遍，第二遍会碰到第一遍留下的缓存。 */
const RUNS = ['第一遍', '第二遍'];

describe('golden-suite', () => {
  it.each(RUNS)('%s的分项齐全，总计 SHA-256 与锁定金标准总哈希逐位相等', () => {
    const { cases, overallHash } = runSimGoldenSuite();

    expect(cases).toHaveLength(19);
    expect(overallHash).toMatch(/^[0-9a-f]{64}$/);
    expect(overallHash).toBe(EXPECTED_SIM_GOLDEN_HASH);
  });
});
