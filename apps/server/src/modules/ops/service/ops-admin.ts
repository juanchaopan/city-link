import type {
  OpsAlertItem,
  OpsGetStatusResult,
  OpsJobSummary,
  OpsRetryJobResult,
  OpsRunCostCheckResult,
  OpsSettlementHealth,
  OpsSwitchesSnapshot,
} from '@city-link/protocol';
import { AppError, formatBeijingDate } from '../../shared';
import type { JobQueueRepository } from '../repository/ops-repository';
import {
  getAlertsState,
  mutateAlertsBatch,
  readAlertConfig,
  resolveAlertById,
  type OpsAlertsDeps,
} from './ops-alerts';
import {
  buildCostSummary,
  evaluateDailyCostAndFreeEnv,
  readBudgetConfig,
  readCostMonitorState,
  readFreeEnvConfig,
  type OpsCostMonitorDeps,
} from './ops-cost-monitor';

export const SETTLEMENT_DELAY_CHECK_INTERVAL_MS = 600_000;
const OVERDUE_REGIONS_ALERT_LIMIT = 20;

export interface OverdueRegionRef {
  regionId: string;
  nextSettleAt: number;
}

export type OverdueRegionsAlertLoader = (input: {
  cutoffMs: number;
  nowMs: number;
  limit: number;
}) => Promise<OverdueRegionRef[]>;

export interface OpsAdminDeps extends OpsCostMonitorDeps {
  jobRepository: JobQueueRepository | undefined;
  isSettlementEnabledAt: (nowMs: number) => Promise<boolean>;
  getSettlementCycleSecAt: (nowMs: number) => Promise<number>;
  getSwitchesSnapshot: () => Promise<OpsSwitchesSnapshot>;
  loadOverdueRegionsForAlert?: OverdueRegionsAlertLoader;
  lastSettlementCheckInstanceRef: { value: number | null };
}

function emptyJobSummary(): OpsJobSummary {
  return {
    pendingCount: 0,
    runningCount: 0,
    failedCount: 0,
    retryingCount: 0,
    failedJobs: [],
  };
}

function isWithinSettlementCheckWindow(lastAt: number | null, nowMs: number): boolean {
  return lastAt !== null && nowMs - lastAt < SETTLEMENT_DELAY_CHECK_INTERVAL_MS;
}

async function resolveSettlementCheckContext(
  deps: OpsAdminDeps,
  nowMs: number,
  bypassThrottle: boolean,
): Promise<{ settlementCycleSec: number; delayCycles: number } | null> {
  if (
    !bypassThrottle &&
    isWithinSettlementCheckWindow(deps.lastSettlementCheckInstanceRef.value, nowMs)
  ) {
    return null;
  }
  const [settlementEnabled, settlementCycleSec] = await Promise.all([
    deps.isSettlementEnabledAt(nowMs),
    deps.getSettlementCycleSecAt(nowMs),
  ]);
  if (!settlementEnabled) return null;

  if (!bypassThrottle) {
    const alertsState = await getAlertsState(deps.switchRepository, nowMs);
    if (isWithinSettlementCheckWindow(alertsState.lastSettlementCheckAt, nowMs)) {
      deps.lastSettlementCheckInstanceRef.value = alertsState.lastSettlementCheckAt;
      return null;
    }
  }
  const alertConfig = await readAlertConfig(deps.switchRepository);
  return { settlementCycleSec, delayCycles: alertConfig.settlementDelayCycles };
}

/** 按 10 分钟双重节流检查开放地区结算是否超过阈值周期并更新/清除 `settlement_delay` 告警。 */
export async function runSettlementDelayCheck(
  deps: OpsAdminDeps,
  options: {
    nowMs: number;
    bypassThrottle?: boolean;
    triggeredAlerts?: OpsAlertItem[];
  },
): Promise<void> {
  const loader = deps.loadOverdueRegionsForAlert;
  if (!loader) return;
  const checkCtx = await resolveSettlementCheckContext(
    deps,
    options.nowMs,
    options.bypassThrottle === true,
  );
  if (!checkCtx) return;

  const { nowMs } = options;
  const cutoffMs = nowMs - checkCtx.delayCycles * checkCtx.settlementCycleSec * 1_000;
  const overdue = await loader({ cutoffMs, nowMs, limit: OVERDUE_REGIONS_ALERT_LIMIT });
  const maxDelaySec = overdue.reduce(
    (max, item) => Math.max(max, Math.max(0, Math.floor((nowMs - item.nextSettleAt) / 1_000))),
    0,
  );
  const settlementCheck = { nowMs, delayedRegionCount: overdue.length, maxDelaySec };

  if (overdue.length === 0) {
    await mutateAlertsBatch(deps, {
      settlementCheck,
      resolvePrefixes: [{ prefix: 'settlement_delay:' }],
    });
    deps.lastSettlementCheckInstanceRef.value = nowMs;
    return;
  }

  const alertId = `settlement_delay:${formatBeijingDate(nowMs)}`;
  const outcome = await mutateAlertsBatch(deps, {
    settlementCheck,
    resolvePrefixes: [{ prefix: 'settlement_delay:', excludeId: alertId }],
    upserts: [
      {
        id: alertId,
        kind: 'settlement_delay',
        severity: 'warn',
        message: `有 ${String(overdue.length)} 个活跃地区结算延迟超过 ${String(checkCtx.delayCycles)} 个周期（最大延迟 ${String(maxDelaySec)} 秒）`,
        metrics: {
          delayedRegionCount: overdue.length,
          maxDelaySec,
          delayThresholdCycles: checkCtx.delayCycles,
        },
      },
    ],
  });
  deps.lastSettlementCheckInstanceRef.value = nowMs;
  for (const alert of outcome.upsertedAlerts) {
    options.triggeredAlerts?.push(alert);
  }
}

/** 汇总 `ops.getStatus` 全量运营概览：开关、预算、费用、免费环境、活动告警、结算健康与任务队列。 */
export async function executeGetAdminStatus(deps: OpsAdminDeps): Promise<OpsGetStatusResult> {
  const nowMs = deps.now();
  const [switches, budget, freeEnv, alertsState, alertConfig, jobs] = await Promise.all([
    deps.getSwitchesSnapshot(),
    readBudgetConfig(deps.switchRepository, nowMs),
    readFreeEnvConfig(deps.switchRepository, nowMs),
    getAlertsState(deps.switchRepository, nowMs),
    readAlertConfig(deps.switchRepository),
    deps.jobRepository ? deps.jobRepository.getJobSummary() : Promise.resolve(emptyJobSummary()),
  ]);
  const monitorState = await readCostMonitorState(deps.switchRepository, budget.currentMonth);
  const settlementHealth: OpsSettlementHealth = {
    settlementEnabled: switches.settlement_enabled,
    settlementCycleSec: switches.settlement_cycle_sec,
    delayThresholdCycles: alertConfig.settlementDelayCycles,
    delayedRegionCount: alertsState.lastDelayedRegionCount,
    maxDelaySec: alertsState.lastMaxDelaySec,
    lastCheckedAt: alertsState.lastSettlementCheckAt,
  };
  return {
    serverTime: nowMs,
    switches,
    budget,
    cost: buildCostSummary(budget, monitorState),
    freeEnv,
    activeAlerts: alertsState.alerts,
    settlementHealth,
    jobs,
  };
}

/** 重置 `state === 'failed'` 的后台任务为 `pending` 并清除对应 `job_failure:<jobId>` 告警。 */
export async function executeRetryFailedJob(
  deps: OpsAlertsDeps & { jobRepository: JobQueueRepository | undefined },
  jobId: string,
): Promise<OpsRetryJobResult> {
  if (!deps.jobRepository) {
    throw new AppError('INTERNAL', 'jobRepository 未配置');
  }
  const nowMs = deps.now();
  const outcome = await deps.jobRepository.retryFailedJob(jobId, nowMs);
  if (outcome === 'not_found') {
    throw new AppError('NOT_FOUND', '任务不存在');
  }
  if (outcome === 'not_failed') {
    throw new AppError('BAD_REQUEST', '仅失败状态的任务允许重试');
  }
  await resolveAlertById(deps, `job_failure:${jobId}`);
  return { jobId, state: 'pending', updatedAt: nowMs };
}

/** 手动触发成本估算、免费环境检查与结算延迟检查（`ops.runCostCheck`）。 */
export async function executeRunManualCostCheck(
  deps: OpsAdminDeps,
  options: { beijingDate?: string; force?: boolean } = {},
): Promise<OpsRunCostCheckResult> {
  const nowMs = deps.now();
  const evalResult = await evaluateDailyCostAndFreeEnv(deps, {
    beijingDate: options.beijingDate,
    force: options.force,
    nowMs,
  });
  await runSettlementDelayCheck(deps, {
    nowMs,
    bypassThrottle: true,
    triggeredAlerts: evalResult.triggeredAlerts,
  });
  return {
    serverTime: nowMs,
    evaluated: evalResult.evaluated,
    snapshot: evalResult.snapshot,
    cost: evalResult.cost,
    budget: evalResult.budget,
    triggeredAlerts: evalResult.triggeredAlerts,
  };
}
