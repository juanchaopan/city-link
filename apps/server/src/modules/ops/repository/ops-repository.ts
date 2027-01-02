import type { NotifyTemplate, OpsAlertItem, OpsJobSummary } from '@city-link/protocol';
import type { ResolveMailFilterOptions, ServerMailDoc } from '../../shared';

export type { ResolveMailFilterOptions };

/** job_queue 支持的分段任务种类。 */
export type JobKind =
  | 'open_region'
  | 'city_move_in'
  | 'prepare_country'
  | 'city_end'
  | 'account_delete'
  | 'daily_maintenance';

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

/** wx_notify_quota 集合文档（_id 为 `${player_id}_${template}`）。 */
export interface NotifyQuotaDoc {
  id: string;
  player_id: string;
  template: NotifyTemplate;
  remaining: number;
  last_sent_beijing_date: string | null;
  updated_at: number;
  /** 仅保存 AES-256-GCM 密文 openid，严禁落库明文或写入日志，额度归零/失败清零时置空。 */
  openid_enc: string | null;
}

/** 微信订阅消息发送入参。 */
export interface SubscribeMessageSendInput {
  playerId: string;
  openid?: string | null;
  template: NotifyTemplate;
  title: string;
  detail: string;
  deadlineAt: number;
  page?: string;
}

/** 微信订阅消息发送结果（环境变量未配置模板时安全返回 skipped: true）。 */
export type SubscribeMessageSendResult =
  | { ok: true; skipped?: false }
  | { ok: true; skipped: true; reason?: string }
  | { ok: false; skipped?: false; error?: string };

/** 微信订阅消息发送端口（内存测试替身与云开发 openapi 适配器各自实现）。 */
export interface WeChatSubscribeSender {
  isConfigured(template: NotifyTemplate): boolean;
  send(input: SubscribeMessageSendInput): Promise<SubscribeMessageSendResult>;
}

/** 原子预占单日订阅消息额度的事务输入。 */
export interface ClaimDailyQuotaInput {
  playerId: string;
  template: NotifyTemplate;
  beijingDate: string;
  minRemaining: number;
  nowMs: number;
}

/** 原子预占单日订阅消息额度的事务结果。 */
export type ClaimDailyQuotaResult =
  { claimed: true; openidEnc: string | null; remainingAfter: number } | { claimed: false };

/** wx_notify_quota 仓储接口。 */
export interface NotifyQuotaRepository {
  findByPlayer(playerId: string): Promise<NotifyQuotaDoc[]>;
  findByPlayers(playerIds: readonly string[]): Promise<NotifyQuotaDoc[]>;
  incrementQuotas(input: {
    playerId: string;
    counts: Partial<Record<NotifyTemplate, number>>;
    openidEnc?: string | null;
    nowMs: number;
  }): Promise<NotifyQuotaDoc[]>;
  claimDailyQuotaTx(input: ClaimDailyQuotaInput): Promise<ClaimDailyQuotaResult>;
  zeroQuotaOnFailure(playerId: string, template: NotifyTemplate, nowMs: number): Promise<void>;
  deleteByPlayer(playerId: string): Promise<number>;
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
  completePendingJob?(jobId: string, nowMs: number): Promise<void>;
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
  getJobSummary(): Promise<OpsJobSummary>;
  retryFailedJob(jobId: string, nowMs: number): Promise<'retried' | 'not_found' | 'not_failed'>;
}

/** 运营告警外部通知端口（未配置或发送失败时不得抛错阻断主流程）。 */
export interface AlertNotifier {
  notify(alert: OpsAlertItem): Promise<void>;
}

/** ops_switch 仓储接口。 */
export interface OpsSwitchRepository {
  getSwitch(key: string): Promise<OpsSwitchDoc | null>;
  setSwitch(key: string, value: unknown, updatedAt: number): Promise<void>;
  compareAndSetSwitch(
    key: string,
    expectedMatcher: (currentValue: unknown) => boolean,
    nextValue: unknown,
    updatedAt: number,
  ): Promise<boolean>;
}

/** mail 集合文档（服务端站内信，按 player_id 索引）。 */
export type MailDoc = ServerMailDoc;

/** 幂等写信结果。 */
export interface CreateMailResult {
  created: boolean;
  mail: MailDoc;
}

/** mail 仓储接口。 */
export interface MailRepository {
  createMailIdempotent(doc: MailDoc): Promise<CreateMailResult>;
  upsertFriendRequestMail(doc: MailDoc): Promise<MailDoc>;
  resolveMailById(
    mailId: string,
    playerId: string,
    resolvedAt: number,
    expiresAt: number,
    options?: ResolveMailFilterOptions,
  ): Promise<boolean>;
  deleteUnresolvedFriendRequestMailsFrom(requesterPlayerId: string): Promise<number>;
  listMailsByPlayer(playerId: string): Promise<MailDoc[]>;
  markMailsRead(
    playerId: string,
    mailIds: readonly string[],
    nowMs: number,
    noticeExpiresAt: number,
  ): Promise<string[]>;
  deleteMailsByPlayerBatch(
    playerId: string,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  deleteExpiredMailsBatch(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
}
