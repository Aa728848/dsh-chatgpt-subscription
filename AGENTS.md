# 仓库开发指南

`@eddyskywalker/dsh-chatgpt-subscription` 是面向 **DeepSeek Harness（DSH）** 的多线路订阅中枢与 Agent 运行时增强插件。源码位于 `src/`；`lib/` 由 `npm run build` 生成，严禁手工编辑。[docs/README.md](docs/README.md) 是文档索引。

## 通用底线

- 使用严格 TypeScript、ESM 导入与 npm。保持改动小而聚焦，并遵循附近代码的命名和结构习惯。
- 测试必须离线、可重复，绝不依赖真实凭据或外部网络。开发过程中运行 `npm run typecheck` 和针对性测试；完成前按[架构文档 §7](docs/architecture.md#7-开发验证与发版流程)运行适用的门禁。改动模型或能力时，还必须运行 `npm run check:models`。
- 凭据只保留在宿主侧，严禁削弱同源校验、回环限制、存储权限或 SSRF 防护。改动认证、凭据存储、网络或状态变更路由前，先阅读[安全与隐私不变量](docs/configuration.md#6-安全与隐私不变量)。
- 行为变更要同步更新负责该事项的文档，同一事实只保留一处。不得把历史归档 `docs/archive/` 当作当前行为依据，也不得手改生成产物。

## 动手前按任务查阅

| 你准备做什么…… | 先阅读或加载什么 |
| --- | --- |
| 新增或扩展一条订阅线路 | [.dsh/skills/add-subscription-line/SKILL.md](.dsh/skills/add-subscription-line/SKILL.md) |
| 新增模型或别名，或变更模型能力 | [.dsh/skills/sync-model-registries/SKILL.md](.dsh/skills/sync-model-registries/SKILL.md) |
| 改动运行时护栏、缓存或压缩策略、内置预设，或「运行增强」设置页 | [.dsh/skills/maintain-runtime-and-presets/SKILL.md](.dsh/skills/maintain-runtime-and-presets/SKILL.md) |
| 改动对 DSH 版本敏感的兼容边界 | [.dsh/skills/dsh-harness-upgrade/SKILL.md](.dsh/skills/dsh-harness-upgrade/SKILL.md) 与[架构文档 §6](docs/architecture.md#6-跨代际-dsh-harness-兼容策略) |
| 查看目录结构、导出、共享层、命令或 Harness 兼容策略 | [架构与开发指南](docs/architecture.md)；查看线路协议、额度与计费时阅读[供应线路指南](docs/providers.md) |
| 编写或修改代码、测试、注释、文档、更新日志条目或 UI 文案 | [贡献者约定](docs/contributor-conventions.md) |
| 触及解析、token 或字节预算、缓存、并发、流式处理或失败状态机 | [运行时不变式](docs/runtime-invariants.md) |
| 发版、升级版本或归档发布说明 | [.dsh/skills/release-plugin/SKILL.md](.dsh/skills/release-plugin/SKILL.md) |
