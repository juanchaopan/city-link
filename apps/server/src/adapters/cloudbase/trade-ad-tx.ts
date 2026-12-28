import type { MailCategory, MailPayload } from '@city-link/protocol';
import type { CityDoc, CityInboxDoc } from '../../modules/city/repository/city-repository';
import type { PlayerDoc } from '../../modules/identity/repository/identity-repository';
import {
  buildNonCreditAdResultPayload,
  computeOfflineDoubleAmount,
  computeOfflineExtendAmount,
  isCityEndedOrEnding,
  MAIL_RETENTION_MS,
  normalizeMailCategory,
  normalizeMailKind,
  type ServerMailDoc,
} from '../../modules/shared';
import type {
  AdGrantDoc,
  AdGrantResultPayload,
  CitySyncGuard,
  ClaimFreeGrantSlotInput,
  ClaimFreeGrantSlotResult,
  CreditCounterDoc,
  CreditDoc,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
  ExecuteFreeGrantTxInput,
  ExecuteFreeGrantTxResult,
  FreeGrantCreditPurpose,
  FreeGrantDoc,
  OfflineClaimDoc,
  RewardDoc,
  SpeedupGrantSummary,
  VerifyAdGrantByCallbackInput,
  VerifyAdGrantResult,
} from '../../modules/trade/repository/trade-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
  type CloudbaseTransaction,
  type StoredDoc,
} from './db';

/** 云数据库 mail 集合的原始文档结构。 */
export interface StoredMailRecord {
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

/** 将云数据库 mail 文档转为领域 ServerMailDoc。 */
export function toServerMailDocFromCloudbase(record: StoredMailRecord): ServerMailDoc {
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

/** 事务内校验城市仍在用且 sync_seq 未被推进。 */
export async function verifyCityGuardInCloudbaseTx(
  tx: CloudbaseTransaction,
  cityId: string,
  guard?: CitySyncGuard,
): Promise<boolean> {
  if (!guard) return true;
  const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
  return city !== null && city.status === 'active' && city.sync_seq === guard.expectedSyncSeq;
}

/** 事务内解析玩家当前活跃城 ID 与 city_inbox。 */
export async function resolveActiveCityInboxInCloudbaseTx(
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

interface BatchCreditEntry {
  source: CreditDoc['source'];
  sourceId: string;
  amount: number;
}

async function writeCounterAndInboxInTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    hasCounter: boolean;
    nextSeq: number;
    lastCreatedSeq: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<void> {
  if (params.hasCounter) {
    await tx
      .collection('credit_counter')
      .doc(params.cityId)
      .update({ data: { next_seq: params.nextSeq } });
  } else {
    await tx.collection('credit_counter').add({
      data: toStoredDoc<CreditCounterDoc>({
        id: params.cityId,
        city_id: params.cityId,
        next_seq: params.nextSeq,
      }),
    });
  }
  await tx
    .collection('city_inbox')
    .doc(params.cityId)
    .update({ data: { credit_seq: params.lastCreatedSeq, ...params.inboxExtraData } });
}

async function insertCreditsBatchInTx(
  tx: CloudbaseTransaction,
  params: {
    cityId: string;
    entries: readonly BatchCreditEntry[];
    gameDate: number;
    nowMs: number;
    inboxExtraData?: Record<string, unknown>;
  },
): Promise<{ created: boolean; credit: CreditDoc }[]> {
  const existingDocs = await Promise.all(
    params.entries.map((entry) =>
      getDocOrNull<StoredDoc<CreditDoc>>(
        tx.collection('credit').doc(`${entry.source}:${entry.sourceId}`),
      ),
    ),
  );
  const allExisting = existingDocs.every((doc): doc is StoredDoc<CreditDoc> => doc !== null);
  if (allExisting) {
    return existingDocs.map((doc) => ({ created: false, credit: fromStoredDoc(doc) }));
  }

  const counter = await getDocOrNull<StoredDoc<CreditCounterDoc>>(
    tx.collection('credit_counter').doc(params.cityId),
  );
  let nextSeq = counter ? counter.next_seq : 1;
  let lastCreatedSeq = 0;
  const results: { created: boolean; credit: CreditDoc }[] = [];

  for (let i = 0; i < params.entries.length; i += 1) {
    const existing = existingDocs[i];
    const entry = params.entries[i];
    if (!entry) continue;
    if (existing) {
      results.push({ created: false, credit: fromStoredDoc(existing) });
      continue;
    }
    const credit: CreditDoc = {
      id: `${entry.source}:${entry.sourceId}`,
      city_id: params.cityId,
      seq: nextSeq,
      source: entry.source,
      source_id: entry.sourceId,
      amount: entry.amount,
      game_date: params.gameDate,
      created_at: params.nowMs,
    };
    await tx.collection('credit').add({ data: toStoredDoc(credit) });
    lastCreatedSeq = nextSeq;
    nextSeq += 1;
    results.push({ created: true, credit });
  }

  await writeCounterAndInboxInTx(tx, {
    cityId: params.cityId,
    hasCounter: counter !== null,
    nextSeq,
    lastCreatedSeq,
    inboxExtraData: params.inboxExtraData,
  });
  return results;
}

/** 事务内按 source:sourceId 防重插入单条入账记录并推进序号。 */
export async function insertCreditInCloudbaseTx(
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
  const [first] = await insertCreditsBatchInTx(tx, {
    cityId: params.cityId,
    entries: [{ source: params.source, sourceId: params.sourceId, amount: params.amount }],
    gameDate: params.gameDate,
    nowMs: params.nowMs,
    inboxExtraData: params.inboxExtraData,
  });
  if (!first) throw new Error('入账批量写入结果为空');
  return first;
}

async function isActiveCityInTx(tx: CloudbaseTransaction, cityId: string): Promise<boolean> {
  const city = await getDocOrNull<StoredDoc<CityDoc>>(tx.collection('city').doc(cityId));
  return city !== null && !isCityEndedOrEnding(city);
}

/** 云数据库写入新 pending ad_grant，同时作废同一玩家先前所有 pending 记录。 */
export async function createAdGrantInCloudbase(
  db: CloudbaseDatabase,
  doc: AdGrantDoc,
): Promise<AdGrantDoc> {
  await db
    .collection('ad_grant')
    .where({ player_id: doc.player_id, state: 'pending' })
    .update({ data: { state: 'cancelled' } });
  await db.collection('ad_grant').add({ data: toStoredDoc(doc) });
  return { ...doc };
}

/** 按 transaction_id 查询单条 ad_grant。 */
export async function findAdGrantByTransactionIdInCloudbase(
  db: CloudbaseDatabase,
  transactionId: string,
): Promise<AdGrantDoc | null> {
  const res = await db
    .collection('ad_grant')
    .where({ transaction_id: transactionId })
    .limit(1)
    .get<StoredDoc<AdGrantDoc>>();
  const first = res.data[0];
  return first ? fromStoredDoc(first) : null;
}

function classifyExistingTxGrant(
  existingByTx: AdGrantDoc,
  input: VerifyAdGrantByCallbackInput,
): VerifyAdGrantResult {
  if (existingByTx.id === input.adGrantId && existingByTx.player_id === input.playerId) {
    return { status: 'already_verified', adGrant: existingByTx };
  }
  return { status: 'rejected', reason: 'transaction_conflict' };
}

async function resolveVerifyRaceConflict(
  db: CloudbaseDatabase,
  input: VerifyAdGrantByCallbackInput,
): Promise<VerifyAdGrantResult> {
  const latest = await getDocOrNull<StoredDoc<AdGrantDoc>>(
    db.collection('ad_grant').doc(input.adGrantId),
  );
  if (latest?.transaction_id === input.transactionId && latest.player_id === input.playerId) {
    return { status: 'already_verified', adGrant: fromStoredDoc(latest) };
  }
  return { status: 'rejected', reason: 'state_conflict' };
}

async function attemptConditionalVerifyInCloudbase(
  db: CloudbaseDatabase,
  raw: StoredDoc<AdGrantDoc>,
  input: VerifyAdGrantByCallbackInput,
): Promise<VerifyAdGrantResult> {
  try {
    const updateRes = await db
      .collection('ad_grant')
      .where({ _id: input.adGrantId, player_id: input.playerId, state: 'pending' })
      .update({
        data: {
          state: 'verified',
          transaction_id: input.transactionId,
          verified_at: input.nowMs,
        },
      });
    if ((updateRes.stats?.updated ?? 0) >= 1) {
      return {
        status: 'verified',
        adGrant: {
          ...fromStoredDoc(raw),
          state: 'verified',
          transaction_id: input.transactionId,
          verified_at: input.nowMs,
        },
      };
    }
    return await resolveVerifyRaceConflict(db, input);
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    const dup = await findAdGrantByTransactionIdInCloudbase(db, input.transactionId);
    return dup
      ? classifyExistingTxGrant(dup, input)
      : { status: 'rejected', reason: 'transaction_conflict' };
  }
}

/** 云数据库 SSV 回调单文档核验：仅操作 ad_grant 集合，支持幂等重试与并发防重放。 */
export async function verifyAdGrantByCallbackInCloudbase(
  db: CloudbaseDatabase,
  input: VerifyAdGrantByCallbackInput,
): Promise<VerifyAdGrantResult> {
  const existingByTx = await findAdGrantByTransactionIdInCloudbase(db, input.transactionId);
  if (existingByTx) return classifyExistingTxGrant(existingByTx, input);

  const raw = await getDocOrNull<StoredDoc<AdGrantDoc>>(
    db.collection('ad_grant').doc(input.adGrantId),
  );
  if (!raw) return { status: 'rejected', reason: 'not_found' };
  if (raw.player_id !== input.playerId) return { status: 'rejected', reason: 'player_mismatch' };
  if (raw.state !== 'pending') return { status: 'rejected', reason: 'invalid_state' };
  return attemptConditionalVerifyInCloudbase(db, raw, input);
}

/** 查询已确认且 verified_at <= verifiedBeforeMs 的 ad_grant（按 verified_at 升序）。 */
export async function listStaleVerifiedAdGrantsInCloudbase(
  db: CloudbaseDatabase,
  verifiedBeforeMs: number,
  limit: number,
): Promise<AdGrantDoc[]> {
  const maxItems = Math.max(1, Math.min(CLOUDBASE_MAX_LIMIT, Math.trunc(limit)));
  const res = await db
    .collection('ad_grant')
    .where({ state: 'verified', verified_at: db.command.lte(verifiedBeforeMs) })
    .orderBy('verified_at', 'asc')
    .limit(maxItems)
    .get<StoredDoc<AdGrantDoc>>();
  return res.data.map(fromStoredDoc);
}

/** 汇总单城已执行的工地加速记录（并行合并 ad_grant 与 free_grant 两类来源）。 */
export async function listExecutedSpeedupGrantsInCloudbase(
  db: CloudbaseDatabase,
  cityId: string,
): Promise<SpeedupGrantSummary[]> {
  const [adRes, freeRes] = await Promise.all([
    db
      .collection('ad_grant')
      .where({ city_id: cityId, purpose: 'speed_up_construction', state: 'executed' })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<AdGrantDoc>>(),
    db
      .collection('free_grant')
      .where({ city_id: cityId, purpose: 'speed_up_construction' })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<FreeGrantDoc>>(),
  ]);
  const out: SpeedupGrantSummary[] = [];
  for (const doc of adRes.data) {
    const sec = doc.result?.speedupSec ?? 0;
    if (sec > 0) {
      out.push({
        id: doc._id,
        city_id: doc.city_id,
        target_id: doc.target_id,
        speedup_sec: sec,
        source: 'ad_grant',
      });
    }
  }
  for (const doc of freeRes.data) {
    const sec = doc.speedup_sec ?? 0;
    if (sec > 0) {
      out.push({
        id: doc._id,
        city_id: doc.city_id,
        target_id: doc.target_id,
        speedup_sec: sec,
        source: 'free_grant',
      });
    }
  }
  return out;
}

/** 云数据库按唯一 _id = `${playerId}_${purpose}_${date}_${seq}` 原子占配额槽位。 */
export async function claimFreeGrantSlotInCloudbase(
  db: CloudbaseDatabase,
  input: ClaimFreeGrantSlotInput,
): Promise<ClaimFreeGrantSlotResult> {
  const maxLimit = Math.max(0, Math.trunc(input.limit));
  for (let seq = 1; seq <= maxLimit; seq += 1) {
    const doc: FreeGrantDoc = {
      id: `${input.playerId}_${input.purpose}_${input.date}_${String(seq)}`,
      player_id: input.playerId,
      city_id: input.cityId,
      purpose: input.purpose,
      target_id: input.targetId,
      date: input.date,
      seq,
      ...(input.speedupSec !== undefined && input.speedupSec > 0
        ? { speedup_sec: input.speedupSec }
        : {}),
    };
    try {
      await db.collection('free_grant').add({ data: toStoredDoc(doc) });
      return { status: 'claimed', doc };
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error)) throw error;
    }
  }
  return { status: 'limit_reached' };
}

interface CloudbasePurposeEffect {
  status: 'executed' | 'already_consumed' | 'invalid_target' | 'city_ended';
  resultPayload?: AdGrantResultPayload;
  credit?: CreditDoc;
  extraCredit?: CreditDoc;
  mail?: ServerMailDoc;
  mailVersion?: number;
  offlineDoubled?: boolean;
  offlineExtended?: boolean;
}

function buildMailResolvedPatch(mail: StoredMailRecord, nowMs: number, mailExpiresAt: number) {
  return {
    resolved_at: mail.resolved_at ?? nowMs,
    read_at: mail.read_at ?? nowMs,
    expires_at: mail.expires_at ?? mailExpiresAt,
  };
}

async function applyDoubleLevelRewardWriteInTx(
  tx: CloudbaseTransaction,
  params: {
    mailId: string;
    activeCityId: string;
    activeInbox: StoredDoc<CityInboxDoc> | null;
    reward: StoredDoc<RewardDoc>;
    mail: StoredMailRecord;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
  },
): Promise<CloudbasePurposeEffect> {
  const nextMailVersion = (params.activeInbox?.mail_version ?? 0) + 1;
  const credits = await insertCreditsBatchInTx(tx, {
    cityId: params.activeCityId,
    entries: [
      { source: 'level_reward', sourceId: params.mailId, amount: params.reward.money },
      { source: 'level_reward_double', sourceId: params.mailId, amount: params.reward.money },
    ],
    gameDate: params.gameDate,
    nowMs: params.nowMs,
    inboxExtraData: params.activeInbox ? { mail_version: nextMailVersion } : undefined,
  });
  const baseCredit = credits[0]?.credit;
  const doubleCredit = credits[1]?.credit;
  if (!baseCredit || !doubleCredit) throw new Error('升级奖励翻倍入账结果缺失');

  const mailPatch = buildMailResolvedPatch(params.mail, params.nowMs, params.mailExpiresAt);
  await tx
    .collection('reward')
    .doc(params.mailId)
    .update({
      data: { claimed_at: params.nowMs, doubled: true, credited_city_id: params.activeCityId },
    });
  await tx.collection('mail').doc(params.mailId).update({ data: mailPatch });
  return {
    status: 'executed',
    credit: doubleCredit,
    extraCredit: baseCredit,
    mail: toServerMailDocFromCloudbase({ ...params.mail, ...mailPatch }),
    mailVersion: params.activeInbox ? nextMailVersion : 0,
    resultPayload: {
      creditSeq: doubleCredit.seq,
      extraCreditSeq: baseCredit.seq,
      mailId: params.mailId,
    },
  };
}

async function runDoubleLevelRewardInTx(
  tx: CloudbaseTransaction,
  params: {
    playerId: string;
    mailId: string;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
  },
): Promise<CloudbasePurposeEffect> {
  const [reward, mail] = await Promise.all([
    getDocOrNull<StoredDoc<RewardDoc>>(tx.collection('reward').doc(params.mailId)),
    getDocOrNull<StoredMailRecord>(tx.collection('mail').doc(params.mailId)),
  ]);
  if (reward?.player_id !== params.playerId || mail?.player_id !== params.playerId) {
    return { status: 'invalid_target' };
  }
  if (reward.claimed_at !== null || reward.doubled) {
    return { status: 'already_consumed' };
  }
  const { activeCityId, activeInbox } = await resolveActiveCityInboxInCloudbaseTx(
    tx,
    params.playerId,
  );
  if (!activeCityId) return { status: 'city_ended' };
  return applyDoubleLevelRewardWriteInTx(tx, {
    mailId: params.mailId,
    activeCityId,
    activeInbox,
    reward,
    mail,
    nowMs: params.nowMs,
    gameDate: params.gameDate,
    mailExpiresAt: params.mailExpiresAt,
  });
}

async function runDoubleOfflineInTx(
  tx: CloudbaseTransaction,
  params: { cityId: string; offlineClaimId: string; nowMs: number; gameDate: number },
): Promise<CloudbasePurposeEffect> {
  if (!(await isActiveCityInTx(tx, params.cityId))) return { status: 'city_ended' };
  const claim = await getDocOrNull<StoredDoc<OfflineClaimDoc>>(
    tx.collection('offline_claim').doc(params.offlineClaimId),
  );
  if (claim?.city_id !== params.cityId) return { status: 'invalid_target' };
  if (claim.doubled) return { status: 'already_consumed' };

  const amount = computeOfflineDoubleAmount(claim);
  const creditRes = await insertCreditInCloudbaseTx(tx, {
    cityId: params.cityId,
    source: 'offline_double',
    sourceId: claim._id,
    amount,
    gameDate: params.gameDate,
    nowMs: params.nowMs,
  });
  await tx
    .collection('offline_claim')
    .doc(claim._id)
    .update({ data: { doubled: true } });
  return {
    status: 'executed',
    credit: creditRes.credit,
    offlineDoubled: true,
    resultPayload: { creditSeq: creditRes.credit.seq, offlineDoubled: true },
  };
}

async function runExtendOfflineInTx(
  tx: CloudbaseTransaction,
  params: { cityId: string; offlineClaimId: string; nowMs: number; gameDate: number },
): Promise<CloudbasePurposeEffect> {
  if (!(await isActiveCityInTx(tx, params.cityId))) return { status: 'city_ended' };
  const claim = await getDocOrNull<StoredDoc<OfflineClaimDoc>>(
    tx.collection('offline_claim').doc(params.offlineClaimId),
  );
  if (claim?.city_id !== params.cityId) return { status: 'invalid_target' };
  if (claim.extended) return { status: 'already_consumed' };

  const { extendHours, amount } = computeOfflineExtendAmount(claim);
  if (extendHours <= 0) return { status: 'invalid_target' };

  const creditRes = await insertCreditInCloudbaseTx(tx, {
    cityId: params.cityId,
    source: 'offline_extend',
    sourceId: claim._id,
    amount,
    gameDate: params.gameDate,
    nowMs: params.nowMs,
  });
  await tx
    .collection('offline_claim')
    .doc(claim._id)
    .update({ data: { extended: true, extra_hours: extendHours } });
  return {
    status: 'executed',
    credit: creditRes.credit,
    offlineExtended: true,
    resultPayload: { creditSeq: creditRes.credit.seq, offlineExtended: true },
  };
}

async function runCreditPurposeInTx(
  tx: CloudbaseTransaction,
  params: {
    purpose: FreeGrantCreditPurpose;
    moneySource: 'ad_money' | 'free_grant';
    moneySourceId: string;
    playerId: string;
    cityId: string;
    targetId: string;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
    creditAmount?: number;
  },
): Promise<CloudbasePurposeEffect> {
  if (params.purpose === 'video_money') {
    if (!(await isActiveCityInTx(tx, params.cityId))) return { status: 'city_ended' };
    const creditRes = await insertCreditInCloudbaseTx(tx, {
      cityId: params.cityId,
      source: params.moneySource,
      sourceId: params.moneySourceId,
      amount: params.creditAmount ?? 0,
      gameDate: params.gameDate,
      nowMs: params.nowMs,
    });
    return {
      status: 'executed',
      credit: creditRes.credit,
      resultPayload: { creditSeq: creditRes.credit.seq },
    };
  }
  if (params.purpose === 'double_level_reward') {
    return runDoubleLevelRewardInTx(tx, {
      playerId: params.playerId,
      mailId: params.targetId,
      nowMs: params.nowMs,
      gameDate: params.gameDate,
      mailExpiresAt: params.mailExpiresAt,
    });
  }
  if (params.purpose === 'double_offline') {
    return runDoubleOfflineInTx(tx, {
      cityId: params.cityId,
      offlineClaimId: params.targetId,
      nowMs: params.nowMs,
      gameDate: params.gameDate,
    });
  }
  return runExtendOfflineInTx(tx, {
    cityId: params.cityId,
    offlineClaimId: params.targetId,
    nowMs: params.nowMs,
    gameDate: params.gameDate,
  });
}

async function runGrantPurposeInTx(
  tx: CloudbaseTransaction,
  grant: StoredDoc<AdGrantDoc>,
  input: ExecuteAdGrantTxInput,
): Promise<CloudbasePurposeEffect> {
  if (
    grant.purpose === 'reroll_slot' ||
    grant.purpose === 'speed_up_construction' ||
    grant.purpose === 'end_city'
  ) {
    if (grant.purpose !== 'reroll_slot' && !(await isActiveCityInTx(tx, input.cityId))) {
      return { status: 'city_ended' };
    }
    return {
      status: 'executed',
      resultPayload: buildNonCreditAdResultPayload(grant.purpose, input),
    };
  }
  return runCreditPurposeInTx(tx, {
    purpose: grant.purpose,
    moneySource: 'ad_money',
    moneySourceId: grant._id,
    playerId: grant.player_id,
    cityId: input.cityId,
    targetId: grant.target_id,
    nowMs: input.nowMs,
    gameDate: input.gameDate,
    mailExpiresAt: input.mailExpiresAt ?? input.nowMs + MAIL_RETENTION_MS,
    creditAmount: input.creditAmount,
  });
}

function checkStoredGrantEligible(
  grant: StoredDoc<AdGrantDoc> | null,
  input: ExecuteAdGrantTxInput,
): 'ok' | 'skipped' | 'already_consumed' {
  if (!grant) return 'skipped';
  if (grant.state === 'executed') return 'already_consumed';
  if (grant.state !== (input.requireState ?? 'verified')) return 'skipped';
  if (input.playerId !== undefined && grant.player_id !== input.playerId) return 'skipped';
  const cityBound = grant.purpose !== 'reroll_slot' && grant.purpose !== 'double_level_reward';
  if (cityBound && grant.city_id !== input.cityId) return 'skipped';
  return 'ok';
}

function buildExecutedAdGrantOutput(
  grant: StoredDoc<AdGrantDoc>,
  effect: CloudbasePurposeEffect,
  payload: AdGrantResultPayload,
  nowMs: number,
): Extract<ExecuteAdGrantTxResult, { status: 'executed' }> {
  const out: Extract<ExecuteAdGrantTxResult, { status: 'executed' }> = {
    status: 'executed',
    adGrant: { ...fromStoredDoc(grant), state: 'executed', executed_at: nowMs, result: payload },
  };
  if (effect.credit) out.credit = effect.credit;
  if (effect.extraCredit) out.extraCredit = effect.extraCredit;
  if (effect.mail) out.mail = effect.mail;
  if (effect.mailVersion !== undefined) out.mailVersion = effect.mailVersion;
  return out;
}

function buildExecutedFreeGrantOutput(
  effect: CloudbasePurposeEffect,
): Extract<ExecuteFreeGrantTxResult, { status: 'executed' }> {
  const out: Extract<ExecuteFreeGrantTxResult, { status: 'executed' }> = { status: 'executed' };
  if (effect.credit) out.credit = effect.credit;
  if (effect.extraCredit) out.extraCredit = effect.extraCredit;
  if (effect.mail) out.mail = effect.mail;
  if (effect.mailVersion !== undefined) out.mailVersion = effect.mailVersion;
  if (effect.offlineDoubled !== undefined) out.offlineDoubled = effect.offlineDoubled;
  if (effect.offlineExtended !== undefined) out.offlineExtended = effect.offlineExtended;
  return out;
}

/** 云数据库原子执行单条 ad_grant（覆盖全部 7 种用途）。 */
export async function executeAdGrantInCloudbase(
  db: CloudbaseDatabase,
  input: ExecuteAdGrantTxInput,
): Promise<ExecuteAdGrantTxResult> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      if (!(await verifyCityGuardInCloudbaseTx(tx, input.cityId, input.cityGuard))) {
        return { status: 'stale' } as const;
      }
      const grant = await getDocOrNull<StoredDoc<AdGrantDoc>>(
        tx.collection('ad_grant').doc(input.adGrantId),
      );
      const check = checkStoredGrantEligible(grant, input);
      if (check !== 'ok' || !grant) {
        return { status: check === 'already_consumed' ? 'already_consumed' : 'skipped' } as const;
      }
      const effect = await runGrantPurposeInTx(tx, grant, input);
      if (effect.status !== 'executed') return { status: effect.status };

      const payload = effect.resultPayload ?? {};
      await tx
        .collection('ad_grant')
        .doc(input.adGrantId)
        .update({ data: { state: 'executed', executed_at: input.nowMs, result: payload } });
      return buildExecutedAdGrantOutput(grant, effect, payload, input.nowMs);
    }),
  );
}

/** 云数据库原子执行直接领取入账用途（video_money / double_level_reward / double_offline / extend_offline）。 */
export async function executeFreeGrantPurposeInCloudbase(
  db: CloudbaseDatabase,
  input: ExecuteFreeGrantTxInput,
): Promise<ExecuteFreeGrantTxResult> {
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const effect = await runCreditPurposeInTx(tx, {
        purpose: input.purpose,
        moneySource: 'free_grant',
        moneySourceId: input.freeGrantId,
        playerId: input.playerId,
        cityId: input.cityId,
        targetId: input.targetId,
        nowMs: input.nowMs,
        gameDate: input.gameDate,
        mailExpiresAt: input.mailExpiresAt ?? input.nowMs + MAIL_RETENTION_MS,
        creditAmount: input.creditAmount,
      });
      if (effect.status !== 'executed') return { status: effect.status };
      return buildExecutedFreeGrantOutput(effect);
    }),
  );
}
