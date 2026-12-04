# 进入游戏和开局设计（#27）

本设计落实 Issue #27（`feat: 进入游戏和开局`），覆盖 REQ-002、REQ-011、REQ-022（验收 4 与 10）、REQ-025、REQ-033、REQ-039、REQ-040，并统一 #23（256 格地形）与 #25（微信云平台限制）探针结论的工程落地规格。规则上游见 `game-design.md`、`data-model.md`、`balance-config.md`、`ui-map.md` 与 `ADR-0001 / 0005 / 0006 / 0009`。

> 本 Issue 不含：看视频换位置（#37）、微信邀请进入（#40）、新手引导（#41）、完整主城建造与交互（#28）。

---

## 1. 画面、流转与范围边界

### 1.1 复用已确认效果图

本 Issue 严格沿用 `.docs/design/ui-screens/` 中已确认的 6 张效果图，不重画原型：

| 编号 | 页面 | 效果图 |
| --- | --- | --- |
| L1 | 加载页（含断网无存档、世界准备中提示） | `ui-screens/L1.jpg` |
| L2 | 隐私指引和用户协议（含拒绝后停留在加载页与“再看一次”） | `ui-screens/L2.jpg` |
| A1 | 开局：位置预览（整块地形、特征胶囊、4×4 缩略图、旧线头、30 分钟留位倒计时） | `ui-screens/A1.jpg` |
| A1b | 开局：换过位置以后（原位置被占顶部提示、底部最多 3 个最近看过留位卡片） | `ui-screens/A1b.jpg` |
| A2 | 开局：给城市取名（12 字含表情计数、骰子随机名、拒审描红、空名禁用、等待转圈） | `ui-screens/A2.jpg` |
| N1 | 在另一台设备上打开了（整屏覆盖、唯一按钮“在这台继续”） | `ui-screens/N1.jpg` |

### 1.2 启动与开局状态机

```mermaid
flowchart TD
  Start([打开游戏]) --> L1[L1 加载页]
  L1 -->|断网且无本地存档| L1Off[L1 断网态：连不上服务器，需要联网才能生成城市 + 重试]
  L1 -->|断网但有本地存档| CityOff[进入最小 1 级空城（断网图标）]
  L1 -->|enter 返回 WORLD_PREPARING| L1Prep[L1 等待态：新地区正在规划中，请稍后重试 + 重试]
  L1 -->|隐私版本未同意或已升级| L2[L2 隐私指引和用户协议]
  L2 -->|拒绝| L2Decline[停在加载页：要同意才能进游戏 + 再看一次]
  L2Decline -->|点“再看一次”| L2
  L2 -->|同意 privacy.agree| Route{enter 状态}
  L1 -->|已同意当前隐私版本| Route
  Route -->|new（无在用城）| A1[A1 位置预览 slot.preview]
  Route -->|active_city| City[最小 1 级空城画面]
  Route -->|city_ended| K1Hint[城市已结束提示 + 开新城入口]
  A1 -->|原位置已被占 / A2 返回 SLOT_TAKEN| A1b[A1b 位置预览：顶部“原来的位置被占了，换成了下一个空位”]
  A1b -->|点最近留位卡片 slot.select| A1
  A1 -->|点“就这里”| A2[A2 给城市取名]
  A1b -->|点“就这里”| A2
  A2 -->|点左上返回| A1
  A2 -->|点“开始建设” city.create 成功| City
  City -->|切后台 >5 分钟回来 / 同步校验返回 SESSION_EXPIRED| N1[N1 在另一台设备上打开了]
  N1 -->|点“在这台继续” session.resume forceTakeover=true| City
```

### 1.3 #27 范围边界下的界面约定

- **A1 底部“换一个”按钮**：保留效果图双按钮布局，在 #27 中置灰禁用并标 `换一个（暂未开放）`（待 #37 接入激励视频与广告不可用每日限次后启用）；A1b 的顶部被占提示条与底部最多 3 个最近看过留位卡片均完整可交互（点击卡片调用 `slot.select` 免费切回）。
- **A2 建城成功后的落点（最小 1 级空城画面）**：
  - 全屏渲染本城 `256×256` 地形（等距视角，支持缩放/拖拽预览）；
  - 顶部安全区（同时避让 `safeArea.top` 与微信胶囊 `menuButton.bottom`）左侧展示 `Lv1` 徽章、城市名、保护期嫩芽标 `🌱 剩 3 天`（按 `ceil((protected_until - serverNow) / 86400000)` 实时展示，保护期长度取自 `@city-link/sim` `BALANCE_CONFIG_V1.time.newCityProtectionDays = 3`），以及按 `credit` seq=1 计入后的开局资金 `¥35,000`；
  - 切后台超过 `5 分钟`（`BALANCE_CONFIG_V1.time.sessionResumeThresholdSec = 300`）回到前台时，按服务端时间重校时钟偏移并调用 `session.resume({ forceTakeover: false })`；若期间被另一台设备打开则立即切至 **N1**。
- **L2 隐私指引全文**：点击《用户隐私保护指引》或《用户协议》在页内弹窗展示对应简版合规正文，关闭后返回 L2 弹窗；微信端同时注册 `wx.onNeedPrivacyAuthorization` 与同意回调衔接。
- **通用规则与动效**：遵循 `ui-map.md` 第 1 节与 `tokens.ts`；所有请求 `10 秒` 无回应按失败处理；仅保留标准进度条与提交按钮转圈状态，无关键帧动效。

---

## 2. 字段、校验规则与默认表

### 2.1 城市名字段（A2 / `city.create`）

| 项目 | 规则 |
| --- | --- |
| 长度 | 去掉首尾空白后 `1–12` 个字素（grapheme cluster）；**表情（含 ZWJ 组合表情、国旗、肤色修饰符）按 1 个字计** |
| 字符集 | 允许汉字、英文、数字、常见符号与表情；拒绝纯空白与 ASCII 控制字符（`U+0000..U+001F`、`U+007F`） |
| 计数实现 | 放在 `libs/protocol` 的纯 TS 字素聚类计数函数（不依赖微信旧基础库可能缺失的 `Intl.Segmenter`），客户端与服务端共用 |
| 空名交互 | 输入为空或仅空白时，“开始建设”按钮置灰不可点击 |
| 内容安全检查 | 服务端调用微信 `security.msgSecCheck`（v2，`scene = 2` 评论/名称场景，`openid` 来自调用上下文）；内存后端使用内置敏感词表测试集（默认含测试拒绝词 `违规测试名`）模拟 |
| 审核不通过 | 返回 `NAME_REJECTED`，A2 输入框描红并显示 `换一个名字` |
| 检查服务不可用 | 不阻塞建城，降级为默认名并置 `name_status = 'default'`：若老玩家已有 `name_status === 'approved'` 的 `player.nickname`，取 `<截断至最多9字素的昵称>的城市`；若新玩家无过审昵称，取 `规划师<4位编号>的城市`（4 位编号由 `playerId` 哈希确定性映射到 `1000..9999`，保证不同降级玩家名字各不相同且重试幂等）。服务恢复后玩家首次改名免费 |
| 开新城预填 | 从 K1 开新城进入 A2 时，输入框预填上一座历史城市的名字（若非降级默认名） |

### 2.2 隐私版本字段（L2 / `privacy.agree`）

- 服务端常量 `REQUIRED_PRIVACY_VERSION = 1`（正整数，隐私条款更新时递增）。
- 玩家同意后同时写入本地存储与云数据库 `player.privacy_version`、`player.privacy_agreed_at`；客户端本地已有同意且与 `enter` 返回的 `requiredPrivacyVersion` 一致时不再弹窗；换设备登录后以 `player.privacy_version` 为准免重复弹窗。

### 2.3 系统动物头像与随机城市名表

- **系统动物头像（`avatar_id` 1..12）**：1 考拉、2 水獭、3 柴犬、4 企鹅、5 熊猫、6 狐狸、7 兔子、8 松鼠、9 浣熊、10 海豹、11 鹿、12 鲸鱼。首次建档由 `playerId` 哈希确定性分配初始 `avatar_id`（1..12）。
- **A2 骰子随机城市名表（32 个，集中定义在 `@city-link/protocol` 或 `@city-link/sim` 配置常量）**：青川市、临江城、望海镇、云溪市、白鹭湾、星澜港、松风城、翠峰市、明月湾、晴川镇、碧水城、金穗市、安澜港、朝霞城、竹溪镇、清河市、苍梧城、澜沧湾、翠微镇、东篱市、景明城、烟雨湾、鹤鸣市、嘉木城、灵秀镇、南屏市、瑞云城、栖霞湾、芳草镇、长乐市、和风城、远山镇。

---

## 3. 协议契约 v3（`@city-link/protocol`）

### 3.1 版本与兼容性

- `PROTOCOL_VERSION = 3`
- `MIN_PROTOCOL_VERSION = 2`（服务端同时兼容 v2 与 v3；v2 客户端调用 `ping` 与 `enter` 时仍收到包含 `playerId`、`serverTime` 的兼容响应；`protocolVersion < 2` 返回 `CLIENT_OUTDATED`）。
- 服务端同时校验配置版本：`configVersion` 若传入且低于 `CONFIG_VERSION - 1` 返回 `CONFIG_OUTDATED`。

### 3.2 统一错误码（`ErrorCode`）

| 错误码 | 可自动重试 | 触发场景与客户端处理 |
| --- | :---: | --- |
| `BAD_REQUEST` | 否 | 请求格式或参数校验失败 |
| `CLIENT_OUTDATED` | 否 | 协议版本低于 `MIN_PROTOCOL_VERSION`，整屏提示重启更新 |
| `CONFIG_OUTDATED` | 否 | 配置版本过旧，提示更新 |
| `UNAUTHORIZED` | 否 | 缺少云函数上下文 openid |
| `SESSION_EXPIRED` | 否 | `sessionId` 与 `city.session_id` 不一致，立即展示整屏 **N1** |
| `CITY_ENDED` | 否 | 城市处于结束中或历史状态，展示结束画面、不重试 |
| `SYNC_CONFLICT` | 是 | 并发写入冲突，提示请重试 |
| `NAME_REJECTED` | 否 | 城市名未通过内容安全检查，A2 输入框描红并提示“换一个名字” |
| `SLOT_TAKEN` | 否 | 建城提交时原留位已被他人占走（响应可带新 `preview` 或由客户端刷新），切回 **A1b** 并顶部提示 |
| `WORLD_PREPARING` | 是 | 所有开放地区已满且预生成地区仍在生成中，停在 L1 提示“新地区正在规划中，请稍后重试”并出“重试” |
| `NEW_PLAYER_PAUSED` | 否 | 运营开关 `new_player_paused` 打开，提示新玩家暂缓进入 |
| `ACCOUNT_RESTRICTED` | 否 | 账号处于注销中或受限状态，拒绝开新城 |
| `NOT_FOUND` | 否 | 目标留位/城市不存在或不属于当前玩家 |
| `RATE_LIMITED` | 是 | 触发单玩家频控，退避后重试 |
| `INTERNAL` | 是 | 未预期服务端异常，仅返回 `requestId`，客户端按重试策略处理 |

`RETRYABLE_ERRORS = ['INTERNAL', 'SYNC_CONFLICT', 'WORLD_PREPARING', 'RATE_LIMITED']`。

### 3.3 动作清单与精确数据结构

> 严禁在云函数响应中返回地形二进制内容（规避 1 MB 回包上限与 0.80 元/GB 环境出流量）；地形统一由客户端按 `terrainFileId` 从云存储/CDN（或本地内存文件存储）下载。

1. **`ping`**（保持兼容）
   - 请求：`{ protocolVersion, action: 'ping' }`
   - 响应：`{ serverTime: number }`

2. **`enter`**（登录与路由决策）
   - 请求：`{ protocolVersion, action: 'enter', configVersion?: number }`
   - 响应（向后兼容 v2）：
     ```ts
     {
       playerId: string;
       serverTime: number;
       configVersion: number;
       requiredPrivacyVersion: number;
       privacyVersion: number; // 未同意为 0
       avatarId: number;
       nickname: string | null;
       newPlayerPaused: boolean;
       state: 'new' | 'active_city' | 'city_ended' | 'account_restricted';
       sessionId?: string; // state === 'active_city' 时签发新会话（踢掉旧设备）
       city?: ActiveCityBootstrap; // state === 'active_city' 时返回
       endedCity?: {
         cityId: string;
         name: string;
         endReason: string;
         endedAt: number;
       };
     }
     ```
   - `ActiveCityBootstrap` 含：`cityId`, `slotId`, `regionId`, `regionName`, `countryId`, `countryName`, `climate`, `name`, `nameStatus`, `level`, `xp`, `money`, `creditsApplied`, `pendingCredits`（未计入的 `credit` 列表，新建城包含 seq=1 开局资金）, `protectedUntil`, `createdAt`, `clockOrigin`, `syncSeq`, `terrainFileId`, `terrainCacheKey`, `terrainVersion`, `slotX`, `slotY`。
   - 行为：按 `player_openid` 查玩家，不存在则在事务中建 `player` + `player_openid`（并发撞 `_id` 重读）；`player.last_online_at` 仅在北京时间日期变化时更新；已有在用城时签发新 `sessionId` 写回 `city.session_id` 与 `city.session_at`；若 `city.status !== 'active'` 则返回 `state: 'city_ended'`。

3. **`privacy.agree`**（记录同意隐私指引）
   - 请求：`{ protocolVersion, action: 'privacy.agree', version: number }`
   - 响应：`{ privacyVersion: number, agreedAt: number, serverTime: number }`
   - 校验：`version === REQUIRED_PRIVACY_VERSION`，否则返回 `BAD_REQUEST`。

4. **`slot.preview`**（获取/分配开局位置预览与留位）
   - 请求：`{ protocolVersion, action: 'slot.preview' }`
   - 前置校验：玩家已同意当前隐私版本（否则 `BAD_REQUEST`）、`player.city_id` 为空（已有城则拒绝并返回冲突或引导重进）、`ops_switch.new_player_paused` 未开启（否则 `NEW_PLAYER_PAUSED`）。
   - 行为：
     1. 查询该玩家所有未过期且仍属于自己有效留位的 `slot_offer`（最多 3 条，按 `offered_at` 倒序）；
     2. 若存在有效留位，取最新一条为 `current`；若上一次留位记录已过期或已被他人占用，记 `previousSlotTaken = true` 并分配新空位；
     3. 需分配新空位时：按 `(free = true, order_key asc)` 查前 10 条，跳过 `held_by !== null && held_by !== playerId && held_until > now` 的位置，取第 1 条，条件更新 `slot.held_by = playerId`、`held_until = now + slotHoldTtlSec * 1000`、`held_for = 'start'`，写 `slot_offer`；若该玩家有效留位超过 `maxSlotHoldsPerPlayer (3)` 条，释放最早一条的 `slot` 留位并标记失效；若无开放空位则检查是否需启动/等待 `open_region` 并返回 `WORLD_PREPARING`；
     4. 点查当前位置与最多 4 个相邻格的 `border_pair`（按 `_id = slot_a_slot_b`）组装边界旧线头列表（带邻居头像、类型 highway/rail、边方向、格坐标）；
     5. 读取本地区 16 个 `slot` 摘要组装 `regionMini`（4×4 占用态、河网简线、地区名、当前位置坐标）。
   - 响应：
     ```ts
     {
       serverTime: number;
       previousSlotTaken: boolean;
       previousCityName: string | null; // 开新城时用于 A2 预填
       current: SlotPreviewItem;
       recentOffers: RecentOfferSummary[]; // 最多 3 个有效留位（含 current）
       regionMini: RegionMiniMap;
     }
     ```
     其中 `SlotPreviewItem` 含：`offerId`, `slotId`, `regionId`, `regionName`, `countryId`, `countryName`, `slotX`, `slotY`, `climate`, `flags` (`coastal`, `gateway`, `confluence`, `inland`), `hasMountain`, `hasForest`, `hasNavigableRiver`, `terrainScore`, `terrainFileId`, `terrainCacheKey`, `terrainVersion`, `heldUntil`, `legacyStubs` (`{ edge: 'N'|'E'|'S'|'W', cell: number, kind: 'highway'|'rail', neighborAvatarId: number, neighborName: string }[]`)。

5. **`slot.select`**（A1b 免费切回最近看过的有效留位）
   - 请求：`{ protocolVersion, action: 'slot.select', slotId: string }`
   - 行为：校验该 `slotId` 在当前玩家有效未过期留位中且仍 `free === true`；若已被占则自动换下一个空位返回 `previousSlotTaken = true`；成功则返回同 `slot.preview` 结构并将该位置置为 `current`。

6. **`city.create`**（提交城市名并开新城）
   - 请求：`{ protocolVersion, action: 'city.create', slotId: string, name: string }`
   - 行为：
     1. 校验名称格式（去首尾空白、`1–12` 字素、无控制字符），不合法返回 `BAD_REQUEST`；
     2. 检查 `player.city_id`：若已有在用城（如另一台设备并发抢先建好），直接签发新 `sessionId` 返回该在用城（`alreadyCreated: true`）；
     3. 调用内容安全接口检查名称：明确违规返回 `NAME_REJECTED`；服务异常/超时降级为默认名（见 2.1 节）并记 `nameStatus = 'default'`；通过则 `nameStatus = 'approved'`；
     4. 执行 **7 文档原子事务**（`slot` 条件更新 + `player` + `city` + `city_summary` + `city_inbox` + `credit_counter` + 开局资金 `credit` seq=1，其中 `city.money = 0`，开局资金 `3,500,000` 分仅通过 `credit` 下发）；
     5. 若 `slot` 条件不满足（已被他人占走或留位已被他人接管），且 `player.city_id` 仍为空：立即按 `slot.preview` 规则分配下一个空位并建立 30 分钟留位，返回 `{ ok: false, code: 'SLOT_TAKEN' }`（客户端收到后立即拉取/切至 **A1b** 展示新空位与顶部提示 `"原来的位置被占了，换成了下一个空位"`）；若此时发现 `player.city_id` 非空（另一台设备并发建好），则直接返回该已有城；
     6. 事务成功后（幂等）：更新 `region.city_count`（满 16 改为 `'full'`）、检查预生成阈值（当前地区剩余空位 `<= 4` 预生成下一地区；国家只剩最后 1 地区预生成下一国家）、入队 `city_move_in` 任务（`_id = "city_move_in_${cityId}"`）、标记 `slot_offer.chosen = true`；
     7. 返回 `{ serverTime, sessionId, alreadyCreated, usedDefaultName, city: ActiveCityBootstrap }`。

7. **`session.resume`**（切后台 >5 分钟重校会话 / N1 “在这台继续”）
   - 请求：`{ protocolVersion, action: 'session.resume', cityId: string, sessionId?: string, forceTakeover: boolean }`
   - 行为：
     - 校验 `city` 归属调用者且 `status === 'active'`（非在用返回 `CITY_ENDED`）；
     - 当 `forceTakeover === false`（切后台回来或心跳核验）：若 `city.session_id !== request.sessionId`，返回 `SESSION_EXPIRED`（客户端弹 **N1**）；一致则更新 `city.session_at = now` 并返回 `{ serverTime, sessionId: city.session_id }`；
     - 当 `forceTakeover === true`（玩家在 N1 点击“在这台继续”）：生成新 `sessionId` 覆盖写入 `city.session_id` 与 `city.session_at`，返回 `{ serverTime, sessionId, city: ActiveCityBootstrap }`。

---

## 4. 地形二进制格式（`CTLN` v1 `.bin.gz`）与编解码分层

### 4.1 二进制布局（纯 `Uint8Array` + `DataView`，小端序，经 `fflate.gzipSync` 压缩）

| 偏移（字节） | 长度 | 类型 | 字段与说明 |
| --- | ---: | --- | --- |
| `0..3` | 4 | ASCII | 魔数 `'CTLN'` |
| `4..5` | 2 | `uint16LE` | 格式版本 `1` |
| `6..7` | 2 | `uint16LE` | `mapSize`（`256`） |
| `8` | 1 | `uint8` | `heightLevels`（`5`，取值 `0..4`） |
| `9` | 1 | `uint8` | `slopeRun`（`1`） |
| `10` | 1 | `uint8` | `riverWidth`（`5`） |
| `11` | 1 | `uint8` | `climate`（`0=cold`, `1=temperate`, `2=hot`） |
| `12..15` | 4 | `uint32LE` | `seed` |
| `16..19` | 4 | `uint32LE` | `salt`（验收重试盐） |
| `20..21` | 2 | `uint16LE` | `terrainScore` |
| `22..23` | 2 | `uint16LE` | `mineralArea` |
| `24` | 1 | `uint8` | 位置标志位（`bit0=coastal`, `bit1=gateway`, `bit2=confluence`, `bit3=inland`） |
| `25..26` | 2 | `uint16LE` | `terrainVersion`（当前为 `1`） |
| `27..31` | 5 | `uint8[5]` | 保留置 `0` |
| `32..66080` | 66,049 | `Uint8Array` | `heights`：`(256+1)×(256+1)` 顶点高度（`0..4`） |
| `66081..131616` | 65,536 | `Uint8Array` | `surface`：`256×256` 地表编码：低 2 位水体（`0=陆, 1=河, 2=湖, 3=海`）；陆地时 `bit2 (4)=森林`，`bits3..5 ((mineral & 7) << 3)=矿种`（`0无/1石/2煤/3铁/4铜/5稀有/6混合`） |
| `131617..139808` | 8,192 | `Uint8Array` | `navigable`：`256×256` 通航位图（每格 1 bit，LSB-first） |
| `139809..139936` | 128 | `Uint8Array` | `edgeBuildable`：4 条边（顺序 `N, E, S, W`），每边 32 字节（256 bit） |

总未压缩 `139,937` 字节（`136.66 KB`），经 `fflate.gzipSync` 压缩后约 `5.9–8.7 KB`（均值 `6.5 KB`）。

### 4.2 云存储路径、数据库摘要与客户端缓存

- **云存储路径**：`terrain/c{countrySeq}/v{terrainVersion}/{slotId}.bin.gz`（仅云函数可写）。
- **`slot.edge_buildable` 云数据库摘要**：按 4 条边（`N`, `E`, `S`, `W`）存储连续可建区间数组 `{ start: number, end: number }[]`（如 `[{ start: 40, end: 185 }]`），用于预览与后续边界检查，避免在数据库存大二进制。
- **包边界**：`@city-link/terrain` 导出完整生成器（服务端专用）；`@city-link/terrain/codec` 仅导出 `encodeTerrain`、`decodeTerrain`、`extractEdgeSpans` 与只读类型。客户端（`game` / `render`）仅允许引用 `@city-link/terrain/codec`，由 `dependency-cruiser` 强制禁止引用生成器。
- **本地缓存**：微信小游戏缓存至 `wx.env.USER_DATA_PATH/terrain/{terrainCacheKey}.bin.gz`（避免触碰 `wx.getStorage` 10 MB 上限）；网页版缓存至进程内 `Map`。

---

## 5. 世界冷启动、开地区与城市入住任务

### 5.1 国家与地区结构

- 每个国家由 4 个相邻地区组成不规则 2D 网格多边形（从北到南赋予 `cold` / `temperate` / `hot` 气候带），每地区 `4×4` 共 16 个位置；相邻地区共享边生成 `1–2` 对面对面 `gateway`；全国运行确定性生成树河网写入 `river_network`。
- **地区内 1..16 分配顺序（`slot.seq`）**：
  - 起点：对着上一地区口岸城市的口岸位置；本国第 1 地区取角格 `(0, 0)`；
  - 后续每步：在紧挨已选格的 4-邻域候选中优先选口岸格，无口岸候选时选紧邻已选格数最多（最紧凑）的格，平手按 `(y, x)` 字典序打破。
- `order_key = countrySeq * 1_000_000 + regionSeq * 100 + slotSeq`。
- 国家与地区名称从内置词库按 `seq` 确定性生成；`settle_offset` 按地区 `seq` 在半个游戏日（`720 秒`）内均匀错开。

### 5.2 分段任务与定时触发（`tick`）

- 环境变量 `TICK_BUDGET_MS`（默认 `1800`）控制单次 `tick` 耗时预算；`OPEN_REGION_BATCH_SIZE`（默认 `1`）控制单段生成位置数，确保在免费 3 秒超时下稳定运行。
- `tick` 执行顺序中与 #27 相关的步骤：
  1. 若世界尚无任何国家，幂等创建第 1 国家、其 4 个地区骨架与 `river_network`，并入队第 1 地区的 `open_region` 任务；
  2. 按 `(state, lease_until)` 取 `job_queue` 任务租约，优先执行 `city_move_in`，再执行 `open_region`；
  3. 每段在剩余预算内推进，把进度写回 `payload` 并释放租约；单任务连续失败超阈值记为 `failed` 并打结构化告警日志。
- **`open_region` 任务（`_id = "open_region_${regionId}"`）**：每段挑至多 `OPEN_REGION_BATCH_SIZE` 个尚未生成地形的位置 → 调用 `@city-link/terrain` 生成并 15 项独立验收（不过换盐重试，最多 6 次）→ `fflate.gzipSync` 上传云存储 → 写回 `slot` 的 `terrain_score` / `edge_buildable` / `mineral_area` / `terrain_file_id` → 更新游标；16 个全部完成后将 `region.state` 置为 `'open'`、`opened_at = now`。
- **预生成**：建城事务后若当前地区剩余空位 `<= 4`（`BALANCE_CONFIG_V1.map.terrain.regionPregenerateRemainingSlots`），幂等入队同国家下一地区的 `open_region` 任务；若本国已无未开地区，则幂等创建下一个国家并入队其第 1 地区的 `open_region` 任务。
- **`city_move_in` 任务（`_id = "city_move_in_${cityId}"`）**：
  1. **回填相邻 `border_pair`**：按 4 个相邻位置 `_id = slot_a_slot_b` 点查已有 `border_pair`，把新城市的 `city_id` 回填到对应侧（`city_a` 或 `city_b`）；
  2. **通知邻居**：向 4 个相邻位置中存在在用城市的邻居写入站内信（`_id = "move_in_${cityId}_${neighborCityId}"`，`category = 'notice'`，`kind = 'neighbor_moved_in'`，内容含新城市名与 3 天保护期到期时刻），并在同事务中原子增加邻居 `city_inbox.mail_version`；
  3. **写初始快照**：以 `_id = cityId` 写入初始 `city_snapshot`（空干线、`level = 1`、`name`、`avatar_id`、`protected_until`、`created_at`）。
- **本地内存后端冷启动**：`createMemoryBackend()` 初始化时同步预建第 1 国家与第 1 地区（含 16 个已就绪位置，测试与本地 `task dev` 零等待进入预览）。

---

## 6. 并发、权限与错误处理矩阵

### 6.1 并发场景

| 并发场景 | 一致性机制 | 结果 |
| --- | --- | --- |
| 同一账号两台设备同时首次 `enter` | `player_openid` 以加盐 openid 哈希为 `_id` 在事务中创建 | 仅 1 台成功建档，撞 `_id` 的另一台重读同一 `player` |
| 同一账号两台设备同时调用 `city.create` | 事务内校验并条件更新 `player.city_id === null` | 仅 1 台成功建城；另一台发现已有城直接进入同一座城并拿新会话 |
| 两名玩家同时抢占同一 `slot` | 事务内条件更新 `slot.free === true && (!held_by || held_by === playerId || held_until <= now)` | 仅 1 人占到；失败方自动获分下一空位并建 30 分钟留位，返回 `SLOT_TAKEN` 切至 A1b 提示“原来的位置被占了，换成了下一个空位” |
| 同一账号先在设备 A 打开、后在设备 B 打开 | 设备 B 调用 `enter` 刷新 `city.session_id` | 设备 A 下次会话校验返回 `SESSION_EXPIRED`，弹整屏 N1；点“在这台继续”以 `forceTakeover = true` 接管 |

### 6.2 错误处理覆盖

- **输入非法**：`BAD_REQUEST`（空名、超 12 字素、控制字符、未同意隐私直接预览）。
- **业务规则拒绝**：`NAME_REJECTED`（描红提示“换一个名字”）、`NEW_PLAYER_PAUSED`（提示暂缓新玩家进入）、`ACCOUNT_RESTRICTED`（拒绝建城）。
- **无权限 / 会话过期**：缺少 openid 返回 `UNAUTHORIZED`；非本人留位/城市返回 `NOT_FOUND`；旧会话返回 `SESSION_EXPIRED` → N1。
- **资源已被占或已结束**：位置被占返回 `SLOT_TAKEN` → A1b；城市非在用返回 `CITY_ENDED` → K1。
- **外部依赖失败**：`msgSecCheck` 超时/异常 → 降级默认名建城不阻塞；地形下载失败 → 重试按钮。
- **断网**：无本地存档停在 L1 显示断线图标 + `"连不上服务器，需要联网才能生成城市"` + `"重试"`；有本地存档直接进本地城标断网图标。
- **重复提交**：A2 提交中按钮转圈禁用防连点；`credit` 按 `_id = "opening:${cityId}"` 防重，`job_queue` 按 `kind_key` 防重，`mail` 按 `move_in_${cityId}_${neighborCityId}` 防重。
- **程序异常**：未知错误捕获记录结构化日志（脱敏，不记原始 openid），仅返回 `{ ok: false, code: 'INTERNAL', requestId }`。

Last changed: #27 (2026-12-04)
