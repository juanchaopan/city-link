#!/usr/bin/env node
// CityLink 运营管理 CLI（零新增第三方依赖）：通过无 openid HMAC 管理通道管理运营开关、预算与告警。
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatOpsOutput } from './format.mjs';
import { sendOpsRequest } from './transport.mjs';

export { formatOpsOutput } from './format.mjs';

const PROTOCOL_VERSION = 17;
const OPS_BUDGET_FLOOR_CAP_FEN = 10_000;
const OPS_MAX_ACK_ALERT_IDS = 50;
const BEIJING_OFFSET_MS = 8 * 3_600_000;

const YEAR_MONTH_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])$/;
const BEIJING_DATE_PATTERN = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const YUAN_AMOUNT_PATTERN = /^\d+(?:\.\d{1,2})?$/;

const VALID_SWITCH_KEYS = new Set([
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

const VALUE_TAKING_OPTIONS = new Set([
  '--month',
  '--ad-revenue',
  '--manual-cap',
  '--plan',
  '--expires',
  '--remind-days',
  '--ids',
  '--date',
  '--job-id',
]);

export const OPS_CLI_HELP = `CityLink 运营管理工具（协议 v${PROTOCOL_VERSION}）

用法：
  node tools/ops/cli.mjs [全局选项] <子命令> [参数]

全局选项：
  --memory              使用本地内存后端演练（无需云环境与密钥）
  --json                输出原始 JSON
  -h, --help            显示帮助信息

子命令：
  status
    查看运营总览（开关、月度预算与费用估算、免费环境、结算延迟、后台任务、活动告警）

  set-switch <key> <value>
    修改运营开关（布尔 true/false、整数、null、枚举字符串或 JSON）

  set-budget [--month YYYY-MM] [--ad-revenue <元>] [--manual-cap <元|none>]
    录入某月广告收入或手动覆写月度成本上限（单位：元，下限 100 元，none 表示取消覆写）

  set-free-env --plan <free|paid> [--expires YYYY-MM-DD] [--remind-days <1..30>]
    配置免费云环境到期日（按北京时间 00:00:00 计）或标记已转为付费环境

  ack-alerts [--all | --ids id1,id2]
    确认全部或指定活动告警

  run-cost-check [--date YYYY-MM-DD] [--force]
    手动触发单日成本估算、免费环境与结算延迟巡检

  retry-job --job-id <id>
    重置失败的后台任务为 pending 并清除对应告警

环境变量（远端通道）：
  ADMIN_HMAC_SECRET              远端必填，HMAC-SHA256 管理通道密钥
  OPS_ENDPOINT_URL               可选，云开发 HTTP 访问服务 /ops 地址（支持传基础域名自动补 /ops）
  MINIPROGRAM_PRIVATE_KEY_PATH   默认云函数直调通道使用的小程序代码上传密钥路径`;

function parseBeijingDateToMidnightMs(dateText, flagName) {
  if (!BEIJING_DATE_PATTERN.test(dateText)) {
    throw new Error(`${flagName} 必须是 YYYY-MM-DD 格式的合法日期`);
  }
  const [y, m, d] = dateText.split('-').map((part) => Number.parseInt(part, 10));
  const check = new Date(Date.UTC(y, m - 1, d));
  if (check.getUTCFullYear() !== y || check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d) {
    throw new Error(`${flagName} 不是合法的日历日期：${dateText}`);
  }
  return Date.UTC(y, m - 1, d, 0, 0, 0) - BEIJING_OFFSET_MS;
}

function parseYuanToFen(rawValue, flagName) {
  const text = rawValue.trim();
  if (!YUAN_AMOUNT_PATTERN.test(text)) {
    throw new Error(`${flagName} 必须是非负金额（单位：元，最多两位小数）`);
  }
  const [yuanPart, fracPart = ''] = text.split('.');
  const fen = Number.parseInt(yuanPart, 10) * 100 + Number.parseInt(fracPart.padEnd(2, '0'), 10);
  if (!Number.isSafeInteger(fen) || fen < 0) {
    throw new Error(`${flagName} 金额超出安全整数范围`);
  }
  return fen;
}

function parseFlagMap(args, { valueFlags = [], boolFlags = [] }) {
  const allowedValues = new Set(valueFlags);
  const allowedBools = new Set(boolFlags);
  const values = new Map();
  const bools = new Set();

  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (allowedBools.has(token)) {
      bools.add(token);
      continue;
    }
    if (allowedValues.has(token)) {
      if (i + 1 >= args.length) {
        throw new Error(`参数 ${token} 缺少取值`);
      }
      values.set(token, args[i + 1]);
      i += 1;
      continue;
    }
    throw new Error(`无法识别的参数：${token}`);
  }
  return { values, bools };
}

function parseSwitchValue(rawValue) {
  if (rawValue === 'true') return true;
  if (rawValue === 'false') return false;
  if (rawValue === 'null') return null;
  if (rawValue.startsWith('{') || rawValue.startsWith('[')) {
    try {
      return JSON.parse(rawValue);
    } catch {
      throw new Error(`开关值不是合法 JSON：${rawValue}`);
    }
  }
  if (/^-?\d+$/.test(rawValue)) {
    const num = Number.parseInt(rawValue, 10);
    if (!Number.isSafeInteger(num)) {
      throw new Error(`开关整数值超出范围：${rawValue}`);
    }
    return num;
  }
  return rawValue;
}

function parseStatusArgs(args) {
  if (args.length > 0) {
    throw new Error(`status 不接受额外参数：${args[0]}`);
  }
  return { protocolVersion: PROTOCOL_VERSION, action: 'ops.getStatus' };
}

function parseSetSwitchArgs(args) {
  if (args.length !== 2) {
    throw new Error('用法：set-switch <key> <value>');
  }
  const [key, rawValue] = args;
  if (!VALID_SWITCH_KEYS.has(key)) {
    throw new Error(`未知的运营开关：${key}`);
  }
  return {
    protocolVersion: PROTOCOL_VERSION,
    action: 'ops.setSwitch',
    key,
    value: parseSwitchValue(rawValue),
  };
}

function parseManualCapOption(rawManualCap) {
  const normalized = rawManualCap.trim().toLowerCase();
  if (normalized === 'none' || normalized === 'null') return null;
  const fen = parseYuanToFen(rawManualCap, '--manual-cap');
  if (fen < OPS_BUDGET_FLOOR_CAP_FEN) {
    throw new Error('--manual-cap 不得低于 100 元（取消手动覆写请传 none）');
  }
  return fen;
}

function parseSetBudgetArgs(args) {
  const { values } = parseFlagMap(args, {
    valueFlags: ['--month', '--ad-revenue', '--manual-cap'],
  });
  const month = values.get('--month');
  const adRevenueRaw = values.get('--ad-revenue');
  const manualCapRaw = values.get('--manual-cap');

  if ((month !== undefined) !== (adRevenueRaw !== undefined)) {
    throw new Error('--month 与 --ad-revenue 必须成对提供');
  }
  if (month === undefined && manualCapRaw === undefined) {
    throw new Error('set-budget 至少需提供 --month + --ad-revenue 或 --manual-cap');
  }

  const request = { protocolVersion: PROTOCOL_VERSION, action: 'ops.setBudget' };
  if (month !== undefined) {
    if (!YEAR_MONTH_PATTERN.test(month)) {
      throw new Error('--month 必须是 YYYY-MM 格式');
    }
    request.month = month;
    request.adRevenueFen = parseYuanToFen(adRevenueRaw, '--ad-revenue');
  }
  if (manualCapRaw !== undefined) {
    request.manualCapOverrideFen = parseManualCapOption(manualCapRaw);
  }
  return request;
}

function parseSetFreeEnvArgs(args) {
  const { values } = parseFlagMap(args, {
    valueFlags: ['--plan', '--expires', '--remind-days'],
  });
  const plan = values.get('--plan');
  if (plan !== 'free' && plan !== 'paid') {
    throw new Error('set-free-env 必须提供 --plan free 或 --plan paid');
  }
  const request = { protocolVersion: PROTOCOL_VERSION, action: 'ops.setFreeEnv', plan };
  const expiresRaw = values.get('--expires');
  if (plan === 'free') {
    if (!expiresRaw) {
      throw new Error('--plan free 时必须提供 --expires YYYY-MM-DD');
    }
    request.expiresAt = parseBeijingDateToMidnightMs(expiresRaw, '--expires');
  } else {
    request.expiresAt = null;
  }
  const remindRaw = values.get('--remind-days');
  if (remindRaw !== undefined) {
    if (!/^\d+$/.test(remindRaw)) {
      throw new Error('--remind-days 必须是 1..30 的整数');
    }
    const days = Number.parseInt(remindRaw, 10);
    if (days < 1 || days > 30) {
      throw new Error('--remind-days 必须在 1..30 之间');
    }
    request.remindDaysBefore = days;
  }
  return request;
}

function parseAckAlertsArgs(args) {
  const { values, bools } = parseFlagMap(args, {
    valueFlags: ['--ids'],
    boolFlags: ['--all'],
  });
  const all = bools.has('--all');
  const idsRaw = values.get('--ids');
  if (all && idsRaw !== undefined) {
    throw new Error('--all 与 --ids 不能同时使用');
  }
  if (!all && idsRaw === undefined) {
    throw new Error('ack-alerts 必须提供 --all 或 --ids id1,id2');
  }
  if (all) {
    return { protocolVersion: PROTOCOL_VERSION, action: 'ops.ackAlerts', all: true };
  }
  const alertIds = idsRaw
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  if (alertIds.length === 0 || alertIds.length > OPS_MAX_ACK_ALERT_IDS) {
    throw new Error(`--ids 必须包含 1..${OPS_MAX_ACK_ALERT_IDS} 个非空告警 ID`);
  }
  return { protocolVersion: PROTOCOL_VERSION, action: 'ops.ackAlerts', alertIds };
}

function parseRunCostCheckArgs(args) {
  const { values, bools } = parseFlagMap(args, {
    valueFlags: ['--date'],
    boolFlags: ['--force'],
  });
  const request = { protocolVersion: PROTOCOL_VERSION, action: 'ops.runCostCheck' };
  const dateRaw = values.get('--date');
  if (dateRaw !== undefined) {
    parseBeijingDateToMidnightMs(dateRaw, '--date');
    request.beijingDate = dateRaw;
  }
  if (bools.has('--force')) {
    request.force = true;
  }
  return request;
}

function parseRetryJobArgs(args) {
  const { values } = parseFlagMap(args, { valueFlags: ['--job-id'] });
  const jobId = (values.get('--job-id') ?? '').trim();
  if (jobId.length === 0) {
    throw new Error('retry-job 必须提供非空的 --job-id <id>');
  }
  return { protocolVersion: PROTOCOL_VERSION, action: 'ops.retryJob', jobId };
}

const COMMAND_PARSERS = {
  status: parseStatusArgs,
  'set-switch': parseSetSwitchArgs,
  'set-budget': parseSetBudgetArgs,
  'set-free-env': parseSetFreeEnvArgs,
  'ack-alerts': parseAckAlertsArgs,
  'run-cost-check': parseRunCostCheckArgs,
  'retry-job': parseRetryJobArgs,
};

function extractGlobalFlags(argv) {
  let help = false;
  let json = false;
  let memory = false;
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === '--help' || token === '-h') {
      help = true;
      continue;
    }
    if (token === '--json') {
      json = true;
      continue;
    }
    if (token === '--memory') {
      memory = true;
      continue;
    }
    rest.push(token);
    if (VALUE_TAKING_OPTIONS.has(token) && i + 1 < argv.length) {
      i += 1;
      rest.push(argv[i]);
    }
  }
  return { help, json, memory, rest };
}

/** 解析命令行参数为结构化请求或帮助指令。 */
export function parseOpsCliArgs(argv) {
  const { help, json, memory, rest } = extractGlobalFlags(argv);
  if (help) {
    return { kind: 'help', json, memory };
  }
  const [command, ...commandArgs] = rest;
  if (!command) {
    throw new Error('缺少子命令，请使用 --help 查看用法');
  }
  const parser = COMMAND_PARSERS[command];
  if (!parser) {
    throw new Error(`未知子命令：${command}，请使用 --help 查看用法`);
  }
  return {
    kind: 'request',
    command,
    request: parser(commandArgs),
    json,
    memory,
  };
}

function handleCommandResponse(parsed, response, writeOut, writeErr) {
  if (!response || typeof response !== 'object' || typeof response.ok !== 'boolean') {
    throw new Error('服务端返回了无效的响应格式');
  }
  if (!response.ok) {
    if (parsed.json) {
      writeOut(JSON.stringify(response, null, 2));
    } else {
      const reqId = response.requestId ?? 'unknown';
      writeErr(`请求失败：${response.code ?? 'UNKNOWN'}（requestId=${reqId}）`);
    }
    return 1;
  }
  writeOut(formatOpsOutput(parsed.request.action, response.data, { json: parsed.json }));
  return 0;
}

/** 执行运营 CLI，返回退出码与输出文本（支持注入传输层与输出流便于单元测试）。 */
export async function runOpsCli(argv, deps = {}) {
  let stdout = '';
  let stderr = '';
  const sinkOut = deps.stdout ?? ((s) => process.stdout.write(s));
  const sinkErr = deps.stderr ?? ((s) => process.stderr.write(s));
  const writeOut = (text) => {
    const line = `${text}\n`;
    stdout += line;
    sinkOut(line);
  };
  const writeErr = (text) => {
    const line = `${text}\n`;
    stderr += line;
    sinkErr(line);
  };

  try {
    const parsed = parseOpsCliArgs(argv);
    if (parsed.kind === 'help') {
      writeOut(OPS_CLI_HELP);
      return { exitCode: 0, stdout, stderr };
    }
    const transport = deps.sendRequest ?? sendOpsRequest;
    const response = await transport(parsed.request, { ...deps, memory: parsed.memory });
    const exitCode = handleCommandResponse(parsed, response, writeOut, writeErr);
    return { exitCode, stdout, stderr, response };
  } catch (error) {
    writeErr(`错误：${error instanceof Error ? error.message : String(error)}`);
    return { exitCode: 1, stdout, stderr };
  }
}

const isMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  const result = await runOpsCli(process.argv.slice(2));
  process.exitCode = result.exitCode;
}
