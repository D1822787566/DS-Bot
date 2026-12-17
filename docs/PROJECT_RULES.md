# 项目自身约定

本文件记录 DS Bot 在本仓库中的实际环境、常用入口与项目级边界。详细开发规则继续以 [AGENTS.md](../AGENTS.md)、[CONTRIBUTING.md](../CONTRIBUTING.md) 及其引用文档为准；与用户当前指令冲突时，先按用户当前指令处理。

- 项目名称与目标：DS Bot（v0.4.13），构建在 DeepSeek Harness（DSH）上的长期 Bot 团队，包含 `ds-bot/` DSH 插件与 `app/` 独立桌面应用。
- 实际目录与仓库：见 [PROJECTS.md](PROJECTS.md)。当前只有一个 Git 仓库 `.`；`origin` 指向 Fork `D1822787566/DS-Bot`，`upstream` 指向原始仓库 `Fei-Craft/DS-Bot`。原 E: 工作区的 `main` 跟踪 `upstream/main`；MLM 实施位于独立 Git 工作树 `C:/Users/DFL/.codex/worktrees/mlm/ds_bot_dfl_new` 的 `codex/mlm-realtime-implementation`，从已获取的 `upstream/dev@73c82bf5a` 建立，未提交或推送。开始后续工作仍以实际 Git 状态为准。
- 必需环境与依赖：正式启动脚本要求 PowerShell 5.1+；项目要求 Node.js 22.19+（当前环境为 Node.js v24.15.0、npm 11.12.1）。治理检查器要求 Python 3.10+（当前为 Python 3.14.0，仅使用标准库）。依赖由 `start.ps1` 或各目录的 `npm ci` 安装；`ds-bot/` 的测试与 lint 需要运行 `npm run harness` 并安装 `link/` 依赖。
- 开发与运行命令：
  - 正式启动（仓库根目录）：`.\start.ps1`；仅准备依赖、构建和 Electron、不打开窗口：`.\start.ps1 -PrepareOnly`。
  - 默认数据目录：`.ds-bot-local/`（包含 `data/`、`workspace/`、`shell/`）；关闭应用窗口即停止正式 Desktop。
  - 插件构建（`ds-bot/`）：`npm run build`。`ds-bot/client.js` 由 `ds-bot/src/client/` 生成，不要手工编辑。
  - 单元测试（`ds-bot/`）：`npm test`；生成物一致性：`node scripts/build-client.mjs --check`；静态检查：`npm run lint`。
  - 改动 `ds-bot/index.js` 或 `ds-bot/src/host/` 时，按 [AGENTS.md](../AGENTS.md) 追加 smoke test；改动 `ds-bot/src/host/browser/` 时追加 `npm run test:browser`。
  - 治理文档检查（仓库根目录）：`python .agents/skills/module-evolution/scripts/check_memory.py`；维护方案时追加 `--proposal <项目相对路径>`。
- 定向测试命令：先按本次行为运行 `ds-bot/` 对应测试文件或定向检查，再执行受影响的完整检查。桌面、浏览器、打包或发版相关改动按 [AGENTS.md](../AGENTS.md)、[CONTRIBUTING.md](../CONTRIBUTING.md) 与 [发版前检查](dev/release-checklist.md) 执行。
- 完整检查及推送门禁：`ds-bot/` 改动以 `npm test`、`node scripts/build-client.mjs --check`、`npm run lint` 通过为完成条件，并按影响追加 smoke 或 browser 验证。分支、PR、评审和推送遵守 [AGENTS.md](../AGENTS.md) 与 [CONTRIBUTING.md](../CONTRIBUTING.md)；不 force-push，不 rebase 已推送分支。
- 构建与目标环境验收：本地构建、测试和文档检查只证明材料通过的范围；用户验收以仓库根目录 `start.ps1` 启动的正式 Desktop 窗口及实际操作结果为准。已有正式实例运行时不要重复启动；需要加载新代码时先正常退出旧实例。
- 提交授权与语言：仅在用户明确要求或授权时创建 Git 提交；提交标题使用英文祈使句并说明原因，需求提出者作为提交作者，不添加 AI 作者或 `Co-authored-by`。外部问题或已采纳想法的人类致谢按 [AGENTS.md](../AGENTS.md) 处理。
- 推送、发布与部署授权：安装或使用本治理工具包不授予自动提交、推送、发布或部署权限；这些操作仅在用户当前明确授权下执行，并遵守仓库检查门禁。
- 沟通偏好：按用户当前语言与要求回复；默认使用中文并前置结论与实际结果，不发送无必要的进度播报，完成实际验证后再汇报完成。
- 安全与数据边界：遵守 [AGENTS.md](../AGENTS.md) 硬规则与 [SECURITY_MODEL.md](../SECURITY_MODEL.md)。不写入、打印或提交 API key、token、cookie、`DSH_HOME` 内容或用户隐私；测试使用 mock 模型（`ds-bot/dev/mock-llm.mjs`）和隔离临时目录，不触碰用户 `~/.dsh`、真实交付物或正式桌面数据；不要修改或 patch DSH；第三方材料仅限兼容 Apache-2.0 且已登记 `NOTICE` 的内容。
- 项目记忆入口：持续主题从 [事项索引](project-memory/INDEX.md) 进入；活动决策维护在 `docs/project-memory/items/`，方案维护在 `docs/development/items/` 并保持双向关联。安装工具包本身不自动产生方案或决策。
