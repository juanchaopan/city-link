# ADR-0011 任务运行器、CI 拆分与本地 AI 审查流程

- 状态：已接受
- 日期：2026-12-02
- 相关需求：#54

## 背景

项目迁移至最新 dev-workflow 时，需要确定统一的根目录任务运行器、CI 必需检查拆分方式、PR 合并策略以及 AI 审查的执行位置与深度，同时保持原有工具范围不变、不引入额外扫描工具或重型本地钩子。

## 候选方案

| 决定项      | 方案 A（采纳）                                                                                                                                                                    | 方案 B（未采纳）                                                    |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------- |
| 任务运行器  | `Task`（`Taskfile.yml`，跨平台原生支持 Windows / Linux / macOS）                                                                                                                  | `just`（Windows 默认需 POSIX shell）或 `Make`（Windows 需额外安装） |
| CI 必需检查 | 按科目拆分为独立必需 job（`format`、`lint`、`arch`、`typecheck`、`duplication`、`build`、`test-unit`、`test-visual`、`commit-lint`、`risk-gate`），路径过滤在 job 内用 `if:` 跳过 | 单一 `checks` + 汇总 `ci` job                                       |
| AI 审查     | PR 前本地独立子代理运行简化、正确性（`high`）与安全审查；CI AI 审查员设为“无”，移除 `claude-review`、`security-review` 与 `claude.yml`                                            | 在 CI 中继续运行 `claude-code-action`                               |
| 合并方式    | GitHub 分支规则仅允许 `squash` 合并，保留远程 issue 分支                                                                                                                          | 允许 `merge` / `squash` / `rebase` 三种方式                         |

## 决策

1. 在仓库根目录引入 `Task`（`Taskfile.yml`，CI 锁定 `3.54.0`），以固定 kebab-case 命令名包装现有 `pnpm` 脚本，本机、CI 和 `README.md` 统一通过 `task` 调用。
2. 所有工作流锁定精确 Node 版本（`26.13.1`）和第三方 GitHub Actions 完整 commit SHA。
3. 将现有检查与测试拆分为独立必需 CI job；`test-visual` 仅在客户端、共用库、构建或视觉脚本变更时执行，其余情况在 job 内通过 `if:` 跳过并报成功。
4. 本地 AI 正确性审查级别定为 `high`，CI AI 审查员设为“无”，仅保留 `risk`、`risk-gate` 与新提交自动撤回 `human-reviewed` 标签机制。
5. GitHub 分支规则收紧为仅 `squash` 合并，继续保留远程分支。

## 理由与代价

- **好处**：跨平台统一命令入口；CI 失败项一目了然且文档类 PR 跳过视觉容器检查；不再在 CI 依赖云端 LLM 密钥与外部额度；主分支历史线性清晰，便于 `/release` 从 PR 标题计算语义版本号。
- **代价**：维护者与开发者需要安装 `Task`；合并方式改为 squash 后，单个 PR 的中间小提交在 `main` 上合并为一个提交（完整小提交仍保留在未删除的远程 issue 分支上）。

## 什么时候应该重新考虑

- 当团队增加多人协作并需要外部贡献者 PR 自动获得云端 AI 审查时，可重新评估在 CI 引入 AI 审查员。
- 当新增后端集成或性能压测等重型测试科目时，再按新架构补充对应 CI job 与 `Taskfile.yml` 命令。

Last changed: #54 (2026-12-02)
