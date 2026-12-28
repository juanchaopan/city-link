# 地区结算和货运设计（#36）

本设计落实 Issue #36，覆盖 REQ-014（货运和售出率）、REQ-015（穿城和过路费）、REQ-016（机场）、REQ-036（内河码头和水运）、REQ-038（国际港和外国市场）及地区结算阶段的外地客人计算（REQ-042），承接 `ADR-0006`、`ADR-0009`、`ADR-0022` 与 `ADR-0023`。上游规则见 `game-design.md` 第 5、9、10 节，`data-model.md` 第 7、9、10、14 节，`catalog.md` 第 5、8 节，`server-impl.md` 第 5、7 节，`sim-impl.md` 第 5、8 节，`ui-map.md` 第 5、6、7、8、9 节；数值见 `balance-config.md` 第 1.3、1.5、4.3、5.1–5.3、6.1、7.1 节。

不在本 Issue 里：

- 激励视频真实拉取、翻倍与补钱发奖（#37；建造码头/机场/港缺钱时保留既有看视频补钱入口占位）。
- 离线收益卡片 B2 与完整离线补算流程（#38；本 Issue 在 `CTSV v7` 持久化的最近 3 次售出率平滑窗口直接供 #38 离线沿用）。
- 地区地图整屏 I1、全国整屏 I2、好友系统与参观模式 I3（#40；本 Issue 在 `region_result.links` 产出接好的接口对和水运连通城市对，供 #40 地区视图直接画线）。
- 正式美术贴图与建筑/枢纽终稿外观（#42；本 Issue 沿用 2.5D 程序化渲染与已定稿界面框架）。
- 机器人规划器自动建码头/机场/国际港与数值压测（#44）。

---

## 1. 画面、流转与动效

### 1.1 沿用的既有定稿效果图

沿用 `.docs/design/ui-screens/` 中已确认的 6 组效果图，不重画新界面：

| 编号 | 页面 | 本 Issue 落实内容 |
| --- | --- | --- |
| D1 / D15 | 建造托盘“港口机场”与特殊地形落点 | 激活建造托盘“港口机场”分类中的 4 张卡片：内河码头（2 级）、国内机场（8 级）、国际机场（9 级）、国际港（10 级，仅沿海城市展示）；进入放置模式时仅满足地形与贴路条件的格子发亮（内河码头仅通航河边、国际港仅海边）；9 级国际机场放到既有 8 级国内机场相交平地上显示补差价 ¥300,000 与多出格征收红边；首次确认建造内河码头后按 #35 统一入口触发一次微信订阅授权（B5） |
| E10 | 点码头、机场、国际港气泡 | 显示设施名、每天进出货量小柱状图（出、进两根，单位：货/天）、每天收的过路费“过路 +¥N/天”小签（无过路费时不突出或显示 0）；无操作按钮；地图上同步高亮经过该设施的货运线路（水运沿河、航空指向上空出口） |
| E2 | 点工业或办公气泡 | 接入真实分档平滑售出率驱动实心星与空心星；空心星旁灰色虚线圈按“码头 → 铁路 → 飞机”显示第一种未造且对当前星级有用的通道图标（点图标直接打开建造托盘对应卡片）；通道齐备仍空心时显示邻居头像（点头像打开 F7 货运视图）；底部一行显示真实“只卖本市”或“销往〈地区名/海外国名〉” |
| G5 | 点两边都接好的边界接口气泡 | 接入本次地区结算下发的真实 `byPort` 数据，显示每天经过货量与“过路 +¥N/天”小签 |
| F7 | 视图：货运（2 级解锁） | 从视图托盘 F0 或 E2 邻居头像进入；顶部返回与视图名，第二行分项为“全部、公路、铁路、水运、航空”（未解锁交通方式分项置灰带锁，点击提示对应解锁等级）；地图画货从工业/农田/办公流向出口的流动箭头（货量越大箭头越粗，公路橙、铁路紫青、水运蓝、航空金），出口旁画对应图标与去向简签；有他人过境货或代出口货的接口与设施上挂“过路 +¥N/天”小签；四边中点外侧显示邻居名 |
| C2b | 钱从哪来：过路费 | 从 C1 钱的小卡点收入条里的“过路费”进入；镜头拉到全城档，地图上实际收到过路费的边界接口、河流出口与码头/机场/国际港亮金色深浅并挂“过路 +¥N/天”小签；点接口弹出 G5 气泡，左上返回回 C1 |

### 1.2 通用规则、通知与权限

- **通用规则**：严格沿用 `ui-map.md` 第 1 节数字/金额/时间格式、44 px 最小点击区、浮层单开与返回层叠规则。
- **通知**：沿用既有 `B5`（首次建造内河码头触发一次订阅授权，与首次造货运站共用既有按 `playerId` 隔离的一次性标记）与 `H2`（工期超过 10 分钟的国内机场、国际机场、国际港完工时生成既有的本地/站内完工通知），不新增新的通知渠道或邮件类型。
- **权限**：玩家仅能建造/查看自己城市的枢纽与本城结算摘要；`region_result`、`national_demand`、`foreign_market` 仅由服务端 `tick`、`city.sync` 与 `daily_maintenance` 读写，客户端无任何直写入口。

### 1.3 动效与关键帧

| 动效 | 怎么动 | 时长 | 视觉截图关键帧 |
| --- | --- | ---: | --- |
| F7 货运流动箭头 | 沿货流折线由起点向出口平滑循环移动箭头脉冲 | `2,000 ms` 循环 | 视觉回归测试定格在稳态相位（`50%`） |
| E10 / E2 / G5 气泡开关 | 沿用既有羊皮纸气泡 150 ms 淡入缩放 | `150 ms` | 定格展开终态 |
| E10 货运线路高亮 | 选中码头/机场/国际港时在地图上高亮经过它的货流线 | 静态高亮 | 定格选中终态 |

---

## 2. 枢纽设施建造、校验与升级规则（`libs/sim`、`apps/client`、`apps/server`）

全部规格源自 `BALANCE_CONFIG_V1`（`balance-config.md` 第 1.3、4.3、7.1 节），两端共用同一套纯整数校验函数：

| 设施 | 规范 `subtype` | 解锁等级 | 占地 | 造价（分） | 日维护费（分/GD） | 工期（秒） | 单城上限 | 地形与贴边硬条件 |
| --- | --- | ---: | :---: | ---: | ---: | ---: | :---: | --- |
| 内河码头 | `riverPort` | 2 | `3×2` | `1,200,000` | `96,000` | `300`（5 分钟） | `1` | 占地全为同高度陆地平地 + 至少 1 格与在用道路共边 + 矩形外围正交邻接至少 1 格 `navigable = true` 的通航河格 |
| 国内机场 | `domesticAirport` | 8 | `8×6` | `18,000,000` | `2,400,000` | `7,200`（2 小时） | 与国际机场合计 `1` | 占地全为同高度陆地平地 + 至少 1 格与在用道路共边 |
| 国际机场 | `internationalAirport` | 9 | `10×8` | `48,000,000`（覆盖升级补差价 `30,000,000`） | `6,000,000` | `14,400`（4 小时） | 与国内机场合计 `1` | 占地全为同高度陆地平地 + 至少 1 格与在用道路共边；允许新造或覆盖既有国内机场升级 |
| 国际港 | `internationalPort` | 10 | `4×4` | `55,000,000` | `7,200,000` | `14,400`（4 小时） | `1`（仅沿海城市） | 所在 `slot.coastal === true`（内陆城托盘隐藏且服务端拒绝）+ 占地全为同高度陆地平地 + 至少 1 格与在用道路共边 + 矩形外围正交邻接至少 1 格海面格（`TERRAIN_SURFACE.SEA`） |

### 2.1 字段校验、覆盖升级与特殊说明

- **数量上限**：内河码头、机场（国内/国际合计）、国际港每城各限 **1 座**（在用或施工中均计入上限；已进入拆除倒数或拆除后可重造；铁路货运站与铁路客运站维持不限数量）。
- **国内机场原地升级国际机场（REQ-016 AC 2）**：
  - 9 级玩家选中“国际机场”工具，将 `10×8` 虚影落点放到与既有在用 `8×6` 国内机场矩形相交的同高平地上时，自动判定为原地覆盖升级（复用既有 `facility-actions` 的设施升级通道，不触发“已有 1 座机场”冲突）；
  - 造价按差价收取：`48,000,000 - 18,000,000 = 30,000,000` 分（¥300,000），若扩大的格子上有森林或旧楼，额外叠加清森林费与征收搬空（完工时间取 `max(14_400 秒, 搬空 120 秒)`）；
  - 升级施工期间原国内机场状态为 `upgrading`，按既有规则继续照常提供国内航空出口与远途游客能力，直至升级完工切换为国际机场；10 秒内撤销或施工中取消按既有设施回滚机制恢复原国内机场并退款。
- **机场环境噪音**：国内机场与国际机场接入既有环境场噪音源（由 `city-utilities-env.ts` 按配置半径与衰减计算，受植物园 `-30%` 噪音减免）。
- **内河码头与国际港选址提示**：进入放置模式时仅满足平地 + 贴路 + 邻接通航河/海面的合法锚点格发亮；落点不合法时虚影变灰并提示对应原因（“须邻接通航河”“须建在海边”“须贴近道路”“每城限 1 座”“需要 LvN”）。

---

## 3. 共用货运结算与选路规则（`libs/sim`，纯整数确定性）

所有计算全部放在 `libs/sim`，严格纯整数与万分比定点数（`BPS_SCALE = 10_000`），禁用浮点函数、`Math.random` 与 `Date`，并纳入跨引擎金标准校验（Node + Chromium + WebKit SHA-256 一致）。

### 3.1 穿城路网基础代价与拥堵系数

- **同一张网硬约束（REQ-015 AC 1）**：
  - 公路网与铁路网严格隔离，过境货严禁在中间城市换车（铁路进、公路出不算连通）。
  - 服务端在生成 `city_summary.through_routes` 时，基于本城 `CTVF` 的已核路网图（仅含在用/非 `demolishing` 路段）与铁路图，对本城所有 `matched === true` 的同种接口对 `(portA, portB)` 跑纯整数最短路：
    - **公路穿城**：仅允许在已核路网上经高速、匝道、立交与普通地面道路从接口 A 走到接口 B；基础时间按每格通行代价计（高速公路 100 / 格、匝道 130 / 格、四车道 180 / 格、两车道 240 / 格，使得全程高速基础代价明显低于下匝道走地面路），换算为规范化无堵基础代价 `baseCostBps`（以 256 格全高速基准 = `10_000` bps 标定，上限 `40_000` bps）。
    - **铁路穿城**：仅允许在已核铁路网上经连续铁轨从铁路接口 A 走到铁路接口 B（经过未相连的两条独立铁路网不连通）；连通时固定无堵基础代价 `baseCostBps = 10_000`（铁路不拥堵，拥堵系数恒为 `10_000` bps）。
  - **穿城拥堵系数（`sim-impl.md` 第 5 节）**：
    - 客户端每天交通分配结束后，对本城每对已接好同种公路接口，按前一天交通通行时间（含路口延误）与同一路径无堵时间之比计算 `factorMilli = clamp(floor(actualTime * 1000 / freeFlowTime), 1000, 5000)`，随 `city.sync` 的 `summaryReport.throughRouteCongestion` 上报；
    - 服务端将上报的 `factorMilli` 夹紧在 `[1000, 5000]`（即 `1.0×` 到 `5.0×`），缺省按 `1000`（不堵）处理；最终公路穿城通行代价 = `floor(baseCostBps * factorMilli / 1000)`。
  - **本城出货到各接口/出口节点连通性**：同步生成 `city_summary` 时同时记录本城主路网/货运站是否可达每个已接好边界接口与已运营枢纽（用于区分“本城能发出的铁路接口”和“仅纯穿城的走廊”）。

### 3.2 地区内与跨地区选路代价模型（纯成本自动降级）

不禁止任何商品走高速公路；偏好运输按 `catalog.md` 第 5 节仅影响客户端画面表现。选路严格按**方式准入硬约束 + 综合代价最低单一路径**：

- **单跳通行与过路费代价（bps）**：
  - 公路穿过中间城 `m`：`hopCost = floor(throughCostBps(m) * logisticsFactor(m) / 10_000) + 800`（公路过路费率 `800 bps` = 8%）；
  - 铁路穿过中间城 `m`：`hopCost = floor(10_000 * logisticsFactor(m) / 10_000) + 600`（铁路过路费率 `600 bps` = 6%，不堵）；
  - 水运沿全国河网 `river_network.slot_entries` 穿过中间位置 `s`：
    - 若 `s` 属于**本地区**且有非 `ended` 城市 `m`：`hopCost = floor(10_000 * logisticsFactor(m) / 10_000) + 500`（水运过路费率 `500 bps` = 5%，中间城无需造码头）；
    - 若 `s` 为**空白位置**或属于**别的地区**（PR #48 / ADR-0009 决议）：`hopCost = 2_000`（仅微弱跳数惩罚，不读其 `city_summary`、不收过路费）；
  - 卖家城自身有**物流园**（`logistics_park`）时，本城始发段代价同样乘 `7,500 / 10_000`（`-25%`）；途经城有物流园时 `logisticsFactor(m) = 7_500`，否则 `10_000`。
  - 借用他人城市出口节点（口岸、码头、机场、国际港）出地区/出国时，出口节点本身附加出口节点过路费代价 `+600` bps（除 `officeService` 不计货车过路费外，出口节点所属城市收取 `600 bps` 过路费）。
- **运输方式与出口节点售出折扣代价（bps，同时计入售出率折扣）**：
  - 铁路 / 高速（含陆路口岸）：折扣 `0` bps（售出率保留 `100%`）；
  - 国际港出口：折扣 `1,000` bps（售出率保留 `90%`）；
  - 国内机场 / 国际机场出口：折扣 `2,000` bps（售出率保留 `80%`）；
  - 内河水运（地区内水运或经内河码头出地区）：折扣 `3,500` bps（售出率保留 `65%`）。
- **整条路线总代价与确定性破平局**：
  - `totalCost = sum(hopCosts) + modeOrExitDiscountBps`。
  - 自然产生 `铁路 (0% 折扣 + 6% 费率不堵) < 高速 (0% 折扣 + 8% 费率 + 拥堵) < 国际港 (10%) < 机场 (20%) < 水运 (35%)` 的自动降级顺序。
  - 代价完全相同时，固定按方式优先级 `rail < highway < internationalPort < internationalAirport < domesticAirport < waterway`、再按目标/途经 `cityId` 字典序破平局。

### 3.3 方式与商品准入硬约束

| 市场档 / 通道 | 允许的星级 | 允许的商品类别 | 备注 |
| --- | --- | --- | --- |
| 本地区 · 公路 / 铁路 | 2★–4★ | 全部 7 类 | 两端均须经两边 `matched` 接口连通（穿城同一张网） |
| 本地区 · 水运 | 2★–4★ | 全部 7 类 | 卖家与买家均须有在用 `riverPort`；沿 `river_network.slot_entries` 连通（跨他区河段照常通航，不读他区、不给过路费） |
| 全国 · 陆路口岸 | 3★–4★ | 全部 7 类 | 两边 `matched` 的跨地区 `gateway` 接口（本城或经公路/铁路可达的同区城市） |
| 全国 · 内河码头 | 3★–4★ | 全部 7 类 | 本城或经公路/铁路/水运可达的同区在用 `riverPort`（出地区时水运过路费只在地区内收） |
| 全国 · 国内机场 | 3★–4★ | `highTech`、`consumerGood`、`officeService` | 8 级，不飞本地区，仅运这 3 类与远途游客 |
| 全国 · 国际机场 | 3★–4★ | 全部 7 类 | 9 级，飞全国与国外，运全部货与办公服务 |
| 外国 · 国际港 | 4★ | 全部 6 类实体货（不含 `officeService`） | 10 级海边，折扣 `10%` 优于国际机场 `20%` |
| 外国 · 国际机场 | 4★ | 全部 7 类（含 `officeService`） | 9 级，四星办公唯一海外通道，折扣 `20%` |

### 3.4 三阶分配算法（本地区 → 全国 → 外国）

对每类商品 `cat` 独立计算（全部使用 `Int64 / BigInt` 安全整数乘法或 `mulDivFloor` 防止大数溢出）：

1. **输入截断与在市场资格**：
   - 仅 `ended === false` 的城市参与；
   - `effectiveSupply[city][cat:star] = inMarket(city) ? min(export_supply, verified_supply) : 0`（离线超 8 小时即 `online_until <= nowMs` 的城市供应不参与分配，需求照常计入，过境照常允许但不收过路费）；
   - 地区内若 `inMarket` 城市数为 0，直接跳过本次地区结算，不写 `region_result`。
2. **第一阶：本地区分配（2★、3★、4★ 剩余供应）**：
   - 按“本地区内公路、铁路或水运任一方式可达”构造无向可达图并划分连通分量；
   - 对每个连通分量：
     - 汇总分量内所有在市场城市的 `cat` 2★+ 总供应 `S_comp`，与分量内所有非 `ended` 城市（含离线城）的剩余需求总和 `D_comp`；
     - 仅当卖家存在至少 1 个**异城**可达买家（`seller !== buyer`）时方可卖出，若分量内仅 1 座城则本地区分配为 0；
     - 为保证“同市场内按产量比例分，售出率一样”且城市不能把剩余供应卖回给自己：对每个存在其他城需求的分量，令 `totalSold = min(S_comp, D_comp)`（更精确地，按无自售约束对每位买家 `b` 从分量内除 `b` 外的卖家按供应比例分配 `D_b`，当任意卖家供应不超过其他城总需求时全体卖家原始售出比例严格相等；若有单一超大卖家其供应大于异城总需求，则各卖家按可售份额比例封顶并重分配余量）；
     - 每笔 `(seller, buyer, star, units)` 沿 `seller → buyer` 最低代价路径路由：
       - 若走水运，按 `65%` 计入该卖家 `tierSaleRates[cat:star].regionalMilli`，否则按 `100%` 计入；
       - 累计途经中间城的过路费（`officeService` 不计过路费）；
       - 扣减已售出的 `units`，得到本地区剩余供应 `remAfterRegional[city][cat:star]` 与本地区剩余需求 `leftoverDemand[cat]`。
3. **第二阶：全国分配（3★、4★ 剩余供应）**：
   - 从最新一份 `national_demand` 取本地区本类的全国需求份额 `natShare = national_demand.by_region[regionId].national[cat]`（仅 1 个地区开放或无历史 `national_demand` 时为 `0`）；
   - 筛出能到达至少一个合法全国出口节点的 3★+ 供应汇总 `S_nat`；
   - 每座可达卖家按 `min(1, natShare / S_nat)` 等比例分配全国销量，沿本城到最低代价全国出口节点的路线计入出口折扣（陆路口岸 `0%`、机场 `20%`、水运码头 `35%`）与途经/借用出口节点过路费；
   - 扣减已售出量，得到全国后剩余供应 `remAfterNational[city][cat:star]`，同时汇总本地区剩余能到出口节点的 3★+ 供应记入 `region_result.leftover_supply` 供次日国家汇总切份额。
4. **第三阶：外国市场分配（4★ 剩余供应）**：
   - 取本地区本类的外国市场份额 `forShare`：优先读 `national_demand.by_region[regionId].foreign[cat]`；若当前无 `national_demand` 记录或仅本地区存在 4★ 出口能力（如单地区国家），直接按 `foreign_market` 当日上限分配给本地区；
   - 筛出能到达 `internationalPort`（非办公）或 `internationalAirport`（全部）的 4★ 供应汇总 `S_for`；
   - 每座可达卖家按 `min(1, forShare / S_for)` 等比例分配海外销量，优先走最低代价出口（国际港 `10%` 折扣优先于国际机场 `20%` 折扣），计入折扣售出率与途经/借用出口节点过路费；目的地从 `foreign_market.foreign_names`（6 个虚构国名）按 `(countrySeed + regionSeq + catIdx) % 6` 确定性选取。
5. **售出率汇总与地区均值（`tier_average`）**：
   - 对每座 `inMarket` 城市（仅写 `inMarket` 城市进 `per_city`，离线城不写入 `per_city`）：
     - `tierSaleRates[cat:star]` 记 `{ regionalMilli, nationalMilli, foreignMilli }`（均为 `0..1000` 整数，已乘方式/出口折扣）；
     - 兼容 v10 扁平字段 `saleRates[cat:star]` = `min(1000, regionalMilli + nationalMilli + foreignMilli)`；
   - `region_result.tier_average[cat:star]` = 本地区所有本次参与该 `cat:star` 分配的 `inMarket` 城市分档售出率的整数平均值，供新解锁档位首次结算前使用。
6. **过路费汇总与 10% 日上限截断（REQ-015 AC 3）**：
   - 单笔货值（分）= `units * unitCargoValue[cat][star]`（`balance-config.md` 第 1.5 节；`officeService` 不产生过路费）；
   - 每座 `inMarket` 城市本游戏日原始过路费总和 `rawToll`，按 `dailyTollCap = floor(city.tax_per_game_day * 1_000 / 10_000)` 截断得 `cappedToll = min(rawToll, dailyTollCap)`；
   - `by_port` 中各接口/设施的过路费按 `cappedToll / rawToll` 同比例缩放（最大余数法保和一致），避免气泡数字之和超过实际入账额。
7. **外地客人计算（REQ-042，`balance-config.md` 第 5.3 节）**：
   - 对每座 `inMarket` 城市，统计两边接好的高速/铁路邻居数（同一邻居同时接高速与铁路只计 1 个连通邻居，最多计 4 个）、是否拥有连到邻居铁路网的有效客运站、是否拥有国内/国际机场，按配置公式算出 `visitors_short`、`visitors_long`、`shoppers` 写入 `per_city`。

### 3.5 客户端 3 次平滑窗口与缺失通道

- **3 次参与结算平滑（REQ-014 AC 9–10）**：
  - 每次 `city.sync` 收到新的 `regionResult` 且 `regionResult.gameDate > latestDeliveredGameDate` 时，将其追加进 `deliveredHistory`（仅保留最近 `3` 条，按 `gameDate` 升序）；
  - 计算任意 `cat:star` 的外部售出率（万分比 bps）：
    - 在 `deliveredHistory` 中筛选包含该 `cat:star` 的记录（最多 3 条），取各档整数均值 `avgMilli * 10`；
    - 若历史记录均不含该新解锁 `cat:star`（如刚升到 3 级解锁 2★，尚未参与过该档结算），则使用最新一次 `regionResult.tierAverage[cat:star]` 的对应档位均值；若仍无则为 0（显示空心星）；
    - 离线上线前及离线期间严格沿用 `CTSV v7` 持久化的最新平滑值，未参与分配的日子不会写入 `deliveredHistory`，不会拉低售出率。
- **城内货车与过境货车交通注入（`sim-impl.md` 第 5 节）**：
  - 每日第 0 小时构造 64×64 出行表时，按最新 `regionResult.byPort` 货量把工厂/农田出货折算为货车车次（`10 单位货 = 1 货车 = 2 小车 PCU`）从工厂大区加到对应出口设施/高速边界口大区（铁路与水运只加到货运站或码头所在大区，不沿河/铁路加车流）；
  - 按最新 `regionResult.transitFlows` 中 `mode === 'highway'` 的过境货流，把货车车次从入口高速接口大区加到出口高速接口/出口设施大区，真实影响沿途路段负荷与穿城拥堵系数。

---

## 4. 数据与接口设计（`libs/protocol` v11、`CTSV v7`、`CTVF v1`、`apps/server`）

### 4.1 协议 v11 扩展（向后兼容 v10）

`PROTOCOL_VERSION = 11`，`MIN_PROTOCOL_VERSION = 10`（沿用 ADR-0023）：

- **`regionResultSummarySchema`（`city.sync` 响应可选字段 `regionResult`）**：
  - 保留既有必填字段：`regionId`、`gameDate`、`saleRates`、`visitorsShort`、`visitorsLong`、`shoppers`。
  - 新增可选字段：
    - `tierSaleRates?: Record<string, { regionalMilli: number; nationalMilli: number; foreignMilli: number }>`（键为 `category:star`，值 `0..1000`）；
    - `tierAverage?: Record<string, { regionalMilli: number; nationalMilli: number; foreignMilli: number }>`；
    - `byPort?: RegionResultPortMetric[]`：每项 `{ portKey, kind: 'highway' | 'rail' | 'riverPort' | 'domesticAirport' | 'internationalAirport' | 'internationalPort', pairId?, facilityId?, outboundUnits, inboundUnits, transitUnits, tollAmount }`；
    - `transitFlows?: RegionResultTransitFlow[]`：每项 `{ fromPortKey, toPortKey, mode: 'highway' | 'rail' | 'waterway' | 'air', cargoUnits, tollAmount }`；
    - `mainDestinations?: Record<string, string>`（键为商品类别，值为目标地区名或虚构海外国名）。
- **字段校验**：所有数值均为非负整数，`*Milli` 夹紧在 `[0, 1000]`，数组长度与 Record 键数设显式上限（`byPort <= 32`、`transitFlows <= 64`、`tierSaleRates / tierAverage <= 64`、`mainDestinations <= 16`）。

### 4.2 持久化格式演进

- **`CTSV v7`（`libs/sim/src/save-codec.ts`）**：
  - `SAVE_SCHEMA_VERSION = 7`，兼容读取 `v1`–`v6`（旧版存档读出空历史与零下发摘要）；
  - 新增段 `20`（`SECTION_TRADE_DELIVERED`）：二进制编码 `latestDeliveredGameDate`、`deliveredHistory`（最多 3 条，每条存 `gameDate` + `tierSaleRates` 条目）、以及最新下发的 `tierAverage`、`visitorsShort`/`visitorsLong`/`shoppers`、`byPort`、`transitFlows`、`mainDestinations`。
- **`CTVF v1`（`libs/sim/src/verified-codec.ts`）**：
  - 保持 `VERIFIED_DATA_VERSION = 1` 不变，新增可选段 `16`（`SECTION_SALE_CAP_HISTORY`）：按 `gameDate` 升序最多存最近 3 份 `region_result` 的 `tierSaleRates`，每次同步刷新 `saleCaps` 时直接取这 3 份各档最大值（与本城最大需求封顶共同作为税上限输入），零额外读库。

### 4.3 服务端表结构与定时任务流程

- **`city_summary`**（扩展 `through_routes`）：
  - 每条 `through_routes` 除 `{ fromPairId, fromKind, toPairId, toKind, factorMilli }` 外，新增服务端由 `CTVF` 算出的 `baseCostBps`；新增 `connectedPortKeys`（本城主路网/货运站可达的边界接口键集合）与 `hasLogisticsPark`、`hasValidPassengerStation`、`mallCap2Plus`（供外地客人与选路纯内存使用）。
- **`region_result`**（`_id = ${region_id}_${game_date}`）：
  - 完整落库 `id`、`region_id`、`country_id`、`game_date`、`inputs`、`per_city`、`tier_average`、`links`、`leftover_demand`、`leftover_supply`、`created_at`。
- **`national_demand`**（`_id = ${country_id}_${game_date}`）：
  - 字段：`id`、`country_id`、`game_date`、`by_region`（每地区记录 `{ national: Record<cat, number>, foreign: Record<cat, number> }`）、`created_at`。
  - 汇总规则：按国家日历在第 `D` 天结束后半个游戏日（`countryGameHours >= (D + 1) * 24 + 12`），读本国所有已开放/已满地区第 `D` 天的 `region_result`（缺失或跳过的地区剩余需求按 0 计）：
    - 对每个地区 `R` 与商品 `cat`，别的地区剩余需求之和 = `sum_{R' != R} leftover_demand(R', cat)`；当全国家只有 1 个地区开放时，该值严格为 `0`；
    - 按各地区能到出口节点的 3★+ 剩余供应比例切分国家需求份额（注意不能超过别的地区之和）；外国市场份额按各地区能到海外出口节点的 4★ 剩余供应比例切分 `foreign_market` 上限。
- **`foreign_market`**（`_id = ${country_id}_${category}`）：
  - 字段：`id`、`country_id`、`category`、`demand_cap`、`cities_with_gateway`、`price_factor_airport`、`price_factor_port`、`foreign_names`、`updated_at`。
  - 每日维护任务（`daily_maintenance`，北京时间 `04:00` 起幂等入队 `daily_maintenance_<YYYYMMDD>`）统计该国家拥有在用 `internationalAirport` 或 `internationalPort` 的非 `ended` 城市数 `N`，按 `baseCap + perGatewayCityCap * N` 更新 7 类文档，并删除 `region_result` 中早于最近 3 个自然日（按 `created_at < now - 3 天`）的过期文档。
- **`tick` 执行顺序与性能预算**：
  - 严格沿用 `server-impl.md` 第 7 节并在 `TICK_BUDGET_MS`（默认 `1800 ms`）内依次运行：
    1. 接口期限处理（已有）；
    2. 地区结算（`settlement_enabled === true` 时查 `next_settle_at <= nowMs` 的地区，以条件更新推进一个 `settlement_cycle_sec` 周期作为租约；每地区单次预算内约 5 次数据库往返、`<= 0.3 s`）；
    3. 国家汇总（按国家日历检查上一游戏日结束后半个游戏日是否已汇总，幂等写 `national_demand`）；
    4. `job_queue` 分段任务（含 `daily_maintenance`）；
    5. 每小时订阅通知与每日 04:00 维护任务入队。

---

## 5. 并发冲突与错误处理矩阵

| 场景 | 触发条件 | 服务端 / 客户端处理 | 数据结果 |
| --- | --- | --- | --- |
| 两个 `tick` 同时抢同一地区结算 | 并发定时触发同时查到 `region.next_settle_at <= now` | `world.claimRegionSettlementLease` 以 `next_settle_at === expected` 条件更新推进 1 周期，抢不到直接跳过 | 同一地区同一游戏日严格只算 1 次，零重复发过路费 |
| 相同输入跳过重算 | 本地区所有非 `ended` 城市 `{ sync_seq, inMarket }` 与 `national_demand` / `foreign_market` 版本较上一份完全相同 | 直接照抄上一份 `per_city` / `tier_average` / `links` / `leftover_*` 写入当日 `region_result`，照常向在市场城加 `toll_pending` | 避免重复图论计算，过路费不漏发 |
| 结算中途失败或写库异常 | 数据库瞬断或超时 | 不写 `region_result` 提交点或中途停止，返回告警日志；客户端保留最近 3 次平滑结果 | 零半截脏数据，下个结算周期自动恢复 |
| 过路费入账重复/并发 | 同一同步批次重试或网络超时重发 | 沿用 `credit` 主键 `toll:${cityId}_${tollUpto}` 原子防重事务，仅首次写入成功时扣减 `toll_pending` | 绝不重复入账，绝不误扣 `toll_pending` |
| 离线超 8 小时城 | `online_until <= nowMs` | 供应不参与分配、不写进 `per_city`、不发过路费；需求照常计入，货照常可穿城 | 玩家回来后 3 次平滑窗口未被 0 拉低 |
| 建造枢纽输入非法 | 内陆建国际港、非通航河边建码头、未贴路、等级不足、超每城 1 座上限 | 客户端放置预览变灰并展示原因图标；服务端同步核验同样拒绝并记录审计 | 杜绝越权或非法地形设施入库 |
| 客户端断网 | 弱网或离线期间建造枢纽或等待结算 | 枢纽建造可离线进队列，售出率冻结为 `CTSV v7` 最后平滑值；联网后同步补核并拉取最新结算 | 本地游玩不中断，联网自动收敛 |

Last changed: #36 (2026-12-27)
