# 经济、等级和站内信设计（#34）

本设计落实 Issue #34，覆盖 REQ-006（城市经济、税和资金为负）、REQ-007（城市等级、经验和解锁）、REQ-043（站内信）和 REQ-047（破产保护），承接 `ADR-0006`、`ADR-0015`、`ADR-0021`。上游规则见 `game-design.md` 第 10、11、14 节，`data-model.md` 第 3、6、10、13 节，`server-impl.md` 第 3、6、7 节，`sim-impl.md` 第 10 节，`ui-map.md` 第 4、5、10 节；数值见 `balance-config.md` 第 1、2、7.2 节。

不在本 Issue 里：

- 激励视频真实拉取、广告回调/直接领取发钱与升级奖励翻倍（#37；本 Issue 保留按钮入口与占位提示）。
- 地区货运结算与过路费真实产生（#36；本 Issue 完成过路费上限公式、C1/C2b 展示与空态）。
- 离线收益卡片与离线完整补算界面 B2（#38；本 Issue 实现破产在离线时的停红线与回城在线缓冲规则）。
- 完整城市结束画面 K1、结束确认 K2 与历史城市清理任务细节（#39；本 Issue 完成破产到期判定并在服务端置 `ending` / 入队 `city_end` / 返回 `CITY_ENDED`，10 级 C5 保留“开新城”入口与占位提示）。
- 邻居线头信、好友申请信与微信订阅消息授权 B5（#35、#40；站内信框架支持对应分类与类型渲染）。

---

## 1. 画面和流转

### 1.1 用到的效果图

沿用 `.docs/design/ui-screens/` 里已确认的 11 张效果图（另参考 B1/B4 顶栏状态与 D1b“新”标签），不重画。

| 编号 | 页面 | 本 Issue 做什么 |
| --- | --- | --- |
| C1 | 钱的小卡 | 每小时净收入与最近 24 游戏小时曲线；收入/支出两根分段条及下方同色按钮；四类税率三档拨钮（低/正常/高）；看视频领钱占位入口 |
| C1a | 钱的小卡：1 级 | 1 级且市政厅未建好：只展示已有税类，四类统一为一个总税率拨钮，空图表不画 |
| C1b | 钱的小卡：资金为负 | 资金数字变灰；曲线加橙色虚线红线（不标数字）；进入破产保护时虚线旁加沙漏与倒计时 |
| C2 | 钱从哪来：住宅税 | 点 C1 收入分段进入：地图上贡献该类税的楼按金额金色深浅着色；左上返回回 C1；点楼冒气泡、点空地不响应 |
| C2a | 钱花在哪：道路维护费 | 点 C1 支出分段进入：地图上对应维护费对象（路/铁轨/公交地铁/公用事业/公共服务/垃圾公园/奖励建筑）着色；左上返回回 C1 |
| C2b | 钱从哪来：过路费 | 点 C1 过路费分段进入：高速/铁路/码头/机场等通道按过路费着色（#36 前金额为 0 时保持空态提示，不崩溃） |
| C5 | 等级小卡 | 当前等级徽章与经验条（溢出最多显示到下一级门槛）；下一级待解锁灰色图标，点图标冒名字小签；满级 10 级经验条满格、展示 10 级彩色解锁图标并显示青色“开新城”按钮（#39 前点后提示后续版本开放） |
| B3 | 升级仪式 | 经验满时顶栏徽章发光，点徽章联网确认升级后弹出：新等级落下、只亮“仪式里展示”的核心新项、星级上限图标飞向徽章、有奖励时最后一个图标飞向信封并让红点 +1；点任意处关闭 |
| B3b | 升级仪式：无升级奖励 | 玩家第二座城再到同一级时：不飞信封、红点不加、底部小字“升级奖励在第一座城市领过了” |
| H1 | 站内信：待处理 | 整屏两页签；展示升级奖励信（直接领取；翻倍留 #37 入口）、并兼容线头/好友申请展示；领完移到底部变灰；空箱显示小插画；红点仅计未处理数 |
| H2 | 站内信：通知 | 展示本城本地信（工期 >10 分钟完工、资金为负、破产保护）与服务端通知信（邻居事件、保护期、系统公告）；未读左侧圆点与页签灰点；点击带坐标的信关屏飞镜头，公告原地展开全文；空箱显示小插画 |

### 1.2 顶栏四数与建造托盘联动

- **顶栏资金**：每秒向真实金额平滑跳动；资金 `< 0` 时数字变灰（B4）；破产保护时资金格右上角挂沙漏和现实时间倒计时（不另占布局）；资金旁 `+` 与点资金同样进 C1。
- **顶栏徽章**：等级数字 + 金色经验环；达到升级门槛时外圈发光；断网时点发光徽章置灰并提示需联网，不发请求；满级 10 级经验环金色满格。
- **顶栏信封**：红点数字只统计 H1 未处理件数（不含 H2 未读）；断网时信封按钮置灰带断网图标（仅联网查看服务端信，或离线时提示需联网按 `ui-map.md` 第 4 节统一规则置灰）。
- **建造托盘与“新”标签**：严格按十级解锁表锁定未解锁卡片（带锁图标与 `LvN 解锁`，点了冒 `LvN 解锁` 且不可确认）；从 3 级起，新解锁卡片带金色“新”角标、对应类别带金点、建造按钮带金色小星，点过对应卡片后清除并记入 `seenNewTags`。
- **调税反馈**：在 C1 切换税率档位时，对应分区地图上的楼冒简短小表情/箭头反馈（不写字）。

### 1.3 动效与关键帧

| 动效 | 怎么动 | 时长 | 视觉截图关键帧 |
| --- | --- | ---: | --- |
| 顶栏资金平滑跳动 | 数值按秒线性逼近目标资金 | 持续（`1,000 ms` 步进） | 定在目标稳态值 |
| 徽章可升级发光 | 徽章外环金色脉冲呼吸 | `1,400 ms` 循环 | 定在峰值（`50%`） |
| B3 升级仪式 | `0%` 遮罩淡入与新等级徽章落下 → `45%` 解锁图标依次点亮 → `80%` 奖励信封飞向顶栏信封（B3b 无此飞出段）→ `100%` 稳态展示 | `1,200 ms` | 定格 `0%`、`45%`、`80%`（仅 B3）与 `100%` |
| 调税地图反馈 | 对应建筑头顶小图标上浮淡出 | `900 ms` | 测试时关闭动画 |

---

## 2. 经济、税率、过路费上限与破产保护规则

### 2.1 税率与按小时入账

- 住宅、商业、工业、农业四类各自维护 `low`（`7,500 bps`）、`normal`（`10,000 bps`）、`high`（`12,500 bps`）三档；**2 级且市政厅（`city_hall`）处于 `active` 状态之前，四类强制统一调同一档**。
- 每个游戏小时（现实 1 分钟）入账一次：
  - **住宅**：按 `jobAssignments` 逐组算 `人数 × 收入星级 × 50 分 × 住宅税率档 / 10_000`（收入星级 = `min(公司最高实心星, 住宅环境上限星)`）；失业与未分配不交税。
  - **商业、工业**：`在岗人数 × 计税星级 × 50 分 × 对应税率档 / 10_000`。
  - **农业**：`小时产量 × 计税星级 × 3 分 × 农业税率档 / 10_000`。
- 商工农税率持续 `high` 满 `3` 个游戏日（`taxHighDays >= 3`）触发已有公司缓慢降星规则（复用 `balance-config.md` 第 1.1 节）。

### 2.2 维护费与过路费上限

- 维护费按 `balance-config.md` 第 1.2–1.4 节配置与预算档（低 `7,000` / 正常 `10,000` / 高 `13,000` bps）按每游戏小时 `1/24` 扣除；10 级市政服务中心（`civic_service_center`）对常规维护费打 8 折（`8,000 bps`），奖励建筑维护费不打折。
- 24 小时环形账本按小时记录：
  - 收入 5 项：`residentialTax`、`commercialTax`、`industrialTax`、`agriculturalTax`、`toll`（建造、视频资金、升级奖励均不进 C1 收支条）。
  - 支出 7 项：`roads`、`rail`、`transit`、`utilities`、`publicServices`、`wasteAndPark`、`rewardBuildings`（界面按占比合并过小项为“其他”）。
- **过路费每日上限**（两端共用 `libs/sim` 纯整数函数）：`dailyTollCap = floor(avgHourlyTax * 24 * 1_000 / 10_000)`，其中 `avgHourlyTax` 由服务端滑动平均税收四类之和除以已核在线小时数得出（`verified_hours_milli > 0` 时按整数定点数除，否则为 0）。

### 2.3 资金为负与破产保护

- 资金允许为负，**不设救济金**。
- `money < 0` 时：禁止一切费用 `> 0` 的建造、换等级、划区、清森林、付费改名；允许拆除、征收、调税率、调公共服务预算、造/改免费公交线；公共服务预算不自动降档。本地首次由 `>= 0` 落入 `< 0` 时写一条本城通知信（`money_negative`）。
- **红线**：`redline(level) = -(referenceDailyMaintenance[level - 1] * 3)`（`balance-config.md` 第 1.6 节固定表，按等级独立于城内实际维护费）。
- **进入破产保护**：在线状态下资金严格低于红线（`money < redline(level)`）且尚未处于破产保护时：
  - `bankruptSince = now`
  - `bankruptDeadline = now + 43_200_000`（12 现实小时 = 1 游戏月）
  - `bankruptOnlineLeftSec = null`
  - 客户端写入本城通知信（`bankruptcy_protection`）。
- **解除破产保护**：资金**严格高于**红线（`money > redline(level)`）时清空 `bankruptSince`、`bankruptDeadline`、`bankruptOnlineLeftSec`。**正好停在红线上（`money === redline(level)`）不解除**。
- **离线防直接破产**：离线结算（`money = 离开时资金 + 离线税 + 已到账过路费 - 离线维护费`）若低于红线，停在 `min(redline(level), moneyBeforeOffline)`，绝不在离线期间直接结束城市。
- **离线到期在线缓冲**：若上次同步时已有破产倒计时且本批为离线间隔（`isOfflineGap === true`），并且 `serverNow >= bankruptDeadline`：
  - 只要尚未解除破产（`nextMoney <= redline(level)`），不立即结束城市，转为开启在线缓冲 `bankruptOnlineLeftSec = 1_440`（24 现实分钟 = 1 游戏日）。
  - 后续每次在线同步扣减本次在线经过秒数 `elapsedSec`；当 `bankruptOnlineLeftSec <= 0` 且仍 `nextMoney <= redline(level)` 时，服务端在本次同步盖章判定 `cityEndReason = 'bankrupt'`，把城市置为 `ending`、入队 `city_end` 任务并返回 `CITY_ENDED`。
- **在线到期**：非离线间隔下，已有破产倒计时且 `bankruptOnlineLeftSec === null` 且 `serverNow >= bankruptDeadline` 且仍 `nextMoney <= redline(level)`，服务端盖章判定 `cityEndReason = 'bankrupt'`。

---

## 3. 经验、十级解锁与升级确认

### 3.1 经验公式（纯整数）

每个游戏小时计算一次：

- `popTerm = (money < 0 || satisfactionTier === 'very_poor') ? 0 : floor(integerSqrt(population) * satisfactionXpMultipliersBps[satisfactionTier] / 10_000)`
- `moneyTerm = floor(eligibleIncomeCents * 30 / 1_000_000)`（对应 `balance-config.md` 第 2 节 `incomeXpRatePerYuanBps = 30` 与 `100 分 = 1 元`）。
- **计入 `eligibleIncomeCents` 的资金来源**（`libs/sim` 导出 `computeEligibleXpMoney(source, amount, level, config)` 两端共用）：
  - 全额计入：每小时税、`offline`、`offline_double`、`offline_extend`、`toll`。
  - 仅超出保底部分计入：`ad_money`、`free_grant` → `max(0, amount - videoMoneyFloors[level - 1])`。
  - 不计入（`0`）：`opening`、退款、`level_reward`、`level_reward_double`。
- `xpTotal` 累加不封顶，首次达到第 `L` 级门槛（`L = 2..10`）时把当前服务端时间写入 `xpLevelAt[L - 1]`（供 #35 接口期限起点使用）。
- 界面展示值 `xp`：当前等级 `L < 9` 时溢出封顶在 `levelXpThresholds[L + 1]`（下一级门槛）；`L >= 9` 时封顶在 `levelXpThresholds[9]`（10 级门槛）。

### 3.2 十级解锁表与星级上限

全部集中在 `libs/sim` 的统一只读目录（与 `game-design.md` 第 11 节及 `balance-config.md` 第 2 节一一对应）：

- 提供 `getUnlockRequirement(target)`、`listUnlocksAtLevel(level, { climate, coastal, ritualOnly })`、`getStarCapForCity(level, zoneType, hasAgriTechPark)`。
- 仪式展示标记 `ritualOnly`：只包含当级立刻可用且具代表性的核心解锁（例如 2 级展示四车道、农业、小学、警察、垃圾处理，不展示内河码头，码头靠托盘“新”提示；内陆城市 10 级不展示国际港，只展示三座本气候适用奖励建筑）。
- 住宅/商业星级上限：`[1, 1, 2, 2, 3, 3, 3, 4, 4, 4]`；工业：`[1, 1, 2, 2, 3, 3, 3, 3, 4, 4]`；农业无农业科技园 `[1, 1, 2, 2, 2, 2, 2, 2, 2, 2]`、有农业科技园从 5 级起为 `3`。

### 3.3 联网升级与一次性升级奖励

- 升级必须联网调用 `level.up`（`{ action: 'level.up', cityId, sessionId }`）。
- 服务端在单个事务内执行：
  1. 校验 `city.player_id === player.id`、`city.status === 'active'`、`city.session_id === sessionId`；否则分别返回 `NOT_FOUND`、`CITY_ENDED`、`SESSION_EXPIRED`。
  2. 校验 `city.level < 10` 且 `city.xp_total >= levelXpThresholds[city.level]`；未达标返回 `BAD_REQUEST`（或已满级返回当前等级错误）。
  3. 以 `level === L` 条件更新 `city.level = L + 1`，同步更新展示 `city.xp` 封顶值。
  4. 检查 `player.levels_rewarded` 是否已包含 `L + 1`：
     - **未包含**：把 `L + 1` 写入 `player.levels_rewarded`，写入 `reward` 文档（`_id = mailId = "level_reward_${player.id}_${L + 1}"`，`money = levelUpRewards[L]`，`claimed_at = null`，`doubled = false`），写入 `mail` 文档（`_id = mailId`，`category = 'pending'`，`kind = 'level_reward'`，`payload = { level: L + 1, money }`），并原子递增 `city_inbox.mail_version += 1`。响应返回 `rewardGranted: true`、`rewardMoney`、`rewardMailId`。
     - **已包含**（第二座城再到此级）：不写 `reward`、不写 `mail`、不递增 `mail_version`。响应返回 `rewardGranted: false`、`rewardMoney: 0`、`rewardMailId: null`。
- **并发两台设备同时点升级**：同一城市仅持有最新 `sessionId` 的设备可过会话校验；同会话并发两次请求，后到的条件更新看到 `level !== L` 时重试读一次，发现已经升到 `L + 1` 且无重复发奖，返回幂等或 `SYNC_CONFLICT`（不会升两次、不会发两封信）。

---

## 4. 站内信规则

### 4.1 服务端信与本城本地信分界

| 来源 | 存储位置 | 类别与类型 | 过期规则 |
| --- | --- | --- | --- |
| 服务端信 | `mail` 集合（按 `player_id` 建） | `pending`：`level_reward`（本 Issue）、`border_stub` / `friend_request`（结构预留）；`notice`：`neighbor_connected` / `neighbor_removed` / `neighbor_ended` / `neighbor_moved_in` / `legacy_stub_started` / `protection_ending` / `announcement` | 待处理与未领取信**永不过期**；已读或已解决信 30 天后清理 |
| 本城本地信 | 手机完整存档 `CTSV v6` 段 19 | 仅 `notice`：`build_complete`（工期 `> 600` 秒的工程完工）、`money_negative`、`bankruptcy_protection` | 30 天自动清理，随城市结束一起清除 |

### 4.2 读写与领奖

- **写信联动**：服务端每次写入/更新/解决一封信时，如该玩家有在用城市，给对应 `city_inbox.mail_version` 加 1；无在用城市时玩家在 `enter` 后仍可直接调 `mail.list` 读信。
- **领奖（`mail.claimReward`）**：单事务校验 `reward.player_id === player.id`，若 `claimed_at !== null` 则按幂等返回已存在的 `credit`；否则调用 `trade` 原子入账（`source = 'level_reward'`、`source_id = mailId`、递增 `credit_counter.next_seq` 与 `city_inbox.credit_seq`），置位 `reward.claimed_at = now`、`mail.resolved_at = now`、`mail.read_at = mail.read_at ?? now`、`mail.expires_at = now + 30d`，递增 `city_inbox.mail_version`。
- 客户端收到 `claimReward` 返回的 `PendingCredit` 后按既有入账序号流程静默计入资金（平滑跳动），并把该封信移至 H1 底部变灰显示“已领取”。

---

## 5. 协议 v9、存档 CTSV v6 与服务端核验

### 5.1 协议 v9（兼容 v8）

`PROTOCOL_VERSION = 9`，`MIN_PROTOCOL_VERSION = 8`。

| 动作 / 结构 | 变更说明 |
| --- | --- |
| `level.up` | 请求 `{ protocolVersion, action: 'level.up', cityId, sessionId }`；响应 `{ serverTime, level, xp, xpTotal, rewardGranted, rewardMoney, rewardMailId, mailVersion }` |
| `mail.list` | 请求 `{ protocolVersion, action: 'mail.list', category?: 'pending' | 'notice', limit?: 1..100 }`；响应 `{ serverTime, items: MailItem[], pendingCount, unreadNoticeCount, mailVersion }` |
| `mail.markRead` | 请求 `{ protocolVersion, action: 'mail.markRead', mailIds: string[] (1..50) }`；响应 `{ serverTime, updatedIds, mailVersion }` |
| `mail.claimReward` | 请求 `{ protocolVersion, action: 'mail.claimReward', mailId }`；响应 `{ serverTime, alreadyClaimed, credit: PendingCredit, mail: MailItem, mailVersion }` |
| `city.sync` 请求 | 新增可选 `taxByClass`（4 类 `'low' | 'normal' | 'high'`） |
| `city.sync` 响应 & `enter` | 补充可选 `level`、`xp`、`xpTotal`、`taxByClass`、`bankruptSince`、`bankruptDeadline`、`bankruptOnlineLeftSec`、`mailVersion` |

### 5.2 存档 `CTSV v6`（兼容 v1–v5）

- `SECTION_ECONOMY_PROGRESS = 18`：
  - `xp`（u32/i64）、`xpTotal`（i64）、`xpLevelAt[10]`（10 × i64，0 表示未达标）、`bankruptSince`（可空 i64）、`bankruptDeadline`（可空 i64）、`bankruptOnlineLeftSec`（可空 u32）、`recentHourlyLedger`（最多 24 条定长记录：游戏小时、四类税、过路费、7 类维护费、小时末资金）。
- `SECTION_LOCAL_MAIL = 19`：
  - 最多 64 条本地通知信：`id`、`kind`、`title`、可选 `targetX`/`targetY`、`createdAt`、`readAt`、`expiresAt`。

### 5.3 服务端核验补全

- **税率与市政厅校验**：请求带 `taxByClass` 时，若已核设施中无 `active` 的 `city_hall` 且四类不完全一致，服务端按 `residential` 档统一生效并记审计码 `TAX_SPLIT_LOCKED`。
- **支出下限**：沿用并补全 `city.tax_by_class`、`budget_by_service`、`civic_service_center`（-20% 常规维护费）、全部设施/道路/铁路/线路/奖励建筑维护费 + 建造/升级/清森林费用 − 合法取消退款。
- **经验上下限**：
  - 上限：`popMaxXp + moneyMaxXp`，其中资金全程为负（起始资金 `< 0` 且核后资金 `< 0`）时 `popMaxXp = 0`，否则按已核人口开方 × 最高满意度系数（`15,000 bps`）× 在线小时数；`moneyMaxXp` 仅计入合法可算经验的新增税收与本批新核销 `credit` 中符合来源清单的金额。
  - 下限：当起始与核后资金均非负且已核人口 `> 0` 时按最低满意度系数（`very_poor = 0`）下限为 `0`，始终拒绝负数 `xpDelta`。超出上限截断并记入 `sync_audit.clipped_xp`。

---

## 6. 权限、并发与错误处理

| 场景 | 行为 |
| --- | --- |
| 越权调用 `level.up` / `mail.claimReward` / `mail.markRead` | 服务端按 `caller.openid → player.id` 校验归属，非本人资源返回 `NOT_FOUND` |
| 断网点升级、站内信、看视频、开新城 | 按钮置灰带断网图标，不发请求、不改本地等级或资金 |
| 升级接口失败或超时 | 按钮恢复可点，弹出轻量错误提示（S4），本地等级保持不变 |
| 同一升级奖励信重复点领取 | 按钮立即进入加载态防连点；服务端按 `reward.claimed_at` 与 `credit._id` 幂等返回，不重复加钱 |
| `mail.list` 离线或维护中 | 维护中返回 `MAINTENANCE` 并保持顶部 N3 提示条；断网保持置灰 |
| v8 旧客户端同步 | 未传 `taxByClass` 时沿用服务端既有税率；响应新增可选字段旧端可忽略 |

---

## 7. 测试口径

- **协议测试**：`v8` 与 `v9` 兼容校验、`level.up` / `mail.*` 请求与响应边界、非法枚举和越界拒绝。
- **规则与金标准测试**：四类税（含住宅按组 + 环境上限星）、维护费与市政服务中心折扣、过路费上限、红线与破产保护（负资禁造/放行免费、停在红线不解除、严格高于红线解除、12h 到期、离线停红线、离线到期 24 分钟在线缓冲）、经验公式（负资或很差归零、全来源白名单/保底过滤）、十级解锁与星级上限、`CTSV v6` 与 `v1–v5` 编解码往返、Node/Chromium/WebKit 跨引擎金标准哈希一致。
- **服务端测试**：`level.up` 两设备并发条件更新只升一次、开第二座城升同一级不发奖不发信不加 `mail_version`、`mail.claimReward` 防重入账与 `credit_seq` 递增、`mail.list` 30 天过期清理但待处理/未领不删、`city.sync` 破产到期入队 `city_end` 与经验上下限/支出下限截断审计。
- **客户端与视觉测试**：顶栏四数、C1/C1a/C1b、C2/C2a/C2b、C5、B3/B3b（含关键帧）、H1/H2、托盘锁与“新”标签的交互单测，以及效果页全场景截图与 `.docs/design/ui-screens/` 11 张效果图逐一对照并固化视觉基准图。

Last changed: #34 (2026-12-25)
