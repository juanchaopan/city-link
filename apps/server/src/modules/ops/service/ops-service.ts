import type {
  AdGrantPurpose,
  AdMode,
  MailListResult,
  MailMarkReadResult,
  MaintenanceStatus,
  NotifySubscribeResult,
  NotifyTemplate,
  OpsAckAlertsResult,
  OpsGetStatusResult,
  OpsRetryJobResult,
  OpsRunCostCheckResult,
  OpsSetBudgetResult,
  OpsSetFreeEnvResult,
  OpsSetSwitchResult,
  OpsSwitchesSnapshot,
  OpsSwitchKey,
  PingResult,
} from '@city-link/protocol';
import { CONFIG_VERSION } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import {
  AppError,
  BEIJING_OFFSET_MS,
  formatBeijingDateAndHour,
  type IdGenerator,
  type LimitedAdPurposeKey,
  type OpenidCipher,
} from '../../shared';
import type {
  AlertNotifier,
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  NotifyQuotaRepository,
  OpsSwitchRepository,
  ResolveMailFilterOptions,
  WeChatSubscribeSender,
} from '../repository/ops-repository';
import {
  executeGetAdminStatus,
  executeRetryFailedJob,
  executeRunManualCostCheck,
  runSettlementDelayCheck,
  type OpsAdminDeps,
  type OverdueRegionRef,
  type OverdueRegionsAlertLoader,
} from './ops-admin';
import {
  acknowledgeAlerts,
  readAlertConfig,
  resolveAlertById,
  upsertAlert,
  type OpsAlertsDeps,
} from './ops-alerts';
import {
  evaluateDailyCostAndFreeEnv,
  executeSetBudgetConfig,
  executeSetFreeEnvConfig,
  type DailyHumanCostMetrics,
  type DailyHumanCostMetricsLoader,
  type EvaluateDailyCostResult,
  type SetBudgetInput,
  type SetFreeEnvInput,
} from './ops-cost-monitor';
import {
  executeAccountDeleteJobStep,
  executeDailyMaintenanceJobStep,
  type AccountDeleteCursor,
  type AccountDeleteJobInput,
  type AccountDeleteJobOutcome,
  type AccountDeletePhase,
  type DailyCostMonitorCursor,
  type DailyCostMonitorStage,
  type DailyMaintenanceCursor,
  type DailyMaintenanceInput,
  type DailyMaintenanceOutcome,
  type DailyMaintenancePhase,
  type DailyMaintenanceSubStage,
  type DailyMaintenanceTradeCursor,
  type DailyMaintenanceTradeInput,
  type DailyMaintenanceTradeOutcome,
} from './ops-job-runners';
import {
  executeCreateMail,
  executeListMails,
  executeMarkMailsRead,
  type ListMailsOptions,
} from './ops-mail';

export type {
  AccountDeleteCursor,
  AccountDeleteJobInput,
  AccountDeleteJobOutcome,
  AccountDeletePhase,
  DailyCostMonitorCursor,
  DailyCostMonitorStage,
  DailyHumanCostMetrics,
  DailyHumanCostMetricsLoader,
  DailyMaintenanceCursor,
  DailyMaintenanceInput,
  DailyMaintenanceOutcome,
  DailyMaintenancePhase,
  DailyMaintenanceSubStage,
  DailyMaintenanceTradeCursor,
  DailyMaintenanceTradeInput,
  DailyMaintenanceTradeOutcome,
  EvaluateDailyCostResult,
  OverdueRegionRef,
  OverdueRegionsAlertLoader,
  SetBudgetInput,
  SetFreeEnvInput,
};
import {
  executeHourlyNotifications,
  executeSubscribeNotifications,
  parsePauseBorderDeadlinesSwitch,
  type HourlyNotificationWork,
  type OpsNotifyDeps,
  type PauseBorderDeadlinesState,
} from './ops-notify';
import {
  buildSwitchReaders,
  PAUSE_BORDER_DEADLINES_KEY,
  type SwitchCacheEntry,
} from './ops-switches';

const DEFAULT_TICK_BUDGET_MS = 1_800;
const DEFAULT_OPEN_REGION_BATCH_SIZE = 1;
const DEFAULT_JOB_LEASE_MS = 30_000;
const JOB_RETRY_BACKOFF_BASE_MS = 60_000;
const MAX_JOB_RETRIES = 5;
const DAILY_MAINTENANCE_BEIJING_HOUR = 4;

export interface OpenRegionBatchOutcome {
  completed: boolean;
  generatedCount: number;
  remainingCount: number;
}

export interface InitialCountryOutcome {
  firstRegionId: string;
  needsOpenRegion: boolean;
}

export interface BorderDeadlinesTickInput {
  nowMs: number;
  deadlinePaused: boolean;
  resumeDeltaMs: number;
  resumePausedAt: number | null;
  budgetDeadlineMs: number;
}

export interface BorderDeadlinesTickOutcome {
  processedDeadlines: number;
  resumeCompleted: boolean;
}

export interface RegionSettlementsTickInput {
  nowMs: number;
  budgetDeadlineMs: number;
  settlementEnabled: boolean;
  settlementCycleSec: number;
}

export interface RegionSettlementsTickOutcome {
  settledRegions: number;
  skippedRegions: number;
  copiedRegions: number;
}

export interface NationalAggregationTickInput {
  nowMs: number;
  budgetDeadlineMs: number;
}

export interface NationalAggregationTickOutcome {
  aggregatedCountries: number;
}

export interface PendingAdGrantsTickInput {
  nowMs: number;
  budgetDeadlineMs: number;
}

export interface PendingAdGrantsTickOutcome {
  executed: number;
}

export interface TickHandlers {
  ensureInitialCountry(): Promise<InitialCountryOutcome>;
  runCityMoveIn(cityId: string): Promise<void>;
  runPrepareCountry(countrySeq: number): Promise<InitialCountryOutcome>;
  runOpenRegionBatch(regionId: string, batchSize: number): Promise<OpenRegionBatchOutcome>;
  runBorderDeadlinesTick?: (input: BorderDeadlinesTickInput) => Promise<BorderDeadlinesTickOutcome>;
  runRegionSettlementsTick?: (
    input: RegionSettlementsTickInput,
  ) => Promise<RegionSettlementsTickOutcome>;
  runNationalAggregationTick?: (
    input: NationalAggregationTickInput,
  ) => Promise<NationalAggregationTickOutcome>;
  runPendingAdGrantsTick?: (input: PendingAdGrantsTickInput) => Promise<PendingAdGrantsTickOutcome>;
  runDailyMaintenance?: (input: DailyMaintenanceInput) => Promise<DailyMaintenanceOutcome>;
  runDailyMaintenanceTrade?: (
    input: DailyMaintenanceTradeInput,
  ) => Promise<DailyMaintenanceTradeOutcome>;
  runCityEnd?: (cityId: string, endReason: string, budgetDeadlineMs?: number) => Promise<boolean>;
  runAccountDelete?: (input: AccountDeleteJobInput) => Promise<AccountDeleteJobOutcome>;
  loadHourlyNotificationWork?: (nowMs: number) => Promise<HourlyNotificationWork>;
}

export interface TickOptions {
  budgetMs?: number;
  openRegionBatchSize?: number;
}

export interface TickResult {
  executedMoveIns: number;
  generatedSlots: number;
  openedRegions: number;
  processedDeadlines: number;
  settledRegions: number;
  aggregatedCountries: number;
  executedAdGrants: number;
  executedDailyMaintenance: number;
  executedCityEnds: number;
  executedAccountDeletes: number;
  sentNotifications: number;
  protectionMailsSent: number;
  elapsedMs: number;
}

export interface OpsServiceDependencies {
  now: () => number;
  jobRepository?: JobQueueRepository;
  switchRepository?: OpsSwitchRepository;
  mailRepository?: MailRepository;
  notifyQuotaRepository?: NotifyQuotaRepository;
  subscribeSender?: WeChatSubscribeSender;
  alertNotifier?: AlertNotifier;
  openidCipher?: OpenidCipher;
  generateId?: IdGenerator;
  getPlayerMailVersion?: (cityId: string | null) => Promise<number>;
  bumpPlayerMailVersion?: (cityId: string | null) => Promise<number>;
  loadDailyHumanCostMetrics?: DailyHumanCostMetricsLoader;
  loadOverdueRegionsForAlert?: OverdueRegionsAlertLoader;
}

export interface OpsService {
  ping(): PingResult;
  getConfigVersion(): number;
  checkConfigVersion(configVersion?: number): void;
  isNewPlayerPaused(): Promise<boolean>;
  isInviteEnabled(): Promise<boolean>;
  isTutorialEnabled(): Promise<boolean>;
  getSyncIntervalSec(): Promise<number>;
  getRateLimitPerMin(): Promise<number>;
  getMaintenanceStatus(): Promise<MaintenanceStatus>;
  getMinClientVersion(): Promise<number | null>;
  getPauseBorderDeadlinesState(): Promise<PauseBorderDeadlinesState>;
  isBorderDeadlinesPaused(): Promise<boolean>;
  isSettlementEnabled(): Promise<boolean>;
  getSettlementCycleSec(): Promise<number>;
  isAdEnabled(): Promise<boolean>;
  getAdMode(): Promise<AdMode>;
  isAdFreeGrantEnabled(): Promise<boolean>;
  getAdFreeGrantLimits(): Promise<Record<LimitedAdPurposeKey, number>>;
  getAdDisabledPurposes(): Promise<AdGrantPurpose[]>;
  getSwitchesSnapshot(): Promise<OpsSwitchesSnapshot>;
  setOpsSwitch(key: OpsSwitchKey, value: unknown): Promise<OpsSetSwitchResult>;
  getAdminStatus(): Promise<OpsGetStatusResult>;
  setBudgetConfig(input: SetBudgetInput): Promise<OpsSetBudgetResult>;
  setFreeEnvConfig(input: SetFreeEnvInput): Promise<OpsSetFreeEnvResult>;
  acknowledgeAlerts(input: {
    alertIds?: readonly string[];
    all?: true;
  }): Promise<OpsAckAlertsResult>;
  retryFailedJob(jobId: string): Promise<OpsRetryJobResult>;
  runManualCostCheck(input?: {
    beijingDate?: string;
    force?: boolean;
  }): Promise<OpsRunCostCheckResult>;
  runDailyCostMonitor(input?: {
    nowMs?: number;
    beijingDate?: string;
    precomputedMetrics?: DailyHumanCostMetrics;
  }): Promise<EvaluateDailyCostResult>;
  invalidateSwitchCache(): void;
  enqueueJob(kind: JobKind, key: string, payload?: Record<string, unknown>): Promise<JobDoc>;
  enqueueCityEndJob(cityId: string, endReason: string): Promise<JobDoc>;
  completePendingCityEndJob?(cityId: string): Promise<void>;
  completePendingAccountDeleteJob?(playerId: string): Promise<void>;
  runTick(options: TickOptions, handlers: TickHandlers): Promise<TickResult>;
  createMail(doc: MailDoc): Promise<CreateMailResult>;
  upsertFriendRequestMail(doc: MailDoc): Promise<MailDoc>;
  resolveMailById(
    mailId: string,
    playerId: string,
    resolvedAt: number,
    expiresAt: number,
    options?: ResolveMailFilterOptions,
  ): Promise<boolean>;
  deleteUnresolvedFriendRequestMailsFrom(requesterPlayerId: string): Promise<number>;
  listMails(player: PlayerDoc, options?: ListMailsOptions): Promise<MailListResult>;
  markMailsRead(player: PlayerDoc, mailIds: readonly string[]): Promise<MailMarkReadResult>;
  deleteMailsByPlayerBatch(
    playerId: string,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  deleteExpiredMailsBatch(
    nowMs: number,
    limit: number,
  ): Promise<{ deleted: number; hasMore: boolean }>;
  deleteNotifyQuotasByPlayer(playerId: string): Promise<number>;
  subscribeNotifications(
    player: PlayerDoc,
    acceptedTemplates: readonly NotifyTemplate[],
    openid?: string,
  ): Promise<NotifySubscribeResult>;
}

interface TickContext {
  jobRepo: JobQueueRepository;
  now: () => number;
  handlers: TickHandlers;
  enqueueJob: OpsService['enqueueJob'];
  alertDeps: OpsAlertsDeps;
  owner: string;
  batchSize: number;
  budgetDeadlineMs: number;
  attemptedIds: Set<string>;
}

interface TickCounters {
  executedMoveIns: number;
  generatedSlots: number;
  openedRegions: number;
  executedCityEnds: number;
  executedAccountDeletes: number;
  executedDailyMaintenance: number;
}

function makeJobId(kind: JobKind, key: string): string {
  if (kind === 'daily_maintenance') return `daily_maint_${key}`;
  return `${kind}_${key}`;
}

function logJobFailure(
  job: JobDoc,
  retries: number,
  state: 'pending' | 'failed',
  err: unknown,
): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'job_failed',
      jobId: job.id,
      kind: job.kind,
      key: job.key,
      retries,
      state,
      message: err instanceof Error ? err.message : String(err),
    }),
  );
}

async function maybeEmitJobFailureAlert(
  alertDeps: OpsAlertsDeps,
  job: JobDoc,
  retries: number,
  state: 'pending' | 'failed',
): Promise<void> {
  if (!alertDeps.switchRepository) return;
  try {
    const config = await readAlertConfig(alertDeps.switchRepository);
    if (state !== 'failed' && retries < config.jobRetryWarnThreshold) return;
    const severity = state === 'failed' ? 'critical' : 'warn';
    const message =
      state === 'failed'
        ? `后台任务 ${job.id}（${job.kind}）重试 ${String(retries)} 次后失败，请排查后执行 ops.retryJob`
        : `后台任务 ${job.id}（${job.kind}）已连续失败重试 ${String(retries)} 次`;
    await upsertAlert(alertDeps, {
      id: `job_failure:${job.id}`,
      kind: 'job_failure',
      severity,
      message,
      metrics: { jobId: job.id, kind: job.kind, key: job.key, retries, state },
    });
  } catch (alertErr) {
    logTickStageError('job_failure_alert', alertErr);
  }
}

async function resolveJobFailureAlertIfRetried(
  alertDeps: OpsAlertsDeps,
  job: JobDoc,
): Promise<void> {
  if (job.retries <= 0 || !alertDeps.switchRepository) return;
  try {
    await resolveAlertById(alertDeps, `job_failure:${job.id}`);
  } catch (alertErr) {
    logTickStageError('job_failure_alert_resolve', alertErr);
  }
}

async function handleJobError(ctx: TickContext, job: JobDoc, error: unknown): Promise<void> {
  const retries = job.retries + 1;
  const state = retries >= MAX_JOB_RETRIES ? 'failed' : 'pending';
  const nowMs = ctx.now();
  const leaseUntil =
    state === 'pending' ? nowMs + JOB_RETRY_BACKOFF_BASE_MS * 2 ** (retries - 1) : 0;
  logJobFailure(job, retries, state, error);
  await ctx.jobRepo.failJob(job.id, ctx.owner, { retries, state, leaseUntil, updatedAt: nowMs });
  await maybeEmitJobFailureAlert(ctx.alertDeps, job, retries, state);
}

function parseCountrySeq(job: JobDoc): number {
  const fromPayload = job.payload.countrySeq;
  if (typeof fromPayload === 'number' && Number.isInteger(fromPayload) && fromPayload > 0) {
    return fromPayload;
  }
  const parsed = Number.parseInt(job.key.replace(/^c_/, ''), 10);
  if (Number.isInteger(parsed) && parsed > 0) return parsed;
  throw new Error(`无效的 prepare_country 任务序号: ${job.key}`);
}

async function runSingleMoveInJob(ctx: TickContext, job: JobDoc): Promise<boolean> {
  try {
    await ctx.handlers.runCityMoveIn(job.key);
    await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
    await resolveJobFailureAlertIfRetried(ctx.alertDeps, job);
    return true;
  } catch (error) {
    await handleJobError(ctx, job, error);
    return false;
  }
}

async function runSinglePrepareCountryJob(ctx: TickContext, job: JobDoc): Promise<void> {
  try {
    const outcome = await ctx.handlers.runPrepareCountry(parseCountrySeq(job));
    if (outcome.needsOpenRegion) {
      await ctx.enqueueJob('open_region', outcome.firstRegionId, {
        regionId: outcome.firstRegionId,
      });
    }
    await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
    await resolveJobFailureAlertIfRetried(ctx.alertDeps, job);
  } catch (error) {
    await handleJobError(ctx, job, error);
  }
}

async function runSingleOpenRegionJob(
  ctx: TickContext,
  job: JobDoc,
): Promise<{ generatedSlots: number; openedRegions: number }> {
  try {
    const outcome = await ctx.handlers.runOpenRegionBatch(job.key, ctx.batchSize);
    if (outcome.completed) {
      await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
      await resolveJobFailureAlertIfRetried(ctx.alertDeps, job);
      return { generatedSlots: outcome.generatedCount, openedRegions: 1 };
    }
    await ctx.jobRepo.rescheduleJob(job.id, ctx.owner, {
      step: job.step + 1,
      payload: { ...job.payload, remainingCount: outcome.remainingCount },
      updatedAt: ctx.now(),
    });
    return { generatedSlots: outcome.generatedCount, openedRegions: 0 };
  } catch (error) {
    await handleJobError(ctx, job, error);
    return { generatedSlots: 0, openedRegions: 0 };
  }
}

async function runSingleCityEndJob(ctx: TickContext, job: JobDoc): Promise<boolean> {
  if (!ctx.handlers.runCityEnd) {
    return false;
  }
  try {
    const endReason =
      typeof job.payload.endReason === 'string' && job.payload.endReason.length > 0
        ? job.payload.endReason
        : 'ended';
    const completed = await ctx.handlers.runCityEnd(job.key, endReason, ctx.budgetDeadlineMs);
    if (completed) {
      await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
      await resolveJobFailureAlertIfRetried(ctx.alertDeps, job);
      return true;
    }
    await ctx.jobRepo.rescheduleJob(job.id, ctx.owner, {
      step: job.step + 1,
      payload: job.payload,
      updatedAt: ctx.now(),
    });
    return false;
  } catch (error) {
    await handleJobError(ctx, job, error);
    return false;
  }
}

function toJobRunnerCtx(ctx: TickContext) {
  return {
    jobRepo: ctx.jobRepo,
    now: ctx.now,
    owner: ctx.owner,
    budgetDeadlineMs: ctx.budgetDeadlineMs,
    onJobError: (job: JobDoc, error: unknown) => handleJobError(ctx, job, error),
    onJobComplete: (job: JobDoc) => resolveJobFailureAlertIfRetried(ctx.alertDeps, job),
  };
}

async function acquireAndRunJobKind(
  ctx: TickContext,
  kind: JobKind,
  leaseUntil: number,
  currentMs: number,
): Promise<JobDoc | null> {
  const job = await ctx.jobRepo.acquireNextJob(
    kind,
    ctx.owner,
    leaseUntil,
    currentMs,
    ctx.attemptedIds,
  );
  if (job) ctx.attemptedIds.add(job.id);
  return job;
}

async function tryRunWorldOrMaintJob(
  ctx: TickContext,
  counters: TickCounters,
  leaseUntil: number,
  currentMs: number,
): Promise<boolean> {
  const countryJob = await acquireAndRunJobKind(ctx, 'prepare_country', leaseUntil, currentMs);
  if (countryJob) {
    await runSinglePrepareCountryJob(ctx, countryJob);
    return true;
  }
  const openJob = await acquireAndRunJobKind(ctx, 'open_region', leaseUntil, currentMs);
  if (openJob) {
    const delta = await runSingleOpenRegionJob(ctx, openJob);
    counters.generatedSlots += delta.generatedSlots;
    counters.openedRegions += delta.openedRegions;
    return true;
  }
  if (!ctx.handlers.runDailyMaintenance && !ctx.handlers.runDailyMaintenanceTrade) return false;
  const maintJob = await acquireAndRunJobKind(ctx, 'daily_maintenance', leaseUntil, currentMs);
  if (!maintJob) return false;
  if (await executeDailyMaintenanceJobStep(toJobRunnerCtx(ctx), maintJob, ctx.handlers)) {
    counters.executedDailyMaintenance += 1;
  }
  return true;
}

async function runNextTickJob(ctx: TickContext, counters: TickCounters): Promise<boolean> {
  const currentMs = ctx.now();
  const leaseUntil = currentMs + DEFAULT_JOB_LEASE_MS;

  if (ctx.handlers.runCityEnd) {
    const endJob = await acquireAndRunJobKind(ctx, 'city_end', leaseUntil, currentMs);
    if (endJob) {
      if (await runSingleCityEndJob(ctx, endJob)) counters.executedCityEnds += 1;
      return true;
    }
  }
  if (ctx.handlers.runAccountDelete) {
    const deleteJob = await acquireAndRunJobKind(ctx, 'account_delete', leaseUntil, currentMs);
    if (deleteJob) {
      if (
        await executeAccountDeleteJobStep(
          toJobRunnerCtx(ctx),
          deleteJob,
          ctx.handlers.runAccountDelete,
        )
      ) {
        counters.executedAccountDeletes += 1;
      }
      return true;
    }
  }
  const moveInJob = await acquireAndRunJobKind(ctx, 'city_move_in', leaseUntil, currentMs);
  if (moveInJob) {
    if (await runSingleMoveInJob(ctx, moveInJob)) counters.executedMoveIns += 1;
    return true;
  }
  return tryRunWorldOrMaintJob(ctx, counters, leaseUntil, currentMs);
}

async function executeTickJobLoop(
  ctx: TickContext,
  startMs: number,
  budgetMs: number,
): Promise<TickCounters> {
  const counters: TickCounters = {
    executedMoveIns: 0,
    generatedSlots: 0,
    openedRegions: 0,
    executedCityEnds: 0,
    executedAccountDeletes: 0,
    executedDailyMaintenance: 0,
  };
  while (ctx.now() - startMs < budgetMs) {
    const progressed = await runNextTickJob(ctx, counters);
    if (!progressed) break;
  }
  return counters;
}

function buildPendingJobDoc(
  kind: JobKind,
  key: string,
  payload: Record<string, unknown>,
  nowMs: number,
): JobDoc {
  return {
    id: makeJobId(kind, key),
    kind,
    key,
    step: 0,
    state: 'pending',
    payload,
    lease_until: 0,
    owner: null,
    retries: 0,
    updated_at: nowMs,
  };
}

async function runBorderDeadlinesStage(params: {
  switchRepository: OpsSwitchRepository | undefined;
  switchCache: Map<string, SwitchCacheEntry>;
  handlers: TickHandlers;
  nowMs: number;
  budgetDeadlineMs: number;
}): Promise<number> {
  if (!params.handlers.runBorderDeadlinesTick) return 0;
  const rawSwitch = params.switchRepository
    ? (await params.switchRepository.getSwitch(PAUSE_BORDER_DEADLINES_KEY))?.value
    : undefined;
  const pauseState = parsePauseBorderDeadlinesSwitch(rawSwitch);
  const resumePausedAt = !pauseState.active ? pauseState.pausedAt : null;
  const resumeDeltaMs = resumePausedAt !== null ? Math.max(0, params.nowMs - resumePausedAt) : 0;
  const outcome = await params.handlers.runBorderDeadlinesTick({
    nowMs: params.nowMs,
    deadlinePaused: pauseState.active,
    resumeDeltaMs,
    resumePausedAt,
    budgetDeadlineMs: params.budgetDeadlineMs,
  });
  if (resumePausedAt !== null && outcome.resumeCompleted && params.switchRepository) {
    const cleared = await params.switchRepository.compareAndSetSwitch(
      PAUSE_BORDER_DEADLINES_KEY,
      (currentValue) => {
        const cur = parsePauseBorderDeadlinesSwitch(currentValue);
        return !cur.active && cur.pausedAt === resumePausedAt;
      },
      { active: false, pausedAt: null },
      params.nowMs,
    );
    if (cleared) {
      params.switchCache.delete(PAUSE_BORDER_DEADLINES_KEY);
    }
  }
  return outcome.processedDeadlines;
}

async function runHourlyNotifyStage(params: {
  notifyDeps: OpsNotifyDeps;
  handlers: TickHandlers;
  now: () => number;
  budgetDeadlineMs: number;
}): Promise<{ sentNotifications: number; protectionMailsSent: number }> {
  if (!params.handlers.loadHourlyNotificationWork || params.now() >= params.budgetDeadlineMs) {
    return { sentNotifications: 0, protectionMailsSent: 0 };
  }
  const outcome = await executeHourlyNotifications(
    params.notifyDeps,
    params.handlers.loadHourlyNotificationWork,
    params.now(),
    params.budgetDeadlineMs,
  );
  return {
    sentNotifications: outcome.sentNotifications,
    protectionMailsSent: outcome.protectionMailsSent,
  };
}

function logTickStageError(stage: string, error: unknown): void {
  console.warn(
    JSON.stringify({
      level: 'warn',
      event: 'tick_stage_failed',
      stage,
      message: error instanceof Error ? error.message : String(error),
    }),
  );
}

async function runRegionSettlementsStage(params: {
  handlers: TickHandlers;
  isSettlementEnabledAt: (nowMs: number) => Promise<boolean>;
  getSettlementCycleSecAt: (nowMs: number) => Promise<number>;
  now: () => number;
  budgetDeadlineMs: number;
}): Promise<number> {
  const currentMs = params.now();
  if (!params.handlers.runRegionSettlementsTick || currentMs >= params.budgetDeadlineMs) {
    return 0;
  }
  try {
    const [settlementEnabled, settlementCycleSec] = await Promise.all([
      params.isSettlementEnabledAt(currentMs),
      params.getSettlementCycleSecAt(currentMs),
    ]);
    if (!settlementEnabled) return 0;
    const outcome = await params.handlers.runRegionSettlementsTick({
      nowMs: currentMs,
      budgetDeadlineMs: params.budgetDeadlineMs,
      settlementEnabled,
      settlementCycleSec,
    });
    return outcome.settledRegions;
  } catch (error) {
    logTickStageError('region_settlements', error);
    return 0;
  }
}

async function runNationalAggregationStage(params: {
  handlers: TickHandlers;
  isSettlementEnabledAt: (nowMs: number) => Promise<boolean>;
  now: () => number;
  budgetDeadlineMs: number;
}): Promise<number> {
  const currentMs = params.now();
  if (!params.handlers.runNationalAggregationTick || currentMs >= params.budgetDeadlineMs) {
    return 0;
  }
  try {
    const settlementEnabled = await params.isSettlementEnabledAt(currentMs);
    if (!settlementEnabled) return 0;
    const outcome = await params.handlers.runNationalAggregationTick({
      nowMs: currentMs,
      budgetDeadlineMs: params.budgetDeadlineMs,
    });
    return outcome.aggregatedCountries;
  } catch (error) {
    logTickStageError('national_aggregation', error);
    return 0;
  }
}

async function runPendingAdGrantsStage(params: {
  handlers: TickHandlers;
  now: () => number;
  budgetDeadlineMs: number;
}): Promise<number> {
  if (!params.handlers.runPendingAdGrantsTick) {
    return 0;
  }
  const currentMs = params.now();
  if (currentMs >= params.budgetDeadlineMs) {
    return 0;
  }
  try {
    const outcome = await params.handlers.runPendingAdGrantsTick({
      nowMs: currentMs,
      budgetDeadlineMs: params.budgetDeadlineMs,
    });
    return outcome.executed;
  } catch (error) {
    logTickStageError('pending_ad_grants', error);
    return 0;
  }
}

async function maybeEnqueueDailyMaintenance(params: {
  handlers: TickHandlers;
  jobRepository: JobQueueRepository | undefined;
  lastEnqueuedDateRef: { value: string | null };
  nowMs: number;
}): Promise<void> {
  if (
    (!params.handlers.runDailyMaintenance && !params.handlers.runDailyMaintenanceTrade) ||
    !params.jobRepository
  ) {
    return;
  }
  try {
    const shifted = new Date(params.nowMs + BEIJING_OFFSET_MS);
    if (shifted.getUTCHours() < DAILY_MAINTENANCE_BEIJING_HOUR) return;
    const { beijingDate } = formatBeijingDateAndHour(params.nowMs);
    if (params.lastEnqueuedDateRef.value === beijingDate) return;
    await params.jobRepository.enqueueJob(
      buildPendingJobDoc('daily_maintenance', beijingDate, { beijingDate }, params.nowMs),
    );
    params.lastEnqueuedDateRef.value = beijingDate;
  } catch (error) {
    logTickStageError('daily_maintenance_enqueue', error);
  }
}

interface RunTickInternalDeps {
  now: () => number;
  jobRepository: JobQueueRepository | undefined;
  switchRepository: OpsSwitchRepository | undefined;
  switchCache: Map<string, SwitchCacheEntry>;
  lastEnqueuedDailyMaintDate: { value: string | null };
  isSettlementEnabledAt: (nowMs: number) => Promise<boolean>;
  getSettlementCycleSecAt: (nowMs: number) => Promise<number>;
  notifyDeps: OpsNotifyDeps;
  adminDeps: OpsAdminDeps;
  generateId: IdGenerator;
  enqueueJob: OpsService['enqueueJob'];
}

async function runSettlementDelayCheckStage(params: {
  adminDeps: OpsAdminDeps;
  now: () => number;
  budgetDeadlineMs: number;
}): Promise<void> {
  const currentMs = params.now();
  if (currentMs >= params.budgetDeadlineMs) return;
  try {
    await runSettlementDelayCheck(params.adminDeps, { nowMs: currentMs });
  } catch (error) {
    logTickStageError('settlement_delay_check', error);
  }
}

async function runTickJobQueueStage(
  deps: RunTickInternalDeps,
  handlers: TickHandlers,
  params: { startMs: number; budgetMs: number; batchSize: number },
): Promise<TickCounters> {
  const init = await handlers.ensureInitialCountry();
  if (init.needsOpenRegion) {
    await deps.enqueueJob('open_region', init.firstRegionId, { regionId: init.firstRegionId });
  }
  if (!deps.jobRepository) {
    return {
      executedMoveIns: 0,
      generatedSlots: 0,
      openedRegions: 0,
      executedCityEnds: 0,
      executedAccountDeletes: 0,
      executedDailyMaintenance: 0,
    };
  }
  return executeTickJobLoop(
    {
      jobRepo: deps.jobRepository,
      now: deps.now,
      handlers,
      enqueueJob: deps.enqueueJob,
      alertDeps: deps.adminDeps,
      owner: deps.generateId(),
      batchSize: params.batchSize,
      budgetDeadlineMs: params.startMs + params.budgetMs,
      attemptedIds: new Set<string>(),
    },
    params.startMs,
    params.budgetMs,
  );
}

async function runTickPreJobStages(
  deps: RunTickInternalDeps,
  handlers: TickHandlers,
  startMs: number,
  budgetDeadlineMs: number,
) {
  const processedDeadlines = await runBorderDeadlinesStage({
    switchRepository: deps.switchRepository,
    switchCache: deps.switchCache,
    handlers,
    nowMs: startMs,
    budgetDeadlineMs,
  });
  const settledRegions = await runRegionSettlementsStage({
    handlers,
    isSettlementEnabledAt: deps.isSettlementEnabledAt,
    getSettlementCycleSecAt: deps.getSettlementCycleSecAt,
    now: deps.now,
    budgetDeadlineMs,
  });
  const aggregatedCountries = await runNationalAggregationStage({
    handlers,
    isSettlementEnabledAt: deps.isSettlementEnabledAt,
    now: deps.now,
    budgetDeadlineMs,
  });
  const executedAdGrants = await runPendingAdGrantsStage({
    handlers,
    now: deps.now,
    budgetDeadlineMs,
  });
  return { processedDeadlines, settledRegions, aggregatedCountries, executedAdGrants };
}

async function runTickWithDeps(
  deps: RunTickInternalDeps,
  options: TickOptions,
  handlers: TickHandlers,
): Promise<TickResult> {
  const startMs = deps.now();
  const budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_TICK_BUDGET_MS);
  const budgetDeadlineMs = startMs + budgetMs;
  const batchSize = Math.max(1, options.openRegionBatchSize ?? DEFAULT_OPEN_REGION_BATCH_SIZE);

  const preJob = await runTickPreJobStages(deps, handlers, startMs, budgetDeadlineMs);
  await maybeEnqueueDailyMaintenance({
    handlers,
    jobRepository: deps.jobRepository,
    lastEnqueuedDateRef: deps.lastEnqueuedDailyMaintDate,
    nowMs: deps.now(),
  });
  const jobCounters = await runTickJobQueueStage(deps, handlers, { startMs, budgetMs, batchSize });
  const notifyCounters = await runHourlyNotifyStage({
    notifyDeps: deps.notifyDeps,
    handlers,
    now: deps.now,
    budgetDeadlineMs,
  });
  await runSettlementDelayCheckStage({
    adminDeps: deps.adminDeps,
    now: deps.now,
    budgetDeadlineMs,
  });

  return {
    ...jobCounters,
    ...preJob,
    ...notifyCounters,
    elapsedMs: deps.now() - startMs,
  };
}

function buildOpsJobMethods(
  jobRepository: JobQueueRepository | undefined,
  now: () => number,
): Pick<
  OpsService,
  | 'enqueueJob'
  | 'enqueueCityEndJob'
  | 'completePendingCityEndJob'
  | 'completePendingAccountDeleteJob'
> {
  const enqueueJob: OpsService['enqueueJob'] = async (kind, key, payload = {}) => {
    const job = buildPendingJobDoc(kind, key, payload, now());
    return jobRepository ? jobRepository.enqueueJob(job) : job;
  };
  return {
    enqueueJob,
    enqueueCityEndJob: (cityId, endReason) => enqueueJob('city_end', cityId, { cityId, endReason }),
    completePendingCityEndJob: async (cityId) => {
      if (jobRepository?.completePendingJob) {
        await jobRepository.completePendingJob(makeJobId('city_end', cityId), now());
      }
    },
    completePendingAccountDeleteJob: async (playerId) => {
      if (jobRepository?.completePendingJob) {
        await jobRepository.completePendingJob(makeJobId('account_delete', playerId), now());
      }
    },
  };
}

function buildOpsMailAndQuotaMethods(
  deps: OpsServiceDependencies,
  mailDeps: {
    mailRepository: MailRepository | undefined;
    now: () => number;
    getPlayerMailVersion: (cityId: string | null) => Promise<number>;
    bumpPlayerMailVersion: (cityId: string | null) => Promise<number>;
  },
  notifyDeps: OpsNotifyDeps,
): Pick<
  OpsService,
  | 'createMail'
  | 'upsertFriendRequestMail'
  | 'resolveMailById'
  | 'deleteUnresolvedFriendRequestMailsFrom'
  | 'listMails'
  | 'markMailsRead'
  | 'deleteMailsByPlayerBatch'
  | 'deleteExpiredMailsBatch'
  | 'deleteNotifyQuotasByPlayer'
  | 'subscribeNotifications'
> {
  const { mailRepository, notifyQuotaRepository } = deps;
  return {
    createMail: (doc) => executeCreateMail(mailRepository, doc),
    upsertFriendRequestMail: (doc) => {
      if (!mailRepository) throw new Error('mailRepository 未配置');
      return mailRepository.upsertFriendRequestMail(doc);
    },
    resolveMailById: (mailId, playerId, resolvedAt, expiresAt, options) =>
      mailRepository
        ? mailRepository.resolveMailById(mailId, playerId, resolvedAt, expiresAt, options)
        : Promise.resolve(false),
    deleteUnresolvedFriendRequestMailsFrom: (requesterPlayerId) =>
      mailRepository
        ? mailRepository.deleteUnresolvedFriendRequestMailsFrom(requesterPlayerId)
        : Promise.resolve(0),
    listMails: (player, options) => executeListMails(mailDeps, player, options),
    markMailsRead: (player, mailIds) => executeMarkMailsRead(mailDeps, player, mailIds),
    deleteMailsByPlayerBatch: (playerId, limit) =>
      mailRepository
        ? mailRepository.deleteMailsByPlayerBatch(playerId, limit)
        : Promise.resolve({ deleted: 0, hasMore: false }),
    deleteExpiredMailsBatch: (nowMs, limit) =>
      mailRepository
        ? mailRepository.deleteExpiredMailsBatch(nowMs, limit)
        : Promise.resolve({ deleted: 0, hasMore: false }),
    deleteNotifyQuotasByPlayer: (playerId) =>
      notifyQuotaRepository ? notifyQuotaRepository.deleteByPlayer(playerId) : Promise.resolve(0),
    subscribeNotifications: (player, acceptedTemplates, openid) =>
      executeSubscribeNotifications(notifyDeps, player, acceptedTemplates, openid),
  };
}

function buildOpsAdminMethods(
  adminDeps: OpsAdminDeps,
): Pick<
  OpsService,
  | 'getAdminStatus'
  | 'setBudgetConfig'
  | 'setFreeEnvConfig'
  | 'acknowledgeAlerts'
  | 'retryFailedJob'
  | 'runManualCostCheck'
  | 'runDailyCostMonitor'
> {
  return {
    getAdminStatus: () => executeGetAdminStatus(adminDeps),
    setBudgetConfig: (input) => executeSetBudgetConfig(adminDeps, input),
    setFreeEnvConfig: (input) => executeSetFreeEnvConfig(adminDeps, input),
    acknowledgeAlerts: (input) => acknowledgeAlerts(adminDeps, input),
    retryFailedJob: (jobId) => executeRetryFailedJob(adminDeps, jobId),
    runManualCostCheck: (input) => executeRunManualCostCheck(adminDeps, input),
    runDailyCostMonitor: (input) => evaluateDailyCostAndFreeEnv(adminDeps, input),
  };
}

function buildAdminDeps(
  deps: OpsServiceDependencies,
  switchReaders: ReturnType<typeof buildSwitchReaders>,
): OpsAdminDeps {
  return {
    switchRepository: deps.switchRepository,
    alertNotifier: deps.alertNotifier,
    now: deps.now,
    jobRepository: deps.jobRepository,
    getSyncIntervalSec: switchReaders.getSyncIntervalSec,
    getSettlementCycleSec: switchReaders.getSettlementCycleSec,
    isSettlementEnabledAt: switchReaders.isSettlementEnabledAt,
    getSettlementCycleSecAt: switchReaders.getSettlementCycleSecAt,
    getSwitchesSnapshot: switchReaders.getSwitchesSnapshot,
    setOpsSwitch: switchReaders.setOpsSwitch,
    loadDailyHumanCostMetrics: deps.loadDailyHumanCostMetrics,
    loadOverdueRegionsForAlert: deps.loadOverdueRegionsForAlert,
    lastSettlementCheckInstanceRef: { value: null },
  };
}

/** 运营模块服务：时间探测、配置版本校验、带 60 秒实例缓存的开关与定时任务接力。 */
export function createOpsService(deps: OpsServiceDependencies): OpsService {
  const { now, jobRepository, switchRepository, mailRepository } = deps;
  const generateId: IdGenerator = deps.generateId ?? (() => `tick-${String(now())}`);
  const switchCache = new Map<string, SwitchCacheEntry>();
  const lastEnqueuedDailyMaintDate = { value: null as string | null };
  const switchReaders = buildSwitchReaders(switchRepository, switchCache, now);
  const mailDeps = {
    mailRepository,
    now,
    getPlayerMailVersion: deps.getPlayerMailVersion ?? (() => Promise.resolve(0)),
    bumpPlayerMailVersion: deps.bumpPlayerMailVersion ?? (() => Promise.resolve(0)),
  };
  const notifyDeps: OpsNotifyDeps = {
    quotaRepository: deps.notifyQuotaRepository,
    subscribeSender: deps.subscribeSender,
    openidCipher: deps.openidCipher,
    switchRepository,
    mailRepository,
    bumpPlayerMailVersion: mailDeps.bumpPlayerMailVersion,
    now,
  };
  const adminDeps = buildAdminDeps(deps, switchReaders);
  const jobMethods = buildOpsJobMethods(jobRepository, now);
  const tickDeps: RunTickInternalDeps = {
    now,
    jobRepository,
    switchRepository,
    switchCache,
    lastEnqueuedDailyMaintDate,
    isSettlementEnabledAt: switchReaders.isSettlementEnabledAt,
    getSettlementCycleSecAt: switchReaders.getSettlementCycleSecAt,
    notifyDeps,
    adminDeps,
    generateId,
    enqueueJob: jobMethods.enqueueJob,
  };

  return {
    ping: () => ({ serverTime: now() }),
    getConfigVersion: () => CONFIG_VERSION,
    checkConfigVersion(configVersion) {
      if (configVersion !== undefined && configVersion < CONFIG_VERSION - 1) {
        throw new AppError('CONFIG_OUTDATED', '配置版本过旧，请重启更新');
      }
    },
    ...switchReaders,
    ...buildOpsAdminMethods(adminDeps),
    ...jobMethods,
    runTick: (options, handlers) => runTickWithDeps(tickDeps, options, handlers),
    ...buildOpsMailAndQuotaMethods(deps, mailDeps, notifyDeps),
  };
}
