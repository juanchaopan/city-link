// 运营 CLI 人类可读中文输出格式化（纯函数，无副作用）。

const BEIJING_OFFSET_MS = 8 * 3_600_000;

/** 将整数分格式化为两位小数的元（如 3840 -> '38.40'）。 */
export function formatFenToYuan(fen) {
  return (fen / 100).toFixed(2);
}

/** 按 UTC+8 格式化北京时间日期 `YYYY-MM-DD`。 */
export function formatBeijingDate(timestampMs) {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const y = String(shifted.getUTCFullYear()).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** 按 UTC+8 格式化北京时间日期时间 `YYYY-MM-DD HH:MM CST`。 */
export function formatBeijingDateTime(timestampMs) {
  const shifted = new Date(timestampMs + BEIJING_OFFSET_MS);
  const date = formatBeijingDate(timestampMs);
  const hh = String(shifted.getUTCHours()).padStart(2, '0');
  const mm = String(shifted.getUTCMinutes()).padStart(2, '0');
  return `${date} ${hh}:${mm} CST`;
}

function formatFreeEnvLine(freeEnv) {
  if (freeEnv.plan !== 'free') {
    return `[免费环境] 套餐=${freeEnv.plan}`;
  }
  const expiryText =
    typeof freeEnv.expiresAt === 'number' ? formatBeijingDate(freeEnv.expiresAt) : '未设置';
  const remainText =
    typeof freeEnv.daysRemaining === 'number'
      ? freeEnv.daysRemaining <= 0
        ? `已到期 ${Math.abs(freeEnv.daysRemaining)} 天`
        : `剩余 ${freeEnv.daysRemaining} 天`
      : '未知';
  return `[免费环境] 套餐=free | 到期日=${expiryText} (${remainText}) | 提前提醒=${freeEnv.remindDaysBefore} 天`;
}

function formatAlertLines(alerts) {
  if (!Array.isArray(alerts) || alerts.length === 0) {
    return ['[活动告警] 无'];
  }
  const lines = [`[活动告警] (${alerts.length} 条)`];
  for (const alert of alerts) {
    const level = alert.severity === 'critical' ? 'CRITICAL' : 'WARN';
    const ackTag = alert.acknowledgedAt !== null ? ' [已确认]' : '';
    lines.push(`  - [${level}]${ackTag} ${alert.id}: ${alert.message}`);
  }
  return lines;
}

function formatJobLines(jobs) {
  const summary =
    `[后台任务] pending=${jobs.pendingCount} | running=${jobs.runningCount}` +
    ` | retrying=${jobs.retryingCount} | failed=${jobs.failedCount}`;
  if (!Array.isArray(jobs.failedJobs) || jobs.failedJobs.length === 0) {
    return [summary];
  }
  const lines = [summary];
  for (const job of jobs.failedJobs) {
    lines.push(`  - 失败任务 ${job.id} (kind=${job.kind}, retries=${job.retries})`);
  }
  return lines;
}

function formatStatusOutput(data) {
  const { switches, budget, cost, freeEnv, settlementHealth, jobs, activeAlerts } = data;
  const pct = (cost.usageRatio * 100).toFixed(1);
  const manualTag =
    budget.manualCapOverrideFen !== null
      ? ` | 手动上限=${formatFenToYuan(budget.manualCapOverrideFen)} 元`
      : '';
  const autoPauseTag = cost.autoPausedMonth ? ` | 自动停新月份=${cost.autoPausedMonth}` : '';

  const lines = [
    `=== CityLink 运营状态 (${formatBeijingDateTime(data.serverTime)}) ===`,
    `[预算与费用] 月份=${cost.month} | 上限=${formatFenToYuan(cost.currentCapFen)} 元` +
      ` | 本月累计=${formatFenToYuan(cost.monthToDateFen)} 元 (${pct}%)` +
      ` | 全月预测=${formatFenToYuan(cost.projectedMonthlyFen)} 元${manualTag}${autoPauseTag}`,
    formatFreeEnvLine(freeEnv),
    `[运营开关] new_player_paused=${switches.new_player_paused}` +
      ` | invite_enabled=${switches.invite_enabled}` +
      ` | settlement_enabled=${switches.settlement_enabled}` +
      ` | ad_enabled=${switches.ad_enabled}` +
      ` | sync_interval_sec=${switches.sync_interval_sec}` +
      ` | maintenance=${switches.maintenance.active}`,
    `[结算延迟] 启用=${settlementHealth.settlementEnabled}` +
      ` | 周期=${settlementHealth.settlementCycleSec}s` +
      ` | 逾期地区=${settlementHealth.delayedRegionCount}` +
      ` | 最大延迟=${settlementHealth.maxDelaySec}s`,
    ...formatJobLines(jobs),
    ...formatAlertLines(activeAlerts),
  ];
  return lines.join('\n');
}

function formatSetBudgetOutput(data) {
  const { budget, updatedAt } = data;
  const manualText =
    budget.manualCapOverrideFen !== null
      ? `${formatFenToYuan(budget.manualCapOverrideFen)} 元`
      : '无';
  const months = Object.entries(budget.revenueByMonth)
    .map(([month, fen]) => `${month}=${formatFenToYuan(fen)} 元`)
    .join(', ');
  return [
    `已更新月度预算配置（更新时间：${formatBeijingDateTime(updatedAt)}）`,
    `当前月份=${budget.currentMonth} | 当月上限=${formatFenToYuan(budget.currentCapFen)} 元 | 手动上限=${manualText}`,
    `已记录广告收入：${months || '无'}`,
  ].join('\n');
}

function formatRunCostCheckOutput(data) {
  const { evaluated, snapshot, cost, triggeredAlerts } = data;
  const lines = [
    `成本与运行巡检完成（${formatBeijingDateTime(data.serverTime)}，本次${evaluated ? '已重新评估' : '沿用当日已有评估'}）`,
    `[本月费用] 月份=${cost.month} | 上限=${formatFenToYuan(cost.currentCapFen)} 元` +
      ` | 本月累计=${formatFenToYuan(cost.monthToDateFen)} 元 | 全月预测=${formatFenToYuan(cost.projectedMonthlyFen)} 元`,
  ];
  if (snapshot) {
    lines.push(
      `[单日明细] 日期=${snapshot.beijingDate} | 真人DAU=${snapshot.humanDau}` +
        ` | 活跃城=${snapshot.humanActiveCities} | 同步=${snapshot.humanSyncCount}` +
        ` | 估算合计=${formatFenToYuan(snapshot.dailyTotalFen)} 元`,
    );
  }
  lines.push(...formatAlertLines(triggeredAlerts));
  return lines.join('\n');
}

/** 将 `ops.*` 成功响应格式化为 JSON 或中文运维摘要。 */
export function formatOpsOutput(action, data, options = {}) {
  if (options.json === true) {
    return JSON.stringify(data, null, 2);
  }
  switch (action) {
    case 'ops.getStatus':
      return formatStatusOutput(data);
    case 'ops.setSwitch':
      return `已更新运营开关 ${data.key} = ${JSON.stringify(data.value)}（更新时间：${formatBeijingDateTime(data.updatedAt)}）`;
    case 'ops.setBudget':
      return formatSetBudgetOutput(data);
    case 'ops.setFreeEnv':
      return `已更新云环境配置（更新时间：${formatBeijingDateTime(data.updatedAt)}）\n${formatFreeEnvLine(data.freeEnv)}`;
    case 'ops.ackAlerts':
      return `已确认 ${data.acknowledgedCount} 条告警，当前活动告警共 ${data.activeAlerts.length} 条`;
    case 'ops.runCostCheck':
      return formatRunCostCheckOutput(data);
    case 'ops.retryJob':
      return `已将任务 ${data.jobId} 重置为 ${data.state}（更新时间：${formatBeijingDateTime(data.updatedAt)}）`;
    default:
      return JSON.stringify(data, null, 2);
  }
}
