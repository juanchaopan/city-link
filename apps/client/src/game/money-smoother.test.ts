import { describe, expect, it } from 'vitest';
import { createMoneySmoother, MONEY_SMOOTH_DURATION_MS } from './money-smoother';

describe('MoneySmoother 资金静默平滑器', () => {
  it('默认在 1200ms 内线性插值过渡到目标资金，到期精确收敛到逻辑资金', () => {
    expect(MONEY_SMOOTH_DURATION_MS).toBe(1_200);
    const smoother = createMoneySmoother(3_500_000);
    expect(smoother.getMoney()).toBe(3_500_000);
    expect(smoother.getDisplayMoney()).toBe(3_500_000);
    expect(smoother.isAnimating()).toBe(false);

    // 收到负向 adjustDelta（截断更正），逻辑资金立即更新，展示资金平滑过渡。
    smoother.applyDelta(-120_000, 1_000);
    expect(smoother.getMoney()).toBe(3_380_000);
    expect(smoother.isAnimating()).toBe(true);
    expect(smoother.tick(1_000)).toBe(3_500_000);
    expect(smoother.tick(1_300)).toBe(3_470_000);
    expect(smoother.tick(1_600)).toBe(3_440_000);
    expect(smoother.tick(1_900)).toBe(3_410_000);
    expect(smoother.tick(2_200)).toBe(3_380_000);
    expect(smoother.isAnimating()).toBe(false);
    expect(smoother.tick(3_000)).toBe(3_380_000);
  });

  it('支持正向入账叠加与平滑衔接，不跳变且精确收敛', () => {
    const smoother = createMoneySmoother(100_000);
    smoother.applyDelta(120_000, 0);
    expect(smoother.tick(600)).toBe(160_000);

    // 过渡中又收到新入账，从当前展示值 160_000 继续平滑到 340_000。
    smoother.applyDelta(120_000, 600);
    expect(smoother.getMoney()).toBe(340_000);
    expect(smoother.tick(600)).toBe(160_000);
    expect(smoother.tick(1_200)).toBe(250_000);
    expect(smoother.tick(1_800)).toBe(340_000);
    expect(smoother.isAnimating()).toBe(false);
  });

  it('smooth=false 与 setImmediate 立即生效且停止动画，0 变化不触发动画', () => {
    const smoother = createMoneySmoother(500_000);
    smoother.applyDelta(0, 100);
    expect(smoother.isAnimating()).toBe(false);

    smoother.applyDelta(-50_000, 100, { smooth: false });
    expect(smoother.getMoney()).toBe(450_000);
    expect(smoother.getDisplayMoney()).toBe(450_000);
    expect(smoother.isAnimating()).toBe(false);

    smoother.setTarget(600_000, 200);
    expect(smoother.isAnimating()).toBe(true);
    expect(smoother.tick(800)).toBe(525_000);

    // 即使目标金额与当前逻辑资金一致（delta=0），smooth=false 仍立即收敛展示值并停止动画。
    smoother.setTarget(600_000, 800, { smooth: false });
    expect(smoother.isAnimating()).toBe(false);
    expect(smoother.getMoney()).toBe(600_000);
    expect(smoother.getDisplayMoney()).toBe(600_000);

    smoother.setTarget(650_000, 900);
    expect(smoother.isAnimating()).toBe(true);
    smoother.setImmediate(700_000);
    expect(smoother.isAnimating()).toBe(false);
    expect(smoother.getMoney()).toBe(700_000);
    expect(smoother.getDisplayMoney()).toBe(700_000);
  });
});
