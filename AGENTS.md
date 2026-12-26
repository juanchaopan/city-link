# 城市首席规划师（CityLink）

本文件是所有 AI 编程助手（Claude Code、Codex、Antigravity、Cursor、GitHub Copilot 等）与人类开发者的统一项目规范入口。开始改动之前，请先阅读本文件、`REVIEW.md`、`.claude/rules/` 下对应目录的规范，以及 `.docs/` 下的相关文档。

## 项目概览与语言

《城市首席规划师》（简称《首席规划师》，英文名 CityLink）是一款微信小游戏：喜欢经营和规划的玩家在一个虚构国家里各建一座城（国家 → 4×4 共 16 个位置的地区 → 256×256 格的城市），规划道路、分区、公共服务和公共交通，再用高速公路、铁路、水运、航空和海运把城市接进全国和海外的货运网络。一个人加 AI 开发和维护，目标与完整范围见 `.docs/brief.md`。

- **文档、界面、Issue、审查评论与代码注释**：简体中文
- **代码标识符与提交类型**：英文（Conventional Commits）

## 组件

| 组件   | 目录            | 技术栈                                                 | 职责                                                     |
| ------ | --------------- | ------------------------------------------------------ | -------------------------------------------------------- |
| 客户端 | `apps/client`   | TypeScript 6、PixiJS 8、@pixi/ui、@pixi/layout、Vite 8 | 地图绘制、交互、本地模拟、离线队列；构建出网页版和微信版 |
| 服务端 | `apps/server`   | TypeScript 6、微信云函数、esbuild                      | 单入口 `game` 云函数：身份、世界、地形、城市、贸易、运营 |
| 协议库 | `libs/protocol` | TypeScript 6、zod 4                                    | 接口定义、错误码和协议版本                               |
| 规则库 | `libs/sim`      | TypeScript 6                                           | 两端共用的规则                                           |
| 地形库 | `libs/terrain`  | TypeScript 6                                           | 河网骨架和地形生成                                       |

## 任务运行器命令

仓库根目录使用 `Task`（`Taskfile.yml`，CI 锁定 `3.54.0`，Node 锁定 `26.13.1`），本机与 CI 统一通过 `task` 执行命令。完成任何改动后，在仓库根目录运行相应检查并如实汇报结果；有失败就继续修，不要只说“已完成”。

| 命令                      | 说明                                                                         |
| ------------------------- | ---------------------------------------------------------------------------- |
| `task dev`                | 启动客户端网页版开发服务器（内存后端，效果页在 `/gallery.html`）             |
| `task format`             | 使用 Prettier 格式化全部文件                                                 |
| `task format-check`       | 检查代码与文档格式                                                           |
| `task lint`               | 运行 ESLint 静态代码检查                                                     |
| `task arch`               | 运行 dependency-cruiser 分层架构检查                                         |
| `task typecheck`          | 运行 TypeScript 严格类型检查                                                 |
| `task duplication`        | 运行 jscpd 重复代码检查                                                      |
| `task build`              | 构建网页版、微信小游戏版与 `game` 云函数                                     |
| `task check`              | 依次运行 `format-check`、`lint`、`arch`、`typecheck`、`duplication`、`build` |
| `task test-unit`          | 运行全部组件的 Vitest 单元测试                                               |
| `task test-visual`        | 在 Playwright 官方 Docker 容器中运行视觉快照回归测试                         |
| `task test-visual-update` | 在 Playwright 官方 Docker 容器中更新视觉快照基准图                           |
| `task deploy`             | 部署 `game` 云函数并上传微信体验版，由部署工作流调用                         |
| `task deploy-check`       | 核对云端 `game` 的运行环境和定时触发器，不改云端                             |

## 改动如何检查

### 静态检查与测试时机

完整的检查科目、CI 必需检查与测试时机表见 `.docs/architecture.md` 的「静态检查」与「测试」两节。

- **提交前**：运行与改动相关的静态检查和单元测试（单个组件可跑 `pnpm --filter <包名> test`）；改到画面时运行 `task test-visual`；`commit-msg` 钩子自动校验提交信息、`Step:` 标记与步骤文件范围。
- **PR 前**：本地运行 `task check` 与 `task test-unit`；涉及客户端或画面改动时运行 `task test-visual`（本机内存受限跑不动 Docker 时可由 CI 的 `test-visual` 兜底，并在 PR 描述写明原因）。容器带 `--rm` 跑完即销毁，如为检查单独启动了 Docker Desktop，跑完后用 `docker desktop stop` 关闭。
- **PR CI（必需检查）**：按科目拆分为独立 job：`format`、`lint`、`arch`、`typecheck`、`duplication`、`build`、`test-unit`、`test-visual`（仅在 `apps/client/`、`apps/server/`、`libs/`、依赖/构建配置或视觉脚本变更时执行，其余情况在 job 内跳过并报成功）、`commit-lint`、`risk-gate`。

### PR 前本地 AI 审查

本项目不设 CI 云端 AI 审查员；每次开 PR 前，须由独立子代理依次运行**简化审查**、**正确性审查（级别：`high`）**与**安全审查**，每次审查前先读 `REVIEW.md` 和 `AGENTS.md`。

| 代理        | 简化审查                        | 正确性审查                                                 | 安全审查                        |
| ----------- | ------------------------------- | ---------------------------------------------------------- | ------------------------------- |
| Claude Code | `/simplify`                     | `/code-review high`                                        | `/security-review`              |
| Codex       | `references/review-simplify.md` | `git fetch origin`，然后 `codex review --base origin/main` | `references/review-security.md` |
| Antigravity | `references/review-simplify.md` | `references/review-correctness.md`（`high` 级别）          | `references/review-security.md` |

- 插件审查说明文件位于 `https://github.com/juanchaopan/dev-workflow` 仓库的 `skills/implement/references/` 目录。
- 项目特有的审查标准在 `REVIEW.md`；使用 Codex 时，`codex review --base origin/main` 会自动读取 `AGENTS.md` 和 `REVIEW.md`。
- 发现的问题由新的子代理逐项修复后复查，直至通过。

## 代码规范

- 各目录详细规范在 `.claude/rules/`（每个文件开头的 `paths` 标明适用范围），分层规则由 `task arch` 强制。检查不通过时调整代码结构，不要放宽规则来迁就代码。
- 全部业务代码使用 TypeScript。两端共用规则放在 `libs/sim`，只用整数和定点数，禁用 `Math.random`、`Date` 与平台 API。
- 微信专有能力只放在客户端 `apps/client/src/platform/wx/` 和服务端 `apps/server/src/adapters/cloudbase/`，上层只依赖接口。
- 改动微信适配、升级 PixiJS 或新增依赖时，必须在微信开发者工具与真机验证：网页版发现不了微信运行环境限制。
- 环境与账号配置放在 `apps/client/config/wechat.json`，不写死在代码里；密钥、令牌和个人数据严禁进仓库或日志（公开仓库）。
- 新逻辑必须带测试，且测试要在实现出错时真正失败。

## 写代码的方式

- 改完的代码读起来像一次写成的。注释只说明现在的代码做什么、为什么这样设计，不写“改为…”“新增…”“修复…”这类修改记录。
- 不留死代码、注释掉的代码、未使用的参数和分支，不为旧写法留兼容代码（除非仍有调用方或协议兼容要求）。
- 新需求放不进现有结构时，先调整结构再加功能，不要往旧函数里不断堆 `if` 和参数。
- 重复逻辑出现第二次考虑提取，第三次必须提取；函数复杂度、深度、参数数、长度由 `task lint` 强制，重复代码由 `task duplication` 强制。
- 用户看得到的行为（画面、字段、校验、提示、接口、数据结构、业务规则）严格按 `.docs/design/` 实现；发现设计或架构文档不够用、与代码冲突时，先停下来通过 `/change` 更新文档，再改代码。

## 分支、提交与 PR 规则

- **分支策略**：GitHub Flow，所有改动经 PR 合并到 `main`，不直接向 `main` 提交。
- **合并方式**：仅允许 **squash merge**；远程 issue 分支合并后保留（`delete_branch_on_merge: false`）。
- **分支命名**：
  - Issue 分支：`<issue 类型>/<编号>-<简述>`，其中类型与提交/PR 类型对应为：
    - `feature/<编号>-<简述>` → `feat`
    - `fix/<编号>-<简述>` → `fix`
    - `refactor/<编号>-<简述>` → `refactor`
    - `maintenance/<编号>-<简述>` → `chore`
  - 发布分支：`release/<版本号>`（提交与 PR 标题严格为 `chore(release): <版本号>`）
  - 临时原型/证据分支：`scratch/<编号>-<简述>`
- **提交信息与 PR 标题**：
  - 采用 Conventional Commits，格式 `<类型>(<范围>): <描述> (#<issue 编号>)`，第一行不超过 100 个字符，例如 `feat(client): 支持八方向道路 (#12)`；issue 引用格式为 `#12`。
  - Issue 分支上的每个非合并提交，最后一个非空非注释行必须携带 `Step: <步骤>`（第一行与正文/trailer 之间空一行），且修改的文件必须符合步骤文件范围：

| 步骤（`Step:`） | 允许修改的文件范围                                 |
| --------------- | -------------------------------------------------- |
| `kickoff`       | 仅 `.docs/brief.md` 与 `.docs/reference/**`        |
| `architect`     | 仅 `.docs/architecture.md` 与 `.docs/decisions/**` |
| `design`        | 仅 `.docs/design/**`                               |
| `scaffold`      | 仅 `.docs/` 以外的文件                             |
| `implement`     | 仅 `.docs/` 以外的文件                             |

- **本地提交检查**：
  - 克隆仓库后运行一次 `git config core.hooksPath .githooks` 启用 `.githooks/commit-msg`（仅此一个 Git 钩子，不设 `pre-commit` / `pre-push`）。
  - 每次提交之后、推送之前运行：
    ```
    node .github/scripts/check-commit-message.mjs --range origin/main..HEAD --branch <分支名>
    ```
    在推送前修掉报错，因为 CI 的 `commit-lint` 会检查 PR 里的每个提交和 PR 标题。
- **风险分级与人工确认**：
  - `.github/workflows/ai-review.yml` 按目标分支的 `.github/risk-rules.txt` 判定 `risk:low` / `risk:medium` / `risk:high`。
  - 中、高风险 PR 必须由维护者读完 diff 后加上 `human-reviewed` 标签才能通过 `risk-gate`；PR 收到新提交时会自动撤回该标签。

## 发布、部署与完成标准

- **发布**：运行 `/release`，由 `release/<版本号>` PR 更新 `VERSION`、`CHANGELOG.md` 和各包 `version` 字段；该 PR 合并到 `main` 后，`.github/workflows/release.yml` 自动打 `v<版本号>` 标签并创建 GitHub Release。
- **部署**：本项目无预发布（staging）环境，仅设 `production` 一个部署目标。运行 `/deploy production` 手动触发 `.github/workflows/deploy.yml`，由 `task deploy` 核对（不存在时新建）并部署 `game` 云函数、设置定时触发器、上传微信体验版；云端设置不对时停下，不上传代码。云调用权限按 `README.md` 人工核对，提审与正式发布由维护者在微信公众平台后台手动完成。
- **完成标准**：因为没有预发布环境，一次改动做完的标准是 PR 已 squash 合并到 `main`，且 `main` 上该合并提交的 CI 全部通过。

## 文档索引

| 路径                    | 用途                                           |
| ----------------------- | ---------------------------------------------- |
| `.docs/brief.md`        | 项目简报、目标用户、范围、非目标与约束         |
| `.docs/architecture.md` | 架构指标、组件、分层、部署目标、检查与测试策略 |
| `.docs/decisions/`      | 架构决策记录（ADR-0001 起）                    |
| `.docs/design/`         | 详细设计、需求清单、术语表、未决问题与界面稿   |
| `REVIEW.md`             | 项目审查标准                                   |
| `VERSION`               | 当前语义化版本号                               |
| `CHANGELOG.md`          | 版本更新日志                                   |
