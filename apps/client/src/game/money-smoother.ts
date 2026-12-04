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

interface SmootherState {
  readonly safeDuration: number;
  money: number;
  displayMoney: number;
  startMoney: number;
  startTimeMs: number;
  endTimeMs: number;
  animating: boolean;
}

function advanceSmoother(state: SmootherState, nowMs: number): number {
  if (!state.animating) return state.money;
  if (nowMs <= state.startTimeMs) {
    state.displayMoney = state.startMoney;
    return state.displayMoney;
  }
  if (nowMs >= state.endTimeMs) {
    state.animating = false;
    state.displayMoney = state.money;
    return state.displayMoney;
  }
  const progress = (nowMs - state.startTimeMs) / (state.endTimeMs - state.startTimeMs);
  state.displayMoney = Math.round(state.startMoney + (state.money - state.startMoney) * progress);
  return state.displayMoney;
}

function snapDisplayToMoney(state: SmootherState): void {
  state.animating = false;
  state.displayMoney = state.money;
  state.startMoney = state.money;
}

function applySmootherDelta(
  state: SmootherState,
  delta: number,
  nowMs: number,
  options?: ApplyMoneyOptions,
): void {
  const intDelta = Math.trunc(delta);
  if (intDelta === 0) {
    if (options?.smooth === false && (state.animating || state.displayMoney !== state.money)) {
      snapDisplayToMoney(state);
    }
    return;
  }
  const currentDisplay = advanceSmoother(state, nowMs);
  state.money += intDelta;

  if (options?.smooth === false) {
    snapDisplayToMoney(state);
    return;
  }
  state.startMoney = currentDisplay;
  state.startTimeMs = nowMs;
  state.endTimeMs = nowMs + state.safeDuration;
  state.animating = state.startMoney !== state.money;
  state.displayMoney = state.animating ? state.startMoney : state.money;
}

/**
 * 资金逻辑值与展示值平滑器：
 * 新入账或服务端 adjustDelta 立即更新逻辑资金 money，展示资金 displayMoney 在 1200 ms 内平滑过渡并精确收敛。
 */
export function createMoneySmoother(
  initialMoney: number,
  durationMs = MONEY_SMOOTH_DURATION_MS,
): MoneySmoother {
  const start = Math.trunc(initialMoney);
  const state: SmootherState = {
    safeDuration: Math.max(1, Math.floor(durationMs)),
    money: start,
    displayMoney: start,
    startMoney: start,
    startTimeMs: 0,
    endTimeMs: 0,
    animating: false,
  };

  return {
    getMoney: () => state.money,
    getDisplayMoney: () => state.displayMoney,
    isAnimating: () => state.animating,
    setImmediate(nextMoney) {
      state.money = Math.trunc(nextMoney);
      snapDisplayToMoney(state);
    },
    applyDelta: (delta, nowMs, options) => {
      applySmootherDelta(state, delta, nowMs, options);
    },
    setTarget(targetMoney, nowMs, options) {
      applySmootherDelta(state, Math.trunc(targetMoney) - state.money, nowMs, options);
    },
    tick: (nowMs) => advanceSmoother(state, nowMs),
  };
}
