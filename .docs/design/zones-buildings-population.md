# 分区、楼和人设计（#31）

本设计落实 Issue #31（`feat: 分区、楼和人`），覆盖 REQ-004（分区、楼的生长和星级）、REQ-034（地形对产业和满意度的影响）与 REQ-041（教育和升学），并承接 `ADR-0015` 与 `ADR-0016`。上游规则见 `game-design.md` 第 4、6、7、9 节，`catalog.md` 第 1 到 6 节，`sim-impl.md` 第 3、4、8 节，`ui-map.md` 第 5、6、7、8 节，`data-model.md` 第 7、9、10 节与 `balance-config.md`。

> 本 Issue 不含：公共服务建筑与水电厂/燃气厂/垃圾用地/公园/奖励建筑放置工具与 E4/E7/E11/F2/F3/F5/F6 视图（`#32`）、车流分配/铁路/公交/地铁与 E5/F1/F8 视图（`#33`）、C1/C2/C4/C5 经济/等级小卡与站内信（`#34`）、地区结算与外地客人服务端下发（`#36`，本 Issue 外地客人按 0 处理，外部市场售出率读取 `regionResult.saleRates`，未接入前为 0）。本 Issue 交付四类三档分区刷与改规划征收、楼宇确定性生长与升降星/密度、人口搬进搬出/学历升学/多源最短路找工作与换岗、环境与基础满意度、本城市场与同步摘要（协议 v6 兼容 v5）、`CTSV v3` 存档、服务端五项核楼与客户端 D5/E1/E2/E6/E12/C3/F4 完整界面与 2.5D 分块楼宇渲染。

---

## 1. 画面、流转与动效

### 1.1 复用已确认效果图

直接复用 `.docs/design/ui-screens/` 既有确认效果图，不重画原型：

| 编号 | 页面 | 效果图 | 本 Issue 范围 |
| --- | --- | --- | --- |
| D5 | 划区与改规划 | `ui-screens/D5.jpg` | 住宅绿/商业蓝/工业黄/农业棕刷子；第三行低/中/高密度上限（农业无此排；中密 Lv3 锁、高密 Lv6 锁）；右侧四根实时需求条；水面过滤、坡格画淡；刷异类楼染红并展示征收栋数与人数/岗位数；✓/✕ 与 10 秒撤销 |
| E1 | 点住宅气泡 | `ui-screens/E1.jpg` | 品种名、住户收入星、满意度表情、人数、五种服务与水电燃气亮/暗图标、学历四色条、右下角“车 + 路线”按钮（预留 `#33` 钩子）；选中楼描金边 |
| E2 | 点工业/办公/商场气泡 | `ui-screens/E2.jpg` | 品种名、实心星与空心星、空心星旁灰色虚线圈缺通道图标（按“码头→铁路→飞机”取首缺项，点之打开建造托盘对应分类；都有仍空心时画邻居头像占位并预留 F7 钩子）、岗位已用/上限、工业污染图标、销往说明、右下角“车 + 路线”按钮（预留 `#33` 钩子） |
| E6 | 点农田气泡 | `ui-screens/E6.jpg` | 作物名与星级、每日产量、无按钮；整片农田描金边 |
| E12 | 点空分区格气泡 | `ui-screens/E12.jpg`（第 6 项） | 分区类别标题 + 缺失原因图标（缺路、缺水、缺电、需求条短；不缺时显示小工地图标）；同块空分区轮廓高亮 |
| C3 | 人口小卡 | `ui-screens/C3.jpg` | 总人口与近 1 小时变化、全城学历四色条、1★ 到当前等级上限每星“学历人数 vs 岗位数”并排双条、空公文包失业人数、右下“看地图 ›”跳转 F4 |
| F4 / F4a / F4b | 人口和岗位视图 | `ui-screens/F4.jpg`、`F4a.jpg`、`F4b.jpg` | 五分项：人口（住宅柱）、岗位（商工农柱）、学历（F4a 四色着色+图例）、失业（空公文包住宅高亮）、商场（F4b 商场按星着色+星标、就近有商场住宅青绿、缺失住宅橙色闪）；左下角浮人口小卡缩小版 |

注：`E3` 路段气泡已在 `#30` 交付，`E4` 公共服务建筑气泡归 `#32`。

### 1.2 交互流转与水电演示边界

- **D1 → D5（划区）**：在建造托盘「分区」类启用住宅（Lv1）、商业（Lv1）、工业（Lv1）、农业（Lv2）四张卡；选中后进入 D5 建造模式。单指拖出轴对齐矩形，自动按到最近两车道/四车道路格的切比雪夫距离裁剪至刷子深度（住宅 3、商业 3、工业 4、农业 8），自动排除水面格；坡格保留入区并在虚影中画淡提示不长楼（农业缓坡正常着色）。
- **重刷与改规划**：
  - 同类同密度格：不变，不重复计费；
  - 同类升密度格：仅收两档差价，已建楼保留原占地并在后续每日判定中逐档重建；
  - 同类降密度格：不退款（气泡标“不退款”），超出新上限的楼在后续判定中降密；
  - 换为另一类分区：按新分区全额收费，范围内旧楼染红预览栋数与受影响人数（商工农按岗位计），确认后旧楼进入 2 分钟 `vacating` 搬空，征收本身免费；
  - 落在未清除森林格上的新分区：划区确认时一次计入清森林费（¥15/格），树木保留至长楼时清除，不再二次收费；
  - 确认后 10 秒内点底部「撤销」按钮，全额退款并按原样恢复分区、楼宇与森林费用状态（含自动清理 10 秒撤销期内新长出的楼）；
  - 推土机拆除模式（D9/D9b）：点一栋楼选中“楼 + 分区”，拖出矩形批量选中区内“分区 + 楼”；确认后进入 10 秒 `demolishing` 可撤销态，10 秒后移除楼并清空对应分区格。
- **点选优先级**：沿用 `ui-map.md` 第 7 节（`工地 > 设施 > 楼 > 路口 > 路段 > 空分区格`），点击楼或空分区格弹出 E1/E2/E6/E12 气泡；点气泡外地图仅关闭气泡不误触地图。
- **主界面 B1 → C3 → F4**：点顶部人口胶囊展开 C3 人口小卡；点右下“看地图 ›”进入 F4 人口和岗位视图（也可经底栏「视图」→ F0 进入 F4）；左上角返回回到进入层。
- **`#32` 前的水电门控与演示预置**：`libs/sim` 严格执行贴路 + 连通水厂/电厂的水电供应门控（农业需水，温室需水且需电；缺路/缺水/缺电/需求短/小工地全部真实可测）。在 `#32` 造厂工具落地前，客户端内存演示/新开本地城市默认预置一座已连路的一级水厂与一级火电厂，使 `task dev` 划区可直接观察长楼与人口运转；`#32` 上线造厂工具后移除该演示预置。

### 1.3 动效与视觉捕获口径

| 动效 | 运动描述 | 时长 | 视觉快照捕获口径 |
| --- | --- | ---: | --- |
| D5 刷子虚影与征收描红 | 拖拽实时裁切贴路矩形、坡格淡化、异类楼红框与右侧四根需求条联动 | 实时 | 捕获松手后含虚影、需求条与价格/征收气泡的稳定帧（D5） |
| 楼宇施工与重建进度环 | 新楼（60s）/ 重建（60s/180s/360s）/ 搬空（120s）工地进度环 | 60–360 s | 固定时钟冻结捕获稳定态 |
| F4b 缺商场住宅橙色闪烁 | 未覆盖就近商场的住宅柔和呼吸高亮 | 1,200 ms | 固定时钟峰值帧捕获（F4b） |
| 离线升星楼闪光 | 离线升星或刚升星楼金色高亮淡出 | 600 ms | 捕获稳定态 |

---

## 2. 共用模拟规则（`libs/sim`，纯整数与定点数）

全部规则严守 `ADR-0015` 确定性禁令（零 `Math.random`/`Date`/三角/`pow`/`exp`/`log`/指数运算符），随机统一使用 32 位纯整数 PRNG（种子 `citySeed ^ buildingId ^ growthCount` 混合），遍历一律按 ID 升序。

### 2.1 分区派生层与建筑/人群列式状态

- `CitySimState` 新增派生网格（不入存档，读档从 `zonePatches` 重建）：
  - `zoneGrid: Uint8Array(65536)`、`densityGrid: Uint8Array(65536)`；
  - `envScoreGrid: Int16Array(65536)`（地形水边/森林 + 工业/养殖污染线性衰减，供选址、收入星级上限与基础满意度使用）；
  - `waterMask: Uint8Array(65536)`、`powerMask: Uint8Array(65536)`（按路网连通分量与水厂/电厂容量由近到远 BFS 分配）。
- 建筑扩展运行态（随 `CTSV v3` `SECTION_BUILDING_RUNTIME` 持久化）：
  - `doorDir: u8`（0..3）、`densitySince: u32`、`starsSince: u32`、`visualStars: u8`（1..4）、`visualStarSince: u32`、`incomeDayRing: [u16, u16, u16]`（近 3 日加权收入星×1000）、`lowPerfDays: u8`（低 4 位记连续低计税星 `<0.5★` 天数、高 4 位记商场连续低售出 `<20%` 天数）、`satisfaction: i16`（0..1000，住宅用）、`envAvg: i16`。
- 就业分配表（随 `CTSV v3` `SECTION_JOB_ASSIGNMENTS` 持久化）：
  - 行结构 `{ residentialId: u32, employerId: u32, edu: u8 (0..3), count: u16, transitRatioBps: u16, commuteMinutes: u16 }`；同一 `(residentialId, employerId, edu)` 自动合并，每栋住宅最多对应 `8` 家雇主（`maxEmployersPerResidential = 8`）。
- 建筑目录（`libs/sim/src/building-catalog.ts`）：
  - 完整编码 `catalog.md` 第 3–6 节的 22 个类别（住宅 1、商业 6：零售/餐饮/生活服务/住宿文娱/商务服务/金融科技、工业 5：矿产/建材/工业品/消费品/高科技、农业 10：粮食/蔬菜/果园/茶园/经济作物/养殖/牧场/水产/温室/林场）、各自合法星级范围（含农业科技园 3★ 标记）、品种名称列表、污染档位、气候/地形偏好与下游原料归属。

### 2.2 四根需求条与每小时长新楼

- **四根需求条**（每小时重算，输出 `0..10_000` bps 条长）：
  - 住宅：满意档为“很差”时缺格为 `0`；否则 `neededTiles = ceilDiv(totalEmptyJobs + residentialBaseDemandByLevel[lv-1], lowDensityBasePerTile.residentialResidents)`；
  - 商业：商场消费缺口（居民各收入档需求 + 外地客人消费 − 已有商场总服务量）折格，叠加办公岗位需求缺口（非办公岗位 × `officeServiceDemandPerNonOfficeJobBps` − 已有办公岗位）折格；
  - 工业：各类工业需求系数（下限 `minDemandFactorBps = 1_000`）× 富余工人 ÷ `lowDensityBasePerTile.industrialJobs`；
  - 农业：农产品需求系数 × 可划农田空平地/缓坡格数 × `agricultureDemandScaleBps / 10_000`；
  - 四类统一乘 `taxDemandMultipliersBps[taxTier] / 10_000`，条长 `barBps = floor(neededTiles * 10_000 / (neededTiles + demandBarSmoothConstantByLevel[lv-1]))`。
- **长新楼**：
  - 每小时每类最多开工 `ceilDiv(barBps * maxNewBuildingsPerCategoryPerHourByLevel[lv-1], 10_000)` 栋；
  - 仅在“同类型空分区、贴两车道/四车道、同高平地（农田允许缓坡且非水）、满足水电（住宅/商业/工业需水+电；农田需水）、非高架下方、能放下最小尺寸”的候选格中按 `siteScoreWeightsBps`（同类临近 60% + 环境分 40%，同分取小格索引）挑格；
  - 按 `catalog.md` 第 2 节纯整数打分公式挑类别（无矿格矿产为 0、无电格温室为 0），再用确定性 PRNG 按尺寸表找包含该格、一条边贴路、偏向大尺寸的最大矩形（斜路宽高可对调；多摆法取贴路最近、次取最小锚点格索引），门开在最高等级贴路边；
  - 新楼从低密度 1★ 起步，`status = 'constructing'`，60 秒完工转 `active`；落地若踩未清森林格，此时置位 `clearedForestBits`（不重复扣费）。

### 2.3 人口、升学、找工作、换岗与本城市场

- **本城市场（每小时按日量 1/24 结，汇总日量写摘要）**：
  - 供应：在岗人数 × `supplyPerWorkerDayBps[category][star-1] / 10_000`；农田 `area * 12 * (agriTechPark ? 13_500 : 10_000) / 10_000`；
  - 需求：居民各收入档消费品/农产品/3★+高科技/建材、下游工厂原料、近 3 日净建造支出折建材、非办公岗位折办公服务；外地客人本 Issue 按 0；
  - 货物匹配：本城需求按类别从低星（1★→4★）买起；矿产卖剩按 1★ 满额由系统收购；
  - 商场匹配：各收入档居民先买同星商场，溢出向低一星流，1★ 只买 1★；
  - 输出：每栋楼计税星级与最高实心星（`solidStarThresholdBps = 2_000`）；剩余供应按 `category:star` 写 `exportSupply`（办公两类合并为 `officeService:1..4`，农田十类合并为 `agriculture:1..3`），剩余需求按 7 类写 `unmetDemand`。
- **搬进搬出（每小时）**：
  - 按住宅满意度从高到低填空房（`moveInRateBySatBps`），新居民按 `newResidentEducationBps[lv-1]`（含人才中心转移）用最大余数法分配四档学历并入未分配池；
  - 满意度“很差”的住宅按 `moveOutRateVeryPoorBps`（8%）搬走，优先扣未分配，不够按各组比例扣减。
- **教育与升学（每小时）**：
  - 严格按「没上学→小学（需小学覆盖）→小学→中学（需小学+中学覆盖）→中学→大学（需大学）」顺序推进，步长取 `educationAdvanceRateBps`（含图书馆加速）；
  - 全城受 `educationCapBps` 约束（超限时同比例缩小并用最大余数法按住宅 ID 分配）；
  - 升学人数优先升未分配，不足按既有就业组比例最大余数法拆组。
- **找工作与每日换岗**：
  - 找工作（每小时）：对 4 档学历各跑一次多源最短路（起点为所有有对应档空岗的公司门口路网节点），为每节点标记最近空岗公司及距离；有未分配居民的住宅按 ID 顺序优先进距最近空岗 ≤ 1.5× 的已有雇主组（受每宅最多 8 家雇主约束），否则填最近对口空岗，无对口则降档匹配，仍无即失业；
  - 每日轮转判定与换岗（每小时处理 `id % 24 === currentHour`）：
    - 住宅：按 `dailyJobSwitchUnderemployedBps`（15%）将屈才居民换至更高档空岗；按 `dailyJobSwitchLongCommuteBps`（20%）将通勤 > 45 分钟居民换至更近同档空岗；
    - 全部楼：星级与密度一起判，每次最多升降 1 档，且距上次变化满 1 游戏日（统一按 `state.simTime` 建城秒计）；升星须满足等级与类别上限、非高税、人才池富余够（判定即时扣减当小时人才池）、商场另须高一档顾客剩余 ≥ `mallUpgradeSurplusBps`（15%）；降星/降密触发后进入 `rebuilding`（60s/180s/360s）并按新星级重分 `jobStarDistributionBps`（学历不足或溢出员工退回未分配）。
- **每小时整点分片调度与性能指标**：
  - 将整点拆为 22 个原子微步入队 `SimScheduler`（4 ms 帧预算）：供水电重算 → 地形/动态环境与就近商场（脏标记按需重算）→ 本城市场（2 步）→ 搬进搬出 → 升学 → 找工作（准备 + 4 档最短路 + 4 分片分配）→ 基础满意度（2 步）→ 需求条与长新楼 → 当小时换岗与轮转判定；256×256 满城（1 万栋楼）单次稳态整点在桌面 Node 实测 `2.2–5.5 ms`、分片后中位单帧 `3.0 ms`（≤ 4 ms 预算）。

---

## 3. 协议 v6、`CTSV v3` 存档与服务端核楼

### 3.1 协议 v6（`@city-link/protocol`）

- `PROTOCOL_VERSION = 6`，`MIN_PROTOCOL_VERSION = 5`（向后兼容 v5）。
- `syncSummaryReportSchema` 新增可选字段 `exportSupply`：`z.record(exportSupplyKeySchema, nonNegIntSchema).max(64).optional()`，键匹配 `^[a-zA-Z0-9_]+:[1-4]$`（如 `consumerGood:2`、`officeService:3`、`agriculture:1`）。v5 客户端不传时视为 `{}`。

### 3.2 完整存档 `CTSV v3`（`@city-link/sim`）

- `SAVE_SCHEMA_VERSION = 3`，解码兼容 `1..3`。
- 新增段：
  - `SECTION_BUILDING_RUNTIME = 10`：每栋楼定长 30 字节（`buildingId u32, doorDir u8, visualStars u8, lowPerfDays u8, flags u8, densitySince u32, starsSince u32, visualStarSince u32, incomeRing[3] u16, satisfaction i16, envAvg i16`）；
  - `SECTION_JOB_ASSIGNMENTS = 11`：每条分配定长 16 字节（`residentialId u32, employerId u32, edu u8, pad u8, count u16, transitRatioBps u16, commuteMinutes u16`）；
  - `SECTION_LOCAL_STATE` 尾部向后兼容扩展：四类税率档、`simHourCount`、`recentBuildSpend[3]`（近 3 游戏日净建造支出）、`demandBars[4]`，以及可选尾段 `pendingZoneDemolitions`（跨条目上限 65,536 格 / 16,384 栋防 OOM）与 `vacatingBaselines`。

### 3.3 服务端核楼、撤销窗快照与 `city_summary`（`libs/sim` + `apps/server`）

- `apps/server/src/modules/city/service/city-sync.ts` 扩展 `changesNeedTerrain`：当 `zonePatches.length > 0 || buildingsUpsert.length > 0` 时复用 64 份 LRU `TerrainViewCache` 传入 `SimTerrainView`。
- 服务端独占 `CTVF v1` 新增可选段 `SECTION_ZONE_UNDO_WINDOWS = 12`（空时不写、向后兼容）：在常规 `city.sync` 记录活跃 10 秒划区撤销窗的原格游程差分快照，10 秒内撤销须逐格精确匹配 `(newZone, newDensity) -> (prevZone, prevDensity)` 方豁免回退造价并核准退款与森林额度回退，消费即删、超时清理；`verifyBaselineRebuild` 严禁创建或继承任何划区撤销窗。
- `verifySyncBatch` 与 `verifyBaselineRebuild` 强化五项核楼与截断（新增审计码 `ZONE_LEVEL_LOCKED`、`BUILDING_CATEGORY_INVALID`、`BUILDING_TERRAIN_INVALID`、`CITY_EDUCATION_CAPPED`、`CITY_JOBS_EDU_CAPPED`）：
  1. **类别、解锁、尺寸与星级范围**：`category` 必须属于 `building.type` 目录；建筑类型与密度须满足城市等级解锁（农业 Lv2、中密 Lv3、高密 Lv6，越级记 `ZONE_LEVEL_LOCKED`）；占地 `(width, depth)`（兼容斜路对调）受当前等级已解锁最高密度的 `lotSizes` 约束；`stars` 截断至 `min(类别最大星级(含农业科技园), 城市等级星级上限)`；
  2. **地形、分区与搬空/拆除时效**：分区补丁自动剔除水面与越级格，按非刷子分区转刷子分区的新增未清森林格计入清林费下限（记入 `paidForestCredit`）；非农田楼占地须全为同高平地且非水，农田须非水且不含陡坡/鞍形，`mineral` 工业楼占地至少含 1 格 `TERRAIN_SURFACE_MINERAL`（否则记 `BUILDING_TERRAIN_INVALID`）；脱离分区的 `vacating`（120s）与 `demolishing`（10s）均由服务端锁定权威 `statusSince`、禁止原地升密、按剩余时间衰减容量并在超时后自动清理；
  3. **单栋人数与岗位分布**：住宅人数 ≤ `area * 4 * densityMult`；商工农岗位总数 ≤ 单栋上限，且各星级岗位 `jobsByStars[s]` 不超过按 `jobStarDistributionBps[stars-1]` 折算的对应档上限（允许取整余量 +1）；
  4. **全城学历比例**：汇总全城已核住宅四档学历，按“升学上限（小学 100%、中学 70%/图书馆 75%、大学 20% 且无大学建筑时仅取新居民自带上限）+ 新居民自带学历上限余量”自高学历向低学历截断并记 `CITY_EDUCATION_CAPPED`；
  5. **全城岗位按学历累计比较**：全城总岗位（`group = 0`）≤ 全城总人口，2★+3★+4★ ≤ 小学+中学+大学，3★+4★ ≤ 中学+大学，4★ ≤ 大学；有职业技术学院时 3★ 工业岗放宽至无中学学历要求（含没上学与小学，仍受总人口约束）；有会展中心时办公高学历需求在整组内以 bps 精算单位放宽 20%（无单栋取整归零绕过）；超额部分自高星向低星截断并记 `CITY_JOBS_EDU_CAPPED`。
- **`city_summary` 写入**：
  - 服务端按核对后的 `nextVerified.buildings` 重算权威 `verified_supply`（按 `category:star`），将客户端上报的 `summaryReport.exportSupply` 逐项夹紧至 `[0, verified_supply[k]]` 写入 `city_summary.export_supply` 与 `city_summary.verified_supply`；当 `buildingsUpsert.length > 0 || buildingsRemove.length > 0` 时亦触发摘要更新。

---

## 4. 并发、权限与错误处理矩阵

| 场景 | 表现与数据归宿 |
| --- | --- |
| 刷子覆盖水面或纯坡地 | 水面自动过滤不划区、不计费；坡地划入但画淡不长楼；选区有效格为 0 时 `✓` 置灰 |
| 未解锁分区或密度（农业 Lv2、中密 Lv3、高密 Lv6） | 托盘卡/密度胶囊带锁，点击冒 `LvN 解锁`；模拟层与服务端同步均拒绝越级分区或密度（`ZONE_LEVEL_LOCKED`） |
| 资金不足（含负资金） | 允许预览划区与改规划，`✓` 置灰且价格气泡写「差 ¥X」；模拟执行层硬拒绝超额扣款；0 元同区降密与纯拆除在负资金下可用 |
| 撤销超时（`now > undoUntil`） | 10 秒后底部撤销按钮消失；模拟层与服务端均拒绝撤销 |
| 离线期间楼宇搬空/生长/升学 | 搬空按 `statusSince + 120s` 照常计时，离线返回同步补齐；不回退已完工楼 |
| 服务端截断超标楼/岗位/学历/供应 | 服务端截断 `nextVerified`、记录 `sync_audit` 原因码、夹紧 `export_supply` 与税收上限，返回 `adjustDelta` 由客户端 1.2 秒静默平滑修正 |
| 跨引擎确定性 | 扩展 `runSimGoldenSuite()` 纳入划区、重刷、征收、确定性长楼、人口/学历/找工作、本城市场、CTSV v3 往返与服务端五项核楼向量，Node / Chromium / WebKit 三引擎 SHA-256 哈希严格一致 |

Last changed: #31 (2026-12-14)
