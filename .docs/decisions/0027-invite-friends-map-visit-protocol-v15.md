# ADR-0027 邀请、好友、地区全国地图与参观权限架构（协议 v15）

- 状态：已接受
- 日期：2026-12-31
- 相关需求：#40、REQ-017、REQ-023

## 背景

在 #27（开局位置分配）、#28（主界面与四邻灰色浏览）与 #39（参观快照 `CTVS v1`、历史城市与账号体系）落地之后，社交、地图与邀请系统剩下三个架构边界需要明确：

1. **`friendship` 集合与好友业务的模块归属**：`invitation` 与 `slot` 留位已归属 `world` 模块，而新玩家接受邀请入住时需同步建立好友关系，老玩家点开邀请卡片时需发起好友申请，且好友参观需按好友关系鉴权。若将 `friendship` 放入 `identity`，会形成 `world ↔ identity` 双向依赖。
2. **好友实地参观快照（`CTVS v1`）的下发与权限边界**：设计要求参观快照不含资金、分配表、模拟数据与自由文字，并由云函数核验好友关系后签发临时链接。若直接把 `visit_file` 云存储 `fileID` 发给客户端，云存储读权限要么过于宽松（拿到 `fileID` 的非好友可越权下载），要么仅允许创建者可读导致好友下载失败；而若经云函数响应体回传二进制快照，又会触发 1 MB 回包硬上限与 0.80 元/GB 环境出流量费用。
3. **微信分享卡片与启动参数的跨端抽象与协议演进**：邀请流程依赖读取微信冷启动参数（`wx.getLaunchOptionsSync().query.invite`）、热切前台参数（`wx.onShow`）以及调起微信转发卡片（`wx.shareAppMessage`），同时网页版需要能够本地联调与自动化视觉测试。

## 候选方案

### 1. `friendship` 模块归属

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 归属 `world` 模块，与 `.docs/architecture.md` 模块所有权表保持一致；`identity` 保持纯账号与资料职责，不依赖 `world`；`ops` 站内信与 `city` 参观鉴权通过 `app.ts` 依赖注入的公开回调与 `world` 交互 | 邀请留位、接受邀请自动成为好友、好友申请与地区地图展示在单模块内闭环，无模块循环依赖 |
| 方案 B（未采纳） | 归属 `identity` 模块，`world` 在新玩家接受邀请建城时调用 `identity` 建好友 | 引入 `world` 对 `identity` 的写耦合，与现有模块数据归属表不一致 |

### 2. 参观快照临时链接下发（`city.visit`）

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 服务端 `city.visit` 校验访问权限（好友实地参观核验 `friendship.status === 'accepted'`；同地区或四邻灰色浏览核验同 `region_id` 或相邻 `slot`；本人历史城核验 `city.player_id`）后，实地参观与历史城经云存储适配器 `getTempFileUrl(visit_file)` 签发限时临时下载链接（微信云开发侧调用 `cloud.getTempFileURL`，内存适配器返回内部可下载标识）；客户端 `platform` 扩展临时 URL 下载能力（微信侧 `wx.downloadFile`，内存/网页侧走内存云存储下载） | 云存储 `visit/` 目录可收紧为仅创建者/服务端可读，彻底杜绝非好友越权下载；大文件走云存储下载而非云函数回包，规避 1 MB 回包限制与 0.80 元/GB 环境出流量；微信真机上线前须在公众平台 `downloadFile` 合法域名配置当前云环境的 `*.tcb.qcloud.la` 域名 |
| 方案 B（未采纳） | 校验权限后直接返回 `cloud://` `visitFile` 供客户端 `wx.cloud.downloadFile` 下载 | 需放宽云存储 `visit/` 读权限，非好友知悉路径时无法阻断越权下载 |

### 3. 平台分享与启动参数抽象及协议升级

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升级至 `PROTOCOL_VERSION = 15`（`MIN_PROTOCOL_VERSION = 14`），`CTSV` 维持 v7、`CTVF` 维持 v1、`CTVS` 维持 v1；`Platform` 接口新增 `getLaunchInviteCode()`、`onReceiveInviteCode(listener)` 与 `shareInviteCard(options)` 三个最小方法，微信侧封装 `wx.getLaunchOptionsSync`、`wx.onShow` 与 `wx.shareAppMessage`，网页版支持 `?invite=<code>` 查询参数与模拟分享卡片以便开发与视觉回归 | 保持 `platform/wx` 隔离边界与 `task arch` 零违规，网页版与测试环境完整覆盖邀请与好友闭环 |
| 方案 B（未采纳） | 网页版仅做空实现，不在 `Platform` 中模拟邀请参数与分享 | 网页开发模式与 Playwright 视觉测试无法完整验证邀请链路与 S3 交互 |

## 决策

1. **模块与数据归属**：
   - `world` 模块统一拥有 `country`、`region`、`slot`、`gateway`、`slot_offer`、`invitation`、`friendship` 七个集合。
   - 玩家留位上限 `maxSlotHoldsPerPlayer = 3` 统一按「有效 `slot_offer` 留位 + 有效 `invitation` 留位」合并计数；开局换位置自动淘汰旧留位时仅淘汰最旧 `slot_offer`，不撤销有效邀请留位；发起邀请时若合计已达 3 个，拒绝并返回留位上限错误。
   - `daily_maintenance` 的 `expired_records` 阶段同步清理过期 `invitation` 文档并释放其残留 `slot` 留位；`account.delete` 的 `deletePlayerSocialRecords` 连带释放该玩家未过期邀请占用的 `slot` 留位并清理 `invitation` / `friendship`。
2. **参观快照安全下发**：
   - 云存储适配器新增 `getTempFileUrl(fileIdOrPath)` 端口：云开发侧调用 `cloud.getTempFileURL`，内存适配器返回可直接由内存存储下载的限时标识。
   - `city.visit` 按模式鉴权：
     - `mode: 'grey'`（I3a 灰色浏览）：允许本地区全部在用城市及四邻（含跨地区口岸邻居），仅返回地形文件标识、`city_snapshot` 干线与公开展示元数据（城市名、昵称、系统动物头像、等级、保护期与好友关系状态），不返回参观快照与资金。
     - `mode: 'full'`（I3 好友彩色实地参观）与 `mode: 'history'`（I3b 好友或本人历史城参观）：必须为本人或已确认好友（`friendship.status === 'accepted'`），校验通过后签发 `visit_file` 限时临时链接与地形文件标识；严禁返回资金、库存、账本或自由文本。
   - 微信真机 `platform/wx` 通过 `wx.downloadFile` 拉取 `https://` 临时链接并落内存解码（不落盘明文，按 `sync_seq` 内存缓存）；上线核对（#45）须将云存储临时链接域名 `*.tcb.qcloud.la` 配置至微信公众平台 `downloadFile` 合法域名。
3. **协议升级至 v15（兼容 v14）**：
   - `PROTOCOL_VERSION = 15`，`MIN_PROTOCOL_VERSION = 14`。
   - 扩展 `enter` 请求可选参数 `inviteCode`，并在响应返回可选 `inviteOutcome`（用于新玩家直达取名页提示“你在〈邀请人〉旁边”、留位被占降级顺序分配提示“原来的位置被占了”，以及已注册玩家自动发起好友申请后的提示反馈）。
   - 新增动作：`world.regionMap`、`world.countryMap`、`invite.create`、`friend.request`、`friend.respond`、`friend.list`、`city.visit`（详细字段、错误码与状态转移见 `.docs/design/invite-friends-map-visit.md`）。
   - `CTSV` v7、`CTVF` v1、`CTVS` v1 与 `CTLN` v1 格式保持不变，无需存档或地形文件迁移；云数据库新增 `invitation` 与 `friendship` 集合及其索引。
4. **客户端 `Platform` 接口扩展**：
   - 在 `apps/client/src/platform/types.ts` 新增 `getLaunchInviteCode()`、`onReceiveInviteCode(listener)`、`shareInviteCard(options)` 与 `downloadTempFile(urlOrFileId)`，微信专有 API 严格隔离在 `apps/client/src/platform/wx/`。
5. **不新增第三方依赖、部署目标、静态检查、测试科目、风险规则或密钥**。

## 理由与代价

- **好处**：模块边界清晰无循环依赖；参观快照兼顾好友鉴权安全与零云函数出流量成本；网页与微信两端共用同一协议与状态机，便于完整单测和 Playwright 视觉回归。
- **代价**：新增 `invitation` 与 `friendship` 两套内存/云开发仓储实现及 `getTempFileURL` 适配；上线前需在微信公众平台核对 `downloadFile` 合法域名与云数据库索引。

## 什么时候应该重新考虑

- 微信小游戏若因合规或域名配置限制无法使用 `*.tcb.qcloud.la` 临时链接下载时，可评估云存储自定义加速域名或分片只读中转方案。
- 未来若引入跨地区好友航线或联盟玩法，可在 `world` 模块之上拆出独立 `social` 模块并保持对外端口不变。

Last changed: #40 (2026-12-31)
