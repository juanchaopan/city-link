# ADR-0023 地区结算、货运网络、存档 v7 与协议 v11 架构边界

- 状态：已接受
- 日期：2026-12-27
- 相关需求：#36、REQ-014、REQ-015、REQ-016、REQ-036、REQ-038、REQ-042

## 背景

Issue #36 落地地区每日货运结算、全国需求汇总、外国市场、穿城路线与过路费入账、内河码头/国内机场/国际机场/国际港建造与售出率平滑展示，涉及三项架构边界：

1. 协议 v10 的 `city.sync` 响应中 `regionResult` 仅包含扁平 `saleRates`、`visitorsShort`、`visitorsLong`、`shoppers`，尚不能承载按“类别 × 星级 × 市场档”拆分的售出率、新解锁档位使用的本地区均值 `tierAverage`、供 E10/G5/F7/C2b 使用的逐口/逐设施货量与过路费 `byPort`、供交通分配与 F7 流动箭头使用的过境货流 `transitFlows`，以及供 E2 气泡显示的 `mainDestinations`。
2. 客户端需要持久化「最近 3 次参与过的地区结算售出率窗口」与最新下发结果，保证离线重开或换设备后售出率平滑与气泡/视图展示不断档；服务端 `CTVF` 需维护最近 3 份 `region_result` 的每档售出率历史以精确计算 `sale_caps`（取最近 3 份最大值），避免每次同步重复读库。
3. 服务端 `trade` 模块需完整启用 `region_result`、`national_demand`、`foreign_market` 三个集合的内存与 CloudBase 双适配器，并接入 `tick` 的地区结算、国家汇总及 `daily_maintenance`（每日 04:00 更新 `foreign_market` 上限与清理超过 3 天的 `region_result`）；同时需明确 `foreign_market` 尚未由维护任务写入时的首日兜底行为与运营开关。

## 候选方案

### 1. 协议扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升至 v11（兼容 v10）：在 `regionResultSummarySchema` 上以可选字段增量扩展 `tierSaleRates`、`tierAverage`、`byPort`、`transitFlows`、`mainDestinations`，保留原有 `saleRates` 字段兼容 v10；沿用随 `city.sync` 按国家日历自动下发 | 零额外云函数调用与读库费用，严格贴合 `data-model.md` 第 7 节第 9 步，平滑向后兼容 v10 |
| 方案 B（未采纳） | 新增独立只读动作 `trade.getRegionResult`，同步只返游戏日后由客户端二次拉取 | 每次结算多 1 次云函数调用与 1 次数据库读，放大云开发成本 |

### 2. 完整存档（`CTSV`）与已核数据（`CTVF`）格式演进

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `CTSV` 升至 v7（向后兼容读取 v1–v6），新增段 20 `SECTION_TRADE_DELIVERED` 持久化最近 3 次参与结算的售出率窗口与最新一次下发结果；`CTVF` 保持 v1 不变，新增可选段 16 `SECTION_SALE_CAP_HISTORY` 记录最近 3 份地区结算每档售出率历史 | 换设备、清缓存或离线重开后 3 次平滑窗口完整保留；服务端同步直接从 `CTVF` 计算 3 日最大 `sale_caps`，零额外读库 |
| 方案 B（未采纳） | `CTSV` 保持 v6，将 3 次售出率窗口存放在客户端本地 KV（`platform.storage`） | 换设备或重装小游戏后平滑窗口丢失，首次同步前会退化 |

### 3. `trade` 集合适配、`foreign_market` 兜底与 `tick` 调度

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 启用 `region_result`、`national_demand`、`foreign_market` 双适配器与 `city_inbox.toll_pending` 原子加、地区 `next_settle_at` 条件租约更新；`tick` 按预算依次执行地区结算、国家汇总与 `daily_maintenance`；`foreign_market` 未落库时由共用纯函数按配置基础上限与 6 个虚构国名兜底；接入 `ops_switch` 的 `settlement_enabled` 与 `settlement_cycle_sec` | 新开国家与既有存档立即可参与海外市场结算，兼容 3 秒超时与预算控制，支持运营一键停用或调周期 |
| 方案 B（未采纳） | 仅在开国家与 04:00 维护任务写 `foreign_market`，缺省时海外需求视为 0 | 未跑过维护任务的既有国家首日无法向外国市场出货 |

## 决策

1. **协议 v11（兼容 v10）**：`PROTOCOL_VERSION = 11`，`MIN_PROTOCOL_VERSION = 10`。
   - `regionResultSummarySchema` 保留原有 `regionId`、`gameDate`、`saleRates`、`visitorsShort`、`visitorsLong`、`shoppers` 必填字段，以可选字段增量新增：
     - `tierSaleRates`：按 `category:star` 记 `{ regionalMilli, nationalMilli, foreignMilli }`（0..1000 整数，折扣已计入）；
     - `tierAverage`：本地区上一天各档平均售出率（按 `category:star` 记 `{ regionalMilli, nationalMilli, foreignMilli }`，供新解锁档位首次结算前使用）；
     - `byPort`：本城每个已接好边界接口与码头/机场/国际港的每日进出货量、过境货量与过路费（分）；
     - `transitFlows`：穿过本城的货流明细（入口接口、出口接口/设施、方式、每日货量、过路费）；
     - `mainDestinations`：按货类记主要去向名称（本地区名、全国目标地区名或虚构海外国名）。
   - `enter` 与 `session.resume` 保持轻量，不强制重复拉取整份 `regionResult`；客户端由 `CTSV v7` 恢复最近 3 次平滑窗口并在下一次 `city.sync` 增量接收更新。
2. **数据格式演进**：
   - `CTSV` 升至 v7（`SAVE_SCHEMA_VERSION = 7`，向后兼容读取 v1–v6），新增段 20 `SECTION_TRADE_DELIVERED`，保存最近 3 次参与结算的售出率历史（`deliveredHistory`，最多 3 条按 `gameDate` 升序）及最近一次完整下发摘要（含 `tierAverage`、`byPort`、`transitFlows`、`mainDestinations`、外地客人人数）。
   - `CTVF` 保持 v1 不变，沿用可选段机制新增段 16 `SECTION_SALE_CAP_HISTORY`（仅在存在历史记录时写出），持久化最近 3 份 `region_result` 的每档售出率与游戏日，旧 CTVF 自动按空历史读取并兼容既有 `saleCaps`。
3. **服务端 `trade` / `world` / `city` / `ops` 协作与索引边界**：
   - 全部核心计算（穿城最短路与不堵代价、本地区/全国/外国三阶分配、跨地区河网水运选路、外地客人计算、过路费与 10% 封顶、3 次平滑窗口）全部放在 `libs/sim`，仅使用整数与定点数并纳入跨引擎金标准校验。
   - `city_summary.through_routes` 由服务端基于 `CTVF` 路网图与铁路图算出不堵时的穿城基础代价（区分公路与铁路同一张网），结合客户端上报并夹紧在 `[1000, 5000]` 千分比范围内的拥堵系数存储，供地区结算纯内存读取。
   - `world` 仓储补充 `claimRegionSettlementLease`（以 `next_settle_at` 为条件更新推进一个结算周期），`city` 仓储补充 `listCitySummariesByRegion` 与 `incrementCityTollPending`（原子累加 `toll_pending` 并更新 `toll_upto`），`trade` 仓储完整实现 `region_result`、`national_demand`、`foreign_market` 内存与 CloudBase 双适配器。
   - `ops` 模块新增 `settlement_enabled`（默认 `true`）与 `settlement_cycle_sec`（默认 1440 秒）开关读取，并在 `tick` 中按 `server-impl.md` 第 7 节顺序（接口期限 → 地区结算 → 国家汇总 → `job_queue` 分段任务含 `daily_maintenance` → 每小时通知）在 `TICK_BUDGET_MS` 预算内执行；每日北京时间 04:00 幂等入队 `daily_maintenance_<YYYYMMDD>`，刷新 `foreign_market` 需求上限并清理超过 3 天的 `region_result`。
   - 云开发数据库索引要求（#45 联调核对）：`region` 已有 `(state, next_settle_at)`、`city_summary` 已有 `(region_id, online_until)`，补充 `region_result` 的 `(game_date)` 索引（用于 3 天过期清理）与 `foreign_market` 的 `(country_id)` 索引。
4. **无新增外部依赖、无新部署目标、无新 CI 必需检查或新密钥**：`Taskfile.yml` 与 CI 流水线保持不变。

## 理由与代价

- **好处**：地区结算保持每地区约 5 次数据库读写与 0.2–0.3 秒以内完成，不增加云函数调用次数；`libs/sim` 确定性纯函数同时保障 Node 与浏览器跨引擎一致；`CTSV v7` 与 `CTVF v1` 可选段均保持平滑向后兼容。
- **代价**：协议单测需覆盖 v10 与 v11 兼容行为；`CTSV` 编解码与金标准套件需补充段 20 与地区结算用例。

## 什么时候应该重新考虑

- 若未来单个国家地区数超过数百个导致单个 `tick` 1.8 秒预算内连续多分钟积压地区结算，再按 `.docs/architecture.md` 演进路线将地区结算拆为独立定时云函数或上调付费套餐超时与 `TICK_BUDGET_MS`。

Last changed: #36 (2026-12-27)
