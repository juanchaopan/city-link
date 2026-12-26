# ADR-0021 经济、等级与站内信的协议 v9、CTSV v6 存档与升级发奖发信事务

- 状态：已接受
- 日期：2026-12-25
- 相关需求：#34、REQ-006、REQ-007、REQ-021、REQ-043、REQ-047

## 背景

Issue #34 落地城市经济（四类税率与收支明细、过路费上限、资金为负与破产保护）、等级与十级解锁（经验增长、联网确认升级、每玩家每级仅发一次升级奖励）和站内信（待处理与通知两栏），涉及四项架构边界：

1. 协议 v8 没有联网升级、站内信列表/已读/领奖接口，`city.sync` 未上报四类税率 `taxByClass`，`enter` 与 `city.sync` 未返回破产保护完整状态（含离线到期后的在线缓冲剩余时间）。
2. 完整存档 `CTSV v5` 未持久化最近 24 个游戏小时收支明细（用于 C1 曲线与分项收支条）、累计经验里程碑 `xp_level_at`、破产保护本地计时与仅存手机的本城通知信（工期超 10 分钟完工、资金为负、破产保护）。
3. 升级奖励须严格保证“两台设备同时点升级只升一次”与“同一玩家第二座城再到同一级不发奖励”，领奖入账须防重并和 `credit`、`city_inbox.credit_seq`、`city_inbox.mail_version` 保持原子一致。
4. 破产保护到期时，如果玩家离线须待回城后再给 1 个游戏日（24 分钟）在线缓冲，在线到期才在 `city.sync` 盖章判定城市结束。

## 候选方案

### 1. 协议扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升至 v9（兼容 v8）：新增 `level.up`、`mail.list`、`mail.markRead`、`mail.claimReward` 四个动作；`city.sync` 请求增可选 `taxByClass`；`enter` 与 `city.sync` 响应补充破产保护状态、经验总额与税率字段 | 复用既有单入口 `game` 路由与会话鉴权；v8 客户端继续兼容，不增外部依赖 |
| 方案 B（未采纳） | 把升级、领奖、读信全部塞进 `city.sync` 负载 | `city.sync` 职责过重，没城市的玩家无法读信，升级仪式与领奖反馈也要等同步周期 |

### 2. 完整存档扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `CTSV` 升至 `schemaVersion = 6`（向后兼容 v1 到 v5），新增 `SECTION_ECONOMY_PROGRESS = 18`（经验、`xp_level_at`、破产本地状态、最近 24 游戏小时收支环形历史）与 `SECTION_LOCAL_MAIL = 19`（仅存手机的本城通知信） | 换手机或重开游戏时 C1 曲线、破产倒计时与本城通知不丢；旧版读档平滑补默认值 |
| 方案 B（未采纳） | 只升协议 v9，24h 曲线与本城通知信仅放内存 | 重开游戏后曲线和本城通知信清空，且与 `data-model.md` 第 6、13 节矛盾 |

### 3. 升级发奖与站内信存储

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 启用 `data-model.md` 已规划的 `reward`（`trade` 模块）与 `mail`（`ops` 模块）集合，提供内存与微信云开发双适配器；`level.up` 在单事务内按 `level === L` 条件更新 `city.level`，并在未领过时写 `player.levels_rewarded`、`reward`、`mail` 与 `city_inbox.mail_version + 1`；`mail.claimReward` 在单事务内防重写 `credit` 并置位 `reward.claimed_at` 与 `mail.resolved_at` | 天然防并发双升、跨城重发与重复领奖；不引入新集合名或跨模块直连集合 |
| 方案 B（未采纳） | 先把奖励与站内信内嵌在 `player` 文档数组里 | 违反 `data-model.md` 第 10、13 节分表约定，后续线头信、好友申请与公告接入还要迁移 |

## 决策

1. **协议 v9（兼容 v8）**：`PROTOCOL_VERSION = 9`，`MIN_PROTOCOL_VERSION = 8`。
   - 新增动作：`level.up`、`mail.list`、`mail.markRead`、`mail.claimReward`。
   - `city.sync` 请求新增可选字段 `taxByClass`（四类税率 `low | normal | high`）；v8 客户端不传时沿用服务端既有 `city.tax_by_class`。未建成市政厅（`city_hall`）时四类税率必须一致，否则服务端按住宅档统一并记审计。
   - `enter` 的 `activeCityBootstrapSchema` 与 `city.sync` 响应补充 `xpTotal`、`taxByClass`、`bankruptSince`、`bankruptDeadline`、`bankruptOnlineLeftSec` 与 `mailVersion`（均为可选或向后兼容字段）。
2. **存档 `CTSV v6`（兼容 v1 到 v5）**：`SAVE_SCHEMA_VERSION = 6`，保留 `MIN_SUPPORTED_SAVE_SCHEMA_VERSION = 1`。新增 `SECTION_ECONOMY_PROGRESS = 18` 与 `SECTION_LOCAL_MAIL = 19`；读取 v1–v5 时两个新段自动填默认空值。`CTVF v1` 不改版本号。
3. **服务端仓储与事务**：
   - `trade` 模块新增 `reward` 集合仓储接口与双适配器（`_id = mail_id`），复用 `grantCreditIdempotent` 事务语义完成 `mail.claimReward`（`source = 'level_reward'`，`source_id = reward.mail_id`）。
   - `ops` 模块新增 `mail` 集合仓储接口与双适配器，按 `player_id` 分栏查询并清理过期已读/已解决通知信（30 天）；待处理与未领取信不过期。写信与解决信时通过 `city` 公开接口递增当前在用城市的 `city_inbox.mail_version`。
   - `city` 模块新增 `level.up` 服务：事务内校验会话与 `status === 'active' && level === L && xp_total >= threshold(L + 1)`，递增等级并按 `player.levels_rewarded` 决定是否发放一次性升级奖励与站内信。
   - `city` 文档新增 `xp_level_at`（10 级首次达标时刻表）与 `bankrupt_online_left`（离线破产到期后的在线缓冲秒数），增量兼容既有文档。
4. **破产保护与经验核验**：
   - 红线、12 小时破产保护、离线停红线、离线到期后 24 分钟在线缓冲与到期触发 `city_end` 全部使用 `libs/sim` 纯整数共享函数，两端一致。
   - `city.sync` 延续并补齐经验上下限（含资金为负与“很差”满意度人口项归零、按来源过滤入账经验）与支出下限核验。
5. **无新增外部依赖、无新部署目标、无新密钥**：不改动 `Taskfile.yml`、CI 必需检查或云环境配置。

## 理由与代价

- **好处**：协议、存档、表结构与 `data-model.md` / `server-impl.md` 保持一致；升级防并发、每玩家每级一次奖励、入账防重均由单事务条件更新兜底；为 #35（线头信）、#36（过路费结算）、#37（激励视频翻倍）、#38（离线收益）和 #39（城市结束）打好直接复用的底座。
- **代价**：协议兼容测试需覆盖 v8 与 v9，存档兼容测试需覆盖 v1 到 v6；新增两个集合的云开发适配器须在 #45 体验版联调时同步建索引 `(player_id, category, created_at)`。

## 什么时候应该重新考虑

- 当单玩家站内信查询频率显著上升（如公告与好友申请高频增长）时，再评估为 `mail.list` 引入增量游标缓存。
- 当 #37 接入激励视频与翻倍后，`mail.claimReward` 与广告执行器共用同一份 `reward` 事务防重锁，若微信回调链路变化再调整执行时机。

Last changed: #34 (2026-12-25)
