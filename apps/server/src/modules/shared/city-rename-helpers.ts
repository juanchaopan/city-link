import type { NameStatus } from '@city-link/protocol';

export interface CityRenameTxState {
  name_status: NameStatus;
  name_changed_at?: number | null;
  money: number;
  save_money?: number | null;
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
  const nameChangedAt = city.name_changed_at ?? null;
  let feeCharged = 0;
  let nextNameChangedAt: number | null = params.serverNow;

  if (city.name_status === 'violated') {
    feeCharged = 0;
    nextNameChangedAt = nameChangedAt;
  } else if (nameChangedAt !== null && params.serverNow - nameChangedAt < params.freeIntervalMs) {
    feeCharged = params.renameFee;
  }

  if (feeCharged > 0 && city.money < feeCharged) {
    return { ok: false, reason: 'insufficient_money' };
  }

  const nextMoney = city.money - feeCharged;
  const nextSaveMoney =
    typeof city.save_money === 'number' && Number.isFinite(city.save_money)
      ? city.save_money - feeCharged
      : null;

  return {
    ok: true,
    feeCharged,
    nextNameChangedAt,
    nextMoney,
    nextSaveMoney,
  };
}
