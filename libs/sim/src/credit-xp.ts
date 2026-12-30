/** 入账换算成经验：手机计入一笔入账时，按来源挑出算经验的钱再折算。 */

import type { PendingCredit } from '@city-link/protocol';
import { BALANCE_CONFIG_V1 } from './config/balance-v1';
import type { BalanceConfig } from './config/types';
import { computeEligibleXpMoney, computeHourlyXpGain } from './level-unlocks';

/** 一笔入账换成多少经验；开局资金、升级奖励这类不算经验的来源是 0。 */
export function computeCreditXp(
  { source, amount }: Pick<PendingCredit, 'source' | 'amount'>,
  level: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): number {
  return computeHourlyXpGain({
    population: 0,
    satisfactionTier: 'neutral',
    money: 0,
    eligibleIncomeCents: computeEligibleXpMoney(source, amount, level, config),
    config,
  }).moneyXp;
}
