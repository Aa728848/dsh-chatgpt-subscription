# 文档索引

## 核心参考

| 文档 | 说明 |
| --- | --- |
| [README](../README.md) | 项目概览、全部 33 条支持线路、安装与快速开始 |
| [上手指南与场景速查](user-guide.md) | 面向用户的快速上手、四套预设怎么选与常见需求推荐搭配 |
| [各项设置白话手册](settings-guide.md) | 按界面菜单逐项用大白话解释「运行增强」「订阅服务」「子智能体」各项设置 |
| [供应线路指南](providers.md) | 全部 33 条供应线路的登录、模型能力、额度机制与合规说明 |
| [配置与安全参考](configuration.md) | `cordis.patch.yml` 配置项、存储模式、代理、环境变量与安全不变量 |
| [模型执行优化与验收](open-model-execution.md) | 实战评测与论文依据、各型号的执行侧重点、重复校验反馈及验证方案 |
| [模型与预设执行优化矩阵](model-preset-audit.md) | 四套预设与主子角色的实发提示、逐模型覆盖、额外请求风险与改进顺序 |
| [架构与开发指南](architecture.md) | 目录分层、共享抽象层、多入口导出、跨版本兼容与开发验证 |
| [贡献者开发与文案约定](contributor-conventions.md) | 按需查阅：代码注释、文档归属、更新日志、UI 文案、三语同步、测试与提交约定 |
| [运行时与防御性实现清单](runtime-invariants.md) | 按需查阅：流式热路径、有界遍历、数值边界、幂等状态机、尝试归因与可测时钟 |
| [故障排查](troubleshooting.md) | 登录回调、密钥环、路由冲突、限流、代理、Code Mode 兼容与 MOSBRIDGE 排障 |
| [线路协议验收矩阵](provider-protocol-test-matrix.md) | 近期接入线路的认证、目录、协议形状与离线/实测验证摘要 |
| [调度预设说明](../presets/dispatch/README.md) | 随包 `dispatch` 编排预设规则与工作流 |
| [逆向模式说明](../presets/reverse/README.md) | 随包 `reverse` 图/前沿逆向预设的初始化与工作循环 |
| [逆向预设实现说明](reverse-preset-plan.md) | `reverse` 已实现的图协议、显式路线、验收覆盖、正式停止与 Steward 心跳说明 |
| [直通模式说明](../presets/direct/README.md) | 随包 `direct` 极简轻装预设（面向前沿旗舰模型的最小静态前缀与精简 Code Mode 白名单） |
| [蜂窝模式说明](../presets/swarm/README.md) | 随包 `swarm` 预设：先澄清，再由蜂窝成员调查执行，主代理验收并实时展示进度 |
| [蜂窝模式实现与 Kimi 逆向对照](swarm-preset-plan.md) | `AgentSwarm`/Tower 的只读研究结论、蜂窝队列、独立配额、主验收与双皮肤看板的设计边界 |
| [更新日志](CHANGELOG.md) | 面向用户的版本变更与影响 |
| [提示词注入](prompt-injection.md) | 主插件内置的系统提示词注入、预设勾选排除与升级兼容说明 |
| [Composio 实验线路设计与证据](composio-line-plan.md) | 云端沙箱原始调用链、模型事实与本地预算、工具/流限制、来源与未验证边界 |
| [豆包工作线路设计与证据](doubao-work-line-plan.md) | 网页 Cookie 与 `brief_list` 菜单证据、文本/流式协议、模型预算、号池与签到边界 |

## 单线接入记录与历史归档

- [Kimi Code AgentSwarm 静态研究报告](kimiswarm_reporter.md)：记录安装包版本、状态协议与工具生命周期的只读研究结论，供溯源参考，不作为当前插件行为规范。
- 当前保留在 `docs/*-line-plan.md` 中的单线设计文档记录了对应近期线路的上游常量来源、协议决策与未验证边界。
- 更早期的线路接入计划、协议探针记录、阶段性审计文档以及面向维护者的[技术更新记录归档](archive/changelog-technical.md)统一收归至 [`docs/archive/`](archive/)，仅供溯源，不再作为当前行为依据。
