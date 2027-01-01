# ADR-0028 新手引导、首次接线头引导与首笔税自定义事件上报（协议 v16）

- 状态：已接受
- 日期：2027-01-01
- 相关需求：#41、REQ-001、REQ-028

## 背景

在 #32（水电与公共服务）、#34（经济、等级与站内信）、#35（邻居线头）与 #36（地区结算与码头）落地之后，新手引导与首笔税上手时长统计存在三个架构边界需要定案：

1. **按玩家只出现一次的“去接上”引导标记与新手引导运营开关**：`identity` 模块的 `player` 文档已预留 `guide_connect_done` 字段（建档默认 `false`），`ops_switch` 已规划新手引导开关，但二者均未接入协议。客户端 #35 仅靠本地 KV 存储（`player-hints.ts`）去重，换手机后会重复出现“去接上”引导；同时运营端尚无法在异常时热关新手引导。
2. **引导进度与首笔税已上报标记的数据持久化**：`CTSV v7`（`libs/sim/src/save-codec.ts`）的 `localState` 已内置 `tutorialStep: u16`、`firstTaxReported: bool` 与 `seenNewTags: string[]`。但目前 `libs/sim/src/hourly-accounting.ts` 在首笔税入账时直接无条件将 `state.firstTaxReported = true`，会导致客户端上报链路尚未真正发送微信自定义事件前即被标记为“已上报”，造成漏报。
3. **REQ-028 首笔税时长统计的跨端抽象**：REQ-028 决议明确服务端不另存统计，由客户端在玩家第一座城市（`player.city_count === 1`）收到第一笔税时通过微信自定义事件（`wx.reportEvent`）上报从 `city.created_at` 到第一笔税入账时刻的服务端时长与小游戏版本类型（开发版/体验版/正式版）。客户端 `Platform` 接口尚未提供运行版本读取与自定义事件上报端口。

## 候选方案

### 1. 协议升级与服务端标记

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 升级协议至 `PROTOCOL_VERSION = 16`（`MIN_PROTOCOL_VERSION = 15`）；在 `identity` 模块新增幂等接口 `account.completeConnectGuide`（仅按上下文 openid 将 `player.guide_connect_done` 置 `true`）；在 `ops` 模块新增 `ops_switch.tutorial_enabled`（默认 `true`，实例缓存 60 秒）；`enter` 与 `session.resume` 返回可选 `guideConnectDone` 与 `tutorialEnabled` | 跨设备与开新城严格只触发一次“去接上”引导；运营可 1 分钟内热开关新手引导；字段全部可选，完全兼容 v15 客户端，无模块循环依赖 |
| 方案 B（未采纳） | 不新增服务端写入接口，仅下发 `tutorialEnabled`，继续仅靠本地 KV 记录“去接上”引导 | 换手机或清理本地缓存后会重复触发“去接上”引导，不符合 REQ-001 跨设备一致性与 `data-model.md` 第 3 节 |

### 2. 引导进度与首笔税已上报标记存储

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 沿用 `CTSV v7` 既有 `localState.tutorialStep`（按城编码五步进度与完成/跳过终态）和 `localState.firstTaxReported`（移除 `libs/sim/src/hourly-accounting.ts` 内的提前置位，改为仅客户端完成第一笔税自定义事件上报后置 `true` 并随完整存档上云），不升级存档版本，不新增数据库集合或索引 | 零存档格式迁移风险、零额外云数据库读写成本；换手机恢复完整存档后无缝续接未完成步骤且不重报首笔税事件 |
| 方案 B（未采纳） | 升级至 `CTSV v8`，新增独立引导子状态与首笔税上报时间戳字段 | 需新增编解码迁移分支与回归样本，收益不足 |

### 3. REQ-028 微信自定义事件与版本类型抽象

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 在 `apps/client/src/platform/types.ts` 扩展 `getAppEnvVersion()`（返回 `'develop' \| 'trial' \| 'release' \| 'web'`）与 `reportAnalyticsEvent(eventName, data)`；微信专有调用（`wx.getAccountInfoSync`、`wx.reportEvent`）严格隔离在 `apps/client/src/platform/wx/`，异常静默降级、严禁携带 openid 或自由文本；网页侧记录至内存队列供开发调试与单测验证 | 严格遵守 `platform/wx` 隔离边界与 REQ-028 零服务端存储决议，网页版与单测可完整验证上报载荷与幂等去重 |
| 方案 B（未采纳） | 暂不接 `wx.reportEvent`，先由服务端新增统计接口或集合暂存 | 违反 REQ-028 与 #43 评论确定的零服务端留存存储决议，且增加云数据库写入成本 |

## 决策

1. **协议升级至 v16（兼容 v15）**：
   - `PROTOCOL_VERSION = 16`，`MIN_PROTOCOL_VERSION = 15`。
   - 新增动作 `account.completeConnectGuide`：无业务参数（仅请求头 `protocolVersion` 与 `action`），由 `identity` 模块按调用上下文 `openid` 幂等将 `player.guide_connect_done` 更新为 `true`，返回 `{ serverTime, guideConnectDone: true }`。
   - 扩展 `enter` 与 `session.resume` 响应新增两个可选布尔字段：`guideConnectDone?: boolean`（来自 `player.guide_connect_done`）与 `tutorialEnabled?: boolean`（来自 `ops_switch.tutorial_enabled`，缺省视为 `true`，云函数实例缓存 60 秒）。
   - `player` 集合旧文档若缺省 `guide_connect_done`，读取时安全兼容为 `false`，无需数据迁移或新增索引。
2. **存档与规则库职责边界**：
   - 保持 `CTSV v7`、`CTVF v1`、`CTVS v1` 与 `CTLN v1` 格式不变。
   - 完整存档 `localState.tutorialStep`（`u16`）按城市记录新手引导进度及完成/跳过终态；每座新城默认从 `0` 起步，随完整存档同步上云，中途退出或换手机恢复时从当前未完成步骤续接。
   - `libs/sim/src/hourly-accounting.ts` 不再在 `creditTax` 中直接改写 `state.firstTaxReported`；`firstTaxReported` 仅由客户端在第一座城（`player.city_count === 1`）首次收到大于 0 的税收并调用 `reportAnalyticsEvent` 后置为 `true` 并标脏存档。
   - 客户端本地 `player-hints.ts` 继续作为 `guide_connect_done` 的离线缓存兜底，在线收到服务端 `guideConnectDone: true` 时同步落本地，本地完成时在在线状态下静默回写 `account.completeConnectGuide`。
3. **客户端 `Platform` 接口扩展**：
   - 在 `apps/client/src/platform/types.ts` 新增 `AppEnvVersion`、事件载荷类型以及 `getAppEnvVersion()`、`reportAnalyticsEvent(eventName, data)` 两个最小端口。
   - 微信侧实现严格置于 `apps/client/src/platform/wx/`，读取 `wx.getAccountInfoSync().miniProgram.envVersion`（异常回退 `'release'`）并调用 `wx.reportEvent(eventName, data)`（API 缺失或抛错时静默忽略，不中断主循环）；网页侧返回 `'web'` 并将事件记录到内存数组供调试和单元测试断言。
4. **不新增第三方依赖、组件、部署目标、静态检查、测试科目、风险规则或密钥**。

## 理由与代价

- **好处**：跨设备“去接上”引导严格只出现一次；新手引导支持 60 秒热开关；零存档版本升级与零新增数据库集合/索引；REQ-028 首笔税时长上报彻底与微信平台解耦且完全可测。
- **代价**：新增 1 个轻量化 `account.completeConnectGuide` 协议动作与 `Platform` 两个接口方法；需同步更新 `libs/sim` 中依赖 `creditTax` 直接置位 `firstTaxReported` 的相关测试（如有）。

## 什么时候应该重新考虑

- 若后续需要新增多条按玩家持久化的教学/事件标记，可将 `account.completeConnectGuide` 演进为统一的引导标志位集合接口（保持向后兼容）。
- 若未来微信小游戏自定义事件上报需要补报重试队列或新增多维度漏斗埋点，可在 `apps/client/src/game/` 下抽离独立分析上报器而不影响 `Platform` 最小端口契约。

Last changed: #41 (2027-01-01)
