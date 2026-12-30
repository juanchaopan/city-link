import type { MailPayload } from '@city-link/protocol';
import {
  buildNonCreditAdResultPayload,
  isCityEndedOrEnding,
  MAIL_RETENTION_MS,
  normalizeMailCategory,
  normalizeMailKind,
  type ServerMailDoc,
} from '../../modules/shared';
import type {
  AdGrantDoc,
  ClaimFreeGrantSlotInput,
  ClaimFreeGrantSlotResult,
  ExecuteAdGrantTxInput,
  ExecuteAdGrantTxResult,
  ExecuteFreeGrantTxInput,
  ExecuteFreeGrantTxResult,
  FreeGrantCreditPurpose,
  FreeGrantDoc,
  RewardDoc,
  SpeedupGrantSummary,
  VerifyAdGrantByCallbackInput,
  VerifyAdGrantResult,
} from '../../modules/trade/repository/trade-repository';
import {
  type AdPurposeEffectResult,
  buildExecutedAdGrantTxResult,
  buildExecutedFreeGrantTxResult,
  checkAdGrantExecutable,
  classifyExistingTxAdGrant,
} from '../trade-ad-shared';
import { resolveFrozenCityPopulation } from '../city-end-shared';
import { cloneRecord, type MemoryDatabase, type StoredMemoryMailDoc } from './store';
import { insertCreditIfAbsentInMemory, passesCityGuardInMemory } from './trade-credit-tx';
import { runOfflineBonusInMemory } from './trade-offline-tx';

/** 将内存站内信文档转换为领域 ServerMailDoc。 */
export function toServerMailDocFromMemory(raw: StoredMemoryMailDoc): ServerMailDoc {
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

/** 读取玩家当前活跃城 ID 与 city_inbox（已结束或结算中视作无活跃城）。 */
export function resolveActiveCityInboxInMemory(db: MemoryDatabase, playerId: string) {
  const player = db.players.get(playerId);
  const cityId = player?.city_id ?? null;
  const city = cityId ? db.cities.get(cityId) : undefined;
  const activeCityId = city && !isCityEndedOrEnding(city) ? city.id : null;
  const inbox = activeCityId ? db.cityInboxes.get(activeCityId) : undefined;
  return { activeCityId, inbox };
}

function isActiveCityInMemory(db: MemoryDatabase, cityId: string): boolean {
  const city = db.cities.get(cityId);
  return city !== undefined && !isCityEndedOrEnding(city);
}

/** 写入新的 pending ad_grant，同时作废同一玩家之前所有 pending 记录。 */
export function createAdGrantInMemory(db: MemoryDatabase, doc: AdGrantDoc): AdGrantDoc {
  for (const existing of db.adGrants.values()) {
    if (existing.player_id === doc.player_id && existing.state === 'pending') {
      existing.state = 'cancelled';
    }
  }
  const copy = cloneRecord(doc);
  db.adGrants.set(copy.id, copy);
  return cloneRecord(copy);
}

/** 按 transaction_id 查询 ad_grant。 */
export function findAdGrantByTransactionIdInMemory(
  db: MemoryDatabase,
  transactionId: string,
): AdGrantDoc | null {
  for (const grant of db.adGrants.values()) {
    if (grant.transaction_id === transactionId) {
      return cloneRecord(grant);
    }
  }
  return null;
}

/** SSV 回调单文档核验：仅读写 ad_grant 集合，支持 transaction_id 幂等与防重放。 */
export function verifyAdGrantByCallbackInMemory(
  db: MemoryDatabase,
  input: VerifyAdGrantByCallbackInput,
): VerifyAdGrantResult {
  const existingByTx = findAdGrantByTransactionIdInMemory(db, input.transactionId);
  if (existingByTx) return classifyExistingTxAdGrant(existingByTx, input);

  const grant = db.adGrants.get(input.adGrantId);
  if (!grant) return { status: 'rejected', reason: 'not_found' };
  if (grant.player_id !== input.playerId) return { status: 'rejected', reason: 'player_mismatch' };
  if (grant.state !== 'pending') return { status: 'rejected', reason: 'invalid_state' };

  grant.state = 'verified';
  grant.transaction_id = input.transactionId;
  grant.verified_at = input.nowMs;
  return { status: 'verified', adGrant: cloneRecord(grant) };
}

/** 条件终结已确认但永久不可执行的 ad_grant（仅当 state === 'verified' 时置为 'cancelled'）。 */
export function cancelVerifiedAdGrantInMemory(db: MemoryDatabase, adGrantId: string): boolean {
  const grant = db.adGrants.get(adGrantId);
  if (grant?.state !== 'verified') return false;
  grant.state = 'cancelled';
  return true;
}

/** 查询已确认且超过阈值的 ad_grant（供 tick 2 分钟兜底使用）。 */
export function listStaleVerifiedAdGrantsInMemory(
  db: MemoryDatabase,
  verifiedBeforeMs: number,
  limit: number,
): AdGrantDoc[] {
  const maxItems = Math.max(1, Math.trunc(limit));
  return Array.from(db.adGrants.values())
    .filter(
      (g) => g.state === 'verified' && g.verified_at !== null && g.verified_at <= verifiedBeforeMs,
    )
    .sort((a, b) => (a.verified_at ?? 0) - (b.verified_at ?? 0) || a.shown_at - b.shown_at)
    .slice(0, maxItems)
    .map(cloneRecord);
}

function collectExecutedAdSpeedups(db: MemoryDatabase, cityId: string): SpeedupGrantSummary[] {
  const out: SpeedupGrantSummary[] = [];
  for (const grant of db.adGrants.values()) {
    const sec = grant.result?.speedupSec ?? 0;
    const matched =
      grant.city_id === cityId &&
      grant.purpose === 'speed_up_construction' &&
      grant.state === 'executed';
    if (matched && sec > 0) {
      out.push({
        id: grant.id,
        city_id: grant.city_id,
        target_id: grant.target_id,
        speedup_sec: sec,
        source: 'ad_grant',
      });
    }
  }
  return out;
}

function collectExecutedFreeSpeedups(db: MemoryDatabase, cityId: string): SpeedupGrantSummary[] {
  const out: SpeedupGrantSummary[] = [];
  for (const fg of db.freeGrants.values()) {
    const sec = fg.speedup_sec ?? 0;
    if (fg.city_id === cityId && fg.purpose === 'speed_up_construction' && sec > 0) {
      out.push({
        id: fg.id,
        city_id: fg.city_id,
        target_id: fg.target_id,
        speedup_sec: sec,
        source: 'free_grant',
      });
    }
  }
  return out;
}

/** 汇总单城已执行的工地加速记录（合并 ad_grant 与 free_grant 两类来源）。 */
export function listExecutedSpeedupGrantsInMemory(
  db: MemoryDatabase,
  cityId: string,
): SpeedupGrantSummary[] {
  return [...collectExecutedAdSpeedups(db, cityId), ...collectExecutedFreeSpeedups(db, cityId)];
}

/** 原子占用当日 free_grant 配额槽位（按 seq=1..limit 递增占位，超限返回 limit_reached）。 */
export function claimFreeGrantSlotInMemory(
  db: MemoryDatabase,
  input: ClaimFreeGrantSlotInput,
): ClaimFreeGrantSlotResult {
  const maxLimit = Math.max(0, Math.trunc(input.limit));
  for (let seq = 1; seq <= maxLimit; seq += 1) {
    const id = `${input.playerId}_${input.purpose}_${input.date}_${String(seq)}`;
    if (db.freeGrants.has(id)) continue;
    const doc: FreeGrantDoc = {
      id,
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
    db.freeGrants.set(id, doc);
    return { status: 'claimed', doc: cloneRecord(doc) };
  }
  return { status: 'limit_reached' };
}

function applyDoubleLevelRewardInMemory(
  db: MemoryDatabase,
  params: {
    activeCityId: string;
    inbox: ReturnType<MemoryDatabase['cityInboxes']['get']>;
    reward: RewardDoc;
    mail: StoredMemoryMailDoc;
    mailId: string;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
  },
): AdPurposeEffectResult {
  const baseCredit = insertCreditIfAbsentInMemory(db, {
    cityId: params.activeCityId,
    source: 'level_reward',
    sourceId: params.mailId,
    amount: params.reward.money,
    gameDate: params.gameDate,
    nowMs: params.nowMs,
  });
  const doubleCredit = insertCreditIfAbsentInMemory(db, {
    cityId: params.activeCityId,
    source: 'level_reward_double',
    sourceId: params.mailId,
    amount: params.reward.money,
    gameDate: params.gameDate,
    nowMs: params.nowMs,
  });
  params.reward.claimed_at = params.nowMs;
  params.reward.doubled = true;
  params.reward.credited_city_id = params.activeCityId;
  params.mail.resolved_at = params.mail.resolved_at ?? params.nowMs;
  params.mail.read_at = params.mail.read_at ?? params.nowMs;
  params.mail.expires_at = params.mail.expires_at ?? params.mailExpiresAt;
  if (params.inbox) params.inbox.mail_version += 1;
  return {
    status: 'executed',
    credit: doubleCredit.credit,
    extraCredit: baseCredit.credit,
    mail: toServerMailDocFromMemory(params.mail),
    mailVersion: params.inbox?.mail_version ?? 0,
    resultPayload: {
      creditSeq: doubleCredit.credit.seq,
      extraCreditSeq: baseCredit.credit.seq,
      mailId: params.mailId,
    },
  };
}

function runDoubleLevelRewardInMemory(
  db: MemoryDatabase,
  params: {
    playerId: string;
    mailId: string;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
  },
): AdPurposeEffectResult {
  const reward = db.rewards.get(params.mailId);
  const mail = db.mails.get(params.mailId);
  if (reward?.player_id !== params.playerId || mail?.player_id !== params.playerId) {
    return { status: 'invalid_target' };
  }
  if (reward.claimed_at !== null || reward.doubled) {
    return { status: 'already_consumed' };
  }
  const { activeCityId, inbox } = resolveActiveCityInboxInMemory(db, params.playerId);
  if (!activeCityId) return { status: 'city_ended' };
  return applyDoubleLevelRewardInMemory(db, {
    activeCityId,
    inbox,
    reward,
    mail,
    mailId: params.mailId,
    nowMs: params.nowMs,
    gameDate: params.gameDate,
    mailExpiresAt: params.mailExpiresAt,
  });
}

function runCreditPurposeInMemory(
  db: MemoryDatabase,
  params: {
    purpose: FreeGrantCreditPurpose;
    moneySource: 'ad_money' | 'free_grant';
    moneySourceId: string;
    playerId: string;
    cityId: string;
    targetId: string;
    onlyOpenClaim: boolean;
    nowMs: number;
    gameDate: number;
    mailExpiresAt: number;
    creditAmount?: number;
  },
): AdPurposeEffectResult {
  if (params.purpose === 'video_money') {
    if (!isActiveCityInMemory(db, params.cityId)) return { status: 'city_ended' };
    const creditRes = insertCreditIfAbsentInMemory(db, {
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
    return runDoubleLevelRewardInMemory(db, {
      playerId: params.playerId,
      mailId: params.targetId,
      nowMs: params.nowMs,
      gameDate: params.gameDate,
      mailExpiresAt: params.mailExpiresAt,
    });
  }
  return runOfflineBonusInMemory(db, {
    purpose: params.purpose,
    cityId: params.cityId,
    offlineClaimId: params.targetId,
    onlyOpenClaim: params.onlyOpenClaim,
    nowMs: params.nowMs,
    gameDate: params.gameDate,
  });
}

function beginPlayerEndedCityAndEnqueueInMemory(
  db: MemoryDatabase,
  params: { cityId: string; playerId: string; nowMs: number },
): AdPurposeEffectResult {
  const city = db.cities.get(params.cityId);
  if (city?.player_id !== params.playerId) return { status: 'invalid_target' };
  if (isCityEndedOrEnding(city)) return { status: 'city_ended' };

  const summary = db.citySummaries.get(params.cityId);
  const frozenPopulation = resolveFrozenCityPopulation(city, summary);
  city.status = 'ending';
  city.sync_seq += 1;
  city.end_reason = 'player_ended';
  city.ended_at = params.nowMs;
  city.end_step = 1;
  city.running_port = null;
  city.population = frozenPopulation;
  if (city.last_batch_result) {
    city.last_batch_result.postCommitDone = true;
  }
  if (summary) summary.ended = true;

  const jobId = `city_end_${params.cityId}`;
  const existingJob = db.jobs.get(jobId);
  if (!existingJob) {
    db.jobs.set(jobId, {
      id: jobId,
      kind: 'city_end',
      key: params.cityId,
      step: 0,
      state: 'pending',
      payload: { cityId: params.cityId, endReason: 'player_ended' },
      lease_until: 0,
      owner: null,
      retries: 0,
      updated_at: params.nowMs,
    });
  } else if (existingJob.state === 'done') {
    existingJob.state = 'pending';
    existingJob.step = 0;
    existingJob.payload = { cityId: params.cityId, endReason: 'player_ended' };
    existingJob.lease_until = 0;
    existingJob.owner = null;
    existingJob.retries = 0;
    existingJob.updated_at = params.nowMs;
  }
  return {
    status: 'executed',
    cityEndEnqueued: true,
    resultPayload: { cityEndEnqueued: true },
  };
}

function runEndCityAdGrantInMemory(
  db: MemoryDatabase,
  grant: AdGrantDoc,
  input: ExecuteAdGrantTxInput,
): AdPurposeEffectResult {
  return beginPlayerEndedCityAndEnqueueInMemory(db, {
    cityId: input.cityId,
    playerId: grant.player_id,
    nowMs: input.nowMs,
  });
}

function executeAdGrantPurposeInMemory(
  db: MemoryDatabase,
  grant: AdGrantDoc,
  input: ExecuteAdGrantTxInput,
): AdPurposeEffectResult {
  if (grant.purpose === 'end_city') {
    return runEndCityAdGrantInMemory(db, grant, input);
  }
  if (grant.purpose === 'reroll_slot' || grant.purpose === 'speed_up_construction') {
    if (grant.purpose === 'speed_up_construction' && !isActiveCityInMemory(db, input.cityId)) {
      return { status: 'city_ended' };
    }
    return {
      status: 'executed',
      resultPayload: buildNonCreditAdResultPayload(grant.purpose, input),
    };
  }
  return runCreditPurposeInMemory(db, {
    purpose: grant.purpose,
    moneySource: 'ad_money',
    moneySourceId: grant.id,
    playerId: grant.player_id,
    cityId: input.cityId,
    targetId: grant.target_id,
    onlyOpenClaim: false,
    nowMs: input.nowMs,
    gameDate: input.gameDate,
    mailExpiresAt: input.mailExpiresAt ?? input.nowMs + MAIL_RETENTION_MS,
    creditAmount: input.creditAmount,
  });
}

/** 内存版原子执行单条 ad_grant（覆盖全部 7 种用途）。 */
export function runExecuteAdGrantInMemory(
  db: MemoryDatabase,
  input: ExecuteAdGrantTxInput,
): ExecuteAdGrantTxResult {
  if (!passesCityGuardInMemory(db, input.cityId, input.cityGuard)) {
    return { status: 'stale' };
  }
  const grant = db.adGrants.get(input.adGrantId);
  const check = checkAdGrantExecutable(grant, input);
  if (check !== 'ok' || !grant) {
    return { status: check === 'already_consumed' ? 'already_consumed' : 'skipped' };
  }
  const effect = executeAdGrantPurposeInMemory(db, grant, input);
  if (effect.status !== 'executed') return { status: effect.status };

  grant.state = 'executed';
  grant.executed_at = input.nowMs;
  grant.result = effect.resultPayload ?? {};
  return buildExecutedAdGrantTxResult(cloneRecord(grant), effect);
}

/** 内存版原子执行直接领取事务用途（覆盖 video_money / double_level_reward / double_offline / extend_offline / end_city）。 */
export function runExecuteFreeGrantInMemory(
  db: MemoryDatabase,
  input: ExecuteFreeGrantTxInput,
): ExecuteFreeGrantTxResult {
  const effect =
    input.purpose === 'end_city'
      ? beginPlayerEndedCityAndEnqueueInMemory(db, {
          cityId: input.cityId,
          playerId: input.playerId,
          nowMs: input.nowMs,
        })
      : runCreditPurposeInMemory(db, {
          purpose: input.purpose,
          moneySource: 'free_grant',
          moneySourceId: input.freeGrantId,
          playerId: input.playerId,
          cityId: input.cityId,
          targetId: input.targetId,
          onlyOpenClaim: true,
          nowMs: input.nowMs,
          gameDate: input.gameDate,
          mailExpiresAt: input.mailExpiresAt ?? input.nowMs + MAIL_RETENTION_MS,
          creditAmount: input.creditAmount,
        });
  if (effect.status !== 'executed') return { status: effect.status };
  return buildExecutedFreeGrantTxResult(effect);
}
