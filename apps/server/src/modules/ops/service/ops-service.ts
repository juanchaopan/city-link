import type { PingResult } from '@city-link/protocol';
import { CONFIG_VERSION } from '@city-link/sim';
import { AppError, type IdGenerator } from '../../shared';
import type {
  JobDoc,
  JobKind,
  JobQueueRepository,
  OpsSwitchRepository,
} from '../repository/ops-repository';

const SWITCH_CACHE_TTL_MS = 60_000;
const DEFAULT_TICK_BUDGET_MS = 1_800;
const DEFAULT_OPEN_REGION_BATCH_SIZE = 1;
const DEFAULT_JOB_LEASE_MS = 30_000;
const MAX_JOB_RETRIES = 5;
const NEW_PLAYER_PAUSED_KEY = 'new_player_paused';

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
  generateId?: IdGenerator;
}

export interface OpsService {
  ping(): PingResult;
  getConfigVersion(): number;
  checkConfigVersion(configVersion?: number): void;
  isNewPlayerPaused(): Promise<boolean>;
  invalidateSwitchCache(): void;
  enqueueJob(kind: JobKind, key: string, payload?: Record<string, unknown>): Promise<JobDoc>;
  runTick(options: TickOptions, handlers: TickHandlers): Promise<TickResult>;
}

interface SwitchCacheEntry {
  value: unknown;
  expiresAt: number;
}

interface TickContext {
  jobRepo: JobQueueRepository;
  now: () => number;
  handlers: TickHandlers;
  owner: string;
  batchSize: number;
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

async function handleJobError(
  jobRepo: JobQueueRepository,
  job: JobDoc,
  owner: string,
  now: () => number,
  error: unknown,
): Promise<void> {
  const retries = job.retries + 1;
  const state = retries >= MAX_JOB_RETRIES ? 'failed' : 'pending';
  logJobFailure(job, retries, state, error);
  await jobRepo.failJob(job.id, owner, { retries, state, updatedAt: now() });
}

async function runSingleMoveInJob(ctx: TickContext, job: JobDoc): Promise<boolean> {
  try {
    await ctx.handlers.runCityMoveIn(job.key);
    await ctx.jobRepo.completeJob(job.id, ctx.owner, ctx.now());
    return true;
  } catch (error) {
    await handleJobError(ctx.jobRepo, job, ctx.owner, ctx.now, error);
    return false;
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
    await handleJobError(ctx.jobRepo, job, ctx.owner, ctx.now, error);
    return { generatedSlots: 0, openedRegions: 0 };
  }
}

async function executeTickLoop(
  ctx: TickContext,
  startMs: number,
  budgetMs: number,
): Promise<TickResult> {
  let executedMoveIns = 0;
  let generatedSlots = 0;
  let openedRegions = 0;

  while (ctx.now() - startMs < budgetMs) {
    const currentMs = ctx.now();
    const leaseUntil = currentMs + DEFAULT_JOB_LEASE_MS;
    const moveInJob = await ctx.jobRepo.acquireNextJob(
      'city_move_in',
      ctx.owner,
      leaseUntil,
      currentMs,
    );
    if (moveInJob) {
      if (await runSingleMoveInJob(ctx, moveInJob)) executedMoveIns += 1;
      continue;
    }

    const openJob = await ctx.jobRepo.acquireNextJob(
      'open_region',
      ctx.owner,
      leaseUntil,
      currentMs,
    );
    if (!openJob) break;

    const delta = await runSingleOpenRegionJob(ctx, openJob);
    generatedSlots += delta.generatedSlots;
    openedRegions += delta.openedRegions;
  }

  return { executedMoveIns, generatedSlots, openedRegions, elapsedMs: ctx.now() - startMs };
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
      owner: deps.generateId(),
      batchSize,
    },
    startMs,
    budgetMs,
  );
}

/** 运营模块服务：时间探测、配置版本校验、带 60 秒实例缓存的开关与定时任务接力。 */
export function createOpsService(depsOrNow: OpsServiceDependencies | (() => number)): OpsService {
  const deps: OpsServiceDependencies =
    typeof depsOrNow === 'function' ? { now: depsOrNow } : depsOrNow;
  const { now, jobRepository, switchRepository } = deps;
  const generateId: IdGenerator = deps.generateId ?? (() => `tick-${String(now())}`);
  const switchCache = new Map<string, SwitchCacheEntry>();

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
    async isNewPlayerPaused() {
      return Boolean(
        await readCachedSwitch(switchRepository, switchCache, NEW_PLAYER_PAUSED_KEY, now()),
      );
    },
    invalidateSwitchCache() {
      switchCache.clear();
    },
    enqueueJob,
    runTick: (options, handlers) =>
      runTickWithDeps({ now, jobRepository, generateId, enqueueJob }, options, handlers),
  };
}
