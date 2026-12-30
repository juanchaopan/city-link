# ADR-0026 我的城市、城市结束、参观快照、改名与账号注销（协议 v14）

- 状态：已接受
- 日期：2026-12-30
- 相关需求：#39、REQ-020、REQ-024、REQ-025

## 背景

在 #27、#35、#37、#38 分别落定开局、接口期限、激励视频与离线回来之后，城市完整生命周期与账号体系剩下四个关键架构边界需要统一：

1. **参观快照的格式与存储边界**：K1 城市结束画面（最后一眼灰色全景）、J1 我的城市/历史城市缩略图与历史城市只读查看（I3b）都需要一份不含资金、分配表、模拟数据与自由文字的只读快照，供本 Issue 与后续 #40（好友实地参观）共用。
2. **30 天内付费改名的扣费归属**：开局取名不算改名，首次改名免费，之后距上次改名不到 30 天收费 `renameCityFee`（¥5,000）。若由客户端事后随 `city.sync` 上报支出核对，会引入改名后中断漏扣与跨步对账复杂度。
3. **玩家主动结束城市与立即开新城的衔接**：K2 确认结束后玩家立刻看到 K1，常会马上点“开新城”。`city_end` 属于 6 步接力任务，若完全等待每分钟 `tick` 才释放 `slot` 与 `player.city_id`，玩家在 K1 立即开新城会被阻塞。
4. **账号注销与 3 秒超时的矛盾**：REQ-024 要求注销无撤回期、确认后直接注销、注销后再进入是新玩家，同时微信免费云函数超时上限仅 3 秒，完整清理历史城市、快照、站内信、好友、邀请、留位、订阅额度、校验记录与激励广告记录匿名化无法保证在单次请求内全部完成。

## 候选方案

### 1. 参观快照格式与路径

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 在 `libs/sim` 新增独立版本化二进制格式 `CTVS v1`（`fflate` 同步 gzip 压缩），云存储路径 `visit/<city_id>/<sync_seq>.bin.gz`，含格子层（分区与清森林）、楼外观、设施、道路/铁路干线及人口与满意度表情摘要；客户端按游戏日、退后台与收到 `CITY_ENDED` 时上传并调用 `city.registerVisit` 登记 `city.visit_file` | 体积小（目标约 100 KB）、严格只读不含敏感字段，与 `CTSV`/`CTVF` 统一编解码体系，#40 好友实地参观可直接复用；需新增 `CTVS v1` 编解码与往返测试 |
| 方案 B（未采纳） | 精简 JSON + gzip 存云存储 | 编码略快，但满城约 1 万栋楼的 JSON 体积与手机解析耗时偏大，与既有二进制体系不统一 |

### 2. 30 天内付费改名扣费方式

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 服务端 `city.rename` 在单事务内校验 30 天间隔、内容安全与当前余额，付费时直接扣减 `city.money`（同步扣减已登记的 `city.save_money` 防止重建基线退费），同事务更新 `city.name`、`city.name_status`、`city.name_changed_at` 与 `city_snapshot.name`；客户端改名前先尽量冲刷一次同步，成功后按响应的 `feeCharged` 本地直扣且不计入 `expenseReported` | 防作弊、无跨步漏扣或重扣竞态，与 ADR-0025 离线维护费直扣一致；改名前若尚未同步，余额以服务端已核资金为准 |
| 方案 B（未采纳） | `city.rename` 仅改名并登记待核费用，由客户端随下次 `city.sync` 的 `expenseReported` 上报 | 延续“资金由手机写”，但增加未核账目、中断补做与离线队列重排复杂度 |

### 3. 玩家主动结束城市（`end_city`）与开新城衔接

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `ad.complete` / `ad.freeClaim` 执行 `end_city` 时，在事务内原子将 `city.status` 置为 `ending`（`sync_seq + 1`、`end_reason = 'player_ended'`、`ended_at = nowMs`、`end_step = 1`、`city_summary.ended = true`）并入队 `city_end`；当次请求在剩余耗时预算内立即尽力推进 `city_end` 剩余步骤，超预算或遇并发冲突则留给 `tick` 按 `end_step` 接力；若玩家立刻点“开新城”时仍在释放中，`slot.preview` 先顺带推进一次或返回 `WORLD_PREPARING` 稍候重试 | 常规场景玩家在 K1 立刻可点“开新城”，零等待；超时与中断 100% 由 `end_step` 幂等兜底 |
| 方案 B（未采纳） | `end_city` 仅入队，完全等每分钟 `tick` 执行 | 逻辑略简，但玩家在 K1 立即点“开新城”可能需等待长达 1 分钟 |

### 4. 账号注销（`account.delete`）与重进新玩家

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `account.delete` 事务内立即将 `player.status` 置 `deleting`、立即删除 `player_openid` 映射、若存在在用城市则原子置 `ending`（`player_ended`），并入队 `account_delete` 分段任务；当次请求内先按预算推进首批清理，剩余由 `tick` 按游标接力删完并匿名化 `ad_grant` / `free_grant`（清空 `player_id`），最后删除 `player` 文档 | 确认注销后立刻重进即可作为全新玩家开局（不设撤回期），同时全部重型清理严格受 `TICK_BUDGET_MS` 保护不超 3 秒 |
| 方案 B（未采纳） | 待 `account_delete` 后台任务全部清理完最后一步再删 `player_openid`，期间重进拦截提示注销中 | 确认注销后短期重进被阻塞 1–2 分钟，不符合“注销后再进入是新玩家”的即时体验 |

## 决策

1. **协议升级至 v14（兼容 v13）**：`PROTOCOL_VERSION = 14`，`MIN_PROTOCOL_VERSION = 13`。
   - **新增动作**：
     - `city.list`：返回玩家当前在用城市摘要（若有）与全部历史城市列表（含 `level`、`population`、`endedAt`、`endReason`、`regionName`、`climate`、`visitFile`、地形文件标识、`nameStatus`、`nameChangedAt`）。
     - `city.rename`：校验 12 字素与内容安全，首次改名（`name_changed_at === null`）、满 30 天或 `name_status === 'violated'` 免费（违规强制改名不更新 `name_changed_at`、不占 30 天冷却）；30 天内收费 `renameCityFee`，单事务直扣 `city.money` 与已登记的 `city.save_money`。
     - `city.deleteHistory`：永久删除指定历史城市的 `city`、`city_summary`、`city_snapshot`、`city_inbox`、`credit_counter`、`credit`、`offline_claim`、`reward` 与云存储文件（`visit_file`/`save_file`/`verified_file`）。
     - `city.registerVisit`：登记客户端已上传的参观快照 `visitFile` 与 `syncSeq`；允许归属调用者的 `active`、`ending`、`history` 城市调用（支持收到 `CITY_ENDED` 后补传最后一张快照），仅当 `syncSeq` 更新或尚无快照时覆盖并清理旧快照文件。
     - `account.updateProfile`：修改玩家昵称（最多 12 字素、过内容安全，违规态改名后恢复 `approved`）与系统动物头像（`1..12`，同步更新在用城市 `city_snapshot.avatar_id`）。
     - `account.delete`：立即置 `player.status = 'deleting'`、删除 `player_openid`、触发在用城结束并入队 `account_delete` 分段任务，先执行首批清理后返回 `{ deleted: true }`。
   - **既有结构向后兼容扩展**：
     - `NameStatus` 新增 `'violated'`（事后被判违规）。
     - `EndedCitySummary` 增加可选字段 `level`、`population`、`regionName`、`climate`、`visitFile`、`terrainFileId`、`terrainCacheKey`、`terrainVersion`。
     - `ActiveCityBootstrap` 增加可选字段 `nameChangedAt`、`visitFile`、`population`。
     - `EnterResult` 增加可选字段 `playerNameStatus` 与 `playerCityCount`。
     - `CitySyncResult` 增加可选字段 `cityName`、`cityNameStatus`、`playerNickname`、`playerNameStatus`，同步时若服务端发现违规标记立即下发触发 S2 强制改名卡。
2. **`CTVS v1` 参观快照格式（`libs/sim`）**：
   - 二进制魔数 `CTVS`、版本号 `1`，经 `fflate` 同步 gzip 压缩，路径 `visit/<city_id>/<sync_seq>.bin.gz`。
   - 仅含只读渲染所需字段：网格尺寸与城市元数据（等级、人口、满意度分档、游戏时间）、分区与清森林 RLE、建筑外观（锚点、尺寸、类型、类别、品种、造型种子、星级、密度）、农田外观、设施与奖励建筑外观、道路/高架/路口/铁路干线与地铁站；严禁包含资金、账本、岗位分配表、模拟队列及任何自由文本。
   - `CTSV` 维持 v7，`CTVF` 维持 v1。
3. **城市结束 6 步可重入接力（`city.end_step`）**：
   - 四种结束途径（30 天不上线 `inactive`、线头到期 `border_deadline`、破产保护到期 `bankrupt`、玩家主动结束 `player_ended`）统一先原子写入 `status = 'ending'`、`sync_seq + 1`、`end_reason`、`ended_at`、`end_step = 1`、冻结当前 `population` 并入队 `city_end`。
   - `city_end` 严格按 `data-model.md` 第 8 节 6 步推进并持久化 `end_step`：`1` 结束中 + `sync_seq+1` → `2` `city_summary.ended = true` → `3` 逐份清理 `border_pair`（清己侧、取消对方接线工程并退款、重排对方期限、发“邻居结束了”站内信、保留邻居高速/铁路线头）→ `4` 释放 `slot` 与 `player.city_id`、地区 `city_count - 1` 回到 `open` → `5` 删除云存储 `save_file` 与 `verified_file`（保留 `visit_file`）→ `6` `city.status = 'history'`。
4. **每日维护任务（`daily_maintenance`）补齐完整阶段与游标**：
   - 在 `TICK_BUDGET_MS` 内按阶段游标分段推进：`inactive_cities`（30 天未上线结束在用城）→ `expired_history`（180 天未上线清除历史城市与快照）→ `expired_records`（已读已解决超过 30 天的站内信、过期 `slot_offer` 与留位、已计入超过 7 天的 `credit`）→ `foreign_market` 与 `cleanup`（既有外国市场与 3 天前 `region_result` 清理）→ `reconcile`（对账 `city ↔ slot`、`player.city_id` 与 `border_pair`，不一致以 `slot` 为准修正）。
5. **不新增第三方依赖、部署目标、静态检查、测试科目或密钥**：继续沿用 `fflate`、`zod`、PixiJS 8 与内存/云开发双适配器。

## 理由与代价

- **好处**：参观快照轻量只读且为 #40 打好底座；付费改名与离线维护费保持统一的服务端直扣防作弊模型；主动结束城市和账号注销兼顾 3 秒云函数超时与“结束即开新城 / 注销即新玩家”的即时体验。
- **代价**：`city` 文档新增可选字段 `visit_file`、`population`、`end_step`（旧文档缺省安全兼容，无需原地迁移）；`account.delete` 与 `daily_maintenance` 需在内存和云开发两套适配器同时补齐分段清理与对账仓储方法。

## 什么时候应该重新考虑

- 历史城市数量极多或好友频繁参观导致云存储请求费显著上升时，可为参观快照引入更长的客户端本地版本缓存策略或 CDN 缓存头。
- 未来合规要求从“无撤回期立即注销”改为“冷静期可撤回”时，只需把 `player_openid` 删除移至冷静期结束阶段并在 `enter` 增加撤回入口。

Last changed: #39 (2026-12-30)
