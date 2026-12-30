import type { CityDoc } from '../../modules/city/repository/city-repository';
import { isCityEndedOrEnding } from '../../modules/shared';
import type {
  CollectOfflineClaimTxInput,
  CollectOfflineClaimTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
  OfflineClaimDoc,
} from '../../modules/trade/repository/trade-repository';
import type { AdPurposeEffectResult } from '../trade-ad-shared';
import {
  buildOfflineBonusResult,
  decideOfflineCollect,
  planOfflineBonus,
  type OfflineBonusInput,
} from '../trade-offline-shared';
import {
  fromStoredDoc,
  getDocOrNull,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';
import { insertCreditInCloudbaseTx, verifyCityGuardInCloudbaseTx } from './trade-credit-tx';

function findCityInTx(tx: CloudbaseTransaction, cityId: string) {
  return getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
}

async function findOfflineClaimInTx(
  tx: CloudbaseTransaction,
  id: string,
): Promise<OfflineClaimDoc | null> {
  const stored = await getDocOrNull<StoredDoc<OfflineClaimDoc>>(
    tx.collection('offline_claim').doc(id),
  );
  return stored ? fromStoredDoc(stored) : null;
}

/** 离线记录与离线税入账同事务写入，重跑不重复。 */
export async function createOfflineClaimInCloudbase(
  db: CloudbaseDatabase,
  input: CreateOfflineClaimTxInput,
): Promise<CreateOfflineClaimTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInCloudbaseTx(tx, input.claim.city_id, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const existingClaim = await findOfflineClaimInTx(tx, input.claim.id);
      if (!existingClaim) {
        await tx.collection('offline_claim').add({ data: toStoredDoc(input.claim) });
      }
      const { created, credit } = await insertCreditInCloudbaseTx(tx, {
        cityId: input.claim.city_id,
        source: 'offline',
        sourceId: input.claim.id,
        amount: input.totalTax,
        gameDate: input.gameDate,
        nowMs: input.nowMs,
      });
      return {
        status: !existingClaim || created ? 'created' : 'existing',
        claim: existingClaim ?? input.claim,
        credit,
      } as const;
    }),
  );
}

/** 事务内翻倍或延长一张离线记录：入账与记录上的标记一起写。 */
export async function runOfflineBonusInTx(
  tx: CloudbaseTransaction,
  input: OfflineBonusInput,
): Promise<AdPurposeEffectResult> {
  const city = await findCityInTx(tx, input.cityId);
  if (!city || isCityEndedOrEnding(city)) return { status: 'city_ended' };
  const claim = await findOfflineClaimInTx(tx, input.offlineClaimId);
  const plan = planOfflineBonus(input, claim, city.last_offline_claim_id);
  if (plan.status !== 'ready') return { status: plan.status };
  const { credit } = await insertCreditInCloudbaseTx(tx, {
    cityId: input.cityId,
    source: plan.source,
    sourceId: input.offlineClaimId,
    amount: plan.amount,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  await tx.collection('offline_claim').doc(input.offlineClaimId).update({ data: plan.claimPatch });
  return buildOfflineBonusResult(plan, credit);
}

/** 收下一张离线记录：只有最近一张还没收下的才写 `claimed_at`，和翻倍、延长抢同一份文档时重试。 */
export async function collectOfflineClaimInCloudbase(
  db: CloudbaseDatabase,
  input: CollectOfflineClaimTxInput,
): Promise<CollectOfflineClaimTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      const city = await findCityInTx(tx, input.cityId);
      const claim = await findOfflineClaimInTx(tx, input.offlineClaimId);
      const decision = decideOfflineCollect(input, city, claim);
      if (decision === 'not_found' || decision === 'city_ended') return { status: decision };
      if (decision === 'write') {
        await tx
          .collection('offline_claim')
          .doc(input.offlineClaimId)
          .update({ data: { claimed_at: input.nowMs } });
      }
      return { status: 'collected' } as const;
    }),
  );
}
