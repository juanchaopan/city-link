import type { MailCategory, MailKind, MailPayload } from '@city-link/protocol';
import type {
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  OpsSwitchDoc,
  OpsSwitchRepository,
} from '../../modules/ops/repository/ops-repository';
import {
  CLOUDBASE_MAX_LIMIT,
  fromStoredDoc,
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  toStoredDoc,
  type CloudbaseDatabase,
  type StoredDoc,
} from './db';

const MAX_MAIL_TX_RETRIES = 3;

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
    category: record.category === 'action_required' ? 'pending' : record.category,
    kind: (record.kind === 'border_port_deadline' ? 'border_stub' : record.kind) as MailKind,
    payload: record.payload as MailPayload,
    created_at: record.created_at,
    read_at: record.read_at,
    resolved_at: record.resolved_at,
    expires_at: record.expires_at,
  };
}

function isStoredCloudbaseMailExpired(record: StoredMailRecord, nowMs: number): boolean {
  if (record.category !== 'notice' && record.resolved_at === null) {
    return false;
  }
  return record.expires_at !== null && record.expires_at <= nowMs;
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
  if (params.mailIds.length === 0) return [];
  const res = await db
    .collection('mail')
    .where({ _id: db.command.in(params.mailIds), player_id: params.playerId, read_at: null })
    .limit(CLOUDBASE_MAX_LIMIT)
    .get<StoredMailRecord>();

  const noticeIds: string[] = [];
  const pendingIds: string[] = [];
  for (const doc of res.data) {
    if (isStoredCloudbaseMailExpired(doc, params.nowMs)) continue;
    if (doc.category === 'notice') {
      noticeIds.push(doc._id);
    } else {
      pendingIds.push(doc._id);
    }
  }

  if (noticeIds.length > 0) {
    await db
      .collection('mail')
      .where({ _id: db.command.in(noticeIds), player_id: params.playerId, read_at: null })
      .update({ data: { read_at: params.nowMs, expires_at: params.noticeExpiresAt } });
  }
  if (pendingIds.length > 0) {
    await db
      .collection('mail')
      .where({ _id: db.command.in(pendingIds), player_id: params.playerId, read_at: null })
      .update({ data: { read_at: params.nowMs } });
  }
  return [...noticeIds, ...pendingIds];
}

async function resolveMailInCloudbase(
  db: CloudbaseDatabase,
  params: { playerId: string; mailId: string; nowMs: number; expiresAt: number },
): Promise<MailDoc | null> {
  for (let attempt = 0; attempt < MAX_MAIL_TX_RETRIES; attempt += 1) {
    try {
      return await db.runTransaction(async (tx) => {
        const record = await getDocOrNull<StoredMailRecord>(
          tx.collection('mail').doc(params.mailId),
        );
        if (record?.player_id !== params.playerId) return null;
        const resolvedAt = record.resolved_at ?? params.nowMs;
        const readAt = record.read_at ?? params.nowMs;
        const expiresAt = record.expires_at ?? params.expiresAt;
        if (
          resolvedAt !== record.resolved_at ||
          readAt !== record.read_at ||
          expiresAt !== record.expires_at
        ) {
          await tx
            .collection('mail')
            .doc(params.mailId)
            .update({ data: { resolved_at: resolvedAt, read_at: readAt, expires_at: expiresAt } });
        }
        return toCloudbaseMailDoc({
          ...record,
          resolved_at: resolvedAt,
          read_at: readAt,
          expires_at: expiresAt,
        });
      });
    } catch (error) {
      if (!isDuplicateKeyOrConflictError(error) || attempt + 1 >= MAX_MAIL_TX_RETRIES) {
        throw error;
      }
    }
  }
  return null;
}

/** 微信云数据库版 mail 仓储。 */
export function createCloudbaseMailRepository(): MailRepository {
  return {
    createMailIdempotent: (doc) => createMailInCloudbase(getDatabase(), doc),

    async listMailsByPlayer(playerId) {
      const res = await getDatabase()
        .collection('mail')
        .where({ player_id: playerId })
        .orderBy('created_at', 'desc')
        .limit(CLOUDBASE_MAX_LIMIT)
        .get<StoredMailRecord>();
      return res.data.map(toCloudbaseMailDoc);
    },

    markMailsRead: (playerId, mailIds, nowMs, noticeExpiresAt) =>
      markMailsReadInCloudbase(getDatabase(), { playerId, mailIds, nowMs, noticeExpiresAt }),

    resolveMail: (playerId, mailId, nowMs, expiresAt) =>
      resolveMailInCloudbase(getDatabase(), { playerId, mailId, nowMs, expiresAt }),
  };
}
