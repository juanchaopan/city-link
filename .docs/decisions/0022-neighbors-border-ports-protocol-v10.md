# ADR-0022 邻居边界接口、期限调度与微信订阅消息的协议 v10 与配置边界

- 状态：已接受
- 日期：2026-12-26
- 相关需求：#35、REQ-013、REQ-040、REQ-044

## 背景

Issue #35 落地邻居连通与边界接口全链路（修到边界、接线头、拆边界段、撤销线头、7 天期限与排队/冻结/宽限/暂停开关、新城市 3 天保护期、跨地区口岸标注、线头与邻居站内信、微信订阅授权与每小时服务通知），涉及三项架构边界：

1. 协议 v9 仅有 `city.neighbors`（含四邻地形与干线折线）与 `city.sync`（含 `immediateOps`），缺少独立的边界接口列表查询、拖到边界时的单边可建性只读检查与订阅授权额度上报接口；同时 `city.neighbors` 未携带跨地区口岸信息，`immediateOp` 未区分接线头所用的具体设施/干线类型（匝道、高速、货运站、铁路），`enter` 启动数据缺少 `portsVersion` 与 `runningPort`。
2. `CTSV v6` 已完整覆盖路网、铁路、设施、工程与本地通知信，接口权威状态保存在服务端 `border_pair` 集合，需明确是否因客户端一次性引导/订阅提示标记升级存档格式。
3. 微信服务通知要求服务端声明 `subscribeMessage.send` 云调用权限、启用 `wx_notify_quota` 集合并配置微信订阅消息模板 ID；模板 ID 需在公开测试（#45）前完成微信后台申请，当前开发与内测阶段须支持安全降级运行。

## 候选方案

### 1. 协议扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升至 v10（兼容 v9）：新增 `border.list`、`border.checkEdge`、`notify.subscribe` 三个轻量动作；扩展 `city.neighbors` 跨地区口岸字段（`gatewayId`、`regionName`）；`immediateOp` 增加可选 `head`；`enter` 启动数据补充可选 `portsVersion` 与 `runningPort` | `ports_version` 变化时按需拉取接口，不重传四邻干线；拖到边界检查与写同步解耦；v9 客户端继续向后兼容 |
| 方案 B（未采纳） | 保持协议 v9，把接口列表与边检查塞进 `city.neighbors` 和 `city.sync` | 每次接口变化都要重传四邻干线折线，拖到边界的只读预览被迫耦合写入同步流程 |

### 2. 存档格式与一次性提示存储

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 保持 `CTSV v6` 与 `CTVF v1` 不变；按玩家仅出现一次的界面提示标记（首次“去接上”一步引导、首次造码头/货运站订阅提示）存入客户端本地 KV（按 `playerId` 隔离） | 不增加存档格式版本，且城市结束删档后跨城仍不重复提示，无额外数据库读写 |
| 方案 B（未采纳） | 将 `CTSV` 升至 v7 新增边界缓存与提示标记段 | 存档版本膨胀，且单城存档在城市结束时删除，无法满足“按玩家只出现一次、开新城不重复”的要求 |

### 3. 微信订阅消息模板与环境变量

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 线头期限与破产保护拆为双模板独立配置：客户端放 `apps/client/config/wechat.json` 可选 `subscribeTemplates`（`borderDeadline`、`bankruptDeadline`）；服务端放可选环境变量 `WX_SUBSCRIBE_TMPL_BORDER`、`WX_SUBSCRIBE_TMPL_BANKRUPT`；未配置时安全跳过真实云调用，#45 申请模板后填入即生效 | 文案字段按场景精准匹配；开发期与 CI 无需真实模板即可完整测试配额与发信策略 |
| 方案 B（未采纳） | 线头期限与破产保护共用单模板 `WX_SUBSCRIBE_TMPL_URGENT` | 少申请一个模板，但两种场景的文案参数难以精准区分 |

## 决策

1. **协议 v10（兼容 v9）**：`PROTOCOL_VERSION = 10`，`MIN_PROTOCOL_VERSION = 9`。
   - 新增动作：
     - `border.list`：按 `cityId` 返回本城关联的全部 `border_pair` 视图（含对侧状态、跨地区口岸标识、冷却期、取消工程编号）、当前 `portsVersion` 与 `runningPort`。
     - `border.checkEdge`：按 `cityId`、`edge`、`kind` 只读返回该边界是否可建、整边拒绝原因（保护期/已有同种接口/冷却期/空白位置/无相邻口岸）、冷却剩余天数、已有接口格号，以及过滤邻居地形 `edge_buildable`、邻居已核设施/干线与异种接口最小间距（8 格）后的可建格区间列表。
     - `notify.subscribe`：上报 `wx.requestSubscribeMessage` 授权结果（模板种类与接受次数），服务端累加 `wx_notify_quota`。
   - 兼容扩展：
     - `city.neighbors` 扩展支持经口岸（`gateway`）相邻的跨地区邻居，并在条目中附带可选 `gatewayId`、`regionId`、`regionName`。
     - `city.sync` 的 `immediateOpSchema` 新增可选 `head`（`'highway' | 'rail' | 'ramp' | 'freight_station'`），区分接线头是接匝道/货运站还是继续延伸高速/铁路。
     - `enter` 与 `session.resume` 的 `activeCityBootstrapSchema` 新增可选 `portsVersion` 与 `runningPort`。
2. **保持 `CTSV v6` 与 `CTVF v1` 不变**：
   - 边界接口权威状态由服务端 `border_pair` 维护；客户端通过 `city_inbox.ports_version` 按需拉取 `border.list`。
   - 玩家级一次性标记（`firstConnectStubGuided`、`firstPortSubscribePrompted`）存放在客户端 `platform.storage`（键带 `playerId`）。
3. **服务端模块、定时任务与云调用配置**：
   - `apps/server/cloud/config.json` 在 `permissions.openapi` 中新增 `"subscribeMessage.send"`。
   - `ops` 模块启用 `wx_notify_quota` 集合仓储接口与内存/云开发双适配器（`_id = ${playerId}_${template}`），并增加微信订阅消息发送端口（内存测试替身 + CloudBase `cloud.openapi.subscribeMessage.send` 实现）。因微信定时触发器 `tick` 无调用者上下文 `OPENID` 而 `subscribeMessage.send` 必传 `touser = openid`，在 `wx_notify_quota` 中仅以 **AES-256-GCM 密文**字段 `openid_enc` 暂存（密钥由既有环境变量 `OPENID_HASH_SALT` 经域隔离 SHA-256 派生，无需新增密钥），严禁落库明文 `openid`；仅在发送瞬间内存解密，当 `remaining === 0`、发送失败清零或账号注销时立即清空 `openid_enc`。
   - `ops` 模块 `ops_switch` 支持 `"pause_border_deadlines"`（记录暂停状态与 `pausedAt`），关闭时将暂停时长一次性幂等补回到全部在走期限并重算 `next_due_at`。
   - `tick` 按 `server-impl.md` 第 7 节顺序在 `TICK_BUDGET_MS` 预算内依次执行：接口期限处理（按 `next_due_at`：启动等待/排队期限、冻结到期回退、完工转接好、宽限过期入队 `city_end`）→ 分段任务（`city_end` 清理边界接口/退款/重排/发邻居结束信并释放位置、`city_move_in`、`prepare_country`、`open_region`）→ 每小时（北京时间小时游标幂等）订阅通知任务与每日保护期明天结束提醒信。
   - 新增服务端可选环境变量 `WX_SUBSCRIBE_TMPL_BORDER` 与 `WX_SUBSCRIBE_TMPL_BANKRUPT`；客户端 `apps/client/config/wechat.json` 增加可选 `subscribeTemplates` 字段（默认空字符串占位）。
   - 云开发数据库索引要求（#45 联调核对）：`border_pair` 建 `(city_a)`、`(city_b)`、`(next_due_at)` 索引；`wx_notify_quota` 建 `(player_id)` 索引（主键 `_id = ${playerId}_${template}`）。
4. **无新增外部依赖、无新部署目标、无新 CI 必需检查**：`Taskfile.yml` 与 CI 流水线保持不变。

## 理由与代价

- **好处**：边界接口拉取与拖拽预览彻底轻量且只读；协议 v9 与 v10 平滑双版本兼容；存档格式不升版降低回归面；双订阅模板在无真实微信模板 ID 时安全跳过、上线零代码改动即可启用。
- **代价**：协议单测须覆盖 v9 与 v10 兼容行为；`tick` 在免费环境 3 秒超时下须严格遵守 `TICK_BUDGET_MS` 预算并把状态持久化到 `next_due_at` / `job_queue` / 小时游标，确保中断后下一分钟续跑无重复。

## 什么时候应该重新考虑

- 若后续引入除高速/铁路外的跨城边界设施，再评估是否需要升级 `CTVF` 或调整 `border_pair.ports` 键结构。
- 若 #45 微信后台审核只批复单一紧急提醒模板，可在环境变量中把 `WX_SUBSCRIBE_TMPL_BORDER` 与 `WX_SUBSCRIBE_TMPL_BANKRUPT` 指向同一模板 ID，无需修改代码。

Last changed: #35 (2026-12-26)
