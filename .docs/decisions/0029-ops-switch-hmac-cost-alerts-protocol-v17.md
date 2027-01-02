# ADR-0029 运营开关、HMAC 管理通道、成本保护与告警监控（协议 v17）

- 状态：已接受
- 日期：2027-01-01
- 相关需求：#43、REQ-027、REQ-028

## 背景

在 #35（邻居线头）、#36（地区结算）、#37（激励视频）、#39（每日维护全阶段）、#40（邀请与好友）与 #41（新手引导与 REQ-028 首笔税自定义事件上报）先后落地之后，项目仍缺四块线上运营与成本保护闭环：

1. **运营开关缺口与已有玩家豁免**：`ops_switch` 已具备 60 秒实例缓存并覆盖 `new_player_paused`、`tutorial_enabled`、`sync_interval_sec`、`maintenance`、`pause_border_deadlines`、`settlement_enabled`、`settlement_cycle_sec` 与广告细分开关，但缺少邀请总开关（`invite_enabled`）与激励视频总开关（`ad_enabled`）；且 `city.create` 当前对 `new_player_paused` 未区分首城新玩家与已有玩家重开新城（与 `world` 模块已有 `player.city_count === 0` 口径不一致）。
2. **无 `openid` 管理通道的 HMAC 鉴权**：`apps/server/src/index.ts` 目前在无 `openid` 时仅放行 `tick` 定时触发与 `adCallback` HTTP 回调，维护者尚无法通过带签名的管理通道查看或调整开关、预算、告警与失败任务，也未为 #44 机器人预留统一的 HMAC 身份签名格式。
3. **每日成本估算、自动停新与免费环境到期提醒**：按 REQ-027 与 `data-model.md` 第 15 节，需每天按分项成本表估算真实人类玩家费用（排除机器人），月度上限无广告收入时为 100 元/月、有收入后取上月广告收入且不低于 100 元（读不到沿用上月、支持手动填）；接近上限时告警、超过上限时自动开启 `new_player_paused` 保护且不影响已有玩家；同时在免费环境到期前提醒转付费，并在地区结算延迟或后台任务失败超阈值时告警。
4. **运维 CLI 形态**：按 2026-11-14 用户决定（PR #48 / REQ-028），留存与来源看微信小游戏后台，不写留存查询脚本、服务端不另存留存统计；`tools/ops/` 聚焦运营开关、费用估算、预算配置与告警巡检，需尽量零新增依赖与凭证负担。

## 候选方案

### 1. 协议版本与无 `openid` 管理通道

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升级至 `PROTOCOL_VERSION = 17`（`MIN_PROTOCOL_VERSION = 16`），在 `libs/protocol` 新增 `INVITE_DISABLED` 错误码与 `ops.*` 管理接口 Schema；云函数无 `openid` 路径同时支持直调事件与 HTTP POST，要求携带由 `ADMIN_HMAC_SECRET` 计算的 HMAC-SHA256 签名（附 5 分钟时间窗与常时间比对），区分 `admin` 与供 #44 预留的 `bot:<id>` 身份；未配置密钥时一律拒绝 | 错误码语义清晰、管理请求与玩家请求严格共用 Schema 校验并物理隔离权限；#44 机器人可直接复用同一套 HMAC 鉴权端口 |
| 方案 B（未采纳） | 保持协议 v16（邀请关闭复用 `FORBIDDEN`），管理协议仅留在 `apps/server` 内部 | 邀请关闭与权限不足混淆，客户端与 CLI 无法共享严格协议类型 |

### 2. 成本估算状态、预算与告警存储

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 复用既有 `ops_switch` 集合，按固定键存储结构化运营配置与监控状态（预算与上月广告收入、免费环境到期配置、每日成本估算汇总、活动告警与告警阈值状态），零新增云数据库集合与索引 | 零建库建索引运维成本、每日维护仅增极少读写；所有状态均经 `OpsSwitchRepository` 双适配器契约覆盖 |
| 方案 B（未采纳） | 新增独立 `ops_cost_daily` 与 `ops_alert` 集合与索引 | 需在云开发控制台额外建库建索引并在每日维护增加清理阶段，对单人维护收益偏低 |

### 3. 维护者告警通知渠道

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 告警必写云函数结构化告警日志并持久化至 `ops_switch` 告警状态供 `tools/ops` 查询确认；若配置了可选云函数环境变量 `OPS_ALERT_WEBHOOK_URL`（支持企业微信/飞书/Bark 等 JSON 文本 Webhook），额外发起短超时（≤500 ms）异步推送，未配置或发送失败时安全降级、绝不阻塞 `tick` | 零付费成本、无强依赖外部账号；未配 Webhook 可靠日志与 CLI 巡检，配好 Webhook 可实时触达手机 |
| 方案 B（未采纳） | 仅写日志与持久化状态，不支持 Webhook | 维护者须主动巡检或在云开发后台另配告警规则，应急响应偏慢 |

### 4. `tools/ops/` 运维脚本形态

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 仓库根目录新增轻量 ESM 工具 `tools/ops/`，零新增第三方依赖：直连云端默认复用根目录已有 `miniprogram-ci` 的 `scfInvokeFunction`（使用 `MINIPROGRAM_PRIVATE_KEY_PATH`），同时支持 `OPS_ENDPOINT_URL`（Node 内置 `fetch`）与 `--memory` 本地内存后端演练/单测，远端请求统一带 `ADMIN_HMAC_SECRET` 签名 | 零新增依赖与漏洞面、不要求额外腾讯云 SecretId/SecretKey 或已备案自定义域名，与 `scripts/deploy-check.mjs` 凭证体验一致 |
| 方案 B（未采纳） | 新增 pnpm workspace 包并引入 `@cloudbase/node-sdk` | 新增外部依赖与独立云密钥维护负担 |

## 决策

1. **协议升级至 v17（兼容 v16）与错误码**：
   - `PROTOCOL_VERSION = 17`，`MIN_PROTOCOL_VERSION = 16`。
   - `errorCodeSchema` 新增 `INVITE_DISABLED`（不可自动重试）。
   - `libs/protocol` 新增 `adminAuthSchema` 与管理通道请求/响应 Schema（`ops.getStatus`、`ops.setSwitch`、`ops.setBudget`、`ops.setFreeEnv`、`ops.ackAlerts`、`ops.retryJob`、`ops.runCostCheck`），仅通过无 `openid` 管理通道受理，普通玩家 RPC 路径拒绝。
2. **运营开关完整化与已有玩家保护**：
   - `ops_switch`（60 秒实例缓存）补齐 `invite_enabled`（默认 `true`）与 `ad_enabled`（默认 `true`），并与既有 `new_player_paused`、`tutorial_enabled`、`settlement_enabled`、`settlement_cycle_sec`、`ad_free_grant_enabled`、`ad_free_grant_limits`、`ad_disabled_purposes`、`pause_border_deadlines`、`sync_interval_sec`、`rate_limit_per_min`、`maintenance`、`min_client_version` 统一收口。
   - `new_player_paused` 仅限制首城新玩家（`player.city_count === 0`）；已有玩家（`player.city_count > 0`）继续经营、结束旧城后开新城均不受影响（同步修正 `city.create` 一致性）。
3. **无 `openid` HMAC 管理通道与日志脱敏**：
   - 仅当云函数上下文 `openid` 为空时受理 `adminAuth` 管理请求（带 `openid` 的玩家请求严禁走管理路径）；支持直调事件与 HTTP `POST /ops` 两种入口。
   - 签名算法为 `HMAC-SHA256(ADMIN_HMAC_SECRET, canonicalPayload)`，校验 ±5 分钟时间窗与常时间比较；通过 `AdminAuthVerifier` 端口注入（云开发适配器用 `node:crypto`，内存适配器用纯 TS HMAC-SHA256，保持 `apps/server/src/memory.ts` 浏览器兼容）；未配置 `ADMIN_HMAC_SECRET` 时严格返回 `UNAUTHORIZED`。
   - `actor` 区分 `'admin'`（可调 `ops.*` 管理动作）与 `'bot:<id>'`（为 #44 预留，禁止调用 `ops.*`）。
   - 请求结构化日志统一携带 `requestId`、`action`、`openidHash`（仅写哈希，严禁打印原始 `openid` 与任何密钥/签名明文）。
4. **每日成本估算、预算上限、免费环境到期提醒与运行告警**：
   - 全部状态文档按固定键存入 `ops_switch`（无新集合/索引）；按 `data-model.md` 第 15 节分项成本表，每日维护阶段按真实人类玩家指标（排除 `player.kind === 'bot'`）估算当日及本月累计/月度预测费用。
   - 月度上限默认 `10000` 分（100 元）；记录月度广告收入时下月上限自动取 `max(10000, 上月广告收入)`；当月若未能读取新收入则自动沿用上月上限并允许维护者手动填写。
   - 费用达到接近上限阈值（默认 80%）时触发告警；超过上限时自动将 `new_player_paused` 置为 `true` 并触发超限告警，已有玩家不受影响。
   - 免费环境配置（`env_plan: 'free' | 'paid'` 与到期日）在距离到期进入提醒窗口（默认提前 7 天，含 7/3/1 天及已过期）时触发转付费告警。
   - `tick` 中监控地区结算延迟（超出阈值周期）与 `job_queue` 失败/重试超阈值，触发持久化告警并按可选 `OPS_ALERT_WEBHOOK_URL`（≤500 ms 超时，失败不阻塞）通知维护者。
5. **运维工具 `tools/ops/` 与环境变量**：
   - 新增根目录 `tools/ops/` 轻量 ESM 脚本与单元测试（零新增依赖），支持查看运营总览/费用估算/告警、修改运营开关、维护预算与广告收入、设置免费环境到期日、确认告警与重跑失败任务；不实现留存查询脚本（遵循 2026-11-14 决定与 REQ-028）。
   - 云函数新增环境变量：`ADMIN_HMAC_SECRET`（#43 接入、#44 复用）、可选 `OPS_ALERT_WEBHOOK_URL`；本地/CI 可选 `OPS_ENDPOINT_URL`。无新增部署目标、第三方库或 CI 必需检查。

## 理由与代价

- **好处**：零新增第三方依赖与数据库集合即可打通完整的线上运维、成本熔断、免费环境到期提醒、结算/任务告警与 `#44` 机器人鉴权底座；浏览器侧内存后端继续无 Node 依赖。
- **代价**：`ops_switch` 承载少量低频监控状态文档（每日仅更新极少次）；`tools/ops/` 使用 `miniprogram-ci` 内部 `scfInvokeFunction` 时与 `apps/server/scripts/cloud-function-api.mjs` 一样依赖精确锁定的 `miniprogram-ci` 版本，升级该依赖时需一并复核。

## 什么时候应该重新考虑

- 若后续需要长期按天保留多月细粒度费用明细、告警审计流或多管理员权限分离，可将 `ops_cost_daily` 与 `ops_alert` 拆出独立集合。
- 若未来接入微信流量主开放 API 自动拉取上月广告收入，可在每日维护成本阶段接入拉取适配器，拉取失败继续走现有“沿用上月 + 手动填写”兜底路径。

Last changed: #43 (2027-01-01)
