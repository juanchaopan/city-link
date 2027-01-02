# 运营开关、成本保护、告警与留存口径设计（#43）

本文档定义 Issue #43（REQ-027、REQ-028）的详细规则、数据结构、协议 v17 接口、告警阈值、并发策略、错误处理与运维命令行工具 `tools/ops/` 交互示例。架构边界见 `.docs/decisions/0029-ops-switch-hmac-cost-alerts-protocol-v17.md`。

## 1. 范围与未涉及方面

- **画面与动效（不涉及）**：本次不新增游戏客户端页面或动效，已有 L1（暂缓新玩家进入）、N3（维护中）、B6b（直接领取）、S3（邀请弹窗）复用现有错误提示；运维操作由命令行工具 `tools/ops/` 提供（见第 8 节命令与输出示例），不创建 `scratch/` 视觉原型分支。
- **REQ-028 留存与首笔税时长口径（按 2026-11-14 用户决定）**：
  - 次日留存、7 日留存与按来源分组直接看微信小游戏后台数据分析，样本不足门槛为新玩家少于 300 人；**服务端不另存留存统计，不编写留存查询脚本**。
  - 首笔税时长由客户端在玩家第一座城（`player.city_count === 1`）首次收到正税收时通过微信自定义事件 `first_tax_received`（仅含匿名字段 `duration_sec`、`env_version`）上报一次，已上报标记持久化在完整存档（CTSV v7）中，隐私指引已包含对应声明（已在 #41 落地，本次核验并保持不回退）。
  - 机器人账号（`player.kind === 'bot'`）不经过微信客户端，且服务端成本估算明确排除机器人。

## 2. 运营开关全集与 60 秒实例缓存

全部开关存于云数据库 `ops_switch` 集合（`_id = key`），云函数实例内按 `key` 缓存 **60,000 ms（60 秒）**；通过管理通道 `ops.setSwitch` 更新开关时立即清当前实例对应键缓存。

| 键名（`key`） | 类型与取值范围 | 默认值 | 作用与拦截口径 | 触发错误码 |
| --- | --- | --- | --- | --- |
| `new_player_paused` | `boolean` | `false` | 暂停分配新城市：**仅限制首城新玩家（`player.city_count === 0`）**；拦截 `slot.preview`、`slot.select`、`city.create` 与 `enter(inviteCode)` 首城留位；已有玩家（`player.city_count > 0`，含正在经营与结束旧城后重开新城）均不受影响 | `NEW_PLAYER_PAUSED` |
| `invite_enabled` | `boolean` | `true` | 邀请总开关：为 `false` 时 `invite.create` 拒绝创建邀请；`enter(inviteCode)` 不阻断登录，跳过邀请留位与邀请判定改走普通进入流程；`city.create(inviteCode)` 忽略邀请码不消耗邀请留位 | `invite.create` 返回 `INVITE_DISABLED` |
| `settlement_enabled` | `boolean` | `true` | 贸易（地区结算与国家汇总）总开关：为 `false` 时 `tick` 跳过地区结算与国家汇总，且不触发结算延迟告警 | 无（跳过定时阶段） |
| `settlement_cycle_sec` | 整数 `60..86400` | `1440`（1 游戏日） | 地区结算周期（秒） | 越界时回落并钳位 |
| `ad_enabled` | `boolean` | `true` | 激励视频总开关：为 `false` 时 `ad.begin` 与 `ad.complete` 对除 `end_city` 外的用途拒绝执行；不影响独立的 `ad_free_grant_enabled` | `AD_DISABLED` |
| `ad_mode` | `'fallback' \| 'ssv'` | `'fallback'` | 激励视频确认模式 | 非法值回落 `'fallback'` |
| `ad_free_grant_enabled` | `boolean` | `true` | 广告不可用直接领取开关（`end_city` 不受限） | `AD_DISABLED` |
| `ad_free_grant_limits` | `Record<LimitedAdPurposeKey, int >= 0>` | 见 `DEFAULT_FREE_GRANT_LIMITS` | 各类触点按玩家按北京时间每日上限 | `AD_LIMIT_REACHED` |
| `ad_disabled_purposes` | `AdGrantPurpose[]` | `[]` | 按单个触点关闭激励视频与直接领取（`end_city` 不可被禁用以防死锁） | `AD_DISABLED` |
| `pause_border_deadlines` | `boolean \| { active: boolean; pausedAt: number \| null }` | `{ active: false, pausedAt: null }` | 暂停全部接口期限；开启时记录 `pausedAt`，关闭时将暂停时长加回每个期限 | 无 |
| `sync_interval_sec` | 整数 `15..3600` | `120` | 客户端在线同步间隔（秒），随 `enter`、`city.sync` 与 `session.resume` 下发 | 越界钳位 |
| `tutorial_enabled` | `boolean` | `true` | 新手引导热开关，随 `enter` 与 `session.resume` 下发 | 无 |
| `rate_limit_per_min` | 整数 `10..6000` | `60` | 单玩家每分钟请求滑窗上限 | `RATE_LIMITED` |
| `maintenance` | `boolean \| { active: boolean; until?: string }` | `{ active: false }` | 维护中开关：开启时除 `ping` 与 `enter` 外返回 `MAINTENANCE` 与 `maintenanceUntil` | `MAINTENANCE` |
| `min_client_version` | `int >= 0` 或 `null` | `null` | 可选最低客户端协议版本覆写（高于 `MIN_PROTOCOL_VERSION` 时生效，仍不得高于 `PROTOCOL_VERSION`） | `CLIENT_OUTDATED` |

## 3. 无 `openid` 管理通道与 HMAC-SHA256 鉴权（协议 v17）

### 3.1 协议版本与新增错误码

- `PROTOCOL_VERSION = 17`，`MIN_PROTOCOL_VERSION = 16`（服务端兼容 v16 与 v17）。
- `errorCodeSchema` 新增 `INVITE_DISABLED`（不列入 `RETRYABLE_ERRORS`）。

### 3.2 入口隔离与身份判定

管理通道只在云函数上下文 `callContext.openid.trim().length === 0` 时受理：

1. **云函数直调事件**：`event` 为对象且携带 `adminAuth` 字段（例如 `scfInvokeFunction` 或本地内存测试直调）。
2. **云开发 HTTP 访问服务**：`httpMethod === 'POST'` 且 `path` 匹配 `/\/ops\/?$/`，请求体为 JSON（体积上限 `64 KB`）且携带 `adminAuth`。
3. **带 `openid` 的普通玩家调用**：严禁路由到管理处理器；若玩家尝试请求 `ops.*` action，直接返回 `FORBIDDEN`（或 `BAD_REQUEST`），不进入管理模块。

### 3.3 HMAC-SHA256 签名算法与防重放

请求必须携带 `adminAuth`：

```ts
{
  actor: string,      // 'admin' 或 'bot:<1..32 位 [A-Za-z0-9_-]>'
  timestamp: number,  // 毫秒级 Unix 时间戳（正整数）
  nonce: string,      // 8..64 位 [A-Za-z0-9_-]
  signature: string,  // 64 位小写十六进制 HMAC-SHA256
}
```

- **规范化载荷摘要**：移除顶层 `adminAuth` 字段后，将请求对象按键名字典序递归稳定序列化为 UTF-8 JSON 字符串（`canonicalJson`），计算 `bodyHash = sha256Hex(canonicalJson)`。
- **签名原串**：
  ```text
  ${actor}\n${timestamp}\n${nonce}\n${action}\n${bodyHash}
  ```
- **密钥与验签**：
  - 密钥取自环境变量 `ADMIN_HMAC_SECRET`（最小有效长度建议 ≥ 16 字节，空白或未配置时直接拒绝并返回 `UNAUTHORIZED`）。
  - 计算 `expected = hmacSha256Hex(secret, signingString)`，采用常时间字节比较（`timingSafeEqual` / 纯 TS 常时间异或比较）。
- **时间窗与防重放**：
  - `|nowMs - timestamp| <= 300_000`（±5 分钟），超出返回 `UNAUTHORIZED`。
  - 云函数实例内存维护有界 `nonce` 集合（过期时间 `timestamp + 300_000`，容量上限 `4096`，满时清理过期项并按 FIFO 淘汰最早项）；同实例内重复 `nonce` 返回 `UNAUTHORIZED`。
- **权限矩阵**：

| 调用者 | 允许的动作 | 越权返回 |
| --- | --- | --- |
| `actor === 'admin'` | `ops.*` 全部管理动作 | 非 `ops.*` 返回 `FORBIDDEN` |
| `actor === 'bot:<id>'` | 为 #44 预留（#43 阶段暂不开放业务动作，禁止调用 `ops.*`） | 调用 `ops.*` 返回 `FORBIDDEN` |
| 携带 `openid` 的玩家 | 普通玩家 RPC | 调用 `ops.*` 返回 `FORBIDDEN` |
| 无 `openid` 且无合法 `adminAuth` | 仅 `ping`、定时触发器 `tick`、`adCallback` | 其他返回 `UNAUTHORIZED` |

## 4. 管理接口清单（`ops.*`）

所有管理请求均通过 `libs/protocol` 的 `opsAdminRequestSchema` 校验，响应统一封装为 `{ ok: true, data, requestId }` 或 `{ ok: false, code, requestId }`。

| Action | 请求字段（除 `protocolVersion`、`action`、`adminAuth`） | 返回数据与规则 |
| --- | --- | --- |
| `ops.getStatus` | 无 | 返回当前生效的全部运营开关、预算与本月费用估算摘要、免费环境状态、活动告警列表、结算延迟摘要与 `job_queue` 失败/待处理统计 |
| `ops.setSwitch` | `key`（白名单运营开关枚举）、`value`（按 `key` 强校验类型与上下界） | 写入 `ops_switch` 并立刻失效当前实例缓存；写 `pause_border_deadlines` 为 `true` 时自动落 `{ active: true, pausedAt: nowMs }`，为 `false` 时保留 `pausedAt` 供下次 `tick` 补回期限；返回 `{ key, value, updatedAt }` |
| `ops.setBudget` | `month?`（`YYYY-MM`，记录该月广告收入）、`adRevenueFen?`（非负整数，分）、`manualCapOverrideFen?`（`null` 或 `>= 10000` 整数，分） | 以条件更新维护 `cost_budget_config`；若记录上月广告收入且无手动覆写，立即按 `max(10000, 上月广告收入)` 重算当月上限；返回最新预算配置 |
| `ops.setFreeEnv` | `plan`（`'free' \| 'paid'`）、`expiresAt?`（毫秒时间戳或 `null`，`plan === 'free'` 时必填）、`remindDaysBefore?`（整数 `1..30`，默认 `7`） | 写入 `free_env_config`；切为 `'paid'` 时自动清除活动中的免费环境到期告警；返回最新配置 |
| `ops.ackAlerts` | `alertIds?`（字符串数组，最多 50 项）或 `all?: true` | 将指定或全部活动告警标记 `acknowledgedAt = nowMs`（保留至条件恢复自动清除或 7 天后清理）；返回 `{ acknowledgedCount, activeAlerts }` |
| `ops.retryJob` | `jobId`（非空字符串） | 将 `state === 'failed'` 的 `job_queue` 任务重置为 `state = 'pending'`, `retries = 0`, `lease_until = 0`, `owner = null` 并清除对应 `job_failure:<jobId>` 告警；不存在返回 `NOT_FOUND`，非失败态返回 `BAD_REQUEST` |
| `ops.runCostCheck` | `beijingDate?`（`YYYY-MM-DD`，默认昨日）、`force?`（布尔，默认 `false`） | 手动执行一次成本估算、预算检查、免费环境检查与结算延迟检查，返回估算快照与触发的告警列表 |

## 5. 每日成本估算模型与月度预算保护

### 5.1 存储在 `ops_switch` 的结构化监控键

| 键名 | 用途 |
| --- | --- |
| `cost_budget_config` | 月度上限（`floorCapFen = 10000`，即 100 元）、`currentMonth`、`currentCapFen`、`manualCapOverrideFen`、`revenueByMonth`（保留最近 6 个月广告收入，单位：分）、`warnRatio`（默认 `0.8`） |
| `cost_monitor_state` | `month`、`monthToDateFen`、`projectedMonthlyFen`、`lastEvaluatedDate`（北京时间 `YYYY-MM-DD`）、`daysEvaluated`、`autoPausedMonth`、`dailySnapshots`（保留最近 31 天分项明细，每天一条） |
| `free_env_config` | `plan`（`'free' \| 'paid'`）、`expiresAt`（毫秒时间戳或 `null`）、`remindDaysBefore`（默认 `7`） |
| `ops_alert_config` | 可选告警阈值覆写：`settlementDelayCycles`（默认 `2`）、`jobRetryWarnThreshold`（默认 `3`） |
| `ops_alerts_state` | 当前活动告警数组（上限 100 条）与最近一次结算延迟巡检时间戳 `lastSettlementCheckAt` |

### 5.2 分项成本估算公式（整数分，排除机器人）

对照 `data-model.md` 第 15 节（2026-12-21 新计费：基准 1,000 日活 / 10,000 次同步/日 / 200 活跃地区 / 1,000 活跃城 ≈ 146 元/月 ≈ 487 分/天），全部使用整数运算避免浮点误差，并严格过滤 `player.kind !== 'bot'`：

统计前一个北京时间自然日（`[dayStartMs, dayEndMs)`）真实人类指标：
- `humanDau`：前一日有登录/在线的真人玩家数（`kind === 'human' && last_online_at >= dayStartMs && last_online_at < dayEndMs`）；
- `humanActiveCities`：当前在用且归属真人的城市数；
- `humanSyncCount`：前一日真人城市的同步次数（优先取昨日对应游戏日 `sync_audit` 汇总；无审计记录时按 `humanDau × round(1200 / syncIntervalSec)` 推算，对应人均在线 20 分钟）；
- `activeRegions`：前一日有真人城市在线的地区数；
- `regionSettlements`：`activeRegions × Math.max(1, Math.floor(86400 / settlementCycleSec))`。

按 `data-model.md` 第 15 节拆分为 5 项日估算费用（单位：分，向上取整保证保守不低估）：

| 分项 | 对标月费（1,000 DAU 基准） | 日估算公式（单位：分） |
| --- | --- | --- |
| 同步链路（DB + 云函数 + 已核存储 + 出流量） | 34 元 / 30 万次同步 | `ceil(humanSyncCount × 3400 / 300000)` |
| 地区结算与国家汇总 | 50 元 / 36 万次地区结算（200 区 × 60 游戏日/天 × 30 天） | `ceil(regionSettlements × 5000 / 360000)` |
| 进入/离线/广告/定时/过路费等 DAU 相关项 | 51 元 / 3 万 DAU·日 | `ceil(humanDau × 5100 / 30000)` |
| 地形与素材 CDN 流量 | 9 元 / 3 万 DAU·日 | `ceil(humanDau × 900 / 30000)` |
| 存储容量（活跃真人城） | 3 元 / 3 万 城·日 | `ceil(humanActiveCities × 300 / 30000)` |

`dailyTotalFen` 为五项之和（全部指标为 0 时为 `0` 分）。

### 5.3 月度上限结转与熔断判定表

| 条件 | 结果 |
| --- | --- |
| 首次初始化（无 `cost_budget_config`） | `currentCapFen = 10000`（100 元），`currentMonth = 当月` |
| 跨月且上月广告收入已录入（`revenueByMonth[prevMonth]` 存在） | `currentCapFen = max(10000, manualCapOverrideFen ?? revenueByMonth[prevMonth])`；清空 `monthToDateFen` |
| 跨月且上月广告收入未录入（读不到） | 沿用上月 `currentCapFen`（不低于 `10000`），写入告警 `ad_revenue_missing:<prevMonth>` 提示维护者手动填写；清空 `monthToDateFen` |
| `max(monthToDateFen, projectedMonthlyFen) >= ceil(currentCapFen × warnRatio)` 且 `monthToDateFen < currentCapFen` | 触发接近上限告警 `cost_near_limit:<YYYY-MM>`（不关闭新玩家进入） |
| `monthToDateFen >= currentCapFen` | 自动将 `ops_switch.new_player_paused` 置为 `true`（仅限制首城新玩家，已有玩家不受影响），记录 `autoPausedMonth = currentMonth`，触发超限告警 `cost_limit_exceeded:<YYYY-MM>` |
| 当日已评估过（`lastEvaluatedDate === yesterdayDate` 且非 `force`） | 幂等跳过，不重复累加费用，不覆盖维护者当日手动解锁的 `new_player_paused` |

其中全月预测费用为：`projectedMonthlyFen = daysEvaluated > 0 ? Math.ceil((monthToDateFen × daysInMonth) / daysEvaluated) : 0`。

## 6. 告警体系、通知渠道与日志脱敏

### 6.1 告警种类与触发条件

| 告警类型（`kind`） | 告警键（`id`） | 级别 | 触发条件与恢复规则 |
| --- | --- | --- | --- |
| 费用接近上限 | `cost_near_limit:<YYYY-MM>` | `warn` | `max(monthToDateFen, projectedMonthlyFen) >= ceil(cap × warnRatio)`；跨月或调高上限后自动清除 |
| 费用超过上限 | `cost_limit_exceeded:<YYYY-MM>` | `critical` | `monthToDateFen >= cap`；同时自动开启 `new_player_paused = true`；跨月或调高上限后自动清除 |
| 上月广告收入缺失 | `ad_revenue_missing:<prevMonth>` | `warn` | 跨月结转时找不到上月收入；维护者调用 `ops.setBudget` 录入后自动清除 |
| 免费环境即将到期 | `free_env_expiring:<YYYY-MM-DD>` | `warn` / `critical` | `plan === 'free'` 且剩余天数 `<= remindDaysBefore`（默认 7 天）；在 7/3/1 天与已过期（`<= 0` 为 `critical`）节点更新提醒；切为 `paid` 后自动清除 |
| 地区结算延迟 | `settlement_delay:<YYYY-MM-DD>` | `warn` | `settlement_enabled === true` 且存在 8 小时内有上线城市的开放地区，其 `next_settle_at <= nowMs - settlementDelayCycles × settlementCycleSec × 1000`（默认 2 个周期）；全部追平后自动清除 |
| 后台任务失败/重试 | `job_failure:<jobId>` | `warn` / `critical` | `job_queue` 任务单次失败后 `retries >= jobRetryWarnThreshold`（默认 3，级别 `warn`）或进入 `state === 'failed'`（5 次，级别 `critical`）；任务完成或经 `ops.retryJob` 重置后自动清除 |

### 6.2 通知分发与去重

1. **持久化去重**：每个活动告警按 `id` 存入 `ops_alerts_state.alerts`；相同 `id` 且级别未升级时仅刷新 `lastSeenAt` 与 `count`，不重复推送 Webhook。
2. **结构化日志**：每次新增或升级告警时，通过 `console.warn`（`warn`）或 `console.error`（`critical`）输出一行 JSON，含 `event: 'ops_alert'`、`alertId`、`kind`、`severity`、`message`、`metrics`。
3. **可选 Webhook 推送**：仅当环境变量 `OPS_ALERT_WEBHOOK_URL` 非空（且为合法 `https://` 或测试用 `http://` URL）时触发 `POST` JSON（同时兼容通用 `{ title, text, alert }` 与企业微信/飞书常见文本结构或按环境变量发送简洁 JSON）；通过注入的 `AlertNotifier` 端口执行，硬超时 **500 ms**，网络异常仅记一条不含 URL 密钥查询串的脱敏 warning 日志，绝不抛错中断 `tick` 或每日维护。

### 6.3 匿名统计与日志脱敏规范

- `handler/router.ts` 对每条完成或失败的请求输出一条结构化日志：仅含 `level`、`event: 'rpc_request'`、`requestId`、`action`、`openidHash`（已加盐哈希，缺失时为空串）、`ok`、`code`（失败时）、`durationMs`；**严禁打印原始 `openid`、昵称、自由文本、签名或任何环境变量密钥**。
- `admin-auth.ts` 与 `ops` 告警日志严禁打印 `ADMIN_HMAC_SECRET`、`signature` 或 `OPS_ALERT_WEBHOOK_URL` 原文。

## 7. 定时任务与每日 04:00 维护编排

- **每日 04:00 建任务防重**：`tick` 在北京时间 `beijingHour >= 4` 时以固定 `_id = daily_maint_<YYYYMMDD>` 幂等入队，重复触发只建一次（云数据库与内存仓储均按 `_id` 冲突幂等返回已有任务）。
- **新增每日维护阶段 `cost_monitor`**：排在既有 `reconcile` 之后（`inactive_cities → expired_history → expired_records → foreign_market → cleanup → reconcile → cost_monitor`），执行昨日真实玩家成本估算、跨月预算结转、80% 预警 / 100% 自动停新与免费环境到期检查；按 `budgetDeadlineMs` 支持可重入。
- **结算延迟巡检节流**：`tick` 每 10 分钟最多执行一次（受实例时间戳与 `ops_alerts_state.lastSettlementCheckAt` 双重节流，且仅在 `settlement_enabled === true` 且剩余预算充足时运行），按 `(state, next_settle_at)` 查逾期地区（`limit(20)`）并核对 8 小时内有无在线城市，避免无意义数据库读费用。

## 8. 运维工具 `tools/ops/` 命令原型

`tools/ops/cli.mjs` 为零新增依赖的 Node ESM CLI，按如下优先级选择调用通道：
1. `--memory`：启动本地内存后端演练/自测；
2. 环境变量 `OPS_ENDPOINT_URL`：使用 Node 内置 `fetch` 发送 HMAC 签名 `POST`；
3. 默认云端通道：读取 `apps/client/config/wechat.json` 与 `MINIPROGRAM_PRIVATE_KEY_PATH`，复用 `miniprogram-ci` 的 `scfInvokeFunction` 发送 HMAC 签名直调事件到 `game` 云函数。

远端通道均要求配置 `ADMIN_HMAC_SECRET`（缺失时直接报错退出，绝不回显密钥值）。

```bash
# 1. 查看运营总览（开关、月度预算与当日/本月估算费用、免费环境、告警与失败任务）
node tools/ops/cli.mjs status
# 示例输出：
# === CityLink 运营状态 (2027-01-01 09:00 CST) ===
# [预算与费用] 月份=2027-01 | 上限=100.00 元 | 本月累计=38.40 元 (38.4%) | 全月预测=115.20 元
# [免费环境] 套餐=free | 到期日=2027-01-05 (剩余 4 天)
# [运营开关] new_player_paused=false | invite_enabled=true | settlement_enabled=true | ad_enabled=true | sync_interval_sec=120
# [活动告警] (1 条)
#   - [WARN] free_env_expiring:2027-01-01: 免费云环境将于 4 天后到期，请尽快转为付费环境

# 2. 修改运营开关（60 秒内全实例生效，当前实例立即刷新）
node tools/ops/cli.mjs set-switch invite_enabled false
node tools/ops/cli.mjs set-switch sync_interval_sec 300
node tools/ops/cli.mjs set-switch pause_border_deadlines true

# 3. 录入上月广告收入或手动覆盖月度上限（单位：元，CLI 转为整数分；下限 100 元）
node tools/ops/cli.mjs set-budget --month 2026-12 --ad-revenue 260.50
node tools/ops/cli.mjs set-budget --manual-cap 300

# 4. 配置免费环境到期日或标记已转付费
node tools/ops/cli.mjs set-free-env --plan free --expires 2027-01-15 --remind-days 7
node tools/ops/cli.mjs set-free-env --plan paid

# 5. 确认告警 / 手动触发昨日成本巡检 / 重跑失败任务
node tools/ops/cli.mjs ack-alerts --all
node tools/ops/cli.mjs run-cost-check --date 2026-12-31
node tools/ops/cli.mjs retry-job --job-id daily_maint_20270101
```

## 9. 并发变更与错误矩阵

### 9.1 并发变更策略

| 场景 | 策略 |
| --- | --- |
| 维护者 `ops.setBudget` 与每日 04:00 跨月结转同时写 `cost_budget_config` | 使用 `ops_switch.compareAndSetSwitch` 事务条件更新（对比 `updated_at`/状态重试），不丢失手动填写的广告收入 |
| 每日维护触发超限自动停新与维护者手动调整其他开关 | 各自独立 key（`new_player_paused`、`cost_monitor_state`、`ops_alerts_state`），互不覆盖；当日已评估标记防重复自动覆盖手动解锁 |
| 同一分钟多次触发 04:00 维护或同一秒两次 `tick` | `daily_maint_<YYYYMMDD>` 靠 `_id` 唯一防重；`job_queue` 靠 `(state, lease_until)` 事务抢占租约 |
| 并发写 `ops_alerts_state` | 使用 `compareAndSetSwitch` 合并更新，按 `alert.id` 去重 |

### 9.2 错误处理矩阵

| 错误类型 | 处理方式与返回 | 数据影响 |
| --- | --- | --- |
| 输入非法（未知开关名、类型不对、越界、上限 < 100 元、非法日期） | Zod 校验拒绝，返回 `BAD_REQUEST` | 无写入 |
| 业务规则不允许（邀请关闭调 `invite.create`、广告关闭调 `ad.begin`、停新时首城新玩家选址/建城、非失败任务调 `ops.retryJob`） | 分别返回 `INVITE_DISABLED`、`AD_DISABLED`、`NEW_PLAYER_PAUSED`、`BAD_REQUEST` | 无写入；老玩家不受停新影响 |
| 无权限（未配 `ADMIN_HMAC_SECRET`、签名错、超 ±5 分钟窗、重复 `nonce`、玩家或 `bot:<id>` 调 `ops.*`） | 鉴权失败返回 `UNAUTHORIZED`，身份越权返回 `FORBIDDEN` | 无写入；写不含密钥的脱敏告警日志 |
| 资源不存在（`ops.retryJob` 指向不存在的 `jobId`） | 返回 `NOT_FOUND` | 无写入 |
| 并发冲突（`compareAndSetSwitch` 碰撞） | 内部有限重试（沿用云开发事务重试）；仍冲突返回 `INTERNAL` | 保持一致，不产生脏状态 |
| 依赖失败（Webhook 超时/失败、云数据库临时异常） | Webhook 超时（≤500 ms）或失败吞掉并记录脱敏日志；DB 异常在 `tick` 中单阶段隔离记录 `tick_stage_failed`，管理请求返回 `INTERNAL` + `requestId` | 持久化告警与主业务不受 Webhook 影响 |
| 重复提交（同日多次触发 04:00 建任务、同告警重复触发、同月多次录入同一月收入） | 任务按 `_id` 幂等、告警按 `id` 去重、收入按月份键幂等覆盖 | 不重复建任务、不刷屏推送 |

## 10. 测试要点与判定表映射

1. **开关拦截与 60 秒缓存**：`new_player_paused` 拒绝首城新玩家且放行已有玩家（含老玩家重开新城）；`invite_enabled = false` 时 `invite.create` 返回 `INVITE_DISABLED`、`enter(inviteCode)` 正常进入无留位；`ad_enabled = false` 拒绝 `ad.begin`/`ad.complete` 但不锁 `end_city`；`settlement_enabled = false` 跳过结算且不误报延迟；`pause_border_deadlines`、`sync_interval_sec`、`ad_free_grant_enabled` 与 60 秒缓存命中/失效。
2. **HMAC 管理通道安全**：无 `openid` 合法 `admin` 签名通过；缺密钥/错签名/篡改 body/超 5 分钟/重放 `nonce` 全部返回 `UNAUTHORIZED`；`bot:<id>` 与带 `openid` 玩家调用 `ops.*` 返回 `FORBIDDEN`；HTTP `POST /ops` 与直调双路径等价。
3. **成本保护与预算结转**：按分项成本表计算且排除 `kind === 'bot'`；无广告收入 100 元上限、有收入取 `max(100 元, 上月广告收入)`、读不到沿用上月并告警且支持手动填；80% 预警不关停新；100% 累计自动开启 `new_player_paused = true` 且老玩家不受影响。
4. **免费环境、结算延迟、任务失败与每日维护**：免费环境 7/3/1/0 天提醒与转 `paid` 清除；结算延迟超 2 周期告警与追平清除；`job_queue` 重试 ≥ 3 与 `failed` 告警及 `ops.retryJob` 恢复；每日 04:00 重复触发只建一次 `daily_maint_<YYYYMMDD>`；Webhook 超时失败不阻断；日志含 `openidHash` 且绝不出现原始 `openid` 与密钥。
5. **CLI `tools/ops/`**：`status`、`set-switch`、`set-budget`、`set-free-env`、`ack-alerts`、`run-cost-check`、`retry-job` 在 `--memory` 与签名校验路径下全部可测通过。

Last changed: #43 (2027-01-01)
