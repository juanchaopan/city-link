/**
 * 客户端离线分片补算运行器（B2a 进度条驱动，无 Pixi 依赖）。
 *
 * - 每帧最多占用 24 ms 推进 `OfflineCatchUp`，补算期间禁止写存档、同步与城市编辑；
 * - 补算中切后台时暂停耗时统计，回来接着补；补完时若又落后超过离线门槛则继续补下一段且进度条不回退；
 * - 补算抛异常时回滚到离开时的存档并跳过补算，写不含敏感信息的错误日志，离线收益照常结算。
 */

import type { SyncChanges } from '@city-link/protocol';
import {
  BALANCE_CONFIG_V1,
  type BalanceConfig,
  type CitySaveData,
  computeOfflinePopulationXp,
  getCityAverageSatisfaction,
  type OfflineCatchUp,
  type SimSchedulerEvent,
} from '@city-link/sim';
import type { BuildSyncBatchInput } from './build-sync-input';
import type { CitySimSession } from './city-sim-types';
import { createStore, type Store } from './store';

/** 每帧分配给离线补算的最高预算（毫秒）。 */
export const CATCH_UP_FRAME_BUDGET_MS = 24;

/** 离线补算对界面公开的只读状态（对应 B2a 进度条与补算期只读锁定）。 */
export interface OfflineCatchUpUiState {
  readonly active: boolean;
  /** 0 到 100 的进度百分比，只增不减。 */
  readonly progress: number;
  readonly phase: 'idle' | 'running' | 'completed' | 'fallback';
}

/** 单次离线补算结束后的汇总结果。 */
export interface OfflineCatchUpOutcome {
  readonly status: 'completed' | 'fallback';
  readonly syncChanges: Partial<SyncChanges> | null;
  readonly conversionCancels: readonly BuildSyncBatchInput[];
  readonly offlinePopulationXp: number;
  readonly elapsedGameHours: number;
  readonly newBuildingIds: readonly number[];
  readonly starUpgradedIds: readonly number[];
  readonly highlightBuildingIds: readonly number[];
  readonly targetSimTime: number;
  readonly targetServerMs: number;
}

export interface OfflineCatchUpRunnerOptions {
  readonly session: CitySimSession;
  readonly clockOriginMs: number;
  readonly getServerNowMs: () => number;
  readonly frameBudgetMs?: number;
  readonly perfNow?: () => number;
  readonly onCompleted?: (outcome: OfflineCatchUpOutcome) => void;
  readonly onError?: (entry: {
    readonly event: 'offline_catch_up_failed';
    readonly message: string;
  }) => void;
}

export interface OfflineCatchUpRunner {
  readonly store: Store<OfflineCatchUpUiState>;
  getState(): OfflineCatchUpUiState;
  isRunning(): boolean;
  start(departureSave: CitySaveData): boolean;
  stepFrame(): OfflineCatchUpOutcome | null;
  pause(): void;
  resume(): void;
  cancel(): void;
}

const IDLE_STATE: OfflineCatchUpUiState = { active: false, progress: 0, phase: 'idle' };

/** 计算当前时刻对应的目标 `simTime`（游戏秒）。 */
export function computeTargetSimTime(serverNowMs: number, clockOriginMs: number): number {
  return Math.max(0, Math.floor((serverNowMs - clockOriginMs) / 1_000));
}

/** 计算城市落下的游戏秒数。 */
export function computeAwaySeconds(
  currentSimTime: number,
  serverNowMs: number,
  clockOriginMs: number,
): number {
  return Math.max(0, computeTargetSimTime(serverNowMs, clockOriginMs) - Math.trunc(currentSimTime));
}

/** 是否超过真人离线补算门槛（严格大于 10 分钟 / 600 秒）。 */
export function exceedsOfflineCatchUpThreshold(
  awaySeconds: number,
  config: BalanceConfig = BALANCE_CONFIG_V1,
): boolean {
  return Math.trunc(awaySeconds) > config.time.offlineThresholdHumanSec;
}

interface ActiveCatchUpJob {
  readonly departureSave: CitySaveData;
  readonly departureSimTime: number;
  readonly departurePop: number;
  readonly departureSatTier: ReturnType<typeof getCityAverageSatisfaction>['tier'];
  readonly departureMoney: number;
  readonly events: SimSchedulerEvent[];
  readonly newBuildingIds: Set<number>;
  readonly starUpgradedIds: Set<number>;
  catchUp: OfflineCatchUp;
  targetSimTime: number;
  targetServerMs: number;
  segmentElapsedMs: number;
  paused: boolean;
  displayProgress: number;
}

function defaultPerfNow(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

function formatSafeErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, 200);
}

function mergeSortedUniqueIds(a: ReadonlySet<number>, b: ReadonlySet<number>): number[] {
  return [...new Set([...a, ...b])].sort((x, y) => x - y);
}

function computeElapsedGameHours(
  departureSimTime: number,
  targetSimTime: number,
  config: BalanceConfig,
): number {
  const deltaSec = Math.max(0, Math.trunc(targetSimTime) - Math.trunc(departureSimTime));
  return Math.floor(deltaSec / config.time.calendar.secPerGameHour);
}

function createJobSegment(
  options: OfflineCatchUpRunnerOptions,
  targetServerMs: number,
): { readonly catchUp: OfflineCatchUp; readonly targetSimTime: number } {
  const state = options.session.getState();
  const targetSimTime = Math.max(
    state.simTime,
    computeTargetSimTime(targetServerMs, options.clockOriginMs),
  );
  const catchUp = options.session.createOfflineCatchUp({
    simTime: targetSimTime,
    serverMs: targetServerMs,
  });
  return { catchUp, targetSimTime };
}

function collectSegmentResults(job: ActiveCatchUpJob): void {
  job.events.push(...job.catchUp.events);
  const changes = job.catchUp.buildingChanges;
  for (const id of changes.newBuildingIds) job.newBuildingIds.add(id);
  for (const id of changes.starUpgradedIds) job.starUpgradedIds.add(id);
}

function buildCompletionOutcome(
  options: OfflineCatchUpRunnerOptions,
  job: ActiveCatchUpJob,
  status: 'completed' | 'fallback',
): OfflineCatchUpOutcome {
  const config = options.session.getConfig();
  const elapsedGameHours = computeElapsedGameHours(job.departureSimTime, job.targetSimTime, config);
  const offlinePopulationXp = computeOfflinePopulationXp(
    {
      population: job.departurePop,
      satisfactionTier: job.departureSatTier,
      money: job.departureMoney,
    },
    elapsedGameHours,
    config,
  );
  if (status === 'fallback') {
    options.session.skipOfflineCatchUpTo(job.departureSave, job.targetSimTime, job.targetServerMs);
    return {
      status: 'fallback',
      syncChanges: null,
      conversionCancels: [],
      offlinePopulationXp,
      elapsedGameHours,
      newBuildingIds: [],
      starUpgradedIds: [],
      highlightBuildingIds: [],
      targetSimTime: job.targetSimTime,
      targetServerMs: job.targetServerMs,
    };
  }
  const committed = options.session.commitOfflineCatchUp(
    job.departureSave,
    job.events,
    job.targetServerMs,
  );
  const newBuildingIds = [...job.newBuildingIds].sort((a, b) => a - b);
  const starUpgradedIds = [...job.starUpgradedIds].sort((a, b) => a - b);
  return {
    status: 'completed',
    syncChanges: committed.syncChanges,
    conversionCancels: committed.conversionCancels,
    offlinePopulationXp,
    elapsedGameHours,
    newBuildingIds,
    starUpgradedIds,
    highlightBuildingIds: mergeSortedUniqueIds(job.newBuildingIds, job.starUpgradedIds),
    targetSimTime: job.targetSimTime,
    targetServerMs: job.targetServerMs,
  };
}

interface RunnerRuntime {
  readonly options: OfflineCatchUpRunnerOptions;
  readonly frameBudgetMs: number;
  readonly perfNow: () => number;
  readonly store: Store<OfflineCatchUpUiState>;
  activeJob: ActiveCatchUpJob | null;
}

function publishRunnerState(rt: RunnerRuntime, next: OfflineCatchUpUiState): void {
  const prev = rt.store.get();
  if (prev.active === next.active && prev.progress === next.progress && prev.phase === next.phase) {
    return;
  }
  rt.store.set(next);
}

function finishCatchUpJob(
  rt: RunnerRuntime,
  job: ActiveCatchUpJob,
  status: 'completed' | 'fallback',
): OfflineCatchUpOutcome {
  rt.activeJob = null;
  const outcome = buildCompletionOutcome(rt.options, job, status);
  publishRunnerState(rt, { active: false, progress: 100, phase: status });
  rt.options.onCompleted?.(outcome);
  return outcome;
}

function maybeContinueCatchUpSegment(rt: RunnerRuntime, job: ActiveCatchUpJob): boolean {
  const latestNowMs = rt.options.getServerNowMs();
  const latestSimTime = computeTargetSimTime(latestNowMs, rt.options.clockOriginMs);
  const trailingAwaySec = Math.max(0, latestSimTime - job.targetSimTime);
  if (!exceedsOfflineCatchUpThreshold(trailingAwaySec, rt.options.session.getConfig())) {
    return false;
  }
  const next = createJobSegment(rt.options, latestNowMs);
  job.catchUp = next.catchUp;
  job.targetSimTime = next.targetSimTime;
  job.targetServerMs = latestNowMs;
  job.segmentElapsedMs = 0;
  job.displayProgress = Math.min(99, Math.max(job.displayProgress, 1));
  publishRunnerState(rt, { active: true, progress: job.displayProgress, phase: 'running' });
  return true;
}

function startCatchUpJob(rt: RunnerRuntime, departureSave: CitySaveData): boolean {
  if (rt.activeJob !== null) return false;
  const state = rt.options.session.getState();
  const config = rt.options.session.getConfig();
  const serverNowMs = rt.options.getServerNowMs();
  const awaySec = computeAwaySeconds(state.simTime, serverNowMs, rt.options.clockOriginMs);
  if (!exceedsOfflineCatchUpThreshold(awaySec, config)) return false;

  const avgSat = getCityAverageSatisfaction(state, config);
  const segment = createJobSegment(rt.options, serverNowMs);
  rt.activeJob = {
    departureSave,
    departureSimTime: state.simTime,
    departurePop: avgSat.totalPopulation,
    departureSatTier: avgSat.tier,
    departureMoney: state.money,
    events: [],
    newBuildingIds: new Set<number>(),
    starUpgradedIds: new Set<number>(),
    catchUp: segment.catchUp,
    targetSimTime: segment.targetSimTime,
    targetServerMs: serverNowMs,
    segmentElapsedMs: 0,
    paused: false,
    displayProgress: 0,
  };
  publishRunnerState(rt, { active: true, progress: 0, phase: 'running' });
  return true;
}

function reportCatchUpError(rt: RunnerRuntime, error: unknown): void {
  const safeMessage = formatSafeErrorMessage(error);
  if (rt.options.onError) {
    rt.options.onError({ event: 'offline_catch_up_failed', message: safeMessage });
  } else {
    console.error(JSON.stringify({ event: 'offline_catch_up_failed', message: safeMessage }));
  }
}

function stepCatchUpJob(rt: RunnerRuntime): OfflineCatchUpOutcome | null {
  const job = rt.activeJob;
  if (!job || job.paused) return null;
  const frameStart = rt.perfNow();
  try {
    const done = job.catchUp.run(() => rt.perfNow() - frameStart < rt.frameBudgetMs);
    job.segmentElapsedMs += Math.max(0, rt.perfNow() - frameStart);
    if (job.catchUp.needsPaceCheck) {
      job.catchUp.reportElapsed(job.segmentElapsedMs);
    }
    if (done) {
      collectSegmentResults(job);
      return maybeContinueCatchUpSegment(rt, job) ? null : finishCatchUpJob(rt, job, 'completed');
    }
    job.displayProgress = Math.min(99, Math.max(job.displayProgress, job.catchUp.progress));
    publishRunnerState(rt, { active: true, progress: job.displayProgress, phase: 'running' });
    return null;
  } catch (error) {
    reportCatchUpError(rt, error);
    return finishCatchUpJob(rt, job, 'fallback');
  }
}

/** 创建离线分片补算运行器。 */
export function createOfflineCatchUpRunner(
  options: OfflineCatchUpRunnerOptions,
): OfflineCatchUpRunner {
  const rt: RunnerRuntime = {
    options,
    frameBudgetMs: Math.max(1, options.frameBudgetMs ?? CATCH_UP_FRAME_BUDGET_MS),
    perfNow: options.perfNow ?? defaultPerfNow,
    store: createStore<OfflineCatchUpUiState>(IDLE_STATE),
    activeJob: null,
  };

  return {
    store: rt.store,
    getState: () => rt.store.get(),
    isRunning: () => rt.activeJob !== null,
    start: (departureSave) => startCatchUpJob(rt, departureSave),
    stepFrame: () => stepCatchUpJob(rt),
    pause() {
      if (rt.activeJob) rt.activeJob.paused = true;
    },
    resume() {
      if (rt.activeJob) rt.activeJob.paused = false;
    },
    cancel() {
      rt.activeJob = null;
      publishRunnerState(rt, IDLE_STATE);
    },
  };
}
