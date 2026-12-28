import type { MailPayload } from '@city-link/protocol';
import {
  AppError,
  isCityEndedOrEnding,
  normalizeMailCategory,
  normalizeMailKind,
  type ServerMailDoc,
} from '../../modules/shared';
import type {
  CitySyncGuard,
  ClaimLevelRewardTxInput,
  ClaimLevelRewardTxResult,
  CreateOfflineClaimTxInput,
  CreateOfflineClaimTxResult,
  CreditDoc,
  DeleteExpiredRegionResultsOutcome,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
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

function passesCityGuard(db: MemoryDatabase, cityId: string, guard?: CitySyncGuard): boolean {
  if (!guard) return true;
  const city = db.cities.get(cityId);
  return city?.status === 'active' && city.sync_seq === guard.expectedSyncSeq;
}

function insertCreditIfAbsentInMemory(
  db: MemoryDatabase,
  params: {
    cityId: string;
    source: CreditDoc['source'];
    sourceId: string;
    amount: number;
    gameDate: number;
    nowMs: number;
  },
): { created: boolean; credit: CreditDoc } {
  const creditId = `${params.source}:${params.sourceId}`;
  const existing = db.credits.get(creditId);
  if (existing) {
    return { created: false, credit: cloneRecord(existing) };
  }

  const counter = db.creditCounters.get(params.cityId);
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
  db.credits.set(creditId, credit);

  if (counter) {
    counter.next_seq = seq + 1;
  } else {
    db.creditCounters.set(params.cityId, {
      id: params.cityId,
      city_id: params.cityId,
      next_seq: seq + 1,
    });
  }
  const inbox = db.cityInboxes.get(params.cityId);
  if (inbox) {
    inbox.credit_seq = seq;
  }
  return { created: true, credit: cloneRecord(credit) };
}

function runGrantCreditInMemory(
  db: MemoryDatabase,
  input: GrantCreditTxInput,
): GrantCreditTxResult {
  if (!passesCityGuard(db, input.cityId, input.cityGuard)) {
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
  if (!passesCityGuard(db, input.claim.city_id, input.cityGuard)) {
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
  if (!passesCityGuard(db, input.cityId, input.cityGuard)) {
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

function runExecuteAdGrantInMemory(
  db: MemoryDatabase,
  input: ExecuteAdGrantTxInput,
): ExecuteAdGrantTxResult {
  if (!passesCityGuard(db, input.cityId, input.cityGuard)) {
    return { status: 'stale' };
  }
  const grant = db.adGrants.get(input.adGrantId);
  if (grant?.state !== 'verified' || grant.city_id !== input.cityId) {
    return { status: 'skipped' };
  }

  const resultPayload: { speedupSec?: number; creditSeq?: number } = {};
  if (input.creditAmount !== undefined && input.creditAmount > 0) {
    const creditRes = insertCreditIfAbsentInMemory(db, {
      cityId: input.cityId,
      source: 'ad_money',
      sourceId: grant.id,
      amount: input.creditAmount,
      gameDate: input.gameDate,
      nowMs: input.nowMs,
    });
    resultPayload.creditSeq = creditRes.credit.seq;
  }
  if (input.speedupSec !== undefined && input.speedupSec > 0) {
    resultPayload.speedupSec = input.speedupSec;
  }
  grant.state = 'executed';
  grant.executed_at = input.nowMs;
  grant.result = resultPayload;
  return { status: 'executed', adGrant: cloneRecord(grant) };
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

function toServerMailDocFromMemory(raw: StoredMemoryMailDoc): ServerMailDoc {
  return {
    id: raw.id,
    player_id: raw.player_id,
    city_id: raw.city_id ?? null,
    category: normalizeMailCategory(raw.category),
    kind: normalizeMailKind(raw.kind),
    payload: cloneRecord(raw.payload) as MailPayload,
    created_at: raw.created_at,
    read_at: raw.read_at,
    resolved_at: raw.resolved_at,
    expires_at: raw.expires_at,
  };
}

function resolveActiveCityInboxInMemory(db: MemoryDatabase, playerId: string) {
  const player = db.players.get(playerId);
  const cityId = player?.city_id ?? null;
  const city = cityId ? db.cities.get(cityId) : undefined;
  const activeCityId = city && !isCityEndedOrEnding(city) ? city.id : null;
  const inbox = activeCityId ? db.cityInboxes.get(activeCityId) : undefined;
  return { activeCityId, inbox };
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

    createOfflineClaimWithCredit: (input) => Promise.resolve(runOfflineClaimTxInMemory(db, input)),
    transferTollToCredit: (input) => Promise.resolve(runTransferTollInMemory(db, input)),

    listVerifiedAdGrants(playerId, cityId) {
      const list = Array.from(db.adGrants.values())
        .filter((g) => g.player_id === playerId && g.city_id === cityId && g.state === 'verified')
        .sort((a, b) => a.shown_at - b.shown_at)
        .map(cloneRecord);
      return Promise.resolve(list);
    },

    listExecutedSpeedupAdGrants(cityId) {
      const list = Array.from(db.adGrants.values())
        .filter(
          (g) =>
            g.city_id === cityId && g.purpose === 'speed_up_construction' && g.state === 'executed',
        )
        .map(cloneRecord);
      return Promise.resolve(list);
    },

    executeAdGrantTransaction: (input) => Promise.resolve(runExecuteAdGrantInMemory(db, input)),

    countFreeGrantsByDate(playerId, date) {
      const counts: Record<string, number> = {};
      for (const grant of db.freeGrants.values()) {
        if (grant.player_id === playerId && grant.date === date) {
          counts[grant.purpose] = (counts[grant.purpose] ?? 0) + 1;
        }
      }
      return Promise.resolve(counts);
    },

    ...buildMemoryTradeSettlementMethods(db),
    claimLevelRewardTransaction: (input) => Promise.resolve(claimLevelRewardInMemory(db, input)),
  };
}
