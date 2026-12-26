import type { MailCategory, MailPayload, NotifyTemplate } from '@city-link/protocol';
import type {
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

/** 微信云数据库版 mail 仓储。 */
export function createCloudbaseMailRepository(): MailRepository {
  return {
    createMailIdempotent: (doc) => createMailInCloudbase(getDatabase(), doc),
    listMailsByPlayer: (playerId) => listMailsByPlayerInCloudbase(getDatabase(), playerId),
    markMailsRead: (playerId, mailIds, nowMs, noticeExpiresAt) =>
      markMailsReadInCloudbase(getDatabase(), { playerId, mailIds, nowMs, noticeExpiresAt }),
  };
}

function makeQuotaId(playerId: string, template: NotifyTemplate): string {
  return `${playerId}_${template}`;
}

async function incrementSingleQuotaInCloudbase(
  db: CloudbaseDatabase,
  params: {
    playerId: string;
    template: NotifyTemplate;
    delta: number;
    openid?: string | null;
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
        if (params.openid) updateData.openid = params.openid;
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
        ...(params.openid ? { openid: params.openid } : {}),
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
  return res.data.map(fromStoredDoc);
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
    for (const doc of res.data) results.push(fromStoredDoc(doc));
  }
  return results;
}

async function consumeQuotaInCloudbase(
  db: CloudbaseDatabase,
  params: { playerId: string; template: NotifyTemplate; beijingDate: string; nowMs: number },
): Promise<boolean> {
  const id = makeQuotaId(params.playerId, params.template);
  return runWithTxRetries(() =>
    db.runTransaction(async (tx) => {
      const existing = await getDocOrNull<StoredDoc<NotifyQuotaDoc>>(
        tx.collection('wx_notify_quota').doc(id),
      );
      if (!existing || existing.remaining <= 0) return false;
      await tx
        .collection('wx_notify_quota')
        .doc(id)
        .update({
          data: {
            remaining: existing.remaining - 1,
            last_sent_beijing_date: params.beijingDate,
            updated_at: params.nowMs,
          },
        });
      return true;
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
        .update({ data: { remaining: 0, updated_at: nowMs } });
    }),
  );
}

/** 微信云数据库版 wx_notify_quota 仓储。 */
export function createCloudbaseNotifyQuotaRepository(): NotifyQuotaRepository {
  return {
    findByPlayer: (playerId) => listQuotasByPlayerInCloudbase(getDatabase(), playerId),
    findByPlayers: (playerIds) => listQuotasByPlayersInCloudbase(getDatabase(), playerIds),
    async incrementQuotas({ playerId, counts, openid, nowMs }) {
      const db = getDatabase();
      const templates: readonly NotifyTemplate[] = ['border_deadline', 'bankrupt_deadline'];
      for (const template of templates) {
        const delta = counts[template] ?? 0;
        if (delta > 0) {
          await incrementSingleQuotaInCloudbase(db, { playerId, template, delta, openid, nowMs });
        }
      }
      return listQuotasByPlayerInCloudbase(db, playerId);
    },
    consumeQuotaOnSent: (input) => consumeQuotaInCloudbase(getDatabase(), input),
    zeroQuotaOnFailure: (playerId, template, nowMs) =>
      zeroQuotaInCloudbase(getDatabase(), playerId, template, nowMs),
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
