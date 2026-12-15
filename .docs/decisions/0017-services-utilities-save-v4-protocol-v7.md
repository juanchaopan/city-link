# ADR-0017 公共服务与设施的协议 v7、CTSV v4 存档与服务端核设施

- 状态：已接受
- 日期：2026-12-14
- 相关需求：#32、REQ-008、REQ-021、REQ-034、REQ-045

## 背景

Issue #32 落地公共服务（警察、消防、医院、小学、中学）、水电燃气三级厂与换等级/换种类、垃圾处理用地、公园、四项环境场、满意度与 30 座奖励建筑，涉及三项架构边界与数据演进决策：

1. 玩家可在公共服务建筑气泡（E4）中独立调整警察、消防、医院、学校四类预算（低 / 正常 / 高），直接影响全城对应服务的维护费与满意度；服务端 `CityDoc.budget_by_service` 已存在，但当前 `PROTOCOL_VERSION = 6` 的 `city.sync` 请求尚未携带预算字段，客户端调预算后无法同步至服务端用于维护费下限校验、离线维护费结算与换机恢复；
2. 完整存档 `CTSV v3` 尚未持久化四类公共服务预算（`budgetByService`）、八项新解锁服务与就近商场的在线等待期与计满进度（`serviceGrace`）以及换等级/换种类在建替换元数据（`pendingFacilityUpgrades`，保证旧厂在完工前照常用、取消或 10 秒撤销精确还原）；
3. 服务端现有 `applyFacilityChanges` 仅核验白名单类别与奖励建筑去重/解锁等级，尚未核验公共服务/水电厂/垃圾/公园解锁等级、配置占地、奖励建筑气候互斥、地形条件（水厂临水、风电丘陵/海边、湿地/温泉/古镇/海滨/雪山、中央公园纯空地禁止征收）以及公共服务“固定 + 覆盖人口”双项维护费下限。

## 候选方案

### 1. 同步协议扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 升级协议至 `PROTOCOL_VERSION = 7`（`MIN_PROTOCOL_VERSION = 6`，向后兼容 v6），在 `citySyncRequestSchema` 新增可选字段 `budgetByService`（`police` / `fire` / `hospital` / `school` 四档 `low \| normal \| high`）；服务端校验并在盖章时持久化到 `city.budget_by_service`，同时按该预算核算维护费下限与离线维护费；v6 旧客户端缺省不传时沿用服务端既有 `city.budget_by_service` | 遵循 `REVIEW.md` 协议升级与上一版兼容规范，两端维护费下限口径一致，支持换设备恢复预算 |
| 方案 B（未采纳） | 保持协议 v6，服务端维护费下限统一按 `low` 档计算，留待 #34 再升协议 | 玩家开高档预算时服务端无法核对多扣维护费与离线账单，且换机预算丢失 |

### 2. 完整存档（`CTSV`）演进

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `CTSV` 升级至 `schemaVersion = 4`（向后兼容读取 `v1`、`v2`、`v3`），新增独立二进制段 `SECTION_SERVICE_STATE = 12`，紧凑编码四类服务预算（`budgetByService`）、八项服务在线等待期与计满进度（`serviceGrace`）及换等级/换种类在建替换元数据（`pendingFacilityUpgrades`）；读取 `v1/v2/v3` 时按全 `normal` 预算、按当前等级初始化等待期与空替换列表恢复 | 段职责清晰、增量体积不足 1 KB，不膨胀旧段结构，换机与刷新不丢等待期与换厂状态 |
| 方案 B（未采纳） | 保持 `CTSV v3` 不升版本号，在 `SECTION_LOCAL_STATE` 尾部继续追加字节 | 随着系统增加尾部可选字节分支越来越深，不利于排查版本兼容与审计 |

### 3. 服务端设施、气候地形与双项维护费核验

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 复用既有 64 份实例级 LRU `TerrainViewCache`（已按 `objectsUpsert.length > 0` 触发）并传入 `slot.climate` 至 `verifySyncBatch` / `verifyBaselineRebuild`；在 `libs/sim` 统一核验设施解锁等级、配置占地、气候互斥、地形条件（水厂临水、风电丘陵/海边、奖励建筑专属地形、中央公园纯空地不可征收）与公共服务“固定 + 覆盖人口”双项维护费下限 | 零额外云数据库读写（`slot` 本身已在同步/建城链路上可读或缓存），客户端与服务端共用同一份纯整数核验规则，堵住越级/错气候/非法地形/低报覆盖人口维护费作弊 |
| 方案 B（未采纳） | 仅在客户端校验地形与气候条件，服务端维持现状 | 违反 `REVIEW.md` 服务端必须校验客户端上报操作的红线 |

## 决策

1. **协议 v7（兼容 v6）**：`PROTOCOL_VERSION` 升至 `7`，`MIN_PROTOCOL_VERSION` 升至 `6`。`citySyncRequestSchema` 新增可选字段 `budgetByService`（`{ police, fire, hospital, school }`，每项为 `'low' | 'normal' | 'high'`）；服务端盖章更新 `city` 时同步写入 `budget_by_service` 并沿用于维护费下限与离线维护费核算；v6 客户端缺省时沿用既有值。
2. **存档 CTSV v4（兼容 v1–v3）**：`SAVE_SCHEMA_VERSION` 升至 `4`，解码器兼容 `1..4`。新增紧凑二进制段 `SECTION_SERVICE_STATE = 12`，持久化 `budgetByService`、8 项 `serviceGrace`（`elementary`、`middle`、`police`、`fire`、`hospital`、`waste`、`gas`、`nearbyMall` 的在线等待状态、剩余在线小时与计满进度）以及 `pendingFacilityUpgrades`（换等级/换种类在建替换元数据）。
3. **服务端设施与气候地形核验**：`apps/server/src/modules/city` 将 `slot.climate`（按 `city.slot_id` 查得）与 `TerrainViewCache` 传入 `libs/sim` 的 `verifySyncBatch` / `verifyBaselineRebuild`，统一核验全部设施的解锁等级、配置占地、奖励建筑气候互斥与唯一性、地形条件（水厂、风电、湿地公园、温泉度假村、雪山滑雪度假区、湖畔古镇、海滨度假村、中央公园纯空地）以及公共服务按覆盖人口计算的附加维护费下限。

## 理由与代价

- **好处**：完整闭环公共服务、水电燃气、垃圾、环境满意度与奖励建筑的跨端确定性、存档持久化和防作弊核验；不新增第三方依赖、不改动分层依赖规则或 GitHub Ruleset。
- **代价**：协议兼容测试需覆盖 v6 与 v7；存档编解码测试需覆盖 `CTSV v1..v4` 兼容读与 `v4` 往返；`city.sync` 在收到设施新增/变更时需读取所属 `slot` 以确认气候（可按 `slotId` 在云函数实例内轻缓存不可变气候字段，零额外热路径数据库开销）。

## 什么时候应该重新考虑

- 若未来 10 级以后新增更多按城全局政策或服务预算项，可在 `SECTION_SERVICE_STATE` 内增加版本字节或随下一次 `CTSV` 升级扩展，无需破坏现有 `v4` 存档兼容。

Last changed: #32 (2026-12-14)
