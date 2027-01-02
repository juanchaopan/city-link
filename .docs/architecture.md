# 架构总览

相关决策见 `.docs/decisions/`，规则、表结构和实现大纲见 `.docs/design/`（`game-design.md`、`data-model.md`、`sim-impl.md`、`server-impl.md`）。本文与决策记录冲突时，以状态为“已接受”的最新决策记录为准；本文与设计稿冲突时，以设计稿为准，并尽快修正本文。

客户端引擎（ADR-0003）已于 #24（iPhone 13 Pro 256×256 满城全场景 60 帧、64 区×3 轮交通分配 1.20 s、8h 离线补算约 4.33 s 与 6/6 跨引擎金标准一致）实测通过并转为“已接受”，中端安卓真机补测登记至 #45；若后续安卓复测不达标则按 ADR-0010 / ADR-0003 写好的退路调整。服务端平台（ADR-0005）已于 #25 实测通过并正式接受。

## 架构指标

| 指标         | 目标                                                                                                                         | 依据                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| 日活         | 第一年 1000 到 1 万                                                                                                          | `.docs/brief.md` 约束                                                          |
| 同时在线高峰 | 约 1000 人                                                                                                                   | 推算：日活的 10%                                                               |
| 世界规模     | 国家 → 4×4 共 16 个位置的地区 → 256×256 格的城市；新玩家按顺序填最前面的空位，地区住满才开下一个；一人同一时刻一座在用的城市 | `.docs/design/game-design.md` 第 2 节                                          |
| 每城存储     | 完整存档压缩后 300 到 600 KB（#24 实测 1 万栋楼按住宅排序列式差分 527.14 KB）；已核数据 gzip 约 212 KB（#25 实测 1 万栋楼）；参观快照约 100 KB；每个位置的地形文件 gzip 约 5.9 到 8.7 KB（均值 6.5 KB，#23/#25 实测） | `.docs/design/data-model.md` 第 15 节、`sim-impl.md` 第 1 节、#23、#24、#25 |
| 地形生成     | 开地区任务在后台分段生成，玩家取名前地形已就绪；服务端一个位置不超过约 10 秒（#25 云函数 256 MB 冷 JIT 实测 1.78 秒）                                                            | REQ-033、ADR-0001、#23、#25                                            |
| 同步         | 在线每 2 分钟一次，只报变化；256 格一次同步 1 到 2 秒（#25 实测 256 MB 内存冷启动 1.42 秒、热启动 P50 1.18 秒）                                                                    | REQ-022、`game-design.md` 第 15 节、#25                                |
| 客户端性能   | 中端手机竖屏 30 帧，256×256 满城约 1 万栋楼（#24 iPhone 13 Pro 四场景实测 60 fps、烘焙 256 块图集 212.78 ms、估显存 26.92 MB、内存警告 0 次；中端安卓补测登记至 #45）              | ADR-0003、ADR-0010、#24、#45                                           |
| 交通分配     | 满城一次完整分配不超过 2 秒，分摊后每帧不超过 1 毫秒（#24 采纳 32×32 即 64 区×3 轮方案：iPhone 1.20 s、Node 0.12 s，推算中端安卓约 0.48 s）                                        | REQ-005、`game-design.md` 第 15 节、#24                                |
| 离线补算     | 离线 8 小时回来，中端安卓不超过 5 秒（#24 按 64 区×3 轮实测 iPhone 约 4.33 s、推算中端安卓约 1.66 s）                                                                              | REQ-019、`game-design.md` 第 12 节、#24                                |
| 资源与包体   | 主包 4MB 内，总量按 20MB 规划                                                                                                | ADR-0003、Q-007                                                                |
| 可用性       | 不要求 7×24，服务中断或维护时本地照常玩和建造                                                                                | `.docs/brief.md` 约束                                                          |
| 强一致       | 位置占用和留位、开新城、接口占位和期限、入账（防重和序号）、等级确认、地区结算的租约                                         | REQ-011、REQ-013、REQ-020、REQ-021                                             |
| 最终一致     | 城市之间的售出率、外地客人和过路费按地区每个游戏日（现实 24 分钟）结算一次；灰色浏览和参观看到最近一次同步的样子             | REQ-014、REQ-023                                                               |
| 安全与防作弊 | 资金、商品、等级和贸易结果由服务端校验；openid 加盐哈希存储；密钥与令牌不进仓库和日志                                        | REQ-021、REQ-024、`REVIEW.md`                                                  |
| 兼容性       | 微信小游戏 iOS/Android 真机竖屏（基础库兼容范围见 `apps/client/config/`）；服务端同时兼容当前与上一版协议和配置              | REQ-002、REQ-026                                                               |
| 成本         | 不超过 REQ-027 的上限：没有广告收入时 100 元/月，有收入后不超过上月广告收入；按 2026-12-21 新计费与 #25 实测重算，1000 日活约 143–150 元/月，100 元约撑 670–700 日活 | REQ-027、`data-model.md` 第 15 节、#25 |
| 维护能力     | 一人加 AI，运维尽量自动化                                                                                                    | `.docs/brief.md` 约束                                                          |

## 架构风格

微信云开发上的单入口模块化单体，加一个客户端和服务端共用的 TypeScript 规则库。服务器不持续模拟城市：城市的模拟和本城内部的买卖都在玩家手机上运行；服务端只校验、写入账记录、按地区算城市之间的货运和外地客人、按国家汇总全国需求，再处理接口期限和后台任务。资金由手机写，服务端只写入账记录；只有离线维护费（ADR-0025）和 30 天内付费改名费（ADR-0026）由服务端在事务里直接扣。详见 ADR-0002、ADR-0006、ADR-0025、ADR-0026。

## 系统上下文

```mermaid
flowchart LR
  player([玩家]) --> client[首席规划师小游戏]
  maintainer([维护者]) --> ops[云开发控制台]
  bots([机器人程序<br/>GitHub 定时任务]) --> cloud
  client --> cloud[微信云开发]
  ops --> cloud
  client --> wechat[微信平台：身份、分享、激励广告、订阅消息]
  wechat -->|广告回调| cloud
  cloud --> security[微信内容安全]
  cloud --> wechat
```

## 组件

```mermaid
flowchart LR
  client[apps/client<br/>Pixi 小游戏] -->|wx.cloud.callFunction| game[apps/server<br/>game 云函数]
  client -->|下载素材、地形文件、参观快照<br/>上传自己的存档和快照| storage[(云存储)]
  timer[定时触发器<br/>每分钟] --> game
  adcb[微信激励广告回调] -->|HTTP 访问服务| game
  bots[tools/bots<br/>每 30 分钟] -->|HMAC 签名| game
  game --> db[(云数据库)]
  game --> storage
  game --> security[内容安全]
  game --> notify[订阅消息]
  client -.共用.-> libs[libs/protocol、sim、terrain]
  game -.共用.-> libs
  bots -.共用.-> libs
```

| 组件             | 目录            | 技术栈                                           | 职责                                                             | 拥有的数据                       | 对外接口                                    | 依赖                                 |
| ---------------- | --------------- | ------------------------------------------------ | ---------------------------------------------------------------- | -------------------------------- | ------------------------------------------- | ------------------------------------ |
| 小游戏客户端     | `apps/client`   | TypeScript、PixiJS、@pixi/ui、@pixi/layout、Vite | 地图绘制、交互、本地模拟、离线补算、离线队列；构建网页版与微信版 | 本地存档（双份写）和没同步的操作 | 无                                          | `game` 云函数、云存储、微信 API      |
| 服务端           | `apps/server`   | TypeScript、微信云函数、esbuild                  | 身份、世界、地形、城市、货运和入账、运营                         | 见“数据”                         | `game` 云函数的 action、广告回调、定时 tick | 云数据库、云存储、内容安全、订阅消息 |
| 协议库           | `libs/protocol` | TypeScript、zod                                  | 接口定义、错误码和协议版本                                       | 无                               | 类型和校验器                                | 无                                   |
| 规则库           | `libs/sim`      | TypeScript、fflate                               | 手机模拟、服务端校验、存档/已核数据编解码和地区结算共用的规则    | 无                               | 函数、编解码器和配置表                      | `libs/protocol`                      |
| 地形库           | `libs/terrain`  | TypeScript、fflate                               | 河网骨架、地形生成（服务端）与独立轻量二进制编解码（`@city-link/terrain/codec`，两端共用） | 无 | 函数与编解码器 | 无 |
| 运维工具         | `tools/ops`     | Node.js ESM（复用根目录 `miniprogram-ci`）       | 维护者 CLI：经 HMAC 管理通道查费用估算、告警、开关与预算（不含留存脚本，见 REQ-028） | 无 | 无 | `game` 云函数（直调 / HTTP / 内存） |
| 机器人（计划中） | `tools/bots`    | TypeScript、云开发 Node SDK                      | 内测用：下载存档、无界面模拟、按规则造城、同步、上传             | 无                               | 无                                          | `game` 云函数、`libs/sim`            |

服务端模块：

| 模块       | 需求                                                                                                           | 拥有的集合和文件                                                                                                                      |
| ---------- | -------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `identity` | REQ-002、REQ-023（头像和昵称）、REQ-024、REQ-025                                                               | `player`、`player_openid`                                                                                                             |
| `world`    | REQ-011、REQ-017、REQ-023（好友）、REQ-039、REQ-048                                                            | `country`、`region`、`slot`、`gateway`、`slot_offer`、`invitation`、`friendship`                                                      |
| `terrain`  | REQ-033、REQ-034                                                                                               | `river_network`、地形文件                                                                                                             |
| `city`     | REQ-003 到 REQ-010、REQ-013、REQ-019、REQ-020、REQ-021、REQ-022、REQ-035、REQ-040、REQ-041、REQ-045 到 REQ-047 | `city`、`city_inbox`、`city_summary`、`city_snapshot`、`border_pair`、`sync_audit`、完整存档、已核数据、参观快照                      |
| `trade`    | REQ-014、REQ-015、REQ-016、REQ-019（离线收益）、REQ-027、REQ-036、REQ-038、REQ-042                             | `region_result`、`national_demand`、`foreign_market`、`credit`、`credit_counter`、`ad_grant`、`free_grant`、`offline_claim`、`reward` |
| `ops`      | REQ-026、REQ-027（开关、成本保护）、REQ-028、REQ-043、REQ-044                                                  | `mail`、`wx_notify_quota`、`job_queue`、`ops_switch`（含预算、成本估算与告警状态，ADR-0029）                                          |

模块只通过公开接口互相调用，不直接读写其他模块的集合。表的字段和 `_id` 规则见 `.docs/design/data-model.md` 和它的附录。留存和来源看微信小游戏后台自带的数据分析，“第一笔税用了多久”用微信自定义事件上报，服务端不另存（REQ-028）。

## 技术选型与决策点

- **语言与包管理**：全仓库统一 TypeScript 与 pnpm workspace 单仓库（精确版本写在 `package.json`、`pnpm-workspace.yaml` 与 `pnpm-lock.yaml`；CI 锁定 Node `26.13.1`）。
- **任务运行器**：仓库根目录使用 `Task`（`Taskfile.yml`，CI 锁定 `3.54.0`），以固定 kebab-case 命令名包装全部本地开发、静态检查、测试与构建命令（详见 ADR-0011）。
- **客户端构建与渲染**：Vite 构建网页版（`--mode web`）和微信小游戏版（`--mode wx`）；PixiJS 8 负责 2.5D 等距渲染，配合 `@pixi/ui` 和 `@pixi/layout`（ADR-0003、ADR-0004、ADR-0010）。
- **服务端打包与数据访问**：esbuild 打包单入口 `game` 云函数；Repository 模式隔离微信云开发 SDK 与本地内存实现（ADR-0005、ADR-0006）。
- **视觉回归**：Playwright 在官方锁定版本 Docker 容器中渲染与比对基准截图（ADR-0008）。

## 各组件依赖库

版本号只保存在各 `package.json`、`pnpm-workspace.yaml` 和 `pnpm-lock.yaml` 中，此处仅列直接依赖的名称、用途与许可证。

### 仓库根目录（开发与发布工具）

- `typescript` — TypeScript 编译器与类型检查（Apache-2.0）
- `eslint` — JavaScript/TypeScript 代码静态检查（MIT）
- `@eslint/js` — ESLint 官方基础规则集（MIT）
- `typescript-eslint` — TypeScript ESLint 解析器与规则集（MIT）
- `prettier` — 代码与文档格式化（MIT）
- `dependency-cruiser` — 分层依赖架构规则检查（MIT）
- `miniprogram-ci` — 微信小游戏上传体验版与云函数部署 CLI SDK（MIT）

### `apps/client`

- `pixi.js` — 2D/2.5D WebGL 渲染引擎（MIT）
- `@pixi/ui` — PixiJS 交互控件库（MIT）
- `@pixi/layout` — PixiJS 布局引擎（MIT）
- `yoga-layout` — Flexbox 布局计算内核（MIT）
- `vite` — 开发服务器与双端（web / wx）构建打包（MIT）
- `vitest` — 单元测试框架（MIT）
- `@playwright/test` — 网页版视觉快照与端到端浏览器测试（Apache-2.0）
- `minigame-api-typings` — 微信小游戏运行环境类型定义（MIT）
- `@types/node` — Node.js 构建脚本类型定义（MIT）

### `apps/server`

- `wx-server-sdk` — 微信云开发服务端数据库、存储与云函数 SDK（MIT）
- `esbuild` — 云函数单包构建工具（MIT）
- `vitest` — 单元测试框架（MIT）
- `@types/node` — Node.js 类型定义（MIT）

### `libs/protocol`

- `zod` — 运行时接口 Schema 校验与类型推导（MIT）
- `vitest` — 单元测试框架（MIT）

### `libs/sim`

- `fflate` — 完整存档与已核数据文件纯 JS 同步 gzip 压缩与解压（仅用 `gzipSync` / `gunzipSync`，无 DOM / `eval` / wasm，兼容微信小游戏、浏览器内存后端与云函数；详见 ADR-0012）（MIT）
- `vitest` — 单元测试框架（MIT）

### `libs/terrain`

- `fflate` — 地形文件纯 JS 同步 gzip 压缩与解压（仅用 `gzipSync` / `gunzipSync`，无 DOM / `eval` / wasm，兼容微信小游戏与浏览器内存后端）（MIT）
- `vitest` — 单元测试框架（MIT）

## 代码结构与分层

| 层                            | 职责                                                                                   | 可以依赖                                        | 测试规则                                                |
| ----------------------------- | -------------------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| `libs/protocol`               | 接口和事件的 zod 定义、错误码、协议版本                                                | 不依赖其他层                                    | 单元测试覆盖 Schema 校验与边界错误码                    |
| `libs/sim`                    | 纯函数规则和配置表：造价、生长、人和岗位、交通、本城市场、地区结算的分配、校验的上下限 | `libs/protocol`                                 | 单元测试覆盖所有判定表、确定性哈希与边界条件            |
| `libs/terrain`                | 纯函数地形和河网生成（只在服务端开地区任务运行）与独立轻量二进制编解码入口 `@city-link/terrain/codec`（手机仅引用该编解码入口读地形文件，严禁引用生成器） | 不依赖其他层 | 单元测试覆盖可建面积、河网连通、边界贴合与编解码往返 |
| 客户端 `platform`             | 微信和网页适配：画布、输入、存储（微信大缓存与地形文件放 `wx.env.USER_DATA_PATH`）、网络、临时文件下载、分享卡片与启动邀请参数、广告、订阅消息、运行版本读取与自定义事件上报（ADR-0028） | `libs/protocol` | 网页适配测单元测试；微信专有能力在开发者工具与真机验证 |
| 客户端 `net`                  | 调用接口、离线队列、按批次同步                                                                                                                               | `platform`、`libs/protocol` | 单元测试使用假传输层测重试与批次幂等 |
| 客户端 `game`                 | 本地城市状态、模拟调度器、离线补算、交互流程                                                                                                                 | `net`、`libs/sim`、`libs/terrain` 的类型与 `@city-link/terrain/codec` | 单元测试覆盖状态机与离线补算 |
| 客户端 `render`               | Pixi 按 16×16 分块绘制地图、单张 2048×2048 预画分块图集、邻居 4 倍降采样灰色画面、建筑和线路 | `game` 的只读状态、`platform`                   | 单元测试覆盖视野分块与缩放阈值；视觉快照回归（Playwright 容器）验证渲染与效果页 |
| 客户端 `ui`                   | 主界面顶栏/底栏、三类浮层（气泡、小卡、整屏）与返回层叠、空状态/等待与失败统一组件           | `game`、`render` 的展示接口                     | 视觉快照回归与交互状态测试                              |
| 服务端 `handler`              | 入口路由、身份、会话、校验、限流                                                       | `modules/*/service`、`libs/protocol`            | 单元测试覆盖鉴权、Schema 拒绝与错误码映射               |
| 服务端 `modules/*/service`    | 业务规则的编排；计算放在 `libs/sim`                                                    | 本模块 repository、其他模块的公开接口、`libs/*` | 单元测试使用内存 repository 覆盖幂等与事务流            |
| 服务端 `modules/*/repository` | 数据访问接口                                                                           | 不依赖 service                                  | 由适配器测试契约                                        |
| 服务端 `adapters`             | 云开发和内存两套 repository 实现                                                       | repository 接口                                 | 内存适配器跑单元测试；云开发适配器在真云环境验证（#25） |

依赖规则由 `dependency-cruiser`（`scripts/arch-check.mjs`）强制检查。`libs/*` 不能依赖 Pixi、`wx` 或云开发 SDK。各目录详细规范见 `.claude/rules/`。

**共用规则的确定性**：两端都要算的规则只用整数和定点数，不用三角函数、`pow`、`exp`、`log` 这类浮点函数和 `**` 指数运算，也不用 `Math.random` 和 `Date`、不读本地时间，由 `eslint.config.mjs` 针对 `libs/sim/src/**/*.ts`（排除 `*.test.ts`）强制禁用。伪随机用 32 位整数发生器，种子是“城市种子 + 楼的编号 + 第几次生长”，遍历一律按编号顺序。跨引擎金标准测试：同一组共用规则的输入，在 Node（`test-unit` Vitest）、浏览器 Chromium 与 WebKit（`test-visual` Playwright Docker 容器）及真机上算出的 SHA-256 哈希完全一致（#24 已通过 Node / Chrome / iPhone 13 Pro 6/6 金标准一致校验，安卓真机复核登记至 #45；详见 ADR-0015）；不一致就找出用了浮点的规则改成定点数。

## Deployment targets

本项目无独立预发布（staging）环境，仅设 `production` 一个部署目标（详见 ADR-0007）。

| 目标名称     | 部署位置与方式                                                                                                                                                                                                                                                                 | 地址                                             | 使用的资源                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `production` | 微信小游戏平台（AppID `wx6d2720f10f885207`）+ 微信云开发（环境 `cloud1-d4g50k8p5a564b091`）。由 `/deploy production` 手动触发 `.github/workflows/deploy.yml`：构建并调用 `miniprogram-ci` 部署 `game` 云函数、上传微信体验版；提审与正式发布由维护者在微信公众平台后台手动完成 | 无（微信小游戏由微信客户端分发，无公开 Web URL） | 微信云开发环境 `cloud1-d4g50k8p5a564b091`（云函数 `game`、云数据库、云存储；开发期免费环境，公开测试前转付费，月预算上限 100 元或上月广告收入） |

```mermaid
flowchart TB
  dev[本地浏览器 + 内存后端] --> trial[微信体验版]
  trial --> prod[微信线上版]
  trial --> env[(唯一的云开发环境)]
  prod --> env
  bots[机器人：GitHub 定时任务] --> env
```

- **发布与部署解耦**：`/release` 通过 `release/<version>` PR 更新 `VERSION`、`CHANGELOG.md` 和各包 `version` 字段；该 PR 合并到 `main` 后由 `.github/workflows/release.yml` 自动打 `v<version>` 标签并创建 GitHub Release。部署通过 `/deploy production` 手动触发 `.github/workflows/deploy.yml` 并传入目标与版本号执行，不再由推标签自动部署。
- **回滚**：线上问题优先前向修复（`fix` issue → `/release` → `/deploy production`）；紧急情况可通过 `/deploy production` 指定上一稳定版本标签重部署云函数，并在微信后台回退小游戏线上版本。
- **停机与内测清理**：公开发布前须将免费云环境转为付费环境（免费环境发布后第 15 天到期）；内测世界在正式发布前整体清空，国家从 1 重新生成。

## 数据与数据迁移

| 数据                         | 主人                 | 存储                                                  | 一致性                                                                                                           | 保留期                                                                                            |
| ---------------------------- | -------------------- | ----------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| 玩家身份、昵称和头像         | identity             | `player`、`player_openid`                             | 强一致；第一次进入时在事务里建，撞 `_id` 的一方重读；协议 v16 新增 `account.completeConnectGuide` 幂等置 `player.guide_connect_done = true` 并在 `enter` / `session.resume` 下发 `guideConnectDone` 与 `ops_switch.tutorial_enabled`（ADR-0028） | 注销时删                                                                                          |
| 国家、地区、位置、口岸       | world                | `country`、`region`、`slot`、`gateway`                | 位置占用以 `slot.city_id` 为条件更新；留位过期在读的时候判断                                                     | 长期                                                                                              |
| 留位、位置预览、邀请、好友   | world                | `slot_offer`、`invitation`、`friendship`              | 强一致，条件更新；开局留位与邀请留位合并计入每人 3 个上限（ADR-0027）                                                             | 留位 30 分钟、邀请卡 3 天，过期的由每日维护删                                                       |
| 河网和地形                   | terrain              | `river_network`、云存储的地形文件                     | 按国家的 terrain_version 生成后不变；手机按版本缓存                                                              | 旧版本的文件保留                                                                                  |
| 城市                         | city                 | `city`                                                | 同步以 sync_seq 为条件更新；带旧会话的同步被拒绝                                                                 | 在用的城市在玩家 30 天没打开游戏时结束；历史城市保留到玩家永久删除，或玩家 180 天没上线时自动清掉 |
| 完整存档                     | city（手机写）       | 云存储                                                | 有改动时每 5 分钟上传，退后台和当场确认的操作后也传；重建基线只认 `city.save_hash`                               | 城市结束时删                                                                                      |
| 已核数据                     | city（只有云函数写） | 云存储 `verified/<city_id>/<sync_seq>`                | 每次同步一读一写一删旧                                                                                           | 城市结束时删                                                                                      |
| 参观快照、灰色浏览的干线     | city                 | 云存储的参观快照（`CTVS v1`：`visit/<city_id>/<sync_seq>.bin.gz`，ADR-0026）、`city_snapshot` | 每个游戏日、退后台与收到 `CITY_ENDED` 时由手机上传并通过 `city.registerVisit` 登记，有变化才写；`city.neighbors` 只读返回四邻（含跨地区口岸）`slot` 地形文件标识与 `city_snapshot` 干线/头像摘要；协议 v15 `city.visit` 校验同区/四邻灰色浏览或好友/本人关系后签发限时临时下载链接（`cloud.getTempFileURL`，ADR-0027） | 跟着城市；历史城市保留结束那一刻的 |
| 接口和期限                   | city                 | `border_pair`                                         | 以 version 为条件更新；改 `city.running_port` 的事务以读到的值为条件；协议 v10 提供 `border.list` / `border.checkEdge` 只读查询（见 ADR-0022） | 两边都没有线头、也没有期限时删                                                                    |
| 城市摘要和收件箱             | city                 | `city_summary`、`city_inbox`                          | 摘要只在新游戏日的第一次同步、影响别人的字段变了、城市结束时写，带 sync_seq，存着的比这次旧、而且没标 ended 才写 | 城市结束时摘要标 ended，结算从此跳过它                                                            |
| 校验记录                     | city                 | `sync_audit`                                          | 每游戏日一行                                                                                                     | 注销时删                                                                                          |
| 地区结算、全国需求、外国市场 | trade                | `region_result`、`national_demand`、`foreign_market`  | 写 region_result 就是提交点；国家汇总用最新一份，不等；协议 v11 在 `city.sync` 响应 `regionResult` 增量下发分档售出率、地区均值、逐口货量/过路费、过境流向与主要去向（见 ADR-0023） | region_result 保留最近 3 天（由每日维护清理）                                                     |
| 入账                         | trade                | `credit`、`credit_counter`、`offline_claim`、`reward` | `_id` 是“来源:来源编号”，天然防重；seq 不留空洞；离线维护费在盖章时直接从城市资金扣，协议 v13 用 `offline.collect` 记下玩家收下了哪张离线记录（见 ADR-0025）                                                                  | 已计入超过 7 天的 credit 删掉                                                                     |
| 激励广告和直接领取           | trade                | `ad_grant`、`free_grant`                              | `transaction_id` 唯一；`free_grant` 的 `_id` 带日期和次数；协议 v12 新增 `ad.begin` / `ad.complete` / `ad.freeClaim` / `ad.status` 与 HTTP `adCallback`，支持退路（默认）与 SSV 双模式，且两者的加速记录共同计入工期核验（见 ADR-0024） | 注销时去掉 player_id                                                                              |
| 站内信和订阅额度             | ops                  | `mail`、`wx_notify_quota`                             | 写信时给收信玩家的 city_inbox.mail_version 加一                                                                  | 已读、已解决的信 30 天后删，待处理和未领取的不删                                                  |
| 分段任务、运营开关与成本告警 | ops                  | `job_queue`、`ops_switch`                             | 以 lease_until 和 owner 取租约；开关在实例里缓存 60 秒；成本预算、免费环境到期配置、每日成本估算与活动告警按固定键复用 `ops_switch`（ADR-0029） | 长期                                                                                              |
| 素材包                       | 客户端发布流程       | 云存储                                                | 版本化，不可变                                                                                                   | 仓库可重建                                                                                        |

存放原则（ADR-0006）：服务端要读的字段放云数据库；地形、完整存档、已核数据和参观快照放云存储文件；只有手机用的状态（引导进度、看过的“新”标签、最近日账、月度统计）只放在完整存档里。资金由手机写，只有离线维护费在结离线段时（ADR-0025）和 30 天内付费改名费在 `city.rename` 事务里（ADR-0026）由服务端直接扣：服务端往 `credit` 里写入账记录，手机按 seq 顺序计入；核不上时服务端返回调整量，手机当作一笔更正静默计入。

注销由 `account.delete` 在事务内立即将 `player.status` 置 `deleting`、删除 `player_openid` 映射、触发在用城结束并入队 `job_queue` 的“注销”任务分步删掉该玩家的全部数据（含释放未过期邀请占用的 `slot` 留位、删除 `invitation` / `friendship`）并匿名化 `ad_grant` / `free_grant`，不设撤回期，确认后立刻重进即为新玩家（`.docs/design/data-model.md` 第 8 节、ADR-0026、ADR-0027）。每日维护按阶段游标分步运行：30 天未上线结束城市、180 天未上线清理历史城市、清理过期信件/留位/邀请/旧入账、更新外国市场与 3 天前地区结算，并对账一次：city 和 slot 互相指向、`player.city_id` 指向在用的城市、`border_pair` 的城市字段和 slot 一致，不一致以 slot 为准修正。备份用平台备份，个人版有没有数据回档待 #25 核实。

**数据迁移策略**：

| 数据类型               | 迁移方式                                                    | 执行位置与规则                                                                                                              |
| ---------------------- | ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------- |
| 云数据库集合结构与索引 | 增量演进（先加后删，分两次发布）                            | 微信云数据库为文档型无模式库，字段采用向前兼容的先增后删策略（`city` 新增可选 `visit_file`、`population`、`end_step`，#40 新增 `invitation` 与 `friendship` 集合及其索引，旧文档缺省安全兼容）；索引与集合变更随部署脚本执行，回滚云函数无需回滚数据 |
| 玩家本地与云端存档与快照文件 | 增量读取兼容（按 `schema_version` / `config_version` 升级） | 存档头携带 `schema_version`（当前 `CTSV v7`，向后兼容读取 `v1` 到 `v6`；已核数据保持 `CTVF v1`；参观快照采用独立只读二进制格式 `CTVS v1`，见 ADR-0015 到 ADR-0018、ADR-0021 到 ADR-0026）和 `config_version`，客户端与云函数读取旧格式时按版本号顺次转换；服务端同时兼容当前与上一版配置 |
| 地形文件与素材包       | 按版本不可变生成（无需原地迁移）                            | 按 `terrain_version` 和素材版本独立存放，旧版本保留                                                                         |

## 各组件运行方式

| 组件                                     | 本地开发                                                                                      | CI                                                                                     |
| ---------------------------------------- | --------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `apps/client`（网页版）                  | 本机 Node.js 运行 `task dev`（Vite 开发服务器 + 内存后端），无需 Docker                       | `task build` 构建产物；`task test-visual` 在 Playwright 官方锁定镜像 Docker 容器中运行 |
| `apps/client`（微信版）                  | `task build` 生成 `apps/client/dist/wx`，用微信开发者工具和真机打开验证                       | `task build` 验证微信版打包                                                            |
| `apps/server`（`game` 云函数）           | 本地测试与网页版使用内存适配器（`apps/server/src/memory.ts`）；云环境联调在微信开发者工具进行 | `task test-unit` 使用内存适配器运行；`task build` 用 esbuild 打包                      |
| `libs/*`（`protocol`、`sim`、`terrain`） | 本机 Node.js + Vitest 运行                                                                    | `task test-unit`、`task typecheck`、`task lint`、`task arch`                           |
| 微信云开发（云数据库 / 云存储）          | 内存适配器替身；真实平台限制在微信开发云环境实测（#25）                                       | CI 不连接真实云环境；发布部署时由 `deploy.yml` 上传云函数                              |

## 静态检查

- **Git 钩子工具**：使用 Git 原生 `.githooks/`（克隆后执行 `git config core.hooksPath .githooks`），仅启用 `commit-msg` 钩子；不设 `pre-commit` / `pre-push` 钩子。
- **忽略路径**：在各工具自身配置中维护（ESLint `eslint.config.*`、Prettier `.prettierignore`、jscpd `.jscpd.json`、`dependency-cruiser` 配置）。

| 科目                        | 工具与命令                                      | 提交前            | PR 前 | PR CI（必需检查）                                          | 合并到 `main` 后 | 发布前 |
| --------------------------- | ----------------------------------------------- | ----------------- | ----- | ---------------------------------------------------------- | ---------------- | ------ |
| 格式检查                    | Prettier（`task format-check` / `task format`） | 代理自检          | 运行  | `format`                                                   | 运行             | 运行   |
| 代码检查                    | ESLint + typescript-eslint（`task lint`）       | 代理自检          | 运行  | `lint`                                                     | 运行             | 运行   |
| 架构规则                    | dependency-cruiser（`task arch`）               | 代理自检          | 运行  | `arch`                                                     | 运行             | 运行   |
| 类型检查                    | TypeScript `tsc --noEmit`（`task typecheck`）   | 代理自检          | 运行  | `typecheck`                                                | 运行             | 运行   |
| 重复代码                    | jscpd（`task duplication`）                     | 代理自检          | 运行  | `duplication`                                              | 运行             | 运行   |
| 编译与构建                  | Vite + esbuild（`task build`）                  | 代理自检          | 运行  | `build`                                                    | 运行             | 运行   |
| 提交与步骤检查              | `.github/scripts/check-commit-message.mjs`      | `commit-msg` 钩子 | 运行  | `commit-lint`（含 Step、文件范围、分支类型与 PR 标题检查） | —                | —      |
| AI 简化 / 正确性 / 安全审查 | 本地独立子代理（见 `AGENTS.md` 与 `REVIEW.md`） | —                 | 运行  | —（CI AI 审查为无）                                        | —                | —      |

说明：按项目当前范围，不启用代码安全扫描、依赖漏洞扫描、密钥泄漏扫描、许可证扫描或容器配置扫描。

## 测试

| 科目         | 工具与命令                                                                           | 覆盖的指标 / 需求                                                | 提交前       | PR 前（本地范围）                                                 | PR CI（必需检查）                                                                               | 合并到 `main` 后 | 发布前 |
| ------------ | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------- | ------------ | ----------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ---------------- | ------ |
| 单元测试     | Vitest（`task test-unit`）                                                           | 协议校验、共用规则确定性（含 Node 侧金标准哈希）与逻辑、地形算法、服务端编排与内存适配器 | 改动组件运行 | 全量（轻型）                                                      | `test-unit`                                                                                     | 运行             | 运行   |
| 视觉快照回归 | Playwright Docker 容器（`task test-visual`；更新基准图用 `task test-visual-update`） | 客户端画面与效果页回归（ADR-0008），以及 Chromium 与 WebKit 跨引擎金标准一致性校验（ADR-0015） | 改到画面时   | 仅改到画面/客户端时运行（本机内存受限时可由 CI 兜底并在 PR 说明） | `test-visual`（仅在 `apps/client/`、`apps/server/`、`libs/`、依赖/构建配置或视觉脚本变更时执行，其余在 job 内通过 `if:` 跳过并报成功） | 运行             | 运行   |

- **未启用的测试科目及原因**：
  - 组件测试：客户端画面由 PixiJS 渲染，单场景渲染由视觉快照回归覆盖。
  - 单元测试的耗时与共用数据：量耗时的测试命名为 `*.perf.test.ts`，单独分组，等其他测试跑完再逐个文件运行，多次取最快值；初始地区的地形由 vitest 的 `globalSetup` 生成一次，服务端和客户端的测试进程共用。
  - 集成测试：微信云数据库和云函数无本地替身，适配层在单元测试中以内存实现验证，真实云行为在微信开发者工具与真机实测（#25）。
  - 契约 / 端到端 / 交付 / 安全 / 迁移测试：小游戏由微信审核分发，且无独立后端多服务或自动化端到端操作脚本；当前不设对应自动化测试。
  - 性能与负载测试：帧率 30、离线补算 5 秒、主包 4MB 与云费用上限由真机探针（#24）和云开发实测（#25）验证，暂无自动化负载脚本。
- **CI 分钟数**：本项目为 GitHub 公开仓库，标准 Linux runner 分钟数无限制。

## 审查标准、AI 审查与风险规则

- **审查标准**：维护在根目录 `REVIEW.md`（评论语言为简体中文，涵盖作弊防护、幂等一致性、共用规则确定性、协议版本兼容、微信运行限制、性能与费用、分层与设计一致性、防补丁味与证据要求）。
- **PR 前本地 AI 正确性审查级别**：`high`。每次开 PR 前依次执行简化审查、正确性审查（`high`）与安全审查（三代理对应方式见 `AGENTS.md`）。
- **CI AI 审查员**：无（不使用云端 `claude-review` 或 `security-review` 工作流，避免 CI 密钥与外部额度依赖）。
- **风险规则**：维护在 `.github/risk-rules.txt`，由 `.github/workflows/ai-review.yml` 中的 `risk` job（读取目标分支规则）判定 `risk:low` / `risk:medium` / `risk:high`：
  - `[high]`：流程与检查配置（`.github/**`、`.githooks/**`、`.claude/**`、`Taskfile.yml`、`renovate.json`、`AGENTS.md`、`CLAUDE.md`、`REVIEW.md`、`.jscpd.json`、`eslint.config.*`、`tsconfig.base.json`、`pnpm-workspace.yaml`、`scripts/**`）、视觉基准图（`**/*-snapshots/**`）、发布与构建配置（`apps/client/config/**`、`apps/client/vite/**`、`apps/client/vite.config.ts`、`apps/server/cloud/**`、`apps/server/scripts/**`）、微信适配（`apps/client/src/platform/wx/**`）、服务端核心业务与协议（`apps/server/src/handler/**`、`apps/server/src/adapters/cloudbase/**`、`apps/server/src/modules/{identity,trade,city}/**`、`libs/protocol/**`）、环境密钥文件（`**/.env*`）；`release/*` PR 恒为高风险。
  - `[low]`：`.docs/**`、`**/*.md`、`**/*.txt`、`LICENSE`；从 `main` 回合并恒为低风险。
  - 其余路径为 `medium`。
  - 中/高风险 PR 必须带 `human-reviewed` 标签方可通过 `risk-gate`；新提交推送时自动撤回 `human-reviewed` 标签。

## 依赖更新

- **当前工具**：Mend Renovate GitHub App（根目录 `renovate.json`，详见 ADR-0014），基于 `config:recommended` 与 `helpers:pinGitHubActionDigests`，每周调度并设置 3 天发布冷却（`minimumReleaseAge: "3 days"`）。
- **管理范围与分组**：管理 `npm` 依赖、`github-actions`、CI `node-version`（仅 LTS）与 `packageManager`（`pnpm`）；按 `actions`、`typescript-toolchain`（`typescript`、`typescript-eslint`、`@typescript-eslint/*`、`dependency-cruiser`）、`minor-and-patch-prod`（生产运行依赖小版本/补丁）和 `minor-and-patch`（开发与目录依赖小版本/补丁）分组；常规大版本单独开 PR，`typescript` 暂通过 `allowedVersions: "<7"` 拦截 7.x（对应长期挂起 issue #63）。
- **提交与 PR 格式**：启用 Conventional Commits，生产运行依赖（`dependencies`）使用 `fix(deps)`，其余开发、构建、运行时与 CI 依赖使用 `chore(deps)`。
- **安全警报**：保留 GitHub Dependabot 安全警报（alerts）供 Renovate `vulnerabilityAlerts` 统一开安全 PR，停用 Dependabot 版本更新与安全更新自动 PR 以避免重复。
- **版本锁定**：第三方 GitHub Actions 锁定完整 commit SHA，Node 与 `@playwright/test` 锁定精确版本号，均由 Renovate 定期提出更新 PR；`Task`（`arduino/setup-task` 的 `version` 输入）锁定精确版本号并按需手动更新（Renovate 默认不内置识别该输入，需要时再按 ADR-0014 补充 `customManagers`）。

## 平台设置、应用、环境变量与密钥

### GitHub 分支规则与仓库设置

- **受保护分支**：`main`（Ruleset `protected-branches-review`）。
- **必需状态检查**：`format`、`lint`、`arch`、`typecheck`、`duplication`、`build`、`test-unit`、`test-visual`、`commit-lint`、`risk-gate`。
- **最新分支要求**：开启 `strict_required_status_checks_policy`（合并前分支必须包含最新 `main`）。
- **评论线程解决**：开启 `required_review_thread_resolution`。
- **允许的合并方式**：仅 `squash`。
- **远程 issue 分支保留**：关闭合并后自动删除（`delete_branch_on_merge: false`），保留远程分支记录。
- **平台标签**：`type:feature`、`type:fix`、`type:refactor`、`type:maintenance`、`type:ops`、`type:spike`、`size:S`、`size:M`、`size:L`、`size:XL`、`risk:low`、`risk:medium`、`risk:high`、`human-reviewed`。
- **平台应用**：安装 Mend Renovate GitHub App（用于依赖自动更新，详见 ADR-0014）；保留 GitHub Dependabot 安全警报（alerts）供 Renovate 读取，关闭 Dependabot 版本更新与安全更新自动 PR；不安装 CI AI 审查应用。

### 环境变量与密钥

| 名称                                                  | 用途                                                 | 所属环境                            | 来源                                     |
| ----------------------------------------------------- | ---------------------------------------------------- | ----------------------------------- | ---------------------------------------- |
| `MINIPROGRAM_PRIVATE_KEY`                             | 微信小游戏 `miniprogram-ci` 代码上传与云函数部署私钥 | GitHub Environment `production`     | 用户在微信公众平台生成后提供（#22 接入） |
| `OPENID_HASH_SALT`                                    | 计算 `player_openid._id` 的 openid HMAC-SHA256 盐值，并派生 `wx_notify_quota.openid_enc` 的 AES-256-GCM 加密密钥（见 ADR-0022） | 微信云函数 `game` 环境变量          | 随机生成（#22 接入，#35 复用）            |
| `TICK_BUDGET_MS`                                      | `tick` 定时任务单次耗时预算（毫秒，默认 `1800`，兼容免费版 3 秒超时；升级 60 秒套餐后可调至 `40000`） | 微信云函数 `game` 环境变量          | 默认值内置，按套餐在控制台调整（#27 接入） |
| `OPEN_REGION_BATCH_SIZE`                              | 开地区分段任务每次生成的地形块数（默认 `1`，兼容免费版 3 秒超时；升级 60 秒套餐后可调至 `4`）         | 微信云函数 `game` 环境变量          | 默认值内置，按套餐在控制台调整（#27 接入） |
| `WX_SUBSCRIBE_TMPL_BORDER` / `WX_SUBSCRIBE_TMPL_BANKRUPT` | 微信服务通知双模板 ID（线头期限提醒、破产保护提醒；未配置时安全跳过真实云调用，详见 ADR-0022） | 微信云函数 `game` 环境变量          | 维护者在微信公众平台申请模板后填入（#35 接入，#45 启用） |
| `AD_CALLBACK_TOKEN` / `AD_CALLBACK_AES_KEY`           | 微信激励广告服务端回调（`adCallback`）SHA-256 验签与 AES-256-CBC 解密密钥（可选；未配置时拒绝 SSV 回调，第一版默认走退路模式不依赖，详见 ADR-0024） | 微信云函数 `game` 环境变量          | 未来具备备案域名并开通流量主 SSV 后在微信公众平台后台生成并填入（#37 接入） |
| `ADMIN_HMAC_SECRET`                                   | 维护者与机器人无 openid 管理通道的 HMAC-SHA256 签名密钥（未配置时拒绝全部管理调用，见 ADR-0029） | 微信云函数 `game` 环境变量 + 维护者本机 / GitHub Secrets | 随机生成（#43 接入，#44 复用）           |
| `OPS_ALERT_WEBHOOK_URL`                               | 维护者运营告警可选 Webhook 地址（费用接近/超限、免费环境到期、结算延迟、任务失败；未配置时安全跳过，单次调用 ≤500 ms 超时，见 ADR-0029） | 微信云函数 `game` 环境变量          | 维护者按需提供（#43 接入，可选）         |
| `OPS_ENDPOINT_URL`                                    | `tools/ops` 通过 HTTP 访问服务调用管理通道时的可选地址（缺省走 `MINIPROGRAM_PRIVATE_KEY_PATH` 直调云函数，见 ADR-0029） | 维护者本机 / CI 环境变量            | 维护者按需提供（#43 接入，可选）         |

## 关键场景

### 开地区（REQ-011、REQ-033）

```mermaid
sequenceDiagram
  participant T as 定时触发器
  participant G as game 云函数
  participant D as 云数据库
  participant S as 云存储
  T->>G: tick（每分钟）
  G->>D: 按 (state, lease_until) 取“开地区”任务的租约
  loop 每段几个位置
    G->>G: libs/terrain 按全国坐标和河网生成地形，逐项验收
    G->>S: 写地形文件
    G->>D: 写 slot 的地形摘要，游标写进 payload
  end
  G->>D: 16 个位置都好了，region 设为开放
```

当前地区还剩 4 个空位时就预生成下一个地区；当前国家只剩最后一个地区可开时，预生成下一个国家。

### 新玩家进入和开局（REQ-002、REQ-011、REQ-025、REQ-039、REQ-040）

```mermaid
sequenceDiagram
  actor P as 玩家
  participant C as 客户端
  participant G as game 云函数
  participant D as 云数据库
  participant S as 云存储
  P->>C: 打开小游戏
  C->>G: enter（协议版本）
  G->>D: 按 player_openid 找玩家，没有就在事务里建
  G->>D: 按 (free, order_key) 取最前面的空位，跳过别人的留位，写 slot_offer 并留 30 分钟
  G-->>C: 服务端时间、位置预览
  C->>S: 下载这个位置和邻居的地形文件
  opt 看视频换位置
    C->>G: 广告确认后换出新的 slot_offer
  end
  P->>C: 取名
  C->>G: 开新城（名字先过内容安全）
  G->>D: 一个事务写 slot、player、city、city_summary、city_inbox、credit_counter、开局资金的 credit
  G->>D: job_queue 建“城市入住”任务（邻居的接口、给邻居的信、city_snapshot）
  G-->>C: 城市、开局资金、会话
  C-->>P: 新手引导
```

取名时位置已被别人占了，自动免费换成下一个空位。被邀请的玩家跳过预览和换位置，直接放在邀请人旁边留住的位置。新城有 3 天保护期。

### 在线同步（REQ-021、REQ-022）

```mermaid
sequenceDiagram
  participant C as 客户端
  participant G as game 云函数
  participant D as 云数据库
  participant S as 云存储
  C->>G: sync（batch_id、session_id、sync_seq、变了的楼、分区、道路、设施、摘要、资金和经验的变化、当场确认的操作）
  G->>D: 读 city（城市已不在用就返回“城市已结束”；上次盖章以后的写入没做完，就先照 last_batch_result 补做：补建离线记录、启动记下的城市结束任务、按清单重做当场确认的操作；核会话；同一批次按 last_batch_result 返回上次的结果）、读 city_inbox
  G->>S: 下载已核数据
  G->>G: libs/sim 增量核这次的变化（含道路、清森林、分区或建筑变更时按需读取不可变地形文件并做实例级有界 LRU 内存缓存），算税、资金、经验、学历与岗位上下限，截断得出调整量
  G->>G: 算出要建的离线记录（离线段撤掉手机临时记的税和维护费，扣离线维护费）、接口的新状态（上次没做完时重判全部接口）、当场确认的操作的检查结果、期限和破产判定、要转的过路费、要执行的广告、要写的摘要（只算不写）
  G->>D: 有新的地区结算就按 _id 读那份 region_result
  G->>S: 上传新的已核数据（文件名带新的 sync_seq）
  G->>D: 盖章：以 sync_seq 为条件更新 city（含最近一张离线记录的编号），同时写 last_batch_result（调整量、要建的离线记录、要启动的城市结束任务、当场确认的操作清单，标记没做完）
  Note over G,D: 以下每个事务先读 city，sync_seq 已不是这次盖章写下的值、或城市已不在用，就停手
  opt 间隔超过离线门槛
    G->>D: 建 offline_claim 和离线收益的 credit
  end
  G->>D: 过路费满 1 小时转成一笔 credit（写进去才扣 toll_pending），执行已确认的广告
  opt 接口状态变了，或清单里有接受的操作
    G->>D: 一个事务写 border_pair、给对方的 city_inbox 加一、写线头信、改 running_port；没写进去就重读再判，占不到接口或重跑检查通不过的记 cancelled_construction、给本城的 city_inbox 加一
  end
  opt 期限或破产保护到期
    G->>D: job_queue 建“城市结束”任务
  end
  G->>D: 需要时写 city_summary（存着的 sync_seq 比这次旧、没标 ended 才写）
  G->>D: 以 sync_seq 为条件把 last_batch_result 标成做完
  G->>S: 删旧的已核数据
  G-->>C: 服务端时间、调整量、新的 credit、离线记录、结算结果、当场确认操作的结果
```

服务端先读 city：城市已经不在用（结束中或历史），就不补做，直接返回“城市已结束”，手机出结束画面、不重试，进入游戏时也一样；还在用才读、核、算。盖章以前数据库里只做上一次中断留下的补做（本身防重），这次同步的东西一律盖章以后才写，盖章以前只上传新的已核数据文件。盖章就是以“城市在用、sync_seq 还是读到的值”为条件更新 city，本城自己的字段随这次更新一起写。条件更新失败时删掉刚传的文件、重读 city：城市已经不在用就返回“城市已结束”，不重来；还在用说明同时有另一次同步，3 秒内重来一次，再不行返回“请重试”。这两种情况除了补做什么都没写。修到边界、接线头、拆边界段、撤销线头这些当场确认的操作和一次同步合成一个请求，服务端先核完这批变化，再在最新的已核路网上检查，只读不写；接受的随这批变化一起盖章。last_batch_result 记新的 sync_seq、调整量、这次要建的离线记录、要启动的“城市结束”任务、当场确认的操作清单（每一项的种类、接口、方案或目标状态、当场的结果：接受，或者被拒和原因），和一个“盖章以后的写入做完没有”的标记；清单以外的接口状态、过路费和城市摘要不记。同一 batch_id 重发时按它返回上次的结果，当场确认的操作按清单原样回复，不从 border_pair 推断。

盖章成功以后才写离线记录、入账、接口、广告的执行、job_queue 的“城市结束”任务和城市摘要，这些写入按 `_id` 或防重键防重，重复写不会多出一份。每个事务先读 city，sync_seq 已经不是这次盖章写下的值，说明更新的同步盖了新章，就停手、什么都不写，留给新的那次按清单补；status 不是在用也停手：“城市结束”任务开始时，在把 status 改成结束中的同一次更新里把 sync_seq 加一，城市结束以后旧同步不再写。border_pair 只由当前盖章的那次或它的补做写，city_summary 带 sync_seq、存着的比这次旧而且没标 ended 才写，旧同步不会用旧数据覆盖新的，也不会覆盖城市结束时标的 ended。过路费的 credit 写进去才从 toll_pending 扣掉这笔。写 border_pair 的事务里同时给对方的 city_inbox 加一、写期限开始那一侧的线头信（按 `_id` 原地更新），要改的 city.running_port 也在这个事务里改，中断时这几样要么都写了、要么都没写，不会漏掉给对方的通知。清单里接受的操作写接口没写进去的，重读这份 border_pair：这一侧已经是这一项的目标状态（比如原来那次同步和它的重做同时在写），就算写成了，不取消、不退款。不是目标状态的，修到边界、接线头和补做一样把 `.docs/design/data-model.md` 第 9 节对应的整套检查重跑一遍，通过就再写；接口被对方抢先占了或检查通不过，才按服务端替你取消的工程全额冲减支出：同一个事务里记 cancelled_construction、给本城的 city_inbox 加一、把清单里这一项改成被取消并记下原因，响应带回这个原因：接口被对方抢先占了是“被对方抢先”，手机提示改接对方的接口；检查通不过是没通过的那一项检查，手机用对应的图标说明（`.docs/design/game-design.md` 第 9 节“修到边界前的检查”）。拆边界段、撤销线头和补做一样，再写一次目标状态，不会失败、不会取消。

函数在盖章以后中断时，下一次进入游戏或同步先看标记。城市还在用，就照 last_batch_result 补做：补建离线记录、启动城市结束任务、按清单逐项重做当场确认的操作，已经写进去的项跳过。修到边界和接线头重跑检查，通过就写接口的目标状态，通不过或占不到就按服务端替你取消的工程处理，给本城的 city_inbox 加一，让手机重读；拆边界段和撤销线头直接写目标状态，不会失败。城市已经不在用就不补，直接标成做完，返回“城市已结束”。其余的由这次同步按常规步骤做：它看到标记没做完，就重判本城全部接口、写城市摘要，过路费照 toll_pending 转，已确认的广告照常执行；这次同步写完才把标记改成做完。进入游戏和同一 batch_id 重发只补做、不改标记。sync_audit 是统计，不补，函数中断时少记一次可以接受。离线回来变化多时分批报，报完之前服务端按旧的已核数据封顶。手机进入城市以后立即同步一次；离开超过离线门槛时先补算完再同步。进入游戏时服务端按 city 上最近一张离线记录的编号读一次，玩家还没收下就带回，手机再出一次卡片（ADR-0025）。步骤的细节见 `.docs/design/data-model.md` 第 7 节。

### 接口期限（REQ-013、REQ-020）

```mermaid
sequenceDiagram
  participant T as 定时触发器
  participant G as game 云函数
  participant D as 云数据库
  T->>G: tick（每分钟）
  G->>D: 按 border_pair.next_due_at 查要处理的接口
  alt 该开始
    G->>D: 事务里改这一侧的 state 和 city.running_port，期限 7 天
  else 冻结到期还没接好
    G->>D: 改回在走，用剩余时长重算期限
  else 过了 1 小时宽限还没接好
    G->>D: 事务里再读一遍确认，启动“城市结束”任务
  end
```

tick 不发通知；每小时的通知任务按 next_due_at 查出 7 天内要处理的接口，按规则发微信服务通知。服务端出故障时，维护者打开“暂停全部接口期限”，关上时把暂停的时长加回每个期限。

### 地区结算和国家汇总（REQ-014、REQ-015、REQ-042）

```mermaid
sequenceDiagram
  participant T as 定时触发器
  participant G as game 云函数
  participant D as 云数据库
  T->>G: tick（每分钟）
  G->>D: 查 next_settle_at 已到的地区
  loop 每个地区，总共做满 TICK_BUDGET_MS（默认 1.8 秒）就停，没做完的下一分钟接着做
    G->>D: 以 next_settle_at 为条件加一个结算周期（租约）
    G->>D: 一次查询读出本地区的 city_summary
    G->>D: 读最新一份 national_demand 和 foreign_market
    alt 输入和上一份相同
      G->>D: 照抄上一份，按这次的游戏日写 region_result
    else 输入变了
      G->>G: 本地区、全国、外国依次分配，算售出比例、外地客人、过路费
      G->>D: 写 region_result（提交点）
    end
    G->>D: 收费城市的 city_inbox 原子加 toll_pending
  end
  G->>D: 第 D 天结束后半个游戏日，读各地区的 region_result，写 national_demand
```

8 小时内一座城市都没上线的地区跳过。结算周期默认一个游戏日，各地区的 settle_offset 让结算时刻错开。中途失败这一天就丢掉，手机沿用最近的结果。

### 激励视频（REQ-027）

协议 v12（兼容 v11，详见 ADR-0024）同时支持**退路模式（默认）**与 **SSV 回调模式**，由 `ops_switch.ad_mode` 控制：

- **第一版默认走退路（`ad_mode = 'fallback'`）**：按 #25 实测（个人主体无备案自定义域名且云函数冷启动 661–937 ms 易超微信 SSV 1 秒硬超时），客户端调 `ad.begin` 创建待确认 `ad_grant` 并播放广告，看完（`onClose(isEnded === true)`）后调 `ad.complete` 由服务端按玩家+用途+北京日期限次确认并执行；广告不可用（未配置 `apps/client/config/wechat.json` 的 `rewardedVideoAdUnitId`、基础库低于 `3.10.3` 或拉取失败）时走 `ad.freeClaim` 按天限次直接领取/执行（结束城市不限次）。
- **SSV 回调模式（`ad_mode = 'ssv'`）**：配置云函数环境变量 `AD_CALLBACK_TOKEN` 与 `AD_CALLBACK_AES_KEY` 后，微信回调经 HTTP 访问服务进入 `game` 云函数 `adCallback` 路径，完成 `echostr` 校验或 SHA-256 验签 + AES-256-CBC 解密并仅更新 `ad_grant` 单文档（1 秒内回包、按 `transaction_id` 幂等）；奖励在下一次请求（`ad.status` / `city.sync` / `enter`）或 `tick`（已确认超过 2 分钟兜底）中按目标防重执行。领钱在入账确认前仅于客户端内存显示“到账中”，不可花用、不计入红线判断、不入存档。

### 城市结束（REQ-020）

四种触发（30 天不上线 `inactive`、线头期限到期 `border_deadline`、破产保护到期 `bankrupt`、玩家在 K2 确认结束 `player_ended`）统一先原子进入结束中，再由 `job_queue` 的 `city_end` 任务按 `city.end_step`（1–6 步）可重入接力（`.docs/design/data-model.md` 第 8 节、ADR-0026）：1) `city.status` 改成 `ending`（同一次更新里 `sync_seq` 加一，盖过章、还在写的旧同步从此停手，冻结当前 `population`）→ 2) `city_summary` 标 `ended`，结算从此跳过它，同步也不再覆盖它 → 3) 逐份处理它的 `border_pair`（它这一侧清成“无”，对面正在接它的工程取消并全额退款，对面的期限重排，给邻居写信）→ 4) 清 `slot` 和 `player.city_id`，地区 `city_count` 减一回到开放 → 5) 删完整存档和已核数据（保留参观快照 `visit_file`）→ 6) `city.status` 改成 `history`。玩家主动结束（`end_city`）时当次请求内尽力直接推进完 6 步，超预算或冲突留给 `tick` 接力。邻居修到它边界上的高速线和铁路线留在原处，等新城市过了保护期后算对新城市的请求。协议 v14（兼容 v13）补充 `city.list`、`city.rename`、`city.deleteHistory`、`city.registerVisit`、`account.updateProfile` 与 `account.delete`。

## 横切关注点

| 方面             | 做法                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 认证授权         | 用云函数上下文的 openid，加盐哈希后作为 `player_openid` 的 `_id`，openid 本身不存、不发给客户端；每个请求校验城市属于调用者，广告的目标编号也一样；数据库安全规则拒绝客户端直接访问，全部数据经云函数；云存储里手机只能写自己的路径，已核数据和地形文件只有云函数能写；没有 openid 的调用（维护者、机器人）必须带用环境变量里的密钥算的 HMAC 签名                                                                                                                               |
| 配置和密钥       | 云函数环境变量和仓库 secrets：`OPENID_HASH_SALT`（openid 加盐哈希盐值）、广告回调的 Token 和 EncodingAESKey、HMAC 密钥、miniprogram-ci 私钥（只在 GitHub `production` environment secrets）；规则数值放在 `libs/sim` 的配置表（Q-006），两端读同一份，存档只存配置版本号                                                                                                                                                                                                    |
| 时间             | 所有时刻以服务端为准：进入和同步的响应带服务端时间，手机算偏移，在线时用单调时钟往前走，切后台回来按服务端时间偏移重校（#25 实测切后台几秒后 JS 挂起）；“天”按北京时间，云函数容器为 UTC+0，代码显式按 UTC+8 换算并配幂等键（如 `daily_maint_<YYYYMMDD>`）；服务端的结算和汇总按国家日历，城里的事按城市日历 |
| 共用规则         | 只用整数和定点数，lint 禁用浮点函数、随机数和本地时间；跨引擎金标准测试见“代码结构与分层”                                                                                                                                                                                                                                                                                                                                                                                       |
| 日志、指标、追踪 | 每个请求生成 requestId 写结构化日志，日志里 openid 只写 `openidHash`（严禁打印原始 openid 或密钥）；sync_audit 每游戏日记核了几次、截断了几次；ops 每日估算费用并监控地区结算延迟与 job_queue 失败重试，超过阈值时落持久化告警与日志并按需推 Webhook（ADR-0029） |
| 错误处理         | 错误码定义在 `libs/protocol`：会话过期、城市已结束、同步冲突、配置版本太旧、协议不兼容、截断、修线头被拒；可重试和不可重试分开；未知错误只返回 requestId                                                                                                                                                                                                                                                                                                                        |
| 限流和幂等       | 云函数实例内存滑窗限流（按 openid 哈希桶限制每玩家每分钟请求次数，默认 60 次/分钟，支持 `ops_switch` 动态调参并设桶数上限防内存膨胀，零额外数据库读写费用；详见 ADR-0013）；同步带 batch_id，同一批次重发时按 last_batch_result 返回上次的结果，当场确认的操作按记下的清单原样回复；盖章以后的写入没做完时，下一次进入游戏或同步先照 last_batch_result 补建离线记录、启动城市结束任务、重做当场确认的操作，其余接口和城市摘要由下一次同步重判、重写；盖章以后的事务看到 sync_seq 已被更新的同步盖过、或城市已不在用，就停手；入账按“来源:来源编号”防重；广告回调按 transaction_id 防重；直接领取按“玩家_用途_日期_第几次”防重 |
| API 版本         | 请求带协议版本，服务端兼容当前和上一版；过旧版本提示更新小游戏，协议不兼容时整屏只有“重启”                                                                                                                                                                                                                                                                                                                                                                                      |
| 功能开关         | `ops_switch`：暂停新玩家进入（仅限首城新玩家，已有玩家不受影响）、邀请开关、广告总开关与直接领取/每种用途每天次数/各视频触点禁用、新手引导、同步间隔（默认 2 分钟）、结算周期（默认 1 个游戏日）、结算总开关、暂停全部接口期限、最低客户端版本与维护模式；函数实例里缓存 60 秒，改了一分钟内生效（ADR-0029） |

## 定时任务

一个每分钟的定时触发器（7 位 cron `0 * * * * * *`），`tick` 按 `TICK_BUDGET_MS` 预算（默认 `1800 ms`，兼容免费环境 3 秒超时；升级 60 秒套餐后可调至 `40000 ms`）依次做下面几件事，到预算就停，没做完的下一分钟接着做（`.docs/design/server-impl.md` 第 7 节）。因云函数容器时区为 UTC+0 且偶发跳过整 1 分钟（#25 实测），小时与每日任务禁止判断精确分秒，统一在代码中显式换算北京时间（UTC+8）并用带日期/小时的幂等键防重：

1. 按 next_due_at 处理接口期限的开始、冻结到期和到期判定，不发通知。
2. 按 next_settle_at 做地区结算；地区结算不进 job_queue。
3. 国家汇总。
4. 已确认超过 2 分钟还没执行的 `ad_grant` 兜底执行。
5. job_queue 里的分段任务：开地区（每段按 `OPEN_REGION_BATCH_SIZE`，默认 1 块）、城市入住、城市结束、注销、每日维护。
6. 每小时按北京时间小时游标跑通知任务；每天北京时间 04:00 起（`beijingHour >= 4`）以 `daily_maint_<YYYYMMDD>` 幂等建当天的维护任务。

每日维护：30 天没上线的玩家的城市结束；180 天没上线的玩家的历史城市删掉；过期的站内信、留位、邀请和 slot_offer；7 天前已计入的 credit；外国市场的需求上限；对账。机器人在 GitHub 定时任务里每 30 分钟跑一次，不占云函数的定时触发器。

## 故障场景

| 故障                     | 用户看到什么                                             | 系统怎么处理                                                       | 怎么恢复                                             |
| ------------------------ | -------------------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------- |
| 云函数失败、超时或断网   | 城市名旁一个断网小图标，要联网的功能置灰，本地照常玩和造 | 操作按批次留在离线队列，指数退避重试；本地记的税和维护费只是临时的 | 恢复后自动同步，资金按秒平滑修正到服务端的数，不弹窗 |
| 服务器维护               | 顶部一条“维护中，预计 HH:MM 结束”，本地照常玩            | 维护者按需打开“暂停全部接口期限”                                   | 维护结束后自动同步；关掉暂停时把暂停的时长加回期限   |
| 另一台设备打开了同一座城 | 先打开的设备整屏“在另一台设备上打开了”                   | 带旧会话的同步被拒绝                                               | 点“在这台继续”重新拉存档，没同步的操作丢掉           |
| 同步冲突                 | 无感，最多一次重试                                       | 删掉刚传的已核数据，3 秒内重来一次                                 | 再失败返回“请重试”，下一次同步接着做                 |
| 上报超出上限             | 资金或经验平滑跳到新值                                   | 截断并记进 sync_audit，返回调整量                                  | 手机当作一笔更正计入                                 |
| 定时触发中断             | 期限、结算和后台任务推迟                                 | next_due_at、next_settle_at 和 job_queue 的游标都还在              | 恢复后接着做；期限受影响时维护者打开暂停开关         |
| 地区结算中途失败         | 城市之间的售出率晚一天更新                               | 这一天的结果丢掉，手机沿用最近 3 次结算的平均                      | 下一个结算周期自动恢复                               |
| 广告回调没来             | 按钮转一下后什么都没有，或“到账中”一直不变成正式资金     | 不执行奖励；已确认超过 2 分钟的由 tick 执行                        | 回调到了自动执行；做不到回调时走退路                 |
| 开地区慢或失败           | 新玩家稍等                                               | 提前一个地区预生成；分段任务重试，超过次数告警                     | 维护者处理后重跑                                     |
| 内容安全不可用           | 使用默认名“某某的城市”                                   | 保留默认名，之后允许改名                                           | 自动恢复                                             |
| 素材或地形文件下载失败   | 使用低清占位图，提示重试                                 | 分包重试，已缓存的继续使用                                         | 网络恢复后换上正式素材                               |
| 存档损坏或换手机         | 加载页“正在恢复你的城市”                                 | 从云端取存档，第一次同步走重建基线，资金用服务端记下的数           | 自动恢复                                             |
| 成本到上限               | 新玩家提示稍后再来                                       | 打开“暂停新玩家进入”并通知维护者；可以调长同步间隔和结算周期       | 调整上限后恢复                                       |
| 免费环境到期             | 服务不可用                                               | 上线前转为付费环境，到期前提醒维护者                               | 转付费后恢复                                         |
| 数据被写坏               | 个别玩家异常                                             | 关掉结算总开关，用平台备份回档                                     | 按备份恢复；每日维护以 slot 为准对账                 |
| 协议不兼容               | 整屏只有“重启”                                           | 拒绝旧版本请求                                                     | 玩家重启小游戏后更新                                 |

## 演进

- 日活持续超过 1 万或费用超过上限时：先调同步间隔和结算周期；再把地区结算拆成独立云函数，或迁到云托管；repository 接口让存储可以更换。
- 平台绑定：`platform` 和 `adapters` 隔离微信专有能力，以后可以做抖音小游戏或网页版。
- 内购（REQ-032）：资金的进账已经全部走服务端写的入账记录，接入时只增加支付模块和一种入账来源。
- 联盟和竞赛（REQ-030）：地区已是独立的数据单元，可以挂载地区级数据。
- 灾害（REQ-031）：`libs/sim` 预留事件入口，离线不触发。
- 10 级以后的内容（摩天楼、高铁）：等级表和配置表按版本扩展。
- Cocos Creator：ADR-0003 真机验证失败时，`libs/*`、`net` 和服务端可以保留，只换掉 `render`、`ui` 和 `platform`。

Last changed: #43 (2027-01-01)
