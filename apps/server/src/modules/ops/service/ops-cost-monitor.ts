import {
  OPS_BUDGET_FLOOR_CAP_FEN,
  type OpsAlertItem,
  type OpsBudgetConfig,
  type OpsCostSummary,
  type OpsDailyCostSnapshot,
  type OpsFreeEnvConfig,
  type OpsFreeEnvPlan,
  type OpsSetBudgetResult,
  type OpsSetFreeEnvResult,
  type OpsSwitchKey,
} from '@city-link/protocol';
import {
  AppError,
  BEIJING_OFFSET_MS,
  DAY_MS,
  formatBeijingDate,
  isPlainRecord,
} from '../../shared';
import type { OpsSwitchRepository } from '../repository/ops-repository';
import { mutateAlertsBatch, type OpsAlertsDeps, type UpsertAlertInput } from './ops-alerts';
import { mutateSwitchDocCas, type SwitchCasStepResult } from './ops-switch-cas';

export const COST_BUDGET_CONFIG_KEY = 'cost_budget_config';
export const COST_MONITOR_STATE_KEY = 'cost_monitor_state';
export const FREE_ENV_CONFIG_KEY = 'free_env_config';

const DEFAULT_WARN_RATIO = 0.8;
const DEFAULT_REMIND_DAYS_BEFORE = 7;
const MAX_REVENUE_MONTHS = 6;
const MAX_DAILY_SNAPSHOTS = 31;
const FREE_ENV_MILESTONE_DAYS = new Set<number>([7, 3, 1, 0]);

export interface CostMonitorStateDoc {
  month: string;
  monthToDateFen: number;
  projectedMonthlyFen: number;
  lastEvaluatedDate: string | null;
  daysEvaluated: number;
  autoPausedMonth: string | null;
  dailySnapshots: OpsDailyCostSnapshot[];
}

export interface DailyHumanCostMetrics {
  humanDau: number;
  humanActiveCities: number;
  humanSyncCount: number;
  activeRegions: number;
}

export type DailyHumanCostMetricsLoader = (input: {
  beijingDate: string;
  dayStartMs: number;
  dayEndMs: number;
}) => Promise<DailyHumanCostMetrics>;

export interface OpsCostMonitorDeps extends OpsAlertsDeps {
  getSyncIntervalSec: () => Promise<number>;
  getSettlementCycleSec: () => Promise<number>;
  setOpsSwitch: (key: OpsSwitchKey, value: unknown) => Promise<unknown>;
  loadDailyHumanCostMetrics?: DailyHumanCostMetricsLoader;
}

export interface SetBudgetInput {
  month?: string;
  adRevenueFen?: number;
  manualCapOverrideFen?: number | null;
}

export interface SetFreeEnvInput {
  plan: OpsFreeEnvPlan;
  expiresAt?: number | null;
  remindDaysBefore?: number;
}

export interface EvaluateDailyCostResult {
  evaluated: boolean;
  snapshot: OpsDailyCostSnapshot | null;
  cost: OpsCostSummary;
  budget: OpsBudgetConfig;
  triggeredAlerts: OpsAlertItem[];
}

function ceilDiv(numerator: number, denominator: number): number {
  if (numerator <= 0) return 0;
  return Math.floor((numerator + denominator - 1) / denominator);
}

/** 显式按 UTC+8 格式化北京时间月份 `YYYY-MM`。 */
export function formatBeijingMonth(timestampMs: number): string {
  return formatBeijingDate(timestampMs).slice(0, 7);
}

/** 计算给定时间戳对应的昨日北京时间 `YYYY-MM-DD`。 */
export function previousBeijingDate(timestampMs: number): string {
  return formatBeijingDate(timestampMs - DAY_MS);
}

/** 计算 `YYYY-MM` 的上一个月 `YYYY-MM`。 */
export function previousMonthOf(yearMonth: string): string {
  const parts = yearMonth.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  if (month <= 1) {
    return `${String(year - 1).padStart(4, '0')}-12`;
  }
  return `${String(year).padStart(4, '0')}-${String(month - 1).padStart(2, '0')}`;
}

/** 计算 `YYYY-MM` 的公历天数（28..31）。 */
export function daysInMonthOf(yearMonth: string): number {
  const parts = yearMonth.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 计算北京时间自然日 `YYYY-MM-DD` 对应的半开时间戳区间 `[dayStartMs, dayEndMs)`。 */
export function beijingDateRangeMs(beijingDate: string): { dayStartMs: number; dayEndMs: number } {
  const parts = beijingDate.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const dayStartMs = Date.UTC(year, month - 1, day, 0, 0, 0) - BEIJING_OFFSET_MS;
  return { dayStartMs, dayEndMs: dayStartMs + DAY_MS };
}

/** 按设计 §5.2 整数分公式计算单日真实人类玩家费用分项（全 0 指标返回 0 分）。 */
export function computeDailyCostSnapshot(params: {
  beijingDate: string;
  metrics: DailyHumanCostMetrics;
  syncIntervalSec: number;
  settlementCycleSec: number;
  evaluatedAt: number;
}): OpsDailyCostSnapshot {
  const humanDau = Math.max(0, Math.trunc(params.metrics.humanDau));
  const humanActiveCities = Math.max(0, Math.trunc(params.metrics.humanActiveCities));
  const activeRegions = Math.max(0, Math.trunc(params.metrics.activeRegions));
  const safeSyncInterval = Math.max(1, Math.trunc(params.syncIntervalSec));
  const safeSettleCycle = Math.max(1, Math.trunc(params.settlementCycleSec));

  const recordedSync = Math.max(0, Math.trunc(params.metrics.humanSyncCount));
  const humanSyncCount =
    recordedSync > 0 ? recordedSync : humanDau * Math.round(1_200 / safeSyncInterval);
  const settlementsPerDay = Math.max(1, Math.floor(86_400 / safeSettleCycle));
  const regionSettlements = activeRegions * settlementsPerDay;

  const syncFen = ceilDiv(humanSyncCount * 3_400, 300_000);
  const settlementFen = ceilDiv(regionSettlements * 5_000, 360_000);
  const dauFen = ceilDiv(humanDau * 5_100, 30_000);
  const cdnFen = ceilDiv(humanDau * 900, 30_000);
  const storageFen = ceilDiv(humanActiveCities * 300, 30_000);
  const dailyTotalFen = syncFen + settlementFen + dauFen + cdnFen + storageFen;

  return {
    beijingDate: params.beijingDate,
    humanDau,
    humanActiveCities,
    humanSyncCount,
    activeRegions,
    regionSettlements,
    syncFen,
    settlementFen,
    dauFen,
    cdnFen,
    storageFen,
    dailyTotalFen,
    evaluatedAt: params.evaluatedAt,
  };
}

function defaultBudgetConfig(nowMs: number): OpsBudgetConfig {
  return {
    floorCapFen: OPS_BUDGET_FLOOR_CAP_FEN,
    currentMonth: formatBeijingMonth(nowMs),
    currentCapFen: OPS_BUDGET_FLOOR_CAP_FEN,
    manualCapOverrideFen: null,
    revenueByMonth: {},
    warnRatio: DEFAULT_WARN_RATIO,
    updatedAt: nowMs,
  };
}

function trimRevenueByMonth(record: Record<string, number>): Record<string, number> {
  const entries = Object.entries(record)
    .filter(([, val]) => typeof val === 'number' && Number.isFinite(val) && val >= 0)
    .sort(([a], [b]) => (a < b ? 1 : a > b ? -1 : 0))
    .slice(0, MAX_REVENUE_MONTHS);
  const out: Record<string, number> = {};
  for (const [month, val] of entries) {
    out[month] = Math.trunc(val);
  }
  return out;
}

function readMinInt(value: unknown, min: number, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min
    ? Math.trunc(value)
    : fallback;
}

function readYearMonthOrFallback(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^\d{4}-\d{2}$/.test(value) ? value : fallback;
}

function readNullableString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function parseBudgetConfig(raw: unknown, nowMs: number): OpsBudgetConfig {
  const fallback = defaultBudgetConfig(nowMs);
  if (!isPlainRecord(raw)) return fallback;
  const floorCapFen = readMinInt(
    raw.floorCapFen,
    OPS_BUDGET_FLOOR_CAP_FEN,
    OPS_BUDGET_FLOOR_CAP_FEN,
  );
  const manualRaw = readMinInt(raw.manualCapOverrideFen, OPS_BUDGET_FLOOR_CAP_FEN, -1);
  const warnRatio =
    typeof raw.warnRatio === 'number' && raw.warnRatio > 0 && raw.warnRatio <= 1
      ? raw.warnRatio
      : DEFAULT_WARN_RATIO;
  return {
    floorCapFen,
    currentMonth: readYearMonthOrFallback(raw.currentMonth, fallback.currentMonth),
    currentCapFen: readMinInt(raw.currentCapFen, floorCapFen, floorCapFen),
    manualCapOverrideFen: manualRaw >= OPS_BUDGET_FLOOR_CAP_FEN ? manualRaw : null,
    revenueByMonth: isPlainRecord(raw.revenueByMonth)
      ? trimRevenueByMonth(raw.revenueByMonth as Record<string, number>)
      : {},
    warnRatio,
    updatedAt: readMinInt(raw.updatedAt, 0, nowMs),
  };
}

function defaultMonitorState(month: string): CostMonitorStateDoc {
  return {
    month,
    monthToDateFen: 0,
    projectedMonthlyFen: 0,
    lastEvaluatedDate: null,
    daysEvaluated: 0,
    autoPausedMonth: null,
    dailySnapshots: [],
  };
}

function parseMonitorState(raw: unknown, fallbackMonth: string): CostMonitorStateDoc {
  if (!isPlainRecord(raw)) return defaultMonitorState(fallbackMonth);
  const dailySnapshots = Array.isArray(raw.dailySnapshots)
    ? (raw.dailySnapshots as OpsDailyCostSnapshot[]).slice(-MAX_DAILY_SNAPSHOTS)
    : [];
  return {
    month: readYearMonthOrFallback(raw.month, fallbackMonth),
    monthToDateFen: readMinInt(raw.monthToDateFen, 0, 0),
    projectedMonthlyFen: readMinInt(raw.projectedMonthlyFen, 0, 0),
    lastEvaluatedDate: readNullableString(raw.lastEvaluatedDate),
    daysEvaluated: readMinInt(raw.daysEvaluated, 0, 0),
    autoPausedMonth: readNullableString(raw.autoPausedMonth),
    dailySnapshots,
  };
}

function parseFreeEnvConfig(raw: unknown, nowMs: number): OpsFreeEnvConfig {
  if (!isPlainRecord(raw)) {
    return {
      plan: 'paid',
      expiresAt: null,
      remindDaysBefore: DEFAULT_REMIND_DAYS_BEFORE,
      daysRemaining: null,
      updatedAt: nowMs,
    };
  }
  const plan: OpsFreeEnvPlan = raw.plan === 'free' ? 'free' : 'paid';
  const rawExpires = readMinInt(raw.expiresAt, 1, 0);
  const expiresAt = plan === 'free' && rawExpires > 0 ? rawExpires : null;
  const remindDaysBefore = Math.min(
    30,
    readMinInt(raw.remindDaysBefore, 1, DEFAULT_REMIND_DAYS_BEFORE),
  );
  const daysRemaining =
    plan === 'free' && expiresAt !== null ? Math.ceil((expiresAt - nowMs) / DAY_MS) : null;
  return {
    plan,
    expiresAt,
    remindDaysBefore,
    daysRemaining,
    updatedAt: readMinInt(raw.updatedAt, 0, nowMs),
  };
}

/** 读取当前预算配置（未持久化时返回默认 100 元下限配置）。 */
export async function readBudgetConfig(
  switchRepository: OpsSwitchRepository | undefined,
  nowMs: number,
): Promise<OpsBudgetConfig> {
  if (!switchRepository) return defaultBudgetConfig(nowMs);
  const doc = await switchRepository.getSwitch(COST_BUDGET_CONFIG_KEY);
  return parseBudgetConfig(doc?.value, nowMs);
}

/** 读取当前成本监控状态。 */
export async function readCostMonitorState(
  switchRepository: OpsSwitchRepository | undefined,
  fallbackMonth: string,
): Promise<CostMonitorStateDoc> {
  if (!switchRepository) return defaultMonitorState(fallbackMonth);
  const doc = await switchRepository.getSwitch(COST_MONITOR_STATE_KEY);
  return parseMonitorState(doc?.value, fallbackMonth);
}

/** 读取免费环境到期提醒配置（并计算当前剩余天数）。 */
export async function readFreeEnvConfig(
  switchRepository: OpsSwitchRepository | undefined,
  nowMs: number,
): Promise<OpsFreeEnvConfig> {
  if (!switchRepository) return parseFreeEnvConfig(undefined, nowMs);
  const doc = await switchRepository.getSwitch(FREE_ENV_CONFIG_KEY);
  return parseFreeEnvConfig(doc?.value, nowMs);
}

/** 构造对外返回的当月成本摘要。 */
export function buildCostSummary(
  budget: OpsBudgetConfig,
  state: CostMonitorStateDoc,
): OpsCostSummary {
  const sameMonth = state.month === budget.currentMonth;
  const monthToDateFen = sameMonth ? state.monthToDateFen : 0;
  const projectedMonthlyFen = sameMonth ? state.projectedMonthlyFen : 0;
  const daysEvaluated = sameMonth ? state.daysEvaluated : 0;
  const usageRatio =
    budget.currentCapFen > 0
      ? Math.round((monthToDateFen / budget.currentCapFen) * 10_000) / 10_000
      : 0;
  const latestDaily =
    state.dailySnapshots.length > 0
      ? (state.dailySnapshots[state.dailySnapshots.length - 1] ?? null)
      : null;
  return {
    month: budget.currentMonth,
    currentCapFen: budget.currentCapFen,
    monthToDateFen,
    projectedMonthlyFen,
    usageRatio,
    daysEvaluated,
    lastEvaluatedDate: state.lastEvaluatedDate,
    autoPausedMonth: state.autoPausedMonth,
    latestDaily,
  };
}

function computeWarnThresholdFen(budget: OpsBudgetConfig): number {
  const warnRatioBps = Math.round(budget.warnRatio * 10_000);
  return ceilDiv(budget.currentCapFen * warnRatioBps, 10_000);
}

function resolveRolloverCap(
  budget: OpsBudgetConfig,
  nextMonth: string,
): { nextCapFen: number; missingPrevMonth: string | null; prevRevenueFound: boolean } {
  const prevMonth = previousMonthOf(nextMonth);
  const prevRevenue = budget.revenueByMonth[prevMonth];
  if (prevRevenue !== undefined) {
    const candidate = budget.manualCapOverrideFen ?? prevRevenue;
    return {
      nextCapFen: Math.max(OPS_BUDGET_FLOOR_CAP_FEN, candidate),
      missingPrevMonth: null,
      prevRevenueFound: true,
    };
  }
  const fallbackCap = budget.manualCapOverrideFen ?? budget.currentCapFen;
  return {
    nextCapFen: Math.max(OPS_BUDGET_FLOOR_CAP_FEN, fallbackCap),
    missingPrevMonth: prevMonth,
    prevRevenueFound: false,
  };
}

interface BudgetRolloverCasResult {
  budget: OpsBudgetConfig;
  oldMonth: string;
  missingPrevMonth: string | null;
  resolvedPrevMonth: string | null;
}

async function syncRolloverAlerts(
  deps: OpsCostMonitorDeps,
  rollover: BudgetRolloverCasResult,
  oldStateMonth: string,
  targetMonth: string,
  triggeredAlerts: OpsAlertItem[],
): Promise<void> {
  const resolveIds: string[] = [];
  const expiredMonths = new Set<string>([rollover.oldMonth, oldStateMonth]);
  for (const month of expiredMonths) {
    if (month !== targetMonth) {
      resolveIds.push(`cost_near_limit:${month}`);
      resolveIds.push(`cost_limit_exceeded:${month}`);
    }
  }
  if (rollover.resolvedPrevMonth) {
    resolveIds.push(`ad_revenue_missing:${rollover.resolvedPrevMonth}`);
  }
  const upserts: UpsertAlertInput[] = rollover.missingPrevMonth
    ? [
        {
          id: `ad_revenue_missing:${rollover.missingPrevMonth}`,
          kind: 'ad_revenue_missing',
          severity: 'warn',
          message: `未找到 ${rollover.missingPrevMonth} 广告收入，本月沿用上限 ${(rollover.budget.currentCapFen / 100).toFixed(2)} 元，请通过 ops.setBudget 手动录入`,
          metrics: {
            missingMonth: rollover.missingPrevMonth,
            currentCapFen: rollover.budget.currentCapFen,
          },
        },
      ]
    : [];
  const outcome = await mutateAlertsBatch(deps, { resolveIds, upserts });
  for (const alert of outcome.upsertedAlerts) {
    triggeredAlerts.push(alert);
  }
}

function computeBudgetRolloverStep(
  raw: unknown,
  targetMonth: string,
  nowMs: number,
): SwitchCasStepResult<BudgetRolloverCasResult> {
  const current = parseBudgetConfig(raw, nowMs);
  if (targetMonth <= current.currentMonth) {
    return {
      nextValue: current,
      result: {
        budget: current,
        oldMonth: current.currentMonth,
        missingPrevMonth: null,
        resolvedPrevMonth: null,
      },
      changed: false,
    };
  }
  const rolled = resolveRolloverCap(current, targetMonth);
  const next: OpsBudgetConfig = {
    ...current,
    currentMonth: targetMonth,
    currentCapFen: rolled.nextCapFen,
    updatedAt: nowMs,
  };
  return {
    nextValue: next,
    result: {
      budget: next,
      oldMonth: current.currentMonth,
      missingPrevMonth: rolled.missingPrevMonth,
      resolvedPrevMonth: rolled.prevRevenueFound ? previousMonthOf(targetMonth) : null,
    },
    changed: true,
  };
}

async function ensureInitialBudgetConfig(
  deps: OpsCostMonitorDeps,
  anchorMonth: string,
): Promise<OpsBudgetConfig> {
  return mutateSwitchDocCas(
    deps.switchRepository,
    COST_BUDGET_CONFIG_KEY,
    deps.now,
    (raw, nowMs) => {
      if (isPlainRecord(raw)) {
        const parsed = parseBudgetConfig(raw, nowMs);
        return { nextValue: parsed, result: parsed, changed: false };
      }
      const initial: OpsBudgetConfig = {
        ...defaultBudgetConfig(nowMs),
        currentMonth: anchorMonth,
      };
      return { nextValue: initial, result: initial, changed: true };
    },
  );
}

async function loadOrInitBudgetAndState(
  deps: OpsCostMonitorDeps,
  calendarMonth: string,
  nowMs: number,
): Promise<{ budget: OpsBudgetConfig; state: CostMonitorStateDoc }> {
  if (!deps.switchRepository) {
    const budget = defaultBudgetConfig(nowMs);
    return { budget, state: defaultMonitorState(budget.currentMonth) };
  }
  const [rawBudgetDoc, rawStateDoc] = await Promise.all([
    deps.switchRepository.getSwitch(COST_BUDGET_CONFIG_KEY),
    deps.switchRepository.getSwitch(COST_MONITOR_STATE_KEY),
  ]);
  const persistedStateMonth = isPlainRecord(rawStateDoc?.value)
    ? readYearMonthOrFallback(rawStateDoc.value.month, calendarMonth)
    : null;
  const anchorMonth =
    persistedStateMonth !== null && persistedStateMonth < calendarMonth
      ? persistedStateMonth
      : calendarMonth;
  const budget = isPlainRecord(rawBudgetDoc?.value)
    ? parseBudgetConfig(rawBudgetDoc.value, nowMs)
    : await ensureInitialBudgetConfig(deps, anchorMonth);
  const state = parseMonitorState(rawStateDoc?.value, budget.currentMonth);
  return { budget, state };
}

async function rolloverBudgetAndStateToMonth(
  deps: OpsCostMonitorDeps,
  targetMonth: string,
  triggeredAlerts: OpsAlertItem[],
): Promise<{ budget: OpsBudgetConfig; state: CostMonitorStateDoc }> {
  const rollover = await mutateSwitchDocCas<BudgetRolloverCasResult>(
    deps.switchRepository,
    COST_BUDGET_CONFIG_KEY,
    deps.now,
    (raw, nowMs) => computeBudgetRolloverStep(raw, targetMonth, nowMs),
  );

  const stateOutcome = await mutateSwitchDocCas<{
    state: CostMonitorStateDoc;
    oldStateMonth: string;
  }>(deps.switchRepository, COST_MONITOR_STATE_KEY, deps.now, (raw) => {
    const current = parseMonitorState(raw, targetMonth);
    if (current.month === targetMonth) {
      return {
        nextValue: current,
        result: { state: current, oldStateMonth: current.month },
        changed: false,
      };
    }
    const next: CostMonitorStateDoc = {
      ...current,
      month: targetMonth,
      monthToDateFen: 0,
      projectedMonthlyFen: 0,
      daysEvaluated: 0,
      autoPausedMonth: null,
    };
    return {
      nextValue: next,
      result: { state: next, oldStateMonth: current.month },
      changed: true,
    };
  });

  await syncRolloverAlerts(
    deps,
    rollover,
    stateOutcome.oldStateMonth,
    targetMonth,
    triggeredAlerts,
  );
  return { budget: rollover.budget, state: stateOutcome.state };
}

function upsertSnapshotAndRecomputeMonth(
  state: CostMonitorStateDoc,
  snapshot: OpsDailyCostSnapshot,
): CostMonitorStateDoc {
  const withoutSameDay = state.dailySnapshots.filter((s) => s.beijingDate !== snapshot.beijingDate);
  const nextSnapshots = [...withoutSameDay, snapshot]
    .sort((a, b) => (a.beijingDate < b.beijingDate ? -1 : a.beijingDate > b.beijingDate ? 1 : 0))
    .slice(-MAX_DAILY_SNAPSHOTS);

  const monthPrefix = `${state.month}-`;
  const monthSnapshots = nextSnapshots.filter((s) => s.beijingDate.startsWith(monthPrefix));
  const monthToDateFen = monthSnapshots.reduce((sum, s) => sum + s.dailyTotalFen, 0);
  const daysEvaluated = monthSnapshots.length;
  const daysInMonth = daysInMonthOf(state.month);
  const projectedMonthlyFen =
    daysEvaluated > 0 ? ceilDiv(monthToDateFen * daysInMonth, daysEvaluated) : 0;
  const lastEvaluatedDate =
    state.lastEvaluatedDate === null || snapshot.beijingDate > state.lastEvaluatedDate
      ? snapshot.beijingDate
      : state.lastEvaluatedDate;

  return {
    ...state,
    monthToDateFen,
    projectedMonthlyFen,
    daysEvaluated,
    lastEvaluatedDate,
    dailySnapshots: nextSnapshots,
  };
}

function markAutoPausedMonth(
  deps: OpsCostMonitorDeps,
  month: string,
): Promise<CostMonitorStateDoc> {
  return mutateSwitchDocCas(deps.switchRepository, COST_MONITOR_STATE_KEY, deps.now, (raw) => {
    const current = parseMonitorState(raw, month);
    if (current.autoPausedMonth === month) {
      return { nextValue: current, result: current, changed: false };
    }
    const next: CostMonitorStateDoc = { ...current, autoPausedMonth: month };
    return { nextValue: next, result: next, changed: true };
  });
}

async function applyCostThresholds(
  deps: OpsCostMonitorDeps,
  budget: OpsBudgetConfig,
  state: CostMonitorStateDoc,
  triggeredAlerts: OpsAlertItem[],
): Promise<CostMonitorStateDoc> {
  const month = state.month;
  const warnThresholdFen = computeWarnThresholdFen(budget);
  const nearId = `cost_near_limit:${month}`;
  const exceededId = `cost_limit_exceeded:${month}`;
  const sharedMetrics = {
    month,
    monthToDateFen: state.monthToDateFen,
    projectedMonthlyFen: state.projectedMonthlyFen,
    currentCapFen: budget.currentCapFen,
  };

  if (state.monthToDateFen >= budget.currentCapFen) {
    await deps.setOpsSwitch('new_player_paused', true);
    const updatedState = await markAutoPausedMonth(deps, month);
    const outcome = await mutateAlertsBatch(deps, {
      resolveIds: [nearId],
      upserts: [
        {
          id: exceededId,
          kind: 'cost_limit_exceeded',
          severity: 'critical',
          message: `本月累计估算费用 ${(state.monthToDateFen / 100).toFixed(2)} 元已达上限 ${(budget.currentCapFen / 100).toFixed(2)} 元，已自动开启 new_player_paused`,
          metrics: sharedMetrics,
        },
      ],
    });
    for (const alert of outcome.upsertedAlerts) triggeredAlerts.push(alert);
    return updatedState;
  }

  if (Math.max(state.monthToDateFen, state.projectedMonthlyFen) >= warnThresholdFen) {
    const outcome = await mutateAlertsBatch(deps, {
      resolveIds: [exceededId],
      upserts: [
        {
          id: nearId,
          kind: 'cost_near_limit',
          severity: 'warn',
          message: `本月费用接近上限：累计 ${(state.monthToDateFen / 100).toFixed(2)} 元、全月预测 ${(state.projectedMonthlyFen / 100).toFixed(2)} 元（上限 ${(budget.currentCapFen / 100).toFixed(2)} 元）`,
          metrics: sharedMetrics,
        },
      ],
    });
    for (const alert of outcome.upsertedAlerts) triggeredAlerts.push(alert);
    return state;
  }

  await mutateAlertsBatch(deps, { resolveIds: [nearId, exceededId] });
  return state;
}

/** 检查免费云环境到期状态：7/3/1/<=0 天触发提醒并支持切付费自动清除。 */
export async function evaluateFreeEnvExpiry(
  deps: OpsAlertsDeps,
  nowMs: number,
  triggeredAlerts: OpsAlertItem[],
  preloadedFreeEnv?: OpsFreeEnvConfig,
): Promise<OpsFreeEnvConfig> {
  const freeEnv = preloadedFreeEnv ?? (await readFreeEnvConfig(deps.switchRepository, nowMs));
  if (freeEnv.plan !== 'free' || freeEnv.expiresAt === null) {
    await mutateAlertsBatch(deps, { resolvePrefixes: [{ prefix: 'free_env_expiring:' }] });
    return freeEnv;
  }
  const daysLeft = Math.ceil((freeEnv.expiresAt - nowMs) / DAY_MS);
  if (daysLeft > freeEnv.remindDaysBefore) {
    await mutateAlertsBatch(deps, { resolvePrefixes: [{ prefix: 'free_env_expiring:' }] });
    return freeEnv;
  }

  const today = formatBeijingDate(nowMs);
  const alertId = `free_env_expiring:${today}`;
  const severity = daysLeft <= 0 ? 'critical' : 'warn';
  const isMilestone = daysLeft <= 0 || FREE_ENV_MILESTONE_DAYS.has(daysLeft);
  const message =
    daysLeft <= 0
      ? `免费云环境已到期（已超期 ${String(Math.abs(daysLeft))} 天），请立即转为付费环境`
      : `免费云环境将于 ${String(daysLeft)} 天后到期，请尽快转为付费环境`;

  const outcome = await mutateAlertsBatch(deps, {
    resolvePrefixes: [{ prefix: 'free_env_expiring:', excludeId: alertId }],
    upserts: [
      {
        id: alertId,
        kind: 'free_env_expiring',
        severity,
        message,
        metrics: { daysRemaining: daysLeft, expiresAt: freeEnv.expiresAt },
        notifyOnCreate: (priorAlerts) =>
          isMilestone || !priorAlerts.some((a) => a.id.startsWith('free_env_expiring:')),
      },
    ],
  });
  for (const alert of outcome.upsertedAlerts) triggeredAlerts.push(alert);
  return freeEnv;
}

function shouldApplyCostThresholds(params: {
  targetMonth: string;
  calendarMonth: string;
  stateMonth: string;
  snapshotDate: string;
  previousLastEvaluatedDate: string | null;
  force: boolean;
}): boolean {
  if (params.targetMonth !== params.calendarMonth || params.targetMonth !== params.stateMonth) {
    return false;
  }
  return (
    params.force ||
    params.previousLastEvaluatedDate === null ||
    params.snapshotDate >= params.previousLastEvaluatedDate
  );
}

interface SingleDayCostEvaluationParams {
  budget: OpsBudgetConfig;
  targetDate: string;
  calendarMonth: string;
  force: boolean;
  nowMs: number;
  triggeredAlerts: OpsAlertItem[];
  precomputedMetrics?: DailyHumanCostMetrics;
}

const ZERO_HUMAN_COST_METRICS: DailyHumanCostMetrics = {
  humanDau: 0,
  humanActiveCities: 0,
  humanSyncCount: 0,
  activeRegions: 0,
};

function resolveDailyMetrics(
  deps: OpsCostMonitorDeps,
  targetDate: string,
  precomputedMetrics?: DailyHumanCostMetrics,
): Promise<DailyHumanCostMetrics> {
  if (precomputedMetrics) return Promise.resolve(precomputedMetrics);
  if (!deps.loadDailyHumanCostMetrics) return Promise.resolve(ZERO_HUMAN_COST_METRICS);
  const { dayStartMs, dayEndMs } = beijingDateRangeMs(targetDate);
  return deps.loadDailyHumanCostMetrics({ beijingDate: targetDate, dayStartMs, dayEndMs });
}

async function runSingleDayCostEvaluation(
  deps: OpsCostMonitorDeps,
  params: SingleDayCostEvaluationParams,
): Promise<{ snapshot: OpsDailyCostSnapshot; state: CostMonitorStateDoc }> {
  const [syncIntervalSec, settlementCycleSec, metrics] = await Promise.all([
    deps.getSyncIntervalSec(),
    deps.getSettlementCycleSec(),
    resolveDailyMetrics(deps, params.targetDate, params.precomputedMetrics),
  ]);
  const snapshot = computeDailyCostSnapshot({
    beijingDate: params.targetDate,
    metrics,
    syncIntervalSec,
    settlementCycleSec,
    evaluatedAt: params.nowMs,
  });
  const { state: updatedState, previousLastEvaluatedDate } = await mutateSwitchDocCas(
    deps.switchRepository,
    COST_MONITOR_STATE_KEY,
    deps.now,
    (raw) => {
      const current = parseMonitorState(raw, params.budget.currentMonth);
      const updated = upsertSnapshotAndRecomputeMonth(current, snapshot);
      return {
        nextValue: updated,
        result: { state: updated, previousLastEvaluatedDate: current.lastEvaluatedDate },
        changed: true,
      };
    },
  );
  const shouldApplyThresholds = shouldApplyCostThresholds({
    targetMonth: params.targetDate.slice(0, 7),
    calendarMonth: params.calendarMonth,
    stateMonth: updatedState.month,
    snapshotDate: snapshot.beijingDate,
    previousLastEvaluatedDate,
    force: params.force,
  });
  const finalState = shouldApplyThresholds
    ? await applyCostThresholds(deps, params.budget, updatedState, params.triggeredAlerts)
    : updatedState;
  return { snapshot, state: finalState };
}

async function rolloverIfBehindMonth(
  deps: OpsCostMonitorDeps,
  current: { budget: OpsBudgetConfig; state: CostMonitorStateDoc },
  targetMonth: string,
  triggeredAlerts: OpsAlertItem[],
): Promise<{ budget: OpsBudgetConfig; state: CostMonitorStateDoc }> {
  if (targetMonth <= current.budget.currentMonth && targetMonth <= current.state.month) {
    return current;
  }
  return rolloverBudgetAndStateToMonth(deps, targetMonth, triggeredAlerts);
}

/** 执行单日成本估算、月度结转、80%/100% 阈值保护与免费环境到期检查。 */
export async function evaluateDailyCostAndFreeEnv(
  deps: OpsCostMonitorDeps,
  options: {
    beijingDate?: string;
    force?: boolean;
    nowMs?: number;
    precomputedMetrics?: DailyHumanCostMetrics;
  } = {},
): Promise<EvaluateDailyCostResult> {
  const nowMs = options.nowMs ?? deps.now();
  const todayDate = formatBeijingDate(nowMs);
  const targetDate = options.beijingDate ?? previousBeijingDate(nowMs);
  if (targetDate >= todayDate) {
    throw new AppError('BAD_REQUEST', '仅支持估算已完结的北京时间自然日');
  }

  const calendarMonth = todayDate.slice(0, 7);
  const targetMonth = targetDate.slice(0, 7);
  const cappedTargetMonth = targetMonth < calendarMonth ? targetMonth : calendarMonth;
  const triggeredAlerts: OpsAlertItem[] = [];

  let current = await loadOrInitBudgetAndState(deps, calendarMonth, nowMs);
  current = await rolloverIfBehindMonth(deps, current, cappedTargetMonth, triggeredAlerts);

  let evaluated = false;
  let snapshot: OpsDailyCostSnapshot | null =
    current.state.dailySnapshots.find((s) => s.beijingDate === targetDate) ?? null;

  if (options.force === true || current.state.lastEvaluatedDate !== targetDate) {
    const evalOut = await runSingleDayCostEvaluation(deps, {
      budget: current.budget,
      targetDate,
      calendarMonth,
      force: options.force === true,
      nowMs,
      triggeredAlerts,
      precomputedMetrics: options.precomputedMetrics,
    });
    snapshot = evalOut.snapshot;
    current = { budget: current.budget, state: evalOut.state };
    evaluated = true;
  }

  current = await rolloverIfBehindMonth(deps, current, calendarMonth, triggeredAlerts);
  await evaluateFreeEnvExpiry(deps, nowMs, triggeredAlerts);
  return {
    evaluated,
    snapshot,
    cost: buildCostSummary(current.budget, current.state),
    budget: current.budget,
    triggeredAlerts,
  };
}

function computeUpdatedBudgetCap(
  current: OpsBudgetConfig,
  nextRevenue: Record<string, number>,
  nextManualOverride: number | null,
  input: SetBudgetInput,
): number {
  if (nextManualOverride !== null) {
    return Math.max(OPS_BUDGET_FLOOR_CAP_FEN, nextManualOverride);
  }
  const prevMonth = previousMonthOf(current.currentMonth);
  const prevRev = nextRevenue[prevMonth];
  if (prevRev !== undefined) {
    return Math.max(OPS_BUDGET_FLOOR_CAP_FEN, prevRev);
  }
  if (input.manualCapOverrideFen === null) {
    return OPS_BUDGET_FLOOR_CAP_FEN;
  }
  return Math.max(OPS_BUDGET_FLOOR_CAP_FEN, current.currentCapFen);
}

/** 维护者录入月度广告收入或覆盖月度预算上限（使用 CAS 条件更新并自动解除已满足的告警）。 */
export async function executeSetBudgetConfig(
  deps: OpsAlertsDeps,
  input: SetBudgetInput,
): Promise<OpsSetBudgetResult> {
  if (
    input.manualCapOverrideFen !== undefined &&
    input.manualCapOverrideFen !== null &&
    input.manualCapOverrideFen < OPS_BUDGET_FLOOR_CAP_FEN
  ) {
    throw new AppError('BAD_REQUEST', '月度成本上限不得低于 100 元（10000 分）');
  }
  if (input.adRevenueFen !== undefined && input.adRevenueFen < 0) {
    throw new AppError('BAD_REQUEST', '广告收入不得为负数');
  }

  const budget = await mutateSwitchDocCas(
    deps.switchRepository,
    COST_BUDGET_CONFIG_KEY,
    deps.now,
    (raw, nowMs) => {
      const current = parseBudgetConfig(raw, nowMs);
      const nextRevenueRaw = { ...current.revenueByMonth };
      if (input.month !== undefined && input.adRevenueFen !== undefined) {
        nextRevenueRaw[input.month] = Math.trunc(input.adRevenueFen);
      }
      const nextRevenue = trimRevenueByMonth(nextRevenueRaw);
      const nextManualOverride =
        input.manualCapOverrideFen !== undefined
          ? input.manualCapOverrideFen
          : current.manualCapOverrideFen;
      const nextCapFen = computeUpdatedBudgetCap(current, nextRevenue, nextManualOverride, input);
      const next: OpsBudgetConfig = {
        ...current,
        currentCapFen: nextCapFen,
        manualCapOverrideFen: nextManualOverride,
        revenueByMonth: nextRevenue,
        updatedAt: nowMs,
      };
      return { nextValue: next, result: next, changed: true };
    },
  );

  const resolveIds: string[] = [];
  if (input.month !== undefined) {
    resolveIds.push(`ad_revenue_missing:${input.month}`);
  }
  const state = await readCostMonitorState(deps.switchRepository, budget.currentMonth);
  if (state.month === budget.currentMonth) {
    if (state.monthToDateFen < budget.currentCapFen) {
      resolveIds.push(`cost_limit_exceeded:${budget.currentMonth}`);
    }
    if (
      Math.max(state.monthToDateFen, state.projectedMonthlyFen) < computeWarnThresholdFen(budget)
    ) {
      resolveIds.push(`cost_near_limit:${budget.currentMonth}`);
    }
  }
  await mutateAlertsBatch(deps, { resolveIds });
  return { budget, updatedAt: budget.updatedAt };
}

/** 维护者配置免费环境到期日或标记已转为付费环境。 */
export async function executeSetFreeEnvConfig(
  deps: OpsAlertsDeps,
  input: SetFreeEnvInput,
): Promise<OpsSetFreeEnvResult> {
  if (!deps.switchRepository) {
    throw new AppError('INTERNAL', 'switchRepository 未配置');
  }
  if (input.plan === 'free' && (typeof input.expiresAt !== 'number' || input.expiresAt <= 0)) {
    throw new AppError('BAD_REQUEST', 'plan 为 free 时必须提供有效的 expiresAt');
  }
  const nowMs = deps.now();
  const stored = {
    plan: input.plan,
    expiresAt: input.plan === 'paid' ? null : Math.trunc(input.expiresAt ?? 0),
    remindDaysBefore:
      input.remindDaysBefore !== undefined
        ? Math.max(1, Math.min(30, Math.trunc(input.remindDaysBefore)))
        : DEFAULT_REMIND_DAYS_BEFORE,
    updatedAt: nowMs,
  };
  await deps.switchRepository.setSwitch(FREE_ENV_CONFIG_KEY, stored, nowMs);
  const preloadedFreeEnv = parseFreeEnvConfig(stored, nowMs);
  const freeEnv = await evaluateFreeEnvExpiry(deps, nowMs, [], preloadedFreeEnv);
  return { freeEnv, updatedAt: nowMs };
}
