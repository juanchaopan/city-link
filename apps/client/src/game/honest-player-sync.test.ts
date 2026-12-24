import { describe, expect, it } from 'vitest';
import { runRandomPlayer, type ThemeName, THEMES } from './honest-player-random';

const SEEDS = 12;

/**
 * 正常玩家随便修、随便反悔，两端的钱要一分不差。
 *
 * 不在这里核对的：在建道路的维护费（配置里的维护费都是 0）、断网时取消要按收到的时刻折算的工程、
 * 占地重叠的立交和匝道、复制高架再换层、重开后再清同一片林，以及 `honest-player-random.ts` 里
 * `isBeyondScope` 和 `canCancelOffline` 写明的几种情况。
 */
describe('正常玩家的随机操作', () => {
  it.each(Object.keys(THEMES) as ThemeName[])(
    '%s：两端净额逐分相等，没有截断',
    async (theme) => {
      const failures: string[] = [];
      for (let seed = 1; seed <= SEEDS; seed++) {
        const { log, mismatch } = await runRandomPlayer(theme, seed);
        if (mismatch) failures.push([`种子 ${String(seed)}：${mismatch}`, ...log].join('\n'));
      }
      expect(failures).toEqual([]);
    },
    30_000,
  );
});
