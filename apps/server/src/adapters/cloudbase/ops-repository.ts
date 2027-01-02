import type { MailCategory, MailPayload, NotifyTemplate } from '@city-link/protocol';
import type {
  ClaimDailyQuotaInput,
  ClaimDailyQuotaResult,
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  NotifyQuotaDoc,
  NotifyQuotaRepository,
  OpsSwitchDoc,
  OpsSwitchRepository,
  ResolveMailFilterOptions,
  SubscribeMessageSendInput,
  SubscribeMessageSendResult,
  WeChatSubscribeSender,
} from '../../modules/ops/repository/ops-repository';
import {
  AppError,
  BEIJING_OFFSET_MS,
  isMailDocExpired,
  normalizeMailCategory,
  normalizeMailKind,
} from '../../modules/shared';
import { summarizeJobDocs } from '../ops-job-summary-shared';
import { cloud } from './cloud';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  runWithTxRetries,
  toStoredDoc,
  type CloudbaseDatabase,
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

interface StoredSwitch {
  _id: string;
  value: unknown;
  updated_at: number;
}

interface ClaimJobParams {
  jobId: string;
  owner: string;
  leaseUntil: number;
  nowMs: number;
}

async function claimJobInTransaction(
  db: CloudbaseDatabase,
  params: ClaimJobParams,
): Promise<JobDoc | null> {
  const { jobId, owner, leaseUntil, nowMs } = params;
  try {
    return await db.runTransaction(async (tx) => {
      const current = await getDocOrNull<StoredDoc<JobDoc>>(tx.collection('job_queue').doc(jobId));
      if (!current) return null;
      const available =
        (current.state === 'pending' || current.state === 'running') &&
        current.lease_until <= nowMs;
      if (!available) return null;

      await tx
        .collection('job_queue')
        .doc(jobId)
        .update({
          data: { state: 'running', owner, lease_until: leaseUntil, updated_at: nowMs },
        });
      return {
        ...fromStoredDoc(current),
        state: 'running',
        owner,
        lease_until: leaseUntil,
        updated_at: nowMs,
      };
    });
  } catch (error) {
    if (isDuplicateKeyOrConflictError(error)) return null;
    throw error;
  }
}

async function enqueueJobInCloudbase(job: JobDoc): Promise<JobDoc> {
  const db = getDatabase();
  try {
    await db.collection('job_queue').add({ data: toStoredDoc(job) });
    return job;
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    const existing = await getDocOrNull<StoredDoc<JobDoc>>(db.collection('job_queue').doc(job.id));
    if (existing && job.kind === 'city_end' && existing.state === 'done') {
      await db
        .collection('job_queue')
        .where({ _id: job.id, state: 'done' })
        .update({
          data: {
            state: 'pending',
            step: 0,
            payload: job.payload,
            lease_until: 0,
            owner: null,
            retries: 0,
            updated_at: job.updated_at,
          },
        });
      const refreshed = await getDocOrNull<StoredDoc<JobDoc>>(
        db.collection('job_queue').doc(job.id),
      );
      return refreshed ? fromStoredDoc(refreshed) : job;
    }
    return existing ? fromStoredDoc(existing) : job;
  }
}

async function acquireJobInCloudbase(
  kind: JobKind,
  owner: string,
  leaseUntil: number,
  nowMs: number,
  excludeIds?: ReadonlySet<string>,
): Promise<JobDoc | null> {
  const db = getDatabase();
  const _ = db.command;
  const condition = _.or([
    { kind, state: 'pending', lease_until: _.lte(nowMs) },
    { kind, state: 'running', lease_until: _.lte(nowMs) },
  ]) as Record<string, unknown>;
  const res = await db
    .collection('job_queue')
    .where(condition)
    .orderBy('updated_at', 'asc')
    .limit(10)
    .get<StoredDoc<JobDoc>>();

  for (const candidate of res.data) {
    if (excludeIds?.has(candidate._id)) continue;
    const claimed = await claimJobInTransaction(db, {
      jobId: candidate._id,
      owner,
      leaseUntil,
      nowMs,
    });
    if (claimed) return claimed;
  }
  return null;
}

async function getJobSummaryInCloudbase() {
  const db = getDatabase();
  const res = await db
    .collection('job_queue')
    .where({ state: db.command.in(['pending', 'running', 'failed']) })
    .field({
      _id: true,
      kind: true,
      key: true,
      state: true,
      retries: true,
      step: true,
      updated_at: true,
    })
    .orderBy('updated_at', 'desc')
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<JobDoc>>();
  return summarizeJobDocs(res.data.map(fromStoredDoc));
}

async function retryFailedJobInCloudbase(
  jobId: string,
  nowMs: number,
): Promise<'retried' | 'not_found' | 'not_failed'> {
  const db = getDatabase();
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const current = await getDocOrNull<StoredDoc<JobDoc>>(tx.collection('job_queue').doc(jobId));
      if (!current) return 'not_found' as const;
      if (current.state !== 'failed') return 'not_failed' as const;
      await tx
        .collection('job_queue')
        .doc(jobId)
        .update({
          data: {
            state: 'pending',
            retries: 0,
            lease_until: 0,
            owner: null,
            updated_at: nowMs,
          },
        });
      return 'retried' as const;
    }),
  );
}

/** 微信云数据库版 job_queue 仓储。 */
export function createCloudbaseJobQueueRepository(): JobQueueRepository {
  return {
    enqueueJob: enqueueJobInCloudbase,
    acquireNextJob: acquireJobInCloudbase,
    async completeJob(jobId, owner, nowMs) {
      await getDatabase()
        .collection('job_queue')
        .where({ _id: jobId, owner })
        .update({ data: { state: 'done', lease_until: 0, updated_at: nowMs } });
    },
    async completePendingJob(jobId, nowMs) {
      await getDatabase()
        .collection('job_queue')
        .where({ _id: jobId, state: 'pending' })
        .update({ data: { state: 'done', lease_until: 0, updated_at: nowMs } });
    },
    async rescheduleJob(jobId, owner, update) {
      await getDatabase()
        .collection('job_queue')
        .where({ _id: jobId, owner })
        .update({
          data: {
            state: 'pending',
            step: update.step,
            payload: update.payload,
            lease_until: 0,
            owner: null,
            updated_at: update.updatedAt,
          },
        });
    },
    async failJob(jobId, owner, update) {
      await getDatabase()
        .collection('job_queue')
        .where({ _id: jobId, owner })
        .update({
          data: {
            retries: update.retries,
            state: update.state,
            lease_until: update.leaseUntil,
            owner: null,
            updated_at: update.updatedAt,
          },
        });
    },
    getJobSummary: getJobSummaryInCloudbase,
    retryFailedJob: retryFailedJobInCloudbase,
  };
}

/** 微信云数据库版 ops_switch 仓储。 */
export function createCloudbaseOpsSwitchRepository(): OpsSwitchRepository {
  return {
    async getSwitch(key): Promise<OpsSwitchDoc | null> {
      const doc = await getDocOrNull<StoredSwitch>(getDatabase().collection('ops_switch').doc(key));
      return doc ? { key: doc._id, value: doc.value, updated_at: doc.updated_at } : null;
    },

    async setSwitch(key, value, updatedAt) {
      await getDatabase()
        .collection('ops_switch')
        .doc(key)
        .set({ data: { value, updated_at: updatedAt } });
    },

    async compareAndSetSwitch(key, expectedMatcher, nextValue, updatedAt) {
      const db = getDatabase();
      return runWithTxRetries(() =>
        db.runTransaction(async (tx) => {
          const doc = await getDocOrNull<StoredSwitch>(tx.collection('ops_switch').doc(key));
          if (!expectedMatcher(doc?.value)) return false;
          await tx
            .collection('ops_switch')
            .doc(key)
            .set({ data: { value: nextValue, updated_at: updatedAt } });
          return true;
        }),
      );
    },
  };
}

function toCloudbaseMailDoc(record: StoredMailRecord): MailDoc {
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

async function createMailInCloudbase(
  db: CloudbaseDatabase,
  doc: MailDoc,
): Promise<CreateMailResult> {
  try {
    await db.collection('mail').add({ data: toStoredDoc(doc) });
    return { created: true, mail: doc };
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    const existing = await getDocOrNull<StoredMailRecord>(db.collection('mail').doc(doc.id));
    if (!existing) throw error;
    return { created: false, mail: toCloudbaseMailDoc(existing) };
  }
}

async function markMailsReadInCloudbase(
  db: CloudbaseDatabase,
  params: { playerId: string; mailIds: readonly string[]; nowMs: number; noticeExpiresAt: number },
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(params.mailIds));
  if (uniqueIds.length === 0) return [];
  const res = await db
    .collection('mail')
    .where({ _id: db.command.in(uniqueIds), player_id: params.playerId })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredMailRecord>();

  if (res.data.length !== uniqueIds.length) {
    throw new AppError('NOT_FOUND', '站内信不存在');
  }

  const noticeIds: string[] = [];
  const pendingIds: string[] = [];
  for (const doc of res.data) {
    if (doc.read_at !== null || isMailDocExpired(doc, params.nowMs)) continue;
    if (normalizeMailCategory(doc.category) === 'notice') {
      noticeIds.push(doc._id);
    } else {
      pendingIds.push(doc._id);
    }
  }

  const updates: Promise<unknown>[] = [];
  if (noticeIds.length > 0) {
    updates.push(
      db
        .collection('mail')
        .where({ _id: db.command.in(noticeIds), player_id: params.playerId, read_at: null })
        .update({ data: { read_at: params.nowMs, expires_at: params.noticeExpiresAt } }),
    );
  }
  if (pendingIds.length > 0) {
    updates.push(
      db
        .collection('mail')
        .where({ _id: db.command.in(pendingIds), player_id: params.playerId, read_at: null })
        .update({ data: { read_at: params.nowMs } }),
    );
  }
  if (updates.length > 0) {
    await Promise.all(updates);
  }
  return [...noticeIds, ...pendingIds];
}

async function listMailsByPlayerInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<MailDoc[]> {
  const [pendingRes, noticeRes] = await Promise.all([
    db
      .collection('mail')
      .where({
        player_id: playerId,
        category: db.command.in(['pending', 'action_required']),
      })
      .orderBy('created_at', 'desc')
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredMailRecord>(),
    db
      .collection('mail')
      .where({ player_id: playerId, category: 'notice' })
      .orderBy('created_at', 'desc')
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredMailRecord>(),
  ]);
  const merged = new Map<string, MailDoc>();
  for (const record of [...pendingRes.data, ...noticeRes.data]) {
    merged.set(record._id, toCloudbaseMailDoc(record));
  }
  return Array.from(merged.values());
}

const MAX_MAIL_DELETE_BATCH = 100;

async function deleteMailsByPlayerBatchInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  limit: number,
): Promise<{ deleted: number; hasMore: boolean }> {
  const maxBatch = Math.max(1, Math.min(MAX_MAIL_DELETE_BATCH, Math.trunc(limit)));
  const found = await db
    .collection('mail')
    .where({ player_id: playerId })
    .field({ _id: true })
    .limit(maxBatch)
    .get<{ _id: string }>();
  const ids = found.data.map((doc) => doc._id);
  if (ids.length === 0) return { deleted: 0, hasMore: false };
  const removed = await db
    .collection('mail')
    .where({ _id: db.command.in(ids) })
    .remove();
  return { deleted: removed.stats?.removed ?? ids.length, hasMore: ids.length >= maxBatch };
}

async function deleteExpiredMailsBatchInCloudbase(
  db: CloudbaseDatabase,
  nowMs: number,
  limit: number,
): Promise<{ deleted: number; hasMore: boolean }> {
  const _ = db.command;
  const maxBatch = Math.max(1, Math.min(MAX_MAIL_DELETE_BATCH, Math.trunc(limit)));
  const found = await db
    .collection('mail')
    .where({ expires_at: _.and([_.neq(null), _.lte(nowMs)]) })
    .limit(maxBatch)
    .get<StoredMailRecord>();
  if (found.data.length === 0) return { deleted: 0, hasMore: false };
  const deletableIds = found.data
    .filter((doc) => isMailDocExpired(doc, nowMs))
    .map((doc) => doc._id);
  if (deletableIds.length === 0) return { deleted: 0, hasMore: false };
  const removed = await db
    .collection('mail')
    .where({ _id: _.in(deletableIds) })
    .remove();
  return {
    deleted: removed.stats?.removed ?? deletableIds.length,
    hasMore: found.data.length >= maxBatch,
  };
}

async function upsertFriendRequestMailInCloudbase(
  db: CloudbaseDatabase,
  doc: MailDoc,
): Promise<MailDoc> {
  const normalized: MailDoc = {
    ...doc,
    category: 'pending',
    kind: 'friend_request',
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
  const { id, ...fields } = normalized;
  await db.collection('mail').doc(id).set({ data: fields });
  return normalized;
}

async function resolveMailByIdInCloudbase(
  db: CloudbaseDatabase,
  params: {
    mailId: string;
    playerId: string;
    resolvedAt: number;
    expiresAt: number;
    options?: ResolveMailFilterOptions;
  },
): Promise<boolean> {
  const where: Record<string, unknown> = {
    _id: params.mailId,
    player_id: params.playerId,
    kind: params.options?.kind ?? 'friend_request',
    resolved_at: null,
  };
  if (params.options?.requesterPlayerId !== undefined) {
    where['payload.requesterPlayerId'] = params.options.requesterPlayerId;
  }
  const res = await db
    .collection('mail')
    .where(where)
    .update({ data: { resolved_at: params.resolvedAt, expires_at: params.expiresAt } });
  return (res.stats?.updated ?? 0) > 0;
}

async function deleteUnresolvedFriendRequestMailsFromInCloudbase(
  db: CloudbaseDatabase,
  requesterPlayerId: string,
): Promise<number> {
  const res = await db
    .collection('mail')
    .where({
      kind: 'friend_request',
      resolved_at: null,
      'payload.requesterPlayerId': requesterPlayerId,
    })
    .remove();
  return res.stats?.removed ?? 0;
}

/** 微信云数据库版 mail 仓储。 */
export function createCloudbaseMailRepository(): MailRepository {
  return {
    createMailIdempotent: (doc) => createMailInCloudbase(getDatabase(), doc),
    upsertFriendRequestMail: (doc) => upsertFriendRequestMailInCloudbase(getDatabase(), doc),
    resolveMailById: (mailId, playerId, resolvedAt, expiresAt, options) =>
      resolveMailByIdInCloudbase(getDatabase(), {
        mailId,
        playerId,
        resolvedAt,
        expiresAt,
        options,
      }),
    deleteUnresolvedFriendRequestMailsFrom: (requesterPlayerId) =>
      deleteUnresolvedFriendRequestMailsFromInCloudbase(getDatabase(), requesterPlayerId),
    listMailsByPlayer: (playerId) => listMailsByPlayerInCloudbase(getDatabase(), playerId),
    markMailsRead: (playerId, mailIds, nowMs, noticeExpiresAt) =>
      markMailsReadInCloudbase(getDatabase(), { playerId, mailIds, nowMs, noticeExpiresAt }),
    deleteMailsByPlayerBatch: (playerId, limit) =>
      deleteMailsByPlayerBatchInCloudbase(getDatabase(), playerId, limit),
    deleteExpiredMailsBatch: (nowMs, limit) =>
      deleteExpiredMailsBatchInCloudbase(getDatabase(), nowMs, limit),
  };
}

function makeQuotaId(playerId: string, template: NotifyTemplate): string {
  return `${playerId}_${template}`;
}

const ALL_NOTIFY_TEMPLATES: readonly NotifyTemplate[] = ['border_deadline', 'bankrupt_deadline'];

function normalizeStoredQuotaDoc(raw: StoredDoc<NotifyQuotaDoc>): NotifyQuotaDoc {
  const doc = fromStoredDoc(raw);
  return {
    id: doc.id,
    player_id: doc.player_id,
    template: doc.template,
    remaining: doc.remaining,
    last_sent_beijing_date: doc.last_sent_beijing_date ?? null,
    updated_at: doc.updated_at,
    openid_enc: typeof doc.openid_enc === 'string' ? doc.openid_enc : null,
  };
}

async function incrementSingleQuotaInCloudbase(
  db: CloudbaseDatabase,
  params: {
    playerId: string;
    template: NotifyTemplate;
    delta: number;
    openidEnc?: string | null;
    nowMs: number;
  },
): Promise<void> {
  const id = makeQuotaId(params.playerId, params.template);
  await runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const existing = await getDocOrNull<StoredDoc<NotifyQuotaDoc>>(
        tx.collection('wx_notify_quota').doc(id),
      );
      if (existing) {
        const updateData: Record<string, unknown> = {
          remaining: existing.remaining + params.delta,
          updated_at: params.nowMs,
        };
        if (params.openidEnc !== undefined) updateData.openid_enc = params.openidEnc;
        await tx.collection('wx_notify_quota').doc(id).update({ data: updateData });
        return;
      }
      const nextDoc: NotifyQuotaDoc = {
        id,
        player_id: params.playerId,
        template: params.template,
        remaining: params.delta,
        last_sent_beijing_date: null,
        updated_at: params.nowMs,
        openid_enc: params.openidEnc ?? null,
      };
      await tx.collection('wx_notify_quota').add({ data: toStoredDoc(nextDoc) });
    }),
  );
}

const MAX_QUOTA_BATCH_PLAYERS = 400;

async function listQuotasByPlayerInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
): Promise<NotifyQuotaDoc[]> {
  const res = await db
    .collection('wx_notify_quota')
    .where({ player_id: playerId })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredDoc<NotifyQuotaDoc>>();
  return res.data.map(normalizeStoredQuotaDoc);
}

async function listQuotasByPlayersInCloudbase(
  db: CloudbaseDatabase,
  playerIds: readonly string[],
): Promise<NotifyQuotaDoc[]> {
  const uniqueIds = Array.from(new Set(playerIds));
  if (uniqueIds.length === 0) return [];
  const results: NotifyQuotaDoc[] = [];
  for (let i = 0; i < uniqueIds.length; i += MAX_QUOTA_BATCH_PLAYERS) {
    const batch = uniqueIds.slice(i, i + MAX_QUOTA_BATCH_PLAYERS);
    const res = await db
      .collection('wx_notify_quota')
      .where({ player_id: db.command.in(batch) })
      .limit(CLOUDBASE_MAX_LIMIT)
      .get<StoredDoc<NotifyQuotaDoc>>();
    for (const doc of res.data) results.push(normalizeStoredQuotaDoc(doc));
  }
  return results;
}

function canClaimQuotaInTx(
  borderDoc: StoredDoc<NotifyQuotaDoc> | null,
  bankruptDoc: StoredDoc<NotifyQuotaDoc> | null,
  input: ClaimDailyQuotaInput,
): StoredDoc<NotifyQuotaDoc> | null {
  if (
    borderDoc?.last_sent_beijing_date === input.beijingDate ||
    bankruptDoc?.last_sent_beijing_date === input.beijingDate
  ) {
    return null;
  }
  const target = input.template === 'border_deadline' ? borderDoc : bankruptDoc;
  if (!target || target.remaining <= 0 || target.remaining < input.minRemaining) {
    return null;
  }
  return target;
}

async function claimDailyQuotaInCloudbase(
  db: CloudbaseDatabase,
  input: ClaimDailyQuotaInput,
): Promise<ClaimDailyQuotaResult> {
  const borderId = makeQuotaId(input.playerId, 'border_deadline');
  const bankruptId = makeQuotaId(input.playerId, 'bankrupt_deadline');
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const [borderDoc, bankruptDoc] = await Promise.all([
        getDocOrNull<StoredDoc<NotifyQuotaDoc>>(tx.collection('wx_notify_quota').doc(borderId)),
        getDocOrNull<StoredDoc<NotifyQuotaDoc>>(tx.collection('wx_notify_quota').doc(bankruptId)),
      ]);
      const target = canClaimQuotaInTx(borderDoc, bankruptDoc, input);
      if (!target) return { claimed: false } as const;
      const openidEnc = typeof target.openid_enc === 'string' ? target.openid_enc : null;
      const remainingAfter = target.remaining - 1;
      await tx
        .collection('wx_notify_quota')
        .doc(target._id)
        .update({
          data: {
            remaining: remainingAfter,
            last_sent_beijing_date: input.beijingDate,
            openid_enc: remainingAfter <= 0 ? null : openidEnc,
            updated_at: input.nowMs,
          },
        });
      return { claimed: true, openidEnc, remainingAfter } as const;
    }),
  );
}

async function zeroQuotaInCloudbase(
  db: CloudbaseDatabase,
  playerId: string,
  template: NotifyTemplate,
  nowMs: number,
): Promise<void> {
  const id = makeQuotaId(playerId, template);
  await runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const existing = await getDocOrNull<StoredDoc<NotifyQuotaDoc>>(
        tx.collection('wx_notify_quota').doc(id),
      );
      if (!existing) return;
      await tx
        .collection('wx_notify_quota')
        .doc(id)
        .update({ data: { remaining: 0, openid_enc: null, updated_at: nowMs } });
    }),
  );
}

/** 微信云数据库版 wx_notify_quota 仓储。 */
export function createCloudbaseNotifyQuotaRepository(): NotifyQuotaRepository {
  return {
    findByPlayer: (playerId) => listQuotasByPlayerInCloudbase(getDatabase(), playerId),
    findByPlayers: (playerIds) => listQuotasByPlayersInCloudbase(getDatabase(), playerIds),
    async incrementQuotas({ playerId, counts, openidEnc, nowMs }) {
      const db = getDatabase();
      for (const template of ALL_NOTIFY_TEMPLATES) {
        const delta = counts[template] ?? 0;
        if (delta > 0) {
          await incrementSingleQuotaInCloudbase(db, {
            playerId,
            template,
            delta,
            openidEnc,
            nowMs,
          });
        }
      }
      return listQuotasByPlayerInCloudbase(db, playerId);
    },
    claimDailyQuotaTx: (input) => claimDailyQuotaInCloudbase(getDatabase(), input),
    zeroQuotaOnFailure: (playerId, template, nowMs) =>
      zeroQuotaInCloudbase(getDatabase(), playerId, template, nowMs),
    async deleteByPlayer(playerId) {
      const res = await getDatabase()
        .collection('wx_notify_quota')
        .where({ player_id: playerId })
        .remove();
      return res.stats?.removed ?? 0;
    },
  };
}

interface SubscribeMessageOpenApi {
  subscribeMessage?: {
    send?: (params: {
      touser: string;
      templateId: string;
      page?: string;
      data: Record<string, { value: string }>;
    }) => Promise<{ errCode?: number; errMsg?: string }>;
  };
}

function resolveSubscribeTemplateId(template: NotifyTemplate): string {
  const raw =
    template === 'border_deadline'
      ? process.env.WX_SUBSCRIBE_TMPL_BORDER
      : process.env.WX_SUBSCRIBE_TMPL_BANKRUPT;
  return raw?.trim() ?? '';
}

function formatDeadlineText(deadlineAt: number): string {
  const shifted = new Date(deadlineAt + BEIJING_OFFSET_MS);
  const y = String(shifted.getUTCFullYear());
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${y}-${m}-${d} ${hh}:${mm}`;
}

function resolveSubscribeSendPreconditions(input: SubscribeMessageSendInput):
  | {
      ready: true;
      templateId: string;
      openid: string;
      sendFn: NonNullable<NonNullable<SubscribeMessageOpenApi['subscribeMessage']>['send']>;
    }
  | { ready: false; result: SubscribeMessageSendResult } {
  const templateId = resolveSubscribeTemplateId(input.template);
  if (templateId.length === 0) {
    return { ready: false, result: { ok: true, skipped: true, reason: 'template_not_configured' } };
  }
  const openid = input.openid?.trim() ?? '';
  if (openid.length === 0) {
    return { ready: false, result: { ok: true, skipped: true, reason: 'openid_unavailable' } };
  }
  const openapi = (cloud as unknown as { openapi?: SubscribeMessageOpenApi }).openapi;
  const sendFn = openapi?.subscribeMessage?.send;
  if (!sendFn) {
    return { ready: false, result: { ok: true, skipped: true, reason: 'openapi_unavailable' } };
  }
  return { ready: true, templateId, openid, sendFn };
}

/** 微信云调用 subscribeMessage.send 适配器：未配置模板环境变量时安全返回 { ok: true, skipped: true }。 */
export function createCloudbaseWeChatSubscribeSender(): WeChatSubscribeSender {
  return {
    isConfigured(template: NotifyTemplate): boolean {
      if (resolveSubscribeTemplateId(template).length === 0) return false;
      const openapi = (cloud as unknown as { openapi?: SubscribeMessageOpenApi }).openapi;
      return typeof openapi?.subscribeMessage?.send === 'function';
    },
    async send(input: SubscribeMessageSendInput): Promise<SubscribeMessageSendResult> {
      const pre = resolveSubscribeSendPreconditions(input);
      if (!pre.ready) return pre.result;
      try {
        const res = await pre.sendFn({
          touser: pre.openid,
          templateId: pre.templateId,
          page: input.page ?? 'pages/index/index',
          data: {
            thing1: { value: input.title.slice(0, 20) },
            thing2: { value: input.detail.slice(0, 20) },
            time3: { value: formatDeadlineText(input.deadlineAt) },
          },
        });
        if (res.errCode !== undefined && res.errCode !== 0) {
          return { ok: false, error: res.errMsg ?? `errCode_${String(res.errCode)}` };
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    },
  };
}
