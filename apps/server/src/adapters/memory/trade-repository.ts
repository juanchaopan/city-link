import { AppError } from '../../modules/shared';
import type {
  ClaimLevelRewardTxInput,
  ClaimLevelRewardTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
  DeleteExpiredRegionResultsOutcome,
  ForeignMarketDoc,
  GrantCreditTxInput,
  GrantCreditTxResult,
  NationalDemandDoc,
  RegionResultDoc,
  TradeRepository,
  TransferTollTxInput,
  TransferTollTxResult,
} from '../../modules/trade/repository/trade-repository';
import {
  cloneRecord,
  createMemoryDatabase,
  type MemoryDatabase,
  type StoredMemoryMailDoc,
} from './store';
import {
  cancelVerifiedAdGrantInMemory,
  claimFreeGrantSlotInMemory,
  createAdGrantInMemory,
  findAdGrantByTransactionIdInMemory,
  insertCreditIfAbsentInMemory,
  listExecutedSpeedupGrantsInMemory,
  listStaleVerifiedAdGrantsInMemory,
  passesCityGuardInMemory,
  resolveActiveCityInboxInMemory,
  runExecuteAdGrantInMemory,
  runExecuteFreeGrantInMemory,
  toServerMailDocFromMemory,
  verifyAdGrantByCallbackInMemory,
} from './trade-ad-tx';

function runGrantCreditInMemory(
  db: MemoryDatabase,
  input: GrantCreditTxInput,
): GrantCreditTxResult {
  if (!passesCityGuardInMemory(db, input.cityId, input.cityGuard)) {
    return { status: 'stale' };
  }
  const res = insertCreditIfAbsentInMemory(db, input);
  return res.created
    ? { status: 'created', credit: res.credit }
    : { status: 'existing', credit: res.credit };
}

function runOfflineClaimTxInMemory(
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
  const creditRes = insertCreditIfAbsentInMemory(db, {
    cityId: input.claim.city_id,
    source: 'offline',
    sourceId: input.claim.id,
    amount: input.totalTax,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  return !existingClaim || creditRes.created
    ? { status: 'created', claim: cloneRecord(storedClaim), credit: creditRes.credit }
    : { status: 'existing', claim: cloneRecord(storedClaim), credit: creditRes.credit };
}

function runTransferTollInMemory(
  db: MemoryDatabase,
  input: TransferTollTxInput,
): TransferTollTxResult {
  if (!passesCityGuardInMemory(db, input.cityId, input.cityGuard)) {
    return { status: 'stale' };
  }
  if (input.amount <= 0) return { status: 'skipped' };

  const sourceId = `${input.cityId}_${String(input.tollUpto)}`;
  const creditId = `toll:${sourceId}`;
  const existing = db.credits.get(creditId);
  if (existing) {
    return { status: 'already_credited', credit: cloneRecord(existing) };
  }

  const inbox = db.cityInboxes.get(input.cityId);
  if (!inbox || inbox.toll_pending <= 0) {
    return { status: 'skipped' };
  }
  const deductAmount = Math.min(input.amount, inbox.toll_pending);
  const created = insertCreditIfAbsentInMemory(db, {
    cityId: input.cityId,
    source: 'toll',
    sourceId,
    amount: deductAmount,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  if (created.created) {
    inbox.toll_pending = Math.max(0, inbox.toll_pending - deductAmount);
    inbox.toll_credited_at = input.nowMs;
    return { status: 'created', credit: created.credit };
  }
  return { status: 'already_credited', credit: created.credit };
}

function findLatestRegionResultInMemory(
  db: MemoryDatabase,
  regionId: string,
  gameDate?: number,
): RegionResultDoc | null {
  if (gameDate !== undefined) {
    for (let d = gameDate; d >= Math.max(0, gameDate - 1); d -= 1) {
      const found = db.regionResults.get(`${regionId}_${String(d)}`);
      if (found) return cloneRecord(found);
    }
    return null;
  }
  const latest = Array.from(db.regionResults.values())
    .filter((doc) => doc.region_id === regionId)
    .sort((a, b) => b.game_date - a.game_date)[0];
  return latest ? cloneRecord(latest) : null;
}

function finalizeClaimedRewardInMemory(
  db: MemoryDatabase,
  input: ClaimLevelRewardTxInput,
  reward: NonNullable<ReturnType<MemoryDatabase['rewards']['get']>>,
  mail: StoredMemoryMailDoc,
): ClaimLevelRewardTxResult {
  const creditId = `level_reward:${input.mailId}`;
  const existingCredit = db.credits.get(creditId);
  if (!existingCredit) {
    throw new AppError('INTERNAL', '升级奖励入账记录缺失');
  }
  const { inbox } = resolveActiveCityInboxInMemory(db, input.playerId);
  if (mail.resolved_at === null) {
    mail.resolved_at = input.nowMs;
    mail.read_at = mail.read_at ?? input.nowMs;
    mail.expires_at = mail.expires_at ?? input.mailExpiresAt;
    if (inbox) inbox.mail_version += 1;
  }
  return {
    alreadyClaimed: true,
    reward: cloneRecord(reward),
    credit: cloneRecord(existingCredit),
    mail: toServerMailDocFromMemory(mail),
    mailVersion: inbox?.mail_version ?? 0,
  };
}

function markMemoryMailResolved(mail: StoredMemoryMailDoc, input: ClaimLevelRewardTxInput): void {
  mail.resolved_at = mail.resolved_at ?? input.nowMs;
  mail.read_at = mail.read_at ?? input.nowMs;
  mail.expires_at = mail.expires_at ?? input.mailExpiresAt;
}

function claimUnclaimedRewardInMemory(
  db: MemoryDatabase,
  input: ClaimLevelRewardTxInput,
  reward: NonNullable<ReturnType<MemoryDatabase['rewards']['get']>>,
  mail: StoredMemoryMailDoc,
): ClaimLevelRewardTxResult {
  const { activeCityId, inbox } = resolveActiveCityInboxInMemory(db, input.playerId);
  if (!activeCityId) {
    throw new AppError('CITY_ENDED', '城市已结束');
  }

  const creditRes = insertCreditIfAbsentInMemory(db, {
    cityId: activeCityId,
    source: 'level_reward',
    sourceId: input.mailId,
    amount: reward.money,
    gameDate: input.gameDate,
    nowMs: input.nowMs,
  });
  if (inbox && (creditRes.created || mail.resolved_at === null)) {
    inbox.mail_version += 1;
  }
  reward.claimed_at = input.nowMs;
  reward.credited_city_id = creditRes.created ? activeCityId : creditRes.credit.city_id;
  markMemoryMailResolved(mail, input);
  return {
    alreadyClaimed: !creditRes.created,
    reward: cloneRecord(reward),
    credit: creditRes.credit,
    mail: toServerMailDocFromMemory(mail),
    mailVersion: inbox?.mail_version ?? 0,
  };
}

function claimLevelRewardInMemory(
  db: MemoryDatabase,
  input: ClaimLevelRewardTxInput,
): ClaimLevelRewardTxResult {
  const reward = db.rewards.get(input.mailId);
  if (reward?.player_id !== input.playerId) {
    throw new AppError('NOT_FOUND', '升级奖励不存在');
  }
  const mail = db.mails.get(input.mailId);
  if (mail?.player_id !== input.playerId) {
    throw new AppError('NOT_FOUND', '站内信不存在');
  }
  if (reward.claimed_at !== null) {
    return finalizeClaimedRewardInMemory(db, input, reward, mail);
  }
  return claimUnclaimedRewardInMemory(db, input, reward, mail);
}

function listRegionResultsByCountryDateInMemory(
  db: MemoryDatabase,
  countryId: string,
  gameDate: number,
  regionIds?: readonly string[],
): RegionResultDoc[] {
  if (regionIds && regionIds.length > 0) {
    const out: RegionResultDoc[] = [];
    for (const regionId of regionIds) {
      const found = db.regionResults.get(`${regionId}_${String(gameDate)}`);
      if (found) out.push(cloneRecord(found));
    }
    return out;
  }
  return Array.from(db.regionResults.values())
    .filter((doc) => doc.country_id === countryId && doc.game_date === gameDate)
    .map(cloneRecord);
}

const DEFAULT_EXPIRED_DELETE_BATCH_LIMIT = 100;

function deleteExpiredRegionResultsInMemory(
  db: MemoryDatabase,
  beforeMs: number,
  limit = DEFAULT_EXPIRED_DELETE_BATCH_LIMIT,
): DeleteExpiredRegionResultsOutcome {
  const maxBatch = Math.max(1, Math.trunc(limit));
  const expiredIds: string[] = [];
  for (const [id, doc] of db.regionResults.entries()) {
    if (typeof doc.created_at === 'number' && doc.created_at < beforeMs) {
      expiredIds.push(id);
      if (expiredIds.length > maxBatch) break;
    }
  }
  const hasMore = expiredIds.length > maxBatch;
  const toDelete = hasMore ? expiredIds.slice(0, maxBatch) : expiredIds;
  for (const id of toDelete) {
    db.regionResults.delete(id);
  }
  return { deleted: toDelete.length, hasMore };
}

function listExistingNationalDemandIdsInMemory(
  db: MemoryDatabase,
  ids: readonly string[],
): Set<string> {
  const existing = new Set<string>();
  for (const id of ids) {
    if (db.nationalDemands.has(id)) {
      existing.add(id);
    }
  }
  return existing;
}

function findLatestNationalDemandInMemory(
  db: MemoryDatabase,
  countryId: string,
): NationalDemandDoc | null {
  const latest = Array.from(db.nationalDemands.values())
    .filter((doc) => doc.country_id === countryId)
    .sort((a, b) => b.game_date - a.game_date)[0];
  return latest ? cloneRecord(latest) : null;
}

function listForeignMarketsInMemory(db: MemoryDatabase, countryId: string): ForeignMarketDoc[] {
  return Array.from(db.foreignMarkets.values())
    .filter((doc) => doc.country_id === countryId)
    .sort((a, b) => a.category.localeCompare(b.category))
    .map(cloneRecord);
}

function buildMemoryTradeSettlementMethods(
  db: MemoryDatabase,
): Pick<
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
    saveRegionResult(doc) {
      db.regionResults.set(doc.id, cloneRecord(doc));
      return Promise.resolve();
    },
    findRegionResultById(id) {
      const found = db.regionResults.get(id);
      return Promise.resolve(found ? cloneRecord(found) : null);
    },
    findLatestRegionResult: (regionId, gameDate) =>
      Promise.resolve(findLatestRegionResultInMemory(db, regionId, gameDate)),
    listRegionResultsByCountryGameDate: (countryId, gameDate, regionIds) =>
      Promise.resolve(listRegionResultsByCountryDateInMemory(db, countryId, gameDate, regionIds)),
    deleteExpiredRegionResults: (beforeMs, limit) =>
      Promise.resolve(deleteExpiredRegionResultsInMemory(db, beforeMs, limit)),
    saveNationalDemand(doc) {
      db.nationalDemands.set(doc.id, cloneRecord(doc));
      return Promise.resolve();
    },
    findNationalDemandById(id) {
      const found = db.nationalDemands.get(id);
      return Promise.resolve(found ? cloneRecord(found) : null);
    },
    listExistingNationalDemandIds: (ids) =>
      Promise.resolve(listExistingNationalDemandIdsInMemory(db, ids)),
    findLatestNationalDemand: (countryId) =>
      Promise.resolve(findLatestNationalDemandInMemory(db, countryId)),
    listForeignMarketsByCountry: (countryId) =>
      Promise.resolve(listForeignMarketsInMemory(db, countryId)),
    upsertForeignMarkets(docs) {
      for (const doc of docs) {
        db.foreignMarkets.set(doc.id, cloneRecord(doc));
      }
      return Promise.resolve();
    },
  };
}

function listVerifiedAdGrantsInMemory(db: MemoryDatabase, playerId: string, cityId: string) {
  return Array.from(db.adGrants.values())
    .filter((g) => g.player_id === playerId && g.city_id === cityId && g.state === 'verified')
    .sort((a, b) => a.shown_at - b.shown_at)
    .map(cloneRecord);
}

function countFreeGrantsByDateInMemory(
  db: MemoryDatabase,
  playerId: string,
  date: string,
): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const grant of db.freeGrants.values()) {
    if (grant.player_id === playerId && grant.date === date) {
      counts[grant.purpose] = (counts[grant.purpose] ?? 0) + 1;
    }
  }
  return counts;
}

function findCloned<T>(map: ReadonlyMap<string, T>, id: string): Promise<T | null> {
  const found = map.get(id);
  return Promise.resolve(found ? cloneRecord(found) : null);
}

function buildMemoryTradeAdMethods(
  db: MemoryDatabase,
): Pick<
  TradeRepository,
  | 'createAdGrant'
  | 'findAdGrantById'
  | 'findAdGrantByTransactionId'
  | 'verifyAdGrantByCallback'
  | 'cancelVerifiedAdGrant'
  | 'listVerifiedAdGrants'
  | 'listStaleVerifiedAdGrants'
  | 'listExecutedSpeedupGrants'
  | 'executeAdGrantTransaction'
  | 'claimFreeGrantSlot'
  | 'releaseFreeGrantSlot'
  | 'executeFreeGrantPurposeTransaction'
  | 'countFreeGrantsByDate'
  | 'findOfflineClaimById'
  | 'findRewardByMailId'
  | 'findMailById'
> {
  return {
    createAdGrant: (doc) => Promise.resolve(createAdGrantInMemory(db, doc)),
    findAdGrantById: (adGrantId) => findCloned(db.adGrants, adGrantId),
    findAdGrantByTransactionId: (transactionId) =>
      Promise.resolve(findAdGrantByTransactionIdInMemory(db, transactionId)),
    verifyAdGrantByCallback: (input) => Promise.resolve(verifyAdGrantByCallbackInMemory(db, input)),
    cancelVerifiedAdGrant: (adGrantId) =>
      Promise.resolve(cancelVerifiedAdGrantInMemory(db, adGrantId)),
    listVerifiedAdGrants: (playerId, cityId) =>
      Promise.resolve(listVerifiedAdGrantsInMemory(db, playerId, cityId)),
    listStaleVerifiedAdGrants: (verifiedBeforeMs, limit) =>
      Promise.resolve(listStaleVerifiedAdGrantsInMemory(db, verifiedBeforeMs, limit)),
    listExecutedSpeedupGrants: (cityId) =>
      Promise.resolve(listExecutedSpeedupGrantsInMemory(db, cityId)),
    executeAdGrantTransaction: (input) => Promise.resolve(runExecuteAdGrantInMemory(db, input)),
    claimFreeGrantSlot: (input) => Promise.resolve(claimFreeGrantSlotInMemory(db, input)),
    releaseFreeGrantSlot(id) {
      db.freeGrants.delete(id);
      return Promise.resolve();
    },
    executeFreeGrantPurposeTransaction: (input) =>
      Promise.resolve(runExecuteFreeGrantInMemory(db, input)),
    countFreeGrantsByDate: (playerId, date) =>
      Promise.resolve(countFreeGrantsByDateInMemory(db, playerId, date)),
    findOfflineClaimById: (id) => findCloned(db.offlineClaims, id),
    findRewardByMailId: (mailId) => findCloned(db.rewards, mailId),
    findMailById: (mailId) => {
      const found = db.mails.get(mailId);
      return Promise.resolve(found ? toServerMailDocFromMemory(found) : null);
    },
  };
}

/** 内存版 trade 仓储：支持防重连续序号入账、离线收益入账、过路费入账、地区结算三集合、升级奖励与广告执行事务。 */
export function createMemoryTradeRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): TradeRepository {
  return {
    grantCreditIdempotent: (input) => Promise.resolve(runGrantCreditInMemory(db, input)),
    listCredits(cityId, afterSeq, limit) {
      const matched = Array.from(db.credits.values())
        .filter((c) => c.city_id === cityId && c.seq > afterSeq)
        .sort((a, b) => a.seq - b.seq);
      const sliced = matched.slice(0, limit).map(cloneRecord);
      const inboxSeq = db.cityInboxes.get(cityId)?.credit_seq ?? 0;
      const counterSeq = Math.max(0, (db.creditCounters.get(cityId)?.next_seq ?? 1) - 1);
      const highestCreditSeq = matched[matched.length - 1]?.seq ?? 0;
      return Promise.resolve({
        credits: sliced,
        latestSeq: Math.max(inboxSeq, counterSeq, highestCreditSeq),
      });
    },
    findCreditsByCityAndSeqs(cityId, seqs) {
      if (seqs.length === 0) return Promise.resolve([]);
      const seqSet = new Set(seqs);
      const matched = Array.from(db.credits.values())
        .filter((c) => c.city_id === cityId && seqSet.has(c.seq))
        .sort((a, b) => a.seq - b.seq)
        .map(cloneRecord);
      return Promise.resolve(matched);
    },
    createOfflineClaimWithCredit: (input) => Promise.resolve(runOfflineClaimTxInMemory(db, input)),
    transferTollToCredit: (input) => Promise.resolve(runTransferTollInMemory(db, input)),
    ...buildMemoryTradeAdMethods(db),
    ...buildMemoryTradeSettlementMethods(db),
    claimLevelRewardTransaction: (input) => Promise.resolve(claimLevelRewardInMemory(db, input)),
  };
}
