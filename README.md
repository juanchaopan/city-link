# 城市首席规划师（CityLink）

一款微信小游戏：每位玩家在一个虚构国家的地区里经营一座 256×256 格的城市，规划道路、公交地铁和分区，再用铁路、高速公路、水运、航空和海运接进全国和海外的货运网络。

项目简报、架构、决策记录与设计文档见 [.docs/](.docs/)（入口：[项目简报](.docs/brief.md)、[架构总览](.docs/architecture.md)）。

## 目录

| 目录            | 内容                                                       |
| --------------- | ---------------------------------------------------------- |
| `apps/client`   | 小游戏客户端，PixiJS，构建出网页版和微信版                 |
| `apps/server`   | `game` 云函数，微信云开发                                  |
| `libs/protocol` | 接口定义和协议版本                                         |
| `libs/sim`      | 两端共用的规则                                             |
| `libs/terrain`  | 地形和河网生成                                             |
| `tools/ops`     | 运营工具，经 HMAC 管理通道查看费用估算、告警与调整运营开关 |

## 环境要求

- **Node.js**：`26.13.1`
- **pnpm**：与 `package.json` 的 `packageManager` 字段一致（`corepack enable` 自动切换）
- **Task**（`Taskfile.yml` 任务运行器）：
  - Windows：`winget install Task.Task`
  - macOS：`brew install go-task`
  - Linux：`sh -c "$(curl --location https://taskfile.dev/install.sh)" -- -d`

克隆仓库后运行一次 `git config core.hooksPath .githooks` 以启用本地提交信息检查。

## 本地开发

```bash
pnpm install
task dev
```

打开终端显示的地址即可运行网页版，后端使用浏览器内存实现，不需要云环境。效果页在 `/gallery.html`。

## 检查与测试

```bash
task check               # 依次运行 format-check、lint、arch、typecheck、duplication、build
task format              # Prettier 格式化
task format-check        # 检查格式
task lint                # ESLint 静态检查
task arch                # dependency-cruiser 分层架构检查
task typecheck           # TypeScript 类型检查
task duplication         # jscpd 重复代码检查
task build               # 构建网页版、微信版和云函数
task test-unit           # 运行全部单元测试
task test-visual         # 截图回归测试（需要 Docker）
task test-visual-update  # 外观有意修改时更新视觉基准图（需要 Docker）
task deploy              # 部署云函数并上传体验版（由部署工作流调用）
task deploy-check        # 核对云端云函数的设置，不改云端
```

## 微信版构建与部署

```bash
task build
```

构建产物位于 `apps/client/dist/wx`（或单独运行 `pnpm --filter @city-link/client build:wx`），用微信开发者工具打开该目录即可本地预览。AppID 与云环境配置在 `apps/client/config/wechat.json`。

发布与部署解耦：先通过 `/release` 合并发布 PR 自动打 `v<版本号>` 标签并创建 GitHub Release，再运行 `/deploy production` 手动触发部署工作流上传 `game` 云函数与微信体验版；提审与正式上线在微信公众平台后台手动完成。

### 部署前的准备

1. 在微信公众平台的「开发管理 → 开发设置 → 小程序代码上传」生成代码上传密钥，存为 GitHub `production` 环境的密钥 `MINIPROGRAM_PRIVATE_KEY`。
2. 同一页面的 IP 白名单要允许运行部署的机器。GitHub 托管的运行器没有固定 IP，用它部署时需要关闭白名单；在本机运行 `task deploy-check` 时，把本机的公网 IP 加进白名单即可。

代码上传密钥能替换线上的云函数、上传体验版，还能读出 `OPENID_HASH_SALT`。白名单关闭后，拿到密钥的人在任何地方都能这样做，所以只在部署期间关闭，部署完马上重新打开。怀疑密钥泄露时，在同一页面重置密钥，再更新 GitHub 里的 `MINIPROGRAM_PRIVATE_KEY`。

### 部署时自动完成的事

`task deploy` 依次执行下面几步，任何一步失败都会停下：

1. 读取云端的 `game` 云函数。没有这个函数时，按正确的 Node 版本和超时新建，并随机生成环境变量 `OPENID_HASH_SALT`；已有函数的 Node 版本、超时或 `OPENID_HASH_SALT` 不对时，列出全部问题并停下，不上传代码。
2. 上传云函数代码。
3. 核对定时触发器，和 `apps/server/cloud/config.json` 不一致时重新设置，再读一次确认。
4. 上传微信体验版。

Node 版本的期望值在 `apps/server/scripts/expected-function.mjs`，超时和定时触发器的期望值在 `apps/server/cloud/config.json`。

`OPENID_HASH_SALT` 决定玩家身份，换了以后所有玩家都对不上原来的城市。删除云函数前先在控制台记下它；重建时在控制台手工新建函数并填回原值，不要让部署脚本新建。

### 核对云端设置

`task deploy-check` 只读取云端，不做修改，也不需要先构建。有不一致时列出期望值、实际值和处理办法，并以失败退出。

```bash
# macOS、Linux、Git Bash
MINIPROGRAM_PRIVATE_KEY_PATH=<代码上传密钥的路径> task deploy-check
```

```powershell
# Windows PowerShell
$env:MINIPROGRAM_PRIVATE_KEY_PATH = '<代码上传密钥的路径>'; task deploy-check
```

也可以人工核对：在微信开发者工具里打开「云开发」控制台，选择 `apps/client/config/wechat.json` 里的云环境，进入「云函数 → `game`」，在函数配置里查看：

| 项目       | 应有的值                                       |
| ---------- | ---------------------------------------------- |
| 运行环境   | `Nodejs16.13`                                  |
| 超时时间   | 3 秒                                           |
| 环境变量   | 有 `OPENID_HASH_SALT`，值不是空白              |
| 定时触发器 | 只有 `tick`，cron 为 `0 * * * * * *`，状态启用 |

### 云调用权限

`game` 调用内容安全接口 `security.msgSecCheck` 需要云调用权限，声明在 `apps/server/cloud/config.json` 的 `permissions.openapi`。部署脚本不能设置或查询它，只有用微信开发者工具上传云函数时才会按 `config.json` 更新。第一次部署后，以及每次修改 `permissions` 后，都要同步一次。

开发者工具上传时会用本地目录覆盖云端代码，所以要上传构建产物，不能上传 `apps/server/cloud`：

1. 确认云端已经有 `game`（没有就先部署一次），检出要上线的版本标签，运行 `task build`。
2. 把 `apps/client/dist/wx` 复制到仓库外的临时目录，在里面新建 `cloudfunctions`，把 `apps/server/dist/game` 整个目录复制进去，再在临时目录的 `project.config.json` 里加上 `"cloudfunctionRoot": "cloudfunctions/"`。
3. 用微信开发者工具打开临时目录，在 `cloudfunctions` 上选择 `apps/client/config/wechat.json` 里的云环境，右键 `game`，选择「上传并部署：所有文件」。
4. 等约 10 分钟生效，再运行 `task deploy-check` 确认其他设置没有变化。上传的不是线上版本时，重新部署一次线上版本。

缺少权限时，调用返回错误码 `-604101`，内容安全检查视为不可用，玩家取的名字会被换成默认名。可以在体验版里取一个普通名字，看它是否被保留。

### 升级到 60 秒套餐

免费环境的云函数超时固定为 3 秒。超时、`TICK_BUDGET_MS` 和 `OPEN_REGION_BATCH_SIZE` 三项要一起调整：后两项决定定时任务每次运行多久、开地区每段生成多少地形，超过超时就会被强制中断。购买支持 60 秒的套餐后，按顺序调整：

1. 在微信云开发控制台把 `game` 的超时改成 60 秒。
2. 把 `apps/server/cloud/config.json` 的 `timeout` 改成 `60`，同时更新 `apps/server/scripts/expected-function.test.mjs` 里的期望值和上面「核对云端设置」表里的超时，发布并部署。两处不一致时部署会停下。
3. 在控制台给 `game` 设置环境变量 `TICK_BUDGET_MS=40000` 和 `OPEN_REGION_BATCH_SIZE=4`，保留原有的环境变量。

升级后要回滚到 `config.json` 还是 3 秒的旧版本时，先在控制台删掉 `TICK_BUDGET_MS` 和 `OPEN_REGION_BATCH_SIZE`（默认值适合 3 秒），保留其他环境变量，再把超时改回 3 秒，然后部署旧版本。

## 运营管理与成本保护（tools/ops）

`tools/ops/cli.mjs` 通过无 `openid` 的 HMAC-SHA256 管理通道读写线上运营开关、预算与告警，也支持 `--memory` 本地内存后端演练。留存与渠道来源直接在微信小游戏后台查看，不在服务端或 CLI 另存。

### 环境变量

| 环境变量                | 配置位置     | 必填     | 说明                                                                                       |
| ----------------------- | ------------ | -------- | ------------------------------------------------------------------------------------------ |
| `ADMIN_HMAC_SECRET`     | 云函数与本机 | 远端必填 | HMAC-SHA256 管理通道共享密钥（建议 ≥ 16 字节）；未配置时管理通道一律拒绝                   |
| `OPS_ALERT_WEBHOOK_URL` | 云函数       | 可选     | 告警推送 Webhook URL（企业微信/飞书等 JSON 文本入口，500 ms 超时，失败不阻塞 `tick`）      |
| `OPS_ENDPOINT_URL`      | 本机         | 可选     | 云开发 HTTP 访问服务 `/ops` 地址；未设置时默认用 `MINIPROGRAM_PRIVATE_KEY_PATH` 直调云函数 |

### 常用命令

```bash
# 查看运营总览（运营开关、本月估算费用与预算、免费环境到期、活动告警与失败任务）
node tools/ops/cli.mjs status

# 调整运营开关（60 秒内全实例生效，当前实例立即刷新）
node tools/ops/cli.mjs set-switch invite_enabled false

# 录入上月广告收入或手动覆盖月度上限（单位：元，下限 100 元）
node tools/ops/cli.mjs set-budget --month 2026-12 --ad-revenue 260.50
node tools/ops/cli.mjs set-budget --manual-cap 300

# 配置免费环境到期日提醒或标记已转为付费环境
node tools/ops/cli.mjs set-free-env --plan free --expires 2027-01-15 --remind-days 7
node tools/ops/cli.mjs set-free-env --plan paid

# 确认告警、手动执行成本与延迟巡检、重跑失败的后台任务
node tools/ops/cli.mjs ack-alerts --all
node tools/ops/cli.mjs run-cost-check --date 2026-12-31
node tools/ops/cli.mjs retry-job --job-id daily_maint_20270101

# 使用本地内存后端演练（无需云环境与密钥）
node tools/ops/cli.mjs status --memory
```
