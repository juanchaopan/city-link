# ADR-0014 依赖自动更新工具从 Dependabot 迁移至 Renovate

- 状态：已接受
- 日期：2026-12-10
- 相关需求：#53

## 背景

项目初期使用 GitHub Dependabot（`.github/dependabot.yml`）管理 `npm` 与 `github-actions` 依赖更新，但 Dependabot 存在以下局限：无法跟踪 CI 工作流中的 `actions/setup-node` `node-version` 与 `packageManager`（`pnpm`）版本，无法按运行依赖与开发依赖区分 `fix(deps)` / `chore(deps)` 提交前缀，也不支持发布冷却期、Dependency Dashboard 或针对特定主版本（如暂被上游 `typescript-eslint` 阻塞的 TypeScript 7.x，见 #63）的精细版本范围控制。此前仓库已安装 Mend Renovate GitHub App（见历史初始化 PR #49），需要正式完成迁移并停用 Dependabot 避免重复开 PR。

## 候选方案

| 决定项                | 方案 A（采纳）                                                                                                                    | 方案 B（未采纳）                                                                  |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| 依赖更新工具与托管    | Mend Renovate GitHub App + 根目录 `renovate.json`（公开仓库免费，零额外 CI 分钟消耗）                                             | 继续使用 Dependabot，或自建定时 GitHub Actions 运行 Renovate CLI                  |
| 预设与范围            | `config:recommended` + `helpers:pinGitHubActionDigests` + `minimumReleaseAge: "3 days"` + 跟踪 Node（仅 LTS）与 `pnpm`            | `config:best-practices`（会强行把现有 `^` 开发依赖改写为精确版本）或仅管 npm/Actions |
| TypeScript 7 策略     | 对 `typescript` 设置 `allowedVersions: "<7"` 拦截 7.x（呼应挂起 issue #63），其余大版本正常单独开 PR                              | 所有大版本均走 Dependency Dashboard 审批，或不拦截 TS 7 任由 PR 失败              |
| 风险分级与安全更新 PR | 将 `renovate.json` 加入 `.github/risk-rules.txt` 的 `[high]`；保留 GitHub Dependabot 安全警报供 Renovate 读取，关闭 Dependabot 安全更新 PR | 不将 `renovate.json` 列为高风险，或同时开启 Dependabot 与 Renovate 安全更新 PR    |

## 决策

1. 在仓库根目录新增 `renovate.json`，并删除 `.github/dependabot.yml`，由 Mend Renovate GitHub App 统一负责依赖自动更新。
2. `renovate.json` 基于 `config:recommended` 与 `helpers:pinGitHubActionDigests`，配置每周调度、`minimumReleaseAge: "3 days"` 防供应链投毒冷却、4 个分组策略（`actions`、`typescript-toolchain`、`minor-and-patch-prod`、`minor-and-patch`）以及 Conventional Commits（生产运行依赖使用 `fix(deps)`，其余开发、构建、运行时与 CI 依赖使用 `chore(deps)`）。
3. 启用对 CI `node-version`（仅 LTS）与 `packageManager`（`pnpm`）的跟踪；对 `typescript` 设置 `allowedVersions: "<7"` 拦截 7.x，待 #63 解除挂起时再移除该限制。
4. 将 `renovate.json` 列入 `.github/risk-rules.txt` 的 `[high]` 路径，与原 `.github/dependabot.yml` 保持同等高风险管控。
5. 保留 GitHub 仓库的 Dependabot 安全警报（alerts）供 Renovate `vulnerabilityAlerts` 读取并开安全 PR，关闭 GitHub Dependabot 安全更新（security updates）避免重复开 PR。

## 理由与代价

- **好处**：统一覆盖 npm 依赖、GitHub Actions（含完整 SHA 锁定）、Node LTS 与 pnpm；PR 标题精准区分 `fix(deps)` / `chore(deps)`，可直接被 `/release` 语义版本号计算识别；3 天发布冷却降低供应链风险；精准屏蔽 TypeScript 7.x 避免噪音 PR；单工具管理避免重复 PR。
- **代价**：Mend Renovate 免费托管版按组织每 4 小时轮询 1 个并发任务（对每周调度无影响）；关闭 Dependabot 安全更新后，npm 传递依赖的自动安全修复能力略弱于 Dependabot（由 GitHub 安全警报提醒 + Renovate `vulnerabilityAlerts` 兜底）。

## 什么时候应该重新考虑

- 当上游 `typescript-eslint` 与 `dependency-cruiser` 完整支持 TypeScript 7.x 且维护者决定重启 #63 时，移除 `renovate.json` 中对 `typescript` 的 `allowedVersions: "<7"` 限制。
- 当项目需要更新非内置识别的工具版本（如 `Task`）时，可在 `renovate.json` 补充 `customManagers` 正则规则。

Last changed: #53 (2026-12-10)
