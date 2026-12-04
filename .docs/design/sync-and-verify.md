# 同步和校验框架设计（#29）

本设计落实 Issue #29（`feat: 同步和校验框架`），覆盖 REQ-002（云存档）、REQ-021（防作弊与服务端校验）、REQ-022（同步、断网与维护），并落地 `#25` 云平台限制结论与 `ADR-0012`、`ADR-0013`。上游规则见 `game-design.md` 第 9 节、`data-model.md` 第 1/4–7/10/14 节、`server-impl.md` 第 3/6 节、`sim-impl.md` 第 0 节、`ui-map.md` 第 1/4 节。

> 本 Issue 不含：完整主城地图/建筑绘制（#28）、道路与建造工具（#30）、分区与楼生长模拟（#31）、公共服务（#32）、完整邻居线头工具（#35）、地区结算任务（#36）、激励视频观看流程（#37）、完整离线补算 UI B2（#38）。本 Issue 交付上述系统共用的同步、离线队列、二进制存档/已核数据、入账、校验截断、中断补做、重建基线、限流与 N2/N3 界面框架。

---

## 1. 画面、流转与动效

### 1.1 复用已确认效果图

本 Issue 直接复用 `.docs/design/ui-screens/` 中已确认的效果图，不重画原型：

| 编号 | 页面 | 效果图 |
| --- | --- | --- |
| N2 | 版本更新（兼容小卡“稍后/重启” + 协议/配置不兼容整屏仅“重启”） | `ui-screens/N2.jpg` |
| N3 | 断网和维护（城市名旁断网小图标、顶部维护条“维护中，预计 HH:MM 结束”、联网按钮置灰带断网图标） | `ui-screens/N3.jpg` |
| N1 | 在另一台设备上打开了（整屏“在这台继续”） | `ui-screens/N1.jpg` |
| S4 | 等待和失败通用样式（10 秒超时按失败处理） | `ui-screens/S4.jpg` |

### 1.2 顶部状态位与 N2/N3 交互流转

- **城市名旁状态位**：
  - 断网 / 同步失败进入离线态 / 服务器维护中：显示 N3 断线小图标；若处于服务器维护中，第二行下方额外显示 N3 顶部维护条 `维护中，预计 HH:MM 结束`（无预计时间时显示 `服务器维护中，请稍候`），右侧让开信封与“我的城市”列；需联网按钮（如地区、升级、线头操作等入口）置灰并附断线小图标，本地建造与模拟照常。
  - 在线且离线队列仍有未确认批次或正在上传同步：在城市名旁同一状态位显示待同步小标记（同步队列清空后自动消失，不弹窗）。
- **版本更新（N2）**：
  - **兼容新版本**（客户端通过 `wx.getUpdateManager` 监听到新版本已下载就绪，且服务端仍兼容当前协议）：弹出 N2 小卡，标题 `新版本准备好了`，正文 `重启一下就能用`，青色按钮 `稍后`（关闭小卡继续游玩）、绿色按钮 `重启`（调用 `applyUpdate()`）。
  - **协议或配置不兼容**（服务端返回 `CLIENT_OUTDATED` 或 `CONFIG_OUTDATED`）：弹出 N2 整屏遮罩，标题 `这个版本太旧了`，副标题 `重启后自动更新`，仅保留绿色按钮 `重启`，不可关闭。
- **城市已结束（`CITY_ENDED`）**：同步或进入返回 `CITY_ENDED` 时，停止一切同步重试、丢弃未同步本地队列，切到城市已结束状态（展示 K1 占位页与“开新城”入口）。
- **资金静默平滑修正动效**：
  - 收到服务端 `adjustDelta`（截断更正）或新 `credit` 计入时，逻辑资金立即更新为准确值，不弹窗；界面显示的资金数字在 `1.2 秒`（1200 ms）内平滑插值过渡到目标真实资金值（每秒/逐帧更新展示）。
  - 视觉快照测试按起止稳定帧捕获。

---

## 2. 协议契约 v4（`@city-link/protocol`）

### 2.1 版本与兼容性

- `PROTOCOL_VERSION = 4`
- `MIN_PROTOCOL_VERSION = 3`（服务端同时兼容 v3 与 v4；`protocolVersion < 3` 返回 `CLIENT_OUTDATED`；`configVersion` 若传入且低于 `CONFIG_VERSION - 1` 返回 `CONFIG_OUTDATED`）。
- 请求分批硬上限遵循 `#25` 实测结论：
  - 客户端单次 `city.sync` 序列化请求体上限 `256 KB`（262,144 字节），超出时按 `partIndex` / `partCount` 分批发；
  - 服务端单次回包封顶 `≤ 512 KB`（远低于云函数 1 MB 硬上限）。

### 2.2 错误码更新

在 v3 的 15 个 `ErrorCode` 基础上新增 1 个错误码，共 16 个：

| 新增错误码 | 可自动重试 | 语义与客户端处理 |
| --- | :---: | --- |
| `MAINTENANCE` | 是（指数退避） | 运营开关开启维护模式；`GameResponse` 失败分支可携带可选字段 `maintenanceUntil?: string`（`HH:MM`，北京时间）。客户端不丢弃本地离线队列，展示 N3 顶部维护条并按指数退避重试 |

`RETRYABLE_ERRORS = ['INTERNAL', 'SYNC_CONFLICT', 'WORLD_PREPARING', 'RATE_LIMITED', 'MAINTENANCE']`。

`gameResponseSchema` 失败分支向后兼容扩展为：
`{ ok: false, code: ErrorCode, requestId: string, maintenanceUntil?: string }`。

### 2.3 动作清单与核心字段

1. **`enter`（v4 扩展，兼容 v3）**：
   - 进入在用城市时，先检查 `city.status`（非 `active` 则清理未完标记并返回 `city_ended`），再对未完成的 `last_batch_result` 执行幂等补做（不改标记）。
   - 响应向后兼容新增可选字段：`syncIntervalSec`（读 `ops_switch`，默认 `120`）、`maintenance`（`{ active: boolean; until?: string }`）；`activeCityBootstrapSchema` 新增可选字段 `saveFile`、`saveSeq`、`saveHash`、`saveMoney`、`adjustPending`、`needsBaselineRebuild`（当 `saveSeq < syncSeq` 时为 `true`）。
2. **`session.resume`（v4 扩展，兼容 v3）**：
   - `forceTakeover = true` 仅更新 `city.session_id` 与 `session_at`，**不递增 `sync_seq`**；若 `last_batch_result` 有未完成写入则先执行幂等补做（不改标记）。
   - 响应附带最新 `syncIntervalSec`、`maintenance` 与 `city` 引导数据（含 `saveSeq`/`syncSeq`/`pendingCredits`）。
3. **`city.sync`（新增）**：
   - 请求：`action: 'city.sync'`、`cityId`、`batchId`、`partIndex`（1 起）、`partCount`（≥1）、`sessionId`、`syncSeq`、`configVersion`、`clientSentAt`、`changes`（增量变更：分区段、建筑增删改、道路/铁路增删改、设施增删改、工程记录与取消记录、操作日志）、`summaryReport`（`unmetDemand` 与 `throughRouteCongestion`）、`moneyDelta`、`taxReportedByClass`、`expenseReported`、`xpDelta`、`creditsApplied`、`saveHeader?`（刚上传存档的 `saveSeq`、`saveFile`、`saveHash`、`saveMoney`、`schemaVersion`）、`baselineRebuild?`（`saveHash` + 全量对象摘要，仅在重建基线时提交）、`immediateOps?`（当场确认操作清单：`build_border` / `connect_border` / `demolish_border` / `cancel_stub`）。
   - 响应：`serverTime`、`syncSeq`、`adjustDelta`（本次截断调整量，0 表示未截断）、`adjustPending`、`cityInbox`（`creditSeq`、`portsVersion`、`mailVersion`、`adjustFlag`、`tollPending`）、`newCredits`（`seq > creditsApplied` 的入账列表）、`offlineClaim?`（本次新建的离线收益记录）、`regionResult?`（若有更新的地区结算）、`adResults`（已执行广告结果列表）、`freeGrantRemaining`（各用途当日剩余次数）、`gameDate`、`immediateOpResults`（与请求清单逐项对应，原样返回 `accepted` / `rejected` / `cancelled` 及原因码）、`syncIntervalSec`、`maintenance?`。
4. **`credit.list`（新增）**：
   - 请求：`action: 'credit.list'`、`cityId`、`afterSeq`（非负整数）。
   - 响应：`serverTime`、`credits`（按 `seq` 升序返回最多 100 条）、`latestSeq`。

---

## 3. 二进制文件格式与编解码（`libs/sim`）

遵循 `ADR-0012`，`libs/sim` 直接依赖 `fflate`（纯 JS 同步 `gzipSync` / `gunzipSync`），配纯 TS 确定性 `CRC32` 与 `SHA-256`（零浮点、零 `Date`、零 `Math.random`、零 Node/DOM API）。

### 3.1 完整存档文件（`CTSV` v1）

- 云存储路径：`saves/<cityId>/full.ctsv.gz`；本地存储双份写：槽位 A / 槽位 B（主键 `city_save_<cityId>_a` / `_b` + 元信息指针 `city_save_<cityId>_meta`，轮流写入并先验 CRC32 再切指针；读取时若主槽损坏自动回退另一槽）。
- 原始二进制结构（整体 gzip 压缩）：
  - 固定 48 字节头部：`magic = 'CTSV'`（4B）、`schemaVersion`（u16）、`configVersion`（u16）、`saveSeq`（u32）、`simTime`（u32）、`money`（i64/双 u32 安全整数分）、`creditsApplied`（u32）、`flags`（u32）、`payloadByteLength`（u32）、`payloadCrc32`（u32）与预留位。
  - 负载段：按段头（`sectionId` u8 + `byteLength` u32）依次封装定长类型数组/RLE 分区段、建筑列数组、道路/铁路/设施/工程对象段与手机本地模拟/状态段（`localNetSinceAck`、`tutorialStep`、`firstTaxReported` 等）。
- `saveHash`：对压缩后字节流计算纯 TS SHA-256（64 位小写十六进制），客户端上传存档成功后于下一次 `city.sync` 上报 `saveHeader`；服务端记入 `city.save_hash` 与 `city.save_money`，重建基线严格核对 `saveHash === city.save_hash`。

### 3.2 已核数据文件（`CTVF` v1）

- 云存储路径：`verified/<cityId>/<syncSeq>.ctvf.gz`（仅云函数读写）。
- 原始二进制结构（整体 gzip 压缩）：
  - 头部：`magic = 'CTVF'`（4B）、`verifiedVersion`（u16）、`configVersion`（u16）、`syncSeq`（u32）、`payloadByteLength`（u32）、`payloadCrc32`（u32）。
  - 内容严格对应 `data-model.md` 第 7 节：RLE `zone_map`、`buildings`、`objects`、`road_graph`、`rail_graph`、`totals`（各类岗位、学历人数、分区格数、维护费下限）、`ports`、`sale_caps`、`constructions`（服务端认定的开工/完工时刻与已付额，用于校验取消退款与工期）。

---

## 4. 服务端同步、校验、并发与容错规则

### 4.1 15 步盖章同步流程（`apps/server/src/modules/city` + `trade`）

严格遵循 `data-model.md` 第 7 节 15 步与 `#29` 补充评论：

1. **读 `city` 与状态检查**：
   - 若 `city.player_id !== player.id` 返回 `NOT_FOUND`。
   - 若 `city.status !== 'active'`：不补做，若 `last_batch_result.postCommitDone === false` 则直接标记完成，返回 `CITY_ENDED`。
2. **中断补做（`last_batch_result.postCommitDone === false`）**：
   - 按 `last_batch_result` 幂等补建 `offline_claim` + 离线 `credit`、启动记下的 `city_end` 任务、重做当场确认操作清单中状态为 `accepted` 的项（已为目标状态或已记录 `cancelled_construction` 的跳过；失败/被抢先则记 `cancelled_construction`、本城 `city_inbox.ports_version + 1` 并改清单项为 `cancelled`）。
   - 补做期间不改 `postCommitDone` 标记，记录 `hadPendingPostCommit = true` 供第 7/10 步重判全部接口与重写 `city_summary`。
3. **会话与批次幂等检查**：
   - `city.session_id !== req.sessionId` → 返回 `SESSION_EXPIRED`。
   - `req.batchId === city.last_batch_id` → 直接按 `city.last_batch_result` 原样回复（含当场操作清单结果，不从 `border_pair` 反推），并照常读取最新 `city_inbox` 与新 `credit`。
4. **读 `city_inbox` 与下载旧已核数据文件**（首次同步 `sync_seq === 0` 或无文件时按空城基线构造）。
5. **增量校验与重建基线（`libs/sim` 纯函数）**：
   - 普通同步：夹紧开工时刻到 `[last_sync_at, serverNow]`；核对完工时刻（未到 `finish_at` 却报在用按在建算，已完工不回退）；校验建筑星级/岗位/住宅人数上限、分区与设施建造费下限（减去服务端见过在建又取消的退款）与维护费下限；计算税上限、经验上下限与资金守恒区间，超出即截断得出 `adjustDelta`；按指数衰减公式更新 `verified_tax_by_class` 与 `verified_hours`（半衰期取自 `BALANCE_CONFIG_V1`，离线时段不计入）。
   - 重建基线（`baselineRebuild`）：仅接受 `saveHeader.saveHash === city.save_hash`（不匹配拒绝 `BAD_REQUEST`），资金以 `city.save_money` 为基线、等级与经验以 `city` 为准、`credits_applied` 取存档头并重计后续入账，全量重算已核数据。
6. **只算不写**：计算离线收益 `offline_claim`（间隔超过 `10 分钟` / 机器人 `60 分钟`）、接口重判与当场操作检查结果、期限/破产到期判定、满 1 小时过路费转 `credit` 金额、已确认待执行 `ad_grant`、最新 `region_result` 与 `city_summary` 写入内容。
7. **上传新已核数据文件** `verified/<cityId>/<nextSyncSeq>.ctvf.gz`。
8. **盖章（条件更新 `city`）**：
   - 原子条件：`status === 'active' && sync_seq === expectedSeq && session_id === req.sessionId`。
   - 随盖章一并更新 `sync_seq = expectedSeq + 1`、`last_sync_at`、`last_batch_id`、`verified_file`、`credits_applied`、`adjust_pending`、`verified_tax_by_class`、`verified_hours`、`save_hash`/`save_money`/`save_seq`（若上报存档头）及完整 `last_batch_result`（含 `postCommitDone: false`，若盖章后无任何外部写入则直接置 `true`）。
   - **盖章失败处理**：立即删掉刚上传的新已核数据文件，重读 `city`：
     - `status !== 'active'` → 返回 `CITY_ENDED`（不重来）；
     - `session_id !== req.sessionId` → 返回 `SESSION_EXPIRED`（不重来）；
     - 其余为同会话并发冲突 → 3 秒内自动重来一次（从第 1 步重新执行），仍失败返回 `SYNC_CONFLICT`。
9. **盖章后写入（第 13 步）**：
   - 每个事务开头先读 `city`，若 `city.sync_seq !== stampedSeq || city.status !== 'active'` 立即停手不写（交由新章补做或随城市结束终止）。
   - 依次执行：`offline_claim` + 离线 `credit` 同事务写入；过路费 `credit` 不存在才写入且写入成功才扣 `toll_pending` 并更新 `toll_credited_at`；执行已确认 `ad_grant`；当场确认操作与其余接口变更按 `version` 条件写 `border_pair`，并在**同一事务**内完成对方 `city_inbox.ports_version + 1`、线头信 `mail` 原地更新与 `city.running_port` 条件更新；建 `city_end` 分段任务；条件写 `city_summary`（仅 `existing.sync_seq < stampedSeq && !existing.ended` 时写）。
   - 全部完成后以 `sync_seq === stampedSeq` 为条件将 `last_batch_result.postCommitDone` 置 `true`。
10. **清理旧已核数据文件**与按游戏日幂等写 `sync_audit`（统计项，中断不补做）。

### 4.2 `#29` 两项并发与所有权细化决定（同步回写 `data-model.md`）

1. **线头信 `_id` 换主人处理**：
   - 线头信 `_id` 保持 `border_pair编号_侧_kind`（不带 `city_id`）。
   - 城市结束清理该城 `border_pair` 时，同步将旧主人在该接口该侧的线头信标为已解决并清空归属（或删除）。
   - 当新城市入住同一位置且该接口再次开始期限时，事务内按同一 `_id` **原地覆写** `player_id`、`city_id`、`payload`、`created_at`，并清空 `read_at`、`resolved_at`、`expires_at`，再给新主人当前城市的 `city_inbox.mail_version` 加一。
2. **换设备接管与同步交错并发**：
   - `session.resume(forceTakeover=true)` 仅更新 `city.session_id` 与 `session_at`，不改 `sync_seq`。
   - 盖章条件同时检查 `status === 'active' && sync_seq === expectedSeq && session_id === req.sessionId`。
   - 交错路径 A（设备 B 在设备 A 盖章前接管）：设备 A 盖章原子失败 → 删临时已核文件 → 重读见 `session_id` 已变 → 返回 `SESSION_EXPIRED`，零副作用。
   - 交错路径 B（设备 A 刚盖章完成、第 13 步尚未写完时设备 B 接管并发起进入/同步）：设备 B 进入或同步第 1 步按 `last_batch_result` 幂等补做未完写入；设备 B 随后盖新章使 `sync_seq` 推进；设备 A 残余事务读到新 `sync_seq` 后立刻停手不写，保证数据最终一致、绝不回退或重复入账。

### 4.3 限流与维护开关（`apps/server/src/handler` + `ops`）

- 遵循 `ADR-0013`，在 `handler` 入口完成协议版本校验并解析出 `openidHash` 后，执行实例内存滑窗限流（默认 `60 次 / 60 秒`，上限从 `ops_switch` 键 `rate_limit_per_min` 的 60 秒缓存读取；桶数上限 `10,000`，超限先清理过期桶再淘汰最旧桶），超限返回 `RATE_LIMITED`。
- `ops_switch` 支持维护开关 `maintenance`（`{ active: boolean, until?: string }`）与同步间隔 `sync_interval_sec`（默认 `120`）；维护开启时，除 `ping` 与 `enter`（允许返回维护状态）外的写操作直接返回 `MAINTENANCE` 并携带 `maintenanceUntil`。

---

## 5. 客户端同步、离线队列与本地双份存档（`apps/client`）

### 5.1 离线队列与单通道串行同步（`net`）

- 保证同一时刻最多一个 `city.sync` 请求在途（单飞队列锁）；请求单次超时 `10 秒`。
- 玩家断网或请求失败时，操作先在本地生效，按批次持久化到离线队列存储（每批分配稳定 `batchId`），按 `≤ 256 KB` 切分为有序分批。
- 重试策略：仅对网络异常与 `RETRYABLE_ERRORS` 自动指数退避重试（`2s → 4s → 8s → 16s → 32s → 60s` 封顶 + 抖动），网络恢复或前台唤醒时立即重置退避并补发；收到 `SESSION_EXPIRED`、`CITY_ENDED`、`CLIENT_OUTDATED`、`CONFIG_OUTDATED` 立即停止重试并转交界面处理。
- 在线定时器按服务端下发的 `syncIntervalSec`（默认 `120 秒`）周期同步，退后台时立刻额外触发一次同步。

### 5.2 本地双份存档与云端上传（`platform` + `game`）

- 本地存档采用双槽位写入（A/B 交替写 + CRC32 校验 + 指针切换），断电或写半截不损毁上一份可用存档。
- 上传时机：城内数据有改动（`dirty`）时，每 `5 个现实分钟`、退后台以及当场确认操作成功后，压缩生成 `CTSV` v1 并直传云存储 `saves/<cityId>/full.ctsv.gz`，在下一次 `city.sync` 中上报 `saveHeader`。
- 启动/恢复时若 `saveSeq < syncSeq`（例如换设备或本地存档缺失/落后），从云端下载完整存档并走 `baselineRebuild` 同步流程，资金以服务端 `save_money` 与后续未计入 `credit` 为准。

### 5.3 资金入账与静默平滑修正（`game`）

- 客户端维护 `money`（真实逻辑资金）、`displayMoney`（平滑展示资金）与 `creditsApplied`。
- 收到 `newCredits` 后严格按 `seq` 升序跳过 `seq <= creditsApplied` 的条目并逐条累加 `money`，推进 `creditsApplied` 于下次同步回报。
- 收到非零 `adjustDelta` 时静默累加到 `money`（资金守恒），启动 `1.2 秒` 平滑过渡把 `displayMoney` 推向最新 `money`，不弹窗。

---

## 6. 验收与测试矩阵

- **协议与编解码（`libs/protocol`、`libs/sim`）**：v4/v3 兼容、`MAINTENANCE` 错误码、`CTSV`/`CTVF` 压缩往返与 CRC32 损坏检出、纯 TS SHA-256 确定性、税/资金/支出/经验截断资金守恒、开工夹区间、完工时间核对、指数衰减滑动平均、离线收益计算、重建基线校验。
- **服务端（`apps/server`）**：重复批次幂等原样回复、乱序/旧 `syncSeq` 拒绝、会话过期与换设备接管交错（盖章前/盖章后两条路径）、盖章条件更新失败删临时文件并在 3 秒内自动重试一次、盖章后中断补做（`offline_claim`/`credit`/当场操作清单/`city_end`）、过路费入账写成了才扣 `toll_pending`、`border_pair` + `city_inbox` + 线头信（含换主人原地覆盖）+ `running_port` 同事务、城市结束 `sync_seq + 1` 拦截旧同步与 `city_summary.ended` 防覆盖、单玩家滑窗限流 `RATE_LIMITED`、维护模式 `MAINTENANCE`、重建基线。
- **客户端（`apps/client`）**：每 2 分钟/运营配置间隔与退后台同步、单在途锁、断网操作入队与指数退避重试、>256 KB 分批拆包、本地双份写坏槽回退、5 分钟/退后台/当场操作上传存档、`credit` 按 `seq` 顺序计入与 `adjustDelta` 1.2 秒静默平滑、全错误码处理（`N1`/`N2`/`N3`/`CITY_ENDED`）、视觉快照回归（`N2` 兼容小卡、`N2` 协议不兼容整屏、`N3` 断网与维护条 + 顶部未同步标记）。

Last changed: #29 (2026-12-04)
