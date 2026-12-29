import { isCityEndedOrEnding } from '../../modules/shared';
import type {
  CollectOfflineClaimTxInput,
  CollectOfflineClaimTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
} from '../../modules/trade/repository/trade-repository';
import type { AdPurposeEffectResult } from '../trade-ad-shared';
import {
  buildOfflineBonusResult,
  decideOfflineCollect,
  planOfflineBonus,
  type OfflineBonusInput,
} from '../trade-offline-shared';
import { cloneRecord, type MemoryDatabase } from './store';
import { insertCreditIfAbsentInMemory, passesCityGuardInMemory } from './trade-credit-tx';

/** 离线记录与离线税入账同时写入，重跑不重复。 */
export function createOfflineClaimInMemory(
  db: MemoryDatabase,
  input: CreateOfflineClaimTxInput,
): CreateOfflineClaimTxResult {
  if (!passesCityGuardInMemory(db, input.claim.city_id, input.cityGuard)) {
    return { status: 'stale' };
  }
  const existingClaim = db.offlineClaims.get(input.claim.id);
  const storedClaim = existingClaim ?? cloneRecord(input.claim);
  if (!existingClaim) {
    db.offlineClaims.set(storedClaim.id, storedClaim);
  }
  const { created, credit } = insertCreditIfAbsentInMemory(db, {
    cityId: input.claim.city_id,
    source: 'offline',
    sourceId: input.claim.id,
    amount: input.totalTax,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  return {
    status: !existingClaim || created ? 'created' : 'existing',
    claim: cloneRecord(storedClaim),
    credit,
  };
}

/** 翻倍或延长一张离线记录：入账与记录上的标记一起写。 */
export function runOfflineBonusInMemory(
  db: MemoryDatabase,
  input: OfflineBonusInput,
): AdPurposeEffectResult {
  const city = db.cities.get(input.cityId);
  if (!city || isCityEndedOrEnding(city)) return { status: 'city_ended' };
  const claim = db.offlineClaims.get(input.offlineClaimId);
  if (!claim) return { status: 'invalid_target' };
  const plan = planOfflineBonus(input, claim, city.last_offline_claim_id);
  if (plan.status !== 'ready') return { status: plan.status };
  const { credit } = insertCreditIfAbsentInMemory(db, {
    cityId: input.cityId,
    source: plan.source,
    sourceId: claim.id,
    amount: plan.amount,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  Object.assign(claim, plan.claimPatch);
  return buildOfflineBonusResult(plan, credit);
}

/** 收下一张离线记录：只有最近一张还没收下的才写 `claimed_at`。 */
export function collectOfflineClaimInMemory(
  db: MemoryDatabase,
  input: CollectOfflineClaimTxInput,
): CollectOfflineClaimTxResult {
  const city = db.cities.get(input.cityId) ?? null;
  const claim = db.offlineClaims.get(input.offlineClaimId) ?? null;
  const decision = decideOfflineCollect(input, city, claim);
  if (decision === 'not_found' || decision === 'city_ended') return { status: decision };
  if (decision === 'write' && claim) claim.claimed_at = input.nowMs;
  return { status: 'collected' };
}
