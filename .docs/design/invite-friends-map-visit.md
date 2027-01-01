# 邀请、好友、地区地图和参观（#40）

玩家在地区地图上点击紧挨自己的空位上的“＋”，通过微信分享卡片把朋友邀请到旁边的位置，并把该位置留到卡片过期（3 天）；新玩家点开卡片直接落在留位上并自动成为好友，已注册玩家点开卡片则自动向邀请人发起好友申请。玩家可在地区地图查看 4×4 位置状态与连通线、在全国地图查看各地区格局、对本地区城市与四邻进行灰色浏览并加好友，以及实地参观好友的当前城市（彩色）与历史城市（灰色）。

规则主依据为 `game-design.md` 第 2、13 节、`data-model.md` 第 3、12、13 节、`server-impl.md` 第 2 节、`ui-map.md` 第 9、11、13 节与 `balance-config.md` 第 4.3、7.2 节，需求条目为 REQ-017、REQ-023；架构边界见 ADR-0027。

> 不含：玩家之间个人私信、好友航线、参观时拍照（第一版明确不做）、机器人自动同意好友申请运行脚本（#44）。

## 1. 画面、流转与动效

沿用已确认的 8 张既有界面效果图与 G4b / H1 / S1，无新增原型图，动效沿用全项目统一的 150 ms 浮层缓动与 S4 等待/失败轻抖规则，无新增关键帧动画：

- `S3`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\S3.jpg`
- `I1`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I1.jpg`
- `I1b`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I1b.jpg`
- `I2`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I2.jpg`
- `I3`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I3.jpg`
- `I3a`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I3a.jpg`
- `I3b`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I3b.jpg`
- `I3c`：`C:\Users\juanc\AI Projects\city-link\.docs\design\ui-screens\I3c.jpg`

### 1.1 页面总览与跳转

| 编号 | 入口 | 核心内容与状态 | 返回 / 退出 |
| --- | --- | --- | --- |
| I1 | B1 底栏“地区”按钮（断网置灰带断线图标） | 顶部胶囊左侧返回按钮 + `<地区名> · <气候图标><气候名>`；中间铺满可拖可缩放的 4×4 等距地区地图（按地形着色，蓝色河网穿过对应格，虚线描地区边界，外围淡色相邻陆地/海岸不写邻区名）；城市画成按等级分高的小天际线，城市名 ≥ 12 px、点击区 ≥ 44 px；自己城市金框，好友带系统动物头像，保护期带嫩芽；**仅两边都接好**的高速（灰线）与铁路（棕线）连线，河网画蓝线；紧挨自己（四边 + 四角八格；位于陆路口岸且对面地区已开放口岸为空位时，在口岸边外侧同步画一个跨区口岸“＋”格）的空位显示“＋”；底部左侧好友条展示全部好友头像与昵称（不分地区；无好友时展示 S1 空态“＋ 邀请好友”按钮，点击按 `order_key` 最小紧挨空位发起邀请），右下角“全国”按钮进 I2 | 左上返回回 B1 |
| I1b | I1 已发出未过期邀请时 | 已留给邀请的空位不显示“＋”，画灰色人形占位头像与剩余时间小签（≥ 24 小时向上取整显示 `剩 N 天`，< 24 小时向上取整显示 `剩 N 小时`、最少 `剩 1 小时`）；点击自己发出的灰色人形占位格弹小气泡，显示剩余时间与“再次分享卡片”按钮（复用原邀请码、不占新留位）；当玩家总留位达到 `3/3` 时，其余紧挨空位的“＋”变灰，点击冒小签 `3/3` 不可再邀请 | 留位到期自动放开变回“＋”；被受邀朋友入住后变为好友城市 |
| I1 城市气泡 | I1 点任意他人城市 | 头像、城市名、等级；青色“看看”（进 I3a 灰色画面）；右侧好友动作按状态 4 选 1：非好友为绿色“加好友”、已申请为灰色不可点“已申请”、被拒 7 天内为灰色不可点 `加好友 ⏱ N 天`、已是好友为绿色“实地参观”（进 I3 彩色画面）。与底部好友缩略图浮层互斥，同时只显示一个浮层 | 点地图空白或返回关闭 |
| I1 好友缩略图浮层 | I1 底部点某位好友头像 | 浮在好友条上方，按需拉取并展示该好友的当前在用城市（彩色缩略图，`城名 · LvN` + `现在`）与全部未删除历史城市（灰色缩略图，`城名 · LvN` + `已结束`）；缩略图在手机端由 `CTVS v1` 快照实时渲染并按 `cityId:syncSeq` 缓存，无快照时用地形灰色/彩色兜底；点当前城进 I3，点历史城进 I3b | 点卡片外部关闭 |
| S3 | I1 点“＋”、点“＋ 邀请好友”空态、或点击自己已留位格“再次分享卡片” | 调起微信分享卡片（`wx.shareAppMessage`，网页版触发模拟分享回执并展示确认反馈）：标题 `<城市名>邀请你来做邻居`，查询参数 `invite=<code>`，配城市预览图；不带任何微信头像/昵称 | 分享后返回 I1，对应格更新为 I1b 占位态 |
| A2（受邀态） | 未建城新玩家携带有效 `inviteCode` 点卡片进入 | 跳过 A1 位置预览和换位置，直接进 A2 给城市取名页；隐藏左上返回按钮；输入面板上方出现绿底金边胶囊 `你在 <头像> <邀请人显示名> 旁边`；若原留位已被占则不跳过预览，走 A1 并在顶部显示“原来的位置被占了”；若卡片过期或无效则按普通新玩家走 A1 无特殊提示 | 取名提交成功后入住该格并与邀请人自动成为好友 |
| I2 | I1 右下“全国”按钮 | 顶部返回 + `全国`；铺满国家版图：绘制已开放地区形状、名称与气候图标、全国河网、相邻地区共享边中段的陆路口岸菱形标记、只在真有海岸的边界画海并标注 `外国市场 →`；当前所在地区描金边；全国仅 1 个地区时按 S1 空态只画这一个地区、外围画雾；点其他地区冒小签显示 `地区名`、`气候 · N 座城` | 左上返回回 I1 |
| I3 | I1 城市气泡“实地参观” / I1 好友缩略图当前城 / G4b“实地参观” / I3c“实地参观” | 顶部胶囊左侧条：返回（回到来的页面：I1 或 B1）、中间 `正在参观 <城名>`、右侧好友系统动物头像（点之弹 I3c）；隐藏顶部四数和底栏；彩色 2.5D 地图（`CTVS v1` + 地形，复用 `VisitCityView` 彩色调色板），仅支持缩放和平移，不可建造/拆除；点楼/农田/设施弹只读气泡（建筑种类、星级、满意度表情、人口/岗位，**严禁出现税、钱、库存与操作按钮**） | 左上返回回到来的地方 |
| I3a | I1 城市气泡“看看” | 顶部胶囊左侧条：返回（回 I1）、中间 `看看 <城名>`、右侧对方头像（点之弹 I3c）；隐藏顶部四数和底栏；灰色画面仅绘制地形、河流与 `city_snapshot.trunk_lines` 干线（高速与铁路），**不画普通路与楼**；仅支持平移缩放，点地图**不弹气泡** | 左上返回回 I1 |
| I3b（好友历史城） | I1 好友缩略图点击历史城 | 复用 #39 `HistoryVisitScreen` 灰色 2.5D 地图（`CTVS v1` + 地形，只读无税无钱气泡）；顶部返回回 I1，中间 `城名 · LvN`，右侧原因图标 + 北京时间结束日期（不提供删除按钮） | 左上返回回 I1 |
| I3c / G4b | I3、I3a 点顶部右侧对方头像；B1 拖到边界灰色邻居点邻居头像 | 气泡展示对方系统动物头像、`城名 · LvN` 与所在地区名（I3c）；下方按钮按好友状态 4 选 1：非好友为绿色“加好友”（点击提交后立即切为灰色“已申请”）、已申请为灰色“已申请”、被拒 7 天内为灰色 `加好友 ⏱ N 天`、已是好友为绿色“实地参观”（在 I3a/G4b 点之切到彩色 I3；已在 I3 内时按钮隐藏或置灰提示已在参观） | 点外部关闭 |
| H1（好友申请项） | B1 信封 → 待处理页签 | 展示申请人系统动物头像、昵称/城名与申请时间，配绿色“同意”与灰色“拒绝”按钮（S4 防连点、断网置灰）；同意或拒绝后移出待处理并扣减红点计数 | 回到 H1 列表 |

## 2. 字段与通用规则

| 字段 | 类型与约束 | 校验与错误信息 |
| --- | --- | --- |
| `inviteCode` | 字符串，长度 `6–32`，仅 `[A-Za-z0-9_-]` | 非法格式忽略或返回 `INVALID_PARAMS`；不存在/已过期/已用按普通流程降级 |
| `targetSlotId` | 可选字符串（非空，长度 ≤ 64） | 不在紧挨空位集合、非空位或已被他人占/留位 → `SLOT_UNAVAILABLE` / `NO_ADJACENT_FREE_SLOT` |
| `targetPlayerId` | 必填字符串（非空，长度 ≤ 64） | 不能为本人（`INVALID_PARAMS`）；目标不存在或已注销（`NOT_FOUND`） |
| `cityId` | 必填字符串（非空，长度 ≤ 64） | 不存在（`NOT_FOUND`）；无参观权限（`FORBIDDEN`） |
| `mode` | 枚举 `'grey' \| 'full' \| 'history'` | 枚举外返回 `INVALID_PARAMS` |
| `accept` | 布尔值 | 非布尔返回 `INVALID_PARAMS` |

- **隐私与展示口径**：全界面仅使用系统动物头像（`1..12`）、城市名（违规态降级为 `<头像动物名>的城市`）与游戏内昵称；绝不读取、存储或展示微信头像与微信昵称；参观快照与参观接口绝不返回资金、税率、账本、库存、分配表或自由文本。
- **离线行为**：断网时 B1 底栏“地区”按钮、G4b“加好友/实地参观”、H1 好友申请“同意/拒绝”全部置灰并附断线小图标；点击不发请求。在地区/全国/参观界面中途断网时，交互按钮（“＋”、加好友、实地参观、全国切换）置灰并在发起失败时按 S4 轻抖提示需要联网。
- **剩余时间格式**：邀请留位有效期 `259,200` 秒（3 天，取自 `BALANCE_CONFIG_V1.time.inviteCardTtlSec`）；剩余时间 `>= 86,400,000 ms` 显示 `剩 ${Math.ceil(remMs / 86_400_000)} 天`，`< 86,400,000 ms` 显示 `剩 ${Math.max(1, Math.ceil(remMs / 3_600_000))} 小时`。好友拒绝冷却 7 天，向上取整显示 `加好友 ⏱ ${days} 天`（最少 1 天）。

## 3. 数据模型

新增两张集合（归属 `world` 模块，见 ADR-0027），同步登记到 `data-model.md` 附录：

### 3.1 `invitation` 集合

- `_id`：随机唯一短码 `code`（URL 安全，12 位 `[A-Za-z0-9]`，天然唯一）
- 索引：`(inviter_player_id, expires_at)`、`(target_slot_id)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` / `code` | `string` | 邀请短码，与 `_id` 一致 |
| `inviter_player_id` | `string` | 邀请人 `player.id` |
| `inviter_city_id` | `string` | 发起邀请时邀请人的在用城市 `city.id` |
| `target_slot_id` | `string` | 留给朋友的目标空位 `slot.id`（本区八邻或口岸对面地区已开放口岸） |
| `created_at` | `number` | 创建时间戳（ms） |
| `expires_at` | `number` | 过期时间戳（`created_at + 3 天`） |
| `used_by` | `string \| null` | 接受邀请并完成入住的新玩家 `player.id` |
| `used_at` | `number \| null` | 被消耗入住的时间戳 |
| `revoked` | `boolean` | 邀请人注销或位置失效时置 `true` |

### 3.2 `friendship` 集合

- `_id`：`${player_a}_${player_b}`（强制 `player_a < player_b`，天然唯一防重复申请）
- 索引：`(player_a, status)`、`(player_b, status)`

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | `${player_a}_${player_b}` |
| `player_a` | `string` | 字典序较小一方的 `player.id` |
| `player_b` | `string` | 字典序较大一方的 `player.id` |
| `status` | `'pending' \| 'accepted' \| 'rejected'` | 好友关系状态 |
| `requested_by` | `string` | 最近一次发起申请或邀请的一方 `player.id` |
| `source` | `'invite' \| 'request'` | 来源：邀请自动成好友，或游戏内好友申请 |
| `requested_at` | `number` | 最近一次发起时间戳（ms） |
| `decided_at` | `number \| null` | 同意或拒绝时间戳 |
| `cooldown_until` | `number \| null` | 被拒绝时写 `decided_at + 7 天`，冷却期内同一申请方不可再向同一对象发起申请 |

## 4. 接口设计（协议 v15，兼容 v14）

`PROTOCOL_VERSION = 15`，`MIN_PROTOCOL_VERSION = 14`。

### 4.1 扩展既有动作

1. **`enter`**：
   - 请求新增可选 `inviteCode?: string`。
   - 响应新增可选 `inviteOutcome`：
     - `status`: `'reserved' | 'slot_taken' | 'expired_or_invalid' | 'friend_requested' | 'already_friends' | 'self_invite' | 'cooldown'`
     - `inviterPlayerId?`、`inviterDisplayName?`（邀请人城市名或降级默认名/昵称）、`inviterAvatarId?`、`targetSlotId?`、`inviteCode?`、`cooldownDaysLeft?`
   - 当 `status === 'reserved'` 时，`enter` 同时返回 `invitedSlot`（`SlotPreviewItem` 形态，含地形标识与坐标）供新玩家跳过 A1 直接进 A2；当 `status === 'slot_taken'` 时新玩家走 A1 并由服务端写入 `replacedTaken: true` 的首个顺序留位，A1 顶部显示“原来的位置被占了”。
2. **`city.create`**：
   - 请求新增可选 `inviteCode?: string`。
   - 若带有效 `inviteCode` 且调用者 `city_count === 0`：服务端校验 `invitation` 存在、未撤销、未过期、未使用且 `target_slot_id` 与请求一致（或直接以 `invitation.target_slot_id` 为准）；条件占格成功后同流程标记 `invitation.used_by` 并自动创建 `friendship(status: 'accepted', source: 'invite')`；若此时目标格已被占或卡片已过期，自动按顺序分配下一个空位并返回 `replacedTaken: true`（卡片未过期但目标格被占时仍自动建好友）。
3. **`city.neighbors`**：
   - `NeighborSlotSummary` 新增可选字段：`playerId?: string`、`friendStatus?: FriendRelationStatus`（`'none' | 'pending_sent' | 'pending_received' | 'accepted' | 'cooldown'`）、`friendCooldownDaysLeft?: number`，供 G4b 邻居头像气泡实时展示状态。

### 4.2 新增动作

| `action` | 请求参数 | 响应要点 |
| --- | --- | --- |
| `world.regionMap` | `{ regionId?: string }` | `serverTime`、`region`（`id`/`name`/`climate`/`countryId`/`countryName`）、`slots`（本区 16 格，每格含 `slotId`/`x`/`y`/`seq`/`coastal`/`gateway`/`edge`/`riverEdges`/`terrainScore`/`city?`/`inviteHold?`/`canInvite`）、`crossRegionInviteSlots`（若本城在口岸且对面地区已开放口岸为空位或已被自己留位，返回该跨区格与所处方向 `north \| south \| east \| west`）、`links`（已两边接好的 `highway`/`rail` 相邻槽对 + 穿区 `river` 相邻槽对）、`activeHoldCount`、`maxHoldCount`、`friends`（全部好友元数据与当前/历史城市摘要列表） |
| `world.countryMap` | `{}` | `serverTime`、`country`（`id`/`seq`/`name`）、`regions`（全部已开放地区：`id`/`seq`/`name`/`climate`/`gridX`/`gridY`/`cityCount`/`isSelfRegion`/`coastalEdges`）、`gateways`（跨地区口岸：`fromRegionId`/`toRegionId`/`edge`）、`riverPaths`（按地区坐标组织的全国河网线段）、`hasCoast` |
| `invite.create` | `{ targetSlotId?: string }` | 校验在用城、目标空位合法与留位上限（`slot_offer + invitation <= 3`）；若该格已由本人发出未过期邀请则幂等复用原 `code` 返回（支持“再次分享卡片”）；否则条件锁 `slot`（3 天）并写 `invitation`；返回 `{ serverTime, code, targetSlotId, expiresAt, shareTitle, activeHoldCount, maxHoldCount, reused }` |
| `friend.request` | `{ targetPlayerId: string }` | 校验非本人、目标存在且未注销、不在被拒 7 天冷却期；若对方已有待处理申请向自己则直接双向同意成 `accepted` 并解决对方待处理信；若已申请或已是好友则幂等返回；否则写 `friendship(pending)` + 给对方写 `mail(pending, kind='friend_request')` 并 `mail_version + 1`；返回 `{ serverTime, friendStatus, cooldownDaysLeft? }` |
| `friend.respond` | `{ requesterPlayerId: string, accept: boolean, mailId?: string }` | 校验本人是被申请方且存在 `pending`；更新 `friendship` 为 `accepted` 或 `rejected`（写 7 天 `cooldown_until`），并将对应 `friend_request` 站内信置 `resolved_at` + 30 天过期；返回 `{ serverTime, friendStatus, mailVersion }` |
| `friend.list` | `{}` | 返回 `{ serverTime, friends }`，每项含 `playerId`、`nickname`、`avatarId`、`currentCity?`（`cityId`/`name`/`nameStatus`/`level`/`population`/`regionId`/`regionName`/`syncSeq`/`hasVisitSnapshot`/`terrainFileId`/`terrainCacheKey`/`terrainVersion`）与 `historyCities`（每项含 `cityId`/`name`/`nameStatus`/`level`/`population`/`endedAt`/`endReason`/`regionName`/`climate`/`hasVisitSnapshot`/`terrainFileId`/`terrainCacheKey`/`terrainVersion`） |
| `city.visit` | `{ cityId: string, mode: 'grey' \| 'full' \| 'history' }` | 鉴权后返回 `{ serverTime, mode, cityId, playerId, cityName, cityNameStatus, ownerNickname, ownerAvatarId, level, regionId, regionName, climate, syncSeq, terrainFileId, terrainCacheKey, terrainVersion, friendStatus, friendCooldownDaysLeft?, endedAt?, endReason?, trunkLines?, visitSnapshotUrl? }`；`grey` 仅回干线不回快照 URL；`full` / `history` 经 `getTempFileUrl` 签发限时下载链接，严禁返回资金/库存/账本 |

### 4.3 新增错误码

在 `libs/protocol` 现有 `ErrorCode` 基础上补充：
- `HOLD_LIMIT_REACHED`：玩家有效留位（开局 + 换位置 + 邀请）已达上限 3 个（不可重试）
- `SLOT_UNAVAILABLE`：目标空位已被占或被他人留位（不可重试，客户端刷新地区图）
- `NO_ADJACENT_FREE_SLOT`：当前城市周围没有可邀请的空闲紧挨位置（不可重试）
- `FRIEND_REQUEST_COOLDOWN`：被对方拒绝后 7 天冷却期内不可再次申请（不可重试）
- `FORBIDDEN`：非好友越权参观或非被申请方审批好友申请（不可重试）

## 5. 复杂规则与状态机

### 5.1 “紧挨你的空位”计算规则

1. **本地区八邻**：设玩家在用城市位于本地区 4×4 网格 `(x, y)`，所有满足 `Math.max(|sx - x|, |sy - y|) === 1` 且 `0 <= sx, sy < 4` 的本地区格子均视为紧挨位置（至多 8 格）。
2. **跨地区口岸相邻**：若玩家在用城市所在 `slot` 关联了 `gateway`（`slot_a` / `slot_b`），且对面 `slot` 所属 `region.state !== 'generating'`（即已开放），则该对面口岸 `slot` 同样属于紧挨位置。
3. **可邀请判定**：上述紧挨位置中满足 `slot.free === true` 且没有他人有效留位（`held_by === null || held_until <= now || held_by === selfPlayerId`）的格子。
   - 若该格已有自己未过期的 `invitation`，显示为 I1b 灰色人形占位（支持点击再分享），不再显示“＋”；
   - 若该格没有任何有效邀请，显示“＋”（当 `activeHoldCount >= 3` 时变灰，点击冒 `3/3`）。
4. **未指定 `targetSlotId` 时自动挑位**（例如点击底部空态“＋ 邀请好友”）：从上述全部可邀请空位（排除已有自己邀请的格，优先新留位；若全部已有自己邀请则复用剩余时间最长的那张卡片）按 `slot.order_key` 升序选最小的一个。

### 5.2 留位上限（3 个共用）

- 有效留位总数 = 玩家当前未过期且未失效的 `slot_offer` 留位数 + 玩家当前未过期、未撤销、未使用的 `invitation` 留位数。
- 发起新邀请时：若合计 `>= 3`，拒绝并返回 `HOLD_LIMIT_REACHED`。
- 开局/开新城换位置（`world-preview.ts`）时：可保留的 `slot_offer` 上限为 `Math.max(1, 3 - 有效邀请留位数)`（老玩家开新城若身上有旧邀请留位不会因开新城预览而误删邀请留位，超出时仅淘汰最早的 `slot_offer`）。

### 5.3 邀请码进入（冷启动与热切前台）判定表

| 调用者身份 | 邀请码状态 | 目标格状态 | 结果 |
| --- | --- | --- | --- |
| 新玩家（`city_count === 0 && city_id === null`） | 有效未过期未使用 | 空闲且归属该邀请留位（或无人留位） | 跳过 A1，直达 A2 显示 `你在 <头像> <邀请人> 旁边`；建城后自动成为好友并消耗邀请 |
| 新玩家（`city_count === 0 && city_id === null`） | 有效未过期未使用 | 已被他人占用或被他人留位 | 走 A1 顺序分配，顶部提示“原来的位置被占了”；建城时若卡片未过期仍自动建好友 |
| 新玩家（`city_count === 0 && city_id === null`） | 过期、已使用、已撤销或不存在 | 任意 | 按普通新玩家走 A1 顺序分配，无特殊提示 |
| 已注册玩家（`city_count > 0 \|\| city_id !== null`） | 有效未撤销，邀请人非本人 | 任意 | 不迁城，照常进游戏；自动向邀请人发起好友申请（已好友/已申请/7 天冷却内则按对应状态处理） |
| 已注册玩家 | 邀请人是本人 | 任意 | 忽略，返回 `self_invite` |
| 已注册玩家 | 不存在或已撤销 | 任意 | 忽略，返回 `expired_or_invalid` |

- 微信端支持冷启动（`wx.getLaunchOptionsSync().query.invite`）与热切前台（`wx.onShow(res => res.query.invite)`）；网页端支持 URL 参数 `?invite=<code>` 与运行期回调。热切前台收到新邀请码时，若玩家已在主城运行中，静默调用 `enter` / `friend.request` 处理老玩家加好友而不重置当前画面。

### 5.4 好友状态机与通知

```mermaid
stateDiagram-v2
  [*] --> none
  none --> pending: friend.request（写 pending 站内信给被申请方）
  none --> accepted: 受邀新玩家建城入住（source=invite）
  pending --> accepted: 被申请方同意 / 双方互发申请自动合并（解决待处理信）
  pending --> rejected: 被申请方拒绝（写 7 天冷却，解决待处理信）
  rejected --> pending: 满 7 天后再次发起 friend.request（原地更新待处理信）
```

- 好友申请站内信使用确定性 `_id = friend_req_${requesterId}_${targetId}`，避免冷却期满后重复申请堆积多封待处理信；同意或拒绝后标 `resolved_at` 并设置 30 天过期清理。

## 6. 并发冲突与错误处理矩阵

| 场景 | 并发 / 错误机制 | 用户看到什么 | 数据状态 |
| --- | --- | --- | --- |
| 两人同时邀请同一空位或与开局分配争抢 | `tryHoldSlot` 以 `free && (held_by == null \|\| held_until <= now)` 条件更新 | 失败方轻抖并刷新地区图，看到最新占位 | 仅一方成功留位，无双写覆盖 |
| 两位新朋友同时用同一张邀请卡建城 | `city.create` 对 `slot.city_id == null` 与 `invitation.used_by == null` 原子条件更新 | 先到者入住目标格；后到者自动顺序分配下一个空位并提示“原来的位置被占了” | 格归先到者，邀请仅消费一次 |
| 双端同时发起第 3/4 个邀请 | 写前查计数 + 留位条件锁 + 超限时回滚释放 | 超限端收到 `HOLD_LIMIT_REACHED`，地区图更新为 `3/3` | 有效留位总数严格 ≤ 3 |
| 双方同时互点“加好友” | `friendship` 固定 `_id = min_max` 条件写入，发现对方已 `pending` 自动转 `accepted` | 双方直接成为好友，无重复待处理信 | 单条 `accepted` 记录 |
| 重复点击“同意/拒绝” | `friend.respond` 校验 `status === 'pending'`，重复提交幂等返回当前状态 | 卡片消失、红点更新，不弹错误 | 状态唯一一致 |
| 非好友伪造 `cityId` 请求 `city.visit(mode='full')` | 服务端核验 `friendship.status === 'accepted'` 失败返回 `FORBIDDEN` | 提示无权参观并返回上一页 | 不签发临时下载链接 |
| 好友刚删除历史城后点击缩略图 | `city.visit` 返回 `NOT_FOUND` | 轻量提示并刷新好友城市列表，该历史城从缩略图消失 | 不留脏条目 |
| 断网点邀请 / 地区 / 加好友 / 参观 | 前端置灰拦截；请求途中断网 10 秒超时走 S4 轻抖 | 断线图标 + 提示需要联网 | 本地状态不变，不进离线同步队列 |

## 7. 清理、维护与上线核对项

- **每日维护（`daily_maintenance`）**：在 `expired_records` 阶段补充清理过期 `invitation` 文档并释放其残留 `slot`（`held_for === 'invite'` 且 `held_until <= nowMs`）。
- **账号注销（`account.delete`）**：`deletePlayerSocialRecords` 在删除 `invitation` 与 `friendship` 之前先释放该玩家尚未过期的邀请所占 `slot` 留位，并清理对方收件箱中该玩家发出的未解决 `friend_request` 站内信。
- **上线核对（交接至 #45）**：在微信云数据库创建 `invitation` 与 `friendship` 集合及其索引，并在微信公众平台将云存储临时下载链接域名（`*.tcb.qcloud.la`）加入 `downloadFile` 合法域名白名单。

Last changed: #40 (2026-12-31)
