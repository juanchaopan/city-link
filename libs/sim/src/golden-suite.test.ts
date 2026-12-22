import { describe, expect, it } from 'vitest';
import { EXPECTED_SIM_GOLDEN_HASH } from './golden-expected';
import { runSimGoldenSuite } from './golden-suite';

describe('golden-suite', () => {
  it('多次执行输出完全一致的分项与总计 SHA-256，并与锁定金标准总哈希逐位相等', () => {
    const run1 = runSimGoldenSuite();
    const run2 = runSimGoldenSuite();

    expect(run1.cases).toHaveLength(12);
    expect(run1).toEqual(run2);
    expect(run1.overallHash).toMatch(/^[0-9a-f]{64}$/);
    expect(run1.overallHash).toBe(EXPECTED_SIM_GOLDEN_HASH);
  });
});
