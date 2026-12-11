# ADR-0016 分区与楼宇的协议 v6、CTSV v3 存档与服务端地形核楼

- 状态：已接受
- 日期：2026-12-11
- 相关需求：#31、REQ-004、REQ-021、REQ-034、REQ-041

## 背景

Issue #31 落地四类分区与三档密度刷子、楼宇生长与升降星/密度、人口/学历/就业分配、本城市场以及服务端核楼，涉及三项架构边界与数据演进决策：

1. 客户端须按“类别 × 星级”算出本城买卖后的剩余供应（`exportSupply`）并按类别算出剩余需求（`unmetDemand`），随 `city.sync` 上报并在服务端写入 `city_summary`，而当前协议 `v5` 的 `summaryReport` 尚未包含 `exportSupply` 字段；
2. 完整存档 `CTSV v2` 目前仅保存 `SyncBuilding` 基础列，尚未持久化每栋楼的扩展运行态（门朝向、密度/星级保持起始时刻、连续低表现天数、3 日收入外观星级平滑与满意度分）及就业分配表，而设计要求“写下的分配一般不变”且外观星级、保持期不因重进游戏抖动；
3. 服务端须核对楼宇类别与星级、矿产只长在有矿的格、普通楼落在同高平地（农田允许缓坡）、分区不落水面且计入清森林费、岗位/住宅人数/学历比例与星级上限。

## 候选方案

### 1. 同步协议与 `city_summary` 扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 升级协议至 `PROTOCOL_VERSION = 6`（`MIN_PROTOCOL_VERSION = 5`，向后兼容 v5），在 `syncSummaryReportSchema` 新增可选字段 `exportSupply`（按 `category:star` 键记非负整数）；服务端按已核楼宇权威重算 `verified_supply`，将 `exportSupply` 逐项夹紧至 `verified_supply` 后与 `verified_supply` 一并写入 `city_summary`；v5 旧客户端缺省按空对象处理 | 遵循 `REVIEW.md` 协议版本升级与上一版兼容规范，一次闭环 #31 摘要上报与 #36 地区结算前置数据结构 |
| 方案 B（未采纳） | 维持协议 v5，暂不上报 `exportSupply`，由服务端用 `verified_supply` 暂代并延后到 #36 再升级协议 | 与 #31 验收标准不完全对齐，后续需二次改动协议与客户端同步逻辑 |

### 2. 完整存档（`CTSV`）演进

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `CTSV` 升级至 `schemaVersion = 3`（向后兼容读取 `v1`、`v2`），新增 `SECTION_BUILDING_RUNTIME = 10`（建筑扩展运行态）与 `SECTION_JOB_ASSIGNMENTS = 11`（就业分配表），并在 `SECTION_LOCAL_STATE` 尾部向后兼容追加城市需求与近 3 日净建造支出滑窗 | 完整保持“写下的就业分配一般不变”和 3 日平滑/保持期语义；满城 3–5 万组压缩后约增 40–80 KB，总存档仍控制在 300–600 KB 预算内 |
| 方案 B（未采纳） | 维持 `CTSV v2`，读档后按空岗位重算就业分配并重置建筑平滑与保持期 | 违背核心规则，重进游戏或换设备会导致大规模换岗和外观星级抖动 |

### 3. 服务端分区与楼宇地形校验

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 复用 ADR-0015 既有的 64 份实例级有界 LRU `TerrainViewCache`，扩展按需加载触发条件至 `zonePatches.length > 0 || buildingsUpsert.length > 0`，传入 `SimTerrainView` 权威核验分区水域与清林费、普通楼平地非水（农田允许缓坡）及矿产楼占地含矿格 | 零额外云数据库读写，内网读云存储 0 CDN 流量且热同步高命中缓存，堵住伪造水面/陡坡建楼与逃避划区清森林费漏洞 |
| 方案 B（未采纳） | 仅当 `buildingsUpsert` 含 `mineral` 类别时加载地形 | 冷启动首批少一次内网存储读，但无法在服务端拦住水面/陡坡伪造楼宇与划区清森林费漏报 |

## 决策

1. **协议 v6（兼容 v5）**：`PROTOCOL_VERSION` 升至 `6`，`MIN_PROTOCOL_VERSION` 升至 `5`。`syncSummaryReportSchema` 新增可选字段 `exportSupply`（`Record<string, nonNegInt>`，上限 64 键，键格式 `category:star`）；服务端 `city_summary` 增量新增 `export_supply` 与 `verified_supply` 字段（文档型数据库先增后删，旧文档兼容）。
2. **存档 CTSV v3（兼容 v1/v2）**：`SAVE_SCHEMA_VERSION` 升至 `3`，解码器继续兼容 `1..3`。新增紧凑二进制段 `SECTION_BUILDING_RUNTIME = 10` 与 `SECTION_JOB_ASSIGNMENTS = 11`，并在 `SECTION_LOCAL_STATE` 尾加向后兼容的可选城市市场/需求状态字段；缺失新段时按安全默认初值重建。
3. **服务端地形校验扩展**：`apps/server/src/modules/city` 在 `roadsUpsert`/`roadsRemove`/`objectsUpsert`/`objectsRemove`/`clearedForestTiles`/`constructions*` 基础上，将 `zonePatches.length > 0` 与 `buildingsUpsert.length > 0` 纳入 `TerrainViewCache` 按需加载触发条件，传入 `libs/sim` 的 `verifySyncBatch` 与 `verifyBaselineRebuild` 完成统一纯整数地形与楼宇核验。

## 理由与代价

- **好处**：严格守住协议版本、存档增量兼容、跨端确定性与服务端防作弊四条红线，且不新增第三方依赖、不修改分层依赖规则与 GitHub Ruleset。
- **代价**：协议兼容性测试需同时覆盖 v5 与 v6；满城 `CTSV v3` 存档较 `v2` 略增约 40–80 KB；冷启动首次同步若仅含分区或建筑变更将多 1 次内网云存储读（热请求命中 64 份 LRU 缓存，开销可忽略）。

## 什么时候应该重新考虑

- 若未来 1 万栋楼满城实测发现 `SECTION_JOB_ASSIGNMENTS` 使压缩存档接近 600 KB 上限，可将就业分配表按住宅 ID 差分+变长整数编码进一步压缩。
- 若未来 `city.sync` 纯人口微调高频触发冷实例地形读取导致内网存储请求偏高，可拆分为“仅当建筑为新增/重建/改占地/矿产类或有新分区时读取地形”。

Last changed: #31 (2026-12-11)
