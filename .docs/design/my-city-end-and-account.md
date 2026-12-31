# 我的城市、城市结束和账号（#39）

玩家在四种情况下会结束当前城市；结束后下次打开首页就是结束画面，可以开新城或查看历史城市。玩家通过“我的城市”管理当前与历史城市，在“设置”里调声音/画质、再授权订阅消息、改城市名、重看引导、查阅 12 页系统帮助、管理账号资料与注销账号；名字事后被判违规时强制免费改名。

规则主依据为 `game-design.md` 第 2、3 节、`data-model.md` 第 8、12 节、`server-impl.md` 第 1、7 节与 `ui-map.md` 第 4、12、13 节，需求条目为 REQ-020、REQ-024、REQ-025；架构边界见 ADR-0026。

> 不含：好友关系、地区/全国地图与好友彩色实地参观（#40）、正式交互式新手引导与首笔税埋点（#41）。

## 1. 画面、流转与动效

### 1.1 页面总览

| 编号 | 入口 | 核心内容与状态 | 返回 / 退出 |
| --- | --- | --- | --- |
| K1 | 打开游戏时无在用城且存在结束城；K2 结束完成；游玩中同步返回 `CITY_ENDED` | 最后一眼灰色全景（优先由 `CTVS v1` 参观快照 + 地形渲染，缺快照时用地形灰色兜底）；面板标题 `<城名>结束了`、原因图标 + 一行短语、`<YYYY-MM-DD> · LvN · M 人`；绿色主按钮“开新城”、青色次按钮“看历史城市”；不另发站内信 | 无关闭按钮；每次打开停在此页直到点“开新城” |
| K2 | C5 满级点“开新城”；J2 点“结束这座城市” | 左侧当前城彩色缩略图（城名、等级、人口）→ 右侧 Lv1 空地；“带到新城的”面板展示名称牌 `✓` 与划掉的等级/资金图标；红色长按按钮约 1 秒（按住时有进度条）接看激励视频，广告不可用时按住即结束、不限次数；视频中途关掉按钮回原样；断网置灰带断线图标 | 左上返回回到进入它的页面（C5 或 J2），什么都不改；结束成功后跳 K1 |
| J1 | B1 胶囊下方书本按钮；K1 点“看历史城市” | 上部“正在经营”卡片（彩色缩略图、城名、等级、人口、地区名，点一下回地图；无在用城时隐藏）；下部“历史城市”双列卡片（灰色缩略图由手机用 `CTVS v1` 快照 + 地形当场画，写城名、`LvN · <原因图标> YYYY-MM-DD`，青色 👁 进 I3b，红色 🗑 长按约 1 秒永久删除；无历史城时展示 S1 空状态插画）；右下角圆形齿轮进 J2 | 左上返回回 B1；无在用城时返回回 K1 |
| I3b | J1 历史城市卡片点 👁 | 结束那一刻的只读灰色 2.5D 地图（`CTVS v1` 快照 + 地形）；顶部胶囊左侧条：返回、`城名 · LvN`、原因图标 + 结束日期；支持双指捏合缩放与单指平移；隐藏顶部四数与底部按钮；点楼可看只读建筑气泡（建筑种类/星级/人口，无税、无钱、无操作按钮）；不提供任何建造或拆除能力 | 左上返回回 J1 |
| J2 | J1 右下齿轮 | 声音三开关放一行（音乐、环境、按钮；震动与按钮音效共用开关）；画质两档（流畅 / 标准，中端机默认流畅）；微信服务通知“再授权一次”；城市名“改名 · 免费”或“改名 · ¥5,000”（青色，无在用城时隐藏，断网置灰）；重看引导；帮助（进 J4）；账号（进 J3）；结束这座城市（红色，无在用城时隐藏，断网置灰） | 左上返回回 J1 |
| J2-Demo | J2 点“重看引导” | 在不存档的 1 级空地上自动播放五步图文演示（修路 → 造水厂电厂 → 划住宅和工业 → 看楼长出来收第一笔税 → 升到 2 级），每步自动高亮演示要素并推进，不可操作、不动当前城、不发奖励；顶部“退出演示”随时可关 | 点“退出演示”或播完自动返回 J2 |
| J3 | J2 点“账号” | 顶部当前头像 + 昵称 + 青色“改”按钮（弹输入卡过内容安全，断网置灰）；“选一个头像”6×2 网格 12 种系统动物头像（选中金圈发光，断网置灰）；“其他”列表：隐私指引（打开全文）、用户协议（打开全文）、红色“注销账号”；点注销弹出二次确认卡，写清“城市、历史城市、好友和站内信都会永久删除，不能找回。不设撤回期，确认后立即注销”，红色“按住注销”长按约 1 秒执行，青色“取消”关闭 | 左上返回回 J2；注销完成后清本地会话并重新进入 `enter` 走新玩家开局（L2 / A1） |
| J4 | J2 点“帮助”；C5 等级小卡小签 `?`；建造托盘卡片角 `?` | 顶部 `帮助 · <系统名>`；上方程序化矢量示意图；中部 1–3 步编号 + 图标 + 一句话（不写具体数值）；底部相关系统页跳转青色小签；从 J2 进入时上方提供 12 页快速切换条 | 左上返回回到进入它的那一层（J2、C5 或建造托盘） |
| S2 | 进入游戏或同步发现 `city.name_status === 'violated'` 或 `player.name_status === 'violated'` | 排队在 K1、B2 之后；改好前城市名在顶栏显示 `<头像动物名>的城市`（如 `考拉的城市`）；沿用 A2 输入卡片（最多 12 字素、含骰子随机起名、过内容安全检查、不通过描红提示），绿色按钮“免费改名”；**没有关闭按钮，点外面关不掉**；免费且不占 30 天改名间隔；城市名与昵称同时违规时先弹城市名 S2，改好后再弹昵称 S2 | 改名提交通过后自动关闭 |

### 1.2 四种结束原因的图标与短语（K1 与 J1）

| `endReason` | 原因图标 | K1 一行短语（游戏内唯一文字解释原因处） | 触发来源 |
| --- | --- | --- | --- |
| `border_deadline` | 金色线头期限光环 | 邻居的线头 7 天没接上 | `tick` / 同步检测到线头宽限到期 |
| `bankrupt` | 沙漏 | 资金在红线以下过了 12 小时 | 同步检测到破产保护到期 |
| `inactive` | 休眠（`💤` 矢量图标） | 30 天没有打开游戏 | 每日维护扫描 `last_online_at` 满 30 天 |
| `player_ended` | 城市结束图标 | 你结束了这座城市 | 玩家在 K2 确认结束（或注销前结束） |

### 1.3 游玩中收到 `CITY_ENDED` 与打开排队顺序

- 打开游戏卡片固定排队顺序沿用 `ui-map.md` 第 2 节：`隐私授权 L2 → 版本更新 N2 → K1 → B2 → S2 → B5 → 地图闪光`。
- 玩家游玩中同步或任何请求返回 `CITY_ENDED`：
  1. 立即丢弃未确认的建造/拆除虚影与本地离线待同步队列，关闭所有当前浮层；
  2. 若正在播放激励视频，等视频关闭后再弹出 K1，本次视频奖励作废；
  3. 尝试静默生成并上传最后一张 `CTVS v1` 参观快照并调用 `city.registerVisit`（不阻塞 K1 展示，失败忽略不重试）；
  4. 展示 K1 城市结束整屏，不自动重试原请求。

### 1.4 动效与交互细节

- 浮层打开/关闭统一 150 ms 缓动；长按破坏性确认按钮（K2 结束、J1 删历史城、J3 注销）统一约 1,000 ms 线性进度条填充（复用 `hold-button.ts`），未满松手回零，不触发操作。
- 按钮等待与失败遵循 S4：点下变转圈防连点，10 秒超时按失败处理，失败时轻微抖动回原样并显示断线或原因图标。
- J2 设置开关即时落本地存储并立即生效：
  - 声音：`musicEnabled`、`ambientEnabled`、`sfxEnabled`（震动跟随 `sfxEnabled`）；
  - 画质：`graphicsQuality: 'smooth' | 'standard'`（中端机默认 `'smooth'`：帧率上限 30、渲染分辨率降一档、街道档以外不画车和粒子）。

### 1.5 J4 帮助页 12 个系统完整图解内容

每页严格遵循 `J4.jpg` 规范：**一张程序化矢量示意图 + 三步（编号 + 图标 + 一句话，不写具体数值）+ 底部相关页跳转签**。

| 页码 ID | 标题 | 对应 `?` 入口映射（C5 / 建造托盘） | 矢量示意图要点 | 三步文字（不讲数值） | 相关页跳转 |
| --- | --- | --- | --- | --- | --- |
| `roads` | 道路与路口 | 两车道、四车道、环岛/红绿灯、清森林 | 平地/坡道/跨河桥与红绿灯/环岛路口 | ① 选道路沿八个方向拖出路网，过坡过河自动造坡道和桥 ② 路网交汇自动成路口，点路口可切换红绿灯或环岛 ③ 选更高等级直接画在旧路上即可原地升级 | `zones`、`highways`、`transit` |
| `zones` | 分区与建筑 | 住宅/商业/工业/农业分区（低/中/高密）、公园 | 贴路四色分区块、成长中的楼与星级标志 | ① 选分区和密度上限，沿路拖出矩形即可划区 ② 贴路且有水电时楼会自动长出来，星级随人才和市场提升 ③ 重刷更高密度补差价升级，换分区或盖设施会自动征收旧楼 | `roads`、`utilities`、`economy` |
| `services` | 公共服务 | 派出所、消防站、医院、小学、中学、垃圾处理 | 覆盖圆圈照亮住宅与垃圾用地容量环 | ① 公共服务要贴路建造，圆圈覆盖到的住宅才会获得加分 ② 小学和中学依次培养人才，垃圾用地按面积处理全城垃圾 ③ 点设施可分项调预算，刚解锁的服务有短暂缓冲期 | `zones`、`utilities`、`rewards` |
| `utilities` | 水电燃气 | 水厂、地下水厂、火电/风电/太阳能、燃气厂 | 沿路管网把水厂电厂连通一片住宅与电厂三级图示 | ① 水厂建在水边，无水区建地下水厂；风电建在丘陵或海边 ② 管线沿相连的路网自动送达，互不连通的片区要各建厂 ③ 选更高级或更干净的厂直接盖在原厂上即可原地换建 | `roads`、`zones`、`services` |
| `transit` | 公交与地铁 | 公交线、地铁线、地铁站 | 地面公交站点连线与地下彩色地铁换乘站 | ① 选公交依次点路面放站，点回首站成环线，不走高速和匝道 ② 地铁在地下穿楼过河不堵车，两条线交汇的站自动成换乘站 ③ 合理设站可分流车流，减轻道路拥堵并缩短通勤 | `roads`、`rail`、`highways` |
| `rail` | 铁路与货运站 | 铁路线、货运站、客运站 | 货运站、笔直铁路线延伸至边界接口与邻居区域（同 `J4.jpg`） | ① 解锁后拖出八方向铁路，跨过普通路自动做平交道口 ② 在笔直铁轨旁放货运站装货，放客运站接邻居火车客人 ③ 把铁路修到边界接上邻居，城里的货就能卖到别的城市 | `borders`、`highways`、`waterway` |
| `highways` | 高速公路与匝道 | 高速公路（地面/高架）、立交、匝道 | 高速干线、普通路自动吸附发光匝道与高速立交 | ① 高速可修地面或高架，普通路拉到高速边松手自动出匝道 ② 两条高速相交自动套用立交模板，左右滑可切换样式 ③ 高速不和普通路平交，修到边界可连通邻居和跨地区口岸 | `roads`、`borders`、`rail` |
| `waterway` | 内河码头与水运 | 内河码头 | 穿城通航河流上的码头与顺河驶向地区出口的货船 | ① 把内河码头建在能通航的河岸平地并贴着路 ② 货船沿天然河网自动连通本地区城市并能直出地区 ③ 即使邻居没接陆路，水运也是谁也挡不住的保底通道 | `rail`、`air_port`、`borders` |
| `air_port` | 机场与国际港 | 国内机场、国际机场、国际港 | 跑道飞机起降与海岸国际港集装箱船驶向海外 | ① 国内机场把高价值货物、办公服务和远途游客接往外地区 ② 把国际机场直接盖在国内机场上原地升级，开通海外市场 ③ 沿海城市满级后建国际港，享受更低折扣把货销往海外 | `waterway`、`economy`、`rewards` |
| `borders` | 边界接口与线头 | 边界接口、跨地区口岸 | 边界线头金色光环、连接主路网淡金描边与跨区口岸小旗 | ① 只有高速和铁路能修到边界，且必须连到城里主路网 ② 邻居线头对着你时点“去接上”，在期限内接通才不会结束城市 ③ 两边接好的口岸能出地区，过境货物还会为你带来过路费 | `rail`、`highways`、`waterway` |
| `economy` | 城市经济与税收 | 税率、资金、过路费、破产保护 | 收支分段条、税率三档拨钮与橙色红线虚线 | ① 税收每小时自动入账，维护费按小时扣减，点资金可看来源 ② 造好市政厅后可分四类调税率，高税会压低满意度和生长 ③ 资金跌破红线进入破产保护，可通过调支或看视频快速补钱 | `zones`、`services`、`rewards` |
| `rewards` | 奖励建筑与等级 | 奖励建筑、市政厅、城市等级与开新城 | 经验环发光、奖杯地标建筑与满级开新城图示 | ① 人口和入账持续涨经验，经验满后点发光徽章触发升级仪式 ② 每种奖励建筑可建一座，能提升满意度、环境、吸引游客或提效 ③ 满级后可继续经营，也能随时结束这座城带着城名开新城 | `economy`、`services`、`zones` |

## 2. 业务规则

### 2.1 四种城市结束与 6 步接力清理

四种结束路径统一调用原子进入 `ending`（`status = 'ending'`、`sync_seq = sync_seq + 1`、`end_reason`、`ended_at`、`end_step = 1`、冻结当前 `population`、`running_port = null`），并确保入队 `job_queue` 的 `city_end` 任务：

| 步号 `end_step` | 执行内容 | 幂等与可重入保障 |
| --- | --- | --- |
| 1 | `city.status = 'ending'`、`sync_seq + 1`、写 `end_reason`/`ended_at`/`population`、清 `last_batch_result` 未完标记 | 条件更新 `status === 'active'`，旧同步后续事务读到新 `sync_seq` 或非 `active` 立即停手 |
| 2 | `city_summary.ended = true` | 地区结算跳过；同步按 `!ended` 条件不再覆盖 |
| 3 | 逐份清理本城关联与四邻 `border_pair`：清本侧字段与 `city_a/b`、取消对方正在接本城的工程并写 `cancelled_construction`（全额退款）、清对方期限并重排对方排队接口、保留邻居修到边界的高速/铁路线头、清邻居匝道/货运站残余并给活跃邻居发 `neighbor_ended` 站内信（幂等 `_id`）、分离本城旧线头信归属 | 按 `version` 条件更新重试，已完成项跳过 |
| 4 | 释放 `slot`（`city_id = null, free = true`）、清 `player.city_id = null`、`region.city_count - 1`（满员地区回 `open`） | 仅当 `slot.city_id === city.id` / `player.city_id === city.id` 时释放，防误释新入住城 |
| 5 | 删除云存储 `save_file` 与 `verified_file`（**保留 `visit_file`**），并将 `city.save_file = null, city.verified_file = null` | 删除容忍不存在错误 |
| 6 | `city.status = 'history'` | 归档完成，进入历史城市列表 |

- **主动结束（`end_city`）快速通道**：`ad.complete` / `ad.freeClaim`（含 `freeGrantEnabled = false` 放行，不限次）在事务内原子完成第 1 步并入队 `city_end` 后，当次请求在剩余预算内立即尝试跑完第 2–6 步；若超预算或遇并发冲突则留给 `tick` 按 `end_step` 接力。玩家随后立刻点“开新城”调 `slot.preview` 时，若 `player.city_id` 仍指向 `ending` 城市，先顺带推进一次 `city_end`；仍未释放完则返回 `WORLD_PREPARING` 让客户端自动重试。
- **开新城规则**：只保留玩家昵称、头像、好友与 `levels_rewarded`；取名输入框（A2）默认预填最近一座历史城市的 `name`（若其 `name_status === 'violated'` 则不预填违规旧名，留空让玩家重起）；位置分配走标准顺序（换位置时不按地形加权）；两台设备同时调用 `city.create` 时只成功一次，另一台返回 `alreadyCreated: true` 进入同一座新城市。

### 2.2 改城市名、改昵称与违规改名

- **城市名（`city.rename`）**：
  - 校验：裁剪首尾空白，非空、无 ASCII 控制字符、不超过 12 字素（表情按 1 字算，复用 `validateCityName`）。
  - 内容安全：调用 `identity.checkText`；不通过返回 `NAME_REJECTED`（输入框描红）；服务不可用时拒绝本次改名并返回 `INTERNAL`（已有名字不覆盖成默认名；违规态改名遇到审核不可用也提示稍后重试，保持默认名显示）。
  - 费用与 30 天边界（以服务端时间 `serverNow` 为准，`30 * 86,400,000 ms`）：
    - `city.name_status === 'violated'`：**免费**，改好后 `name_status = 'approved'`，**不修改 `name_changed_at`**（不占 30 天冷却）。
    - `city.name_changed_at === null`（开局取名后首次改名）：**免费**，改好后写 `name_changed_at = serverNow`。
    - `serverNow - city.name_changed_at >= 30 天`：**免费**，改好后写 `name_changed_at = serverNow`。
    - `serverNow - city.name_changed_at < 30 天`：收费 `BALANCE_CONFIG_V1.money.renameCityFee`（`500,000` 分 = ¥5,000）；服务端单事务校验 `city.money >= fee`（不足返回 `BAD_REQUEST`），直接扣减 `city.money -= fee` 及已登记的 `city.save_money -= fee`（非空时），写 `name`、`name_status = 'approved'`、`name_changed_at = serverNow` 并同步更新 `city_snapshot.name`。
- **玩家昵称与头像（`account.updateProfile`）**：
  - 昵称：同样校验 12 字素与内容安全，始终免费；审核通过更新 `player.nickname` 与 `player.name_status = 'approved'`；审核不通过返回 `NAME_REJECTED`。
  - 头像：`avatarId` 须为 `1..12` 整数；更新 `player.avatar_id` 并在存在在用城时同步更新 `city_snapshot.avatar_id`。
- **违规默认名规则**：
  - 城市名 `name_status === 'violated'` 时，客户端与接口展示默认名 `<头像动物名>的城市`（取 `SYSTEM_AVATARS` 中对应 `avatarId` 的中文动物名，如 `考拉的城市`）。
  - 玩家昵称 `name_status === 'violated'` 时，展示默认昵称 `<头像动物名>市长`（或头像动物名），同样弹出不可关闭的免费 S2 改昵称卡片。

### 2.3 账号注销与数据保留（REQ-024）

- **立即注销触发（`account.delete`）**：
  1. 单事务原子将 `player.status = 'deleting'`，删除 `player_openid` 映射；若 `player.city_id` 非空，同事务或紧接着置该城进入 `ending`（`end_reason = 'player_ended'`）。
  2. 入队 `account_delete` 分段任务（`key = player.id`）。
  3. 当次请求内在有界预算内执行首批清理（优先完成在用城结束与敏感记录删除），剩余由 `tick` 按阶段游标续跑完：
     - 阶段 `city_end`：完成在用城 6 步结束；
     - 阶段 `cities`：删除全部历史城市的 `city`、`city_summary`、`city_snapshot`、`city_inbox`、`credit_counter`、`credit`、`offline_claim`、`reward` 及云存储 `visit_file`/`save_file`/`verified_file`；
     - 阶段 `social_and_logs`：删除 `mail`、两边 `friendship`、`invitation`、释放其 `slot` 留位并删除 `slot_offer`、`wx_notify_quota`、`sync_audit`、兜底确保 `player_openid` 已删；
     - 阶段 `anonymize`：将 `ad_grant` 与 `free_grant` 中 `player_id === oldPlayerId` 的记录匿名化（`player_id = ''`）；
     - 阶段 `delete_player`：删除 `player` 文档。
- **每日维护（`daily_maintenance`，每天北京时间 04:00 起按日期幂等建任务，游标接力）**：
  - `inactive_cities`：扫描 `status === 'active'`、`city_id != null` 且 `last_online_at <= nowMs - 30 天` 的玩家，置城进入 `ending`（`end_reason = 'inactive'`）并入队 `city_end`；
  - `expired_history`：扫描 `status === 'active'` 且 `last_online_at <= nowMs - 180 天` 的玩家，永久删除其所有历史城市及参观快照；
  - `expired_records`：清理已读且已解决（或已过 `expires_at`）超过 30 天的 `mail`（待处理和未领取不删）、已过期的 `slot_offer` 与 `slot` 留位、已计入且创建超过 7 天的 `credit`；
  - `foreign_market` 与 `cleanup`：既有外国市场需求上限更新与超过 3 天的 `region_result` 清理；
  - `reconcile`：对账 `city ↔ slot` 互相指向、`player.city_id` 指向在用城、`border_pair` 城市字段与 `slot` 一致，不一致以 `slot` 为准修正。

## 3. 数据与接口

### 3.1 协议 v14（兼容 v13）

| 动作 / 位置 | 请求主要字段 | 响应主要字段 |
| --- | --- | --- |
| `city.list` | （仅信封） | `serverTime`、`activeCity: MyCitySummary \| null`、`historyCities: HistoryCitySummary[]` |
| `city.rename` | `cityId`、`name` | `serverTime`、`cityId`、`name`、`nameStatus`、`nameChangedAt`、`feeCharged`、`money` |
| `city.deleteHistory` | `cityId` | `serverTime`、`cityId`、`deleted: true` |
| `city.registerVisit` | `cityId`、`visitFile`、`syncSeq` | `serverTime`、`cityId`、`visitFile`、`updated: boolean` |
| `account.updateProfile` | `nickname?`、`avatarId?`（至少提供一项） | `serverTime`、`nickname`、`nameStatus`、`avatarId` |
| `account.delete` | `confirm: true` | `serverTime`、`deleted: true` |
| `enter` 响应扩展 | — | 新增可选 `playerNameStatus`、`playerCityCount`；`endedCity` 增加可选 `level`、`population`、`regionName`、`climate`、`visitFile`、`terrainFileId`、`terrainCacheKey`、`terrainVersion`；`city` 增加可选 `nameChangedAt`、`visitFile`、`population` |
| `city.sync` 响应扩展 | — | 新增可选 `cityName`、`cityNameStatus`、`playerNickname`、`playerNameStatus` |

错误码规则：
- `city.rename`：空名/超长/控制字符 → `BAD_REQUEST`；内容安全拒审 → `NAME_REJECTED`；非本人城市 → `NOT_FOUND`；城市已结束 → `CITY_ENDED`；30 天内余额不足 → `BAD_REQUEST`。
- `city.deleteHistory`：非本人城市 → `NOT_FOUND`；城市为 `active` 或 `ending` → `BAD_REQUEST`；已删除重复调用 → 幂等返回 `{ deleted: true }`（若完全查不到且未属于他人返回 `NOT_FOUND`）。
- `city.registerVisit`：非本人城市 → `NOT_FOUND`；非法路径前缀（须以 `visit/<cityId>/` 开头） → `BAD_REQUEST`。
- `account.updateProfile`：两者皆缺或非法头像 ID → `BAD_REQUEST`；昵称过审失败 → `NAME_REJECTED`。
- `account.delete`：未传 `confirm: true` → `BAD_REQUEST`；已处于 `deleting` 重复调用 → 幂等返回 `{ deleted: true }`。

### 3.2 `CTVS v1` 参观快照格式（`libs/sim`）

- 文件路径：`visit/<city_id>/<sync_seq>.bin.gz`；二进制头：魔数 `CTVS`（4 B）+ 版本 `1`（u16）+ 网格宽/高（256×256）+ 元数据（`level`、`population`、`satisfactionTier`、`simTime`、`climate`）。
- 数据段：
  1. 分区与清森林 RLE（复用 `codec-sections` 的紧凑段编解码）；
  2. 楼宇外观列式数组（`anchorX`、`anchorY`、`w`、`h`、`type`、`category`、`variant`、`styleSeed`、`stars`、`density`、`residentsOrJobs`）；
  3. 农田外观数组；
  4. 道路/高架/路口/铁路干线数组；
  5. 设施/枢纽/奖励建筑/地铁站/公园/垃圾用地外观数组。
- **隐私与防作弊边界**：严禁写入资金、税率、账本、岗位分配表、模拟队列、任何自由文字（城名/昵称由数据库返回）。满城压缩目标 ≤ 100 KB。
- **上传时机**：客户端每满 1 个游戏日（有变化时）、切后台（有变化时）及收到 `CITY_ENDED` 时异步编码上传，再调用 `city.registerVisit` 登记。

### 3.3 客户端本地设置存储

键名 `city_link_settings_v1`（存本地 Storage，不随云存档同步）：

```ts
interface ClientSettings {
  musicEnabled: boolean;      // 默认 true
  ambientEnabled: boolean;    // 默认 true
  sfxEnabled: boolean;        // 默认 true（震动共用）
  graphicsQuality: 'smooth' | 'standard'; // 中端机默认 'smooth'
}
```

## 4. 并发与错误

| 场景 | 处理 |
| --- | --- |
| 两台设备同时点“开新城” | `city.create` 事务对 `player.city_id === null` 与 `slot.city_id === null` 条件写入，只成功一台，另一台直接进入同一座新城（`alreadyCreated: true`） |
| 两台设备同时改城市名 | `city.rename` 单事务以 `name_changed_at` 与 `money` 为条件执行，避免 30 天边界免单竞争或重复扣费 |
| 改名或删历史城时断网 | 按钮置灰带断线图标；已发出请求断网按 S4 失败抖动回原样，不改本地状态 |
| K2 结束城市期间另一台设备也在同步 | `city_end` 第 1 步原子 `sync_seq + 1` 并置 `ending`，旧设备同步立即收到 `CITY_ENDED` 并切 K1 |
| 注销中途函数超时或崩溃 | `player_openid` 已在触发事务中删除，重进立即建新玩家；旧 `playerId` 的 `account_delete` 任务由 `tick` 按游标接力删完，不留孤儿数据 |
| 历史城市无 `visit_file`（早期或未曾上传快照的城） | J1 缩略图、K1 全景与 I3b 自动降级仅用地形文件渲染灰色地图，不报错、不白屏 |
| 历史城市已被另一台设备删除 | 刷新列表移除该卡片；若在 I3b 中返回 J1 时重新拉取列表 |

## 5. 测试口径

- **协议库（`libs/protocol`）**：v14 兼容窗口 `[13, 14]`、`NameStatus` 含 `violated`、6 个新动作与扩展响应 Schema 校验及边界拒绝。
- **规则库（`libs/sim`）**：`CTVS v1` 编码/解码往返一致（含空城、常规城、满城体积断言）、不包含敏感字段、非法魔数/版本报错；跨引擎金标准保持稳定。
- **服务端（`apps/server`）**：
  - 四种结束原因（`inactive` 30 天、`border_deadline`、`bankrupt`、`player_ended`）全链路清理验证：位置回空白、线路断开、邻居线头保留、邻居接线工程取消退款、邻居收信、删存档与已核数据、保留参观快照与历史城市；
  - 两台设备同时开新城只成功一次；
  - 城市改名首次免费、29 天 23 时收费直扣（含同步扣 `save_money` 与余额不足拒绝）、满 30 天免费、违规强制改名免费且不占 30 天间隔、审核拒绝返回 `NAME_REJECTED`；
  - 账号改昵称/选头像、注销后立即重进是全新玩家、后台 `account_delete` 任务删全量数据并匿名化 `ad_grant`/`free_grant`；
  - `daily_maintenance` 30 天停城、180 天清历史城、过期记录清理与对账修正；
  - 内存与云开发双适配器共享契约测试全过。
- **客户端（`apps/client`）**：
  - K1、K2、J1、I3b、J2、J2 重看引导、J3、J4（12 页与 C5/建造托盘 `?` 直达）、S2 状态流转与交互测试；
  - 视觉快照回归：新增 K1、K2、J1、J2、J3、J4、S2、I3b 场景基准图并逐张对照 `.docs/design/ui-screens/` 同名效果图。

Last changed: #39 (2026-12-30)
