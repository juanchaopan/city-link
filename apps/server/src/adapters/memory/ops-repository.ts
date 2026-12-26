import type { MailKind, MailPayload } from '@city-link/protocol';
import type {
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  OpsSwitchRepository,
} from '../../modules/ops/repository/ops-repository';
import {
  cloneRecord,
  createMemoryDatabase,
  type MemoryDatabase,
  type StoredMemoryMailDoc,
} from './store';

interface AcquireMemoryJobInput {
  kind: JobKind;
  owner: string;
  leaseUntil: number;
  nowMs: number;
  excludeIds?: ReadonlySet<string>;
}

function acquireJobInMemory(db: MemoryDatabase, input: AcquireMemoryJobInput): JobDoc | null {
  const { kind, owner, leaseUntil, nowMs, excludeIds } = input;
  const runnable = Array.from(db.jobs.values())
    .filter(
      (job) =>
        job.kind === kind &&
        !excludeIds?.has(job.id) &&
        (job.state === 'pending' || job.state === 'running') &&
        job.lease_until <= nowMs,
    )
    .sort((a, b) => a.updated_at - b.updated_at);

  const target = runnable[0];
  if (!target) return null;
  target.state = 'running';
  target.owner = owner;
  target.lease_until = leaseUntil;
  target.updated_at = nowMs;
  return cloneRecord(target);
}

/** 内存版 job_queue 仓储，按 id 幂等入队并支持租约过期接管。 */
export function createMemoryJobQueueRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): JobQueueRepository {
  return {
    enqueueJob(job) {
      const existing = db.jobs.get(job.id);
      if (existing) return Promise.resolve(cloneRecord(existing));
      const stored = cloneRecord(job);
      db.jobs.set(stored.id, stored);
      return Promise.resolve(cloneRecord(stored));
    },

    acquireNextJob: (kind, owner, leaseUntil, nowMs, excludeIds) =>
      Promise.resolve(acquireJobInMemory(db, { kind, owner, leaseUntil, nowMs, excludeIds })),

    completeJob(jobId, owner, nowMs) {
      const job = db.jobs.get(jobId);
      if (job?.owner === owner) {
        job.state = 'done';
        job.lease_until = 0;
        job.updated_at = nowMs;
      }
      return Promise.resolve();
    },

    rescheduleJob(jobId, owner, update) {
      const job = db.jobs.get(jobId);
      if (job?.owner === owner) {
        job.state = 'pending';
        job.step = update.step;
        job.payload = cloneRecord(update.payload);
        job.lease_until = 0;
        job.owner = null;
        job.updated_at = update.updatedAt;
      }
      return Promise.resolve();
    },

    failJob(jobId, owner, update) {
      const job = db.jobs.get(jobId);
      if (job?.owner === owner) {
        job.retries = update.retries;
        job.state = update.state;
        job.lease_until = update.leaseUntil;
        job.owner = null;
        job.updated_at = update.updatedAt;
      }
      return Promise.resolve();
    },
  };
}

/** 内存版 ops_switch 仓储。 */
export function createMemoryOpsSwitchRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): OpsSwitchRepository {
  return {
    getSwitch(key) {
      const doc = db.opsSwitches.get(key);
      return Promise.resolve(doc ? cloneRecord(doc) : null);
    },
    setSwitch(key, value, updatedAt) {
      db.opsSwitches.set(key, { key, value, updated_at: updatedAt });
      return Promise.resolve();
    },
  };
}

function toOpsMailDoc(raw: StoredMemoryMailDoc): MailDoc {
  const category = raw.category === 'action_required' ? 'pending' : raw.category;
  const kind = (raw.kind === 'border_port_deadline' ? 'border_stub' : raw.kind) as MailKind;
  return {
    id: raw.id,
    player_id: raw.player_id,
    city_id: raw.city_id ?? null,
    category,
    kind,
    payload: cloneRecord(raw.payload) as MailPayload,
    created_at: raw.created_at,
    read_at: raw.read_at,
    resolved_at: raw.resolved_at,
    expires_at: raw.expires_at,
  };
}

function isStoredMailExpired(mail: StoredMemoryMailDoc, nowMs: number): boolean {
  const isUnresolvedPending = mail.category !== 'notice' && mail.resolved_at === null;
  if (isUnresolvedPending) return false;
  return mail.expires_at !== null && mail.expires_at <= nowMs;
}

/** 内存版 mail 仓储。 */
export function createMemoryMailRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): MailRepository {
  return {
    createMailIdempotent(doc) {
      const existing = db.mails.get(doc.id);
      if (existing) {
        return Promise.resolve({ created: false, mail: toOpsMailDoc(existing) });
      }
      const stored = cloneRecord(doc);
      db.mails.set(stored.id, stored);
      return Promise.resolve({ created: true, mail: cloneRecord(stored) });
    },

    listMailsByPlayer(playerId) {
      const matched = Array.from(db.mails.values())
        .filter((mail) => mail.player_id === playerId)
        .map(toOpsMailDoc);
      return Promise.resolve(matched);
    },

    markMailsRead(playerId, mailIds, nowMs, noticeExpiresAt) {
      const updatedIds: string[] = [];
      for (const id of mailIds) {
        const mail = db.mails.get(id);
        if (mail?.player_id !== playerId || mail.read_at !== null) continue;
        if (isStoredMailExpired(mail, nowMs)) continue;
        mail.read_at = nowMs;
        if (mail.category === 'notice') {
          mail.expires_at = noticeExpiresAt;
        }
        updatedIds.push(id);
      }
      return Promise.resolve(updatedIds);
    },

    resolveMail(playerId, mailId, nowMs, expiresAt) {
      const mail = db.mails.get(mailId);
      if (mail?.player_id !== playerId) {
        return Promise.resolve(null);
      }
      mail.resolved_at = mail.resolved_at ?? nowMs;
      mail.read_at = mail.read_at ?? nowMs;
      mail.expires_at = mail.expires_at ?? expiresAt;
      return Promise.resolve(toOpsMailDoc(mail));
    },
  };
}
