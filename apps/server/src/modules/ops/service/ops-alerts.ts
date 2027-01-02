import type {
  OpsAckAlertsResult,
  OpsAlertItem,
  OpsAlertKind,
  OpsAlertSeverity,
} from '@city-link/protocol';
import { DAY_MS, isPlainRecord } from '../../shared';
import type { AlertNotifier, OpsSwitchRepository } from '../repository/ops-repository';
import { mutateSwitchDocCas } from './ops-switch-cas';

export const OPS_ALERTS_STATE_KEY = 'ops_alerts_state';
export const OPS_ALERT_CONFIG_KEY = 'ops_alert_config';

const MAX_STORED_ALERTS = 100;
const ACK_ALERT_RETENTION_MS = 7 * DAY_MS;
const DEFAULT_SETTLEMENT_DELAY_CYCLES = 2;
const DEFAULT_JOB_RETRY_WARN_THRESHOLD = 3;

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
  /** 新建该告警 ID 时是否触发通知（默认 true；传入函数时基于本轮变更前的活动告警判定）。 */
  notifyOnCreate?: boolean | ((priorAlerts: readonly OpsAlertItem[]) => boolean);
}

export interface UpsertAlertOutcome {
  alert: OpsAlertItem;
  notified: boolean;
}

export interface ResolveAlertPrefixRule {
  prefix: string;
  excludeId?: string;
}

export interface SettlementCheckMetadataUpdate {
  nowMs: number;
  delayedRegionCount: number;
  maxDelaySec: number;
}

export interface AlertsBatchInput {
  resolveIds?: readonly string[];
  resolvePrefixes?: readonly ResolveAlertPrefixRule[];
  upserts?: readonly UpsertAlertInput[];
  settlementCheck?: SettlementCheckMetadataUpdate;
}

export interface AlertsBatchOutcome {
  upsertedAlerts: OpsAlertItem[];
  notifiedAlerts: OpsAlertItem[];
  removedCount: number;
}

function emptyAlertsState(): OpsAlertsStateDoc {
  return {
    alerts: [],
    lastSettlementCheckAt: null,
    lastDelayedRegionCount: 0,
    lastMaxDelaySec: 0,
  };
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
  allowNotifyOnCreate: boolean,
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
      shouldNotify: allowNotifyOnCreate,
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
    shouldNotify: upgraded,
  };
}

function mutateAlertsStateCas<T>(
  deps: OpsAlertsDeps,
  transform: (
    current: OpsAlertsStateDoc,
    nowMs: number,
  ) => { nextState: OpsAlertsStateDoc; result: T; changed: boolean },
): Promise<T> {
  return mutateSwitchDocCas(deps.switchRepository, OPS_ALERTS_STATE_KEY, deps.now, (raw, nowMs) => {
    const current = parseAlertsState(raw, nowMs);
    const { nextState, result, changed } = transform(current, nowMs);
    return { nextValue: nextState, result, changed };
  });
}

function isResolvedByRules(
  alertId: string,
  resolveIdSet: ReadonlySet<string> | null,
  resolvePrefixes: readonly ResolveAlertPrefixRule[],
): boolean {
  if (resolveIdSet?.has(alertId)) return true;
  return resolvePrefixes.some(
    (rule) => alertId.startsWith(rule.prefix) && alertId !== rule.excludeId,
  );
}

function applyAlertUpserts(
  initialAlerts: OpsAlertItem[],
  priorAlerts: readonly OpsAlertItem[],
  upserts: readonly UpsertAlertInput[],
  nowMs: number,
): { nextAlerts: OpsAlertItem[]; upsertedAlerts: OpsAlertItem[]; notifiedAlerts: OpsAlertItem[] } {
  let nextAlerts = initialAlerts;
  const upsertedAlerts: OpsAlertItem[] = [];
  const notifiedAlerts: OpsAlertItem[] = [];
  for (const input of upserts) {
    const allowNotifyOnCreate =
      typeof input.notifyOnCreate === 'function'
        ? input.notifyOnCreate(priorAlerts)
        : input.notifyOnCreate !== false;
    const merged = mergeAlertIntoList(nextAlerts, input, nowMs, allowNotifyOnCreate);
    nextAlerts = merged.nextAlerts;
    upsertedAlerts.push(merged.saved);
    if (merged.shouldNotify) {
      notifiedAlerts.push(merged.saved);
    }
  }
  return { nextAlerts, upsertedAlerts, notifiedAlerts };
}

function hasAnyBatchOperation(batch: AlertsBatchInput): boolean {
  return (
    (batch.resolveIds !== undefined && batch.resolveIds.length > 0) ||
    (batch.resolvePrefixes !== undefined && batch.resolvePrefixes.length > 0) ||
    (batch.upserts !== undefined && batch.upserts.length > 0) ||
    batch.settlementCheck !== undefined
  );
}

function applyAlertsBatchTransform(
  current: OpsAlertsStateDoc,
  batch: AlertsBatchInput,
  nowMs: number,
): { nextState: OpsAlertsStateDoc; result: AlertsBatchOutcome; changed: boolean } {
  const resolveIdSet = batch.resolveIds?.length ? new Set(batch.resolveIds) : null;
  const resolvePrefixes = batch.resolvePrefixes ?? [];
  const filtered = current.alerts.filter(
    (item) => !isResolvedByRules(item.id, resolveIdSet, resolvePrefixes),
  );
  const removedCount = current.alerts.length - filtered.length;
  const { nextAlerts, upsertedAlerts, notifiedAlerts } = applyAlertUpserts(
    filtered,
    current.alerts,
    batch.upserts ?? [],
    nowMs,
  );
  const settlement = batch.settlementCheck;
  const nextState: OpsAlertsStateDoc = {
    alerts: nextAlerts,
    lastSettlementCheckAt: settlement ? settlement.nowMs : current.lastSettlementCheckAt,
    lastDelayedRegionCount: settlement
      ? settlement.delayedRegionCount
      : current.lastDelayedRegionCount,
    lastMaxDelaySec: settlement ? settlement.maxDelaySec : current.lastMaxDelaySec,
  };
  const changed = removedCount > 0 || upsertedAlerts.length > 0 || settlement !== undefined;
  return {
    nextState,
    result: { upsertedAlerts, notifiedAlerts, removedCount },
    changed,
  };
}

/** 在单次 CAS 事务中原子执行多条告警的清除、写入与巡检元数据更新，并在提交后输出日志和通知。 */
export async function mutateAlertsBatch(
  deps: OpsAlertsDeps,
  batch: AlertsBatchInput,
): Promise<AlertsBatchOutcome> {
  if (!hasAnyBatchOperation(batch)) {
    return { upsertedAlerts: [], notifiedAlerts: [], removedCount: 0 };
  }
  const outcome = await mutateAlertsStateCas(deps, (current, nowMs) =>
    applyAlertsBatchTransform(current, batch, nowMs),
  );
  for (const alert of outcome.notifiedAlerts) {
    logOpsAlert(alert);
    await notifySafely(deps.alertNotifier, alert);
  }
  return outcome;
}

/** 写入或去重刷新一条活动告警；仅首次触发或级别升级时输出日志并异步通知。 */
export async function upsertAlert(
  deps: OpsAlertsDeps,
  input: UpsertAlertInput,
): Promise<UpsertAlertOutcome> {
  const outcome = await mutateAlertsBatch(deps, { upserts: [input] });
  const alert = outcome.upsertedAlerts[0];
  if (!alert) {
    throw new Error('告警写入结果为空');
  }
  return { alert, notified: outcome.notifiedAlerts.length > 0 };
}

/** 按精确 ID 清除已恢复的告警。 */
export async function resolveAlertById(deps: OpsAlertsDeps, alertId: string): Promise<boolean> {
  const outcome = await mutateAlertsBatch(deps, { resolveIds: [alertId] });
  return outcome.removedCount > 0;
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
