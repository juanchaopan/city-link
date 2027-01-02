import type {
  OpsAckAlertsResult,
  OpsAlertItem,
  OpsAlertKind,
  OpsAlertSeverity,
} from '@city-link/protocol';
import { AppError, DAY_MS } from '../../shared';
import type { AlertNotifier, OpsSwitchRepository } from '../repository/ops-repository';

export const OPS_ALERTS_STATE_KEY = 'ops_alerts_state';
export const OPS_ALERT_CONFIG_KEY = 'ops_alert_config';

const MAX_STORED_ALERTS = 100;
const ACK_ALERT_RETENTION_MS = 7 * DAY_MS;
const DEFAULT_SETTLEMENT_DELAY_CYCLES = 2;
const DEFAULT_JOB_RETRY_WARN_THRESHOLD = 3;
const MAX_CAS_RETRIES = 5;

export interface OpsAlertConfig {
  settlementDelayCycles: number;
  jobRetryWarnThreshold: number;
}

export interface OpsAlertsStateDoc {
  alerts: OpsAlertItem[];
  lastSettlementCheckAt: number | null;
  lastDelayedRegionCount: number;
  lastMaxDelaySec: number;
}

export interface OpsAlertsDeps {
  switchRepository: OpsSwitchRepository | undefined;
  alertNotifier?: AlertNotifier;
  now: () => number;
}

export interface UpsertAlertInput {
  id: string;
  kind: OpsAlertKind;
  severity: OpsAlertSeverity;
  message: string;
  metrics?: OpsAlertItem['metrics'];
  /** 新建该告警 ID 时是否触发通知（默认 true；跨日非里程碑刷新时可显式置 false）。 */
  notifyOnCreate?: boolean;
  /** 即使已有相同 ID 且级别未升级，也强制通知（用于里程碑提醒）。 */
  forceNotify?: boolean;
}

export interface UpsertAlertOutcome {
  alert: OpsAlertItem;
  notified: boolean;
}

function emptyAlertsState(): OpsAlertsStateDoc {
  return {
    alerts: [],
    lastSettlementCheckAt: null,
    lastDelayedRegionCount: 0,
    lastMaxDelaySec: 0,
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readClampedInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const intVal = Math.trunc(value);
  return Math.max(min, Math.min(max, intVal));
}

function readIntOrFallback(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

function hasValidAlertHeader(raw: Record<string, unknown>): boolean {
  return (
    typeof raw.id === 'string' &&
    typeof raw.kind === 'string' &&
    (raw.severity === 'warn' || raw.severity === 'critical') &&
    typeof raw.message === 'string'
  );
}

function parseStoredAlertItem(raw: unknown): OpsAlertItem | null {
  if (!isPlainRecord(raw) || !hasValidAlertHeader(raw)) return null;
  const firstSeenAt = readIntOrFallback(raw.firstSeenAt, 0);
  const lastSeenAt = readIntOrFallback(raw.lastSeenAt, firstSeenAt);
  const count = Math.max(1, readIntOrFallback(raw.count, 1));
  const acknowledgedAt =
    typeof raw.acknowledgedAt === 'number' ? Math.trunc(raw.acknowledgedAt) : null;
  const metrics = isPlainRecord(raw.metrics) ? (raw.metrics as OpsAlertItem['metrics']) : undefined;
  return {
    id: raw.id as string,
    kind: raw.kind as OpsAlertKind,
    severity: raw.severity as OpsAlertSeverity,
    message: raw.message as string,
    firstSeenAt,
    lastSeenAt,
    count,
    acknowledgedAt,
    ...(metrics ? { metrics } : {}),
  };
}

function pruneStaleAcknowledged(alerts: readonly OpsAlertItem[], nowMs: number): OpsAlertItem[] {
  return alerts.filter(
    (item) => item.acknowledgedAt === null || nowMs - item.acknowledgedAt < ACK_ALERT_RETENTION_MS,
  );
}

export function parseAlertsState(raw: unknown, nowMs: number): OpsAlertsStateDoc {
  if (!isPlainRecord(raw)) return emptyAlertsState();
  const parsedAlerts = Array.isArray(raw.alerts)
    ? raw.alerts.map(parseStoredAlertItem).filter((item): item is OpsAlertItem => item !== null)
    : [];
  const lastSettlementCheckAt =
    typeof raw.lastSettlementCheckAt === 'number' && Number.isFinite(raw.lastSettlementCheckAt)
      ? Math.trunc(raw.lastSettlementCheckAt)
      : null;
  const lastDelayedRegionCount =
    typeof raw.lastDelayedRegionCount === 'number' && raw.lastDelayedRegionCount >= 0
      ? Math.trunc(raw.lastDelayedRegionCount)
      : 0;
  const lastMaxDelaySec =
    typeof raw.lastMaxDelaySec === 'number' && raw.lastMaxDelaySec >= 0
      ? Math.trunc(raw.lastMaxDelaySec)
      : 0;
  return {
    alerts: pruneStaleAcknowledged(parsedAlerts, nowMs),
    lastSettlementCheckAt,
    lastDelayedRegionCount,
    lastMaxDelaySec,
  };
}

/** 读取可选告警阈值配置（未配置时采用设计默认值：结算延迟 2 周期、任务重试警告 3 次）。 */
export async function readAlertConfig(
  switchRepository: OpsSwitchRepository | undefined,
): Promise<OpsAlertConfig> {
  if (!switchRepository) {
    return {
      settlementDelayCycles: DEFAULT_SETTLEMENT_DELAY_CYCLES,
      jobRetryWarnThreshold: DEFAULT_JOB_RETRY_WARN_THRESHOLD,
    };
  }
  const doc = await switchRepository.getSwitch(OPS_ALERT_CONFIG_KEY);
  const raw = isPlainRecord(doc?.value) ? doc.value : {};
  return {
    settlementDelayCycles: readClampedInt(
      raw.settlementDelayCycles,
      DEFAULT_SETTLEMENT_DELAY_CYCLES,
      1,
      48,
    ),
    jobRetryWarnThreshold: readClampedInt(
      raw.jobRetryWarnThreshold,
      DEFAULT_JOB_RETRY_WARN_THRESHOLD,
      1,
      5,
    ),
  };
}

/** 读取当前持久化告警状态并过滤超过 7 天的已确认告警。 */
export async function getAlertsState(
  switchRepository: OpsSwitchRepository | undefined,
  nowMs: number,
): Promise<OpsAlertsStateDoc> {
  if (!switchRepository) return emptyAlertsState();
  const doc = await switchRepository.getSwitch(OPS_ALERTS_STATE_KEY);
  return parseAlertsState(doc?.value, nowMs);
}

function capStoredAlerts(alerts: OpsAlertItem[]): OpsAlertItem[] {
  if (alerts.length <= MAX_STORED_ALERTS) return alerts;
  const acked = alerts
    .filter((a) => a.acknowledgedAt !== null)
    .sort((a, b) => (a.acknowledgedAt ?? 0) - (b.acknowledgedAt ?? 0));
  const dropCount = alerts.length - MAX_STORED_ALERTS;
  const toDrop = new Set<string>();
  for (const item of acked) {
    if (toDrop.size >= dropCount) break;
    toDrop.add(item.id);
  }
  if (toDrop.size < dropCount) {
    const oldest = [...alerts]
      .filter((a) => !toDrop.has(a.id))
      .sort((a, b) => a.lastSeenAt - b.lastSeenAt);
    for (const item of oldest) {
      if (toDrop.size >= dropCount) break;
      toDrop.add(item.id);
    }
  }
  return alerts.filter((a) => !toDrop.has(a.id));
}

function logOpsAlert(alert: OpsAlertItem): void {
  const payload = JSON.stringify({
    level: alert.severity === 'critical' ? 'error' : 'warn',
    event: 'ops_alert',
    alertId: alert.id,
    kind: alert.kind,
    severity: alert.severity,
    message: alert.message,
    count: alert.count,
    ...(alert.metrics ? { metrics: alert.metrics } : {}),
  });
  if (alert.severity === 'critical') {
    console.error(payload);
  } else {
    console.warn(payload);
  }
}

async function notifySafely(
  notifier: AlertNotifier | undefined,
  alert: OpsAlertItem,
): Promise<void> {
  if (!notifier) return;
  try {
    await notifier.notify(alert);
  } catch (error) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        event: 'ops_alert_notify_error',
        alertId: alert.id,
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

function mergeAlertIntoList(
  alerts: readonly OpsAlertItem[],
  input: UpsertAlertInput,
  nowMs: number,
): { nextAlerts: OpsAlertItem[]; saved: OpsAlertItem; shouldNotify: boolean } {
  const idx = alerts.findIndex((item) => item.id === input.id);
  if (idx === -1) {
    const created: OpsAlertItem = {
      id: input.id,
      kind: input.kind,
      severity: input.severity,
      message: input.message,
      firstSeenAt: nowMs,
      lastSeenAt: nowMs,
      count: 1,
      acknowledgedAt: null,
      ...(input.metrics ? { metrics: input.metrics } : {}),
    };
    return {
      nextAlerts: capStoredAlerts([...alerts, created]),
      saved: created,
      shouldNotify: input.notifyOnCreate !== false || input.forceNotify === true,
    };
  }

  const existing = alerts[idx];
  if (!existing) {
    throw new Error('告警列表索引异常');
  }
  const upgraded = existing.severity === 'warn' && input.severity === 'critical';
  const nextSeverity: OpsAlertSeverity = upgraded ? 'critical' : existing.severity;
  const updated: OpsAlertItem = {
    ...existing,
    severity: nextSeverity,
    message: input.message,
    lastSeenAt: nowMs,
    count: existing.count + 1,
    acknowledgedAt: upgraded ? null : existing.acknowledgedAt,
    ...(input.metrics ? { metrics: input.metrics } : {}),
  };
  const nextAlerts = [...alerts];
  nextAlerts[idx] = updated;
  return {
    nextAlerts,
    saved: updated,
    shouldNotify: upgraded || input.forceNotify === true,
  };
}

async function mutateAlertsStateCas<T>(
  deps: OpsAlertsDeps,
  transform: (
    current: OpsAlertsStateDoc,
    nowMs: number,
  ) => { nextState: OpsAlertsStateDoc; result: T; changed: boolean },
): Promise<T> {
  const repo = deps.switchRepository;
  if (!repo) {
    return transform(emptyAlertsState(), deps.now()).result;
  }
  for (let attempt = 0; attempt < MAX_CAS_RETRIES; attempt += 1) {
    const nowMs = deps.now();
    const doc = await repo.getSwitch(OPS_ALERTS_STATE_KEY);
    const expectedUpdatedAt = doc?.updated_at;
    const current = parseAlertsState(doc?.value, nowMs);
    const { nextState, result, changed } = transform(current, nowMs);
    if (!changed) return result;
    const saved = await repo.compareAndSetSwitch(
      OPS_ALERTS_STATE_KEY,
      (latestValue) => {
        if (expectedUpdatedAt === undefined) return latestValue === undefined;
        return JSON.stringify(latestValue) === JSON.stringify(doc?.value);
      },
      nextState,
      nowMs,
    );
    if (saved) return result;
  }
  throw new AppError('INTERNAL', '告警状态并发更新冲突，请重试');
}

/** 写入或去重刷新一条活动告警；仅首次触发、级别升级或显式里程碑时输出日志并异步通知。 */
export async function upsertAlert(
  deps: OpsAlertsDeps,
  input: UpsertAlertInput,
): Promise<UpsertAlertOutcome> {
  const outcome = await mutateAlertsStateCas(deps, (current, nowMs) => {
    const merged = mergeAlertIntoList(current.alerts, input, nowMs);
    return {
      nextState: { ...current, alerts: merged.nextAlerts },
      result: { alert: merged.saved, shouldNotify: merged.shouldNotify },
      changed: true,
    };
  });
  if (outcome.shouldNotify) {
    logOpsAlert(outcome.alert);
    await notifySafely(deps.alertNotifier, outcome.alert);
  }
  return { alert: outcome.alert, notified: outcome.shouldNotify };
}

/** 按精确 ID 清除已恢复的告警。 */
export async function resolveAlertById(deps: OpsAlertsDeps, alertId: string): Promise<boolean> {
  return mutateAlertsStateCas(deps, (current) => {
    const filtered = current.alerts.filter((item) => item.id !== alertId);
    const removed = filtered.length !== current.alerts.length;
    return {
      nextState: { ...current, alerts: filtered },
      result: removed,
      changed: removed,
    };
  });
}

/** 按前缀批量清除告警（可选保留单个 excludeId）。 */
export async function resolveAlertsByPrefix(
  deps: OpsAlertsDeps,
  prefix: string,
  excludeId?: string,
): Promise<number> {
  return mutateAlertsStateCas(deps, (current) => {
    const filtered = current.alerts.filter(
      (item) => !item.id.startsWith(prefix) || (excludeId !== undefined && item.id === excludeId),
    );
    const removedCount = current.alerts.length - filtered.length;
    return {
      nextState: { ...current, alerts: filtered },
      result: removedCount,
      changed: removedCount > 0,
    };
  });
}

/** 标记指定或全部活动告警为已确认（7 天后自动清理）。 */
export async function acknowledgeAlerts(
  deps: OpsAlertsDeps,
  input: { alertIds?: readonly string[]; all?: true },
): Promise<OpsAckAlertsResult> {
  const targetSet = input.alertIds ? new Set(input.alertIds) : null;
  return mutateAlertsStateCas(deps, (current, nowMs) => {
    let acknowledgedCount = 0;
    const nextAlerts = current.alerts.map((item) => {
      const matched = input.all === true || (targetSet?.has(item.id) ?? false);
      if (!matched || item.acknowledgedAt !== null) return item;
      acknowledgedCount += 1;
      return { ...item, acknowledgedAt: nowMs };
    });
    return {
      nextState: { ...current, alerts: nextAlerts },
      result: { acknowledgedCount, activeAlerts: nextAlerts },
      changed: acknowledgedCount > 0,
    };
  });
}

/** 记录最近一次结算延迟巡检的时间戳与健康指标，供 10 分钟节流与 ops.getStatus 使用。 */
export async function recordSettlementCheckResult(
  deps: OpsAlertsDeps,
  input: { nowMs: number; delayedRegionCount: number; maxDelaySec: number },
): Promise<void> {
  await mutateAlertsStateCas(deps, (current) => ({
    nextState: {
      ...current,
      lastSettlementCheckAt: input.nowMs,
      lastDelayedRegionCount: input.delayedRegionCount,
      lastMaxDelaySec: input.maxDelaySec,
    },
    result: undefined,
    changed: true,
  }));
}
