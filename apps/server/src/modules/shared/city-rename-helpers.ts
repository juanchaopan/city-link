import type { NameStatus } from '@city-link/protocol';

export interface CityRenameTxState {
  name_status: NameStatus;
  name_changed_at: number | null;
  money: number;
  save_money: number | null;
}

export interface CityRenameTxParams {
  serverNow: number;
  freeIntervalMs: number;
  renameFee: number;
}

export type CityRenameTxDecision =
  | { ok: false; reason: 'insufficient_money' }
  | {
      ok: true;
      feeCharged: number;
      nextNameChangedAt: number | null;
      nextMoney: number;
      nextSaveMoney: number | null;
    };

/** 在改名事务内根据最新城市文档判定本次是否收费、冷却时间戳与直扣后资金。 */
export function evaluateCityRenameTxDecision(
  city: CityRenameTxState,
  params: CityRenameTxParams,
): CityRenameTxDecision {
  let feeCharged = 0;
  let nextNameChangedAt: number | null = params.serverNow;

  if (city.name_status === 'violated') {
    feeCharged = 0;
    nextNameChangedAt = city.name_changed_at;
  } else if (
    city.name_changed_at !== null &&
    params.serverNow - city.name_changed_at < params.freeIntervalMs
  ) {
    feeCharged = params.renameFee;
  }

  if (feeCharged > 0 && city.money < feeCharged) {
    return { ok: false, reason: 'insufficient_money' };
  }

  const nextMoney = city.money - feeCharged;
  const nextSaveMoney =
    feeCharged > 0 && city.save_money !== null ? city.save_money - feeCharged : city.save_money;

  return {
    ok: true,
    feeCharged,
    nextNameChangedAt,
    nextMoney,
    nextSaveMoney,
  };
}
