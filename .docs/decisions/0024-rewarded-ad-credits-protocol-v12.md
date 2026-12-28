# ADR-0024 激励视频双模式确认、入账防重与协议 v12 架构边界

- 状态：已接受
- 日期：2026-12-28
- 相关需求：#37、REQ-027、REQ-039、REQ-046

## 背景

Issue #37 落实全部 7 种激励视频用途（开局/开新城换位置、领资金、加速工程、离线收益翻倍、离线收益延长、升级奖励翻倍、结束城市）与广告不可用时的每日限次直接领取/执行，涉及三项架构边界：

1. **SSV 回调与第一版退路并存**：按 #25 实测与 ADR-0005，个人主体当前无已备案自定义域名且云函数冷启动 661–937 ms 易超微信 SSV 1 秒硬超时，第一版默认采用客户端 `onClose(isEnded === true)` 上报触发发奖 + 按天限次防刷的退路；但同时须完整落地 `adCallback`（GET `echostr` 校验、POST SHA-256 验签与 AES-256-CBC 解密、仅操作 `ad_grant` 一文档 1 秒内回包、`transaction_id` 幂等）及 `tick` 2 分钟兜底执行，使未来具备备案域名并开通流量主 SSV 后可经运营开关零改动切换。
2. **跨 Issue 客户端 UI 边界**：服务端 `trade` / `world` / `ops`、协议与客户端统一广告控制器须一次性完整支持全部 7 种用途及各自防重键（含 `offline_claim` 的 `doubled` / `extended` 事务置位与 `end_city` 入队结束任务），但 `B2` 离线收益卡片与 `K2` 结束确认整屏分别归属 #38 与 #39；客户端在 #37 中接入全部已有界面触点（A1/A1b 换位置、C1 领钱与 B6a 到账中 / B6b 广告不可用、建造缺钱气泡补钱、D8 工地加速、H1 站内信升级奖励翻倍），并为 #38 / #39 暴露统一广告控制器接口。
3. **数据格式、配置与密钥管理**：激励视频“到账中”资金仅存在于客户端会话内存中，服务端 `credit` 未入账前严禁消费、严禁计入红线判断、不写入完整存档；加速工程直接更新既有 `construction.finishAt` 字段，因此 `CTSV` 保持 v7、`CTVF` 保持 v1 不必升版；客户端广告位 ID 放入 `apps/client/config/wechat.json`（不写死在代码中），SSV 回调密钥作为云函数可选环境变量，不阻塞当前无备案域名阶段的部署。

## 候选方案

### 1. 激励视频确认链路与协议扩展

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 协议升至 v12（兼容 v11），新增 `ad.begin`、`ad.complete`（退路确认并执行，按天限次）、`ad.freeClaim`（广告不可用按天限次直接领取/执行）、`ad.status`（SSV 模式下按 `adGrantId` 查询执行结果）；云函数入口识别 HTTP `adCallback`（验签/解密/1 秒回包/`transaction_id` 幂等），`tick` 每分钟执行已确认超 2 分钟的 `ad_grant`；通过 `ops_switch` 的 `ad_mode`（默认 `'fallback'`）与 `ad_free_grant_enabled`（默认 `true`）控制 | 同时满足 #37 验收标准与 #25/ADR-0005 第一版可运行约束；未来开通 SSV 零代码改动切换 |
| 方案 B（未采纳） | 仅做退路接口，不做 `adCallback` 与 `tick` 2 分钟兜底 | 不满足 #37 验收项与回调重放/验签测试点 |
| 方案 C（未采纳） | 强制仅走 SSV 回调，不做退路 | 与 #25/ADR-0005 结论冲突，个人主体体验版无法跑通 |

### 2. 客户端触点范围

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | 服务端、协议与客户端统一 `RewardedAdController` 完整支持全部 7 种用途与防重；客户端 UI 接入所有已有画面触点（A1/A1b、C1/B6a/B6b、建造缺钱气泡、D8、H1），B2 与 K2 整屏留待 #38 / #39 直接调用控制器 | 边界清晰，避免提前做半成品 B2/K2 造成后续返工，且全部防重键与服务端执行链路在 #37 完整测透 |
| 方案 B（未采纳） | 在 #37 中顺带实现简化版 B2 / K2 页面 | 与 #38 / #39 的整屏设计和视觉稿重叠，后续需推翻重写 |

### 3. 存档格式、微信广告位配置与 SSV 密钥

| 方案 | 做法 | 优缺点 |
| --- | --- | --- |
| 方案 A（采纳） | `CTSV` 维持 v7、`CTVF` 维持 v1；`apps/client/config/wechat.json` 新增 `rewardedVideoAdUnitId`（默认 `""`，为空时微信端自动走 B6b 直接领取）；云函数新增可选环境变量 `AD_CALLBACK_TOKEN` 与 `AD_CALLBACK_AES_KEY`（未配置时拒绝 SSV 回调） | 零存档迁移风险，配置不硬编码，不阻塞当前尚未开通流量主 SSV 的部署流程 |
| 方案 B（未采纳） | 将 `AD_CALLBACK_TOKEN` 与 `AD_CALLBACK_AES_KEY` 纳入 GitHub `production` Secrets 并强校验 | 在尚未开通流量主 SSV 前阻塞部署与检查 |

## 决策

1. **协议 v12（兼容 v11）**：`PROTOCOL_VERSION = 12`，`MIN_PROTOCOL_VERSION = 11`。
   - 新增客户端动作：
     - `ad.begin`：按 `purpose` 与目标（`cityId` / `targetId`）校验归属、单玩家单条待确认约束及目标前置条件（如离线卡未翻倍/未延长、升级信未翻倍、工地存在、新开/重开处于选址态），创建 `pending` 态 `ad_grant` 并返回 `adGrantId`、`adMode`（`'fallback' | 'ssv'`）、`videoMoneyAmount`（服务端按 `max(sum(verified_tax_by_class) × 48, videoMoneyFloors[level - 1])` 计算）与 `freeGrantRemaining`。
     - `ad.complete`：在 `ad_mode === 'fallback'` 下接收客户端 `onClose(isEnded === true)` 上报，按玩家+用途+北京日期限次（与 `free_grant` 共用每日限次配置，结束城市不限次）确认并原子执行 `ad_grant`，返回执行结果（含新 `credit`、加速秒数、新 `SlotPreviewResult`、已更新的 `mail` / `offlineClaim` 标志、`freeGrantRemaining`）；在 `ad_mode === 'ssv'` 下不直接信任客户端完成信号，仅检查若已被 `adCallback` 确认则立即执行并返回结果，仍未确认则返回 `pending` 状态供客户端等待回调或下次同步带回。
     - `ad.freeClaim`：广告不可用（未配置广告位、基础库低于 3.10.3 或广告拉取/展示失败）且 `ad_free_grant_enabled === true`（`end_city` 不受开关和每日次数限制）时，以 `_id = "${player_id}_${purpose}_${beijingDate}_${seq}"` 原子占位（撞 `_id` 递增 `seq` 至每日上限）并直接执行对应用途。
     - `ad.status`：SSV 模式下轻量查询指定 `adGrantId` 当前状态，若已由 `adCallback` 确认为 `verified` 则立即按用途执行并带回结果（`enter` 与 `city.sync` 响应同样自动执行并带回 `executedAdResults`，避免客户端轮询风暴）。
   - 增量扩展既有响应（全部以可选字段保持兼容 v11）：
     - `enter`、`city.sync` 与 `slot.preview` / `slot.select` 响应附带 `adRuntime`（含 `adMode`、`freeGrantEnabled`、`freeGrantRemaining`、`videoMoneyAmount`、`disabledPurposes`），使 A1/A1b、C1、D8、H1 无需额外请求即可渲染正确按钮文案与剩余次数。
2. **云函数 `adCallback` 入口与安全边界**：
   - `apps/server/src/index.ts` 在无 `openid` 且为微信云开发 HTTP 访问服务事件时，识别 `adCallback` 路径并转交专用处理器（不经过普通玩家 RPC 鉴权与限流，避免误拒微信回调）。
   - `GET` 校验请求：校验 `signature = sha256(sort([AD_CALLBACK_TOKEN, timestamp, nonce]).join(''))`，通过后原样返回 `echostr`（纯文本 200）。
   - `POST` 回调请求：校验消息体签名（`sort([AD_CALLBACK_TOKEN, timestamp, nonce, encrypt])` 的 SHA-256），以 `AD_CALLBACK_AES_KEY`（43 位 Base64 + `=` 解码为 32 字节密钥，IV 取前 16 字节）做 AES-256-CBC 解密并校验 PKCS#7 填充与 4 字节网络序长度前缀；解析 `custom_data`（`adGrantId`）、`user_id`（`playerId`）与 `transaction_id`；仅操作 `ad_grant` 一文档以 `state === 'pending' && player_id === user_id` 条件更新为 `verified` 并写入唯一 `transaction_id`（微信重试按 `transaction_id` 幂等返回 `is_valid: true`），不读其他集合确保 1 秒内回包；任一校验失败（密钥未配置、签名错、解密错、记录不存在、玩家不匹配、`transaction_id` 冲突）一律拒绝并写不含敏感数据的结构化错误日志。
3. **`tick` 2 分钟兜底执行与服务端模块职责**：
   - `ops` `tick` 在国家汇总之后、`job_queue` 分段任务之前增加第 4 步：扫描 `ad_grant` 中 `state === 'verified' && verified_at <= now - 120_000` 的记录，按用途在预算内自动执行并标记 `executed_at`（含 `end_city` 自动入队 `city_end` 任务），防止玩家回调到达后关闭游戏导致奖励永久悬空。
   - `trade` 模块完整实现全部 7 种用途的执行与防重键：
     - `video_money`：金额由服务端按 `verified_tax_by_class` 四类之和 × `48` 与本级保底取大值计算，写入 `ad_money:<adGrantId>` 或 `free_grant:<freeGrantId>`；
     - `speed_up_construction`：写入 `result.speedupSec = 1800`（`ad_grant` 与 `free_grant` 均计入 `getConstructionAdSpeedups`，供同步工期核验汇总）；
     - `double_level_reward`：同一事务校验 `reward.player_id === playerId && !reward.doubled` 置位 `doubled = true` 并写入 `level_reward_double:<mailId>`（若尚未领取基础升级奖励，同时发放基础 `level_reward:<mailId>` 并标记站内信已解决）；
     - `double_offline` / `extend_offline`：同一事务校验 `offline_claim.city_id === cityId` 与 `!doubled` / `!extended`，原子置位并按设计公式写入 `offline_double:<offlineClaimId>` / `offline_extend:<offlineClaimId>`（已翻倍后再延长时，延长笔自动按双倍入账）；
     - `reroll_slot`：委托 `world` 在顺序最前 `4` 个未占且未被他人有效留位的空位中，新开局按 `terrain_score` 加权抽选、开新城（已有历史城）等权抽选，建立 30 分钟留位并维护最多 3 个最近看过留位；
     - `end_city`：校验城市归属且仍在用，委托 `ops` 幂等入队 `city_end` 任务。
   - `ops_switch` 新增可热更新运营键：`ad_mode`（`'fallback' | 'ssv'`，默认 `'fallback'`）、`ad_free_grant_enabled`（布尔，默认 `true`）、`ad_free_grant_limits`（按用途覆写每日上限）、`ad_disabled_purposes`（按用途临时关闭触点）；实例内缓存 60 秒。
   - 云数据库索引要求（登记至 #45 联调核对）：`ad_grant` 确认 `(player_id, state)`、`(state, verified_at)`、`(transaction_id)` 与 `(city_id, purpose, state)` 索引；`free_grant` 确认 `(player_id, date)` 与 `(city_id, purpose)` 索引。
4. **客户端平台适配与无新增依赖**：
   - `Platform` 接口新增 `showRewardedVideoAd(options)` 抽象：`platform/wx` 封装 `wx.createRewardedVideoAd`（读取 `config/wechat.json` 的 `rewardedVideoAdUnitId`，基础库 ≥ `3.10.3` 时在 `show()` 前调用 `setServerSideVerificationData({ customData: adGrantId, userId: playerId })`；基础库 < `3.10.3`、未配置 `adUnitId` 或广告拉取/展示失败时统一返回 `unavailable`）；`platform/web` 提供可控的网页端模拟实现（支持正常看完、中途关闭、广告不可用三态切换，供本地开发、单测与视觉快照验证）。
   - `CTSV` 维持 v7、`CTVF` 维持 v1；无新增第三方依赖库、无新部署目标、无新 CI 必需检查。

## 理由与代价

- **好处**：第一版无需备案域名即可按 ADR-0005 退路稳定运行，同时 SSV 验签解密、1 秒回包、防重放与 2 分钟兜底全部具备真实生产级实现与自动化测试；客户端通过单一 `Platform` 广告抽象与统一控制器隔离微信专有 API，后续 #38 / #39 可直接接入零重复代码。
- **代价**：协议单测需同时覆盖 v11 与 v12 兼容行为；`trade` 与 `world` 需补充双适配器（Memory + CloudBase）对 `ad_grant`、`free_grant`、`offline_claim`、`reward` 与加权换位置的契约测试。

## 什么时候应该重新考虑

- 具备已备案自定义域名并开通微信流量主 SSV 后，在云函数控制台配置 `AD_CALLBACK_TOKEN` / `AD_CALLBACK_AES_KEY` 并将 `ops_switch.ad_mode` 切换为 `'ssv'`；若彼时云函数冷启动仍导致 SSV 超 1 秒率偏高，再按 ADR-0005 考虑预置并发实例或将 `adCallback` 拆为独立轻量云函数。

Last changed: #37 (2026-12-28)
