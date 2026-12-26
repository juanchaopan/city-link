import type { MailCategory, MailKind, MailPayload } from '@city-link/protocol';

/** job_queue 支持的分段任务种类。 */
export type JobKind = 'open_region' | 'city_move_in' | 'prepare_country' | 'city_end';

/** job_queue 任务状态。 */
export type JobState = 'pending' | 'running' | 'done' | 'failed';

/** job_queue 集合文档（_id 为 `${kind}_${key}`）。 */
export interface JobDoc {
  id: string;
  kind: JobKind;
  key: string;
  step: number;
  state: JobState;
  payload: Record<string, unknown>;
  lease_until: number;
  owner: string | null;
  retries: number;
  updated_at: number;
}

/** ops_switch 集合文档（_id 为开关名 key）。 */
export interface OpsSwitchDoc {
  key: string;
  value: unknown;
  updated_at: number;
}

/** job_queue 仓储接口。 */
export interface JobQueueRepository {
  enqueueJob(job: JobDoc): Promise<JobDoc>;
  acquireNextJob(
    kind: JobKind,
    owner: string,
    leaseUntil: number,
    nowMs: number,
    excludeIds?: ReadonlySet<string>,
  ): Promise<JobDoc | null>;
  completeJob(jobId: string, owner: string, nowMs: number): Promise<void>;
  rescheduleJob(
    jobId: string,
    owner: string,
    update: { step: number; payload: Record<string, unknown>; updatedAt: number },
  ): Promise<void>;
  failJob(
    jobId: string,
    owner: string,
    update: {
      retries: number;
      state: 'pending' | 'failed';
      leaseUntil: number;
      updatedAt: number;
    },
  ): Promise<void>;
}

/** ops_switch 仓储接口。 */
export interface OpsSwitchRepository {
  getSwitch(key: string): Promise<OpsSwitchDoc | null>;
  setSwitch(key: string, value: unknown, updatedAt: number): Promise<void>;
}

/** mail 集合文档（服务端站内信，按 player_id 索引）。 */
export interface MailDoc {
  id: string;
  player_id: string;
  city_id: string | null;
  category: MailCategory;
  kind: MailKind;
  payload: MailPayload;
  created_at: number;
  read_at: number | null;
  resolved_at: number | null;
  expires_at: number | null;
}

/** 幂等写信结果。 */
export interface CreateMailResult {
  created: boolean;
  mail: MailDoc;
}

/** mail 仓储接口。 */
export interface MailRepository {
  createMailIdempotent(doc: MailDoc): Promise<CreateMailResult>;
  listMailsByPlayer(playerId: string): Promise<MailDoc[]>;
  markMailsRead(
    playerId: string,
    mailIds: readonly string[],
    nowMs: number,
    noticeExpiresAt: number,
  ): Promise<string[]>;
  resolveMail(
    playerId: string,
    mailId: string,
    nowMs: number,
    expiresAt: number,
  ): Promise<MailDoc | null>;
}
