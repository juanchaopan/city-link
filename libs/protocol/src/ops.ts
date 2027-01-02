import { z } from 'zod';
import {
  adGrantPurposeSchema,
  adModeSchema,
  maintenanceStatusSchema,
  MAX_REQUEST_STRING_LENGTH,
  nonNegIntSchema,
  PROTOCOL_VERSION,
  requestEnvelopeSchema,
  requestIdSchema,
  sha256HexSchema,
  shortTextSchema,
} from './base';

/** 月度成本保护最低下限（单位：分，100 元 = 10,000 分）。 */
export const OPS_BUDGET_FLOOR_CAP_FEN = 10_000;

/** 单次 `ops.ackAlerts` 最多确认的告警 ID 数量。 */
export const OPS_MAX_ACK_ALERT_IDS = 50;

const ADMIN_ACTOR_PATTERN = /^(?:admin|bot:[A-Za-z0-9_-]{1,32})$/;
const ADMIN_NONCE_PATTERN = /^[A-Za-z0-9_-]{8,64}$/;
const YEAR_MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const BEIJING_DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;

function isValidCalendarDate(dateText: string): boolean {
  if (!BEIJING_DATE_PATTERN.test(dateText)) return false;
  const parts = dateText.split('-');
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  return (
    parsed.getUTCFullYear() === year &&
    parsed.getUTCMonth() === month - 1 &&
    parsed.getUTCDate() === day
  );
}

/** 合法的 `YYYY-MM` 月份键。 */
export const yearMonthSchema = z.string().regex(YEAR_MONTH_PATTERN);
export type YearMonth = z.infer<typeof yearMonthSchema>;

/** 合法的北京时间日历日期 `YYYY-MM-DD`。 */
export const beijingDateSchema = z
  .string()
  .regex(BEIJING_DATE_PATTERN)
  .refine(isValidCalendarDate, { error: '日期不是合法的日历日期' });
export type BeijingDate = z.infer<typeof beijingDateSchema>;

/** 无 `openid` 管理通道与机器人通道共用的 HMAC-SHA256 鉴权载荷。 */
export const adminAuthSchema = z.object({
  actor: z.string().regex(ADMIN_ACTOR_PATTERN),
  timestamp: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  nonce: z.string().regex(ADMIN_NONCE_PATTERN),
  signature: sha256HexSchema,
});
export type AdminAuth = z.infer<typeof adminAuthSchema>;

/** 白名单允许通过 `ops.setSwitch` 读写的全部 15 个运营开关键名。 */
export const opsSwitchKeySchema = z.enum([
  'new_player_paused',
  'invite_enabled',
  'settlement_enabled',
  'settlement_cycle_sec',
  'ad_enabled',
  'ad_mode',
  'ad_free_grant_enabled',
  'ad_free_grant_limits',
  'ad_disabled_purposes',
  'pause_border_deadlines',
  'sync_interval_sec',
  'tutorial_enabled',
  'rate_limit_per_min',
  'maintenance',
  'min_client_version',
]);
export type OpsSwitchKey = z.infer<typeof opsSwitchKeySchema>;

/** `pause_border_deadlines` 开关结构化值。 */
export const opsPauseBorderDeadlinesValueSchema = z.object({
  active: z.boolean(),
  pausedAt: nonNegIntSchema.nullable(),
});
export type OpsPauseBorderDeadlinesValue = z.infer<typeof opsPauseBorderDeadlinesValueSchema>;

/** `ad_free_grant_limits` 开关允许配置的 6 个限次触点每日上限。 */
export const opsFreeGrantLimitsInputSchema = z
  .object({
    video_money: nonNegIntSchema.optional(),
    speed_up_construction: nonNegIntSchema.optional(),
    reroll_slot: nonNegIntSchema.optional(),
    double_offline: nonNegIntSchema.optional(),
    extend_offline: nonNegIntSchema.optional(),
    double_level_reward: nonNegIntSchema.optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    error: 'ad_free_grant_limits 至少需指定一个触点上限',
  });
export type OpsFreeGrantLimitsInput = z.infer<typeof opsFreeGrantLimitsInputSchema>;

const opsSwitchValueSchemas: Readonly<Record<OpsSwitchKey, z.ZodType>> = {
  new_player_paused: z.boolean(),
  invite_enabled: z.boolean(),
  settlement_enabled: z.boolean(),
  settlement_cycle_sec: z.number().int().min(60).max(86_400),
  ad_enabled: z.boolean(),
  ad_mode: adModeSchema,
  ad_free_grant_enabled: z.boolean(),
  ad_free_grant_limits: opsFreeGrantLimitsInputSchema,
  ad_disabled_purposes: z
    .array(adGrantPurposeSchema)
    .refine((arr) => !arr.includes('end_city'), { error: 'end_city 不可被禁用' }),
  pause_border_deadlines: z.union([z.boolean(), opsPauseBorderDeadlinesValueSchema]),
  sync_interval_sec: z.number().int().min(15).max(3_600),
  tutorial_enabled: z.boolean(),
  rate_limit_per_min: z.number().int().min(10).max(6_000),
  maintenance: z.union([z.boolean(), maintenanceStatusSchema]),
  min_client_version: z.union([z.null(), z.number().int().min(0).max(PROTOCOL_VERSION)]),
};

/** 按开关键名强校验 `ops.setSwitch` 的取值类型与上下界。 */
export function safeParseOpsSwitchValue(
  key: OpsSwitchKey,
  value: unknown,
): { success: true; data: unknown } | { success: false; error: z.ZodError } {
  return opsSwitchValueSchemas[key].safeParse(value);
}

/** 全部 15 个运营开关的当前生效快照。 */
export const opsSwitchesSnapshotSchema = z.object({
  new_player_paused: z.boolean(),
  invite_enabled: z.boolean(),
  settlement_enabled: z.boolean(),
  settlement_cycle_sec: z.number().int().min(60).max(86_400),
  ad_enabled: z.boolean(),
  ad_mode: adModeSchema,
  ad_free_grant_enabled: z.boolean(),
  ad_free_grant_limits: z.record(shortTextSchema, nonNegIntSchema),
  ad_disabled_purposes: z.array(adGrantPurposeSchema),
  pause_border_deadlines: opsPauseBorderDeadlinesValueSchema,
  sync_interval_sec: z.number().int().min(15).max(3_600),
  tutorial_enabled: z.boolean(),
  rate_limit_per_min: z.number().int().min(10).max(6_000),
  maintenance: maintenanceStatusSchema,
  min_client_version: nonNegIntSchema.nullable(),
});
export type OpsSwitchesSnapshot = z.infer<typeof opsSwitchesSnapshotSchema>;

/** 月度成本保护预算与广告收入配置（`cost_budget_config`）。 */
export const opsBudgetConfigSchema = z.object({
  floorCapFen: z.number().int().min(OPS_BUDGET_FLOOR_CAP_FEN),
  currentMonth: yearMonthSchema,
  currentCapFen: z.number().int().min(OPS_BUDGET_FLOOR_CAP_FEN),
  manualCapOverrideFen: z.number().int().min(OPS_BUDGET_FLOOR_CAP_FEN).nullable(),
  revenueByMonth: z.record(yearMonthSchema, nonNegIntSchema),
  warnRatio: z.number().gt(0).lte(1),
  updatedAt: nonNegIntSchema,
});
export type OpsBudgetConfig = z.infer<typeof opsBudgetConfigSchema>;

/** 单日真实人类玩家分项成本估算快照（单位：分）。 */
export const opsDailyCostSnapshotSchema = z.object({
  beijingDate: beijingDateSchema,
  humanDau: nonNegIntSchema,
  humanActiveCities: nonNegIntSchema,
  humanSyncCount: nonNegIntSchema,
  activeRegions: nonNegIntSchema,
  regionSettlements: nonNegIntSchema,
  syncFen: nonNegIntSchema,
  settlementFen: nonNegIntSchema,
  dauFen: nonNegIntSchema,
  cdnFen: nonNegIntSchema,
  storageFen: nonNegIntSchema,
  dailyTotalFen: nonNegIntSchema,
  evaluatedAt: nonNegIntSchema,
});
export type OpsDailyCostSnapshot = z.infer<typeof opsDailyCostSnapshotSchema>;

/** 当月累计与全月预测费用摘要。 */
export const opsCostSummarySchema = z.object({
  month: yearMonthSchema,
  currentCapFen: z.number().int().min(OPS_BUDGET_FLOOR_CAP_FEN),
  monthToDateFen: nonNegIntSchema,
  projectedMonthlyFen: nonNegIntSchema,
  usageRatio: z.number().min(0),
  daysEvaluated: nonNegIntSchema,
  lastEvaluatedDate: beijingDateSchema.nullable(),
  autoPausedMonth: yearMonthSchema.nullable(),
  latestDaily: opsDailyCostSnapshotSchema.nullable(),
});
export type OpsCostSummary = z.infer<typeof opsCostSummarySchema>;

/** 云环境套餐类型。 */
export const opsFreeEnvPlanSchema = z.enum(['free', 'paid']);
export type OpsFreeEnvPlan = z.infer<typeof opsFreeEnvPlanSchema>;

/** 免费云环境到期提醒配置（`free_env_config`）。 */
export const opsFreeEnvConfigSchema = z.object({
  plan: opsFreeEnvPlanSchema,
  expiresAt: nonNegIntSchema.nullable(),
  remindDaysBefore: z.number().int().min(1).max(30),
  daysRemaining: z.number().int().nullable().optional(),
  updatedAt: nonNegIntSchema,
});
export type OpsFreeEnvConfig = z.infer<typeof opsFreeEnvConfigSchema>;

/** 运营告警级别。 */
export const opsAlertSeveritySchema = z.enum(['warn', 'critical']);
export type OpsAlertSeverity = z.infer<typeof opsAlertSeveritySchema>;

/** 运营告警种类。 */
export const opsAlertKindSchema = z.enum([
  'cost_near_limit',
  'cost_limit_exceeded',
  'ad_revenue_missing',
  'free_env_expiring',
  'settlement_delay',
  'job_failure',
]);
export type OpsAlertKind = z.infer<typeof opsAlertKindSchema>;

const opsAlertMetricValueSchema = z.union([
  z.string().max(MAX_REQUEST_STRING_LENGTH),
  z.number(),
  z.boolean(),
  z.null(),
]);

/** 单条活动运营告警记录。 */
export const opsAlertItemSchema = z.object({
  id: requestIdSchema,
  kind: opsAlertKindSchema,
  severity: opsAlertSeveritySchema,
  message: z.string().min(1).max(512),
  firstSeenAt: nonNegIntSchema,
  lastSeenAt: nonNegIntSchema,
  count: z.number().int().positive(),
  acknowledgedAt: nonNegIntSchema.nullable(),
  metrics: z.record(shortTextSchema, opsAlertMetricValueSchema).optional(),
});
export type OpsAlertItem = z.infer<typeof opsAlertItemSchema>;

/** 失败的 `job_queue` 任务条目摘要。 */
export const opsFailedJobItemSchema = z.object({
  id: requestIdSchema,
  kind: shortTextSchema,
  key: requestIdSchema,
  retries: nonNegIntSchema,
  step: nonNegIntSchema,
  updatedAt: nonNegIntSchema,
});
export type OpsFailedJobItem = z.infer<typeof opsFailedJobItemSchema>;

/** `job_queue` 运行统计摘要。 */
export const opsJobSummarySchema = z.object({
  pendingCount: nonNegIntSchema,
  runningCount: nonNegIntSchema,
  failedCount: nonNegIntSchema,
  retryingCount: nonNegIntSchema,
  failedJobs: z.array(opsFailedJobItemSchema),
});
export type OpsJobSummary = z.infer<typeof opsJobSummarySchema>;

/** 地区结算延迟健康摘要。 */
export const opsSettlementHealthSchema = z.object({
  settlementEnabled: z.boolean(),
  settlementCycleSec: z.number().int().positive(),
  delayThresholdCycles: z.number().int().positive(),
  delayedRegionCount: nonNegIntSchema,
  maxDelaySec: nonNegIntSchema,
  lastCheckedAt: nonNegIntSchema.nullable(),
});
export type OpsSettlementHealth = z.infer<typeof opsSettlementHealthSchema>;

const opsAdminRequestBaseSchema = requestEnvelopeSchema.extend({
  adminAuth: adminAuthSchema,
});

/** `ops.getStatus` 请求与响应。 */
export const opsGetStatusRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.getStatus'),
});
export type OpsGetStatusRequest = z.infer<typeof opsGetStatusRequestSchema>;

export const opsGetStatusResultSchema = z.object({
  serverTime: nonNegIntSchema,
  switches: opsSwitchesSnapshotSchema,
  budget: opsBudgetConfigSchema,
  cost: opsCostSummarySchema,
  freeEnv: opsFreeEnvConfigSchema,
  activeAlerts: z.array(opsAlertItemSchema),
  settlementHealth: opsSettlementHealthSchema,
  jobs: opsJobSummarySchema,
});
export type OpsGetStatusResult = z.infer<typeof opsGetStatusResultSchema>;

const opsSetSwitchRawRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.setSwitch'),
  key: opsSwitchKeySchema,
  value: z.unknown(),
});

function refineSetSwitch(
  data: z.infer<typeof opsSetSwitchRawRequestSchema>,
  ctx: z.RefinementCtx,
): void {
  const checked = safeParseOpsSwitchValue(data.key, data.value);
  if (!checked.success) {
    for (const issue of checked.error.issues) {
      ctx.addIssue({
        code: 'custom',
        path: ['value', ...issue.path],
        message: issue.message,
      });
    }
  }
}

/** `ops.setSwitch` 请求与响应。 */
export const opsSetSwitchRequestSchema = opsSetSwitchRawRequestSchema.superRefine(refineSetSwitch);
export type OpsSetSwitchRequest = z.infer<typeof opsSetSwitchRequestSchema>;

export const opsSetSwitchResultSchema = z.object({
  key: opsSwitchKeySchema,
  value: z.unknown(),
  updatedAt: nonNegIntSchema,
});
export type OpsSetSwitchResult = z.infer<typeof opsSetSwitchResultSchema>;

const opsSetBudgetRawRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.setBudget'),
  month: yearMonthSchema.optional(),
  adRevenueFen: nonNegIntSchema.optional(),
  manualCapOverrideFen: z.number().int().min(OPS_BUDGET_FLOOR_CAP_FEN).nullable().optional(),
});

function refineSetBudget(
  data: z.infer<typeof opsSetBudgetRawRequestSchema>,
  ctx: z.RefinementCtx,
): void {
  const hasMonth = data.month !== undefined;
  const hasRevenue = data.adRevenueFen !== undefined;
  if (hasMonth !== hasRevenue) {
    ctx.addIssue({
      code: 'custom',
      path: hasMonth ? ['adRevenueFen'] : ['month'],
      message: 'month 与 adRevenueFen 必须成对提供',
    });
  }
  if (!hasMonth && data.manualCapOverrideFen === undefined) {
    ctx.addIssue({
      code: 'custom',
      path: ['manualCapOverrideFen'],
      message: '必须提供 month+adRevenueFen 或 manualCapOverrideFen',
    });
  }
}

/** `ops.setBudget` 请求与响应。 */
export const opsSetBudgetRequestSchema = opsSetBudgetRawRequestSchema.superRefine(refineSetBudget);
export type OpsSetBudgetRequest = z.infer<typeof opsSetBudgetRequestSchema>;

export const opsSetBudgetResultSchema = z.object({
  budget: opsBudgetConfigSchema,
  updatedAt: nonNegIntSchema,
});
export type OpsSetBudgetResult = z.infer<typeof opsSetBudgetResultSchema>;

const opsSetFreeEnvRawRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.setFreeEnv'),
  plan: opsFreeEnvPlanSchema,
  expiresAt: nonNegIntSchema.nullable().optional(),
  remindDaysBefore: z.number().int().min(1).max(30).optional(),
});

function refineSetFreeEnv(
  data: z.infer<typeof opsSetFreeEnvRawRequestSchema>,
  ctx: z.RefinementCtx,
): void {
  if (data.plan === 'free' && (typeof data.expiresAt !== 'number' || data.expiresAt <= 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['expiresAt'],
      message: 'plan 为 free 时必须提供有效的 expiresAt',
    });
  }
}

/** `ops.setFreeEnv` 请求与响应。 */
export const opsSetFreeEnvRequestSchema =
  opsSetFreeEnvRawRequestSchema.superRefine(refineSetFreeEnv);
export type OpsSetFreeEnvRequest = z.infer<typeof opsSetFreeEnvRequestSchema>;

export const opsSetFreeEnvResultSchema = z.object({
  freeEnv: opsFreeEnvConfigSchema,
  updatedAt: nonNegIntSchema,
});
export type OpsSetFreeEnvResult = z.infer<typeof opsSetFreeEnvResultSchema>;

const opsAckAlertsRawRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.ackAlerts'),
  alertIds: z.array(requestIdSchema).min(1).max(OPS_MAX_ACK_ALERT_IDS).optional(),
  all: z.literal(true).optional(),
});

function refineAckAlerts(
  data: z.infer<typeof opsAckAlertsRawRequestSchema>,
  ctx: z.RefinementCtx,
): void {
  if (data.all !== true && (!data.alertIds || data.alertIds.length === 0)) {
    ctx.addIssue({
      code: 'custom',
      path: ['alertIds'],
      message: '必须提供 alertIds 或 all: true',
    });
  }
}

/** `ops.ackAlerts` 请求与响应。 */
export const opsAckAlertsRequestSchema = opsAckAlertsRawRequestSchema.superRefine(refineAckAlerts);
export type OpsAckAlertsRequest = z.infer<typeof opsAckAlertsRequestSchema>;

export const opsAckAlertsResultSchema = z.object({
  acknowledgedCount: nonNegIntSchema,
  activeAlerts: z.array(opsAlertItemSchema),
});
export type OpsAckAlertsResult = z.infer<typeof opsAckAlertsResultSchema>;

/** `ops.retryJob` 请求与响应。 */
export const opsRetryJobRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.retryJob'),
  jobId: requestIdSchema,
});
export type OpsRetryJobRequest = z.infer<typeof opsRetryJobRequestSchema>;

export const opsRetryJobResultSchema = z.object({
  jobId: requestIdSchema,
  state: z.literal('pending'),
  updatedAt: nonNegIntSchema,
});
export type OpsRetryJobResult = z.infer<typeof opsRetryJobResultSchema>;

/** `ops.runCostCheck` 请求与响应。 */
export const opsRunCostCheckRequestSchema = opsAdminRequestBaseSchema.extend({
  action: z.literal('ops.runCostCheck'),
  beijingDate: beijingDateSchema.optional(),
  force: z.boolean().optional(),
});
export type OpsRunCostCheckRequest = z.infer<typeof opsRunCostCheckRequestSchema>;

export const opsRunCostCheckResultSchema = z.object({
  serverTime: nonNegIntSchema,
  evaluated: z.boolean(),
  snapshot: opsDailyCostSnapshotSchema.nullable(),
  cost: opsCostSummarySchema,
  budget: opsBudgetConfigSchema,
  triggeredAlerts: z.array(opsAlertItemSchema),
});
export type OpsRunCostCheckResult = z.infer<typeof opsRunCostCheckResultSchema>;

/** 无 `openid` 管理通道受理的全部 7 个 `ops.*` 管理动作联合校验 Schema。 */
export const opsAdminRequestSchema = z
  .discriminatedUnion('action', [
    opsGetStatusRequestSchema,
    opsSetSwitchRawRequestSchema,
    opsSetBudgetRawRequestSchema,
    opsSetFreeEnvRawRequestSchema,
    opsAckAlertsRawRequestSchema,
    opsRetryJobRequestSchema,
    opsRunCostCheckRequestSchema,
  ])
  .superRefine((data, ctx) => {
    if (data.action === 'ops.setSwitch') refineSetSwitch(data, ctx);
    else if (data.action === 'ops.setBudget') refineSetBudget(data, ctx);
    else if (data.action === 'ops.setFreeEnv') refineSetFreeEnv(data, ctx);
    else if (data.action === 'ops.ackAlerts') refineAckAlerts(data, ctx);
  });
export type OpsAdminRequest = z.infer<typeof opsAdminRequestSchema>;
