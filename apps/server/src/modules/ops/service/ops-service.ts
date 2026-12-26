import type {
  MailListResult,
  MailMarkReadResult,
  MaintenanceStatus,
  PingResult,
} from '@city-link/protocol';
import { BALANCE_CONFIG_V1, CONFIG_VERSION } from '@city-link/sim';
import type { PlayerDoc } from '../../identity';
import { AppError, type IdGenerator } from '../../shared';
import type {
  CreateMailResult,
  JobDoc,
  JobKind,
  JobQueueRepository,
  MailDoc,
  MailRepository,
  OpsSwitchRepository,
} from '../repository/ops-repository';
import {
  executeCreateMail,
  executeListMails,
  executeMarkMailsRead,
  type ListMailsOptions,
} from './ops-mail';

const SWITCH_CACHE_TTL_MS = 60_000;
const DEFAULT_TICK_BUDGET_MS = 1_800;
const DEFAULT_OPEN_REGION_BATCH_SIZE = 1;
const DEFAULT_JOB_LEASE_MS = 30_000;
const JOB_RETRY_BACKOFF_BASE_MS = 60_000;
const MAX_JOB_RETRIES = 5;
const NEW_PLAYER_PAUSED_KEY = 'new_player_paused';
const SYNC_INTERVAL_SEC_KEY = 'sync_interval_sec';
const RATE_LIMIT_PER_MIN_KEY = 'rate_limit_per_min';
const MAINTENANCE_KEY = 'maintenance';
const DEFAULT_SYNC_INTERVAL_SEC = BALANCE_CONFIG_V1.time.syncIntervalSec;
const MIN_SYNC_INTERVAL_SEC = 15;
const MAX_SYNC_INTERVAL_SEC = 3_600;
const DEFAULT_RATE_LIMIT_PER_MIN = 60;
const MIN_RATE_LIMIT_PER_MIN = 10;
const MAX_RATE_LIMIT_PER_MIN = 6_000;

export interface OpenRegionBatchOutcome {
  completed: boolean;
  generatedCount: number;
  remainingCount: number;
}

export interface InitialCountryOutcome {
  firstRegionId: string;
  needsOpenRegion: boolean;
}

export interface TickHandlers {
  ensureInitialCountry(): Promise<InitialCountryOutcome>;
  runCityMoveIn(cityId: string): Promise<void>;
  runPrepareCountry(countrySeq: number): Promise<InitialCountryOutcome>;
  runOpenRegionBatch(regionId: string, batchSize: number): Promise<OpenRegionBatchOutcome>;
}

export interface TickOptions {
  budgetMs?: number;
  openRegionBatchSize?: number;
}

export interface TickResult {
  executedMoveIns: number;
  generatedSlots: number;
  openedRegions: number;
  elapsedMs: number;
}

export interface OpsServiceDependencies {
  now: () => number;
  jobRepository?: JobQueueRepository;
  switchRepository?: OpsSwitchRepository;
  mailRepository?: MailRepository;
  generateId?: IdGenerator;
  getPlayerMailVersion?: (cityId: string | null) => Promise<number>;
  bumpPlayerMailVersion?: (cityId: string | null) => Promise<number>;
}

export interface OpsService {
  ping(): PingResult;
  getConfigVersion(): number;
  checkConfigVersion(configVersion?: number): void;
  isNewPlayerPaused(): Promise<boolean>;
  getSyncIntervalSec(): Promise<number>;
  getRateLimitPerMin(): Promise<number>;
  getMaintenanceStatus(): Promise<MaintenanceStatus>;
  invalidateSwitchCache(): void;
  enqueueJob(kind: JobKind, key: string, payload?: Record<string, unknown>): Promise<JobDoc>;
  enqueueCityEndJob(cityId: string, endReason: string): Promise<JobDoc>;
  runTick(options: TickOptions, handlers: TickHandlers): Promise<TickResult>;
  createMail(doc: MailDoc): Promise<CreateMailResult>;
  listMails(player: PlayerDoc, options?: ListMailsOptions): Promise<MailListResult>;
  markMailsRead(player: PlayerDoc, mailIds: readonly string[]): Promise<MailMarkReadResult>;
}

interface SwitchCacheEntry {
  value: unknown;
  expiresAt: number;
}

interface TickContext {
  jobRepo: JobQueueRepository;
  now: () => number;
  handlers: TickHandlers;
  enqueueJob: OpsService['enqueueJob'];
  owner: string;
  batchSize: number;
  attemptedIds: Set<string>;
}

interface TickCounters {
  executedMoveIns: number;
  generatedSlots: number;
  openedRegions: number;
}

function makeJobId(kind: JobKind, key: string): string {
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

async function handleJobError(ctx: TickContext, job: JobDoc, error: unknown): Promise<void> {
  const retries = job.retries + 1;
  const state = retries >= MAX_JOB_RETRIES ? 'failed' : 'pending';
  const nowMs = ctx.now();
  const leaseUntil =
    state === 'pending' ? nowMs + JOB_RETRY_BACKOFF_BASE_MS * 2 ** (retries - 1) : 0;
  logJobFailure(job, retries, state, error);
  await ctx.jobRepo.failJob(job.id, ctx.owner, { retries, state, leaseUntil, updatedAt: nowMs });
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

async function runNextTickJob(ctx: TickContext, counters: TickCounters): Promise<boolean> {
  const currentMs = ctx.now();
  const leaseUntil = currentMs + DEFAULT_JOB_LEASE_MS;

  const moveInJob = await ctx.jobRepo.acquireNextJob(
    'city_move_in',
    ctx.owner,
    leaseUntil,
    currentMs,
    ctx.attemptedIds,
  );
  if (moveInJob) {
    ctx.attemptedIds.add(moveInJob.id);
    if (await runSingleMoveInJob(ctx, moveInJob)) counters.executedMoveIns += 1;
    return true;
  }

  const countryJob = await ctx.jobRepo.acquireNextJob(
    'prepare_country',
    ctx.owner,
    leaseUntil,
    currentMs,
    ctx.attemptedIds,
  );
  if (countryJob) {
    ctx.attemptedIds.add(countryJob.id);
    await runSinglePrepareCountryJob(ctx, countryJob);
    return true;
  }

  const openJob = await ctx.jobRepo.acquireNextJob(
    'open_region',
    ctx.owner,
    leaseUntil,
    currentMs,
    ctx.attemptedIds,
  );
  if (!openJob) return false;

  ctx.attemptedIds.add(openJob.id);
  const delta = await runSingleOpenRegionJob(ctx, openJob);
  counters.generatedSlots += delta.generatedSlots;
  counters.openedRegions += delta.openedRegions;
  return true;
}

async function executeTickLoop(
  ctx: TickContext,
  startMs: number,
  budgetMs: number,
): Promise<TickResult> {
  const counters: TickCounters = { executedMoveIns: 0, generatedSlots: 0, openedRegions: 0 };
  while (ctx.now() - startMs < budgetMs) {
    const progressed = await runNextTickJob(ctx, counters);
    if (!progressed) break;
  }
  return { ...counters, elapsedMs: ctx.now() - startMs };
}

async function readCachedSwitch(
  repo: OpsSwitchRepository | undefined,
  cache: Map<string, SwitchCacheEntry>,
  key: string,
  nowMs: number,
): Promise<unknown> {
  if (!repo) return undefined;
  const cached = cache.get(key);
  if (cached && cached.expiresAt > nowMs) return cached.value;
  const doc = await repo.getSwitch(key);
  const value = doc?.value;
  cache.set(key, { value, expiresAt: nowMs + SWITCH_CACHE_TTL_MS });
  return value;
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

async function runTickWithDeps(
  deps: {
    now: () => number;
    jobRepository: JobQueueRepository | undefined;
    generateId: IdGenerator;
    enqueueJob: OpsService['enqueueJob'];
  },
  options: TickOptions,
  handlers: TickHandlers,
): Promise<TickResult> {
  const startMs = deps.now();
  const budgetMs = Math.max(1, options.budgetMs ?? DEFAULT_TICK_BUDGET_MS);
  const batchSize = Math.max(1, options.openRegionBatchSize ?? DEFAULT_OPEN_REGION_BATCH_SIZE);
  const init = await handlers.ensureInitialCountry();
  if (init.needsOpenRegion) {
    await deps.enqueueJob('open_region', init.firstRegionId, { regionId: init.firstRegionId });
  }
  if (!deps.jobRepository) {
    return {
      executedMoveIns: 0,
      generatedSlots: 0,
      openedRegions: 0,
      elapsedMs: deps.now() - startMs,
    };
  }
  return executeTickLoop(
    {
      jobRepo: deps.jobRepository,
      now: deps.now,
      handlers,
      enqueueJob: deps.enqueueJob,
      owner: deps.generateId(),
      batchSize,
      attemptedIds: new Set<string>(),
    },
    startMs,
    budgetMs,
  );
}

function parseClampedPositiveInt(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const intVal = Math.trunc(value);
  if (intVal <= 0) return fallback;
  return Math.max(min, Math.min(max, intVal));
}

function parseMaintenanceSwitch(value: unknown): MaintenanceStatus {
  if (typeof value === 'boolean') {
    return { active: value };
  }
  if (typeof value === 'object' && value !== null) {
    const record = value as Record<string, unknown>;
    const active = Boolean(record.active);
    const until = typeof record.until === 'string' ? record.until.trim() : '';
    if (until.length > 0) {
      return { active, until };
    }
    return { active };
  }
  return { active: false };
}

async function readClampedIntSwitch(
  repo: OpsSwitchRepository | undefined,
  cache: Map<string, SwitchCacheEntry>,
  params: { key: string; fallback: number; min: number; max: number; nowMs: number },
): Promise<number> {
  const raw = await readCachedSwitch(repo, cache, params.key, params.nowMs);
  return parseClampedPositiveInt(raw, params.fallback, params.min, params.max);
}

/** 运营模块服务：时间探测、配置版本校验、带 60 秒实例缓存的开关与定时任务接力。 */
export function createOpsService(deps: OpsServiceDependencies): OpsService {
  const { now, jobRepository, switchRepository, mailRepository } = deps;
  const generateId: IdGenerator = deps.generateId ?? (() => `tick-${String(now())}`);
  const switchCache = new Map<string, SwitchCacheEntry>();
  const mailDeps = {
    mailRepository,
    now,
    getPlayerMailVersion: deps.getPlayerMailVersion ?? (() => Promise.resolve(0)),
    bumpPlayerMailVersion: deps.bumpPlayerMailVersion ?? (() => Promise.resolve(0)),
  };

  const enqueueJob: OpsService['enqueueJob'] = async (kind, key, payload = {}) => {
    const job = buildPendingJobDoc(kind, key, payload, now());
    return jobRepository ? jobRepository.enqueueJob(job) : job;
  };

  return {
    ping: () => ({ serverTime: now() }),
    getConfigVersion: () => CONFIG_VERSION,
    checkConfigVersion(configVersion) {
      if (configVersion !== undefined && configVersion < CONFIG_VERSION - 1) {
        throw new AppError('CONFIG_OUTDATED', '配置版本过旧，请重启更新');
      }
    },
    isNewPlayerPaused: async () =>
      Boolean(await readCachedSwitch(switchRepository, switchCache, NEW_PLAYER_PAUSED_KEY, now())),
    getSyncIntervalSec: () =>
      readClampedIntSwitch(switchRepository, switchCache, {
        key: SYNC_INTERVAL_SEC_KEY,
        fallback: DEFAULT_SYNC_INTERVAL_SEC,
        min: MIN_SYNC_INTERVAL_SEC,
        max: MAX_SYNC_INTERVAL_SEC,
        nowMs: now(),
      }),
    getRateLimitPerMin: () =>
      readClampedIntSwitch(switchRepository, switchCache, {
        key: RATE_LIMIT_PER_MIN_KEY,
        fallback: DEFAULT_RATE_LIMIT_PER_MIN,
        min: MIN_RATE_LIMIT_PER_MIN,
        max: MAX_RATE_LIMIT_PER_MIN,
        nowMs: now(),
      }),
    getMaintenanceStatus: async () =>
      parseMaintenanceSwitch(
        await readCachedSwitch(switchRepository, switchCache, MAINTENANCE_KEY, now()),
      ),
    invalidateSwitchCache: () => {
      switchCache.clear();
    },
    enqueueJob,
    enqueueCityEndJob: (cityId, endReason) => enqueueJob('city_end', cityId, { cityId, endReason }),
    runTick: (options, handlers) =>
      runTickWithDeps({ now, jobRepository, generateId, enqueueJob }, options, handlers),
    createMail: (doc) => executeCreateMail(mailRepository, doc),
    listMails: (player, options) => executeListMails(mailDeps, player, options),
    markMailsRead: (player, mailIds) => executeMarkMailsRead(mailDeps, player, mailIds),
  };
}
