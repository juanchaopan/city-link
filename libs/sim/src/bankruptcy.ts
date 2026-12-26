/**
 * 资金为负、红线、离线停红线与破产保护状态转移纯函数（客户端与服务端共用）。
 *
 * 严格纯整数运算，无平台 API 或时钟读取；所有时间参数由调用方显式传入。
 */

import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { clampInt } from './fixed-math';

const MS_PER_SEC = 1_000;

/** 破产保护单步状态转移事件类型。 */
export type BankruptcyTransitionEvent =
  'none' | 'entered' | 'recovered' | 'entered_online_grace' | 'expired';

/** `evaluateBankruptcyTransition` 的纯函数输入。 */
export interface BankruptcyTransitionInput {
  readonly level: number;
  readonly money: number;
  readonly nowMs: number;
  readonly elapsedOnlineSec: number;
  readonly isOfflineGap: boolean;
  readonly bankruptSince: number | null;
  readonly bankruptDeadline: number | null;
  readonly bankruptOnlineLeftSec: number | null;
  readonly config?: BalanceConfig;
}

/** `evaluateBankruptcyTransition` 的状态转移结果。 */
export interface BankruptcyTransitionResult {
  readonly redline: number;
  readonly inProtection: boolean;
  readonly bankruptSince: number | null;
  readonly bankruptDeadline: number | null;
  readonly bankruptOnlineLeftSec: number | null;
  readonly shouldEndCity: boolean;
  readonly event: BankruptcyTransitionEvent;
}

/**
 * 计算指定城市等级的破产红线（整数分，负值）：`-(referenceDailyMaintenance[level - 1] * bankruptcyRedlineDays)`。
 */
export function getBankruptcyRedline(
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const table = config.money.referenceDailyMaintenance;
  const idx = clampInt(Math.trunc(level) - 1, 0, table.length - 1);
  const magnitude = (table[idx] ?? 0) * config.money.bankruptcyRedlineDays;
  return magnitude === 0 ? 0 : -magnitude;
}

/**
 * 判定当前资金是否允许执行花费为 `cost` 的城市操作。
 *
 * 费用 `<= 0` 的操作（拆除、征收、调税、调预算、免费公交线）在负资时仍放行；
 * 费用 `> 0` 的操作要求 `money >= cost`（隐含负资禁造）。
 */
export function canAffordCityAction(money: number, cost: number): boolean {
  if (cost <= 0) return true;
  return money >= cost;
}

/**
 * 离线结算红线保底：离线结算结果不得跌破 `min(redline, moneyBeforeOffline)`，
 * 保证城市绝不会在离线期间直接跌破红线并结束。
 */
export function applyOfflineRedlineFloor(
  moneyBeforeOffline: number,
  computedOfflineMoney: number,
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  const redline = getBankruptcyRedline(level, config);
  return Math.max(computedOfflineMoney, Math.min(redline, moneyBeforeOffline));
}

function makeClearedResult(
  redline: number,
  event: 'none' | 'recovered',
): BankruptcyTransitionResult {
  return {
    redline,
    inProtection: false,
    bankruptSince: null,
    bankruptDeadline: null,
    bankruptOnlineLeftSec: null,
    shouldEndCity: false,
    event,
  };
}

function makeProtectionResult(
  redline: number,
  fields: {
    bankruptSince: number;
    bankruptDeadline: number;
    bankruptOnlineLeftSec: number | null;
    shouldEndCity: boolean;
    event: BankruptcyTransitionEvent;
  },
): BankruptcyTransitionResult {
  return {
    redline,
    inProtection: true,
    ...fields,
  };
}

function stepProtectedWhileBelowOrAtRedline(
  input: BankruptcyTransitionInput,
  since: number,
  deadline: number,
  redline: number,
  cfg: BalanceConfig,
): BankruptcyTransitionResult {
  if (input.isOfflineGap && input.nowMs >= deadline && input.bankruptOnlineLeftSec === null) {
    return makeProtectionResult(redline, {
      bankruptSince: since,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: cfg.time.bankruptcyOfflineOnlineBufferSec,
      shouldEndCity: false,
      event: 'entered_online_grace',
    });
  }
  if (input.bankruptOnlineLeftSec !== null && !input.isOfflineGap) {
    const elapsed = Math.max(0, Math.trunc(input.elapsedOnlineSec));
    const nextLeft = Math.max(0, input.bankruptOnlineLeftSec - elapsed);
    return makeProtectionResult(redline, {
      bankruptSince: since,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: nextLeft,
      shouldEndCity: nextLeft === 0,
      event: nextLeft === 0 ? 'expired' : 'none',
    });
  }
  if (input.bankruptOnlineLeftSec === null && !input.isOfflineGap && input.nowMs >= deadline) {
    return makeProtectionResult(redline, {
      bankruptSince: since,
      bankruptDeadline: deadline,
      bankruptOnlineLeftSec: null,
      shouldEndCity: true,
      event: 'expired',
    });
  }
  return makeProtectionResult(redline, {
    bankruptSince: since,
    bankruptDeadline: deadline,
    bankruptOnlineLeftSec: input.bankruptOnlineLeftSec,
    shouldEndCity: false,
    event: 'none',
  });
}

/**
 * 评估一次破产保护状态转移（严格对齐 `economy-level-mail.md` 第 2.3 节）。
 *
 * - 未在破产保护中且 `money < redline` → 进入破产保护（12 现实小时倒计时）；
 * - 已在破产保护中且 `money > redline` → 解除破产保护（正好等于红线不解除）；
 * - 已在破产保护中且离线跨过到期时刻 → 转入 24 分钟（1,440 秒）在线缓冲；
 * - 在线缓冲归零或在线跨过 12 小时到期时刻 → `shouldEndCity = true`，`event = 'expired'`。
 */
export function evaluateBankruptcyTransition(
  input: BankruptcyTransitionInput,
): BankruptcyTransitionResult {
  const cfg = input.config ?? BALANCE_CONFIG_V1;
  const redline = getBankruptcyRedline(input.level, cfg);
  const since = input.bankruptSince;
  const deadline = input.bankruptDeadline;
  const inProtection = since !== null && deadline !== null;

  if (!inProtection) {
    if (input.money < redline) {
      return makeProtectionResult(redline, {
        bankruptSince: input.nowMs,
        bankruptDeadline: input.nowMs + cfg.time.bankruptcyProtectionSec * MS_PER_SEC,
        bankruptOnlineLeftSec: null,
        shouldEndCity: false,
        event: 'entered',
      });
    }
    return makeClearedResult(redline, 'none');
  }

  if (input.money > redline) {
    return makeClearedResult(redline, 'recovered');
  }

  return stepProtectedWhileBelowOrAtRedline(input, since, deadline, redline, cfg);
}
