import type { CityInboxDoc } from '../../modules/city/repository/city-repository';
import { AppError } from '../../modules/shared';
import type {
  AdGrantDoc,
  ClaimLevelRewardTxInput,
  ClaimLevelRewardTxResult,
  CreditCounterDoc,
  CreditDoc,
  DeleteExpiredRegionResultsOutcome,
  ForeignMarketDoc,
  FreeGrantDoc,
  GrantCreditTxInput,
  GrantCreditTxResult,
  NationalDemandDoc,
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
  runWithTxRetries,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';
import {
  cancelVerifiedAdGrantInCloudbase,
  claimFreeGrantSlotInCloudbase,
  createAdGrantInCloudbase,
  executeAdGrantInCloudbase,
  executeFreeGrantPurposeInCloudbase,
  findAdGrantByTransactionIdInCloudbase,
  listExecutedSpeedupGrantsInCloudbase,
  listStaleVerifiedAdGrantsInCloudbase,
  resolveActiveCityInboxInCloudbaseTx,
  toServerMailDocFromCloudbase,
  verifyAdGrantByCallbackInCloudbase,
  type StoredMailRecord,
} from './trade-ad-tx';
import { insertCreditInCloudbaseTx, verifyCityGuardInCloudbaseTx } from './trade-credit-tx';
import { collectOfflineClaimInCloudbase, createOfflineClaimInCloudbase } from './trade-offline-tx';

async function grantCreditInCloudbase(
  db: CloudbaseDatabase,
  input: GrantCreditTxInput,
): Promise<GrantCreditTxResult> {
  return runWithTxRetries(async () =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInCloudbaseTx(tx, input.cityId, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const res = await insertCreditInCloudbaseTx(tx, input);
      return res.created
        ? ({ status: 'created', credit: res.credit } as const)
        : ({ status: 'existing', credit: res.credit } as const);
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
      if (!(await verifyCityGuardInCloudbaseTx(tx, input.cityId, input.cityGuard))) {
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
      const creditRes = await insertCreditInCloudbaseTx(tx, {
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

async function resolveAlreadyClaimedInTx(params: {
  tx: CloudbaseTransaction;
  input: ClaimLevelRewardTxInput;
  reward: StoredDoc<RewardDoc>;
  mail: StoredMailRecord;
  activeCityId: string | null;
  activeInbox: StoredDoc<CityInboxDoc> | null;
}): Promise<ClaimLevelRewardTxResult> {
  const { tx, input, reward, mail, activeCityId, activeInbox } = params;
  const creditId = `level_reward:${input.mailId}`;
  const existingCredit = await getDocOrNull<StoredDoc<CreditDoc>>(
    tx.collection('credit').doc(creditId),
  );
  if (!existingCredit) {
    throw new AppError('INTERNAL', '升级奖励入账记录缺失');
  }
  let mailVersion = activeInbox?.mail_version ?? 0;
  let finalMail = mail;
  if (mail.resolved_at === null) {
    const resolvedAt = input.nowMs;
    const readAt = mail.read_at ?? input.nowMs;
    const expiresAt = mail.expires_at ?? input.mailExpiresAt;
    await tx
      .collection('mail')
      .doc(input.mailId)
      .update({ data: { resolved_at: resolvedAt, read_at: readAt, expires_at: expiresAt } });
    finalMail = { ...mail, resolved_at: resolvedAt, read_at: readAt, expires_at: expiresAt };
    if (activeCityId && activeInbox) {
      mailVersion += 1;
      await tx
        .collection('city_inbox')
        .doc(activeCityId)
        .update({ data: { mail_version: mailVersion } });
    }
  }
  return {
    alreadyClaimed: true,
    reward: fromStoredDoc(reward),
    credit: fromStoredDoc(existingCredit),
    mail: toServerMailDocFromCloudbase(finalMail),
    mailVersion,
  };
}

function buildResolvedMailTimestamps(mail: StoredMailRecord, input: ClaimLevelRewardTxInput) {
  return {
    resolved_at: mail.resolved_at ?? input.nowMs,
    read_at: mail.read_at ?? input.nowMs,
    expires_at: mail.expires_at ?? input.mailExpiresAt,
  };
}

function resolveUnclaimedMailVersion(
  activeInbox: StoredDoc<CityInboxDoc> | null,
  mailVersionBumped: boolean,
  nextMailVersion: number,
): number {
  if (!activeInbox) return 0;
  return mailVersionBumped ? nextMailVersion : activeInbox.mail_version;
}

async function claimUnclaimedRewardInTx(params: {
  tx: CloudbaseTransaction;
  input: ClaimLevelRewardTxInput;
  reward: StoredDoc<RewardDoc>;
  mail: StoredMailRecord;
  activeCityId: string;
  activeInbox: StoredDoc<CityInboxDoc> | null;
}): Promise<ClaimLevelRewardTxResult> {
  const { tx, input, reward, mail, activeCityId, activeInbox } = params;
  const nextMailVersion = (activeInbox?.mail_version ?? 0) + 1;
  const creditRes = await insertCreditInCloudbaseTx(tx, {
    cityId: activeCityId,
    source: 'level_reward',
    sourceId: input.mailId,
    amount: reward.money,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
    inboxExtraData: activeInbox ? { mail_version: nextMailVersion } : undefined,
  });
  const mailUnresolved = mail.resolved_at === null;
  if (!creditRes.created && activeInbox && mailUnresolved) {
    await tx
      .collection('city_inbox')
      .doc(activeCityId)
      .update({ data: { mail_version: nextMailVersion } });
  }
  const creditedCityId = creditRes.created ? activeCityId : creditRes.credit.city_id;
  const mailPatch = buildResolvedMailTimestamps(mail, input);
  await tx
    .collection('reward')
    .doc(input.mailId)
    .update({ data: { claimed_at: input.nowMs, credited_city_id: creditedCityId } });
  await tx.collection('mail').doc(input.mailId).update({ data: mailPatch });
  return {
    alreadyClaimed: !creditRes.created,
    reward: {
      ...fromStoredDoc(reward),
      claimed_at: input.nowMs,
      credited_city_id: creditedCityId,
    },
    credit: creditRes.credit,
    mail: toServerMailDocFromCloudbase({ ...mail, ...mailPatch }),
    mailVersion: resolveUnclaimedMailVersion(
      activeInbox,
      creditRes.created || mailUnresolved,
      nextMailVersion,
    ),
  };
}

async function runClaimLevelRewardInTx(
  tx: CloudbaseTransaction,
  input: ClaimLevelRewardTxInput,
): Promise<ClaimLevelRewardTxResult> {
  const reward = await getDocOrNull<StoredDoc<RewardDoc>>(
    tx.collection('reward').doc(input.mailId),
  );
  if (reward?.player_id !== input.playerId) {
    throw new AppError('NOT_FOUND', '升级奖励不存在');
  }
  const mail = await getDocOrNull<StoredMailRecord>(tx.collection('mail').doc(input.mailId));
  if (mail?.player_id !== input.playerId) {
    throw new AppError('NOT_FOUND', '站内信不存在');
  }
  const { activeCityId, activeInbox } = await resolveActiveCityInboxInCloudbaseTx(
    tx,
    input.playerId,
  );
  if (reward.claimed_at !== null) {
    return resolveAlreadyClaimedInTx({ tx, input, reward, mail, activeCityId, activeInbox });
  }
  if (!activeCityId) {
    throw new AppError('CITY_ENDED', '城市已结束');
  }
  return claimUnclaimedRewardInTx({ tx, input, reward, mail, activeCityId, activeInbox });
}

async function claimLevelRewardInCloudbase(
  db: CloudbaseDatabase,
  input: ClaimLevelRewardTxInput,
): Promise<ClaimLevelRewardTxResult> {
  return runWithTxRetries(() => db.runTransaction((tx) => runClaimLevelRewardInTx(tx, input)));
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

function stripDocId(doc: object): Record<string, unknown> {
  return Object.fromEntries(Object.entries(doc).filter(([key]) => key !== 'id'));
}

async function listRegionResultsByCountryDateInCloudbase(
  db: CloudbaseDatabase,
  countryId: string,
  gameDate: number,
  regionIds?: readonly string[],
): Promise<RegionResultDoc[]> {
  if (regionIds && regionIds.length > 0) {
    const ids = regionIds.map((r) => `${r}_${String(gameDate)}`);
    const res = await db
      .collection('region_result')
      .where({ _id: db.command.in(ids) })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<RegionResultDoc>>();
    return res.data.map(fromStoredDoc);
  }
  const res = await db
    .collection('region_result')
    .where({ country_id: countryId, game_date: gameDate })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<RegionResultDoc>>();
  return res.data.map(fromStoredDoc);
}

async function findLatestNationalDemandInCloudbase(
  db: CloudbaseDatabase,
  countryId: string,
): Promise<NationalDemandDoc | null> {
  const res = await db
    .collection('national_demand')
    .where({ country_id: countryId })
    .orderBy('game_date', 'desc')
    .limit(1)
    .get<StoredDoc<NationalDemandDoc>>();
  const first = res.data[0];
  return first ? fromStoredDoc(first) : null;
}

async function listForeignMarketsInCloudbase(
  db: CloudbaseDatabase,
  countryId: string,
): Promise<ForeignMarketDoc[]> {
  const res = await db
    .collection('foreign_market')
    .where({ country_id: countryId })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<ForeignMarketDoc>>();
  return res.data.map(fromStoredDoc).sort((a, b) => a.category.localeCompare(b.category));
}

async function setCloudbaseDocById(collection: string, doc: { id: string }): Promise<void> {
  await getDatabase()
    .collection(collection)
    .doc(doc.id)
    .set({ data: stripDocId(doc) });
}

async function findCloudbaseDocById<T extends { id: string }>(
  collection: string,
  id: string,
): Promise<T | null> {
  const doc = await getDocOrNull<StoredDoc<T>>(getDatabase().collection(collection).doc(id));
  return doc ? fromStoredDoc(doc) : null;
}

const EXPIRED_DELETE_BATCH_LIMIT = 100;
const NATIONAL_DEMAND_ID_CHUNK_SIZE = 100;

async function deleteExpiredRegionResultsInCloudbase(
  db: CloudbaseDatabase,
  beforeMs: number,
  limit = EXPIRED_DELETE_BATCH_LIMIT,
): Promise<DeleteExpiredRegionResultsOutcome> {
  const batchLimit = Math.max(1, Math.min(EXPIRED_DELETE_BATCH_LIMIT, Math.trunc(limit)));
  const found = await db
    .collection('region_result')
    .where({ created_at: db.command.lt(beforeMs) })
    .field({ _id: true })
    .limit(batchLimit)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) {
    return { deleted: 0, hasMore: false };
  }
  const removed = await db
    .collection('region_result')
    .where({ _id: db.command.in(ids) })
    .remove();
  return {
    deleted: removed.stats?.removed ?? ids.length,
    hasMore: ids.length >= batchLimit,
  };
}

async function listExistingNationalDemandIdsInCloudbase(
  db: CloudbaseDatabase,
  ids: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = Array.from(new Set(ids));
  const existing = new Set<string>();
  for (let i = 0; i < uniqueIds.length; i += NATIONAL_DEMAND_ID_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + NATIONAL_DEMAND_ID_CHUNK_SIZE);
    const res = await db
      .collection('national_demand')
      .where({ _id: db.command.in(chunk) })
      .field({ _id: true })
      .limit(chunk.length)
      .get<{ _id: string }>();
    for (const doc of res.data) {
      existing.add(doc._id);
    }
  }
  return existing;
}

function buildCloudbaseTradeSettlementMethods(): Pick<
  TradeRepository,
  | 'saveRegionResult'
  | 'findRegionResultById'
  | 'findLatestRegionResult'
  | 'listRegionResultsByCountryGameDate'
  | 'deleteExpiredRegionResults'
  | 'saveNationalDemand'
  | 'findNationalDemandById'
  | 'listExistingNationalDemandIds'
  | 'findLatestNationalDemand'
  | 'listForeignMarketsByCountry'
  | 'upsertForeignMarkets'
> {
  return {
    saveRegionResult: (doc) => setCloudbaseDocById('region_result', doc),
    findRegionResultById: (id) => findCloudbaseDocById<RegionResultDoc>('region_result', id),
    findLatestRegionResult: (regionId, gameDate) =>
      findLatestRegionResultInCloudbase(getDatabase(), regionId, gameDate),
    listRegionResultsByCountryGameDate: (countryId, gameDate, regionIds) =>
      listRegionResultsByCountryDateInCloudbase(getDatabase(), countryId, gameDate, regionIds),
    deleteExpiredRegionResults: (beforeMs, limit) =>
      deleteExpiredRegionResultsInCloudbase(getDatabase(), beforeMs, limit),
    saveNationalDemand: (doc) => setCloudbaseDocById('national_demand', doc),
    findNationalDemandById: (id) => findCloudbaseDocById<NationalDemandDoc>('national_demand', id),
    listExistingNationalDemandIds: (ids) =>
      listExistingNationalDemandIdsInCloudbase(getDatabase(), ids),
    findLatestNationalDemand: (countryId) =>
      findLatestNationalDemandInCloudbase(getDatabase(), countryId),
    listForeignMarketsByCountry: (countryId) =>
      listForeignMarketsInCloudbase(getDatabase(), countryId),
    async upsertForeignMarkets(docs) {
      await Promise.all(docs.map((doc) => setCloudbaseDocById('foreign_market', doc)));
    },
  };
}

async function findCreditsByCityAndSeqsInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
  seqs: readonly number[],
): Promise<CreditDoc[]> {
  const uniqueSeqs = Array.from(new Set(seqs));
  if (uniqueSeqs.length === 0) return [];
  const res = await db
    .collection('credit')
    .where({ city_id: cityId, seq: db.command.in(uniqueSeqs) })
    .limit(Math.min(CLOUDBASE_MAX_LIMIT, uniqueSeqs.length))
    .get<StoredDoc<CreditDoc>>();
  return res.data.map(fromStoredDoc).sort((a, b) => a.seq - b.seq);
}

async function findMailByIdInCloudbase(db: CloudbaseDatabase, mailId: string) {
  const doc = await getDocOrNull<StoredMailRecord>(db.collection('mail').doc(mailId));
  return doc ? toServerMailDocFromCloudbase(doc) : null;
}

async function anonymizeSingleCollectionBatch(
  db: CloudbaseDatabase,
  collection: 'ad_grant' | 'free_grant',
  playerId: string,
  limit: number,
): Promise<{ count: number; hasMore: boolean }> {
  const found = await db
    .collection(collection)
    .where({ player_id: playerId })
    .field({ _id: true })
    .limit(limit)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) return { count: 0, hasMore: false };
  const updated = await db
    .collection(collection)
    .where({ _id: db.command.in(ids), player_id: playerId })
    .update({ data: { player_id: '' } });
  return { count: updated.stats?.updated ?? ids.length, hasMore: ids.length >= limit };
}

async function anonymizePlayerGrantsInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  limit: number,
): Promise<{ anonymizedAdGrants: number; anonymizedFreeGrants: number; hasMore: boolean }> {
  const maxBatch = Math.max(1, Math.min(EXPIRED_DELETE_BATCH_LIMIT, Math.trunc(limit)));
  const [adRes, freeRes] = await Promise.all([
    anonymizeSingleCollectionBatch(db, 'ad_grant', playerId, maxBatch),
    anonymizeSingleCollectionBatch(db, 'free_grant', playerId, maxBatch),
  ]);
  return {
    anonymizedAdGrants: adRes.count,
    anonymizedFreeGrants: freeRes.count,
    hasMore: adRes.hasMore || freeRes.hasMore,
  };
}

async function listOldCreditsBatchInCloudbase(
  db: CloudbaseDatabase,
  createdBeforeMs: number,
  limit: number,
  afterId?: string,
): Promise<CreditDoc[]> {
  const _ = db.command;
  const maxBatch = Math.max(1, Math.min(EXPIRED_DELETE_BATCH_LIMIT, Math.trunc(limit)));
  const where: Record<string, unknown> = { created_at: _.lte(createdBeforeMs) };
  if (afterId !== undefined) where._id = _.gt(afterId);
  const res = await db
    .collection('credit')
    .where(where)
    .orderBy('_id', 'asc')
    .limit(maxBatch)
    .get<StoredDoc<CreditDoc>>();
  return res.data.map(fromStoredDoc);
}

async function deleteCreditsByIdsInCloudbase(
  db: CloudbaseDatabase,
  ids: readonly string[],
): Promise<number> {
  const uniqueIds = Array.from(new Set(ids));
  if (uniqueIds.length === 0) return 0;
  let removedTotal = 0;
  for (let i = 0; i < uniqueIds.length; i += EXPIRED_DELETE_BATCH_LIMIT) {
    const chunk = uniqueIds.slice(i, i + EXPIRED_DELETE_BATCH_LIMIT);
    const res = await db
      .collection('credit')
      .where({ _id: db.command.in(chunk) })
      .remove();
    removedTotal += res.stats?.removed ?? chunk.length;
  }
  return removedTotal;
}

function buildCloudbaseTradeMaintenanceMethods(): Pick<
  TradeRepository,
  | 'claimLevelRewardTransaction'
  | 'deleteRewardsByPlayer'
  | 'anonymizePlayerGrantsBatch'
  | 'listOldCreditsBatch'
  | 'deleteCreditsByIds'
> {
  return {
    claimLevelRewardTransaction: (input) => claimLevelRewardInCloudbase(getDatabase(), input),
    async deleteRewardsByPlayer(playerId) {
      const res = await getDatabase().collection('reward').where({ player_id: playerId }).remove();
      return res.stats?.removed ?? 0;
    },
    anonymizePlayerGrantsBatch: (playerId, limit) =>
      anonymizePlayerGrantsInCloudbase(getDatabase(), playerId, limit),
    listOldCreditsBatch: (createdBeforeMs, limit, afterId) =>
      listOldCreditsBatchInCloudbase(getDatabase(), createdBeforeMs, limit, afterId),
    deleteCreditsByIds: (ids) => deleteCreditsByIdsInCloudbase(getDatabase(), ids),
  };
}

/** 微信云数据库版 trade 仓储：所有入账、离线记录、升级奖励与过路费划转均使用 doc() 事务保证幂等与连续序号。 */
export function createCloudbaseTradeRepository(): TradeRepository {
  return {
    grantCreditIdempotent: (input) => grantCreditInCloudbase(getDatabase(), input),
    listCredits: (cityId, afterSeq, limit) =>
      listCreditsInCloudbase(getDatabase(), cityId, afterSeq, limit),
    findCreditsByCityAndSeqs: (cityId, seqs) =>
      findCreditsByCityAndSeqsInCloudbase(getDatabase(), cityId, seqs),
    createOfflineClaimWithCredit: (input) => createOfflineClaimInCloudbase(getDatabase(), input),
    collectOfflineClaim: (input) => collectOfflineClaimInCloudbase(getDatabase(), input),
    transferTollToCredit: (input) => transferTollInCloudbase(getDatabase(), input),

    createAdGrant: (doc) => createAdGrantInCloudbase(getDatabase(), doc),
    findAdGrantById: (adGrantId) => findCloudbaseDocById<AdGrantDoc>('ad_grant', adGrantId),
    findAdGrantByTransactionId: (transactionId) =>
      findAdGrantByTransactionIdInCloudbase(getDatabase(), transactionId),
    verifyAdGrantByCallback: (input) => verifyAdGrantByCallbackInCloudbase(getDatabase(), input),
    cancelVerifiedAdGrant: (adGrantId) =>
      cancelVerifiedAdGrantInCloudbase(getDatabase(), adGrantId),

    async listVerifiedAdGrants(playerId, cityId) {
      const res = await getDatabase()
        .collection('ad_grant')
        .where({ player_id: playerId, city_id: cityId, state: 'verified' })
        .orderBy('shown_at', 'asc')
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredDoc<AdGrantDoc>>();
      return res.data.map(fromStoredDoc);
    },

    listStaleVerifiedAdGrants: (verifiedBeforeMs, limit) =>
      listStaleVerifiedAdGrantsInCloudbase(getDatabase(), verifiedBeforeMs, limit),

    listExecutedSpeedupGrants: (cityId) =>
      listExecutedSpeedupGrantsInCloudbase(getDatabase(), cityId),

    executeAdGrantTransaction: (input) => executeAdGrantInCloudbase(getDatabase(), input),
    claimFreeGrantSlot: (input) => claimFreeGrantSlotInCloudbase(getDatabase(), input),
    async releaseFreeGrantSlot(id) {
      await getDatabase().collection('free_grant').where({ _id: id }).remove();
    },
    executeFreeGrantPurposeTransaction: (input) =>
      executeFreeGrantPurposeInCloudbase(getDatabase(), input),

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

    findOfflineClaimById: (id) => findCloudbaseDocById<OfflineClaimDoc>('offline_claim', id),
    findRewardByMailId: (mailId) => findCloudbaseDocById<RewardDoc>('reward', mailId),
    findMailById: (mailId) => findMailByIdInCloudbase(getDatabase(), mailId),

    ...buildCloudbaseTradeSettlementMethods(),
    ...buildCloudbaseTradeMaintenanceMethods(),
  };
}
