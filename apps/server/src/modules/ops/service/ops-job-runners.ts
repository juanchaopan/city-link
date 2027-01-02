import type { JobDoc, JobQueueRepository } from '../repository/ops-repository';

/** 账号注销分段任务的 5 个可重入阶段。 */
export type AccountDeletePhase =
  'city_end' | 'cities' | 'social_and_logs' | 'anonymize' | 'delete_player';

export interface AccountDeleteCursor {
  phase: AccountDeletePhase;
}

export interface AccountDeleteJobInput {
  playerId: string;
  nowMs: number;
  budgetDeadlineMs: number;
  cursor?: AccountDeleteCursor;
}

export interface AccountDeleteJobOutcome {
  completed: boolean;
  nextCursor?: AccountDeleteCursor;
}

/** 每日维护全流程阶段。 */
export type DailyMaintenancePhase =
  | 'inactive_cities'
  | 'expired_history'
  | 'expired_records'
  | 'foreign_market'
  | 'cleanup'
  | 'reconcile'
  | 'cost_monitor';

export type DailyMaintenanceSubStage =
  | 'mail'
  | 'slot_offer'
  | 'invitation'
  | 'slot_hold'
  | 'credit'
  | 'slots'
  | 'players'
  | 'border_pairs';

export type DailyCostMonitorStage = 'online_humans' | 'active_cities' | 'sync_audits' | 'evaluate';

export interface DailyCostMonitorCursor {
  beijingDate: string;
  stage: DailyCostMonitorStage;
  afterId?: string;
  humanDau: number;
  humanActiveCities: number;
  humanSyncCount: number;
  activeRegionIds: string[];
}

export interface DailyMaintenanceCursor {
  phase: DailyMaintenancePhase;
  afterId?: string;
  countrySeqAfter?: number;
  subStage?: DailyMaintenanceSubStage;
  costMonitor?: DailyCostMonitorCursor;
}

export interface DailyMaintenanceInput {
  nowMs: number;
  budgetDeadlineMs: number;
  cursor?: DailyMaintenanceCursor;
}

export interface DailyMaintenanceOutcome {
  completed: boolean;
  nextCursor?: DailyMaintenanceCursor;
}

export interface DailyMaintenanceTradeCursor {
  phase: 'foreign_market' | 'cleanup';
  countrySeqAfter?: number;
}

export interface DailyMaintenanceTradeInput {
  nowMs: number;
  budgetDeadlineMs: number;
  cursor?: DailyMaintenanceTradeCursor;
}

export interface DailyMaintenanceTradeOutcome {
  completed: boolean;
  updatedCountries: number;
  deletedRegionResults: number;
  nextCursor?: DailyMaintenanceTradeCursor;
}

const VALID_ACCOUNT_DELETE_PHASES = new Set<string>([
  'city_end',
  'cities',
  'social_and_logs',
  'anonymize',
  'delete_player',
]);

const VALID_DAILY_MAINT_PHASES = new Set<string>([
  'inactive_cities',
  'expired_history',
  'expired_records',
  'foreign_market',
  'cleanup',
  'reconcile',
  'cost_monitor',
]);

const VALID_DAILY_MAINT_SUBSTAGES = new Set<string>([
  'mail',
  'slot_offer',
  'invitation',
  'slot_hold',
  'credit',
  'slots',
  'players',
  'border_pairs',
]);

const VALID_COST_MONITOR_STAGES = new Set<string>([
  'online_humans',
  'active_cities',
  'sync_audits',
  'evaluate',
]);

export function parseAccountDeleteCursor(raw: unknown): AccountDeleteCursor | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const phase = (raw as Record<string, unknown>).phase;
  if (typeof phase !== 'string' || !VALID_ACCOUNT_DELETE_PHASES.has(phase)) return undefined;
  return { phase: phase as AccountDeletePhase };
}

export function parseDailyMaintenanceTradeCursor(
  raw: unknown,
): DailyMaintenanceTradeCursor | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  if (record.phase !== 'foreign_market' && record.phase !== 'cleanup') return undefined;
  const seq = record.countrySeqAfter;
  if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 0) {
    return { phase: record.phase, countrySeqAfter: seq };
  }
  return { phase: record.phase };
}

function readOptionalNonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

function readOptionalNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function isValidBeijingDateString(value: string | undefined): value is string {
  return value !== undefined && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

function parseUniqueStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0) seen.add(item);
  }
  return Array.from(seen);
}

function parseCostMonitorCounts(
  record: Record<string, unknown>,
): { humanDau: number; humanActiveCities: number; humanSyncCount: number } | undefined {
  const humanDau = readOptionalNonNegInt(record.humanDau);
  const humanActiveCities = readOptionalNonNegInt(record.humanActiveCities);
  const humanSyncCount = readOptionalNonNegInt(record.humanSyncCount);
  if (humanDau === undefined || humanActiveCities === undefined || humanSyncCount === undefined) {
    return undefined;
  }
  return { humanDau, humanActiveCities, humanSyncCount };
}

function parseDailyCostMonitorCursor(raw: unknown): DailyCostMonitorCursor | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const beijingDate = readOptionalNonEmptyString(record.beijingDate);
  const stage = readOptionalNonEmptyString(record.stage);
  if (!isValidBeijingDateString(beijingDate) || !stage || !VALID_COST_MONITOR_STAGES.has(stage)) {
    return undefined;
  }
  const counts = parseCostMonitorCounts(record);
  const activeRegionIds = parseUniqueStringArray(record.activeRegionIds);
  if (!counts || !activeRegionIds) return undefined;
  const afterId = readOptionalNonEmptyString(record.afterId);
  return {
    beijingDate,
    stage: stage as DailyCostMonitorStage,
    ...(afterId ? { afterId } : {}),
    ...counts,
    activeRegionIds,
  };
}

export function parseDailyMaintenanceCursor(raw: unknown): DailyMaintenanceCursor | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const record = raw as Record<string, unknown>;
  const phase = readOptionalNonEmptyString(record.phase);
  if (!phase || !VALID_DAILY_MAINT_PHASES.has(phase)) return undefined;

  const cursor: DailyMaintenanceCursor = { phase: phase as DailyMaintenancePhase };
  const afterId = readOptionalNonEmptyString(record.afterId);
  const seq = readOptionalNonNegInt(record.countrySeqAfter);
  const subStage = readOptionalNonEmptyString(record.subStage);
  const costMonitor = parseDailyCostMonitorCursor(record.costMonitor);
  if (afterId) cursor.afterId = afterId;
  if (seq !== undefined) cursor.countrySeqAfter = seq;
  if (subStage && VALID_DAILY_MAINT_SUBSTAGES.has(subStage)) {
    cursor.subStage = subStage as DailyMaintenanceSubStage;
  }
  if (costMonitor) cursor.costMonitor = costMonitor;
  return cursor;
}

export interface JobRunnerContext {
  jobRepo: JobQueueRepository;
  now: () => number;
  owner: string;
  budgetDeadlineMs: number;
  onJobError: (job: JobDoc, error: unknown) => Promise<void>;
  onJobComplete?: (job: JobDoc) => Promise<void>;
}

/** 运行单次 `account_delete` 分段任务；未完时持久化阶段游标交由下次 tick 续跑。 */
export async function executeAccountDeleteJobStep(
  ctx: JobRunnerContext,
  job: JobDoc,
  runAccountDelete: (input: AccountDeleteJobInput) => Promise<AccountDeleteJobOutcome>,
): Promise<boolean> {
  try {
    const playerId =
      typeof job.payload.playerId === 'string' && job.payload.playerId.length > 0
        ? job.payload.playerId
        : job.key;
    const cursor = parseAccountDeleteCursor(job.payload.cursor);
    const outcome = await runAccountDelete({
      playerId,
      nowMs: ctx.now(),
      budgetDeadlineMs: ctx.budgetDeadlineMs,
      ...(cursor ? { cursor } : {}),
    });
    if (outcome.completed) {
      await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
      if (ctx.onJobComplete) await ctx.onJobComplete(job);
      return true;
    }
    await ctx.jobRepo.rescheduleJob(job.id, ctx.owner, {
      step: job.step + 1,
      payload: {
        ...job.payload,
        playerId,
        ...(outcome.nextCursor ? { cursor: outcome.nextCursor } : {}),
      },
      updatedAt: ctx.now(),
    });
    return false;
  } catch (error) {
    await ctx.onJobError(job, error);
    return false;
  }
}

/** 运行单次 `daily_maintenance` 分段任务（优先走全阶段处理器，兼容仅注入贸易维护的单测）。 */
export async function executeDailyMaintenanceJobStep(
  ctx: JobRunnerContext,
  job: JobDoc,
  handlers: {
    runDailyMaintenance?: (input: DailyMaintenanceInput) => Promise<DailyMaintenanceOutcome>;
    runDailyMaintenanceTrade?: (
      input: DailyMaintenanceTradeInput,
    ) => Promise<DailyMaintenanceTradeOutcome>;
  },
): Promise<boolean> {
  try {
    let completed = false;
    let nextCursor: unknown;
    if (handlers.runDailyMaintenance) {
      const cursor = parseDailyMaintenanceCursor(job.payload.cursor);
      const outcome = await handlers.runDailyMaintenance({
        nowMs: ctx.now(),
        budgetDeadlineMs: ctx.budgetDeadlineMs,
        ...(cursor ? { cursor } : {}),
      });
      completed = outcome.completed;
      nextCursor = outcome.nextCursor;
    } else if (handlers.runDailyMaintenanceTrade) {
      const cursor = parseDailyMaintenanceTradeCursor(job.payload.cursor);
      const outcome = await handlers.runDailyMaintenanceTrade({
        nowMs: ctx.now(),
        budgetDeadlineMs: ctx.budgetDeadlineMs,
        ...(cursor ? { cursor } : {}),
      });
      completed = outcome.completed;
      nextCursor = outcome.nextCursor;
    } else {
      return false;
    }

    if (completed) {
      await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
      if (ctx.onJobComplete) await ctx.onJobComplete(job);
      return true;
    }
    await ctx.jobRepo.rescheduleJob(job.id, ctx.owner, {
      step: job.step + 1,
      payload: {
        ...job.payload,
        ...(nextCursor !== undefined ? { cursor: nextCursor } : {}),
      },
      updatedAt: ctx.now(),
    });
    return false;
  } catch (error) {
    await ctx.onJobError(job, error);
    return false;
  }
}
