import type {
  JobDoc,
  JobKind,
  JobQueueRepository,
  OpsSwitchDoc,
  OpsSwitchRepository,
} from '../../modules/ops/repository/ops-repository';
import {
  getDatabase,
  getDocOrNull,
  isDuplicateKeyOrConflictError,
  type CloudbaseDatabase,
} from './db';

type StoredJob = Omit<JobDoc, 'id'> & { _id: string };
interface StoredSwitch {
  _id: string;
  value: unknown;
  updated_at: number;
}

function fromStoredJob(doc: StoredJob): JobDoc {
  const { _id, ...rest } = doc;
  return { id: _id, ...rest };
}

async function claimJobInTransaction(
  db: CloudbaseDatabase,
  jobId: string,
  owner: string,
  leaseUntil: number,
  nowMs: number,
): Promise<JobDoc | null> {
  try {
    return await db.runTransaction(async (tx) => {
      const current = await getDocOrNull<StoredJob>(tx.collection('job_queue').doc(jobId));
      if (!current) return null;
      const available =
        current.state === 'pending' ||
        (current.state === 'running' && current.lease_until <= nowMs);
      if (!available) return null;

      await tx
        .collection('job_queue')
        .doc(jobId)
        .update({
          data: { state: 'running', owner, lease_until: leaseUntil, updated_at: nowMs },
        });
      return {
        ...fromStoredJob(current),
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
  const { id, ...rest } = job;
  try {
    await db.collection('job_queue').add({ data: { _id: id, ...rest } });
    return job;
  } catch (error) {
    if (!isDuplicateKeyOrConflictError(error)) throw error;
    const existing = await getDocOrNull<StoredJob>(db.collection('job_queue').doc(id));
    return existing ? fromStoredJob(existing) : job;
  }
}

async function acquireJobInCloudbase(
  kind: JobKind,
  owner: string,
  leaseUntil: number,
  nowMs: number,
): Promise<JobDoc | null> {
  const db = getDatabase();
  const _ = db.command;
  const condition = _.or([
    { kind, state: 'pending' },
    { kind, state: 'running', lease_until: _.lte(nowMs) },
  ]) as Record<string, unknown>;
  const res = await db
    .collection('job_queue')
    .where(condition)
    .orderBy('updated_at', 'asc')
    .limit(10)
    .get<StoredJob>();

  for (const candidate of res.data) {
    const claimed = await claimJobInTransaction(db, candidate._id, owner, leaseUntil, nowMs);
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
            lease_until: 0,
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
