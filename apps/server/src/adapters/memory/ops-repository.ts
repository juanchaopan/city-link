import type {
  JobDoc,
  JobKind,
  JobQueueRepository,
  OpsSwitchRepository,
} from '../../modules/ops/repository/ops-repository';
import { cloneRecord, createMemoryDatabase, type MemoryDatabase } from './store';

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
