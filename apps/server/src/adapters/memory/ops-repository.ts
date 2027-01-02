import type { MailPayload, NotifyTemplate } from '@city-link/protocol';
import type {
  ClaimDailyQuotaInput,
  ClaimDailyQuotaResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  NotifyQuotaRepository,
  OpsSwitchRepository,
  ResolveMailFilterOptions,
  SubscribeMessageSendInput,
  WeChatSubscribeSender,
} from '../../modules/ops/repository/ops-repository';
import {
  AppError,
  isMailDocExpired,
  normalizeMailCategory,
  normalizeMailKind,
} from '../../modules/shared';
import { summarizeJobDocs } from '../ops-job-summary-shared';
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

function enqueueJobInMemory(db: MemoryDatabase, job: JobDoc): JobDoc {
  const existing = db.jobs.get(job.id);
  if (existing) {
    if (job.kind === 'city_end' && existing.state === 'done') {
      existing.state = 'pending';
      existing.step = 0;
      existing.payload = cloneRecord(job.payload);
      existing.lease_until = 0;
      existing.owner = null;
      existing.retries = 0;
      existing.updated_at = job.updated_at;
    }
    return cloneRecord(existing);
  }
  const stored = cloneRecord(job);
  db.jobs.set(stored.id, stored);
  return cloneRecord(stored);
}

function retryFailedJobInMemory(
  db: MemoryDatabase,
  jobId: string,
  nowMs: number,
): 'retried' | 'not_found' | 'not_failed' {
  const job = db.jobs.get(jobId);
  if (!job) return 'not_found';
  if (job.state !== 'failed') return 'not_failed';
  job.state = 'pending';
  job.retries = 0;
  job.lease_until = 0;
  job.owner = null;
  job.updated_at = nowMs;
  return 'retried';
}

/** 内存版 job_queue 仓储，按 id 幂等入队并支持租约过期接管。 */
export function createMemoryJobQueueRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): JobQueueRepository {
  return {
    enqueueJob: (job) => Promise.resolve(enqueueJobInMemory(db, job)),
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
    completePendingJob(jobId, nowMs) {
      const job = db.jobs.get(jobId);
      if (job?.state === 'pending') {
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
    getJobSummary: () => Promise.resolve(summarizeJobDocs(Array.from(db.jobs.values()))),
    retryFailedJob: (jobId, nowMs) => Promise.resolve(retryFailedJobInMemory(db, jobId, nowMs)),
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
    compareAndSetSwitch(key, expectedMatcher, nextValue, updatedAt) {
      const current = db.opsSwitches.get(key)?.value;
      if (!expectedMatcher(current)) return Promise.resolve(false);
      db.opsSwitches.set(key, { key, value: cloneRecord(nextValue), updated_at: updatedAt });
      return Promise.resolve(true);
    },
  };
}

function toOpsMailDoc(raw: StoredMemoryMailDoc): MailDoc {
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

function deleteMailsMatchingInMemory(
  db: MemoryDatabase,
  limit: number,
  predicate: (mail: StoredMemoryMailDoc) => boolean,
): { deleted: number; hasMore: boolean } {
  const maxBatch = Math.max(1, Math.trunc(limit));
  const ids: string[] = [];
  for (const [id, mail] of db.mails.entries()) {
    if (predicate(mail)) {
      ids.push(id);
      if (ids.length > maxBatch) break;
    }
  }
  const hasMore = ids.length > maxBatch;
  const toDelete = hasMore ? ids.slice(0, maxBatch) : ids;
  for (const id of toDelete) db.mails.delete(id);
  return { deleted: toDelete.length, hasMore };
}

function upsertFriendRequestMailInMemory(db: MemoryDatabase, doc: MailDoc): MailDoc {
  const normalized: MailDoc = {
    ...cloneRecord(doc),
    category: 'pending',
    kind: 'friend_request',
    read_at: null,
    resolved_at: null,
    expires_at: null,
  };
  db.mails.set(normalized.id, normalized);
  return cloneRecord(normalized);
}

function resolveMailByIdInMemory(
  db: MemoryDatabase,
  params: {
    mailId: string;
    playerId: string;
    resolvedAt: number;
    expiresAt: number;
    options?: ResolveMailFilterOptions;
  },
): boolean {
  const mail = db.mails.get(params.mailId);
  const expectedKind = params.options?.kind ?? 'friend_request';
  if (
    mail?.player_id !== params.playerId ||
    mail.resolved_at !== null ||
    normalizeMailKind(mail.kind) !== expectedKind
  ) {
    return false;
  }
  if (
    params.options?.requesterPlayerId !== undefined &&
    mail.payload.requesterPlayerId !== params.options.requesterPlayerId
  ) {
    return false;
  }
  mail.resolved_at = params.resolvedAt;
  mail.expires_at = params.expiresAt;
  return true;
}

function deleteUnresolvedFriendRequestMailsFromInMemory(
  db: MemoryDatabase,
  requesterPlayerId: string,
): number {
  let deleted = 0;
  for (const [id, mail] of db.mails.entries()) {
    if (
      normalizeMailKind(mail.kind) === 'friend_request' &&
      mail.resolved_at === null &&
      mail.payload.requesterPlayerId === requesterPlayerId
    ) {
      db.mails.delete(id);
      deleted += 1;
    }
  }
  return deleted;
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

    upsertFriendRequestMail: (doc) => Promise.resolve(upsertFriendRequestMailInMemory(db, doc)),

    resolveMailById: (mailId, playerId, resolvedAt, expiresAt, options) =>
      Promise.resolve(
        resolveMailByIdInMemory(db, { mailId, playerId, resolvedAt, expiresAt, options }),
      ),

    deleteUnresolvedFriendRequestMailsFrom: (requesterPlayerId) =>
      Promise.resolve(deleteUnresolvedFriendRequestMailsFromInMemory(db, requesterPlayerId)),

    listMailsByPlayer(playerId) {
      const matched = Array.from(db.mails.values())
        .filter((mail) => mail.player_id === playerId)
        .map(toOpsMailDoc);
      return Promise.resolve(matched);
    },

    markMailsRead(playerId, mailIds, nowMs, noticeExpiresAt) {
      const uniqueIds = Array.from(new Set(mailIds));
      const matched: StoredMemoryMailDoc[] = [];
      for (const id of uniqueIds) {
        const mail = db.mails.get(id);
        if (mail?.player_id !== playerId) {
          return Promise.reject(new AppError('NOT_FOUND', '站内信不存在'));
        }
        matched.push(mail);
      }
      const updatedIds: string[] = [];
      for (const mail of matched) {
        if (mail.read_at !== null || isMailDocExpired(mail, nowMs)) continue;
        mail.read_at = nowMs;
        if (normalizeMailCategory(mail.category) === 'notice') {
          mail.expires_at = noticeExpiresAt;
        }
        updatedIds.push(mail.id);
      }
      return Promise.resolve(updatedIds);
    },

    deleteMailsByPlayerBatch: (playerId, limit) =>
      Promise.resolve(
        deleteMailsMatchingInMemory(db, limit, (mail) => mail.player_id === playerId),
      ),

    deleteExpiredMailsBatch: (nowMs, limit) =>
      Promise.resolve(
        deleteMailsMatchingInMemory(db, limit, (mail) => isMailDocExpired(mail, nowMs)),
      ),
  };
}

function makeQuotaId(playerId: string, template: NotifyTemplate): string {
  return `${playerId}_${template}`;
}

const ALL_NOTIFY_TEMPLATES: readonly NotifyTemplate[] = ['border_deadline', 'bankrupt_deadline'];

function incrementQuotasInMemory(
  db: MemoryDatabase,
  params: {
    playerId: string;
    counts: Partial<Record<NotifyTemplate, number>>;
    openidEnc?: string | null;
    nowMs: number;
  },
) {
  const { playerId, counts, openidEnc, nowMs } = params;
  for (const template of ALL_NOTIFY_TEMPLATES) {
    const delta = counts[template] ?? 0;
    if (delta <= 0) continue;
    const id = makeQuotaId(playerId, template);
    const existing = db.notifyQuotas.get(id);
    if (existing) {
      existing.remaining += delta;
      existing.updated_at = nowMs;
      if (openidEnc !== undefined) existing.openid_enc = openidEnc;
    } else {
      db.notifyQuotas.set(id, {
        id,
        player_id: playerId,
        template,
        remaining: delta,
        last_sent_beijing_date: null,
        updated_at: nowMs,
        openid_enc: openidEnc ?? null,
      });
    }
  }
  return Array.from(db.notifyQuotas.values())
    .filter((doc) => doc.player_id === playerId)
    .map(cloneRecord);
}

function claimDailyQuotaInMemory(
  db: MemoryDatabase,
  input: ClaimDailyQuotaInput,
): ClaimDailyQuotaResult {
  for (const template of ALL_NOTIFY_TEMPLATES) {
    const doc = db.notifyQuotas.get(makeQuotaId(input.playerId, template));
    if (doc?.last_sent_beijing_date === input.beijingDate) {
      return { claimed: false };
    }
  }
  const target = db.notifyQuotas.get(makeQuotaId(input.playerId, input.template));
  if (!target || target.remaining <= 0 || target.remaining < input.minRemaining) {
    return { claimed: false };
  }
  const openidEnc = target.openid_enc;
  const remainingAfter = target.remaining - 1;
  target.remaining = remainingAfter;
  target.last_sent_beijing_date = input.beijingDate;
  target.updated_at = input.nowMs;
  if (remainingAfter <= 0) {
    target.openid_enc = null;
  }
  return { claimed: true, openidEnc, remainingAfter };
}

/** 内存版 wx_notify_quota 仓储。 */
export function createMemoryNotifyQuotaRepository(
  db: MemoryDatabase = createMemoryDatabase(),
): NotifyQuotaRepository {
  return {
    findByPlayer: (playerId) =>
      Promise.resolve(
        Array.from(db.notifyQuotas.values())
          .filter((doc) => doc.player_id === playerId)
          .map(cloneRecord),
      ),
    findByPlayers: (playerIds) => {
      if (playerIds.length === 0) return Promise.resolve([]);
      const idSet = new Set(playerIds);
      return Promise.resolve(
        Array.from(db.notifyQuotas.values())
          .filter((doc) => idSet.has(doc.player_id))
          .map(cloneRecord),
      );
    },
    incrementQuotas: (input) => Promise.resolve(incrementQuotasInMemory(db, input)),
    claimDailyQuotaTx: (input) => Promise.resolve(claimDailyQuotaInMemory(db, input)),
    zeroQuotaOnFailure(playerId, template, nowMs) {
      const doc = db.notifyQuotas.get(makeQuotaId(playerId, template));
      if (doc) {
        doc.remaining = 0;
        doc.openid_enc = null;
        doc.updated_at = nowMs;
      }
      return Promise.resolve();
    },
    deleteByPlayer(playerId) {
      let deleted = 0;
      for (const [id, doc] of db.notifyQuotas.entries()) {
        if (doc.player_id === playerId) {
          db.notifyQuotas.delete(id);
          deleted += 1;
        }
      }
      return Promise.resolve(deleted);
    },
  };
}

export type MemorySubscribeSenderMode = 'ok' | 'fail' | 'skip';

export interface MemoryWeChatSubscribeSender extends WeChatSubscribeSender {
  readonly sentMessages: SubscribeMessageSendInput[];
  setMode(mode: MemorySubscribeSenderMode): void;
  setFailTemplates(templates: ReadonlySet<NotifyTemplate>): void;
}

/** 内存版微信订阅消息发送替身：记录发送日志并支持注入失败/跳过模式。 */
export function createMemoryWeChatSubscribeSender(): MemoryWeChatSubscribeSender {
  let mode: MemorySubscribeSenderMode = 'ok';
  let failTemplates: ReadonlySet<NotifyTemplate> = new Set();
  const sentMessages: SubscribeMessageSendInput[] = [];

  return {
    sentMessages,
    setMode(nextMode) {
      mode = nextMode;
    },
    setFailTemplates(templates) {
      failTemplates = new Set(templates);
    },
    isConfigured() {
      return mode !== 'skip';
    },
    send(input) {
      if (mode === 'skip') {
        return Promise.resolve({ ok: true, skipped: true, reason: 'memory_skip' });
      }
      if (mode === 'fail' || failTemplates.has(input.template)) {
        return Promise.resolve({ ok: false, error: 'SUBSCRIBE_REJECTED' });
      }
      sentMessages.push(cloneRecord(input));
      return Promise.resolve({ ok: true });
    },
  };
}
