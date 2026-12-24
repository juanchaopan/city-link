/**
 * 用固定种子随机组合各种上报，客户端每次都声称赚了很多钱。不管怎么组合，服务端认下的净额不能大于 0，
 * 留在城里的东西也不能比付过的钱更值钱。
 */

import { describe, expect, it } from 'vitest';
import { playSeed, RANDOM_THEMES } from './sync-random-sequences';

const DEFAULT_SEED_COUNT = 20;

describe('随机组合上报', () => {
  it.each(RANDOM_THEMES)(
    '净额不大于 0，留下来的东西都付过钱（$name）',
    (theme) => {
      const { firstSeed, seedCount = DEFAULT_SEED_COUNT } = theme;
      let refundCount = 0;
      for (let seed = firstSeed; seed < firstSeed + seedCount; seed++) {
        playSeed(seed, theme).forEach(({ net, standingValue, isRefunded }, step) => {
          const label = `种子 ${String(seed)} 第 ${String(step)} 步`;
          expect(net, label).toBeLessThanOrEqual(0);
          expect(standingValue, label).toBeLessThanOrEqual(-net);
          if (isRefunded) refundCount += 1;
        });
      }
      expect(refundCount).toBeGreaterThan(0);
    },
    30_000,
  );
});
