import {
  computeOfflineDoubleAmount,
  computeOfflineExtendAmount,
  isCityEndedOrEnding,
  isOfflineClaimOpen,
} from '../modules/shared';
import type {
  CollectOfflineClaimTxInput,
  CreditDoc,
  OfflineClaimDoc,
} from '../modules/trade/repository/trade-repository';
import type { AdPurposeEffectResult } from './trade-ad-shared';

/** 翻倍或延长一张离线记录的输入。 */
export interface OfflineBonusInput {
  purpose: 'double_offline' | 'extend_offline';
  cityId: string;
  offlineClaimId: string;
  /** 只认最近一张还没收下的记录；已经开始看的视频不受收下影响，传 false。 */
  onlyOpenClaim: boolean;
  nowMs: number;
  gameDate: number;
}

/** 可以执行的翻倍或延长：要写的入账和离线记录改动。 */
export interface OfflineBonusPlan {
  status: 'ready';
  source: Extract<CreditDoc['source'], 'offline_double' | 'offline_extend'>;
  amount: number;
  claimPatch: Partial<Pick<OfflineClaimDoc, 'doubled' | 'extended' | 'extra_hours'>>;
  resultFlag: { offlineDoubled: true } | { offlineExtended: true };
}

type OfflineBonusRejection = { status: 'invalid_target' } | { status: 'already_consumed' };

/** 按事务内读到的离线记录判定翻倍、延长能不能执行，并算出入账金额。 */
export function planOfflineBonus(
  input: OfflineBonusInput,
  claim: OfflineClaimDoc | null,
  lastOfflineClaimId: string | null | undefined,
): OfflineBonusPlan | OfflineBonusRejection {
  if (claim?.city_id !== input.cityId) return { status: 'invalid_target' };
  if (input.onlyOpenClaim && !isOfflineClaimOpen(lastOfflineClaimId, claim)) {
    return { status: 'already_consumed' };
  }
  if (input.purpose === 'double_offline') {
    if (claim.doubled) return { status: 'already_consumed' };
    return {
      status: 'ready',
      source: 'offline_double',
      amount: computeOfflineDoubleAmount(claim),
      claimPatch: { doubled: true },
      resultFlag: { offlineDoubled: true },
    };
  }
  if (claim.extended) return { status: 'already_consumed' };
  const { extendHours, amount } = computeOfflineExtendAmount(claim);
  if (extendHours <= 0) return { status: 'invalid_target' };
  return {
    status: 'ready',
    source: 'offline_extend',
    amount,
    claimPatch: { extended: true, extra_hours: extendHours },
    resultFlag: { offlineExtended: true },
  };
}

/** 拼装翻倍、延长写完以后的执行结果。 */
export function buildOfflineBonusResult(
  plan: OfflineBonusPlan,
  credit: CreditDoc,
): AdPurposeEffectResult {
  return {
    status: 'executed',
    credit,
    ...plan.resultFlag,
    resultPayload: { creditSeq: credit.seq, ...plan.resultFlag },
  };
}

/** 判定收下离线记录时要读的城市字段。 */
export interface OfflineCollectCityFields {
  player_id: string;
  status: string;
  last_offline_claim_id?: string | null;
  last_batch_result?: { cityEndReason?: string | null } | null;
}

/** 按事务内读到的城市和离线记录判定收下的结果；`write` 表示还要写 `claimed_at`。 */
export function decideOfflineCollect(
  input: CollectOfflineClaimTxInput,
  city: OfflineCollectCityFields | null,
  claim: OfflineClaimDoc | null,
): 'not_found' | 'city_ended' | 'unchanged' | 'write' {
  if (city?.player_id !== input.playerId || claim?.city_id !== input.cityId) return 'not_found';
  if (isCityEndedOrEnding(city)) return 'city_ended';
  return isOfflineClaimOpen(city.last_offline_claim_id, claim) ? 'write' : 'unchanged';
}
