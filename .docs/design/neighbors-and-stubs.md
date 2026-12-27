# 邻居和线头设计（#35）

本设计落实 Issue #35，覆盖 REQ-013（和邻居连通：接口、线头和期限）、REQ-040（新城市保护期）与 REQ-044（微信服务通知和订阅授权），承接 `ADR-0006`、`ADR-0015`、`ADR-0021` 与 `ADR-0022`。上游规则见 `game-design.md` 第 3、9、14 节，`data-model.md` 第 7、8、9、13 节，`server-impl.md` 第 3、4、7 节，`ui-map.md` 第 4、6、9、10 节；数值见 `balance-config.md` 第 4.3、7.2 节。

不在本 Issue 里：

- 地区货运分配、真实货量与过路费结算（#36；本 Issue 完成 G5 气泡的货量/过路费展示框架，无结算数据时显示 0，并保持 `city_summary` 所需接口数据同步）。
- 激励视频真实拉取与补钱发奖（#37；接线头缺钱时保留看视频补钱入口占位）。
- 离线收益卡片 B2（#38；本 Issue 提供统一的订阅授权调用器并预留“收下离线收益”触发入口）。
- 完整城市结束全景画面 K1、结束确认 K2、历史城市参观与设置页 J2（#39；本 Issue 完整落地 `city_end` 清理接口/退款/重排/发信/释放空位全链路，客户端收到 `CITY_ENDED` 后关闭浮层并提示城市已结束；设置页手动再授权复用本 Issue 暴露的统一入口）。
- 新手引导全流程 A3（#41；本 Issue 落地“按玩家首次面对线头时的一步‘去接上’引导”，并为 #41 引导结束暴露统一订阅授权触发入口）。
- 好友系统与地区地图 I1（#40；G4 灰色邻居画面与 G1 邻居名字/头像/嫩芽/口岸旗帜完整生效，G4b 好友申请留 #40）。

---

## 1. 画面、流转与动效

### 1.1 沿用的既有定稿效果图

沿用 `.docs/design/ui-screens/` 中已确认的 14 张效果图，不重画：

| 编号 | 页面 | 本 Issue 落实内容 |
| --- | --- | --- |
| G1 | 邻居和边界接口 | 四边中点外侧显示邻居头像与名字（空白写“空白”，保护期带嫩芽和剩几天）；跨地区口岸圈外画小旗与地区名；河流进出画小船图标；按接口状态渲染绿实线（已接好）、灰虚线 + “⋯”（等对方接）、灰虚线（对空白，旧线头带旧线头小图标）、金色扩散光环 + “剩 N 天”/最后一天变橙写小时（期限在走）、静态金色光环 + 小签（“保护期后”/“Lv3 后”/“Lv7 后”/“排队中”）、静态金环 + 进度环（已开工冻结） |
| G2 | 对着你的线头 | 气泡显示邻居头像与名、线路类型（高速/铁路）、剩余天数（最后一天变橙写小时）与“去接上”按钮；打开时地图上本城人口最多的那片路网描淡金光 |
| G2a | 对着你的线头：期限未开始 | 显示未开始小签（“保护期后”/“Lv3 后”/“Lv7 后”/“排队中”）；“Lv3 后”“Lv7 后”“排队中”时“去接上”置灰不可点，“保护期后”且已达所需等级时允许提前接 |
| G2b | 对着你的线头：已开工冻结 | 显示施工进度环与“期限已冻结”提示，不重复显示“去接上” |
| G2c | 对着你的线头：没网 | 显示断网图标，“去接上”置灰不可点 |
| G2d | 去接上：方案接了也不算接好 | 接线方案未连到本城人口最多的那片路网时，虚影显示断链图标、人口最多的那片路网描淡金光，**✓ 仍可点击**（允许建造，但服务端不冻结期限，期限照常走） |
| G3 | 去接上：放货运站 | 点铁路线头“去接上”直接拿起铁路货运站进入放置模式，仅线头旁满足正交贴边与地形条件的格子发亮；也可切 3 级铁路继续修下去 |
| D4b | 去接上：匝道接邻居高速 | 点高速线头“去接上”直接拿起两车道，拉到线头旁自动弹出匝道虚影（1 级起可接；7 级起也可直接修高速继续延伸） |
| D3b | 画到边界修线头 | 高速或铁路虚影首次拖到离边界 `≤ 8` 格内时联网请求 `border.checkEdge`（本笔缓存）；可接边界格发亮，不可接格变灰带禁止图标；只允许在 `cell ∈ [4, 251]` 垂直（正交）接入 N/E/S/W 边 |
| D3c | 修线头被拒 | 整条边不可接时边上画原因图标：嫩芽（保护期）、已有同种接口圈闪一下（已存在）、时钟加天数（冷却期）、空白不可修提示；本侧未连到人口最多路网时边界不发亮、虚影带断链图标、人口最多路网描淡金光、✓ 变灰；断网时边界不发亮、✓ 变灰 |
| D10 | 拆除边界段 | 选中的拆除范围会让某接口变回没接好时，气泡画出拆后结果（对方有线头/留有匝道或货运站 → 亮起金色光环与“7 天”；对方空或空白 → 接口消失；对方正在接 → 提示对方完工后需接回）；**“拆”必须按住约 1 秒**且须联网，没网置灰；边界外按 G4 灰色邻居画面绘制 |
| G5 | 点两边都接好的接口 | 气泡显示线路类型、每天经过货量与过路费（“过路”小签；#36 接入前显示 0），无“断开”按钮（断开只能拆） |
| G6 | 点你修出去的接口 | 气泡显示邻居头像、线路类型及对方状态小签（剩几天/保护期后/排队中/开工进度）；对空白位置写“空白位置，有人入住、过了保护期后算请求”，若位置有旧线头附旧线头小图标 |
| B5 | 微信订阅授权 | 在微信小游戏端调用 `wx.requestSubscribeMessage`（弹出微信原生授权窗）；在网页开发与效果页提供对应状态与模拟回调预览 |

### 1.2 主界面与站内信联动

- **顶栏保护期（B1 / REQ-040）**：`protectedUntil > serverNow` 时，城市名旁展示嫩芽图标与剩余天数（`Math.ceil((protectedUntil - now) / DAY_MS)` 天）。
- **首次“去接上”一步引导（REQ-001 / REQ-013）**：当玩家首次面对一个处于可接状态的邻居线头时，打开 G2 或定位该接口时在“去接上”按钮旁展示一步轻量引导气泡；按 `playerId` 持久化在客户端本地 KV（`citylink:hint:first_connect_stub:<playerId>`），完成或点击后不再重复，开新城亦不重复。
- **站内信（H1 / H2）**：
  - H1 待处理：`border_port_deadline`（线头信）点击“去看看”关闭站内信，镜头飞向对应边界格并打开 G2；接好后服务端自动将信置为已解决，信封红点同步减少。
  - H2 通知：渲染 `neighbor_connected`、`neighbor_removed`、`neighbor_ended`、`neighbor_moved_in`（带保护期）、`legacy_stub_started`、`protection_ending`（保护期明天结束）；点击带接口坐标的通知关屏并飞向对应边界接口。
- **被对方抢先（`TAKEN_BY_NEIGHBOR`）**：修到边界确认后若服务端返回 `cancelled` + `TAKEN_BY_NEIGHBOR`，客户端自动取消本地该笔边界工程、资金旁飘 `"+¥N"` 冲减提示，并镜头飞向对方已占好的接口打开 G2。

### 1.3 动效与关键帧

| 动效 | 怎么动 | 时长 | 视觉截图关键帧 |
| --- | --- | ---: | --- |
| G1 期限金色光环 | 边界接口圆环由内向外脉冲扩散（`running` 扩散；`waiting`/`queued`/`frozen` 静止） | `1,600 ms` 循环 | 测试时定格在稳态外环（`50%`） |
| 接口接好闪光 | 光环停止并切换实线绿圈，接口处金色高光闪一下 | `600 ms` | 定格终态实线绿圈 |
| 已有同种接口圈闪烁（D3c） | 整边因 `ALREADY_EXISTS` 不可建时，已有接口圆环高亮闪两下 | `800 ms` | 测试时定格高亮态 |
| 镜头飞向接口 | 地图平滑平移缩放到边界接口格并打开 G2 | `450 ms` | 到达后终态 |

---

## 2. 共用边界规则（`libs/sim`，纯整数确定性）

所有判定逻辑集中在 `libs/sim`（零浮点函数、零 `Math.random`、零 `Date`），客户端预览与服务端核验共用同一套函数：

### 2.1 边界几何与正交接入规则

- **有效边界格范围**：仅支持 N（`y = 0`）、S（`y = 255`）、W（`x = 0`）、E（`x = 255`）四条正交边，且**避开四角 4 格**：`cell ∈ [4, 251]`（即 `MIN_BORDER_CELL = 4`、`MAX_BORDER_CELL = 251`）。四角区域严禁修出线头，杜绝斜跨多邻居或同格归属双边。
- **垂直（正交）接入约束**：城内高速与铁路仍支持八方向（含 45° 斜线），但**接入边界格 `cell` 的最后一步必须垂直顶到该边界**（例如北边 `y = 0` 必须由 `(cell, 1) → (cell, 0)` 正交进入，南边由 `(cell, 254) → (cell, 255)`，西边由 `(1, cell) → (0, cell)`，东边由 `(254, cell) → (255, cell)`）。斜着顶到边界的方案不视为合法边界线头。
- **空白位置禁修**：对侧 `slot` 无在用城市时禁止向其边界新修高速或铁路线头（拒绝码 `CELL_UNBUILDABLE` / `EMPTY_SLOT` 映射）；若本城原本已修到该边且邻居后来城市结束，原有线头留在原处、对空白显示灰色虚线圈，等新城市入住并过保护期后再转为请求。

### 2.2 修到边界前的 6 项检查

在 `border.checkEdge`（只读预览）与 `city.sync` `build_border`（盖章前第 7 步与盖章后冲突/补做重判）严格执行：

1. **保护期检查**：对方有在用城市且 `neighborCity.protected_until > nowMs` → 拒绝 `NEIGHBOR_PROTECTED`（边上画嫩芽）。
2. **唯一性检查**：同一 `border_pair` 的同一种 `kind`（`highway` 或 `rail`）中，本侧 `head !== 'none'` → `ALREADY_EXISTS`；对侧 `head !== 'none'` → `TAKEN_BY_NEIGHBOR`。
3. **冷却检查**：本侧 `cooldown_until > nowMs`（拆掉自己没人接的线头后 `borderStubCooldownDays = 3` 天）→ `COOLDOWN`（边上画时钟 + 剩余天数）。
4. **最小间距检查**：若同 `border_pair` 已有另一种 `kind` 接口且 `|cell - otherPort.cell| < 8`（`minBorderPortSpacing = 8`）→ `TOO_CLOSE`。
5. **对面可建与 5×4 净空检查**：
   - `cell ∈ [4, 251]` 且落入邻居对应边的 `slot.edge_buildable` 区间内；
   - 在邻居已核数据中，检查**对面边界格往里 4 格深 × 左右各 2 格（5×4 矩形，含边界格本身，深度 `0..3`、侧向 `-2..+2`）**内无任何邻居已核设施（`objects`），且该 5×4 区域及外扩 1 格缓冲内不与邻居已核高速干线、铁路干线或已有接口重叠 → 否则拒绝 `CELL_UNBUILDABLE`。
6. **连到主路网检查**：本侧方案合入已核路网/铁路网后，该边界线头必须通过“怎样算接好”的连通判定（见 2.3 节）连到本城人口最多的那片路网 → 否则拒绝 `NOT_CONNECTED_MAIN_NET`（D3c 断链图标 + 主片淡金光 + ✓ 变灰）。

### 2.3 “接好”的判定与人口换片

- **路网连通分量（主片）**：将所有在用（不含 `demolishing`）普通道路格按八方向相邻划分连通分量，按建筑 `doorRoadId` / 门口邻接格统计每片住宅总人口：
  - 若全城总人口 `= 0`：任何非空普通路网片均视为主片；
  - 否则取人口最大值 `maxPop`，允许所有人口 `=== maxPop` 的并列片作为主片。
  - 若城市有道路但某侧建筑尚无人迁入（总人口 `0`），连到任意已建路网即算接好；若已有住宅人口，只连到一栋孤立少人口小片不算接好。
- **高速接口接好条件**：本侧边界格有在用（或已确认方案中）高速线或匝道，满足二选一：
  1. 沿高速网经至少一个匝道或立交连到本城主片普通路网；或
  2. 沿高速网连到本城另一个**已经接好**的高速接口（纯穿城走廊）。
- **铁路接口接好条件**：本侧边界格有在用（或已确认方案中）铁路线或邻边铁路货运站，满足二选一：
  1. 沿铁路网经至少一座贴路铁路货运站（或直接建在边界线头旁贴路的 4×2 货运站）连到本城主片普通路网；或
  2. 沿铁路网连到本城另一个**已经接好**的铁路接口（纯穿城走廊）。
- **升级不算拆**：在边界段换等级（地面高速 ↔ 高架高速）、把匝道延伸成高速、从边界货运站接出铁路线，只更新 `head`（`ramp → highway` / `freight_station → rail`），保持 `matched = true` 与 `state = 'connected'`。
- **人口换片两连击（`split_strikes`）**：
  - 接口此前 `matched === true`，若道路仍在连通某片路网 `C`，但当前存在另一片 `M` 满足 `pop(M) * 10_000 > pop(C) * 12_000`（超 20%，对应 `mainComponentSwitchRatioBps = 2_000`）：
    - `split_strikes` 加 1；第 1 次同步仍保持 `matched = true`；
    - 连续第 2 次同步（`split_strikes >= 2`）才判为 `matched = false`，进入未接好状态并开始计算期限；
    - 若期间恢复到主片或差距回落至 `<= 20%`，立即清零 `split_strikes = 0`。
  - 若是直接拆断路网导致接口彻底不连任何主片/无匝道/无货运站，则**当次立即**判为 `matched = false`（无需等两次）。

### 2.4 期限状态机、排队、冻结、宽限与暂停开关

每份 `border_pair` 的每个 `kind` 的每一侧独立维护状态：`none | waiting | queued | running | frozen | connected`。

1. **何时构成对着本侧的请求**：
   - 对侧 `head ∈ {'highway', 'rail'}`；或
   - 该接口曾经**两边同时接好过**（标记 `ever_connected = true`），本侧拆除了自己的边界段，对侧仍保留 `ramp` 或 `freight_station`。
   - 对侧是空白位置（无在用城市）时，不产生请求；若本侧自己拆除了边界段且对侧也为空（`head === 'none'`），接口消失（两边均无头、无期限、无冷却时删除该 `kind` / 整个 `border_pair`）。
   - **拆除/撤销归属**：你接好邻居线头后再拆掉自己这头，对方线头/匝道/货运站仍在，倒计时记在**你自己（拆掉的一方）**头上；只有两边都拆掉，接口才消失。你撤销在建的线头（`cancel_stub`）时，若对方已经开工接（`otherSide.connect_construction != null || otherSide.head !== 'none'`），按 `demolish_border` 处理（不记冷却、若对方保留设施则倒计时归你）；若对方还没开工接，取消线头并给本侧写 `cooldown_until = now + 3 天`。
2. **期限起点（4 时刻取最晚）**：
   - `since`（本侧变为未接好的时刻；若对面线头尚在施工中，则不早于对侧 `head_since` 完工时刻）；
   - `city.protected_until`（本城 3 天保护期到期）；
   - `city.xp_level_at[requiredLevel - 1]`（接它所需等级的经验首次达标时刻：高速线头为 1 级 = 建城时刻；铁路线头或对面铁路货运站为 3 级；对面高速匝道为 7 级；未达标则持续保持 `waiting`）；
   - 本城上一个期限接好/结束的时刻（通过排队机制自然保证：前一个 `running_port` 清空后才会启动下一个）。
3. **单城单期限排队**：
   - 一座城同一时刻至多 1 个接口处于 `running`（或 `frozen`），记在 `city.running_port`；其余已满足前 3 项起点条件的接口均为 `queued`（按 `since` 升序排队）。
   - **排队中的接口不可先接**（REQ-013 AC 10）；当前 `running_port` 变为 `connected` 或 `none` 时，在同一事务中清空 `city.running_port` 并把本城 `since` 最早的 `queued` 推进为 `running`。
4. **7 天时长与 1 天内再断沿用剩余**：
   - 正常启动：`deadline = startAt + 7 天`（`604_800_000 ms`），`notified = 0`，写入/原地更新本侧线头信（`_id = ${pairId}_${side}_${kind}`）。
   - 短期再断：若本侧存在 `last_matched_at` 且 `since - last_matched_at <= 1 天`（`86_400_000 ms`），**且上次接好前曾记录过剩余时长 `last_remaining != null`**，则沿用 `deadline = startAt + max(0, last_remaining)`；若上次接好前从未走过期限（`last_remaining == null`），仍给完整 7 天。
   - 接好时若此前处于 `running` 或 `frozen`，把 `last_remaining = state === 'frozen' ? remaining : max(0, deadline - now)` 记入本侧文档（并将线头信置 `resolved_at = now`）。
5. **开工冻结（`connect_border`）**：
   - 仅当接口处于可接态（`running`，或处于保护期 `waiting` 且玩家已达所需等级且方案确实连到主路网）时，服务端在已核路网合入方案后检查是否会接好：
     - **会接好且有工期**：写入 `connect_construction`、`connect_finish = now + durationMs`、`remaining = state === 'running' ? max(0, deadline - now) : null`、`freeze_until = connect_finish + 1 小时`，状态切为 `frozen`；`next_due_at` 设为 `min(connect_finish, freeze_until)`。到 `connect_finish` 时（`tick` 或同步）服务端直接置为 `connected` 并通知双方；若中途玩家取消该工程，恢复 `state = 'running'`、`deadline = now + remaining`。
     - **会接好且工期为 0**：立即置为 `connected`。
     - **方案接了也不算接好（G2d）**：允许本城道路/匝道/货运站建造落地，但不写入 `connect_construction`、不冻结期限（期限照常走）。
   - 到 `freeze_until` 仍未接好时，`tick` 将状态退回 `running`、`deadline = now + remaining`。
6. **1 小时宽限与到期结束城市**：
   - `state === 'running'` 且 `now >= deadline + 3_600_000`（1 小时宽限）且未处于“暂停全部接口期限”开关下：`tick` 在事务中二次核对 `border_pair` 与 `city.status === 'active'`，确认仍未接好后将 `city.status` 置为 `ending`（同时 `sync_seq + 1`）并入队 `city_end`（原因 `'border_deadline'`）；在线玩家下次同步收到 `CITY_ENDED`。
7. **运营开关 `pause_border_deadlines`**：
   - `ops_switch` 键 `pause_border_deadlines`，值 `{ active: boolean, pausedAt: number | null, pendingResumeDeltaMs?: number }`。
   - `active === true` 时，`tick` 跳过所有到期结束判定；
   - 关闭为 `active === false` 时，计算 `deltaMs = now - pausedAt`，批量为所有处于 `running` 态的接口 `deadline += deltaMs` 并重算 `next_due_at`，随后清空 `pausedAt`（幂等补回，绝不重复加）。

---

## 3. 服务端清理、站内信与微信订阅通知

### 3.1 `city_end` 清理接口链路（`data-model.md` 第 8 节）

`tick` 执行 `job_queue` 的 `city_end` 分段任务（在 3 秒免费超时下按步骤可重入）：

1. 置 `city.status = 'ending'` 并将 `sync_seq + 1`（拦截旧同步残余写入）。
2. 将 `city_summary.ended = true`。
3. 逐份清理本城涉及的 `border_pair`：
   - 清空结束城市这一侧（`head = 'none'`、`state = 'none'`、`matched = false`、`deadline = null`、`connect_construction = null` 等），若存在旧线头信则置为已解决；
   - 若邻居侧存在针对本城的在建接线工程（`connect_construction != null`），记入邻居侧 `cancelled_construction`（供邻居手机下次同步全额冲减退款）并清 `connect_construction`/`connect_finish`；
   - 邻居侧若因本城结束不再有请求（本城侧清为 `none`），清空邻居侧期限；若恰为邻居 `running_port`，清空并推进邻居下一个 `queued` 接口；
   - 邻居修到本城边界上的高速线/铁路线留在原处（对空白等待新邻居入住并过保护期）；
   - 给在用邻居发 `neighbor_ended` 通知信并递增其 `city_inbox.ports_version` 与 `mail_version`。
4. 释放 `slot`（`city_id = null`、`free = true`）、清空 `player.city_id`、地区 `city_count - 1` 恢复 `open`。
5. 删除已核数据文件（完整存档清理按现有存储接口执行）。
6. 置 `city.status = 'history'`。

### 3.2 跨玩家站内信与保护期提醒

| `kind` | `category` | 触发时机 | `_id` 规则 |
| --- | --- | --- | --- |
| `border_port_deadline` | `action_required` | 本侧期限进入 `running` | `${pairId}_${side}_${kind}`（原地更新；接好/城市结束时置 `resolved_at`；换新主人再开期限时原地覆写） |
| `neighbor_connected` | `notice` | 邻居把你的线头接好（双方 `connected`） | 自动或 `${pairId}_${side}_connected_${syncSeq}` |
| `neighbor_removed` | `notice` | 邻居拆掉接口边界段 | 自动 |
| `neighbor_ended` | `notice` | 邻居城市结束 | `neighbor_ended_${endedCityId}_${neighborCityId}`（幂等） |
| `neighbor_moved_in` | `notice` | 新邻居入住（`city_move_in` 已有，补充 `protectedUntil` 展示） | `move_in_${cityId}_${neighborCityId}` |
| `legacy_stub_started` | `notice` | 旧线头在保护期/条件满足后开始算请求 | `legacy_stub_${pairId}_${side}_${kind}_${cityId}`（幂等） |
| `protection_ending` | `notice` | 保护期剩余 `<= 24` 小时（`tick` 每日/小时巡检） | `protect_ending_${cityId}`（幂等） |

### 3.3 微信订阅授权（B5）与每小时服务通知（REQ-044）

- **客户端 4 个订阅授权触发时刻**：
  1. 领取升级奖励（H1 点“领取”，本 Issue 直接接入）；
  2. 第一次造内河码头或铁路货运站（按 `playerId` 本地 KV `citylink:hint:first_port_subscribe:<playerId>`，本 Issue 直接接入）；
  3. 引导结束（暴露统一入口，供 #41 调用）；
  4. 收下离线收益（暴露统一入口，供 #38 调用）；
  - 设置页手动再授权（供 #39 复用同一入口）。
- **额度存储（`wx_notify_quota`）**：`_id = ${playerId}_${template}`（`template ∈ {'border_deadline', 'bankrupt_deadline'}`），字段 `player_id`、`template`、`remaining`、`last_sent_beijing_date`（`YYYYMMDD`）、`openid_enc`（AES-256-GCM 密文，密钥由既有环境变量 `OPENID_HASH_SALT` 经域隔离 SHA-256 派生，绝不落库明文 `openid`；仅在 `tick` 发送瞬间内存解密，额度归零、发送失败清零或账号注销时立即置空）、`updated_at`。
- **每小时通知任务（`tick` 北京时间小时游标幂等）**：
  - 扫描 `border_pair.next_due_at <= now + 7d` 中 `state === 'running'` 的线头期限，以及 `city.bankrupt_deadline != null && city.bankrupt_deadline <= now + 12h` 的破产保护；
  - 线头提醒触发日：第 1 天（已过 `>= 0h`、`notified < 1`）、第 3 天（已过 `>= 48h`、`notified < 3`）、第 6 天（已过 `>= 120h`、`notified < 6`）；
  - **额度仅剩 1 次保护**：对线头模板 `remaining === 1` 时跳过第 1、3 天，**保留给第 6 天**；
  - **每玩家每天（北京时间 `YYYYMMDD`）最多 1 条**：同一玩家有多件待提醒事项时，按到期时刻升序取最早的一件发送；发送成功后扣减 `remaining -= 1`、更新 `last_sent_beijing_date` 与 `notified`；
  - **发送失败按额度用完处理**：调用 `subscribeMessage.send` 返回失败时将对应模板 `remaining` 置 `0`；环境变量未配置模板 ID 时安全跳过外部云调用且不报错。

---

## 4. 协议 v10（兼容 v9）与接口定义

`PROTOCOL_VERSION = 10`，`MIN_PROTOCOL_VERSION = 9`。

| 动作 / 字段 | 请求 / 响应与说明 |
| --- | --- |
| `border.list` | 请求 `{ protocolVersion, action: 'border.list', cityId }`；响应 `{ serverTime, portsVersion, runningPort, pairs: BorderPairView[] }`，每条含 `pairId`、`edge`、`neighborSlotId`、`neighborCityId`、`neighborName`、`neighborAvatarId`、`neighborProtectedUntil`、`gatewayId`、`neighborRegionName`、`ports: { highway?, rail? }`（双侧状态、格号、期限、冻结进度、`cancelledConstruction`、`cooldownUntil`、`dailyFreight`、`dailyToll`） |
| `border.checkEdge` | 请求 `{ protocolVersion, action: 'border.checkEdge', cityId, edge, kind }`；响应 `{ serverTime, edge, kind, pairId, allowed, blockReason?, cooldownDaysLeft?, existingCell?, allowedCellRanges: { start, end }[] }` |
| `notify.subscribe` | 请求 `{ protocolVersion, action: 'notify.subscribe', acceptedTemplates: ('border_deadline' \| 'bankrupt_deadline')[] }`；响应 `{ serverTime, quotas: { borderDeadline: number, bankruptDeadline: number } }` |
| `city.neighbors`（扩展） | 同时包含经 `gateway` 跨地区相邻的口岸邻居；每项新增可选 `gatewayId`、`regionId`、`regionName` |
| `city.sync`（扩展） | `immediateOpSchema` 新增可选 `head?: 'highway' \| 'rail' \| 'ramp' \| 'freight_station'`；响应 `immediateOpResults` 附可选 `freezesDeadline?: boolean`、`cancelledRefund?: number` |
| `enter` / `session.resume`（扩展） | `activeCityBootstrapSchema` 新增可选 `portsVersion?: number`、`runningPort?: RunningPortRef \| null` |

---

## 5. 权限、并发与错误矩阵

| 场景 | 处理方式 |
| --- | --- |
| 越权查 `border.list` / `border.checkEdge` | 校验 `city.player_id === player.id` 且 `status === 'active'`，否则 `NOT_FOUND` / `CITY_ENDED` |
| 断网执行修到边界、接线头、拆边界段、撤销线头 | 客户端入口与 ✓ 置灰并带断网图标（G2c/D3c/D10），不加入离线队列、不改本地接口状态 |
| 两边几乎同时修到边界 | `border_pair.version` CAS 仅放行先到一方；后到方在盖章后重试/补做中发现对侧已占，在单事务中写 `cancelled_construction` + `ports_version + 1` + 清单项改为 `cancelled(TAKEN_BY_NEIGHBOR)`，客户端取消本地工程、全额冲减并飞向对方接口打开 G2 |
| 同步盖章后中断 | 下次 `enter` 或 `city.sync` 第 1 步按 `last_batch_result` 幂等重跑 `immediateOps`；若重跑检查失败或被抢先，转 `cancelled_construction` + `ports_version + 1`；拆/撤操作直接写目标状态不失败 |
| `running_port` 并发更新 | 所有修改 `city.running_port` 的事务（同步、邻居请求、tick）均以读到的 `running_port` 为 CAS 条件，冲突则重读重试 |
| 订阅消息接口失败或拒绝 | 玩家拒绝授权或 `wx.requestSubscribeMessage` 不可用时静默降级为站内信；服务端发送失败将 `remaining` 置 `0` |
| v9 旧客户端兼容 | `city.neighbors`、`enter`、`city.sync` 新增字段均为可选，v9 客户端正常读写无破坏 |

---

## 6. 测试口径

- **协议测试（`libs/protocol`）**：v9/v10 兼容、`border.list` / `border.checkEdge` / `notify.subscribe` Schema 与边界拒绝、`immediateOp.head` 与跨地区邻居扩展字段。
- **规则与金标准测试（`libs/sim`）**：正交接入与 `[4, 251]` 四角禁止、5×4 净空与 1 格干线缓冲、8 格异种间距、主路网连通与纯穿城走廊判定、人口换片 >20% 连续两次判定、4 时刻期限起点、单期限排队、1 天内再断沿用 `last_remaining`（与首次无期限区分）、冻结/解冻/取消、1 小时宽限、升级不算拆、拆边界归属与跨引擎金标准一致性。
- **服务端测试（`apps/server`）**：修到边界 6 项检查与两边同时修并发抢先退款、盖章后中断补做取消工程与 `ports_version + 1`、`tick` 期限推进/冻结到期/宽限到期完整 `city_end` 清理（含取消对方接线退款与重排）、`pause_border_deadlines` 暂停/关闭时长补回、线头信原地更新与换主人覆写、`wx_notify_quota` 第 1/3/6 天与仅剩 1 次留给第 6 天及每天最多 1 条和发送失败清零。
- **客户端与视觉测试（`apps/client`）**：断网拦截、边界拖拽 `border.checkEdge` 缓存、D3b/D3c/D4b/D10/G1/G2/G2a–G2d/G3/G5/G6/B5 交互状态测试、H1/H2 线头信与邻居信跳转、首次“去接上”引导与订阅授权触点单测，以及效果页全场景对照 14 张定稿效果图与 Playwright 视觉基准图回归。

Last changed: #35 (2026-12-26)
