/** 资金静默平滑修正的默认过渡时长（1.2 秒）。 */
export const MONEY_SMOOTH_DURATION_MS = 1_200;

export interface ApplyMoneyOptions {
  readonly smooth?: boolean;
}

export interface MoneySmoother {
  getMoney(): number;
  getDisplayMoney(): number;
  isAnimating(): boolean;
  setImmediate(money: number): void;
  applyDelta(delta: number, nowMs: number, options?: ApplyMoneyOptions): void;
  setTarget(targetMoney: number, nowMs: number, options?: ApplyMoneyOptions): void;
  tick(nowMs: number): number;
}

/**
 * 资金逻辑值与展示值平滑器：
 * 新入账或服务端 adjustDelta 立即更新逻辑资金 money，展示资金 displayMoney 在 1200 ms 内平滑过渡并精确收敛。
 */
export function createMoneySmoother(
  initialMoney: number,
  durationMs = MONEY_SMOOTH_DURATION_MS,
): MoneySmoother {
  const safeDuration = Math.max(1, Math.floor(durationMs));
  let money = Math.trunc(initialMoney);
  let displayMoney = money;
  let startMoney = money;
  let startTimeMs = 0;
  let endTimeMs = 0;
  let animating = false;

  const advance = (nowMs: number): number => {
    if (!animating) return money;
    if (nowMs <= startTimeMs) {
      displayMoney = startMoney;
      return displayMoney;
    }
    if (nowMs >= endTimeMs) {
      animating = false;
      displayMoney = money;
      return displayMoney;
    }
    const progress = (nowMs - startTimeMs) / (endTimeMs - startTimeMs);
    displayMoney = Math.round(startMoney + (money - startMoney) * progress);
    return displayMoney;
  };

  const applyDelta = (delta: number, nowMs: number, options?: ApplyMoneyOptions): void => {
    const intDelta = Math.trunc(delta);
    if (intDelta === 0) return;
    const currentDisplay = advance(nowMs);
    money += intDelta;

    if (options?.smooth === false) {
      animating = false;
      displayMoney = money;
      startMoney = money;
      return;
    }
    startMoney = currentDisplay;
    startTimeMs = nowMs;
    endTimeMs = nowMs + safeDuration;
    animating = startMoney !== money;
    displayMoney = animating ? startMoney : money;
  };

  return {
    getMoney: () => money,
    getDisplayMoney: () => displayMoney,
    isAnimating: () => animating,
    setImmediate(nextMoney) {
      money = Math.trunc(nextMoney);
      displayMoney = money;
      startMoney = money;
      animating = false;
    },
    applyDelta,
    setTarget(targetMoney, nowMs, options) {
      applyDelta(Math.trunc(targetMoney) - money, nowMs, options);
    },
    tick: advance,
  };
}
