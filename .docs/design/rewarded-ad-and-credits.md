# 激励视频和入账（#37）

本设计落实 Issue `#37`（`feat: 激励视频和入账`），覆盖 `REQ-027`（激励视频与广告不可用降级）、`REQ-039`（看视频换位置与最近看过留位）与 `REQ-046`（工地视频加速），并落实 `#25` 探针结论与 `ADR-0005`、`ADR-0024` 架构边界。

> 跨 Issue 边界：服务端 `trade` / `world` / `ops`、协议 v12 与客户端统一广告控制器完整支持全部 7 种用途及全部 9 种入账防重键；客户端 UI 在本 Issue 接入全部既有画面触点（`A1/A1b` 换位置、`C1` 领钱与 `B6a/B6b`、建造缺钱气泡 `B4` 补钱、`D8` 工地加速、`H1` 站内信升级奖励翻倍），`B2` 离线收益卡片与 `K2` 城市结束确认整屏留待 `#38`、`#39` 直接复用同一控制器。

## 1. 画面、流转与动效

### 1.1 沿用的既有定稿效果图

本 Issue 全部界面直接沿用 `.docs/design/ui-screens/` 下既有已确认效果图，不重画原型：

| 编号 | 画面与触点 | 对应定稿效果图 | 本 Issue 落地内容 |
| --- | --- | --- | --- |
| A1 / A1b | 开局/开新城位置预览与换位置 | `ui-screens/A1.jpg`、`ui-screens/A1b.jpg` | 启用底部左侧“换一个”按钮：广告可用显示金色 `▶ 换一个`，不可用显示 `换一个 今天还剩 N 次`（不带 `▶`），用完变灰 `换一个 今天还剩 0 次`，等待变转圈；下方保留最多 3 个最近看过留位缩略图（当前标 `正在看`，其余标 `剩 N 分`，点击 `slot.select` 免费切回） |
| C1 / B6b | 钱的小卡与广告不可用直接领取 | `ui-screens/C1.jpg`、`ui-screens/B6b.jpg` | 底部领钱按钮显示服务端计算的金额（`▶ 看视频领 ¥N`）；广告不可用时切换为金色 `直接领取 ¥N 今天还剩 K 次`（不带 `▶`），用完变灰 `直接领取 今天还剩 0 次`，点击等待显示 `◯ 直接领取` 防连点 |
| B6a | 主界面看视频领钱：到账中 | `ui-screens/B6a.jpg` | 资金数字与 `+` 按钮之间出现小转圈（不另占位置，人口和满意度照常显示）；金币沿虚线弧线自下飞入资金槽，资金槽下方短暂飘金字 `+¥N`；服务端确认新 `credit` 前不可花用、不计入破产红线；超时未确认静默淡出，不弹窗 |
| B4 | 建造模式钱不够：价格气泡补钱 | `ui-screens/B4.jpg` | 价格气泡显示 `差 ¥M` 与金色补钱按钮（广告可用 `▶ +¥N`；广告不可用 `直接领 +¥N` 且显示剩余次数，用完变灰）；到账后自动刷新 `差 ¥M` 并在资金足够时点亮 `✓` 确认按钮 |
| D8 | 工地气泡：视频加速 | `ui-screens/D8.jpg` | 接入真实视频/直接加速：剩余 `< 30 分钟` 写 `▶ 立即完成`（直接执行写 `立即完成 剩 N 次`），否则写 `▶ −30 分钟`（直接执行写 `−30 分钟 剩 N 次`）；等待确认期间按钮转圈，确认后立即按 `speedupSec` 扣减 `finishAt`（剩余 ≤ 0 立即完工闪光） |
| H1 | 站内信待处理：升级奖励翻倍 | `ui-screens/H1.jpg` | 接入 `[▶ 翻倍]` 按钮（广告不可用切换为 `翻倍 剩 N 次`，用完变灰）；点击等待转圈，确认后同事务发放基础奖与翻倍奖、该信移到底部变灰标 `已领取` 并触发 `B5` 微信订阅授权 |

### 1.2 核心交互流转

```mermaid
flowchart TB
  Tap[玩家点击激励视频触点] --> Net{在线且触点未关闭?}
  Net -- 否 --> Disabled[按钮置灰/断网图标，不发请求]
  Net -- 是 --> Avail{广告可用且基础库>=3.10.3?}
  Avail -- 否 --> FreeCheck{freeGrantEnabled 且未达当日上限<br/>或 purpose=end_city?}
  FreeCheck -- 否 --> Exhausted[按钮置灰：今天还剩 0 次]
  FreeCheck -- 是 --> FreeCall[按钮转圈 -> 调用 ad.freeClaim]
  FreeCall --> Apply[服务端防重执行 -> 客户端应用结果/入账]

  Avail -- 是 --> Begin[调用 ad.begin 创建 pending ad_grant]
  Begin --> Play[微信设 setServerSideVerificationData 后 show / 网页模拟播放]
  Play --> Closed{isEnded === true?}
  Closed -- 否：中途关闭 --> Silent[无奖励无弹窗，恢复按钮]
  Closed -- 是 --> Mode{adMode}
  Mode -- fallback --> Complete[领钱先展示 B6a / 其余按钮转圈 -> 调用 ad.complete]
  Complete --> Apply
  Mode -- ssv --> Pending[领钱展示 B6a / 其余按钮转圈 -> 有限次轻查 ad.status 或随同步带回]
  Pending -- 已确认并执行 --> Apply
  Pending -- 超时未到 --> FadeOut[B6a 静默淡出 / 按钮回原样；tick 2 分钟兜底执行]
```

### 1.3 通用规则、通知与权限

- **通用规则**：
  - 所有金额字段在协议与服务端均为整数分；界面沿用 `formatCardMoney`（`¥` + 千分位整数元）展示；
  - 所有每日限次一律按**北京时间（UTC+8）`YYYY-MM-DD` 00:00** 重置，不依赖容器时区或手机本地时间；
  - 断网时全部视频/直接领取按钮按 `ui-map.md` 第 4 节统一置灰并带断网小图标；点击期间按钮转圈并锁定防连点，10 秒无回应按失败处理（按钮抖动回原样 + 原因图标，不弹窗）。
- **通知**：本 Issue **不新增**任何站内信或微信服务通知种类；仅在 `H1` 升级奖励翻倍领取成功时复用既有 `B5` 订阅授权弹窗，与直接领取行为一致。
- **权限与归属校验**：
  - 所有玩家 RPC 动作均从云函数上下文取 `openid`，查得唯一 `player` 后校验目标归属：
    - `video_money`、`speed_up_construction`、`double_offline`、`extend_offline`、`end_city` 必须校验 `city.player_id === player.id` 且 `city.status === 'active'`；
    - `double_level_reward` 校验 `reward.player_id === player.id`；
    - `double_offline` / `extend_offline` 校验 `offline_claim.city_id === city.id`；
    - `reroll_slot` 校验 `player.city_id === null`（处于开局或开新城选址态）；
  - `adCallback` 仅校验微信回调签名、AES-256-CBC 解密与 `ad_grant.player_id === user_id`，不暴露内部错误堆栈，日志严禁打印明文 `openid`、密钥或解密原文。

### 1.4 动效与视觉回归关键帧

- **B6a 到账中动效**：
  - 触发：领钱触点（`C1` 或建造缺钱气泡 `B4`）看完视频后立即触发（退路模式在请求 `ad.complete` 期间展示，SSV 模式在等待 `adCallback` 确认期间展示）。
  - 运动路径：资金数字右侧出现旋转等待环（周期 `900 ms`）；3 枚金币沿贝塞尔虚线弧线自屏幕中下方飞向顶部资金槽（时长 `850 ms`）；资金槽正下方浮现金色 `+¥N` 提示（先上浮 `12 px` 停留，确认后淡出并触发资金数字按秒平滑滚动到新值；若超时未确认则静默淡出，资金数字不变）。
  - 视觉快照关键帧：因 Playwright 截图需确定性稳态帧，在效果页中以固定测试时钟冻结展示 3 组关键态——① `B6a` 到账中稳态帧（资金后转圈 + 虚线弧线飞金币 + `+¥N` 飘字，资金仍为原值）；② `B6b` 直接领取按钮三态（可用带剩余次数 / 用完变灰 0 次 / 点击转圈）；③ `A1b` 换位置态（含“换一个”视频态、广告不可用剩 N 次态、用完灰态与底部 3 个最近看过留位卡）。

## 2. 业务规则与判定表

### 2.1 七种激励视频用途与防重规则

| `purpose` | 触发入口 | 目标 `targetId` | 前置校验 | 执行动作与结果 | 入账防重键（`credit._id`） |
| --- | --- | --- | --- | --- | --- |
| `video_money` | `C1`、`B4` 缺钱气泡 | `cityId`（或空，默认当前活跃城） | 城市归属且 `active` | 服务端算金额，写 1 笔 `credit`，返回 `credit` 与 `videoMoneyAmount` | `ad_money:<adGrantId>` 或 `free_grant:<freeGrantId>` |
| `speed_up_construction` | `D8` 工地气泡 | `<constructionId>`（正整数串） | 城市归属且 `active`；工地未处于已取消状态 | 记录 `speedupSec = 1800`（30 分钟）写入 `ad_grant.result` / `free_grant`，供客户端扣减 `finishAt` 与同步核验汇总；若看视频期间已自然完工，仍标记执行成功不报错 | 无资金入账 |
| `reroll_slot` | `A1` / `A1b` 换位置 | 当前 `slotId`（排除重复抽中当前位） | `player.city_id === null`；未暂停新玩家进入（仅首城受 `new_player_paused` 限制） | 在顺序最前 4 个可用空位中抽选 1 个并建立 30 分钟留位，维持最多 3 个有效留位，返回新 `SlotPreviewResult`；若无其他可用空位返回 `NO_ALTERNATIVE_SLOT` 且**不消耗次数** | 无资金入账 |
| `double_level_reward` | `H1` 待处理升级奖励 | `mailId`（`level_reward_<playerId>_<level>`） | `reward.player_id === player.id` 且 `reward.claimed_at === null && !reward.doubled` | 单事务写入基础奖 `level_reward:<mailId>` 与翻倍奖 `level_reward_double:<mailId>`（均入账玩家当前活跃城），置 `claimed_at = now`、`doubled = true`，站内信标 `resolved_at` 并更新 `mail_version` | `level_reward:<mailId>` + `level_reward_double:<mailId>` |
| `double_offline` | `B2` 离线收益卡（UI 归 `#38`） | `offlineClaimId`（`<cityId>_<fromTime>`） | `offline_claim.city_id === city.id` 且 `!doubled` | 单事务校验 `!doubled` 置 `doubled = true`，金额取当前总税（含已延长部分：若 `extended === true` 则包含延长税，否则仅基础税），写 `credit` | `offline_double:<offlineClaimId>` |
| `extend_offline` | `B2` 离线收益卡（UI 归 `#38`） | `offlineClaimId`（`<cityId>_<fromTime>`） | `offline_claim.city_id === city.id` 且 `!extended` 且离线时长超过 `cap_hours` | 单事务校验 `!extended` 置 `extended = true`、`extra_hours = actualExtraHours`（`min(离线总游戏小时 - cap_hours, 240)`）；算延长税 `extendTax`；若 `doubled === true`，本次入账 `extendTax × 2`，否则入账 `extendTax` | `offline_extend:<offlineClaimId>` |
| `end_city` | `K2` 结束确认（UI 归 `#39`） | `cityId` | 城市归属且 `active` | 幂等入队 `job_queue` 的 `city_end` 任务（`endReason = 'player_ended'`）；**不限每日次数**，不受 `ad_free_grant_enabled` 限制 | 无资金入账 |

### 2.2 视频资金计算与经验口径（`libs/sim` 纯整数函数）

在 `libs/sim` 新增纯整数函数 `computeVideoMoneyAmount(verifiedTaxByClass, level, config)`：

1. 四类已核每小时平均税总和：`hourlyTaxSum = max(0, residential) + max(0, commercial) + max(0, industrial) + max(0, agricultural)`（单位：分/游戏小时，已是折算到“正常”税率后的滑动平均，临时调高税率无法刷高金额）。
2. 视频资金小时数：`videoMoneyGameHours = 48`（`BALANCE_CONFIG_V1.money.videoMoneyGameHours`）。
3. 本级保底：`floor = BALANCE_CONFIG_V1.money.videoMoneyFloors[clamp(level - 1, 0, 9)]`（1 级 ¥12,000 到 10 级 ¥1,200,000，整数分）。
4. 最终视频资金：`amount = max(hourlyTaxSum × 48, floor)`。
5. 经验口径（延续 `economy-level-mail.md` 第 3 节）：`ad_money` 与 `free_grant` 仅将 `max(0, amount - floor)` 计入升级经验；`level_reward` 与 `level_reward_double` 均不计入经验；`offline_double` 与 `offline_extend` 全额计入经验。

### 2.3 看视频换位置候选池与加权规则（`world`）

1. 按 `(free, order_key)` 顺序扫描空闲位置，跳过被他人有效留位（`held_by !== null && held_by !== playerId && held_until > now`）的位置及当前正在预览的 `currentSlotId`，取前 `rerollCandidatePoolSize = 4` 个可用空位作为候选池（至少 1 个，不足 4 个按实际数量）。
2. 抽选权重（确定性伪随机或服务端安全随机整数）：
   - **首次开局**（玩家无任何历史城市）：每个候选的权重 `w_i = max(1, Math.round(slot.terrain_score))`，按权重比抽中 1 个，好地形概率更高但不保证；
   - **开新城**（玩家已有至少 1 座历史城市）：候选等权（`w_i = 1`）。
3. 原子抢占留位：对抽中槽位执行 `tryHoldSlot`（30 分钟，`held_for = 'start'`）；若并发被他人抢走，从未试过的候选中重试直至成功或无候选（此时返回 `NO_ALTERNATIVE_SLOT`，绝不消耗配额）。
4. 留位上限维护：写新的 `slot_offer`（记录 `via_ad_grant_id` 或直接领取标记），并调用 `enforceHoldLimit` 保持每人有效留位（含邀请留位）不超过 `maxSlotHoldsPerPlayer = 3` 个，超出则释放最早一条；返回完整 `SlotPreviewResult`（含更新后的 `recentOffers` 最多 3 条）。

### 2.4 退路模式与直接领取配额共享规则

- **每日默认上限**（`BALANCE_CONFIG_V1.money.freeGrantDailyLimits`，可由 `ops_switch.ad_free_grant_limits` 热覆写）：
  - `video_money`: 5 次、`speed_up_construction`: 5 次、`reroll_slot`: 3 次、`double_offline`: 2 次、`extend_offline`: 2 次、`double_level_reward`: 2 次；`end_city`: 不限次。
- **共享计数**：当 `ad_mode === 'fallback'` 时，`ad.complete` 与 `ad.freeClaim` 统一向 `free_grant` 集合按 `_id = "${playerId}_${purpose}_${beijingDate}_${seq}"`（`seq` 从 `1` 试至 `limit`）原子插入占位文档：
  - 插入成功即获得唯一 `freeGrantId`，保证并发连点下绝不超发；
  - 达到 `limit` 时拒绝并返回 `AD_LIMIT_REACHED`；
  - 当 `ad_mode === 'ssv'` 时，通过微信 SSV 回调确认的 `ad_grant` **不限次数**，仅广告不可用走 `ad.freeClaim` 时受 `free_grant` 每日限次约束。
- **单玩家单条 `pending` `ad_grant`**：调用 `ad.begin` 时，若该玩家已有其他 `state === 'pending'` 的 `ad_grant`，服务端先将旧 `pending` 置为 `cancelled`（或删除/标废），再新建本次 `pending` 记录，确保玩家中途关闭广告后不会卡死下一次播放。

### 2.5 离线收益延长与翻倍金额计算（服务端）

- 设 `offline_claim` 的基础四类税为 `tax_by_class`（总和 `baseTax`），离线实际经过游戏小时数为 `elapsedHours = floor((to_time - from_time) / 60_000)`，`cap_hours = 480`，延长增量上限 `extendCap = 240`（`BALANCE_CONFIG_V1.time.offlineExtendGameHours`）。
- 可延长小时数 `extendHours = max(0, min(elapsedHours - cap_hours, extendCap))`；若 `extendHours <= 0`（离开不足 8 小时），拒绝 `extend_offline` 并返回 `BAD_REQUEST`。
- 开始翻倍或延长时，记录必须是这座城市最近一张、还没收下的，否则返回 `AD_ALREADY_CONSUMED`（见 `offline-return.md` 第 3.1 节）。
- 延长税 `extendTax` 按四类分别以整数分计算并求和：每类按 `floor(tax_by_class[c] * extendHours / cap_hours)`（若 `cap_hours > 0`，与建档时的折算税率及每小时均值严格同口径，无需另存额外浮点系数）。
- 两种顺序结果一致：
  - 先翻倍后延长：`double_offline` 入账 `baseTax` → `extend_offline` 看到 `doubled === true` 入账 `extendTax × 2`，合计额外入账 `baseTax + 2 × extendTax`；
  - 先延长后翻倍：`extend_offline` 入账 `extendTax` 并把 `extra_hours = extendHours` 落库 → `double_offline` 看到 `extended === true` 入账 `baseTax + extendTax`，合计额外入账 `baseTax + 2 × extendTax`。

## 3. 数据与接口设计（`libs/protocol` v12、`apps/server`、`apps/client`）

### 3.1 协议 v12（兼容 v11）

- `PROTOCOL_VERSION = 12`，`MIN_PROTOCOL_VERSION = 11`。
- 新增错误码（`libs/protocol/src/base.ts`）：
  - `AD_DISABLED`：该视频触点或直接领取已被运营开关关闭；
  - `AD_LIMIT_REACHED`：今日该用途次数已用完；
  - `AD_GRANT_NOT_FOUND`：`ad_grant` 不存在、不属于该玩家或已失效；
  - `AD_ALREADY_CONSUMED`：目标已完成翻倍/延长/领取或该 `ad_grant` 已执行；
  - `NO_ALTERNATIVE_SLOT`：当前无其他可切换的空闲位置。
- 新增 `adRuntimeSchema`（作为可选字段 `adRuntime` 附在 `enter`、`city.sync`、`slot.preview`、`slot.select` 响应中，保持兼容 v11）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `adMode` | `'fallback' \| 'ssv'` | 当前服务端激励视频确认模式 |
| `freeGrantEnabled` | `boolean` | 广告不可用时是否允许直接领取/执行（`end_city` 始终允许） |
| `freeGrantRemaining` | `Record<string, number>` | 当日各用途剩余次数（不含不限次的 `end_city`） |
| `freeGrantLimits` | `Record<string, number>` | 当前生效的各用途每日上限（供 UI 展示与边界判定） |
| `videoMoneyAmount` | `number`（可选，有活跃城时返回） | 服务端按 `verified_tax_by_class` 与等级保底算出的当前单次视频资金（整数分） |
| `disabledPurposes` | `AdGrantPurpose[]` | 被运营开关临时关闭的触点列表 |

- 新增 4 个客户端 RPC 动作：
  1. **`ad.begin`**
     - 请求：`{ action: 'ad.begin', protocolVersion, purpose, cityId?, targetId? }`
     - 响应：`{ serverTime, adGrantId, purpose, targetId, adMode, videoMoneyAmount?, freeGrantRemaining }`
  2. **`ad.complete`**（退路模式下确认并执行；SSV 模式下仅查询已回调结果不直接发奖）
     - 请求：`{ action: 'ad.complete', protocolVersion, adGrantId }`
     - 响应：`{ serverTime, status: 'executed' | 'pending', adGrantId, purpose, targetId, credit?, speedupSec?, slotPreview?, mail?, mailVersion?, offlineDoubled?, offlineExtended?, cityEndEnqueued?, adRuntime }`
  3. **`ad.freeClaim`**（广告不可用按天限次直接领取/执行）
     - 请求：`{ action: 'ad.freeClaim', protocolVersion, purpose, cityId?, targetId? }`
     - 响应：`{ serverTime, freeGrantId, purpose, targetId, credit?, extraCredit?, speedupSec?, slotPreview?, mail?, mailVersion?, offlineDoubled?, offlineExtended?, cityEndEnqueued?, adRuntime }`
     - 注：`double_level_reward` 返回主入账 `credit`（`level_reward_double`）与基础入账 `extraCredit`（`level_reward`），客户端两者均按 `seq` 顺序入账。
  4. **`ad.status`**（SSV 模式下按 `adGrantId` 轻查并在已确认时立即执行）
     - 请求：`{ action: 'ad.status', protocolVersion, adGrantId }`
     - 响应：同 `ad.complete`（`status: 'pending' | 'executed' | 'expired'`）。

### 3.2 微信激励广告回调 `adCallback`（HTTP 访问服务）

- 路由识别：`apps/server/src/index.ts` 在 `openid` 为空且事件包含 HTTP 访问服务结构（`httpMethod` + `path` 匹配 `/adCallback` 或 `queryStringParameters` 含 `echostr`/`signature`/`msg_signature`）时转交 `handleAdCallbackHttpEvent`。
- **GET URL 校验**：
  - 取查询参数 `signature`、`timestamp`、`nonce`、`echostr`；
  - 校验 `AD_CALLBACK_TOKEN` 非空，计算 `sha256([token, timestamp, nonce].sort().join(''))` 与 `signature` 常量时间比对（`crypto.timingSafeEqual`）；
  - 通过返回 `{ statusCode: 200, headers: { 'content-type': 'text/plain' }, body: echostr }`；失败返回 `403`。
- **POST 回调核验与 1 秒回包**：
  - 校验 `AD_CALLBACK_TOKEN` 与 `AD_CALLBACK_AES_KEY` 均已配置；
  - 支持从 query 或 JSON body 读取 `signature`（或 `msg_signature`）、`timestamp`、`nonce`、`encrypt`（加密体）；
  - 校验 `sha256([token, timestamp, nonce, encrypt].sort().join(''))` 常量时间比对；
  - 解密：`aesKey = Buffer.from(encodingAesKey + '=', 'base64')`（严格校验 32 字节），`iv = aesKey.subarray(0, 16)`，AES-256-CBC 解密后校验 PKCS#7 填充（1..32），剥离前 16 字节随机串、读 4 字节大端长度 `msgLen` 并截取 JSON 负载；
  - 提取 `transaction_id`、`user_id`、`custom_data`（`adGrantId`）；字段缺失或非法一律返回 `{ statusCode: 200, body: JSON.stringify({ is_valid: false }) }`（微信 SSV 规范以 HTTP 200 + `is_valid: false` 拒绝伪造/错配，防无意义重推；签名或解密错误返回 `403`）；
  - **仅操作 `ad_grant` 单文档**（不读其他集合，保证 1 秒内回包）：
    1. 先查 `transaction_id` 是否已存在对应 `ad_grant`：若已存在且 `id === adGrantId && player_id === user_id`，幂等返回 `is_valid: true`；若已存在但归属不同记录，返回 `is_valid: false`；
    2. 按 `adGrantId` 读单文档：若不存在、`player_id !== user_id` 或 `state !== 'pending'`，返回 `is_valid: false`；
    3. 条件更新 `state = 'verified'`、`transaction_id`、`verified_at = now`（要求 `state === 'pending'`），成功后返回 `{ is_valid: true }`。

### 3.3 `ad_grant`、`free_grant` 与 `tick` 2 分钟兜底

- `ad_grant.state` 枚举扩展：`'pending' | 'verified' | 'executed' | 'cancelled'`（`cancelled` 表示被同一玩家新的 `ad.begin` 替代或已失效，不触发执行）。
- `free_grant` 文档增加可选 `speedup_sec?: number` 字段（当 `purpose === 'speed_up_construction'` 时写入 `1800`），且 `tradeRepository.listExecutedSpeedupAdGrants(cityId)`（或新增 `listConstructionSpeedupGrants(cityId)`）同时汇总已执行的 `ad_grant` 与 `free_grant` 的加速秒数，确保同步核验工期时两类来源完全一致。
- `tick` 第 4 步（`runPendingAdGrantsTick`）：在国家汇总之后、`job_queue` 分段任务之前，在 `budgetDeadlineMs` 预算内查询 `ad_grant` 中 `state === 'verified' && verified_at <= now - 120_000` 的记录（每次最多 20 条），按用途逐条幂等执行并写入 `executed_at` 与 `result`；单条失败仅打结构化警告日志、不阻塞其余记录与后续阶段。

### 3.4 客户端平台抽象与配置

- `apps/client/config/wechat.json` 新增字段：
  ```json
  "rewardedVideoAdUnitId": ""
  ```
- `Platform` 接口（`apps/client/src/platform/types.ts`）新增：
  ```ts
  export interface RewardedVideoAdOptions {
    adGrantId: string;
    playerId: string;
    purpose: AdGrantPurpose;
  }

  export type RewardedVideoAdOutcome =
    | { status: 'completed' }
    | { status: 'dismissed' }
    | { status: 'unavailable'; reason: 'no_unit_id' | 'sdk_too_old' | 'load_failed' | 'show_failed' };

  showRewardedVideoAd(options: RewardedVideoAdOptions): Promise<RewardedVideoAdOutcome>;
  isRewardedVideoAdConfigured(): boolean;
  ```
- **`platform/wx` 适配器**：
  - 读取 `wechat.json` 的 `rewardedVideoAdUnitId`；为空时 `isRewardedVideoAdConfigured()` 返回 `false`，`showRewardedVideoAd` 直接返回 `{ status: 'unavailable', reason: 'no_unit_id' }`；
  - 校验微信基础库版本（`wx.getAppBaseInfo?.().SDKVersion ?? wx.getSystemInfoSync?.().SDKVersion`）`< 3.10.3` 时返回 `{ status: 'unavailable', reason: 'sdk_too_old' }`；
  - 复用单例 `wx.createRewardedVideoAd({ adUnitId })`，在 `show()` 之前调用 `setServerSideVerificationData({ customData: adGrantId, userId: playerId })`（若存在该方法）；若 `show()` 失败先调用一次 `load().then(() => show())`，仍失败返回 `unavailable`；监听一次性 `onClose(res)`，`res?.isEnded !== false` 返回 `completed`，否则返回 `dismissed`（并清理当次监听防止重复回调）。
- **`platform/web` 适配器**：
  - 默认可配置模拟模式（默认正常播完 `completed`，支持测试或开发参数切换为 `dismissed` / `unavailable`），严禁引入任何 `wx` 全局对象。

## 4. 并发冲突与错误处理矩阵

| 场景 / 错误类型 | 触发条件 | 服务端处理 | 客户端表现与数据影响 |
| --- | --- | --- | --- |
| 重复点击同一按钮 | 玩家连续快速点击领钱/加速/翻倍/换位置 | `ad.begin` 替换旧 `pending`；`ad.complete` / `ad.freeClaim` 受事务防重键与 `free_grant` 唯一 `_id` 保护 | 按钮点击后立即进入转圈并禁用交互，请求完成或超时前忽略后续点击 |
| `adCallback` 微信重推 / 重放攻击 | 同一 `transaction_id` 重复到达，或拿旧 `transaction_id` 企图确认新 `ad_grant` | 同一 `(transaction_id, adGrantId, player_id)` 幂等回 `is_valid: true`；不同记录直接拒绝 `is_valid: false` | 不会重复发奖，不会生成第二条 `credit` |
| 回调签名错 / 解密错 / `adGrantId` 错配 | 伪造 HTTP 请求或篡改 `custom_data` / `user_id` | 签名/解密错误返回 `403`；记录不存在或 `player_id !== user_id` 返回 `200 { is_valid: false }`，写无敏感信息结构化日志 | 不改任何数据，玩家不获得奖励 |
| 视频中途关闭 | `onClose({ isEnded: false })` | 服务端不收到完成确认（退路）或不收到回调（SSV），不执行奖励 | 不弹窗、不提示，按钮恢复原样，无任何资金/工期变动 |
| SSV 回调超时未到（领钱） | 播放完毕后等待窗口内未收到回调确认 | `ad_grant` 仍为 `pending`，后续回调到达再由同步或 `tick` 2 分钟兜底执行 | `B6a` 转圈与 `+¥N` 静默淡出，不弹窗；期间资金不入可花余额与红线判断 |
| 双端同时对同一升级信/离线卡翻倍或延长 | 两台设备同时发起 `double_level_reward` / `double_offline` / `extend_offline` | 单事务条件校验 `!doubled` / `!extended` + `credit` 唯一 `_id`（`source:source_id`）；后到方返回 `AD_ALREADY_CONSUMED` | 仅入账一次；后到端刷新信件/状态为已翻倍，不重复加钱 |
| 换位置并发抢占空位或无其他空位 | 候选池空位被他人同时占走，或全图仅剩当前 1 个空位 | 自动尝试候选池其他空位；全部不可用返回 `NO_ALTERNATIVE_SLOT` 且**不扣次数** | 按钮抖动回原样并提示“暂无其他空位”，当日次数不变 |
| 工地看视频期间自然完工或被取消 | 加速请求到达时 `finishAt <= now` 或工地已被取消 | 自然完工仍标记已执行不报错；已取消返回 `AD_GRANT_NOT_FOUND` | 自然完工保持完工态；已取消则关闭工地气泡 |
| 广告拉取失败 / 未配置广告位 / 基础库 `< 3.10.3` | `showRewardedVideoAd` 返回 `unavailable` | 若 `freeGrantEnabled === true` 且未达每日上限，客户端自动切入 `B6b` 直接领取样式并走 `ad.freeClaim` | 按钮切换为“直接领取/直接执行 · 今天还剩 N 次”（不带 `▶`），用完变灰 |
| 每日限次用完 / 触点关闭 | 达到 `freeGrantLimits[purpose]` 或在 `disabledPurposes` 中 | 返回 `AD_LIMIT_REACHED` / `AD_DISABLED` | 按钮置灰显示 `今天还剩 0 次`（或暂不可用） |
| 断网 / 维护 / 会话过期 | 网络断开、`MAINTENANCE`、`SESSION_EXPIRED` | `MAINTENANCE` / `SESSION_EXPIRED` 按全局规则拦截 | 断网时按钮置灰带断网图标；维护展示 `N3`；会话过期跳转 `N1` |
| 播放视频期间城市已结束 | 回调或请求返回 `CITY_ENDED` | 拒绝执行城市相关用途，不写入新 `credit` | 等视频关闭后丢弃本次奖励并跳转 `K1` |

## 5. 测试口径

1. **协议单测（`libs/protocol`）**：v11/v12 兼容校验、`ad.begin` / `ad.complete` / `ad.freeClaim` / `ad.status` 与 `adRuntime` 全字段及越界/非法枚举拒绝。
2. **规则单测（`libs/sim`）**：`computeVideoMoneyAmount` 在 1–10 级保底与高税城高于保底的纯整数计算与经验超保底口径验证。
3. **服务端单测（`apps/server`）**：
   - `adCallback`：GET `echostr` 验签成功/失败、POST 合法 AES-256-CBC 解密确认、签名错误拒、篡改密文拒、编号不存在拒、玩家不匹配拒、同一 `transaction_id` 重试幂等、跨 `adGrantId` 重放拒、未配密钥拒；
   - 7 种用途全链路（退路 + SSV + 直接领取）：视频资金服务端算金额、工地加速与同步 `finishAt` 核验（含 `free_grant` 加速合并）、升级奖励翻倍同事务防重、离线收益先翻后延与先延后翻双顺序等价与防重、首城加权与新城等权换位置及 3 留位上限、结束城市不限次入队 `city_end`；
   - `tick` 第 4 步：已确认超过 2 分钟的 `ad_grant` 自动执行，未满 2 分钟的跳过，已执行的幂等跳过；
   - Memory 与 CloudBase 双仓储契约测试覆盖 `ad_grant`、`free_grant`、`offline_claim`、`reward`、`slot_offer`。
4. **客户端单测与视觉快照（`apps/client`）**：
   - `platform/wx` 广告封装单测（基础库 `< 3.10.3`、空 `adUnitId`、`setServerSideVerificationData` 参数、看完/中途关/拉取失败降级）与 `platform/web` 模拟单测；
   - 统一 `RewardedAdController` 单测：到账中资金不可花、不算红线、超时淡出、退路与 SSV 切换、按钮防连点；
   - 各触点 UI 单测：`A1/A1b` 换位置与 3 最近留位切回、`C1/B6a/B6b` 领钱与直接领取三态、`B4` 缺钱气泡补钱刷新、`D8` 工地加速、`H1` 升级奖励翻倍与 B5 触发；
   - Playwright Docker 视觉回归：对照定稿效果图验证 `B6a`、`B6b`、`A1b`、含真实金额的 `C1` 与 `B4` 补钱气泡。

Last changed: #38 (2026-12-28)
