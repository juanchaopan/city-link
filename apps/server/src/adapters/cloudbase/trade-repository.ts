import type { CityDoc, CityInboxDoc } from '../../modules/city/repository/city-repository';
import { AppError } from '../../modules/shared';
import type {
  AdGrantDoc,
  CitySyncGuard,
  ClaimLevelRewardTxInput,
  ClaimLevelRewardTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
  CreateRewardResult,
  CreditCounterDoc,
  CreditDoc,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
  FreeGrantDoc,
  GrantCreditTxInput,
  GrantCreditTxResult,
  OfflineClaimDoc,
  RegionResultDoc,
  RewardDoc,
  TradeRepository,
  TransferTollTxInput,
  TransferTollTxResult,
} from '../../modules/trade/repository/trade-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

const MAX_TX_RETRIES = 3;

async function verifyCityGuardInTx(
  tx: CloudbaseTransaction,
  cityId: string,
  guard?: CitySyncGuard,
): Promise<boolean> {
  if (!guard) return true;
  const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
  return city !== null && city.status === 'active' && city.sync_seq === guard.expectedSyncSeq;
}

async function insertCreditInTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    source: CreditDoc['source'];
    sourceId: string;
    amount: number;
    gameDate: number;
    nowMs: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<{ created: boolean; credit: CreditDoc }> {
  const creditId = `${params.source}:${params.sourceId}`;
  const existing = await getDocOrNull<StoredDoc<CreditDoc>>(tx.collection('credit').doc(creditId));
  if (existing) {
    return { created: false, credit: fromStoredDoc(existing) };
  }

  const counter = await getDocOrNull<StoredDoc<CreditCounterDoc>>(
    tx.collection('credit_counter').doc(params.cityId),
  );
  const seq = counter ? counter.next_seq : 1;
  const credit: CreditDoc = {
    id: creditId,
    city_id: params.cityId,
    seq,
    source: params.source,
    source_id: params.sourceId,
    amount: params.amount,
    game_date: params.gameDate,
    created_at: params.nowMs,
  };

  await tx.collection('credit').add({ data: toStoredDoc(credit) });
  if (counter) {
    await tx
      .collection('credit_counter')
      .doc(params.cityId)
      .update({ data: { next_seq: seq + 1 } });
  } else {
    await tx.collection('credit_counter').add({
      data: toStoredDoc<CreditCounterDoc>({
        id: params.cityId,
        city_id: params.cityId,
        next_seq: seq + 1,
      }),
    });
  }
  await tx
    .collection('city_inbox')
    .doc(params.cityId)
    .update({ data: { credit_seq: seq, ...params.inboxExtraData } });
  return { created: true, credit };
}

async function runWithTxRetries<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < MAX_TX_RETRIES; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_TX_RETRIES) {
        throw error;
      }
    }
  }
  throw new Error('事务重试耗尽');
}

async function grantCreditInCloudbase(
  db: CloudbaseDatabase,
  input: GrantCreditTxInput,
): Promise<GrantCreditTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInTx(tx, input.cityId, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const res = await insertCreditInTx(tx, input);
      return res.created
        ? ({ status: 'created', credit: res.credit } as const)
        : ({ status: 'existing', credit: res.credit } as const);
    }),
  );
}

async function createOfflineClaimInCloudbase(
  db: CloudbaseDatabase,
  input: CreateOfflineClaimTxInput,
): Promise<CreateOfflineClaimTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInTx(tx, input.claim.city_id, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const existingClaim = await getDocOrNull<StoredDoc<OfflineClaimDoc>>(
        tx.collection('offline_claim').doc(input.claim.id),
      );
      const claimDoc = existingClaim ? fromStoredDoc(existingClaim) : input.claim;
      if (!existingClaim) {
        await tx.collection('offline_claim').add({ data: toStoredDoc(input.claim) });
      }
      const creditRes = await insertCreditInTx(tx, {
        cityId: input.claim.city_id,
        source: 'offline',
        sourceId: input.claim.id,
        amount: input.totalTax,
        gameDate: input.gameDate,
        nowMs: input.nowMs,
      });
      return !existingClaim || creditRes.created
        ? ({ status: 'created', claim: claimDoc, credit: creditRes.credit } as const)
        : ({ status: 'existing', claim: claimDoc, credit: creditRes.credit } as const);
    }),
  );
}

async function transferTollInCloudbase(
  db: CloudbaseDatabase,
  input: TransferTollTxInput,
): Promise<TransferTollTxResult> {
  const sourceId = `${input.cityId}_${String(input.tollUpto)}`;
  const creditId = `toll:${sourceId}`;

  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInTx(tx, input.cityId, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      if (input.amount <= 0) {
        return { status: 'skipped' } as const;
      }
      const existingCredit = await getDocOrNull<StoredDoc<CreditDoc>>(
        tx.collection('credit').doc(creditId),
      );
      if (existingCredit) {
        return { status: 'already_credited', credit: fromStoredDoc(existingCredit) } as const;
      }
      const inbox = await getDocOrNull<StoredDoc<CityInboxDoc>>(
        tx.collection('city_inbox').doc(input.cityId),
      );
      if (!inbox || inbox.toll_pending <= 0) {
        return { status: 'skipped' } as const;
      }
      const deductAmount = Math.min(input.amount, inbox.toll_pending);
      const creditRes = await insertCreditInTx(tx, {
        cityId: input.cityId,
        source: 'toll',
        sourceId,
        amount: deductAmount,
        gameDate: input.gameDate,
        nowMs: input.nowMs,
        inboxExtraData: {
          toll_pending: Math.max(0, inbox.toll_pending - deductAmount),
          toll_credited_at: input.nowMs,
        },
      });
      return creditRes.created
        ? ({ status: 'created', credit: creditRes.credit } as const)
        : ({ status: 'already_credited', credit: creditRes.credit } as const);
    }),
  );
}

async function executeAdGrantInCloudbase(
  db: CloudbaseDatabase,
  input: ExecuteAdGrantTxInput,
): Promise<ExecuteAdGrantTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInTx(tx, input.cityId, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const grant = await getDocOrNull<StoredDoc<AdGrantDoc>>(
        tx.collection('ad_grant').doc(input.adGrantId),
      );
      if (grant?.state !== 'verified' || grant.city_id !== input.cityId) {
        return { status: 'skipped' } as const;
      }
      const resultPayload: { speedupSec?: number; creditSeq?: number } = {};
      if (input.creditAmount !== undefined && input.creditAmount > 0) {
        const creditRes = await insertCreditInTx(tx, {
          cityId: input.cityId,
          source: 'ad_money',
          sourceId: grant._id,
          amount: input.creditAmount,
          gameDate: input.gameDate,
          nowMs: input.nowMs,
        });
        resultPayload.creditSeq = creditRes.credit.seq;
      }
      if (input.speedupSec !== undefined && input.speedupSec > 0) {
        resultPayload.speedupSec = input.speedupSec;
      }
      await tx
        .collection('ad_grant')
        .doc(input.adGrantId)
        .update({
          data: { state: 'executed', executed_at: input.nowMs, result: resultPayload },
        });
      return {
        status: 'executed',
        adGrant: {
          ...fromStoredDoc(grant),
          state: 'executed',
          executed_at: input.nowMs,
          result: resultPayload,
        },
      } as const;
    }),
  );
}

async function findLatestRegionResultInCloudbase(
  db: CloudbaseDatabase,
  regionId: string,
  gameDate?: number,
): Promise<RegionResultDoc | null> {
  if (gameDate !== undefined) {
    for (let d = gameDate; d >= Math.max(0, gameDate - 1); d -= 1) {
      const doc = await getDocOrNull<StoredDoc<RegionResultDoc>>(
        db.collection('region_result').doc(`${regionId}_${String(d)}`),
      );
      if (doc) return fromStoredDoc(doc);
    }
    return null;
  }
  const res = await db
    .collection('region_result')
    .where({ region_id: regionId })
    .orderBy('game_date', 'desc')
    .limit(1)
    .get<StoredDoc<RegionResultDoc>>();
  const first = res.data[0];
  return first ? fromStoredDoc(first) : null;
}

async function createRewardInCloudbase(
  db: CloudbaseDatabase,
  doc: RewardDoc,
): Promise<CreateRewardResult> {
  try {
    await db.collection('reward').add({ data: toStoredDoc(doc) });
    return { created: true, reward: doc };
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    const existing = await getDocOrNull<StoredDoc<RewardDoc>>(db.collection('reward').doc(doc.id));
    if (!existing) throw error;
    return { created: false, reward: fromStoredDoc(existing) };
  }
}

async function claimLevelRewardInCloudbase(
  db: CloudbaseDatabase,
  input: ClaimLevelRewardTxInput,
): Promise<ClaimLevelRewardTxResult> {
  const creditId = `level_reward:${input.mailId}`;
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      const reward = await getDocOrNull<StoredDoc<RewardDoc>>(
        tx.collection('reward').doc(input.mailId),
      );
      if (reward?.player_id !== input.playerId) {
        throw new AppError('NOT_FOUND', '升级奖励不存在');
      }
      if (reward.claimed_at !== null) {
        const existingCredit = await getDocOrNull<StoredDoc<CreditDoc>>(
          tx.collection('credit').doc(creditId),
        );
        if (!existingCredit) {
          throw new AppError('INTERNAL', '升级奖励入账记录缺失');
        }
        return {
          alreadyClaimed: true,
          reward: fromStoredDoc(reward),
          credit: fromStoredDoc(existingCredit),
        };
      }
      const creditRes = await insertCreditInTx(tx, {
        cityId: reward.city_id,
        source: 'level_reward',
        sourceId: input.mailId,
        amount: reward.money,
        gameDate: input.gameDate,
        nowMs: input.nowMs,
      });
      await tx
        .collection('reward')
        .doc(input.mailId)
        .update({ data: { claimed_at: input.nowMs } });
      return {
        alreadyClaimed: !creditRes.created,
        reward: { ...fromStoredDoc(reward), claimed_at: input.nowMs },
        credit: creditRes.credit,
      };
    }),
  );
}

async function listCreditsInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  afterSeq: number,
  limit: number,
) {
  const [creditsRes, inboxDoc, counterDoc] = await Promise.all([
    db
      .collection('credit')
      .where({ city_id: cityId, seq: db.command.gt(afterSeq) })
      .orderBy('seq', 'asc')
      .limit(limit)
      .get<StoredDoc<CreditDoc>>(),
    getDocOrNull<StoredDoc<CityInboxDoc>>(db.collection('city_inbox').doc(cityId)),
    getDocOrNull<StoredDoc<CreditCounterDoc>>(db.collection('credit_counter').doc(cityId)),
  ]);
  const credits = creditsRes.data.map(fromStoredDoc);
  const lastPageSeq = credits[credits.length - 1]?.seq ?? 0;
  const counterSeq = Math.max(0, (counterDoc?.next_seq ?? 1) - 1);
  return {
    credits,
    latestSeq: Math.max(inboxDoc?.credit_seq ?? 0, counterSeq, lastPageSeq),
  };
}

/** 微信云数据库版 trade 仓储：所有入账、升级奖励与过路费划转均使用 doc() 事务保证幂等与连续序号。 */
export function createCloudbaseTradeRepository(): TradeRepository {
  return {
    grantCreditIdempotent: (input) => grantCreditInCloudbase(getDatabase(), input),
    listCredits: (cityId, afterSeq, limit) =>
      listCreditsInCloudbase(getDatabase(), cityId, afterSeq, limit),
    createOfflineClaimWithCredit: (input) => createOfflineClaimInCloudbase(getDatabase(), input),
    transferTollToCredit: (input) => transferTollInCloudbase(getDatabase(), input),

    async listVerifiedAdGrants(playerId, cityId) {
      const res = await getDatabase()
        .collection('ad_grant')
        .where({ player_id: playerId, city_id: cityId, state: 'verified' })
        .orderBy('shown_at', 'asc')
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<AdGrantDoc>>();
      return res.data.map(fromStoredDoc);
    },

    async listExecutedSpeedupAdGrants(cityId) {
      const res = await getDatabase()
        .collection('ad_grant')
        .where({ city_id: cityId, purpose: 'speed_up_construction', state: 'executed' })
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<AdGrantDoc>>();
      return res.data.map(fromStoredDoc);
    },

    executeAdGrantTransaction: (input) => executeAdGrantInCloudbase(getDatabase(), input),

    async countFreeGrantsByDate(playerId, date) {
      const res = await getDatabase()
        .collection('free_grant')
        .where({ player_id: playerId, date })
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<FreeGrantDoc>>();
      const counts: Record<string, number> = {};
      for (const doc of res.data) {
        counts[doc.purpose] = (counts[doc.purpose] ?? 0) + 1;
      }
      return counts;
    },

    findLatestRegionResult: (regionId, gameDate) =>
      findLatestRegionResultInCloudbase(getDatabase(), regionId, gameDate),
    createRewardIdempotent: (doc) => createRewardInCloudbase(getDatabase(), doc),
    claimLevelRewardTransaction: (input) => claimLevelRewardInCloudbase(getDatabase(), input),
  };
}
