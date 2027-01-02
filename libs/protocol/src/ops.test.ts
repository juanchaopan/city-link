import { describe, expect, it } from 'vitest';
import {
  adminAuthSchema,
  beijingDateSchema,
  errorCodeSchema,
  gameRequestSchema,
  isSupportedProtocolVersion,
  MIN_PROTOCOL_VERSION,
  OPS_BUDGET_FLOOR_CAP_FEN,
  OPS_MAX_ACK_ALERT_IDS,
  opsAckAlertsRequestSchema,
  opsAckAlertsResultSchema,
  opsAdminRequestSchema,
  opsAlertItemSchema,
  opsBudgetConfigSchema,
  opsCostSummarySchema,
  opsDailyCostSnapshotSchema,
  opsFreeEnvConfigSchema,
  opsGetStatusRequestSchema,
  opsGetStatusResultSchema,
  opsJobSummarySchema,
  opsRetryJobRequestSchema,
  opsRetryJobResultSchema,
  opsRunCostCheckRequestSchema,
  opsRunCostCheckResultSchema,
  opsSetBudgetRequestSchema,
  opsSetBudgetResultSchema,
  opsSetFreeEnvRequestSchema,
  opsSetFreeEnvResultSchema,
  opsSetSwitchRequestSchema,
  opsSetSwitchResultSchema,
  opsSettlementHealthSchema,
  opsSwitchesSnapshotSchema,
  opsSwitchKeySchema,
  PROTOCOL_VERSION,
  RETRYABLE_ERRORS,
  safeParseOpsSwitchValue,
  type AdminAuth,
  type OpsAlertItem,
  type OpsBudgetConfig,
  type OpsCostSummary,
  type OpsDailyCostSnapshot,
  type OpsFreeEnvConfig,
  type OpsJobSummary,
  type OpsSettlementHealth,
  type OpsSwitchesSnapshot,
} from './index';

const VALID_AUTH: AdminAuth = {
  actor: 'admin',
  timestamp: 1_767_225_600_000,
  nonce: 'nonce_12345678',
  signature: 'a'.repeat(64),
};

const SAMPLE_SWITCHES: OpsSwitchesSnapshot = {
  new_player_paused: false,
  invite_enabled: true,
  settlement_enabled: true,
  settlement_cycle_sec: 1_440,
  ad_enabled: true,
  ad_mode: 'fallback',
  ad_free_grant_enabled: true,
  ad_free_grant_limits: {
    video_money: 5,
    speed_up_construction: 5,
    reroll_slot: 3,
    double_offline: 2,
    extend_offline: 2,
    double_level_reward: 2,
  },
  ad_disabled_purposes: [],
  pause_border_deadlines: { active: false, pausedAt: null },
  sync_interval_sec: 120,
  tutorial_enabled: true,
  rate_limit_per_min: 60,
  maintenance: { active: false },
  min_client_version: null,
};

const SAMPLE_BUDGET: OpsBudgetConfig = {
  floorCapFen: OPS_BUDGET_FLOOR_CAP_FEN,
  currentMonth: '2027-01',
  currentCapFen: 10_000,
  manualCapOverrideFen: null,
  revenueByMonth: { '2026-12': 26_050 },
  warnRatio: 0.8,
  updatedAt: 1_767_225_600_000,
};

const SAMPLE_DAILY: OpsDailyCostSnapshot = {
  beijingDate: '2026-12-31',
  humanDau: 1_000,
  humanActiveCities: 1_000,
  humanSyncCount: 10_000,
  activeRegions: 200,
  regionSettlements: 12_000,
  syncFen: 114,
  settlementFen: 167,
  dauFen: 170,
  cdnFen: 30,
  storageFen: 10,
  dailyTotalFen: 491,
  evaluatedAt: 1_767_225_600_000,
};

const SAMPLE_COST: OpsCostSummary = {
  month: '2027-01',
  currentCapFen: 10_000,
  monthToDateFen: 3_840,
  projectedMonthlyFen: 11_520,
  usageRatio: 0.384,
  daysEvaluated: 10,
  lastEvaluatedDate: '2026-12-31',
  autoPausedMonth: null,
  latestDaily: SAMPLE_DAILY,
};

const SAMPLE_FREE_ENV: OpsFreeEnvConfig = {
  plan: 'free',
  expiresAt: 1_768_435_200_000,
  remindDaysBefore: 7,
  daysRemaining: 4,
  updatedAt: 1_767_225_600_000,
};

const SAMPLE_ALERT: OpsAlertItem = {
  id: 'free_env_expiring:2027-01-01',
  kind: 'free_env_expiring',
  severity: 'warn',
  message: '免费云环境将于 4 天后到期，请尽快转为付费环境',
  firstSeenAt: 1_767_225_600_000,
  lastSeenAt: 1_767_225_600_000,
  count: 1,
  acknowledgedAt: null,
  metrics: { daysRemaining: 4, plan: 'free' },
};

const SAMPLE_SETTLEMENT_HEALTH: OpsSettlementHealth = {
  settlementEnabled: true,
  settlementCycleSec: 1_440,
  delayThresholdCycles: 2,
  delayedRegionCount: 0,
  maxDelaySec: 0,
  lastCheckedAt: 1_767_225_600_000,
};

const SAMPLE_JOBS: OpsJobSummary = {
  pendingCount: 2,
  runningCount: 0,
  failedCount: 1,
  retryingCount: 1,
  failedJobs: [
    {
      id: 'daily_maint_20270101',
      kind: 'daily_maintenance',
      key: '20270101',
      retries: 5,
      step: 2,
      updatedAt: 1_767_225_600_000,
    },
  ],
};

describe('协议 v17：运营管理通道与成本告警（ops.ts）', () => {
  it('协议版本为 17 兼容 v16，新增 INVITE_DISABLED 且不可自动重试', () => {
    expect(PROTOCOL_VERSION).toBe(17);
    expect(MIN_PROTOCOL_VERSION).toBe(16);
    expect(isSupportedProtocolVersion(17)).toBe(true);
    expect(isSupportedProtocolVersion(16)).toBe(true);
    expect(isSupportedProtocolVersion(15)).toBe(false);
    expect(errorCodeSchema.parse('INVITE_DISABLED')).toBe('INVITE_DISABLED');
    expect(RETRYABLE_ERRORS.includes('INVITE_DISABLED')).toBe(false);
  });

  it('严格校验 adminAuthSchema 的 actor、timestamp、nonce 与 signature 边界', () => {
    expect(adminAuthSchema.parse(VALID_AUTH)).toEqual(VALID_AUTH);
    expect(adminAuthSchema.parse({ ...VALID_AUTH, actor: 'bot:alpha_01-x' }).actor).toBe(
      'bot:alpha_01-x',
    );
    expect(adminAuthSchema.parse({ ...VALID_AUTH, actor: `bot:${'A'.repeat(32)}` }).actor).toBe(
      `bot:${'A'.repeat(32)}`,
    );
    expect(adminAuthSchema.parse({ ...VALID_AUTH, nonce: '12345678' }).nonce).toBe('12345678');
    expect(adminAuthSchema.parse({ ...VALID_AUTH, nonce: 'N'.repeat(64) }).nonce).toBe(
      'N'.repeat(64),
    );

    const invalidAuths: unknown[] = [
      { ...VALID_AUTH, actor: 'admin2' },
      { ...VALID_AUTH, actor: 'player' },
      { ...VALID_AUTH, actor: 'bot:' },
      { ...VALID_AUTH, actor: `bot:${'A'.repeat(33)}` },
      { ...VALID_AUTH, actor: 'bot:bad!id' },
      { ...VALID_AUTH, timestamp: 0 },
      { ...VALID_AUTH, timestamp: -100 },
      { ...VALID_AUTH, timestamp: 123.45 },
      { ...VALID_AUTH, nonce: 'short77' },
      { ...VALID_AUTH, nonce: 'N'.repeat(65) },
      { ...VALID_AUTH, nonce: 'invalid nonce!' },
      { ...VALID_AUTH, signature: 'a'.repeat(63) },
      { ...VALID_AUTH, signature: 'A'.repeat(64) },
      { ...VALID_AUTH, signature: 'g'.repeat(64) },
    ];
    for (const item of invalidAuths) {
      expect(adminAuthSchema.safeParse(item).success).toBe(false);
    }
  });

  it('校验全部 15 个白名单运营开关名与按键值强校验规则', () => {
    expect(opsSwitchKeySchema.options).toEqual([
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
    expect(opsSwitchKeySchema.safeParse('cost_budget_config').success).toBe(false);
    expect(opsSwitchKeySchema.safeParse('unknown_switch').success).toBe(false);

    expect(safeParseOpsSwitchValue('invite_enabled', false).success).toBe(true);
    expect(safeParseOpsSwitchValue('ad_enabled', true).success).toBe(true);
    expect(safeParseOpsSwitchValue('settlement_cycle_sec', 60).success).toBe(true);
    expect(safeParseOpsSwitchValue('settlement_cycle_sec', 86_400).success).toBe(true);
    expect(safeParseOpsSwitchValue('sync_interval_sec', 15).success).toBe(true);
    expect(safeParseOpsSwitchValue('sync_interval_sec', 3_600).success).toBe(true);
    expect(safeParseOpsSwitchValue('rate_limit_per_min', 10).success).toBe(true);
    expect(safeParseOpsSwitchValue('rate_limit_per_min', 6_000).success).toBe(true);
    expect(safeParseOpsSwitchValue('ad_mode', 'ssv').success).toBe(true);
    expect(safeParseOpsSwitchValue('ad_free_grant_limits', { video_money: 8 }).success).toBe(true);
    expect(safeParseOpsSwitchValue('ad_disabled_purposes', ['video_money']).success).toBe(true);
    expect(safeParseOpsSwitchValue('pause_border_deadlines', true).success).toBe(true);
    expect(
      safeParseOpsSwitchValue('pause_border_deadlines', { active: false, pausedAt: 1_000 }).success,
    ).toBe(true);
    expect(safeParseOpsSwitchValue('maintenance', { active: true, until: '05:00' }).success).toBe(
      true,
    );
    expect(safeParseOpsSwitchValue('min_client_version', null).success).toBe(true);
    expect(safeParseOpsSwitchValue('min_client_version', PROTOCOL_VERSION).success).toBe(true);

    const invalidSwitchPairs: readonly [Parameters<typeof safeParseOpsSwitchValue>[0], unknown][] =
      [
        ['invite_enabled', 'false'],
        ['ad_enabled', 0],
        ['settlement_cycle_sec', 59],
        ['settlement_cycle_sec', 86_401],
        ['sync_interval_sec', 14],
        ['sync_interval_sec', 3_601],
        ['rate_limit_per_min', 9],
        ['rate_limit_per_min', 6_001],
        ['ad_mode', 'invalid'],
        ['ad_free_grant_limits', {}],
        ['ad_free_grant_limits', { video_money: -1 }],
        ['ad_free_grant_limits', { end_city: 1 }],
        ['ad_disabled_purposes', ['end_city']],
        ['ad_disabled_purposes', ['unknown_purpose']],
        ['min_client_version', -1],
        ['min_client_version', PROTOCOL_VERSION + 1],
      ];
    for (const [key, val] of invalidSwitchPairs) {
      expect(safeParseOpsSwitchValue(key, val).success).toBe(false);
    }
  });

  it('校验全部 7 个 ops.* 管理请求与响应 Schema，并确认普通玩家 gameRequestSchema 拒绝 ops.*', () => {
    const validRequests = [
      { protocolVersion: PROTOCOL_VERSION, adminAuth: VALID_AUTH, action: 'ops.getStatus' },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setSwitch',
        key: 'invite_enabled',
        value: false,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        month: '2026-12',
        adRevenueFen: 26_050,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        manualCapOverrideFen: 30_000,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        manualCapOverrideFen: null,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setFreeEnv',
        plan: 'free',
        expiresAt: 1_768_435_200_000,
        remindDaysBefore: 7,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setFreeEnv',
        plan: 'paid',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.ackAlerts',
        alertIds: ['free_env_expiring:2027-01-01'],
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.ackAlerts',
        all: true,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.retryJob',
        jobId: 'daily_maint_20270101',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.runCostCheck',
        beijingDate: '2026-12-31',
        force: true,
      },
    ];

    for (const req of validRequests) {
      expect(opsAdminRequestSchema.parse(req)).toEqual(req);
      expect(gameRequestSchema.safeParse(req).success).toBe(false);
    }

    expect(opsGetStatusRequestSchema.parse(validRequests[0])).toEqual(validRequests[0]);
    expect(opsSetSwitchRequestSchema.parse(validRequests[1])).toEqual(validRequests[1]);
    expect(opsSetBudgetRequestSchema.parse(validRequests[2])).toEqual(validRequests[2]);
    expect(opsSetFreeEnvRequestSchema.parse(validRequests[5])).toEqual(validRequests[5]);
    expect(opsAckAlertsRequestSchema.parse(validRequests[7])).toEqual(validRequests[7]);
    expect(opsRetryJobRequestSchema.parse(validRequests[9])).toEqual(validRequests[9]);
    expect(opsRunCostCheckRequestSchema.parse(validRequests[10])).toEqual(validRequests[10]);

    expect(opsSwitchesSnapshotSchema.parse(SAMPLE_SWITCHES)).toEqual(SAMPLE_SWITCHES);
    expect(opsBudgetConfigSchema.parse(SAMPLE_BUDGET)).toEqual(SAMPLE_BUDGET);
    expect(opsDailyCostSnapshotSchema.parse(SAMPLE_DAILY)).toEqual(SAMPLE_DAILY);
    expect(opsCostSummarySchema.parse(SAMPLE_COST)).toEqual(SAMPLE_COST);
    expect(opsFreeEnvConfigSchema.parse(SAMPLE_FREE_ENV)).toEqual(SAMPLE_FREE_ENV);
    expect(opsAlertItemSchema.parse(SAMPLE_ALERT)).toEqual(SAMPLE_ALERT);
    expect(opsSettlementHealthSchema.parse(SAMPLE_SETTLEMENT_HEALTH)).toEqual(
      SAMPLE_SETTLEMENT_HEALTH,
    );
    expect(opsJobSummarySchema.parse(SAMPLE_JOBS)).toEqual(SAMPLE_JOBS);

    expect(
      opsGetStatusResultSchema.parse({
        serverTime: 1_767_225_600_000,
        switches: SAMPLE_SWITCHES,
        budget: SAMPLE_BUDGET,
        cost: SAMPLE_COST,
        freeEnv: SAMPLE_FREE_ENV,
        activeAlerts: [SAMPLE_ALERT],
        settlementHealth: SAMPLE_SETTLEMENT_HEALTH,
        jobs: SAMPLE_JOBS,
      }).activeAlerts,
    ).toHaveLength(1);
    expect(
      opsSetSwitchResultSchema.parse({
        key: 'invite_enabled',
        value: false,
        updatedAt: 1_767_225_600_000,
      }).key,
    ).toBe('invite_enabled');
    expect(
      opsSetBudgetResultSchema.parse({ budget: SAMPLE_BUDGET, updatedAt: 1_767_225_600_000 }).budget
        .currentCapFen,
    ).toBe(10_000);
    expect(
      opsSetFreeEnvResultSchema.parse({ freeEnv: SAMPLE_FREE_ENV, updatedAt: 1_767_225_600_000 })
        .freeEnv.plan,
    ).toBe('free');
    expect(
      opsAckAlertsResultSchema.parse({ acknowledgedCount: 1, activeAlerts: [SAMPLE_ALERT] })
        .acknowledgedCount,
    ).toBe(1);
    expect(
      opsRetryJobResultSchema.parse({
        jobId: 'daily_maint_20270101',
        state: 'pending',
        updatedAt: 1_767_225_600_000,
      }).state,
    ).toBe('pending');
    expect(
      opsRunCostCheckResultSchema.parse({
        serverTime: 1_767_225_600_000,
        evaluated: true,
        snapshot: SAMPLE_DAILY,
        cost: SAMPLE_COST,
        budget: SAMPLE_BUDGET,
        triggeredAlerts: [SAMPLE_ALERT],
      }).evaluated,
    ).toBe(true);
  });

  it('拒绝非法预算下限（< 10000 分）、非法日期、缺字段与超限批量确认', () => {
    const invalidAdminRequests: unknown[] = [
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setSwitch',
        key: 'unknown',
        value: true,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setSwitch',
        key: 'ad_disabled_purposes',
        value: ['end_city'],
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        manualCapOverrideFen: OPS_BUDGET_FLOOR_CAP_FEN - 1,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        month: '2026-12',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        adRevenueFen: 12_000,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setBudget',
        month: '2026-13',
        adRevenueFen: 12_000,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setFreeEnv',
        plan: 'free',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.setFreeEnv',
        plan: 'free',
        expiresAt: 1_768_435_200_000,
        remindDaysBefore: 31,
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.ackAlerts',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.ackAlerts',
        alertIds: Array.from({ length: OPS_MAX_ACK_ALERT_IDS + 1 }, (_, i) => `a_${String(i)}`),
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.retryJob',
        jobId: '',
      },
      {
        protocolVersion: PROTOCOL_VERSION,
        adminAuth: VALID_AUTH,
        action: 'ops.runCostCheck',
        beijingDate: '2026-02-30',
      },
    ];

    for (const req of invalidAdminRequests) {
      expect(opsAdminRequestSchema.safeParse(req).success).toBe(false);
    }
    expect(beijingDateSchema.safeParse('2026-02-28').success).toBe(true);
    expect(beijingDateSchema.safeParse('2026-02-29').success).toBe(false);
    expect(beijingDateSchema.safeParse('2024-02-29').success).toBe(true);
  });
});
