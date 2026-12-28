import type { MailCategory, MailPayload } from '@city-link/protocol';
import type { CityDoc, CityInboxDoc } from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import {
  AppError,
  isCityEndedOrEnding,
  normalizeMailCategory,
  normalizeMailKind,
  type ServerMailDoc,
} from '../../modules/shared';
import type {
  AdGrantDoc,
  CitySyncGuard,
  ClaimLevelRewardTxInput,
  ClaimLevelRewardTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
  CreditCounterDoc,
  CreditDoc,
  DeleteExpiredRegionResultsOutcome,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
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
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

interface StoredMailRecord {
  _id: string;
  player_id: string;
  city_id?: string | null;
  category: MailCategory | 'action_required';
  kind: string;
  payload: Record<string, unknown>;
  created_at: number;
  read_at: number | null;
  resolved_at: number | null;
  expires_at: number | null;
}

function toServerMailDoc(record: StoredMailRecord): ServerMailDoc {
  return {
    id: record._id,
    player_id: record.player_id,
    city_id: record.city_id ?? null,
    category: normalizeMailCategory(record.category),
    kind: normalizeMailKind(record.kind),
    payload: record.payload as MailPayload,
    created_at: record.created_at,
    read_at: record.read_at,
    resolved_at: record.resolved_at,
    expires_at: record.expires_at,
  };
}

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

async function resolveActiveCityInboxInTx(
  tx: CloudbaseTransaction,
  playerId: string,
): Promise<{ activeCityId: string | null; activeInbox: StoredDoc<CityInboxDoc> | null }> {
  const player = await getDocOrNull<StoredDoc<PlayerDoc>>(tx.collection('player').doc(playerId));
  const cityId = player?.city_id ?? null;
  if (!cityId) return { activeCityId: null, activeInbox: null };
  const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
  if (isCityEndedOrEnding(city)) return { activeCityId: null, activeInbox: null };
  const activeInbox = await getDocOrNull<StoredDoc<CityInboxDoc>>(
    tx.collection('city_inbox').doc(cityId),
  );
  return { activeCityId: cityId, activeInbox };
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
    mail: toServerMailDoc(finalMail),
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
  const creditRes = await insertCreditInTx(tx, {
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
    mail: toServerMailDoc({ ...mail, ...mailPatch }),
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
  const { activeCityId, activeInbox } = await resolveActiveCityInboxInTx(tx, input.playerId);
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

    ...buildCloudbaseTradeSettlementMethods(),
    claimLevelRewardTransaction: (input) => claimLevelRewardInCloudbase(getDatabase(), input),
  };
}
