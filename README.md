<div align="center">

# DSH Subscription Hub

**面向 DeepSeek Harness 的多平台订阅接入与运行时增强插件。**

[![npm version](https://img.shields.io/npm/v/@eddyskywalker/dsh-chatgpt-subscription?style=flat&label=version)](https://www.npmjs.com/package/@eddyskywalker/dsh-chatgpt-subscription)
[![npm downloads](https://img.shields.io/npm/dm/@eddyskywalker/dsh-chatgpt-subscription?style=flat&label=downloads)](https://www.npmjs.com/package/@eddyskywalker/dsh-chatgpt-subscription)
[![license](https://img.shields.io/badge/license-MIT-blue?style=flat)](LICENSE)

</div>

## 支持线路

在 **设置 → 订阅服务** 中统一管理以下 **31 条**线路的启停、账号池、模型勾选与网络代理：

| 线路 | Provider ID | 登录方式 |
| --- | --- | --- |
| ChatGPT / Codex | `codex-chatgpt` | 浏览器登录 / 设备码 / 导入 Codex CLI、CPA / sub2api 文件 |
| Claude 订阅 | `claude-subscription` | 浏览器授权 / 导入 Claude Code |
| Claude API | `claude-api` | API Key |
| ChatGPT API | `chatgpt-api` | API Key（可自定义 Base URL；原生 Responses、服务端压缩、推理强度/摘要与输出详略） |
| Kimi Code | `kimi-code` | 设备码授权 / API Key |
| MiniMax Code | `minimax-code` | 设备码授权 / 复用桌面端登录 |
| GLM Coding Plan | `glm-coding-plan` | 浏览器授权 / 导入 ZCode |
| Step Code | `step-code` | 浏览器授权 / API Key / 导入 StepCode |
| Command Code | `command-code` | 浏览器授权 / API Key |
| Cline Pass | `cline-pass` | 设备码授权 / API Key |
| Qoder | `qoder` | 浏览器授权 / PAT / 导入 Qoder CLI |
| OpenDesign | `opendesign` | 浏览器授权 / API Key |
| WorkBuddy | `workbuddy-subscription` | 浏览器授权 / 复用桌面端登录 |
| Qwen Token Plan | `qianwen-token-plan` | API Key（可启用千问原生生图与异步视频工具） |
| MOSBRIDGE | `relayone` | API Key |
| Sub2API | `sub2api` | 自托管部署地址 + API Key（多账号池、自动协议、GPT 推理摘要、可配置生图工具） |
| Ollama Cloud | `ollama` | API Key |
| Google Antigravity | `antigravity-acp` | 复用本机官方 `agy` 登录态，支持 [DSH 与自带工具协作、支持时默认启用的 Auto 模式、原生子代理与长对话恢复](docs/providers.md#15-antigravityacpantigravity-acp) |
| AWS Quick | `aws-quick` | 复用本机 Quick Desktop 登录态 |
| OpenCode Go | `opencode-go` | OpenCode Console API Key |
| GitHub Copilot（订阅） | `copilot` | GitHub 设备码 OAuth |
| 火山方舟（Ark 套餐） | `volcengine-ark` | 套餐专属 API Key（额度需账号 AccessKey） |
| 千帆 Token Plan（百度） | `qianfan-token-plan` | 套餐专属 API Key（个人版 / 企业版） |
| LongCat | `longcat` | 单一 API Key |
| 小米 MiMo Token Plan | `xiaomi-mimo` | Token Plan API Key（三区域站点） |
| 腾讯 TokenHub（Token Plan） | `tencent-tokenhub` | 套餐 Key（额度可选账号 SecretId/SecretKey） |
| 阿里云百炼（Token Plan） | `alibaba-token-plan` | 套餐 Key（额度可选账号 AccessKey） |
| OpenCode Zen | `opencode-zen` | 可免 Key（免费模型）；付费模型用 Key |
| Grok | `grok` | SuperGrok / X Premium+ 订阅 OAuth / 导入 Grok Build / xAI API Key；多账号池、Responses、Imagine 图片/视频 |
| 华为云 CodeArts（码道） | `codearts` | 浏览器 OAuth（PKCE + DPoP）/ 多账号池；自动续期、积分模型目录与额度 |
| Vercel Token Pass | `vercel-token-pass` | Vercel AI Gateway API Key；8 个精选模型、实时目录与缓存统计 |

### 华为云 CodeArts（码道）

在设置页用华为云账号登录后即可使用 CodeArts 的积分模型。线路使用 OAuth2（PKCE + DPoP）换取临时 STS 凭据，聊天请求在宿主内完成华为云签名；支持多账号轮转、自动续期、实时模型目录、模型勾选、上下文窗口覆盖与按账号的积分额度；该线路默认对 DeepSeek V4.1 Flash 开启「精简思考示范」（显式关闭思考时不注入），其他 CodeArts 模型也可在设置中选中并回放自身历史思考。CodeArts 的 OAuth 与模型网关来自客户端协议，非公开 API 契约，上游变更时可能需要重新登录或等待线路适配。

### Vercel Token Pass

粘贴 Vercel AI Gateway API Key 即可使用 Token Pass 的 Kimi K3/K3.1 Pro、GLM 5.3/5.3 Flash、DeepSeek V4.1 Flash（含 1017/1214）与 Amazon Ergo 1.0。线路支持流式思考与工具、同模型历史思考回放、图片输入、实时目录、缓存统计和独立代理；额度请在 Vercel 控制台查看。普通 Key 在套餐额度耗尽或上游故障时可能改用 AI Gateway 余额扣费，如需严格只用 Token Pass，请创建限定 Token Pass 的 Key。

> 部分订阅线路与非公开接口（如 `claude-subscription`、`aws-quick`、`workbuddy-subscription`、`qoder`）可能涉及第三方服务条款限制或上游协议变更；`antigravity-acp` 走 Google 官方 ACP，更新后的条款明确允许在受支持接口内调用未经修改的官方 harness，但仍须遵守其边界，详见[供应线路指南](docs/providers.md)。

## 主要能力

- GPT-6.3 Astra 的「持续」模式仅在 Codex 订阅和 ChatGPT API 线路提供。
- **多账号池与独立代理**：支持顺序耗尽、轮流、固定当前三种轮换策略，遇到限流自动冷却切换；每条线路可单独配置系统代理、自定义代理或直连。
- **上下文与缓存**：Codex 截图按图片预算估算；Kimi 单列压缩用量。K3.1 Pro 标准版默认开启实验性高速亲和，限额空闲续热仍默认关闭，两者均可在「运行增强 → 缓存与上下文」调整。
- **长任务与工具结果**　已开启状态提醒的开源模型按所在路线的有效空间安排提醒。各线路共用[并行读取预览、模型切换后的缓存统计和桌面任务交接](docs/configuration.md#跨线路的长任务与工具结果)。
- **[回合内压缩](docs/configuration.md#回合内压缩与模型检查点)**　长任务完成一个阶段后，助手可申请在下一步开始前压缩历史并带上交接备注。默认使用智能协同，也可切换为保守或积极。
- **DeepSeek V4.1 Flash 1214**　确认版本后使用[精简执行指引](docs/configuration.md#deepseek-v41-flash-1214)，保留用户选择的推理档位。
- **滚动压缩**：支持的线路在缓存仍热时可保留部分早期原文。可在「运行增强」中关闭或按会话查看[本地压缩效果](docs/configuration.md#滚动压缩与效果统计)。
- **压缩模型**：在本地压缩线路的详情页独立选择摘要模型，默认跟随会话模型。跨线路选择会将待压缩的历史发送给目标服务商并使用其额度。
- **跨平台凭据存储**：默认使用系统加密密钥环（Windows DPAPI / macOS Keychain / Linux Secret Service），无桌面环境的服务器可切换为 DSH 凭据库。
- **扩展工具与界面**：内置生图/音频/视频工具、进展更新面板、Mermaid 图表渲染、额度看板卡片，以及随包提供的 `direct` 直通、`dispatch` 调度、`explore` 探索（统一 Supervisor / Worker / Verifier 角色）与 `reverse` 逆向（图/前沿驱动）四套预设。
- **三语支持**：设置页与宿主提示完整支持简体中文、English、Русский。

## 安装

需要 Node.js ≥ 22.19 与 `@deepseek-ai/dsh` `0.2.1-alpha.5` – `0.3.0-rc.4`。Harness `0.3.0-rc.4` 自身要求 Node.js 24.22.3；插件最低仍为 22.19，以兼容旧代 Harness。

```sh
dsh plugin --profile web add @eddyskywalker/dsh-chatgpt-subscription
```

也可在 DSH Web 侧边栏的 **Plugins** 页面直接搜索并安装 `@eddyskywalker/dsh-chatgpt-subscription`。安装预发布版请追加 `@alpha`。

本地源码调试：

```sh
git clone https://github.com/Aa728848/dsh-chatgpt-subscription.git
cd dsh-chatgpt-subscription
npm install && npm run build
dsh plugin --profile web add "link:/absolute/path/to/dsh-chatgpt-subscription"
```

## 快速开始

1. 启动或重启 `dsh web`，进入 **设置 → 订阅服务**。
2. 选择需要使用的线路，完成登录、导入本机登录或粘贴 API Key（无桌面 Linux 服务器请先将账号存储位置切换为 **DSH 凭据库**）。
3. 勾选可用模型并点击 **测试连接**。
4. 返回对话页，在模型选择器中切换使用。

## 文档

| 文档 | 说明 |
| --- | --- |
| [上手指南与场景速查](docs/user-guide.md) | 面向用户的快速上手、四套预设怎么选与常见需求推荐搭配 |
| [各项设置白话手册](docs/settings-guide.md) | 按界面菜单逐项用大白话解释「运行增强」「订阅服务」「子智能体」各项设置 |
| [文档索引](docs/README.md) | 全部核心文档、专项说明与历史归档入口 |
| [供应线路指南](docs/providers.md) | 各线路登录方式、能力边界、额度机制与合规说明 |
| [配置与安全参考](docs/configuration.md) | `cordis.patch.yml` 配置项、代理、存储后端与环境变量 |
| [架构与开发指南](docs/architecture.md) | 目录结构、共享抽象层、开发命令、跨版本兼容与发布流程 |
| [故障排查](docs/troubleshooting.md) | 登录、密钥环、代理、限流与压缩等常见问题 |
| [直通模式说明](presets/direct/README.md) | 内置 `direct` 极简直通预设的定位与适用场景 |
| [调度预设说明](presets/dispatch/README.md) | 内置 `dispatch` 编排预设的使用与规则 |
| [探索模式预设](docs/supervisor-preset.md) | 内置 `explore` 预设的角色分工与薄运行时验收 |
| [逆向模式说明](presets/reverse/README.md) | 内置 `reverse` 图/前沿逆向预设的用法与边界 |
| [更新日志](docs/CHANGELOG.md) | 面向用户的版本变更与影响 |

## 许可

[MIT](LICENSE)
