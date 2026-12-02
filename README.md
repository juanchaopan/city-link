# 城市首席规划师（CityLink）

一款微信小游戏：每位玩家在一个虚构国家的地区里经营一座 256×256 格的城市，规划道路、公交地铁和分区，再用铁路、高速公路、水运、航空和海运接进全国和海外的货运网络。

项目简报、架构、决策记录与设计文档见 [.docs/](.docs/)（入口：[项目简报](.docs/brief.md)、[架构总览](.docs/architecture.md)）。

## 目录

| 目录            | 内容                                       |
| --------------- | ------------------------------------------ |
| `apps/client`   | 小游戏客户端，PixiJS，构建出网页版和微信版 |
| `apps/server`   | `game` 云函数，微信云开发                  |
| `libs/protocol` | 接口定义和协议版本                         |
| `libs/sim`      | 两端共用的规则                             |
| `libs/terrain`  | 地形和河网生成                             |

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
```

## 微信版构建与部署

```bash
task build
```

构建产物位于 `apps/client/dist/wx`（或单独运行 `pnpm --filter @city-link/client build:wx`），用微信开发者工具打开该目录即可本地预览。AppID 与云环境配置在 `apps/client/config/wechat.json`。

发布与部署解耦：先通过 `/release` 合并发布 PR 自动打 `v<版本号>` 标签并创建 GitHub Release，再运行 `/deploy production` 手动触发部署工作流上传 `game` 云函数与微信体验版；提审与正式上线在微信公众平台后台手动完成。
