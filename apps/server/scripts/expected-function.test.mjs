import { describe, expect, it } from 'vitest';
import { BUNDLE_TARGET, CLOUD_RUNTIME, readExpectedFunction } from './expected-function.mjs';

describe('云函数的期望值', () => {
  it('超时和免费环境一致，每分钟触发一次 tick', () => {
    expect(readExpectedFunction()).toEqual({
      runtime: 'Nodejs16.13',
      timeout: 3,
      triggers: [{ name: 'tick', type: 'timer', cron: '0 * * * * * *' }],
    });
  });

  it('打包目标和云端是同一个 Node 大版本', () => {
    const cloudMajor = /^Nodejs(\d+)\./.exec(CLOUD_RUNTIME)?.[1];

    expect(BUNDLE_TARGET).toBe(`node${cloudMajor}`);
  });
});
