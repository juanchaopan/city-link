import { describe, expect, it } from 'vitest';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import {
  catchUpProgressPercent,
  estimateCatchUpTotalMs,
  isCatchUpTooSlow,
  planOfflineCatchUp,
  shortenCatchUpDetail,
} from './offline-catch-up-plan';
import type { CatchUpDone } from './offline-catch-up-plan';

const plan = (hours: number) => planOfflineCatchUp(hours, BALANCE_CONFIG_V1);
const fullDays = (count: number): number[] => new Array<number>(count).fill(24);
const NOTHING: CatchUpDone = { education: false, daySteps: 0, detailHours: 0, trafficBps: 0 };

describe('planOfflineCatchUp', () => {
  it.each([
    { away: '没跨过一个游戏小时', hours: 0, skipped: 0, daySteps: [], detail: 0 },
    { away: '9 分钟', hours: 9, skipped: 0, daySteps: [], detail: 9 },
    { away: '11 分钟', hours: 11, skipped: 0, daySteps: [], detail: 11 },
    { away: '24 分钟，正好全部细算', hours: 24, skipped: 0, daySteps: [], detail: 24 },
    { away: '25 分钟，零头单独走一步', hours: 25, skipped: 0, daySteps: [1], detail: 24 },
    { away: '1 小时', hours: 60, skipped: 0, daySteps: [12, 24], detail: 24 },
    { away: '8 小时', hours: 480, skipped: 0, daySteps: fullDays(19), detail: 24 },
    { away: '正好 30 个游戏日', hours: 720, skipped: 0, daySteps: fullDays(29), detail: 24 },
    { away: '30 个游戏日多 1 小时', hours: 721, skipped: 1, daySteps: fullDays(29), detail: 24 },
    { away: '2 天', hours: 2_880, skipped: 2_160, daySteps: fullDays(29), detail: 24 },
  ])('离开$away', ({ hours, skipped, daySteps, detail }) => {
    expect(plan(hours)).toEqual({
      awayHours: hours,
      skippedHours: skipped,
      dayStepHours: daySteps,
      detailHours: detail,
    });
  });
});

describe('太慢时的退路', () => {
  it('细算缩到 6 小时，省下来的 18 小时用一个日步补，总小时数不变', () => {
    const shortened = shortenCatchUpDetail(plan(480), BALANCE_CONFIG_V1);
    expect(shortened.dayStepHours).toEqual([...fullDays(19), 18]);
    expect(shortened.detailHours).toBe(6);
  });

  it('细算本来就不超过 6 小时的不用缩', () => {
    expect(shortenCatchUpDetail(plan(5), BALANCE_CONFIG_V1)).toEqual(plan(5));
  });

  it('按步数的权重推算总耗时，超过 10 秒才算太慢', () => {
    // 升学 1、日步 19 × 3、时步 24、交通 30，一共 112；升学加 3 个日步是 10
    const done = { ...NOTHING, education: true, daySteps: 3 };
    expect(estimateCatchUpTotalMs(plan(480), done, 500)).toBe(5_600);
    expect(estimateCatchUpTotalMs(plan(480), NOTHING, 500)).toBe(0);
    expect(isCatchUpTooSlow(plan(480), done, 892)).toBe(false);
    expect(isCatchUpTooSlow(plan(480), done, 893)).toBe(true);
  });
});

describe('catchUpProgressPercent', () => {
  it('每种步骤按权重算进度', () => {
    const p = plan(480);
    const percentOf = (done: Partial<CatchUpDone>): number =>
      catchUpProgressPercent(p, { ...NOTHING, ...done });
    expect(percentOf({})).toBe(0);
    expect(percentOf({ education: true, daySteps: 9 })).toBe(25);
    expect(percentOf({ education: true, daySteps: 19 })).toBe(51);
    expect(percentOf({ education: true, daySteps: 19, detailHours: 24 })).toBe(73);
    const beforePublish = { education: true, daySteps: 19, detailHours: 24, trafficBps: 5_000 };
    expect(percentOf(beforePublish)).toBe(86);
    expect(percentOf({ ...beforePublish, trafficBps: 10_000 })).toBe(100);
  });

  it('做到一半缩短细算，进度不会往回走', () => {
    const done = { ...NOTHING, education: true, daySteps: 3 };
    const before = catchUpProgressPercent(plan(480), done);
    const shortened = shortenCatchUpDetail(plan(480), BALANCE_CONFIG_V1);
    expect(catchUpProgressPercent(shortened, done)).toBeGreaterThanOrEqual(before);
  });
});
