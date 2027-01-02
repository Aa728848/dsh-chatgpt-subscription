# 供应线路完整指南与接口参考

本文档详细记录 `@eddyskywalker/dsh-chatgpt-subscription` 接入的全部 **32 条供应线路**（Provider）的鉴权方式、协议细节、模型目录策略、多模态与思考档位映射、验证边界以及宿主 HTTP 路由表。

> 跨线路共用的号池调度、存储后端（`poolStorage`）、统一网络代理与环境变量详见 [部署配置与安全参考](configuration.md)。

> [跨线路运行增强](configuration.md#跨线路的长任务与工具结果)按实际模型识别能力。OpenDesign 的 `claude-fable-5.1`、RelayOne 的 Gemini 4 按次型号和价格标记、Ollama 已登记的尺寸标签仅在对应线路生效。Gemini 3.8、3.7、3.6、3.5 Flash 和 3.5、3.1 Flash Lite 使用轻量档，Gemini Helium 使用标准档。请求仍使用原始模型名。

> `poolStorage` 是插件级全局设置，统一决定多账号池、单 Key 线路以及 Kimi Code 等平台凭据的后端，入口在「设置 → 运行增强 → 凭据存储位置」。`keyring` 使用 Windows DPAPI、macOS Keychain 或 Linux Secret Service；显式选择 `credentials` 后，共享账号池、千问、千帆、火山方舟、LongCat、小米 MiMo、腾讯 TokenHub、阿里云百炼与 Vercel Token Pass 的 API Key，以及 Kimi Code 和其他通过平台凭据工厂保存的令牌都写入 DSH 凭据库，在 Linux 上完全不需要 Secret Service。两种后端之间不会自动迁移、复制或回退，切换后只读取新选择；缺少可用桌面密钥环时应显式选择 `credentials`。

---

## 目录

1. [线路总览与合规提示](#1-线路总览与合规提示)
2. [本机登录态收编（Adopt）](#2-本机登录态收编adopt)
3. [Codex（ChatGPT 订阅）：`codex-chatgpt`](#3-codexchatgpt-订阅codex-chatgpt)
4. [Claude（订阅）：`claude-subscription`](#4-claude订阅claude-subscription)
5. [Kimi Code：`kimi-code`](#5-kimi-codekimi-code)
6. [MiniMax Code（编程订阅）：`minimax-code`](#6-minimax-code编程订阅minimax-code)
7. [Command Code：`command-code`](#7-command-codecommand-code)
8. [GLM（ZCode 账号）：`glm-coding-plan`](#8-glmzcode-账号glm-coding-plan)
9. [Step Code（Step Plan 订阅）：`step-code`](#9-step-codestep-plan-订阅step-code)
10. [Cline Pass：`cline-pass`](#10-cline-passcline-pass)
11. [Qoder（订阅）：`qoder`](#11-qoder订阅qoder)
12. [OpenDesign：`opendesign`](#12-opendesignopendesign)
13. [WorkBuddy（CodeBuddy 订阅）：`workbuddy-subscription`](#13-workbuddycodebuddy-订阅workbuddy-subscription)
14. [Ollama：`ollama`](#14-ollamaollama)
15. [Antigravity（ACP）：`antigravity-acp`](#15-antigravityacpantigravity-acp)
16. [Qwen Token Plan（千问）：`qianwen-token-plan`](#16-qwen-token-plan千问qianwen-token-plan)
17. [MOSBRIDGE：`relayone`](#17-mosbridgerelayone)
18. [Claude API：`claude-api`](#18-claude-apiclaude-api)
19. [AWS Quick：`aws-quick`](#19-aws-quickaws-quick)
20. [OpenCode Go：`opencode-go`](#20-opencode-goopencode-go)
21. [GitHub Copilot（订阅）：`copilot`](#21-github-copilot订阅copilot)
22. [火山方舟（Ark 套餐）：`volcengine-ark`](#22-火山方舟ark-套餐volcengine-ark)
23. [千帆 Token Plan（百度）：`qianfan-token-plan`](#23-千帆-token-plan百度qianfan-token-plan)
24. [LongCat：`longcat`](#24-longcatlongcat)
25. [小米 MiMo Token Plan：`xiaomi-mimo`](#25-小米-mimo-token-planxiaomi-mimo)
26. [腾讯 TokenHub（Token Plan）：`tencent-tokenhub`](#26-腾讯-tokenhubtoken-plantencent-tokenhub)
27. [百炼 / 阿里云 / Qwen Cloud（Token Plan）：`alibaba-token-plan`](#27-百炼--阿里云--qwen-cloudtoken-planalibaba-token-plan)
28. [OpenCode Zen：`opencode-zen`](#28-opencode-zenopencode-zen)
29. [Grok：`grok`](#29-grokgrok)
30. [Sub2API：`sub2api`](#30-sub2apisub2api)
31. [ChatGPT API：`chatgpt-api`](#31-chatgpt-apichatgpt-api)
32. [华为云 CodeArts（码道）：`codearts`](#32-华为云-codearts码道codearts)
33. [Vercel Token Pass：`vercel-token-pass`](#33-vercel-token-passvercel-token-pass)

---

## 1. 线路总览与合规提示

每条线路独立注册 DSH `LlmAdapter`、独立维护凭据/账号池（按线路能力）与模型偏好、独立挂载宿主路由与输入框胶囊；单条线路的登录异常、额度耗尽或上游故障**不会**波及其余线路。

| Provider ID | 界面名称（中文） | 上游协议 | 登录 / 凭据方式 | 模型目录来源 | 路由前缀 |
| --- | --- | --- | --- | --- | --- |
| `codex-chatgpt` | Codex（ChatGPT 订阅） | OpenAI Responses / Responses Lite | 浏览器 OAuth（`localhost:1455`）/ 设备码 / 只读导入 Codex CLI | 实时 `/backend-api/codex/models` + 随包兜底 | `/api/dsh-chatgpt-subscription` |
| `claude-subscription` | Claude（订阅） | Anthropic Messages | PKCE 手动粘贴 `<code#state>` / loopback 回调 / 只读收编 Claude Code | 实时 `/v1/models` + 随包能力表 | `/claude/api` |
| `kimi-code` | Kimi Code | OpenAI Chat Completions（可选 Anthropic Messages） | RFC 8628 设备码（`auth.kimi.com` / `.ai`）/ 套餐 API Key | 实时 `/v1/models` + 随包兜底 | `/kimi-code/api` |
| `minimax-code` | MiniMax Code（编程订阅） | Anthropic Messages | 复用/导入桌面端 `auth.json` 或 RFC 8628 设备码 | 随包硬编码目录（6 款模型，含 `DeepSeek-Flash`） | `/minimax-code/api` |
| `command-code` | Command Code | Anthropic Messages / OpenAI Chat Completions / Responses | 浏览器 loopback OAuth（`127.0.0.1:5959+`）或粘贴 API Key | 实时 `/provider/v1/models` + 官方 109 条能力表 | `/command-code/api` |
| `glm-coding-plan` | GLM（ZCode 账号） | Anthropic Messages / OpenAI Chat 兼容（Coding Plan 端点） | ZCode 浏览器轮询 OAuth / 手工粘贴 / 只读导入 ZCode | 随包目录（转录自官方 `zcode-builtin.json`） | `/glm-coding-plan/api` |
| `step-code` | Step Code（Step Plan 订阅） | OpenAI Chat Completions | 云端轮询浏览器授权 / Platform API Key / 只读导入 `stepcode` | 纯实时运行时发现 | `/step-code/api` |
| `cline-pass` | Cline Pass | OpenAI Chat Completions | WorkOS 设备码 OAuth（自动续期）/ API Key 兼容回退 | 随包兜底 + `recommended-models` / models.dev / 网关目录 | `/cline-pass/api` |
| `qoder` | Qoder（订阅） | Qoder 自有（COSY 签名 + 信封 SSE） | 浏览器设备流（全球区）/ 粘贴 PAT / 只读导入 `qodercli` | 实时 COSY 签名发现 + 随包能力兜底表 | `/qoder/api` |
| `opendesign` | OpenDesign | OpenAI Chat Completions | AMR 浏览器设备授权（签发控制 Key + 运行时 Key）/ 粘贴 API Key | 随包 53 模型表 + AMR 控制面与实时 `/v1/models` | `/opendesign/api` |
| `workbuddy-subscription` | WorkBuddy（CodeBuddy 订阅） | OpenAI Chat Completions / Responses / Anthropic Messages / Gemini Generate Content | 浏览器轮询授权 / 只读采纳 CodeBuddy 桌面端登录态 | 实时 `/v3/config` + 本地快照与随包兜底 | `/workbuddy/api` |
| `ollama` | Ollama | Ollama Native `/api/chat` + OpenAI `/v1/chat/completions` | 粘贴 Ollama Cloud API Key | 实时 `/api/tags` + `/api/show` 按模型元数据探测 | `/ollama/api` |
| `antigravity-acp` | Antigravity（ACP） | ACP v1 / stdio JSON-RPC（官方 `agy acp` 服务端） | 复用官方 CLI 自己的登录态（`agy acp --login`）；插件不读取、不保存凭据 | 优先 `session/options`，旧版用 `session/new`，保留本地快照 | `/antigravity-acp/api` |
| `qianwen-token-plan` | Qwen Token Plan（千问） | OpenAI Chat Completions | 单个 Token Plan 专属 API Key，系统加密存储；无账号池 | 官方个人版/团队版 24 个文本与视觉理解模型静态能力表 | `/qianwen-token-plan/api` |
| `relayone` | MOSBRIDGE | Responses / Chat / Anthropic Messages | 多 API Key 存储 + 手动切换，系统加密存储 | 当前 Key live listing + 分组/端点元数据 + 凭据隔离快照 | `/relayone/api` |
| `claude-api` | Claude API | Anthropic Messages（官方 Claude Code 形态） | 加密账号池；每账号独立 API Key + 端点，主备/轮询/粘性调度 | 主账号 live listing + 随包能力表 + 凭据隔离快照 | `/claude-api/api` |
| `aws-quick` | AWS Quick | AIDP 双向 WebSocket（官方 `quickwork-agent` outpost） | 复用 Quick Desktop 凭据库（个人 `social` / 企业 `enterprise`）作为主账号，另可加密保存独立外部 outpost | 固定三种官方响应模式（Fast / Balanced / Smart） | `/aws-quick/api` |
| `opencode-go` | OpenCode Go（订阅） | OpenAI Chat / Responses + Anthropic Messages + Gemini（按模型协议选择） | OpenCode Console 个人 / 服务账号 API Key，独立账号池 | 当前 Key live listing + 凭据隔离快照 | `/opencode-go/api` |
| `copilot` | GitHub Copilot（订阅） | OpenAI Chat Completions | GitHub 设备码 OAuth（Copilot 编辑器同款 OAuth App）+ 会话令牌换取 | 实时 `api.githubcopilot.com/models` + 落盘快照 + 随包兜底 | `/copilot/api` |
| `volcengine-ark` | 火山方舟（Ark 套餐） | OpenAI Chat Completions | 套餐专属推理 Key；账号 AccessKey ID/Secret 仅用于签名查询套餐窗口 | 随包套餐目录（Coding/Agent 两套端点） | `/volcengine-ark/api` |
| `qianfan-token-plan` | 千帆 Token Plan（百度） | OpenAI Chat Completions | 套餐专属 API Key（个人版 / 企业版） | 随包 14 模型表（套餐无 listing） | `/qianfan-token-plan/api` |
| `longcat` | LongCat | OpenAI Chat Completions | 单一 API Key | 实时 `/models` + 落盘快照 + 随包兜底 | `/longcat/api` |
| `xiaomi-mimo` | Xiaomi MiMo Token Plan（小米） | OpenAI Chat Completions | Token Plan API Key（三区域站点） | 随包区域模型表 | `/xiaomi-mimo/api` |
| `tencent-tokenhub` | 腾讯 TokenHub（Token Plan） | OpenAI Chat Completions | 套餐 Key `sk-tp-`；额度可选账号 SecretId/SecretKey | 随包双站模型表（中国 / 全球） | `/tencent-tokenhub/api` |
| `alibaba-token-plan` | 阿里云百炼（Token Plan） | OpenAI Chat Completions | 套餐 Key `sk-sp-`；额度可选账号 AccessKey | 官方个人版／团队版目录：24 个当前条目，另保留旧预览别名 | `/alibaba-token-plan/api` |
| `opencode-zen` | OpenCode Zen | OpenAI Chat / Responses + Anthropic Messages | 可无凭据（免费模型免 Key）；付费模型用 Key | 实时公开 `/models` + 落盘快照 | `/opencode-zen/api` |
| `chatgpt-api` | ChatGPT API | OpenAI Responses | 加密账号池；每账号独立 API Key + Base URL，主备/轮询/粘性调度 | 实时 `/v1/models` + 凭据/端点隔离快照 + 随包兜底 | `/chatgpt-api/api` |
| `grok` | Grok | OpenAI Chat Completions / Responses；Imagine 图片/视频 | Grok Build 设备码 OAuth / 只读导入 `~/.grok/auth.json` / xAI API Key；多账号池 | 实时 `/v1/models` + 落盘快照 + 随包 Grok 4.7/4.6/4.5 | `/grok/api` |
| `sub2api` | Sub2API | Responses / Anthropic Messages / Gemini / Chat Completions（默认按模型自动选择） | 自托管 Base URL + API Key；加密账号池 | 当前 Key 实时 `/v1/models`（OpenAI / Anthropic / Gemini 三形状）+ 账号隔离快照 | `/sub2api/api` |
| `codearts` | 华为云 CodeArts（码道） | OpenAI Chat Completions（华为云签名） | OAuth2（PKCE + DPoP）换取临时 STS AK/SK；加密账号池与自动续期 | 实时 `/v1/model/builtin` 等发现 + 落盘快照 + 随包保守参数表 | `/codearts/api` |
| `vercel-token-pass` | Vercel Token Pass | OpenAI Chat Completions | 单一 Vercel AI Gateway API Key，Host 加密 | 公开 `/v1/models` 精选 ID 过滤 + 落盘快照 + 随包表 | `/vercel-token-pass/api` |
| `composio` | Composio Arena（实验） | AI SDK UI SSE（Dashboard Arena） | Composio Dashboard 登录会话；Host 加密多账号池 | Dashboard Arena 13 个模型与各型号声明，本地预算仅估算 | `/composio/api` |

**图片输入的统一规则**：所有线路的所有可选模型（包括未知、新发现或旧目录标成纯文本的模型）都允许附加图片，DSH 能力上报一律包含图片输入。图片与工具结果中的图片由各协议映射器按真实载荷发送，旧目录能力位只可作为历史元数据，不能再让本地静默丢图。上游是否真正接受图片由上游判定；若上游明确以“不支持图片/视觉/多模态”为由拒绝，错误会说明原因并提示改用接受图片的模型或线路，或移除附件后重试。

> **合规与风险声明**：
> - `claude-subscription` 使用订阅 OAuth 凭据模拟客户端身份转发请求，与 Anthropic 现行服务条款冲突，未获官方授权，存在账号受限或封禁风险。
> - `workbuddy-subscription`、`qoder` 等线路依赖非公开或逆向协议契约，上游可能随时收紧渠道校验或风控策略。
> - `step-code` 的额度查询使用非公开开发者中心接口（与模型请求完全隔离，失败不影响对话）。
> - **`antigravity-acp`：Google 已明确允许官方 harness 的受支持接入。** 更新后的 Antigravity Additional Terms 允许通过受支持接口运行**未经修改**的 Antigravity harness，包括以 ACP 嵌入第三方 UI、从其他 harness 作为工具或子代理调用、使用 CLI headless，以及通过 MCP、skills、rules、hooks、plugins 等受支持扩展进行配置。违规通常导致 Antigravity 访问被暂停并提供申诉恢复，不影响其他 Google 账号功能。本线路运行 Google 官方 `agy` / 官方 ACP 服务端（协议、凭据、网络由官方程序负责，不逆向协议）、单账号不轮换、不读取或搬运任何 Google 凭据；但**修改官方二进制、抽取或代理 OAuth、账号轮换、绕过配额及滥用仍不在允许范围**。自定义可执行文件路径时必须确保仍指向官方未修改版本；需要零争议时请改用 Gemini Enterprise 或 Google AI Studio API Key。
> 请在使用前自行评估账号与合规风险。

---

## 2. 本机登录态收编（Adopt）

多条线路支持一键导入本机已安装的官方 CLI 或桌面客户端登录态，免去重复授权：

| 线路 | 探测路径 | 续期与写回策略 |
| --- | --- | --- |
| `codex-chatgpt` | `$CODEX_HOME/auth.json`（默认 `~/.codex/auth.json`） | **只读快照，永不刷新**；绝不写入或删除 CLI 文件 |
| `claude-subscription` | `$CLAUDE_CONFIG_DIR/.credentials.json`（默认 `~/.claude/.credentials.json`） | **只读快照，永不刷新**；绝不写入或删除 Claude Code 文件 |
| `minimax-code` | `~/.minimax/auth/<buildEnv>/<region>/mcode-public/auth.json` | 有效期内只读复用；临期（5 分钟内）通过临时文件 + `rename` 原子写回，不碰 `auth.lock`，登出绝不删除桌面凭据 |
| `glm-coding-plan` | `~/.zcode/v2/credentials.json`（`ZCODE_DATA_BASE_DIR` 可覆盖） | **只读导入**并走同一兑换链换取 Coding Plan Key（设置 `ZCODE_CREDENTIAL_SECRET` 时无法推导密钥，回落浏览器登录） |
| `step-code` | `~/.stepcode/auth.json` | **只读导入**，不修改原文件 |
| `qoder` | `~/.qoder/.auth/user`（AES-128-CBC 信封） | **只读导入**，自动探测全球区/中国站 userinfo 归属 |
| `workbuddy-subscription` | CodeBuddy 桌面端认证目录（`CODEBUDDY_AUTH_DIR` / `WORKBUDDY_CONFIG_DIR` 可覆盖） | **只读采纳**，桌面账号只能隐藏、绝不删除 |
| `grok` | `~/.grok/auth.json`（`GROK_AUTH_PATH` 可覆盖） | **只读导入**，刷新后的令牌仅写入插件加密存储，绝不回写或删除官方文件 |

**为什么 Codex CLI 与 Claude Code 的导入快照永不刷新？**
这两家的 `refresh_token` 采用单次轮换（rotation），官方 CLI 会在原地刷新自己的凭据文件。若插件与官方 CLI 跨进程各自刷新同一枚令牌，后刷新的一方会触发作废，导致用户被踢出官方 CLI。因此：
- 打开设置页时只做 `stat` 检查文件是否存在，**点击导入前绝不读取令牌内容**；
- 导入行在快照过期后自动退出号池调度，回官方 CLI 重新登录后再点一次导入即可原地更新；
- 点击「停止导入 / 停止收编」只清理插件侧保存的快照，原客户端文件逐字节不变。

---

## 3. Codex（ChatGPT 订阅）：`codex-chatgpt`

- **远程压缩**：内联截图按清晰度预留视觉 token，不再把 Base64 传输长度当成文本。预算只影响触发时机，不改变发出的图片、文本阈值或请求体字节限制。
- **登录方式**：
  - 浏览器 OAuth（PKCE S256，一次性监听 `http://localhost:1455/auth/callback`，5 分钟超时）；
  - 设备码登录（无本地浏览器或远程主机场景）；
  - 只读导入本机 Codex CLI 登录态；
  - 批量导入 CPA ZIP / sub2api JSON，有效账号进入现有账号池，可正常刷新、轮换与删除。
- **上游固定端点**（无自定义 baseURL 覆盖，保障凭据边界）：
  - OAuth 令牌：`https://auth.openai.com/oauth/token`
  - 模型响应：`https://chatgpt.com/backend-api/codex/responses`（携带 `openai-beta: responses=experimental`）
  - 生图 / 参考图改图：`https://chatgpt.com/backend-api/codex/images/generations` 与 `https://chatgpt.com/backend-api/codex/images/edits`（对应工具 `codex_image_generate`）
  - 搜索：`https://chatgpt.com/backend-api/codex/alpha/search`（可在设置页切换为 DSH 搜索后端）
  - 额度：`https://chatgpt.com/backend-api/wham/usage`（含 Codex、Code Review 窗口、Credits 与 Reset Credits）
- **请求压缩**：官方 Codex 后端的 HTTP `POST /backend-api/codex/responses` JSON 超过 4 KiB 时使用 zstd（`Content-Encoding: zstd`）并移除手工 `Content-Length`；仅当原始与压缩体都不超过 128 MiB 且原始大小不超过压缩后的 100 倍时压缩，解压后逐字节一致。WebSocket 不在此次请求体压缩范围；压缩失败直接原文，415 或明确编码拒绝时同账号原文重发一次并按端点暂停压缩 30 分钟，不记为账号故障。`DSH_CODEX_REQUEST_COMPRESSION=0` 可关闭。
- **额度与多账号轮换**：优先使用最近额度快照显示仍有套餐额度的可用账号，再试额度未知的账号；最后才选已知套餐用完、仍有可用 Codex credits 且未达到消费上限的账号。同一优先级内保持已有轮换策略。插件不会为选账号而轮询账单，也不会自动充值或兑换重置券；实际扣费由上游决定。
- **协议与参数对齐官方 Codex CLI**：
  - 支持标准 Responses 与 `Responses Lite`（按模型目录声明自动切换 `additional_tools` 等请求形状）；
  - 多轮会话携带稳定的 `prompt_cache_key`，并在上游下发 `x-codex-turn-state` 时回传续接；基础指令是 `input` 内的 developer 消息，标准和 Lite 请求均按实际基础指令与工具声明协调并发冷前缀；
  - 推理摘要默认选择「自动」，在支持的模型上请求摘要，不改变思考深度。生成摘要可能消耗额外额度；选择「无」可关闭，选择跟随服务商时不指定摘要。已保存的选择保持不变；
  - 输出详细程度默认按目录声明发 `low`（仅对声明 `supportsOutputVerbosity` 的模型发送）；
  - **原生 remote-v2 上下文压缩**：按模型目录的 `auto_compact_token_limit`（缺省为窗口 90%）在正常回合前发送 `compaction_trigger`，将不透明 checkpoint 随助手消息 `replayState` 持久化并用于后续线上投影；原生路径可用时跳过 DSH 的压力、模型切换、临期与手动本地摘要及工具结果剪裁，明确 400/404 拒绝、上下文溢出或关闭环境开关后恢复完整历史和宿主回退。设 `DSH_CODEX_REMOTE_COMPACTION=0` 可整体关闭；
    - 窗口与告知 DSH 的一致：设置页的模型上下文窗口覆盖同时决定原生压缩点，占用显示与实际压缩用同一个窗口；
    - 用量以服务端计数为准：每次回答随 `replayState` 记下服务端报告的 `input_tokens` 与本地对同一请求的估算，下一次请求按「上次服务端计数 + 估算增量」判断是否到达阈值（与官方客户端口径一致）；刚压缩后的回答不记录（其请求保留了后续请求不再发送的回合尾部）；没有这条记录时（首个请求、压缩后第一个请求、换模型、旧会话）退回整体估算；
  - **不发送 `max_output_tokens`**（订阅端点在多款模型上对显式 `max_output_tokens` 返回 400）；模型最大输出（GPT-6 系列 128K，其余 32,768）只作为目录事实，DSH 上下文压缩对 GPT-5/6 统一按 32,768 规划输出预留（`defaultMaxTokens`）；
  - **WebSocket 增量传输**（默认开启，协议形状参照官方 Codex CLI）：主回合请求经 `wss://chatgpt.com/backend-api/codex/responses` 发送，同一对话的后续请求在请求字段不变、历史只在末尾增长时，只发送新增条目并带 `previous_response_id`，已发出的历史与图片留在连接中不再重传；历史被编辑、压缩或请求字段变化时完整发送。辅助请求（标题、摘要等）与远程压缩请求仍走 HTTP。服务端每条连接最多保留 60 分钟，到点会打断进行中的回答，因此连接用满 50 分钟后在两次请求之间换新连接（新连接完整发送一次）；仍被上限打断的回答退役该连接，由线路重试策略在新连接上重做这一步，不回退 HTTP。连接失败按官方语义在当前会话内永久回退 HTTP（该会话后续请求不再尝试 WebSocket，新会话不受影响）；设置页可关闭，部署环境变量 `DSH_CODEX_WEBSOCKET=0/1` 优先；
  - **Codex CLI 客户端版本自动同步**：默认上报经官方 `rust-v0.177.4` 源码核验的 `0.177.4`（用于请求 `user-agent` 与模型列表的 `client_version`）。后台每日读取 npm latest，只采纳已登记的已核验版本；活动中的对话结束后空闲 5 分钟才切换，设置页会显示版本来源和待切换版本。`DSH_CODEX_CLIENT_VERSION` 可显式固定；缓存位于 `$DSH_HOME/storages/codex-client-version.json`；
  - 单次请求图片内联负载默认上限 **2 MiB**，按一次请求实际发送的内容计算（WebSocket 续接只计新增条目），可在设置页按 MiB 调整；部署环境变量 `DSH_CODEX_MAX_IMAGE_BYTES` 仍优先覆盖。超限时按最旧优先替换为可见文字占位，并记住已省略的图片，在后续请求中保持省略以保护前缀缓存；裁剪到低水位时仍会保留最新一张自身未超过上限的图片；请求前会按 GPT 高细节档把图片缩到长边不超过 2048、图块不超过 2500 个（32 px 一块），单张图片本身就超过上限时再向附件存储要一份按字节缩小的请求版本（约占上限一半），存储无法生成时仍按原规则占位；
  - **音频输入（GPT-6.3 Astra）**：在输入框附上 `.wav` / `.mp3` / `.m4a` / `.webm` / `.ogg` 录音后，模型只收到带 id 的 `<audio ...>` 标签和 `audio_read` 工具提示，不会自动收到整段音频。宿主会提前探测时长并写入标签，模型可直接按时间段读取需要的片段（单段最多 20 分钟）；标签缺少时长时才需要先调用 `metadata_only`。切片用原编码复制，不重新解码，质量不变，工具结果中的音频在后续请求注入并按现有规则无损压缩发送。只有目录声明 `audio` 的模型会收到该提示与工具；上传的超大文件也可以通过 `audio_read` 分片读取，单段 50 MiB data URL 上限保持不变。
  - **视频理解（GPT-6.3 Astra）**：订阅后端不接受官方的 `video_read` 工具（实测 400），所以本机装有 ffmpeg / ffprobe（或设置 `DSH_FFMPEG` / `DSH_FFPROBE`）时，插件为 GPT-6.3 Astra 声明视频输入并提供 `video_read` 工具：输入框附上的视频只以带 id 的标签出现，模型先取元数据，再按时间段读取抽帧（JPEG，默认长边 768 px）和音轨（24 kHz 单声道 WAV），行为对应官方 client 模式的 `video_read`。单次最多 64 帧、300 秒音频，超出时返回原因让模型缩小范围；视频本身不离开本机；
  - 生图工具支持可选尺寸、质量、透明背景、GIF 帧参数及最多 5 张本地 PNG/JPEG/WebP 参考图；新参数仅在显式提供时发送，上游拒绝时明确报错，不静默降级。工具只在本线路启用且设置页“启用生图工具”开启时注册；默认关闭，修改后重载插件生效。
- **可选 Dots 工具**：设置页的「增强功能」中开启「启用 Dots 工具」后，注册 `chatgpt_dots_list`、`chatgpt_dots_messages`、`chatgpt_dots_send`、`chatgpt_dots_wait` 四个工具；它们复用本线路账号池，访问 `/backend-api/tbo` 与 `/backend-api/messaging/rooms/*`，可列 Dot、发任务、读消息并轮询等待回复。默认关闭，且账号必须已开通 Dots；`/backend-api/tbo` 返回 404/403 时会明确提示当前账号没有该权限。
- **随包兜底模型表**：
  - GPT-6 家族：`gpt-6.3-astra`、`gpt-6.2-astra`、`gpt-6.2-sol`、`gpt-6.1-sol`、`gpt-6.1-terra`（默认窗口 500K）、`gpt-6-astra`、`gpt-6-sol`、`gpt-6-luna`（默认窗口 272K，最高可覆盖至 **872K**；档位 `low`/`medium`/`high`/`xhigh`/`max`，历史 `none`/`minimal` 自动折算为 `low`）；
  - 官方目录列出 `ultra` 的模型（GPT-6.3 / 6.2 Astra、6.2 / 6.1 / 6 Sol、6.1 Terra、6 Astra、5.6 Sol / Terra）在 `max` 之后提供「ultra」：按官方客户端的解析发送模型的多智能体档位（目录未写时用 `max`，GPT-6.3 Astra 为 `xhigh`），并在该回合附上官方的主动分派说明，鼓励模型把可并行的工作交给子智能体；辅助请求只沿用档位，不带说明；
  - `gpt-6.3-astra` 在普通档位末尾额外提供「持续」：选择后按官方 Codex 的 persistent 说明段继续工作，请求按官方客户端的做法发送思考强度 `disabled`（官方 Codex 把「持续」档在线上映射为这个值）；该模式与普通思考档位互斥，并可能显著增加 token 消耗；
  - GPT-5.6 及更早家族：`gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.6-luna`、`gpt-5.5`、`gpt-5.4`、`gpt-5.4-mini`、`gpt-5.3-codex-spark`（最高可覆盖至 **1M**）；
  - 实际可选模型以账号实时 `/backend-api/codex/models` 返回清单为准，本地持久化目录快照加速冷启动。

### 宿主路由（`/api/dsh-chatgpt-subscription`）

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| `GET` | `/status` | 账号（脱敏）、连接状态、额度、抓取后端状态及本机 Codex CLI 文件存在性 |
| `GET` | `/hub/overview` | 订阅中心首页 32 条线路的聚合只读摘要 |
| `GET` / `POST` | `/update`（检测 / 应用） | 检查 npm 新版本并在支持的部署上一键升级插件 |
| `POST` | `/i18n/locale` | 客户端向宿主同步当前界面语言（`zh` / `en` / `ru`） |
| `POST` | `/login/start` | 启动浏览器回调 OAuth 登录 |
| `POST` | `/login/device/start` | 启动设备码登录，返回 `userCode` 与校验链接 |
| `GET` | `/login/events?loginId=...` | SSE 订阅登录进度 |
| `POST` | `/login/cancel` | 取消进行中的登录 |
| `POST` | `/adopt` / `/adopt/disable` | 导入或清除本机 Codex CLI 登录快照 |
| `POST` | `/accounts` | 号池操作（设为主账号、别名、冷却清理、轮换策略等） |
| `POST` | `/accounts/import` | 导入 CPA ZIP / sub2api JSON（原始文件上传，自动识别格式） |
| `POST` | `/storage` | 切换全局号池存储后端（`keyring` / `credentials`） |
| `POST` | `/logout` | 注销并清理凭据与额度缓存 |
| `POST` | `/token/refresh` | 手动刷新访问令牌 |
| `POST` | `/quota/refresh` | 强制刷新订阅额度（遵守 15s 节流与 `Retry-After`） |
| `POST` | `/quota/reset-credit/use` | 使用一次可用的额度重置卡（Reset Credit） |
| `POST` | `/connection/test` | 测试当前账号连接 |
| `GET` | `/compaction/routes` | 仅查询各本地压缩线路的模型选择和可写状态，不刷新账号或额度 |
| `POST` | `/compaction/candidates` | 读取当前可用的上下文压缩候选模型列表 |
| `POST` | `/preferences/update` | 更新代理、搜索来源、压缩模型、模型勾选与窗口覆盖等偏好 |
| `GET` | `/subagent-route-audit` | 读取子代理路由审计摘要 |

---

## 4. Claude（订阅）：`claude-subscription`

- **鉴权与客户端身份**：
  - 使用 Claude Pro / Max 订阅 OAuth 令牌访问 `POST https://api.anthropic.com/v1/messages?beta=true`（`Authorization: Bearer <token>`，严格省略 `x-api-key`）；
  - 使用第一方 Messages 形态：共享 Claude Code 版本与 cch 种子、5 个第一方头、含 cch 的计费块、metadata/diagnostics、OAuth 第一方 beta 和有序 system/cache_control；连接探测也走同一签名接缝。OAuth 授权默认入口为 `https://claude.com/cai/oauth/authorize`；
  - OAuth PKCE 的 `state` 与 `code_verifier` 独立随机生成，支持**手动粘贴 `<code#state>`**（默认）与 **loopback 自动探测端口回调**两种模式；单次授权通过 CAS 防重兑换。
- **请求压缩**：最终签名后的 `POST https://api.anthropic.com/v1/messages` JSON 超过 4 KiB 时使用 gzip（`Content-Encoding: gzip`）并移除手工 `Content-Length`，解压后保持签名原文逐字节一致；预算恢复后重试会重新签名并重新压缩。压缩位于上下文预算恢复层内侧；压缩失败直接原文，415 或明确编码拒绝时同账号原文重发一次并按端点暂停压缩 30 分钟，不记为账号故障。GET 模型列表与小请求不压缩，`DSH_CLAUDE_REQUEST_COMPRESSION=0` 可关闭。
- **模型能力与思考模式**：
  - 随包内置 20 款 Claude 模型能力表（含 Opus 5.6、Sonnet 5.6、Opus 5.5、Sonnet 5.5、Haiku 5.5 等），实时可调用清单以 `GET /v1/models` 为准；未识别的新模型按官方规则继承当前代模板（adaptive thinking、effort、图片输入）；
  - **Claude 5.6 系列（Opus 5.6 `claude-opus-5-6`、Sonnet 5.6 `claude-sonnet-5-6`，2026-12-21 发布）**：1M 上下文、128K 最大输出、图文输入，知识截止 2026-10；自适应思考常开，支持 `low/medium/high/xhigh/max` 五档，关闭思考（含 `between_tools`）、手动 budget、非默认采样参数均为 400；默认选择列表槽位已更新到 5.6。本订阅目录这两行按 pi-ai 1.11.0 `anthropic.json` 快照（18 条 `anthropic-messages` 条目）转录：快照 `compat.supportsMidConvoEffort` 为 `true`，故 `thinkingMode` 为 `mid-convo`，发送 adaptive + `block_binding: drop_block` 前缀绑定并始终发送 `output_config.effort`（显式选档位时原值透传，未选档位或请求 `none` 时发送 `high`，`none` 不产生 `disabled`；这与 Claude API 线路 5.6 省略 `output_config` 保留服务端 `medium` 默认的处理不同）。两者支持对话中 system 消息；第一方端点不提供 fast mode（Opus 5.6 快速模式仅限 Google Cloud），因此目录 `fastMode` 为 `null`，开启快速模式也不会向其发送 `speed`。Opus 5.6 在 Claude API 要求 30 天数据保留（非合格 ZDR 组织会 400），且 5.6 思考块绑定产生它的账号（跨账号会被上游丢弃、不影响请求成功）；官方未公布订阅网关对 5.6 的版本拒绝地板，故未猜测 `minCliVersion`；
  - 本地预检 `minCliVersion`（如 Opus 5.5 要求 `>= 2.1.280`，插件默认申报版本高于表内全部门槛，亦可用 `DSH_CLAUDE_CLI_VERSION` 覆盖）；
  - 四档思考形态按模型精确匹配：`mid-convo`（adaptive + `block_binding: drop_block` + `output_config.effort`）、`adaptive`（绑定前缀模型自动附带 `block_binding: drop_block`）、`budget`（`budget_tokens`，为正文至少预留 1024 token）、`none`；带签名的 `thinking` / `redacted_thinking` 块原样回放；
  - 支持合法位置的会话中途原生 `role: 'system'` 消息；单图 5 MiB base64 防线与整请求 8 MiB 图片预算独立执行；
  - **单轮提醒 `clear_at`**：仅对支持对话中 system 消息的模型，将一次性工具提醒（进展催办、重复刹车、失控/空转提醒、直调提醒及工具参数纠错）在位置合法时发为带 `clear_at: 'next_user_message'` 的独立 system 消息：只含文本、不带缓存断点，在下一个 user / tool_result 轮出现后不再渲染（但仍原样保留在历史里）；跨轮持续生效的看板/时间线策略、计划模式约束、目标与状态锚不纳入。上游曾拒绝 system 角色而记入能力记忆折叠时自动退回用户文本形态。非 Haiku 底集已含对应 beta 头，Haiku 在请求体含 `clear_at` 时按体补头并去重；
  - **单次输出上限**：默认发送模型本身的上限；设置卡可按模型改为更小的值（含思考），作用同官方 `CLAUDE_CODE_MAX_OUTPUT_TOKENS`，可给对话多留上下文，但回复写到上限会被截断、本轮随之结束。
  - **提示缓存 TTL** 分两档设置：主对话可选「跟随官方（1h）/ 1 小时 / 5 分钟」；主对话以外的请求（子代理会话、上下文压缩、生成标题等带 purpose 的辅助请求）单独设置，默认「跟随官方（5 分钟）」，与官方 Claude Code 一致；快速模式与 cache-keepalive 是两个独立、默认关闭的开关。开启后者时仅 1h 主请求携带 cache-keepalive beta，等待续热优先按上一响应的 request-id 调用 cache_touch，失败回退原轻量请求；touch 固定产生该响应的账号。
  - 官方 context_management、尾部 assistant 防护、thinking-token-count 摘除重试与按账号+模型的 7 天能力记忆均已接入；压缩请求跟随会话最近主轮次 effort。cache_touch 的真实订阅直连和 55 分钟效果尚未验证。
  - **等待续热（仅 1 小时档，含「跟随官方」）**：主会话空闲满 55 分钟（TTL 前 5 分钟）且仍有子代理或后台任务在跑时，自动发一次很小的续热请求保住前缀缓存，该轮结束后重新计时；5 分钟档从不续热。空闲时钟从请求**发出**时算起，沿用全局 `cacheWaitWarmup` 开关；新的 cache-keepalive 开关只把优先续热方式换成 cache_touch，失败仍走这里的真实请求。每次 steer 续热是一次真实请求，按缓存读取价格读回整段前缀并计入订阅额度。选号与该会话下一次真实请求完全一致（默认 sequential 取 primary、sticky 取上次账号，只在凭据失效或账号级限流后换号）；若把轮换策略显式设为 `round-robin`，续热可能落到另一个账号、白写一次缓存。
- **全部任务完成后压缩（默认关）**：与「本轮结束后压缩」配合使用，本身不触发压缩。两者都开启时，一次性开关会保持到整批子代理与后台任务结束再压缩主对话并自动关闭；只勾本轮开关时仍在正常轮末压缩。只作用于主对话，子代理仍由「子代理完成后自动压缩」控制；仅 1 小时缓存档生效（5m 档视为未开启），上下文不足「设置 → 运行增强 → 缓存与上下文 → 压缩阈值」时关闭开关但不压缩。
- **额度与换号约束**：
  - 合并 `GET /api/oauth/usage`（0–100 百分比）与 `/v1/messages` 响应头（0–1 分数）双源额度；
  - 仅在凭据失效或账号级限流时换号（最多 3 次），全局过载/5xx 不换号，**一旦已产生流式输出绝不中途换号**。

### 宿主路由（`/claude/api`）

`GET /status` · `POST /login` · `GET /login/status` · `POST /login/cancel` · `POST /login/input` · `POST /adopt` · `POST /adopt/disable` · `GET|POST /quota` · `GET|POST /models` · `GET|POST /settings` · `POST /catalog/refresh` · `POST /connection/test` · `POST /accounts` · `POST /logout`

---

## 5. Kimi Code：`kimi-code`

- **鉴权与区域**：
  - 专用于 **Kimi Code 订阅**（`https://api.kimi.com/coding/v1`，与 Moonshot 按量开放平台互不通用）；
  - 采用 **RFC 8628 设备码登录**（默认中国大陆 `auth.kimi.com` / `api.kimi.com`；国际区可通过 `DSH_KIMI_CODE_OAUTH_HOST=https://auth.kimi.ai` 与 `DSH_KIMI_CODE_BASE_URL=https://api.kimi.ai/coding` 切换）；
  - 访问令牌提前续期、并发单飞；重新登录操作严格校验账号身份一致性，防止浏览器串号覆盖。
  - 也可在账号卡点 **API Key 登录**，粘贴 Kimi Code 控制台创建的会员 API Key（`POST /kimi-code/api/login/api-key`）：先用 `GET /v1/models` 验证（首选区域 401 时再试另一区域），通过后加密入池；Key 不刷新、不过期，按摘要去重，失效后在该行「重新登录」粘贴新 Key 即可原位替换。Moonshot 开放平台的 Key 不可用。
- **高速亲和（实验性，默认开启）**：仅 `k3.1-pro` 普通版的 OpenAI 请求；按账号、区域、服务地址和模型隔离。只在新会话首发时选键，不改变模型、账号、思考档位或本地会话。压缩沿用已有绑定，标题请求不带键，预热和辅助请求不参与测速。
  - 开启后仅用成功主请求从首个输出片段到用量返回的时间测速。输出至少 256 token、历时至少 1 秒，排除超过 400 token/s 的异常样本。取最近三次有效速度的中位数，优先复用至少 65 token/s 的最快候选；跨天和重启不清空样本，后续正常回复持续复验。最近三次中有两次低于门槛时，不再向新会话推荐该键。
  - 已有绑定不因降速而重选。记录保存在本机私有文件 `storages/kimi-code-speed-affinity.json`，每个范围最多保留 32 个候选、512 个绑定。复用的是上游缓存提示，不代表能指定推理节点。
- **流式视觉平滑（默认开启）**：主对话上游成簇交付时，正文与思考按约 30 ms 的显示间隔释放，大增量会在 Unicode 码点边界拆分；连续突发最多增加约 1.2 秒展示时间，自然到达间隔足够时不额外等待。只改变可见增量的交付节奏，不改写工具参数、用量、结束事件或回答文本，也不能消除上游真实等待；标题、压缩等辅助请求不延迟。设置 `DSH_KIMI_CODE_STREAM_SMOOTHING=off` 可关闭。
- **模型、思考与协议特性**：
  - 覆盖 `k3`、`k3-256k`、`kimi-for-coding`、`kimi-for-coding-highspeed`、`k3.1-pro`、`k3.1-pro-highspeed`、`k3.2-flash`，实时以 `GET /v1/models` 为准；默认走 OpenAI Chat Completions，实时目录声明支持时可走 Anthropic Messages（携带 `clear_thinking_20251015` 与尾部可缓存块 `ephemeral` 断点）；
  - **K3.2 Flash（`k3.2-flash`）**：旧 Andante／新 Plus 及以上均支持最高 1M（1,048,576）上下文、原生图片与视频、消息级动态工具。思考可选 `low` / `high` / `max`，默认及日常推荐 `high`，不可关闭。新老套餐的 **token 额度是 K2.8、K3.1 Pro 等模型的数倍**。官方未给出精确倍率，卡片显示这一比较，不换算成每次请求的消耗倍数。
  - **Flash 输出与权重**（2026-12-24 核对）：Kimi Code 未公布单次输出的默认值和独立上限。1M 是上下文窗口；[按量开放平台](https://platform.kimi.com/docs/guide/kimi-k3-2-flash-quickstart.md)的 `kimi-k3.2-flash` 参数（`max_completion_tokens` 默认 131,072、最大可设 1,048,576）不适用于推定订阅限制。[发布博客](https://www.kimi.com/en/blog/kimi-k3-2-flash)预告的每百万 token 输入 $0.30、输出 $1.20、缓存输入 $0.006 也不是订阅倍率。官方预告将开放权重，尚未在 [Moonshot AI 模型库](https://huggingface.co/moonshotai/models)查到该型号的权重文件。
  - **K3.1 Pro 与 K3**：按[官方模型配置](https://www.kimi.com/code/docs/kimi-code/models.html)，旧 Moderato／新 Plus 支持 256K，旧 Allegretto／新 Pro 及以上可用 1M 和 K3.1 Pro 高速版。高速版输出约为普速版的 2–3 倍，额度消耗约为普速版的 2 倍。卡片以 `k3-256k` 为 1×，普速版 2×、高速版 4× 均为插件估算。`k3`、`k3-256k` 已标记「即将下线」，官方未给出具体日期；插件提示但不主动禁用或改选模型。
  - **K3.2 Flash 运行画像（对标 DS V4.1 Flash 1214 策略）**：官方[发布博客](https://www.kimi.com/en/blog/kimi-k3-2-flash)基准图在 `max` 档评测（编码基准用 Claude Code harness，temp=1.0/top-p=0.95）直接对比 1214（1214 列数值亦与 DeepSeek 官方 HF README 逐项吻合）：Terminal-Bench 4.1 60.6 对 61.1、Terminal-Bench Science 47.1 对 46.5、FrontierSWE v2 46.2 对 39.7、SWE-marathon v1.2 48.3 对 46.7、SWE-sweep 13.8 对 13.1、ProgramBench 54.5 对 52.0、AA-Briefcase Elo 1747 对 1634、APEX-Agents 76.2 对 74.0、GPQA-Diamond 93.2 对 92.2；OSWorld v2.1 82.1 对 83.3。整体与 1214 同档（同时低于 Opus 5.5 等前沿模型，HLE-Diamond 39.0 对 67.9），故能力档位记 `standard`（软压缩水位偏移 0%，与 1214 一致），不因 Flash 命名归轻量档。针对官方三项已知局限挂载 `kimi-k32-flash` 画像（依据[型号与线路映射](../src/host/runtime/open-models/identity.ts)精确匹配，走「开源模型专项优化」热开关与 `scaffoldingMode`，`minimal` 下关闭；不扩展 DeepSeek 专有推理回放或示范）：
    - **思考强度不改**：`low/high/max` 与默认 `high`、线上 `reasoning_effort` 全部原样发送，`max` 不被改写为低档；
    - **过度思考（Max）**：静态尾部纪律引导用最小工具验证假设、证据足够即行动；挂接与 1214 同源的无进展分级软提醒（6/10/14 无进展步数或累计 24k/48k/80k 无进展推理字符），但采用**纯软提醒模式**（关闭 32K 硬断流，不取消请求、不截断正常 Max 长推理）；
    - **调查与执行**：K3 系列原生只读检查按真实证据去重，连续 8 次（估算上下文 ≥200K 时 6 次）才提醒；新文件、读取范围或内容重置计数。K3.2 Flash 在 Code Mode 下还观察子调用和程序输出。已授权的修复先做小复现，修改后回测原失败；见[执行策略](open-model-execution.md)。
    - **输出**：宿主或进度工具已提供播报说明时不再追加相同指引；最终回答服从用户的篇幅与格式要求。
  - **K3.2 Flash 缓存保护**：完整继承 K3.1 的全部线路级缓存保护（25 分钟前缀缓存 TTL 策略、账号亲和 `cacheAffinity`、稳定 `prompt_cache_key`、热缓存期跳过工具结果裁剪与冷窗口批量瘦身、timeline 与 PTC-SDK 缓存守卫、Anthropic `ephemeral` 断点与 `clear_thinking`、热缓存压缩路由留守、同模型空闲续热校验），并叠加画像级 `prefixCacheGuard` / `cacheWarmup` 双保险。状态锚与软提醒都只在消息尾部追加（`prompt_cache_key` 仅由会话 ID 派生、不依赖消息内容），不改写既有前缀；状态锚默认与 K3/K3.1 Pro 一致采用 `recovery` 模式（仅在压缩恢复与跨水位时提醒，配 Kimi 规则行，不发周期锚，可通过「模型状态锚」热切换），无进展治理保留软提醒；仅 K3.1 Pro 专属的实验性高速键复用（`kimiSpeedAffinity`）不扩展到本模型。
  - **大 `code_run` 复合结果通用无损成员清单（所有 `cache-warmup` 准入线路）**：`planObsCompositeProjection` 原先硬要求 `[OBS]` 观测头开头且非 spill 场景要求导航意图，而瀑布里 `cache-warmup` 先于观测头执行，导致普通 `inspect({...})` 大对象常退回原样灌入上下文；不可恢复 spill 还会把截断块连同失效临时路径整份保留。现已对**全部准入线路与所有模型通用修复**：无 `[OBS]` 头的严格 util.inspect 多成员对象（≥2 个成员且含字面值成员）与有头格式同等走 `composite-manifest`；不再要求导航意图（成员清单不是摘要，原文逐字节存入本插件持久 `ref://`，上下文只放索引与 `cache_warmup_result query` 定位说明）；不可恢复 spill 走独立的 `partial-spill` 策略：可用原文逐字节存持久 ref，上下文只放有界摘录并在首行明确标注 `partial source`。`preserveVerbatim` 收窄为仅明确审查/评审/审计/逐行核对意图（普通“检查/测试/验证/修改”不再触发），显式 `preserveVerbatim: true` 与单成员不换清单规则保持不变；`isSyntheticUserMessage` 同时忽略一切非 `user` 的 `source.kind`，防止插件/上下文消息篡改用户意图。K3.2 Flash 纪律段另加程序内先筛选再输出（总输出约 ≤6,000 字符）与 `query` + 小页补读引导。
  - 严格遵循 K3 规范：思考档位仅发模型声明集合（`low` / `high` / `max`；`k3.1-pro` 系列与 `k3.2-flash` 仅支持思考模式、不可关闭思考，误传关闭时按线路规则提升为 `low`），开启思考时历史 assistant 消息必带 `reasoning_content`，不发 `temperature`，`stop` 裁剪至 ≤5 条且每条 ≤32 字节；
  - **跨模型切换**：从其他线路或模型切到 Kimi 后，历史中不属于当前 Kimi 模型的思考不再作为 Kimi 自己的思考回放；OpenAI 面以空思考字段、Anthropic 面以极简占位文本满足 Preserved Thinking 协议，回答正文与工具调用保持不变。
  - 支持消息级动态工具声明（`dynamically_loaded_tools`：`k3`、`k3-256k`、`k3.1-pro` 系列、`k3.2-flash`、`kimi-for-coding` 声明支持，实时目录声明优先），并在工具调用批次未闭合前自动缓冲中途插入的系统/用户消息，杜绝工具结果乱序 400；
  - 支持视频输入（`k3`、`k3.2-flash`、`k3.1-pro` 系列、`kimi-for-coding`、`kimi-for-coding-highspeed`）；输入框直接添加的视频会自动作为视频输入发送，另注册 `kimi_attach_video` 工具用于指定本地路径或 http(s) 链接（视频预算 48 MiB base64）；
  - **粘性双水位内联图片预算**：默认 20 MiB 高水位 / 10 MiB 低水位（`DSH_KIMI_CODE_MAX_IMAGE_BYTES` 可覆盖），只计量实际发送的 base64 字节；OpenAI 协议下成功上传的 `ms://` 图片引用不占该预算，上传失败回退为内联时重新计量。已淘汰旧图持久化记录，避免后续轮次反复重算打断前缀缓存；
  - **请求体守卫与自动压缩衔接**：1M 档模型默认上限 **24 MiB**、256K 档默认 **2 MiB**（`DSH_KIMI_CODE_MAX_BODY_BYTES` 可覆盖），超限抛出 `CONTEXT_WINDOW_EXCEEDED` 交由 DSH 自动压缩重试；另支持 `DSH_KIMI_CODE_BYTES_PER_TOKEN` 提前压缩折算；
  - **缓存预热与等待策略**：自动监测约 25 分钟前缀缓存存活窗口，配合 `cache-warmup` 子系统（大结果 `ref://` 预览 + `cache_warmup_result` 精确分页补读）、主代理等待子代理或后台任务期间的可选轻量续热（决策点为 TTL 前 5 分钟，默认 20 分钟），以及四段式重复工具调用刹车（`KIMI_CODE_REPEAT_BREAKER`）。
  - **普通空闲续热**：独立开关，默认关闭。仅对能确认原账号和有效期的 OpenAI 协议主会话生效，详见[配置](configuration.md)。
  - **压缩诊断**：最近一次压缩用量、账号变化与主请求分开显示。状态接口保留最近 20 次有会话标识的辅助请求，含重试、上游请求标识和脱敏前缀比较，不计入主请求命中率。
  - **共享化边界**：结果预览与分级重复提醒可覆盖其他受控线路；静态前缀排序和 in-flight 冷启动协调已复用到 Codex、Step、Claude、MiniMax。账号亲和、warm 跳过和 hosted media 仍按各线路证据与 `promptCacheOverrides` 启用；等待续热另按线路策略开放给 Qoder 与 MiniMax，Kimi 的 TTL、协议字段和错误词表不向外复制。
  - **慢预填充与断流**：首 chunk 前允许等待 360 秒，专用响应头传输兜底为 420 秒；首 chunk 后按 120 秒传输活动预算检测断流。看门狗 TIMEOUT 不自动重试，避免上游已接收长前缀后重复写入缓存并消耗额度。
- **额度窗口**：按[官方会员权益](https://www.kimi.com/code/docs/kimi-code/membership.html)，新老**个人套餐**均已取消周限额，保留 **5 小时滚动窗口**，并与 Kimi 会员共享**月总额度**。同一账号的设备和 API Key 共用额度；开启加油包后，订阅额度用尽可继续扣减加油包余额。按[官方错误参考](https://www.kimi.com/code/docs/kimi-code/error-reference.html)，企业版成员仍可能受 7 天窗口限制。插件按账号返回的数据展示，兼容周窗口及单列的 Kimi Code 月度池。

### 宿主路由（`/kimi-code/api`）

`GET /status` · `POST /login` · `GET /login/status` · `POST /login/cancel` · `POST /logout` · `GET|POST /quota` · `GET|POST /models` · `POST /catalog/refresh` · `POST /connection/test` · `POST /accounts`

---

## 6. MiniMax Code（编程订阅）：`minimax-code`

- **鉴权与桌面端共生**：
  - 接入 MiniMax Code 编程订阅 Anthropic Messages 接口（国区 `agent.minimax.cn` / 国际区 `agent.minimax.io`，仅使用 `Bearer` 认证）；
  - 优先只读复用本机桌面端 `~/.minimax/auth/<buildEnv>/<region>/mcode-public/auth.json`（或显式导入号池），无桌面端时使用 RFC 8628 设备码登录并存入 `$DSH_HOME/storages/minimax-code-credentials.json`；
  - 单次刷新令牌提前 5 分钟按身份单飞轮换，落盘前先核对磁盘是否已被桌面端刷新，避免跨进程误判失效。
- **模型、思考与媒体能力**：
  - 因上游订阅网关未开放 `GET /v1/models`，随包内置硬编码目录（`MiniMax-M2.7`、`MiniMax-M2.7-highspeed`、`MiniMax-M3`、`MiniMax-M3.1-Flash`、`MiniMax-M4`、`DeepSeek-Flash`）；其中 `DeepSeek-Flash` 是 MiniMax M Plan 全档位提供的自托管 DeepSeek V4.1 Flash 1214，不是 MiniMax 自研型号，按 1M 上下文、393,216 输出上限及文本/图片输入登记，不继承 MiniMax 的视频或文件上传额度；
  - 宿主自动压缩对齐官方 `contextManagement.compactionTriggerAt` 的口径：扣除输出预留后按 95% 触发（DSH 策略为 `thresholdRatio: 0.95`、`headroomTokens: 0`）；用户在 preset 中显式写的模型策略仍优先，MiniMax 请求体不增加任何压缩字段；
  - 思考控制统一走 `thinking` 与 `output_config.effort`（M2.7 恒开无档位，M3 开关二态，M3.1 Flash 与 M4 强制开启并支持 `low`/`medium`/`high`/`xhigh`/`max`；`DeepSeek-Flash` 可关闭思考，并支持 `low`/`high`/`max`；未选档位时不发 `output_config`，由服务端默认值处理）；携带 `interleaved-thinking-2025-05-14` 支持跨轮签名思考回放；
  - **精简思考示范**：设置页可为 `DeepSeek-Flash` 单独手动开启，默认关闭；固定示范使用已实测的未签名 `thinking` 回放，普通历史思考仍须通过路线、模型、账号与签名校验。MiniMax 自研模型不开放该能力，显式关闭思考时也不注入；
  - **M4 能力边界**：`MiniMax-M4` 是 2.74T MoE 旗舰（66B 激活），原生 1M 上下文（随包默认 512K，可在模型卡中提高），输入能力按官方配置声明为文本、图片与视频；已纳入开源模型长上下文优化画像（缓存保护、入库前预览、观测头、按窗口比例触发的状态锚与推理坍塌守卫）；
  - **缓存续热**：MiniMax M3 / M3.1 / M4 及 `DeepSeek-Flash` 使用服务端自动前缀缓存（不发送 `cache_control`；M2.7 系保留显式 `ephemeral` 断点），按 Qoder 线路 `MiniMax-M4` 实测约 30 分钟缓存寿命；主代理等待子代理或后台任务时，空闲满 20 分钟会发一次轻量续热，节奏与 Kimi 相同；
  - 请求体默认上限 **64 MB**，单次请求图片预算 **16 MB**（可通过 `DSH_MINIMAX_CODE_MAX_BODY_BYTES` / `DSH_MINIMAX_CODE_MAX_IMAGE_BYTES` 覆盖）；
  - **全套视频工作流**：M3 / M3.1 Flash 支持原生视频块输入，输入框直接添加的视频会自动转为视频块；注册 `minimax_generate_video`（支持 MiniMax-H3 / H3-Max / Hailuo-2.3 文生视频、首尾帧与多模态参考，自动下载至工作区）与 `minimax_understand_video` 工具，客户端配套提供 `/video` 交互式参数弹窗、对话内播放器与右侧栏文档预览器；
  - **图像与音频媒体工具**：`minimax_generate_image`（H3 Image 生图/参考图编辑）、`minimax_search_images`、`minimax_reverse_image_search`、`minimax_list_voices`、`minimax_generate_speech`、`minimax_generate_music`、`minimax_understand_audio`、`minimax_transcribe_audio`；输入/输出限制在会话工作区，全部受全局 `mediaTools` 与本线路启用开关控制。生图工具另需设置页“启用生图工具”，默认关闭。普通 Web 搜索和模型原生图片理解沿用 DSH 既有能力；
  - 内置工具参数无损强转与失控连击提醒守卫（`runtime-enhancements`），并支持每日签到与重置卡操作。
- **每日签到**：今日状态以服务端返回的已签标记为准；领取响应未确认成功时会复查签到状态，仍可领取则记为失败并允许重试，不会提前写入完成。手动执行会重新核验当天已完成的账号；自动轮询继续跳过已完成账号，全部跳过时不刷新上次检查时间。「本轮积分」只统计最近一次实际检查中新领取的积分，不读取本地旧值。
- **额度说明**：`coding_plan/remains` 端点要求第一方客户端标识头；插件默认**不伪造**客户端签名头，如需读取 5 小时 / 每周额度条，需显式设置环境变量 `DSH_MINIMAX_CODE_QUOTA_ATTRIBUTION=1`。

### 宿主路由（`/minimax-code/api`）

`GET /status` · `POST /login/start` · `POST /login/poll` · `POST /login/cancel` · `POST /logout` · `POST /test` · `GET|POST /models` · `GET|POST /settings` · `GET|POST /accounts` · `GET|POST /quota` · `POST /checkin` · `POST /reset-card`

---

## 7. Command Code：`command-code`

- **鉴权与双协议分发**：
  - 支持浏览器 loopback OAuth（`127.0.0.1:5959` 起顺延）或手动粘贴 Studio API Key，保存前均经 `/alpha/whoami` 校验；
  - 按模型 ID 自动分流：`claude-*` 走 Anthropic Messages（`/provider/v1/messages`，`system` 使用带 `ephemeral` 缓存断点的块数组，缺省 `max_tokens: 64000`），其余模型走 OpenAI Chat Completions（`/provider/v1/chat/completions`）。
- **视频理解（GPT-6.3 Astra）**：在 Command Code 设置页开启“启用视频理解”且本机 ffmpeg 可用时，`gpt-6.3-astra` 在 OpenAI Chat 与 Responses 两种 wire 上都能使用本地 `video_read`：输入视频以带 id 的文本标签出现，工具结果中的关键帧转入后续用户消息，原视频不直接上传；该线路不声明原生音频，视频音轨以省略说明呈现。
- **模型目录与隐私控制**：
  - 实时目录取自公开 `/provider/v1/models`，多模态与思考档位查随包完整转录的官方 `command-code@1.88.4` 注册表（109 条模型记录，不做模型名前缀猜测），单次请求图片预算 **12 MiB**；公开目录新增的 `deepseek/deepseek-v4.1-flash-ultrafast` 由覆盖表补入，其图文输入与 `off` / `low` / `high` / `max` 思考档位取自官方 CLI 对同一精确 ID 的声明，并自动扩展未编辑的默认选择；公开目录新增的 `google/gemini-helium` 也由覆盖表补入，1M 上下文取自实时目录，图文输入与 `minimal` / `low` / `medium` / `high` / `xhigh` 五档思考取自 Google 官方模型指南，同样自动扩展未编辑的默认选择；公开目录已上架的 `claude-sonnet-5-6` 与 `claude-opus-5-6` 也由覆盖表补入（1M 上下文取自实时目录、官方注册表不伪造输出上限故 `maxTokens` 仍为 `null`，图文输入与五档思考取自 Anthropic 官方模型页），并自动扩展未编辑的默认选择；2026-12-24 公开目录新增的 `tencent/hy4.1-flash` 同样由覆盖表补入，1,024,000 上下文取自实时目录，图文输入与唯一正向 `high` 思考档取自混元官方模型卡，实时目录未声明输出上限所以 `maxTokens` 仍为 `null`，并自动扩展未编辑的默认选择；Command Code 和 Sub2API（Chat、Responses）均不提供「持续」模式，也不通过提示词模拟；
  - 单张图片自身超过预算时也先派生缩小版本，再按实际发送字节执行最旧优先省略；
  - 支持零数据保留（Zero Data Retention）：默认开启，可在 Command Code 设置页用「零数据保留（ZDR）」开关关闭；设置了 `DSH_COMMAND_CODE_ZDR`（或 `CMD_ZDR`）时以环境变量为准（`1` 开启、其他值关闭），开关锁定。开启时强制附加 `x-cmd-zdr: 1`，若上游无满足 ZDR 的渠道（422 `cmd_zdr_no_providers`）则严格闭锁报错，绝不静默剥离隐私头重试；
  - 若 `command-code` 路由被内置 `llm-pi-ai` 同名配置占用，设置卡会清晰提示冲突并在移除占用后自动接管。

### 宿主路由（`/command-code/api`）

`GET /status` · `POST /login` · `GET /login/status` · `POST /login/apikey` · `POST /logout` · `GET|POST /quota` · `GET|POST /models` · `POST /settings` · `POST /catalog/refresh` · `POST /connection/test` · `POST /accounts`

---

## 8. GLM（ZCode 账号）：`glm-coding-plan`

- **鉴权与两区隔离**：
  - 面向 **GLM Coding Plan**（支持付费套餐与新用户 5 天免费体验额度），支持国区 BigModel（`bigmodel.cn` / `open.bigmodel.cn`）与国际区 Z.ai（`api.z.ai`），两区账号在号池内严格按区域隔离；
  - 通过 ZCode CLI OAuth 控制面（`zcode.z.ai/api/v1/oauth/cli/*`）轮询授权并自动兑换套餐专用 Coding Plan Key，也可只读导入 `~/.zcode/v2/credentials.json`；上游无 `refresh_token` 接口，令牌过期需重新发起登录（国际区业务 JWT 自动提前续期）。
- **协议与目录**：
  - 走套餐专用 Anthropic Messages 端点 `{apiHost}/api/anthropic/v1/messages`（绝不误走扣充值余额的通用开放平台 `/api/paas/v4`）；
  - 随包目录收录 GLM Coding Plan 主力模型（`GLM-5.4`、`GLM-5.3`、`GLM-5.3-Flash`、`GLM-5.2`、`GLM-5-Turbo`；其中 `GLM-5.3`/`GLM-5.2`/`GLM-5-Turbo` 逐字转录自 `zai-org/ZCode` 的 `zcode-builtin.json`，`GLM-5.4` 按官方 1M/128K 原生多模态强制思考规格补齐），思考档位走 `output_config.effort`，`system` 与末条非 system 消息自动布置 `ephemeral` 缓存断点；
  - 全部兑换与业务端点均支持 `DSH_GLM_*` 环境变量覆盖。
- **验证边界**：本线路基于官方开源仓库与契约构建并通过完整 mock 回归验收，尚未在生产环境用真实付费/体验账号完成端到端实机联调，首次接入建议先结合设置卡「测试连接」验证。

### 宿主路由（`/glm-coding-plan/api`）

`GET /status` · `POST /settings` · `POST /accounts` · `POST /login/start` · `GET /login/status` · `POST /login/cancel` · `POST /login/manual` · `POST /adopt` · `POST /connection/test` · `POST /quota` · `POST /catalog/refresh`

---

## 9. Step Code（Step Plan 订阅）：`step-code`

- **鉴权方式**：
  - 支持国区 `api.stepfun.com` 与国际区 `api.stepfun.ai`（按凭据 `profile` 严格隔离）；
  - 三种模型凭据入口：① 云端轮询浏览器授权（不开本地回调端口）；② 手工粘贴 Platform API Key；③ 只读导入 `~/.stepcode/auth.json`；
  - 可选独立提交开放平台账号密码或 `Oasis-Token` 仅用于读取开发者中心额度面板（提交后不回读、不与模型请求耦合）。
- **能力与缓存**：
  - OpenAI Chat Completions 协议；模型目录**纯运行时实时发现**（随包目录为空），图片支持、思考档位梯子与上下文窗口均以实时目录字段为准；无真实输出上限声明时省略 `max_tokens`；
  - Step 服务端采用自动前缀缓存，设置卡仅展示读侧缓存命中统计，不伪造写侧计数或未公开单价。
- **额度活动与重置卡**：
  - 自动领取额度活动包默认关闭；开启后每 5 分钟查询一次，只在唯一可领取时提交，响应未知时持久化并停止重发；
  - 活动只使用开发者中心额度凭据，不遍历 Step Code 号池；`POST /campaign/check` 永远只读；
  - 重置卡只读取并展示数量，未知与明确零张分开，不提供自动使用或兑换。
- **验证边界**：云端轮询登录、`Oasis-Token` 换取与额度接口、实时目录解析已完成实机验证；完整多轮模型对话与 `adopt` 异常分支由 mock 覆盖。

### 宿主路由（`/step-code/api`）

`GET /status` · `POST /settings` · `POST /accounts` · `POST /login/start` · `GET /login/status` · `POST /login/cancel` · `POST /login/manual` · `POST /adopt` · `POST /connection/test` · `POST /quota` · `POST /campaign/check` · `POST /catalog/refresh` · `POST /quota/credential`

---

## 10. Cline Pass：`cline-pass`

- **鉴权方式**：
  - 默认通过 **WorkOS 设备码 OAuth** 登录，聊天请求携带 `Authorization: Bearer workos:<accessToken>` 并支持 `refresh_token` 自动轮换续期；
  - 保留静态 API Key（设置页添加或环境变量 `CLINE_PASS_API_KEY`）作为兼容回退。
- **自动路由与防呆**：
  - OpenAI Chat Completions 协议，对零内容、零工具的空正常结束轮次按官方策略有界重试（最多 3 次，内容出现前缓冲防泄漏）；
  - 上游渠道完全由 Cline 网关自动选择，不发送 `provider` / `providerOptions` 钉选字段；只从响应 `provider_metadata` 读回真实服务渠道；
  - 对无 ZDR 保障的匿名贡献者路由（`openai-compatible-private`）在 UI 上显式给出 `⚠` 警示；
  - 可选开启 5 个 `cline_pass_*` 管理工具（默认关闭以保持工具列表精简与缓存稳定，开启后重启 DSH 生效）。
  - **思考回放边界**：只回放本线路、本模型产生的历史思考与精简示范；从 Kimi 等其他线路切来时，不会把外部思考重复带入请求。

### 宿主路由（`/cline-pass/api`）

`GET /status` · `POST /login/start` · `GET /login/status` · `POST /login/cancel` · `POST /settings` · `GET|POST /accounts` · `GET|POST /models` · `POST /models/test` · `POST /models/visibility` · `POST /models/visibility-all` · `POST /models/context-window` · `POST /catalog/refresh` · `GET|POST /usage` · `GET /history`

---

## 11. Qoder（订阅）：`qoder`

- **鉴权与双区隔离**：
  - 支持全球区 `qoder.com` 与中国站 `qoder.com.cn`（凭据严格绑定区域）；
  - 登录入口：① 浏览器设备流（仅全球区支持）；② 粘贴 Personal Access Token（`pt-...`，两区均支持，自动兑换短期 `jt-...` job token 并在到期前 1 小时续期）；③ 只读导入本机 `~/.qoder/.auth/user`（自动双区探测归属）。
  - 手动粘贴 PAT 时先清理剪贴板带入的不可见格式控制字符、空白与换行、外围引号／反引号／尖括号以及可选的 `Bearer` 前缀，再严格校验 `pt-` 开头；清洗结果用于兑换、保存及后续刷新，其他前缀不会发起兑换请求。
- **协议与目录**：
  - 对接 Qoder 自有 `RemoteChatAsk` 信封 + 自定义 body codec + COSY 请求头签名 + 信封 SSE；生成请求纳入共享并发闸门，会话亲和 `session_id` 按账号 `uid + model` 隔离；
  - 会话中途新增或移除工具时保留顶部声明表，把变更作为用户侧提示发送给模型，避免工具表变化重建前缀缓存；
  - 模型目录通过 COSY 签名实时发现并结合随包能力兜底表解析 `context_config`、`is_vl`、`thinking_config`；DeepSeek V4.1 Flash 的思考回放共用线路作用域的精确家族识别，实时目录的 `DeepSeek-Flash`、兜底表的 `DeepSeek-V4-Flash`、上行键 `dfmodel` 以及上游直接下发的带日期快照（如 `DeepSeek-V4.1-Flash-1214`）可互通，未知版本与其他模型仍拒绝；
  - 输出预算按账号读取官方客户端使用的 QCS `model_max_output_tokens`：目录显式声明与随包模型级上限优先于通用 QCS 默认值，QCS 的模型级覆盖仍会覆盖随包值，逐模型设置与环境变量再覆盖两者；成功结果按账号缓存 10 分钟，配置服务不可用时短时负缓存并回落到模型级上限，只有动态路由与未知模型使用 32,000 兜底。设置页显示当前账号解析后的生效上限，上下文窗口优先使用 Qoder 目录声明的最高档并受 500K 工作窗口上限约束，逐模型覆盖与 `DSH_QODER_CONTEXT_WINDOW_CAP` 仍生效。
  - 回复因 `max_tokens` 触顶且没有工具调用时，最多自动续写两次；续写沿用同一 request set，不重放已输出文本，后续片段的用量合并后只上报一次。带工具调用的触顶片段不续写，续写期间也不会切换模型或账号。
  - 全球区兜底表已加入 `MiniMax-M4`（上行 key `mmodel_latest`，1M 窗口、图像输入、五档思考且不可关闭）；中国站目录未列 M4，不做跨区继承。
  - **2026-12-23 K3.2 Flash**：全球区实时目录已把 `kmodel` 从 K2.8 Preview 改指 `Kimi-K3.2-Flash`，`kmodel_latest` 仍是 K3.1 Pro。随包全球区兜底同步替换旧行：名义 1M 上下文、500K 本地工作窗口、图片输入、`low/medium/high/xhigh/max` 五档思考且不可关闭；实时行公布倍率 0.1×。中国站未观测到该行，不跨区推定。
  - **缓存续热**：Qoder 按账号和会话复用服务端前缀缓存；默认仅对已实测约 30 分钟缓存寿命的 `MiniMax-M4` 路由在等待子代理或后台任务空闲满 20 分钟时触发轻量续热（其他模型可通过 `promptCacheOverrides` 显式配置）。
  - 上游报容量不足时按报文给出的建议秒数等待后重试（单次封顶 90 秒、单回合默认累计 180 秒、最多 3 次，只认上游给的数字；普通与服务级排队均可通过 `DSH_QODER_QUEUE_BUDGET_MS` 调至 30 秒–10 分钟）；服务整体无容量时**不**轮换模型，只有在真的排进队列（有人排队）时才换到不排队的模型，并在输入框胶囊上显示「排队中 N」。等待与看门狗共用同一取消信号，可随时中断。
  - 每日额度用尽、或上游要求确认付费续用时，插件会按官方客户端的确认方式自动带 `Cosy-Paid-Confirmed` 重试一次，用账号 Credits 继续；每个账号每次请求最多自动确认一次，确认后仍被拒绝才按额度耗尽处理。
  - 目录请求优先使用较新的客户端协议族，仅在返回空目录时回落到旧协议族并在进程内记住；请求失败不触发探测，直接用随包目录。
  - 每日签到领取 Credits 为可选项，**默认关闭**；关闭时不会向上游发出任何请求。开启「全号池自动领取」后会为号池里每个凭据可用的账号分别领取，单个账号失败不会挡住其它账号。
- **验证边界**：协议编解码、COSY 签名与流解析由官方 CLI v1.1.34 frozen fixtures 逐字节锁定测试；动态输出预算与触顶续写按官方 1.1.96 客户端实现及 1.1.107 更新说明对齐。2026-12-10 已用全球区真实账号联调：该账号的 QCS 返回 200 但没有下发 `model_max_output_tokens`，因此实际回默认 32,000；`Qwen3.8-Flash` 在 `max_tokens=48` 下连续两次返回 `length`，适配器完成首段加两次续写并保持同一 request set。`Qwen4-Max` 在相同预算下一次返回 `stop`，没有触顶。64K 模型覆盖与目录 `max_output_tokens` 分支仍只有官方日志和离线测试证据。

### 宿主路由（`/qoder/api`）

`GET /status` · `POST /settings` · `POST /accounts` · `POST /login/start` · `GET /login/status` · `POST /login/cancel` · `POST /login/manual` · `POST /adopt` · `POST /connection/test` · `POST /quota` · `POST /catalog/refresh`

---

## 12. OpenDesign：`opendesign`

- **鉴权与双钥机制**：
  - 官方明确支持包括 DSH 在内的第三方编码 Agent 接入；
  - **推荐浏览器设备授权**：签发 `vela_ctrl_…` 控制 Key（读取钱包余额与 Go / Plus / Pro / Max 账单周期摘要）与 `sk-amr-…` 运行时 Key（走 `https://amr-link.open-design.ai/v1` 对话）；
  - **回退粘贴 API Key**（或环境变量 `OPENDESIGN_API_KEY`）：仅用于对话，不含控制 Key 故不展示账单摘要。
- **模型目录与预算**：
  - 随包内置 57 款模型（2026-12-22 公开价格表及路由已上架条目，含 Claude Opus 5.6、Claude Sonnet 5.6 与 Kimi K3.2 Flash）及官方公开单价与同族核对能力，登录后自动同步 AMR 控制面目录（含真实 `contextWindowTokens`）与网关 `/v1/models`；其中 Eco 1214 及其他所有模型都按统一规则允许发送图片，不因网关或旧目录把某个变体标成纯文本而降级。
  - **2026-12-22 上新适配**：`claude-opus-5.6`／`claude-sonnet-5.6` 为 1M 上下文、128K 最大输出、图文输入、`low/medium/high/xhigh/max` 五档，公开单价分别为 $4/$20 与 $2/$10；`kimi-k3.2-flash` 单价 $0.30/$1.20，1M 上下文、图文输入、`low/high/max` 三档，官方未公布最大输出故不写臆测上限。K3.2 的 OpenDesign wire id 复用 `kimi-k32-flash` 运行画像（恢复式状态锚、缓存保护与无进展软提醒），不把裸 `k3.2-flash` 泄漏到其他线路。
  - 按官方规则自动区分 `max_tokens` 与 `max_completion_tokens`，并对特定字段拒收 400 做单次精确降级重试。
  - 单次请求图片预算按实际发送的 base64 计算；单图自身超过预算时先派生字节受限版本，多图累计超限仍按最旧优先省略。
- **思考回放**：只回放同一 OpenDesign 线路、同一模型产生的 reasoning；流结束会写入来源标记，切换模型后不会把上一模型的思考回传给新模型。

### 宿主路由（`/opendesign/api`）

`GET /status` · `POST /settings` · `GET|POST /accounts` · `POST /login/start` · `GET /login/status` · `POST /login/cancel` · `GET|POST /models` · `POST /models/visibility` · `POST /models/visibility-all` · `POST /models/context-window` · `POST /catalog/refresh` · `GET|POST /usage`

---

## 13. WorkBuddy（CodeBuddy 订阅）：`workbuddy-subscription`

- **鉴权与区域**：
  - 支持国区 `copilot.tencent.com` 与国际区 `www.workbuddy.ai`（按凭据 `domain` 绑定区域）；
  - 支持国区与**国际区**每日自动签到（开关默认保持开启，可在卡片关闭，详见下方「每日签到」）与本地用量护栏。桌面端共享的登录凭据始终由官方客户端负责续期：插件只读取并跟随它已写入的新令牌，绝不会用共享的刷新令牌向续期接口换取新令牌，也不会改写官方登录文件；只有通过插件浏览器登录、由插件独占的账号才由插件自动续期。若桌面端账号被拒（包括续期返回 12153），请重启或打开官方客户端完成续期，插件不会把它误标为失效，也不会消耗它的刷新令牌。
  - **每日签到（国区 + 国际区）**：上游国际版自 5.12.5（2026-12-15，`DisableCheckin=false`）起正式开放签到（个人免费档基础 25 积分/天并带 3/7/14 天加赠等档位，以各账号活动状态为准），早期“国际版无签到活动”的结论已过时。**自动签到只处理插件自有 `managed` 账号（国区与国际区都参与），不处理桌面端共享（`desktop`）账号**（桌面共享号由官方客户端的签到弹窗自行处理）。协议与规则：
    - **端点与请求头**：先 `POST /v2/billing/meter/checkin-activity-status`，仅在确认 `active: true` 且未签时 `POST /v2/billing/meter/daily-checkin`（body 均为 `{}`）；旧不带 `/v2` 前缀路径仅在收到 HTTP `404` 时回退一次（401 等其他错误绝不换路径重试）。目标主机沿用账号自身 `credentials.backend`（CN 为 `copilot.tencent.com`、国际为 `www.workbuddy.ai`）。签到请求按官方抓包使用桌面 **Electron 浏览器 UA**（国区 `WorkBuddy/5.13.2` 单段品牌、国际 `WorkBuddyAI/5.13.4 workbuddy-ai/5.13.4`，均带 `Chrome/138.0.7204.251 Electron/37.10.3`）及 `X-User-Id`、`X-Domain`、`X-Product: SaaS`、`X-IDE-Type: WorkBuddy`（`enterpriseId` 非空才附 `X-Enterprise-Id` / `X-Tenant-Id`），不带 `Origin`/`Referer`/`Accept-Language`，不伪造 `X-Device-Token`；仅在 access token 临期需要续期时走账号统一画像的 `refreshCredentials`。
    - **状态与业务码语义**：`today_checked_in: true` 视为已签，当日积分优先取 `today_credit`（而非每日应发 `daily_credit`）；业务码 `1001` 或 `10001` 且文案含 `Already checked in` / `已签`（含旧格式 `code: 13001, msg: '今日已签到'` 等已签文案兜底）视为服务端确认的已签幂等结果，不再发领取。`active === false` 或 `code === 1003` 标记为未开启（计入跳过、最多每小时补检一次）；`1002`（无资格）、`41000` / `40901`（活动未开始/已结束/暂不可领）、非已签文案的 `10001`（如“企业账号不支持该操作”“活动未开启或已过期”）一律当天停手不再重试（不计入失败，也绝不标为已签）。
    - **止损与续期保护**：状态查询本身失败（非 401/403 的网络/5xx/非零业务码）时**失败关闭，绝不盲发领取写请求**；HTTP/业务 `401`、`403`、`11140` 或安全拦截文案（如 `blocked for security`）立即标记当天停手（`stopped`、不计已签、不刷刷新令牌），当天手动「立即签到」仍可触发一次，次日自动恢复；其他瞬态失败（5xx、`10000` 等）沿用每日最多 3 次尝试上限与手动重试规则。客户端摘要的“今日暂缓”计数同时覆盖未开启与当天风控/资格暂停的账号。
  - 两区模型目录不同：国区、国际区混合号池的模型请求自动优先国际区账号——只要还有可用于当前模型的国际区账号，就只在这些账号内部按现有策略选择；国际区账号全部不可用（模型不支持、冷却、隐藏、受限或本地护栏拦下）时才回退国区，手动固定且可用的账号仍然优先。内置表未收录的模型不按模型表限制区域，但仍按这条优先级选号。
  - **2026-12-25 K3.2 Flash**：当时实测 `/v3/config` 按 WorkBuddy 桌面客户端身份返回完整目录，而 CLI 身份返回的目录较旧且不完整、会漏掉国际区的 K3.2 Flash。自本次身份统一后，`/v3/config` 默认仍按桌面身份（`workbuddy`）读取，但当账号显式选定或解析到其他对话身份（`cli` / `vscode`）时，目录请求跟随该账号同一身份（避免同一登录会话在目录接口与对话接口混用身份），并按「区域 + 身份」隔离内存缓存与在途请求；身份对应的实时目录若返回较精简列表，已知模型行仍由离线兜底合入保证可选项不被误删。国际区同时列出 `kimi-k3.2-flash`（Kimi-K3.2-Flash，消耗倍率 0.00）与付费计费行 `kimi-k3.2-flash-paid`（同一显示名，倍率 0.10）；国区列出基础行（倍率 0.10）。两区行均为默认 300K、最高 1M 上下文、128K 最大输出、图片输入、`low/medium/high/xhigh/max` 五档思考（默认 `high`、不可关闭）。离线兜底基础行覆盖两区，付费行只归国际区；实时目录仍以账号当前返回为准。
  - **2026-12-24 Hy4.1 flash**：国区实时 `/v3/config` 已列出两条同名行：`hy4.1-flash`（限免档，消耗倍率 0.00，官方公告限免至 2027-01-31）与 `hy4.1-flash-paid`（消耗倍率 0.03）。两者均声明默认 300K、最高 1M 上下文（`maxAllowedSize=1000000`）、64K 最大输出、图文输入、仅 `high` 一档思考且不可关闭；离线兜底仅加入国区，国际区已观测目录未列出，实时目录仍以各账号实际可见行为准。旧的 `hy4flash`／`hy4flash-free` 行暂留，新增的两条 ID 尚未列入已实测思考回放白名单。
- **协议与风控保护**：
  - 协议按模型系列选择：常规模型走 `/v2/chat/completions`；Claude 系列走 `/v1/messages`（保留签名 thinking 与 `output_config.effort`）；国际区 GPT 系列走 OpenAI Responses（`/v2/responses`）；国际区 Gemini 系列走 Google Generate Content（`/v1beta/models/{model}:streamGenerateContent?alt=sse`）；目录取自 `/v3/config`；已实测转发 `reasoning` 字段的 13 个现役在线思考模型（`minimax-m4` / `minimax-m3.1-flash`、`glm-5.4` / `glm-5.3` / `glm-5.3-flash` / `glm-5.3-flashx`、`deepseek-v4.1-flash` / `deepseek-v4.1-flash-sg`、`mimo-v2.6-pro`、`hy4std` / `hy4flash` / `hy4flash-free`、`space-bunny`）均按同线路同模型来源隔离回放自身历史思考；其中 DeepSeek V4.1 Flash 走共享精确家族识别，实时配置新增的带日期快照（如 `deepseek-v4.1-flash-1214`）和已声明变体沿用同一回放规则（Kimi、Step、V4-Pro / V4-Flash / V3.2 等旧代模型、动态路由、已下线 ID、未知版本与外区签名/密文族保持排除）；
  - **可自选的协议**：设置页提供「API 协议」。默认「自动」按模型系列选择：Claude 走 Anthropic Messages、国际区 GPT 走 OpenAI Responses、国际区 Gemini 走 Gemini Generate Content、其余走 Chat Completions；手动锁定后严格按所选协议发送，不再改道。强制模型使用其不支持的协议时由上游拒绝并直接报错，不自动回退，也不因此把账号误判为凭据失效。自动选择的非 Chat 协议若被当前账号的上游以明确的协议/端点不支持拒绝，会在同一账号回退 Chat Completions 一次；手动锁定不会回退。账号可单独选择跟随线路、自动或具体协议。 国际区 GPT/Gemini 的新协议路径为离线适配，未用真实账号实测。
  - **统一出站客户端身份（消灭跨接口拼盘）**：同一账号在浏览器登录（`platform` 与登录头）、`/v3/config`、对话、续期、查额度、`/connection/test` 和后台签到/自动化非对话调用上使用同一客户端画像；插件新建浏览器登录会把所用画像记入凭据（旧凭据与桌面导入凭据按设置项解析），`auto` 哈希仍按账号稳定。画像常量与规则：
    - `workbuddy`（默认）：国区桌面 `5.13.2`（UA `WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0`）、国际区桌面 `5.13.4`（UA `WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0`），带对应 `X-Client-Version` / `X-Client-Platform` / `X-Client-Product`；登录 `platform` 分别为 `workbuddy` / `workbuddy-ai`；
    - `cli`：独立 CodeBuddy CLI `2.192.0`（UA `CLI/2.192.0 CodeBuddy/2.192.0`），带配套的 `X-IDE-Name: CLI` / `X-IDE-Type: CLI` / `X-Agent-Runtime: other` 与 OpenAI SDK 头，**不再混入 `X-IDE-Name: CodeBuddyIDE` 或 `X-Requested-With: XMLHttpRequest`**；登录 `platform` 为 `cli`；
    - `vscode`：VSCode 扩展 UA 与 IDE 头一致；所有请求头按大小写不敏感合并后统一小写输出（消除过去 `'x-ide-name': 'CodeBuddyIDE'` 与 `'X-IDE-Name': 'WorkBuddy'` 并存导致的线上 `CodeBuddyIDE, WorkBuddy` 逗号拼接）；非对话调用不附会话 ID 组；
    - ID 形态：`X-Conversation-ID` 按「账号 + 会话」复用 UUID 形态，`X-Conversation-Request-ID` 按「账号 + 会话 + 用户轮次」复用 32 位无连字符 hex（重试与续期重放不变），`X-Request-ID` 与 `X-Conversation-Message-ID` 同值为每请求新生成的 32 位 UUIDv7 hex；桌面 `X-Root-Request-ID` 跟随本轮 `X-Conversation-Request-ID`（修复过去大小写键查不到而漏发的问题）。CN 后端地址仍按凭据 `backend`（`copilot.tencent.com`），未做域名切换，也不伪造 `X-Device-Token`、不接入 `sessions/heartbeat`。
  - **`11128` 渠道校验改写**：窄指纹清洗覆盖 system、user、assistant 正文与思考（`reasoning`）、工具参数与工具结果中的已确认指纹，支持大小写与空白变体——包括 DSH 身份首句（加逗号保留名称）、`Tokens prefixed with @`（改 `by`）、DSH Web GUI 句、`Main branch (...)`、Claude Code 首句与 Codex 首句（整句落到中性助手句，不再使用会二次命中的 `Codex CLI tool` 替换句）、`To give feedback, ...` 长句、Codex 开源项目句（保留 `the Codex CLI...` 例外）、TraeCode 短句与 OMO 句；裸数字 `11128` 只在 `code` / `error code` / `错误码` 上下文中改写为 `11-128`，绝不误改端口号、ID 或行号；规则幂等且非回溯爆炸正则。修复不了时仍保留单次头部指令搬移记忆。
  - **`401` / `12153` 分级与防连坐（不烧 RT、不换号扩散）**：对话返回 `401` 时按响应头 `WWW-Authenticate` 与正文细分为四类，全程**禁止 `continue rotation` 换号重放同一请求**（`429`/`14018` 积分耗尽、`11158` 模型无权等非 401 账号原因仍按原规则换号）：
    - **裸 401**（HTML 页、空 body、无错误码 JSON 且无 `invalid_token` 挑战）：**一律不自动刷新、不消耗刷新令牌**；若本地凭据库已有其他进程刚写入的新 access token 则直接采纳重放一次，否则只做该账号 **1 分钟短冷却**（**8 秒合并窗**内并发 401 只写一次冷却），报 `PROVIDER_ERROR`（不在本线路重试集内），登录不标失效；
    - **`Session has been revoked`**（`WWW-Authenticate` 或正文命中）：不自动刷新、不换号，同样 1 分钟短冷却（8 秒合并），错误文本明确标注 `Session has been revoked` 便于归因（边缘 401 只标注不单独判死会话）；
    - **正证据拒绝**（`WWW-Authenticate` 带 `invalid_token`，或正文带非零业务错误码）：最多续期 **1 次**（先尝试采纳磁盘新 token），成功后**在同一账号**重放同一 body 一次；重放再遇 401 不再续第二次、不换号，只做 1 分钟短冷却；
    - **确认 `12153` / 续期接口明确拒绝**（正文 `code: 12153`，或 JSON 消息含 `invalid_grant` / `refresh token revoked` / `Offline user session not found`）：立即在号池持久标记 `authStatus = 'expired'`（`renew_dead`），`authFailedReason` 写入本地化说明（提示先排查其他工具/设备是否共用同一登录态并单次重登、切勿短时间反复重登以防真封号），当次请求立即报错结束，**绝不换号继续打**；磁盘凭据换代或重新登录后自动清除标记恢复。订阅自带工具（搜索/抓取/生图/视频）遇 401 也只在正文点名 `invalid_token` / `invalid_grant` 时才续期供下次使用。
  - **续期请求与并发安全**：`refreshCredentials` 带 `redirect: 'error'`（禁止 3xx 重定向把一次性 RT 重发第二次）与 `Connection: close`，且 UA / 头族与当前画像一致；HTTP 非 2xx 中只有 JSON/非 HTML 明确命中 `12153` 或 `invalid_grant` / `revoked` 措辞才抛 `INVALID_CREDENTIAL`，其余 HTML 401/403、429、5xx 和非鉴权业务码一律归为瞬态 `TRANSPORT`（不触发号池 `authStatus` 标记）；网络异常、重定向拒绝、响应体读取失败、JSON 截断或缺 `accessToken` 归为「结果不确定」（HTTP 3xx 手工响应同按不确定处理）。结果不确定时 `FileCredentialStore` 按刷新令牌 SHA-256 指纹（不存明文 RT）做 **5 分钟退避保护**（窗口内同一枚 RT 不再发续期请求；期间若存储里出现更新代次凭据则直接采纳新代次）。对插件自有 `managed` 凭据的「重读最新代次 → 网络续期 → 条件提交」整段临界区额外加**跨进程独占文件锁**（`<managed文件>.refresh.lock`，`'wx'` 创建、`0600`、60 秒陈旧接管、最长等待 30 秒超时按瞬态失败关闭不放行并发刷、按 owner token 匹配后才删除锁文件，绝不删他人锁）；桌面端共享凭据不进入该锁、永不代刷，符合本机凭据只读隔离。号池通过 `refreshFailureReason` 钩子写入本地化的 `renew_dead` 卡片原因。
  - **`11140` 账号受限保护（保持原规则）**：`11140` 账号受限（需同时命中业务码与受限文案）立即停用该账号并结束本次请求，**不换号重放**（避免把同一风控请求扩散到其他账号）；若 30 分钟内第二个不同账号再遇 `11140`，整个号池自动熔断暂停 **30 分钟**以保护剩余账号。
- **网关拒绝分流**：
  - `6020` / `6021` 排队满：视为通道繁忙，按上游给出的 `retry_after`（上限 10 分钟）原地退避，不冷却、不换号；
  - `402` 或 `429` + `14018` 积分耗尽：整号冷却到下一个北京时间 04:00 后换号；
  - `11158` 账号类型无权使用该模型：只冷却「账号 + 模型」24 小时并换号，冷却写入号池文档，重启后仍生效；
  - `11101` / `11102` / `11103` / `11151` 属于请求本身问题，直接报错不换号；出站前会把空文本段补成一个空格，避免 `11151`。
- **计费与缓存**：
  - 每个对话请求附带按「账号 + 会话」派生的 `prompt_cache_key`（UUID 形态，不含 uid 明文）；上游若以 400/422 明确点名该字段不可用，则去掉后重试一次，并只在拒绝它的那个后端上不再发送；
  - 读取末帧 `usage.credit` / `usage.quota` 计入本地账本与额度护栏（chat 与 messages 两种流都覆盖）；`usage.quota` 用量达到「限免额度用到」阈值时把该模型停到上游给出的重置时间；
  - 国区额度卡和账号卡片显示仍有余量的积分中最早到期的一批以及该批剩余积分（附相对倒计时），折叠明细按到期时间列出全部有效批次、今日及 7 日汇总：每日签到包取 `CycleEndTime`，其他包取 `DeductionEndTime`，只统计 `Status = 0` 且 `CycleCapacityRemainPrecise > 0` 的包，同一时刻合并、按 UTC+8 自然日汇总；国际区不显示这类积分到期时间。
  - 「优先消耗今日到期积分」默认关闭；开启后仅在现有合格候选的同层内偏好今日仍有正余额积分到期的账号，已过期首包不会遮住后续今日批次。固定账号、国际区优先、模型规则、隐藏、风控、冷却、tried 与额度护栏均不被绕过。
- **账号模型规则**：可为每个账号配置静态黑/白名单；多个黑名单取并集，多个白名单取并集，黑名单优先，未分配账号的规则不生效。规则与其他硬约束一起参与选路和重试判断；其他约束下确有候选但全部被规则挡住时返回不可重试的 400，不伪装成冷却或凭据失效。
  - 部分模型把思考误发在正文里（`<think:…>` 包裹）时，自动移回思考通道。
- **图片预算**：按实际发送的 base64 字节计算；单图自身超过 1.5 MB 时先派生字节受限版本，多图累计超限仍按最旧优先省略，存储无法生成版本时保留原有占位提示。
- **可选功能（默认全部关闭）**：
  - 自动领取：新手礼包 / 国际区试用包、连续登录奖励与抽奖（仅国区）、用账号已有的补签卡补本月漏签（仅国区，从最近一天往回补，遇到拒绝即停）、成长任务奖励、猫猫旅行（仅国区），每账号每天一次；任一子步骤遇到 `401` / `403`（含业务码）或安全/吊销拒绝会**立即中断该账号本轮所有后续子步骤**并标记当天停手（不记已签、不计失败重试上限，自动 tick 当天不再请求，手动立即执行仍可重试一次），不再把 401 当成值得重试的服务端错误；这些成长/领奖非对话调用与续期统一使用账号对应的客户端画像（签到专用接口例外，按上方官方 Electron 签到 UA 发送）；订阅工具接口请求同样跟随账号画像（默认桌面画像）；
  - 成长任务进度：签到卡的折叠区按需只读扫描，缓存 60 秒并合并并发读取，手动刷新独立原子保存快照；任务报名和领奖后都重新读取任务表，回读仍未领取时标为未确认而非成功，部分账号失败保留并标记该账号的上次成功快照；
  - 每日活跃：对话活跃上报（`/v2/report`，国区与国际区）和国际区网页活跃。对话活跃上报发送的是参考客户端的合成事件指纹（固定 Windows / 上海时区，不含真实对话内容）；网页活跃会创建并跑完一条网页 agent 会话，完成后结束并保留历史，失败时删除会话，避免占用活跃名额；
  - 订阅自带工具：`workbuddy_web_search` / `workbuddy_web_fetch`、`workbuddy_image`（混元生图 / 改图）、`workbuddy_video`；仅在订阅线路启用且对应功能开关开启时注册，图片与视频工具同时受插件级媒体工具开关约束。
  - 协议按参考实现的真机抓包对齐，离线测试覆盖事件形状、网页会话收尾与开关行为。

### 宿主路由（`/workbuddy/api`）

`GET /status` · `POST /login` · `GET /login/status` · `POST /login/cancel` · `POST /logout` · `GET|POST /quota` · `GET|POST /models` · `POST /settings` · `POST /catalog/refresh` · `POST /accounts` · `POST /checkin` · `POST /automation/now` · `GET /automation/tasks` · `POST /automation/tasks/refresh`

---

## 14. Ollama：`ollama`

- **定位与鉴权**：
  - 对接 **Ollama Cloud**（`https://ollama.com`），使用在 `https://ollama.com/settings/keys` 创建的静态 API Key（`Bearer` 认证，支持多 Key 号池轮换）；不开放任意本地/内网自定义出站地址，确保 SSRF 边界清晰。
- **双协议面与元数据发现**：
  - 同时对接 Ollama Native 接口（`/api/chat`、`/api/tags`、`/api/show`）与 OpenAI 兼容接口（`https://ollama.com/v1/chat/completions`）；
  - 通过 `/api/show` 逐模型探测真实的思考能力与档位（`none` / `low` / `medium` / `high`），对不可关闭思考的模型自动抬高极小辅助请求（如会话标题生成 `maxTokens: 64`）的输出下限至 `512`，防止思考耗尽预算导致空标题；
  - 流式空闲超时单独设为 **300 秒**（其余云端线路统一为 120 秒），适配长上下文慢首字延迟。

### 宿主路由（`/ollama/api`）

`GET /status` · `POST /settings` · `POST /accounts` · `POST /catalog/refresh` · `POST /logout`

---

## 15. Antigravity（ACP）：`antigravity-acp`

- **定位与鉴权**：
  - 使用 **Google 官方 Antigravity CLI 的 Agent Client Protocol（ACP v1）**。主模型通过一个原生回合完成多次 DSH 工具往返，子代理则独立执行任务。模型联网、登录、思考签名与提示缓存由 `agy` 负责；
  - **单账号**：ACP 服务端只持有一套凭据，插件**不读取、不复制、不保存**任何 Google token；登录由 `agy acp --login` 或设置卡的「登录 Google 账号」发起，浏览器**只由官方进程打开一次**；
  - 与已移除的旧 `antigravity` 线路（Cloud Code Assist `streamGenerateContent` 逆向实现，v0.70.0 删除）**没有任何代码或凭据迁移关系**。
- **可执行文件**：`配置的路径` → `DSH_ANTIGRAVITY_ACP_BIN` → `~/.gemini/bin/agy` → 官方 ACP Registry 归档（当前固定 `1.5.2` 与六平台 sha256，仅缺失时下载到 `<DSH_HOME>/cache/antigravity-acp/`）。下载拒绝重定向、校验哈希、恢复归档中的执行位并确认随包辅助程序完整，失败按名删除半成品；**不随包分发 Google 二进制**。
  - **被动读取不下载**：卡片渲染、订阅总览、输入框胶囊与全局模型目录的被动读取只报告本地已有的事实，不会因为一次页面刷新就静默安装；只有发起对话、点「刷新」、改可执行文件路径或运行自检才允许下载。被动目录读取的二进制解析有 20 秒上限，解析结果（含 `--version`）缓存 5 分钟，避免每次轮询都拉起一个进程。
  - **连接与隔离**：完整 CLI 只在本机 `agy acp --help` 明确列出 `--process-per-session` 时启用按会话隔离。独立版不加完整 CLI 参数。每条连接只协商一次，拒绝不兼容的协议版本。参见 [Google 官方接入指南](https://antigravity.google/docs/ide/extensions/acp.md)。
- **工具权限与长任务**。每个会话的工具桥使用独立名称，只有工具和来源一致才按桥处理，工具仍由 DSH 授权。在可复用的仅桥接会话中，慢调用约 100 秒后先返回 `DSH_PENDING`。使用 `dsh_wait_result` 查询同一回执（网关模式下经 `dsh_call` 包装调用），每次最多等 75 秒。不要重新执行原操作。已完成的结果在当前适配器内最多缓存 15 分钟、64 条、合计 16 MiB，重启后不可取回；单条超限、到期或被淘汰时会明确提示结果未缓存，先核对原结果、不要重做。
- **工具图片**。在声明支持图片的 `agy 1.6.1` 仅桥接会话中，插件把工具返回的图片作为同会话的图片消息送入模型。其他版本保留 MCP 图片块。路径或卸载提示本身不包含图片。
- **顾问任务**。ACP 主模型调用 `consult_advisor` 时可先取得 `consultationId`，随后只传该编号查询，`waitSeconds` 取 0–50，取消时加 `cancel: true`。每个会话同时只运行一项，重复提交同一待处理问题会返回已有编号。任务状态和结果保存在顾问配置旁的 `.acp-jobs.sqlite` 文件中，访问时将超过 10 分钟的未完成任务标记为中断，清理开始时间超过 24 小时的已结束任务。
- **顾问选图**。单独传 `listImages: true` 列出当前会话附件，再随问题按序传 `imageIds`。选中的图片按顺序放在顾问上下文末尾，合计上限 12 MiB，仍受模型窗口限制。顾问须声明支持图片，无法读取所选附件时会报告失败。
- **DSH 工具桥**：只有携带工具、且对端声明支持 HTTP MCP 的主模型请求才开启监听（127.0.0.1、每会话独立的 256-bit bearer token、校验 Host、拒绝浏览器 Origin、仅 `POST /mcp`、请求体 ≤ 1 MiB）。需要工具但不支持桥接时明确报错，不自动换成原生工具。`tools/call` 等待 DSH 权限与执行结果，拒绝以 `isError` 回传。只给当前会话中可核实的桥调用一次性许可；空名、泛化的 MCP 名称、参数正文提到桥名称都不是充分证据。停放时拒绝迟来的调用。
- **桥接生命周期与目录上限**：停放会唤醒仍在等待工具工作的读取者，关闭监听时最多等待 1 秒再强制结束残留连接，迟来或已关闭的响应不再写入。工具目录不再静默截断；空名、重名或总序列化目录超过 32 MiB 会在启动前明确报错，调用方需减少工具或 schema 体积。
- **双通道工具**：DSH 工具仍由 DSH 审批和执行。主会话默认允许自带工具与 DSH 协作，并自动批准自带工具的权限请求。若用户选择拒绝，则只拒绝该次请求，不中断本轮。每个操作只选一条路径，不把原生通知当作执行指令。自带工具由 `agy` 执行，不经过 DSH；CLI 自行许可的操作可能不发权限请求。 升级会[一次性更新旧配置的三项工具偏好](configuration.md)，不启用已停用的线路。
- **工具活动**：按[官方 ACP 工具通知](https://agentclientprotocol.com/protocol/v1/tool-calls.md)的调用编号合并同一轮的通知与权限答复，不等待完成事件，也不把参数或警告写进回答。线路最近一轮主会话的内存摘要区分实际交给 DSH 的调用、自带和未识别上报；读取、未获批准是后两类的子集。上报不证明执行成功，统计不作为授权依据。
- **官方 Auto（默认开启）**：仅在双通道协作已开启的主会话中请求。创建、恢复或重配模型时，按[配置选项](https://agentclientprotocol.com/protocol/v1/session-config-options.md)的最新声明选择 `mode=auto`，旧版依据[会话模式](https://agentclientprotocol.com/protocol/v1/session-modes.md)的 `availableModes` 调用 `session/set_mode`。只认精确的 `auto`；已选中不重复设置。不可用、被拒或 2 秒内未确认时不重发任务；中止、断线等仍按正常错误处理。可用性取决于[官方 CLI、账号及终端沙箱](https://antigravity.google/docs/ide/extensions/acp.md)。Auto 不替代权限设置，残余请求仍可能被自动批准。
- **工具名兼容**：暴露给 agy 的工具名最长 40 字符，给它追加会话前缀后仍满足 64 字符限制；合法短名优先原样保留，长 MCP 名使用可读别名和冲突摘要，描述保留 DSH 原名，调用仍路由到原工具。
- **系统指令与完整目录**：优先使用 [标准会话系统提示](https://agentclientprotocol.com/protocol/v1/session-setup.md) 的追加模式，创建或恢复时投递独立系统指令及开头的系统消息；中途指令保留在原位置。仅支持 Google 追加扩展时仍使用兼容网关，其他指令走首段文本。追加预算允许时只公布 `dsh_call(tool, arguments)`，把原工具名、描述与参数 schema 交给会话；不支持或目录过大则逐工具声明。恢复时不静默切换网关模式。
- **目录、登录与图片**：支持时用 [auth/status](https://agentclientprotocol.com/protocol/v1/authentication.md) 和 [session/options](https://agentclientprotocol.com/protocol/v1/session-config-options.md) 被动读取，无需新建对话。旧版在缺少能力时才用临时会话探测，明确未登录时不继续探测。只按实际公布的型号和档位生成目录，优先设置 `thought_level`；识别 `minimal` 至 `max` 的公开档位，Gemini Helium 未指定时默认 `high`。所有模型均上报图片输入并保留图片载荷；对端能力仅用于发送前检查，连接明确不支持图片时返回可操作错误，而不是把模型当成纯文本静默降级。
- **官方登录管理**：登录由官方进程完成；官方 ACP server 声明 `agentCapabilities.auth.logout` 时，设置卡提供「退出登录」并通过 ACP `logout` 让官方进程清理凭据，否则回退为终端 `/logout` 提示。退出成功会同时丢弃内存中的停放会话并清空持久化指针，避免换号后误恢复旧账号的会话。
- **会话恢复**：按 DSH 会话、有效工作目录、程序路径/版本/启动参数、工具目录、系统指令和工具模式隔离。切换模式不重发在途工具请求，新模式从下一轮生效。只有源历史前缀仍匹配、环境相符且没有未决标记时，才尝试停放会话 → `session/resume` → `session/load`；加载回放须逐条匹配会话、角色和正文，否则按 DSH 历史重建。首次冷重放即使因字节预算有裁剪（有损投影），完成后也会停放并保存指针供后续轮次续用——之后每一轮增量都完整留在同一条原生会话里，优于每轮重新截断重放历史。模型和思考档位可以在同一会话内调整。没有会话标识时只允许用尚未完成的随机工具调用号续接，不跨请求复用对话。换号、切换程序路径或停用线路会清理旧连接与指针。
  - **分叉接管**：官方 `agy` 未提供 `session/fork` 时，当前会话没有自己的可用指针才会查找其它会话名下已完结、无未决标记且前缀覆盖当前历史的指针（`canContinue` 成立，且指针中的环境摘要与当前会话除 DSH 会话 id 外的环境一致：工作目录、程序路径/版本/启动参数、工具目录、系统指令、工具模式与代理）。命中后原子地把该指针从原会话名下删除并写到分叉会话名下（同时写入预约标记直到本轮正式回合标记接管），并只向这条 ACP 会话发送分叉后的增量，保证一条 ACP 会话同时只归一个 DSH 会话。原会话若在内存中已停放，会先解除停放但不在服务端关闭该会话；原会话下次继续时没有可用指针，按 DSH 历史冷启动重建。没有环境摘要的旧版指针不参与分叉接管，但仍可供原会话自己恢复。
  - 默认停放 2 个会话，闲置 5 分钟回收。恢复指针保存在 `<DSH_HOME>/storages/antigravity-acp-sessions.json`（7 天、最多 64 条），只存编号、覆盖位置、指纹与摘要，不保存正文。发出请求前记入回合标记，确认后由原回合一次性更新指针并清除标记。拒答、会话失效、未知或缺失结束原因不当成功保存；投递后发生不确定的 RPC 错误不会自动重发，避免重复执行操作。额度/配额类上游拒绝且本轮未向 DSH 交出工具调用时，清除回合标记但保留上一次完成的指针，恢复后可续接原会话。
  - **回合安全**：模型目录的网络/网关故障和畸形目录与“不支持模型”分开报告，上游风控、验证和配额拒绝即使在参数错误响应中也按 `ACP_UPSTREAM_BLOCKED` 处理。最后一个助手消息之后的用户图片必须能读取，否则在发送前报 `INVALID_REQUEST`；执行器构造失败报 `ACP_PROFILE_INVALID`，已有工具活动后进程退出报 `ACP_UNCONFIRMED_TOOL_RESULT`，有任意工具活动的取消回合不停放复用。无正文且无工具的空结束不写结算记录，也不触发自动催促。
- **辅助请求**：标题、时间线和压缩各有独立会话，不取得主会话工具权限，不替换主对话；同一会话同时发起的相同纯文本标题等短请求可以共享一次生成。支持时请求 `session/close` 释放临时会话，登录/目录的兼容探测和独立子代理同样处理。关闭不是删除，插件不调用 `session/delete`，不删除 CLI 历史文件，也不会自行换到其他付费线路。
- **文本报错**：`agy` 可能把失败作为末行 `⚠` 警告发出，随后仍返回 `end_turn`。插件只在 `end_turn` 且警告是末行时判失败（引用示例、后接其它正文的警告行以及未列出的普通警告都照常作为文本）：
  - `⚠ INVALID_ARGUMENT (code 400): …` 报 `ACP_INVALID_PARAMS`，不自动重试或触发账号冷却；对应的会话指针失效，下次根据 DSH 历史重建。旧指针对应的助手回复已是这类警告时，也会跳过恢复。
  - `⚠ Individual quota reached…`（个人额度耗尽）报 `ACP_UPSTREAM_BLOCKED`，错误信息附带末行中的恢复倒计时（如 `Resets in 3h5m19s.`），不自动重试，并按上游拒绝冷却规则暂停 60 秒新 prompt；压缩等辅助请求遇到它同样失败，不会把警告当成摘要。旧版已把这类额度警告存进助手回复的，不因此阻止额度恢复后继续原会话。
- **历史与预算**：单次 prompt 的文本块按序列化后的 UTF-8 字节计，含桥接和中断提示在内不超过 180,000 字节；图片另计。超限时优先保留当前用户任务、检查点、约束和最新到达的消息；长历史冷重放和压缩会保留最近最多 16 组工具调用与结果（含标识和成功/失败状态），标明省略或截短的内容。标题和摘要不会误套对话重放锚点。
- **上下文压力**：向 DSH 报告实际容量与 **524,288 tokens** 的较小值（默认 80% 约 419,430，输出预留可能进一步降低）。这是本地保守预算，不是官方检查点阈值或模型容量。状态卡区分真实占用与累计计量；回合结算与 `[METER]` 优先采用官方 CLI transcript 最后一条 `PLANNER_RESPONSE` 的单步输入/缓存拆分，只在本次请求期间 transcript 确实增长且读到的行不早于本回合时采用，避免把内部工具循环的整轮累计输入当作当前上下文。缺少缓存读数时不显示 0%；[原生压缩](https://agentclientprotocol.com/protocol/v1/prompt-turn.md)完成后丢弃旧占用基线、旧缓存与漂移报告，并将仍残留的明显陈旧高压回退为当前会话估算，不把压缩摘要显示成回答，也不改写 DSH 历史。
- **缓存预览与实时水位**：ACP 的工具结果预览固定使用稳态 8,000 字符预算，不把跨多个 DSH 步骤的整轮累计 token 送入按步预热或计费；只有同会话、同模型、同连接代际、未压缩且未过期的相邻计数差分用于诊断日志。无论宿主是否提供压力投影，都只读解析官方 CLI 的 `~/.gemini/antigravity-cli/brain/<会话>/.system_generated/logs/transcript.jsonl` 尾部 `PLANNER_RESPONSE` 用量（可用 `DSH_ACP_BRAIN_ROOT` 改根目录），按文件修改时间与大小缓存；压缩后丢弃早于重置点的行，启动失败、会话回收或换号时清理映射。读取失败静默回退到既有估算，不上传日志正文，也不把该读数当作官方计费或缓存命中承诺。通用估算优先使用宿主 `deriveMessages()`，避免把内部 PTC 调度日志算入上下文。
- **中断与追加**：准备阶段取消不会再发送 prompt。主会话流空闲超时（默认 120 秒，可调）后，原回合保留 60 秒供同一调用接回，先重放已有输出再继续。主动取消等待原 RPC 终态，最多 10 秒；未确认时不复用该会话。工具执行中到达的用户输入、图片和 DSH 通知随最后一份结果送达。没有可用结果时只在明确声明支持时原生追加；否则先取消旧回合，再按确认状态续接或重建。
- **上游拒绝冷却**：`ACP_UPSTREAM_BLOCKED`（429/403、配额、策略或验证拒绝）会写入 `<DSH_HOME>/storages/antigravity-acp-upstream-cooldown.json`，60 秒内不再发新 prompt；冷却只存时间戳，不含凭据或对话内容。
- **子代理形态**：同时注册 `antigravity-acp` 子代理后端（`ctx.get('subagents')` 存在时才注册）；子代理子进程使用官方 Agent 自己的工具集，这是与主模型形态的已知不对称。后端声明了 `agentOptions` 能力：调用方选的模型与思考档位会以 `session/set_config_option` 下发到子会话（模型被拒即让该次委派失败，档位被拒则按官方默认继续），`maxTokens` 因 ACP 无法表达被丢弃。委派有**独立的并发预算**（默认 4），超出返回 `ACP_SESSION_LIMIT`，不与主对话的 `maxActiveTurns` 争抢。
- **能力边界**：不支持 `temperature` / `stop`，显式传入会得到 `ACP_UNSUPPORTED_OPTION`；`maxTokens` 无法精确表达，兼容性忽略。官方服务端不公布剩余额度，不从工具次数或令牌用量推算余额。

### 宿主路由（`/antigravity-acp/api`）

`GET /status` · `GET|POST /settings`（等同 `/models`）· `POST /login/start` · `GET /login/status` · `POST /logout` · `GET|POST /usage` · `POST /refresh`

`GET /status` 与 `GET /settings` 是**被动读取**：不下载、不强制探活、不重建缓存（登录状态缓存 10 分钟，可执行文件解析缓存 5 分钟）。`POST /refresh`、`GET /login/status` 与 `POST /settings` 是显式动作，会强制重读并允许下载——登录、登出与换路径之后立刻就能看到新状态（登录状态是 GET：它是「再问一次」，不是状态变更）。

---

## 16. Qwen Token Plan（千问）：`qianwen-token-plan`

- **官方公开接入**：Token Plan 专属 API Key + `https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1`，OpenAI Chat Completions。单 Key、无 OAuth、无账号池；Key 只存于 Windows DPAPI / macOS Keychain / Linux Secret Service，状态 DTO 不回传。
- **模型**：个人版/团队版共 24 个文本与视觉理解条目：Qwen4、Qwen3.8/3.7/3.6、DeepSeek V4、GLM 5.x、团队版 Kimi K2 与 MiniMax-M2.5，以及 Auto 动态路由；图像/语音/视频生成专用模型不混入 Chat Completions。stable Qwen4 输出上限 262,144，preview 采用官方 DSH 指南的保守 131,072。旧三模型默认选择经版本化迁移扩展到全目录，显式用户选择不变。
- **思考与缓存**：通用条目（含 DeepSeek、GLM、Kimi、MiniMax 与 Qwen3.7/3.6）都带思考档位：可关闭思考的模型七档 `none/minimal/low/medium/high/xhigh/max` 直选，思考恒开的模型六档（不含 `none`），Auto 与目录外 id 不主张档位。所选档位原样透传，绝不自动降档或同时发送 `thinking_budget`；`max_completion_tokens` 限制思考与回答总量。Qwen4-Max 默认启用 CoT 摘要和 encrypted_content 同模型回放，跨模型不复用密文。
- **显式缓存**：自动断点加最多三个手动 `prompt_cache_breakpoint`，用户选 5m/1h；不混用 `cache_control`。冷启动 singleflight、静态前缀、PTC/Timeline 冻结、历史修剪跳过和动态 TTL 结果投影全部接入。
- **视觉与统计**：图片 `detail=low/auto/high` 和可选 `max_pixels`；展示本机缓存读、未命中、5m/1h 写、思考 Token 和密文回放诊断。没有公开可验证的剩余 Credits API，所以不显示余额、金额或伪造的 0%。
- **媒体工具**：`qwen_generate_image` 使用套餐 Key 调用千问原生多模态生成端点，默认 `qwen-image-3.0-pro`，可选 `qwen-image-2.0-pro`、`qwen-image-2.0`、`wan2.7-image`、`wan2.7-image-pro` 与自定义尺寸，结果保存为 DSH 图片附件；`qwen_generate_video` 原生提交并轮询异步任务，默认 `happyhorse-1.1-t2v`，支持 `happyhorse-1.1-i2v/r2v`、`wan3.0-video` 与 `happywan` 的参考素材、分辨率、比例、时长、音频和任务类型，完成后下载并保存到会话工作区。两者复用现有加密 Key，受全局 `mediaTools` 与线路启用控制；生图另需设置页“启用生图工具”（默认关闭），视频不依赖该开关。设置页可分别选择默认生图模型和视频模型，工具调用未指定模型时使用所选值，显式传入的模型仍优先；保持自动时图片沿用 `qwen-image-3.0-pro`，视频按纯文本、首帧或参考图自动选择，无效选项不会写入配置。媒体模型不混入 Chat Completions 目录。
- **边界**：主链路不使用 Responses 服务端历史，不挂载上游内置工具、Batch 或 Prime；个人版真实 Key 已完成 28 次生成调用验收：个人版通用模型、5m/1h 缓存、CoT 密文回放、工具、视觉和实际 Adapter 均通过；团队版模型与自然 TTL 到期仍未实测。decision-model-preview 经 HTTP 400 证实不属于通用 Chat Completions，已排除。详见 [实机验收记录](archive/qianwen-token-plan-live-acceptance.md)。

### 宿主路由（`/qianwen-token-plan/api`）

`GET /status` · `PUT|POST /credentials` · `DELETE /credentials` · `GET|POST|PATCH /settings` · `POST /connection`（别名 `/connection/test`）· `POST /cache/reset`。所有写操作校验 Origin + Host 同源。

## 17. MOSBRIDGE：`relayone`

- **鉴权与多 Key**：可添加多个 MOSBRIDGE `sk-` API Key，Bearer 鉴权；号池文档走 Windows DPAPI / macOS Keychain / Linux Secret Service。**不自动轮询**：设置卡里手动「切换到此 Key」，选中的 Key 服务所有请求，直到再次切换，选择会持久化并在重启后生效。401/403 只是该次请求失败，不再把 Key 永久标成失效或阻断目录读取，刷新目录或稍后重试仍使用当前 Key；升级时会丢弃旧版本保存的永久失效标记，账号卡「清除失效状态／重试此 Key」也可主动解除。429 只记 60 秒冷却；两类错误都不会偷偷换号，避免消耗用户没选的账号。新增的 Key 先向 `/v1/models` 验证再入库。升级前保存的单 Key 文件会被投影为主账号，并继续作为镜像回写目标，无需重新粘贴。
- **接入地址**：设置页在 `z1rry.cyou`（默认）、`mossbridge.top`、`api.z1rry.cyou`（Cloudflare）中选一个，对话、目录、额度、Key 验证与媒体任务都走所选地址。切换后立即在新地址重读目录与额度，并放弃仍在等待旧地址的刷新；已提交的媒体任务继续在提交时的地址轮询。连接失败不会自动换地址。生成结果的下载链接由上游给出，不随该选项改写。
- **目录**：当前选中的 Key 的 `GET /v1/models` 决定可用 id；公开 `/api/pricing` 只补充分组、端点、vendor 与媒体元数据。快照按 Key 指纹隔离，后台 TTL 刷新，内容变化才通知模型选择器。对话模型额外按厂商能力表显示上下文、输出上限和思考档位，所有模型统一显示并允许图片输入（Gemini Helium 按官方规格显示 1,048,576 上下文、65,536 输出与五档思考；精确匹配 `claude-opus-5-6` / `claude-sonnet-5-6` 时按 Anthropic 公开契约显示 1M / 128K 与五档不可关闭思考，Anthropic Messages 协议下未选档位时省略 effort 以保留 medium 默认）；2026-12-23 公开定价新增的 `kimi-k3.2-flash` 即使模型列表带价格后缀，也按 1,048,576 上下文、32,768 保守输出预算、图文输入与 `low/high/max` 档位显示；目录外的未知 id 保持保守默认值。
- **协议**：OpenAI 优先 `/v1/responses`，Claude 优先 `/v1/messages`，其他对话模型使用 `/v1/chat/completions`。默认「自动」按上述规则路由，仅明确协议不支持且在流输出前回退。设置页的线路默认协议与账号覆盖可改为 `openai-responses`、`openai-chat` 或 `anthropic`；手动锁定后只影响聊天请求，不支持时直接报错不回退，也不使用自动模式的降级缓存。Responses 远端压缩只在最终实际使用 Responses 时启用，图片与视频工具不受影响。工具结果中的图片（如读取图片工具返回的图片块）对所有模型都作为真实图片发送：Responses 与 Chat 在连续工具结果后聚合为一条用户图片消息，Anthropic 放在对应工具结果块内；只有图片确实读不到时才转为明确文字提示。
- **直连复用与流式传输**：MOSBRIDGE 直连模型请求按当前 API Key 分池，空闲连接默认保留 5 分钟，服务端提示最多延长至 10 分钟，每池最多建立 16 条连接；切换 Key 不会复用其他 Key 的连接。代理链路仍使用原代理池。Responses、Chat 与 Messages 的流式模型请求均显式发送不压缩请求头，避免首段内容被中间层缓存。
- **DeepSeek 输出预算**：Chat 请求把输出上限放在 `max_completion_tokens`，让正文与思考过程共用完整预算，不再让旧式 `max_tokens` 被网关压成较小的思考上限；其他仍要求旧字段的线路保持原样。
- **Chat 流式兼容**：空 `tool_calls` 数组不结束正在输出的正文或思考块；工具调用后续增量里的空名称、空 ID 不覆盖已经收到的值。仅在真实出现工具调用时切换块，并在收尾校验完整名称与参数。
- **Responses 并行工具调用**：与 Codex 订阅共用流解析器。已绑定的输出位置决定槽位归属，即使其他事件漏带标识或复用另一调用的条目编号、调用编号，也不会把参数写到别的工具或改绑已有标识；输出位置缺失或尚未绑定时再按条目编号、调用编号关联。收尾时保留参数为 JSON 对象且有名称的调用；存在可用调用时会丢弃其余无效槽位，并只从回放移除确认属于坏槽位的条目，不因共享调用编号或参数文本误删合法调用，只有全部调用均无效才报 `INVALID_TOOL_ARGUMENTS`，错误会附带脱敏槽位标识、输出位置和参数长度，不包含参数正文。
- **原生 remote-v2 上下文压缩**：GPT/Codex/o 系列模型的原生 Responses 主回合在窗口 90% 处先发送带 `x-codex-beta-features: remote_compaction_v2` 的 `compaction_trigger`，窗口与告知 DSH 的值一致（含用户覆盖）；触发用量以上一次服务端 `input_tokens` 加本地估算增量计算，刚压缩的回答不写计数锚点。加密 checkpoint 按 Key 指纹与模型隔离回放。原生路径可用时跳过 DSH 的压力、模型切换、临期与手动本地摘要；上游忽略/拒绝 trigger 或 checkpoint、上下文溢出或关闭环境开关后恢复完整历史和 DSH 的本地回退。设 `DSH_RELAYONE_REMOTE_COMPACTION=0` 可关闭。
- **额度**：通过官方 `GET /api/usage/token` 读取当前选中 Key 的授予/已用/剩余额度，结合 `/api/status` 的 `quota_per_unit` 显示百分比与美元；无限令牌与有限账户余额并存时取有效较小值。切换 Key 会重新读取。
- **会话粘性**：同一 Key、模型和 DSH 会话使用稳定的匿名标识：Responses 及 GPT 的 Chat 回退发送 `prompt_cache_key`，Anthropic Messages 发送 `metadata.user_id`。身份不明或辅助请求不共用主会话键。是否复用渠道取决于网关配置；缓存读取量以实际 `usage` 为准。
- **GPT 本地策略**：默认上下文 272K，可覆盖 500K；完整推理档位原值透传，覆盖值作为独立元数据显示，不改变模型名。
- **媒体**：`relayone_generate_image` 支持生图、参考图编辑与异步任务；`relayone_generate_video` 支持提交、轮询、下载和工作区播放。二者在线路启用时才注册；生图工具还需设置页“启用生图工具”，与全局 `mediaTools` 共同生效，默认关闭。
- **路由**：`GET status`、`POST accounts`（`add` / `test` / `use` / `set-primary` / `set-alias` / `delete` / `clear-cooldown` / `clear-auth`）、`PUT/DELETE credentials`、`GET/PATCH settings`、`POST catalog/refresh`、`POST connection/test`；写操作全部同源校验。`add` 与 `test` 都先向 `/v1/models` 验证 Key，验证不过不会入库；号池存在时旧的 `PUT credentials` 等价于 `add`，不会另存一份轮询看不到的副本。
- **验证边界**：公开契约与离线 mock 已验证；没有真实 Key 时不声称付费生成成功。详见 [线路设计与证据](archive/relayone-line-plan.md)。

## 18. Claude API：`claude-api`

- **鉴权与主备**：账号池内每个账号独立保存 Anthropic API Key 与端点，`x-api-key` 头；Windows DPAPI / macOS Keychain / Linux Secret Service。旧单 Key 自动投影为主账号。默认主账号优先，网络/超时/5xx、鉴权失败和 429 自动尝试备用账号；400 不跨账号重试，已有流式输出后不重放。也支持轮询与粘性策略。
- **请求形态**：使用 Claude Code 第一方形态：5 个第一方头、带 cch 的计费块、metadata/diagnostics，以及按实际内容构造的计费/身份/静态/动态 system 块。User-Agent、计费块、cch 种子共用同一版本组合；仅采用已有种子的 npm 版本，且两条 Claude 线路都超过各自缓存 TTL 后才切换。beta 从最终 body 推导并去重，cch 在最终序列化后计算；尾部 assistant 与 thinking-token-count 拒绝均有有界保护。
- **请求压缩**：签名后的 `POST /v1/messages` JSON 超过 4 KiB 时异步压缩并移除手工 `Content-Length`，解压后保持签名原文逐字节一致。官方 `api.anthropic.com` 使用 gzip（`Content-Encoding: gzip`）；自定义网关保留 zstd（`Content-Encoding: zstd`）。小请求、GET 模型列表不压缩，压缩失败直接原文直传。上游以 415 或明确的编码不支持 400 拒绝时，同一账号原文重发一次，并按端点暂停压缩 30 分钟，不记为账号故障。`DSH_CLAUDE_API_REQUEST_COMPRESSION=0` 可关闭。
- **目录**：主账号的 `GET /v1/models` 决定全线路共享的可用 id；能力行来自随包表（官方文档支持列表转录，含 `claude-opus-5-6` 与 `claude-sonnet-5-6`：1M / 128K、adaptive 思考常开、默认 `medium` effort、不可关思考、前缀绑定、支持对话中 system、`fastMode: null`），快照按 Key+端点指纹隔离；随包兜底表不被用户白名单过滤，显式空选在两个阶段都表示「全不启用」。5.6 模型未开启结构化/严格 schema 强制时正常返回；若返回 `schema_enforcement_failed` 停止原因（HTTP 200 但输出可能残缺、工具块可能无 `content_block_stop`），线路将其映射为 `PROVIDER_ERROR` 结束并丢弃未闭合工具槽位，绝不把残缺工具调用当成功执行或回放。
- **可选能力**：主对话与子代理/后台请求分别设置 5m/1h 缓存断点（均默认 5m）、子代理完成后自动压缩其自身上下文（默认开，主对话不受影响）、思考开启时的 `context_management` 清理、快速模式（默认关；未知 `claude-*` 模型乐观尝试并按上游应答纠正，结论记忆 7 天；已知 5.6 模型 `fastMode: null` 永不发送 `speed`）、单轮提醒 `clear_at`（与 Claude 订阅共享同一当轮提醒来源集与位置/纯函数规则）、对话中 system 消息与工具增删；仅对支持对话中 system 消息的模型声明 `toolUpdate: 'in-history'`（上游拒绝 system 角色时记入能力记忆 7 天：折叠重试、期间不再声明）。
- **等待续热**：仅 1 小时缓存档生效。主会话空闲满 55 分钟（TTL 前 5 分钟）且仍有子代理或后台任务在跑时，自动发一次很小的续热请求保住前缀缓存，该轮结束后重新计时；5 分钟档从不续热。空闲时钟从请求发出时算起。沿用全局 `cacheWaitWarmup` 开关，无新增设置项；每次续热是一次真实请求，按缓存读取价格读回整段前缀。
- **全部任务完成后压缩（默认关）**：与「本轮结束后压缩」配合，本身不触发压缩。两者都开启时，一次性开关保持到整批子代理与后台任务结束再压缩并自动关闭；只开本项不压。只作用于主对话，仅 1 小时缓存档生效（5m 档视为未开启），上下文不足「设置 → 运行增强 → 缓存与上下文 → 压缩阈值」时关闭开关但不压缩。
- **服务端压缩**：默认开、设置页可关；仅当模型支持、本进程内该会话由本线路服务过主轮次、且请求带压缩指令时生效。由本插件生成的摘要长度建议与里程碑清单随摘要指令传给服务端，不写入复用的对话前缀。上游 400 明确指向 compaction 或返回空摘要时，同一次调用内退回原样客户端请求，并把该端点+模型标记为不支持 30 分钟。压缩块以摘要哈希为键持久化（属主可读写、条数与天数有上限），后续主轮次在历史最前整块回放并带 compact beta；陈旧块被 400 拒绝时遗忘并以文本形重试一次。
- **不做**：额度显示与输入框徽章、每账号独立模型目录、原生 API 形态、阈值压缩、媒体工具、任务预算。
- **路由**：`GET status`、`POST settings`、`POST accounts`、兼容 `POST key` / `DELETE key`、`POST test`、`POST catalog/refresh`；写操作全部同源校验。
- **验证边界**：第一方字段和 cch 有抓包/算法及离线最终 body 验证；旧能力曾兼容网关实测。新形态未直连官方端点实测，真实订阅 cache_touch、交互式多轮计数器、部分模型快速模式和 Mythos 可用性未验证。详见 [线路设计与证据](archive/claude-api-line-plan.md)。

---

## 19. AWS Quick：`aws-quick`

- **官方组件**：自动发现 Quick Desktop 随附的 `quickwork-agent`，以独立端口启动 outpost，并通过官方组件复用 Quick Desktop 默认配置与系统凭据库。随机实例令牌只经 stdin 传入并驻内存；长期登录凭据由官方组件保管。
- **首次使用**：设置卡在未安装时链接到 [Quick 官方下载页](https://aws.amazon.com/quick/download/)；个人可免费注册，不需要 AWS 账户。默认工具通道不再要求在 Quick 界面手动启用 DSH 连接器：每条线路在带工具的回合用自身 outpost 会话调用内部 `putOutpost` 注册临时虚拟 outpost，声明 `mcp__client_tools` 能力并让模型预加载 `client_tools`。每次工具执行仍进入 DSH 自己的权限与执行流程；插件不会伪造官方 connector 的确认 nonce。在 AWS Quick 设置的「使用虚拟 outpost 工具通道」开关中关闭即可回退旧的持久 MCP connector 模式，该模式仍需在 Quick 原生页面启用一次 DeepSeek Harness；选择会持久化，并在后续回合改用对应工具桥。
- **主账号与外部账号池**：个人 `social` 与企业 `enterprise` 共用登录状态机；企业可指定区域。主账号固定为本机 Quick Desktop，登录与导入方式不变。设置页还可添加最多 16 个独立外部 outpost（仅接受无内嵌凭据的回环地址）；其 Bearer 令牌单独写入系统加密存储，不出现在设置、状态 DTO 或日志中。带工具和不带工具的回合都可按轮询选择本机或外部健康线路；每条线路用自己的 outpost 会话为每个 DSH 会话与工具集组合注册独立临时虚拟设备，因此外部账号也能承载 DSH 工具调用，同一账号的不同 DSH 会话不会共享 outpostId。池在首次选用及每 60 秒最多一次读取各 outpost 的 `profile/usage`：返回的 5 小时会话桶或月度桶 `used >= limit` 时，冷却到该桶的 `resets_at`（无重置时间时使用 `resume_in_minutes`），并在状态中展示按真实 `used/limit` 计算的剩余百分比。额度接口缺失、字段不全或临时失败不伪造数值，也不冷却仍可用的线路。遇到 401、403、429、5xx、Quick 服务端失败或 `RATE_LIMIT` 会指数冷却，到期后自动重试。真正独立的多个账号需要各自独立 outpost；本机重复启动的进程仍共享 Quick Desktop 登录，没有 Cookie 导入或自动账号登录。
- **协议**：当前 AIDP 双向 WebSocket。出站 JSON 经 UTF-8 + Base64 放入 `rawInputEvent`；入站使用 AWS event-stream `rawOutputEvent`，再 Base64 解出聊天事件。旧 Gateway 通道明确拒绝。
- **模型与思考**：Quick 未公开可选的底层模型 ID，因此只列 Fast / Balanced / Smart 三种官方响应模式；Balanced 与 Smart 提供 off / low / medium / high，Fast 固定 off。每个模式初始按 131072 的保守 DSH 预算调度；`turn_usage` 明确回传 `context_window` 后，该模式后续步骤采用上游报告的窗口（调小同样接受），其他模式不受影响，尚未回传的模式继续使用保守值。升级时仅从已有的最近一次用量迁移其对应模式。
- **会话**：正常 DSH 会话按历史前缀续用 Quick `thread_id`；历史编辑、模型/档位变化或辅助标题/压缩请求使用独立会话。支持文本、思考、停止、JWT 刷新与退出。
- **超长请求旁路**：超过单帧预算的已渲染对话先通过 Quick Desktop 的内部附件流程上传为纯文本文件，等待内容检查通过并投递到当前 Quick 会话，再以短引用和 `file` 附件发送，目标仍是一个模型回合。上传、检查或投递失败时退回原有行为：保留最新输入与策略，裁剪较早历史和系统上下文；必要内容仍放不进 64 KB 时明确报错。该旁路没有真实账号验证，只通过离线契约测试；使用它意味着继续依赖未公开的桌面协议。
- **用量、投递与并发诊断**：设置页只读展示最近一次 `turn_usage` 的输入／输出 Token、缓存读写、费用、Quick 模式与实际解析模型；账号卡另显示从 outpost 读取的会话池与月度池剩余百分比，字段缺失时不显示或显示为未知，不编造余额。普通回答结束后保留可复用的 WebSocket，同一会话下一条兼容请求免去重新握手；空闲连接保留 1 小时，最多 16 条并按最近使用顺序淘汰，传输关闭或已失效的连接自动回退到新连接。请求投递会记录为内联、已上传附件、回退裁剪或因超限拒绝；长文本旁路可在设置页关闭。每账号可设 1–32 个并发回合，满额直接返回限流错误而不排队；刷新状态会主动检查每条 outpost 的会话、账号身份、额度与最近检查时间。大图超过 24 KB 内联预算时尝试走附件（单文件 3 MiB、单请求 5 MiB），工具结果图片目前仍内联。
- **工具与边界**：默认把 DSH 工具发布为虚拟 outpost 的 `mcp__client_tools` 能力。工具 schema 使用 `tool__<sha256前缀>_<名称片段>` 稳定别名，会话只解析属于自己设备与别名的调用，外来 `device_<其他哈希>_*` 返回空。适配器在打开会话前用该线路自己的 outpost 会话注册设备，WebSocket 携带该 outpostId 并在用户消息中发送 `preload_skills: ["client_tools"]`，不发送旧连接器的工具预批准列表；桌面 outpost 的本机调用仍按原规则登记。Quick 的 `tool_call` 进入 DSH 审批与执行，下一趟调用按 `toolCallId` 回写原连接；一条线路退出、外部账号被移除或插件销毁时尽力 `unregisterOutpost`。适配器按 Quick 的 `tool_start`／`tool_arguments` 公告与 `turn_usage` 生成结束信号收集同一生成步的全部原生调用，集齐后一次返回 `tool-calls`，避免并行调用被拆成多轮；重复调用 ID 只登记一次，多个结果继续在原连接回写，声明其他 `outpost_id` 的调用会直接拒绝。工具回合通过中性的 DSH 工具策略要求模型优先调用自己的客户端工具，不要求 Quick 扮演 DSH 身份。设置页选择旧连接器模式后仍通过官方 stdio MCP 连接器与 loopback broker 发布工具，并在 Quick 页面手动启用一次；运行时内置工具调用仍转发到各自 outpost 并回传结构化结果，不混入 DSH 工具目录。支持 DSH 图片附件与工具结果中的 MCP 图片，远程图片 URL 和不可读附件明确拒绝。
- **风险**：桌面数据面及 `putOutpost`／`unregisterOutpost`／`profile/usage` 属于非公开契约，Quick 升级可能使默认虚拟通道失效；可在 AWS Quick 设置中关闭「使用虚拟 outpost 工具通道」临时回退旧连接器。环境变量 `DSH_AWS_QUICK_TOOL_TRANSPORT=connector` 仅作为旧配置尚无该设置字段时的默认值，保存后的设置优先。离线通过不等于真实账号验收。个人 social 账号已于 2026-11-21/22 实测通过旧模式的 Fast 流式对话、真实 Adapter 分块、取消与回收，以及 Quick 本机工具可见性、Quick 工具调用 → DSH 结果 → 同连接最终文本闭环和真实图片识别（红色 PNG → `Red, square.`）；企业账号、新浏览器登录 UI 和自然到期刷新仍待验。2026-12-20 新增的虚拟 outpost 注册／注销、预加载、工具别名、外部账号承载工具、并行工具生命周期、重复派发去重、跨 outpost 归属拒绝、429 冷却和额度感知调度均只由离线模拟与契约测试覆盖，尚未用真实 Quick 账号验证虚拟设备是否能正常接受调用或返回预期额度字段。逐常量来源见 [线路实现记录](archive/aws-quick-line-plan.md)。
- **路由**：`GET status|settings|models|login/status` · `POST settings|login/start|login/cancel|logout|refresh|tools/prepare`；所有写操作执行 Origin + Host 同源校验。

---

## 20. OpenCode Go：`opencode-go`

- **鉴权**：使用 OpenCode Console 创建的个人或服务账号 API Key，官方 Go / Go Plus / Go Teams 工作区。Key 只在 Host 加密保存，可添加、替换、设主账号、删除并选择轮换策略；不读取 OpenCode 客户端文件，也不转发其他厂商的订阅 OAuth。
- **协议与模型**：按模型声明支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Gemini 四种协议。实时 `GET /v1/models` 决定聊天模型、上下文、输出、模态、推理档位与隐私标记，目录快照按账号隔离；不显示 decision / embedding 模型。设置页可把线路默认或单个账号从「自动」改为四种已实现协议之一；手动锁定会按该协议选择固定官方端点并严格生效，上游拒绝时直接报错、不转 Chat，自动模式保留按模型路由与兼容回退。
- **2026-12-23 K3.2 Flash**：公开 `GET https://opencode.ai/inference/go/v1/models` 已列出 `kimi-k3.2-flash`（Kimi K3.2 Flash），声明 1,048,576 上下文与输出上限、`low/high/max` 三档（默认 `high`）、文本／图片／视频输入和 Chat Completions，并归属 Go 三档月额度。它由实时目录直接进入模型选择器，无需硬编码目录；随包能力分档与运行画像已登记该精确型号，沿用 K3.2 Flash 的恢复式状态锚、缓存保护和温和空转提醒。
- **2026-12-24 Hy4.1 flash**：公开 `GET https://opencode.ai/inference/go/v1/models` 把沿用旧 wire ID 的 `hy4-flash` 展示名更新为 `Hy4.1 flash`，并公布 1,048,576 上下文、65,536 输出、图文输入、`none/high` 两档与 Chat Completions；其 `canonical_id` 和发布日期字段仍保留上一代信息。它继续由实时目录直接呈现，无需写死目录条目；Go 线路上的这个旧 ID 单独指向 Hy4.1 flash 的轻量档画像，其他线路同名 `hy4-flash` 不被改写。
- **请求压缩**：OpenCode 官方已让托管端点接收 gzip 请求体；发往官方 `/inference/go/` 四种协议模型入口的大 JSON POST 使用 gzip（`Content-Encoding: gzip`）并移除手工 `Content-Length`，解压后逐字节一致。目录与用量 GET、小请求和其它主机保持原文；压缩失败直接原文，415 或明确编码拒绝时同账号原文重发一次并按端点暂停压缩 30 分钟。`DSH_OPENCODE_GO_REQUEST_COMPRESSION=0` 可关闭。
- **会话与缓存**：每次推理携带稳定的 `x-opencode-session`（由 DSH 会话和账号共同派生）及独立 `dsh-opencode-go` User-Agent，符合官方对其他 coding agents 的要求。同一账号同一会话稳定，换账号时隔离，未提供宿主会话 id 的辅助请求使用独立 id；不把接受头字段等同于缓存命中。
- **额度与套餐**：`GET /inference/go/v1/usage` 展示 rolling（5 小时）、weekly、monthly 三窗和重置时间。官方用量接口未返回套餐名时不编造；仅在响应的 `opencode.billing_source` 明确时显示 Go / Go Plus / Go Teams。
- **失败处理**：401 标记当前 Key 失效；403 表示工作区、地区或套餐权限问题，不误判为 Key 失效；429 分两种：真正的账号限流会冷却当前 Key 并可换到未尝试账号，正文说明上游引擎过载时按共享上游故障退避重试，既不冷却也不换号；已有输出后绝不换号。DeepSeek 等托管在 Global 地区的模型需要用户在工作区自行允许 Regions，插件不修改隐私设置。
- **界面**：账号池复用共享卡片和 Kimi 额度壳，包含 API Key 表单、账号操作、三窗额度、模型勾选、默认思考档位、上下文覆盖与 Composer 胶囊。五线谱静止，OPENCODE 字母在账号卡悬停或额度条聚焦时按 80ms 间隔逐字上升；按钮为账号卡同款 14px 圆角，额度条保留 Kimi 原始圆角。中英俄三语与官方 OpenCode favicon 均已注册。
- **路由**：`GET status|settings|models` · `POST accounts|accounts/action|settings|models/refresh|quota/refresh|connection/test`；所有写操作执行 Origin + Host 同源校验。
- **验证边界**：真实 `glm-5.3` 与 `deepseek-v4.1-flash-1017` 已验证文本、工具、续轮、会话头和三窗额度；未验证缓存命中率、Go Teams 套餐名和 `dispatch` 行为基准。详见 [线路设计与证据](opencode-go-line-plan.md)。

## 21. GitHub Copilot（订阅）：`copilot`

- **登录**：GitHub 设备码流程，OAuth App 与 Copilot 编辑器同款；令牌只存本机加密凭据库，会话令牌按请求换取，过期重换而不是刷新。
- **协议**：当前接入 OpenAI Chat Completions，模型目录来自官方 `/models`，冷启动先读落盘快照再后台刷新。
 - **Claude 5.6 适配（2026-12-22）**：GitHub [官方公告](https://blog.github.com/changelog/2026-12-21-claude-opus-5-6-and-claude-sonnet-5-6-in-github-copilot/)与 `models.dev` 的 Copilot 目录均确认 `claude-opus-5-6`、`claude-sonnet-5-6` 已可用（1M 上下文、128K 最大输出、五档思考）。实时 `/models` 只声明是否支持推理，因此插件对这两个精确 ID 开放 `low/medium/high/xhigh/max`，设置页可选两档新增强度，落盘快照也保留它们；其他模型仍保持原来的低／中／高三档，目录明确声明不支持或未知后缀不会被推定支持。未指定档位时仍沿用上游默认，不用配置覆盖模型默认。
- **额度**：按账号读取订阅权益（套餐 / SKU），未读到时不显示数字，不伪造百分比。
- **风险**：按官方客户端身份发送请求，可能违反 GitHub 服务条款。

## 22. 火山方舟（Ark 套餐）：`volcengine-ark`

- **登录**：套餐专属推理 Key（Coding Plan 或 Agent Plan），系统加密存储，无账号池。
- **协议**：当前接入 OpenAI Chat Completions（Coding Plan 与 Agent Plan 各自独立端点）；支持携带 `prompt_cache_key` 并在上游拒收时按套餐端点自动回退。
- **额度**：套餐的 5 小时 / 周 / 月窗口只对账号 AccessKey 开放；未配置 AccessKey 时明确显示「未配置」而不是 0。签名在本机完成，AccessKey 不出本机。
- **缓存**：方舟不公布套餐缓存 TTL，本地 5 分钟仅用于预热启发式与输入框提示，不发送给上游。

## 23. 千帆 Token Plan（百度）：`qianfan-token-plan`

- **登录**：套餐专属 Key，个人版与团队版是两个部署（`…/v2/tokenplan/personal`、`…/team`），系统加密存储，无账号池。
- **协议**：OpenAI Chat Completions；Anthropic 端点已记录但本轮未接线。
- **额度**：百度只把用量给控制台会话，推理 Key 拿不到，所以卡片直接说明原因，不画空进度条、不显示 0%。
- **目录**：套餐不提供 listing，随包 14 个模型的静态表即目录；DeepSeek V4.1 Flash 与其 1214、1017 快照支持图片，V4 Pro / Flash 上游只收文本；快照 codec 成对。

## 24. LongCat：`longcat`

- **登录**：单一 API Key，系统加密存储。
- **协议**：OpenAI Chat Completions；Anthropic 端点已记录但本轮未接线。
- **目录**：实时 `/models` → 落盘快照 → 随包兜底三级；冷启动先读快照。
- **额度**：上游没有接口，卡片明说；输入框胶囊只显示实测缓存命中率。

## 25. 小米 MiMo Token Plan：`xiaomi-mimo`

- **一条线路、三个区域站点**：中国 / 新加坡 / 欧洲，在设置里切换，端点由区域推导。
- **模型**：每个区域两款，1,048,576 上下文、131,072 输出，支持图片；上游未公开思考档位，因此**不发送任何思考字段**。
- **额度**：Token Plan 没有可读接口，卡片明说。

## 26. 腾讯 TokenHub（Token Plan）：`tencent-tokenhub`

- **部署**：中国站与新加坡站，Key `sk-tp-` 形态，部署在设置里选。
- **额度**：只有企业版有控制面接口（`DescribeTokenPlanList` / `DescribeTokenPlan`，TC3-HMAC-SHA256 签名，用账号 SecretId/SecretKey）；个人版没有接口，卡片明说。SecretId/SecretKey 只发往控制面，不进任何 web 响应。
- **目录**：随包双站静态表（中国站与全球站模型不同）。DeepSeek 原厂直供的 `deepseek/deepseek-flash` 已由官方主目录标为 1214，套餐页仍有旧 1017 条目；随包保留滚动入口和旧入口，不把按量目录的图片能力套到套餐上。
- **MiniMax M4**：官方文档列出 `minimax-m4`（1M 上下文、最大 512K 输出，支持文本、图片和视频输入）；随包表按 131,072 默认输出预算发送，可在模型卡内覆盖。

## 27. 百炼 / 阿里云 / Qwen Cloud（Token Plan）：`alibaba-token-plan`

- **一条线路、三个部署**：百炼、阿里云 Model Studio、Qwen Cloud，表驱动切换，不写三条分支。
- **额度**：账号 AccessKey → ACS3 签名换 console token → 控制台网关读 5 小时 / 周 / 月窗口；Qwen Cloud 部署没有控制面路由，卡片明说。
- **缓存**：默认保留客户端侧统计（稳定前缀、命中率）；支持按需开启显式缓存标记（对达标系统提示词与消息块附带 `cache_control: ephemeral`）。
- **模型目录**：按官方 Token Plan 个人版／团队版清单同步为 24 个当前文本与视觉理解条目。个人版含 Auto、Qwen4 Max、Qwen3.8 Max／Flash、Qwen3.7 Max／Plus、Qwen3.6 Flash、DeepSeek V4.1 Flash 三个快照与 V4 Pro／Flash、GLM 5.4／5.3／5.2；团队版另含 Qwen3.6 Plus、Kimi K3.1 Pro／K2.7 Code／K2.6／K2.5、GLM 5.1／5 与 MiniMax M2.5。团队版专属条目在提示中标注，仍需团队套餐 Key；目录不做实时过滤。
- **思考档位**：按模型提供 3～5 档不同强度并映射为 `reasoning_effort`；支持关闭的混合思考模型选择 `none` 时只发 `enable_thinking: false`。GLM 5.4／5.3、Kimi K2.7 Code、MiniMax M2.5 等思考常开模型不提供关闭项，Auto 只提供其声明的正向档位；不在该模型档位表中的选择不发送，沿用上游默认。
- **旧预览兼容**：`qwen4-max-preview` 已下线，旧 ID 由上游转至 `qwen4-max` 并按后者计费。插件保留它供旧会话与已保存选择使用，但新安装的默认目录不再包含它。
- **边界**：图片生成、语音、视频与专用 `decision-model` 不属于 Chat Completions 目录；上下文窗口按官方模型目录更新，最大输出保留可覆盖的保守预算。

## 28. OpenCode Zen：`opencode-zen`

- **可无凭据使用**：免费模型不需要 Key，付费模型才用 Key——这是全仓库唯一一条「未配置也能用」的线路。
- **模型勾选立即生效**：即使还没有拉取过实时目录，关闭的模型也不再出现在选择器；只有未设置过勾选时才显示内置目录。内置冷启动目录包含已指向 1214 的 DeepSeek V4.1 Flash Fast，公开目录仍指向 1017 的别名保持原版本标识；思考档位接受实时目录声明的 `xhigh` 与 `max`，并同步 DeepSeek 条目的现行冷启动快照。
 - **Claude 5.6（2026-12-22）**：公开实时目录已列出 `claude-opus-5-6` 与 `claude-sonnet-5-6`，两者均为 1M 上下文、128K 输出、图文输入、`low/medium/high/xhigh/max` 五档，且只声明 Anthropic Messages 协议；冷启动快照同步加入这两款付费模型。实时目录与快照仍按各自声明的协议和档位解析，不按名称推断；未选档位时发送自适应思考并省略 `output_config.effort` 以保留服务端默认 `medium`，显式选择 `xhigh`／`max` 时原值透传。
  - **Hy4.1 flash Free（2026-12-24）**：公开实时目录把沿用旧 ID 的免费模型 `hy4-flash-free` 展示名更新为 `Hy4.1 flash Free`，并公布 1,048,576 上下文、65,536 输出、图文输入、Chat Completions 与零价格；其 `canonical_id` 和发布日期字段仍指上一代。冷启动快照同步加入该条免费行；原始目录声明 `none/high` 两档，Zen 的档位白名单不提供 `none`，因此选择器只展示 `high`。
- **协议**：Chat / Responses / Messages 三种形状，按目录里声明的形状选择，不按模型名猜。默认「自动」下形状被拒时回退 chat，上下文超限一类 400 一律上抛；可在设置页把线路默认协议改为三种形状之一，手动锁定后严格按所选协议发送，上游拒绝直接报错且不自动回退。
- **请求压缩**：发往官方 `/zen/` 的 Chat、Responses、Messages 模型入口大 JSON POST 使用 gzip（`Content-Encoding: gzip`）并移除手工 `Content-Length`，解压后逐字节一致；目录 GET、小请求、其它主机保持原文。压缩失败直接原文，415 或明确编码拒绝时同账号原文重发一次并按端点暂停压缩 30 分钟。`DSH_OPENCODE_ZEN_REQUEST_COMPRESSION=0` 可关闭。
- **额度**：没有套餐窗口，输入框胶囊只显示实测缓存命中率，无测量时渲染占位。

## 29. Grok：`grok`

- **两条上游、一个入口**：SuperGrok / X Premium+ 使用官方 Grok Build 订阅代理 `cli-chat-proxy.grok.com/v1`；xAI API Key 使用 `api.x.ai/v1`，两者计费独立。
- **登录**：官方 `auth.x.ai` OAuth 设备码（RFC 8628），设置页显示验证码和链接；也可只读导入本机 `~/.grok/auth.json`。刷新后的 token 只写本插件加密存储，不回写官方文件。
- **协议**：按模型目录的 `apiBackend` 选择 Responses 或 Chat Completions SSE；Grok 4.6 / 4.5 默认走官方推荐的 Responses，工具调用和 `reasoning.effort` 按目录声明发送，对话与工具结果图片对所有模型都无条件转发，上游拒绝时返回可操作提示。Chat Completions 保留给声明 legacy 形状的目录条目。
- **缓存**：xAI 自动做前缀缓存；DSH 会话 id 作为 `x-grok-conv-id` 固定服务器亲和性，命中量读 `cached_tokens`，输入框徽标只在有分母时显示。
- **目录与额度**：实时 `/v1/models` → 快照 → 随包兜底；订阅额度尽力读取 CLI 代理 `/v1/billing?format=credits`，有 `creditUsagePercent` 才显示，失败或缺失时保持未知，不画假进度条。该 billing 契约非公开，可能随上游变化。
- **多账号**：复用共享 `AccountPoolCore`，旧单账号凭据自动成为主账号；支持主账号、轮换策略、单账号删除和冷却清理。
- **Imagine**：注册 `grok_imagine_image` 与 `grok_imagine_video` 工具，使用 xAI 官方 `/v1/images/generations`、`/v1/images/edits`、`/v1/videos/generations` 和异步 `/v1/videos/{id}`；仅在线路启用时注册，生图工具还需设置页“启用生图工具”，二者与全局 `mediaTools` 共同生效，默认关闭。
- **Cookie 与团队额度**：设置页可粘贴 grok.com 的 Cookie 头作为额度回退，Cookie 只进宿主加密存储、不参与推理；团队账号保留 `teamName`，gRPC 返回 `No personal team` 时显示团队额度不可用，不伪造个人数值。
- **验证边界**：官方常量来自 xai-org/grok-build 源码；设备码/刷新/订阅推理/Imagine/Cookie 计费尚未用真实订阅账号实机验收。详见 [线路设计与证据](grok-line-plan.md)。

## 30. Sub2API：`sub2api`

- **自托管入口**：每个账号绑定一个 Sub2API 部署 URL 和 API Key；URL 可带 `/v1`，宿主会规范化。账号池复用共享加密存储与主备/轮询/粘性调度；不同模型组的 Key 可以共存，请求会跳过不支持当前模型的账号。
- **协议**：默认自动按模型选择：OpenAI 模型走 Responses，Claude 系列走 Anthropic Messages，其余模型走 Chat Completions；设置页还可为整条线路设默认协议，并在单个账号上覆盖为跟随线路、自动或具体协议。默认「自动」下原生入口不可用时回退 `/v1/chat/completions` 并记住结果；只要最终协议来自线路或账号的具体选择就严格生效（包括升级前已固定协议的旧账号），上游拒绝时直接报错、不转 Chat，也不读写自动模式的降级缓存。
- **请求压缩**：最终序列化后的 Responses、Messages、Chat Completions 与 Gemini 模型 POST JSON 超过 4 KiB 时，以 zstd（level 1）压缩并发送 `Content-Encoding: zstd`，解压后保持原 JSON 逐字节一致；原文超过 64 MiB 时保持 identity，避免触发 Sub2API 解压后的 64 MiB 限制。模型列表 GET、生图 JSON 与 multipart 不参与；压缩失败直接原文发送。上游以 415 或明确编码不支持的 400 拒绝时，同一账号原文重发一次，并按协议入口暂停压缩 30 分钟，不记为账号故障。`DSH_SUB2API_REQUEST_COMPRESSION=0` 可关闭。
- **音频总量**：Responses 用户消息中实际发送的内联音频序列化 data URL 合计预算为 192 MiB，为 JSON、文本、工具和图片留出余量；超出时从最旧的录音开始替换为省略说明，保留最新录音，不改写持久化历史。该线路不发送工具结果里的音频，它们也不计入此预算。单段录音仍受 50 MiB data URL 上限约束。另外按官方 64 MiB 24 kHz 单声道 PCM16 水合预算估算总时长（约 23.3 分钟），优先逐出最旧片段并保留最新一段；未知时长按单段 20 分钟保守计入。
- **按需读音频**：用户音频不再直接内联，只注入带 id 的 `<audio ...>` 标签；宿主会预取时长写入标签，模型通过 `audio_read` 直接按时间段取片段（单段最多 20 分钟），标签缺少时长时才需先 `metadata_only`。切片复制原编码以保留音质，工具结果中的音频在下一次请求注入。工具只在模型声明支持音频且协议为 Responses 时出现在请求工具表中。
- **音频恢复**：上游以 400/422 明确提示音频过长或合并超限时，按最旧优先最多逐出 3 次并重建请求；只剩最后一段时不丢弃，直接返回上游错误。
- **首段等待**：首个响应块使用独立的 360 秒等待窗口，首块到达后恢复 120 秒的流式空闲预算；该线路的传输响应头与响应体空闲超时都设为 420 秒，避免 undici 默认的 300 秒超时先变成 `TRANSPORT` 错误。
- **GPT 推理摘要**：主对话使用 Responses 且已启用推理时，Sub2API、MOSBRIDGE、OpenCode Go / Zen 和 Command Code 为已确认支持的 GPT 型号请求摘要。摘要可能计入输出费用；网关明确拒绝该参数时，保留推理档位并去掉摘要重试一次。只有用量或加密内容时不会显示思考文本。
- **精简思考示范**：设置页可对 Sub2API 模型手动开启；仅 Chat Completions 通道回放 `reasoning_content`，账号固定到 Responses、Anthropic Messages 或 Gemini 时不注入。默认仍只对 CodeArts 的 DeepSeek V4.1 Flash 开启；显式关闭思考时不注入，不限制思考档位。
- **GPT 服务端压缩**：Responses 在 GPT/Codex 模型上启用 remote compaction v2，检查点按 Key+部署作用域随 assistant 回放；压缩窗口遵循用户覆盖，触发用量以上一次服务端计数加本地估算增量计算，刚压缩的回答不写计数锚点。原生路径可用时跳过 DSH 的压力、模型切换、临期与手动本地摘要；上游拒绝检查点时删除该轮检查点、按完整 transcript 重试，并释放本地压缩（上下文溢出保留本地恢复）。
- **持续模式**：`gpt-6.3-astra` 的思考档位末尾提供「持续」；Chat 与 Responses 两条映射都会附加持续工作说明，并省略上游不支持的伪档位，用于第三方弱覆盖场景。
- **目录**：读取当前 Key 的 `/v1/models`，兼容 OpenAI、Anthropic、Gemini 三种 listing 形状；上游显式给出的上下文与输出能力优先，缺失时用常见模型的内置元数据补全（图片输入对全部模型开放，不采用 listing 的纯文本标记）（GPT-6.3 / GPT-6.2 / GPT-5.x、Claude、Gemini、DeepSeek、Kimi、GLM 等），未知模型仍用保守的 128K 上下文 / 8K 输出预算，并按账号持久化快照。GPT、DeepSeek 与 Gemini Helium 等已登记模型同时给出默认思考档；其中 Helium 登记为 1,048,576 上下文、65,536 输出、图片输入与 `minimal` 至 `xhigh` 五档，默认 `high`。设置页「增强功能 → 默认思考档位」可覆盖全局默认，模型不支持所选档位时回退自身默认值，未知模型不伪造档位。
- **生图**：`sub2api_generate_image` 使用当前账号的部署 URL 与 Key，支持 `/v1/images/generations`、`/v1/images/edits`、最多 5 张参考图、base64/公网 URL 结果与原生附件展示，受全局 `mediaTools`、线路启用与设置页“启用生图工具”三重条件控制，默认关闭。设置页可填写默认模型 ID，普通目录只作为候选，不按模型名猜测生图能力；异步与批量任务不在本次范围。
- **缓存**：稳定前缀、账号粘性与会话亲和；仅 OpenAI 模型在 Responses 与 OpenAI Chat 请求发送稳定的 `prompt_cache_key`，其他模型的 Chat 请求不发送会被 Sub2API 网关误当作缓存键的 `X-Session-Affinity`；Messages 发送 `metadata.user_id` 和 `X-Session-Affinity`。缓存读取、写入分开统计；客户端没有可确认的 TTL 或预热契约，因此不发送伪造字段。 卡片是当前进程内整条线路的累计数据，不是单次请求的命中率。
- **生成中断**：Responses 支持读取顶层与嵌套错误。网关断流或缺少错误详情的失败事件交由宿主按既有策略重试，默认最多 3 次；普通请求错误不会统一重试。
- **额度**：推理网关没有套餐用量接口，卡片明确说明，不画额度条或伪造百分比。
- **验证边界**：目录、模型级协议分流、四种协议 mapper、remote-v2 压缩、协议回退、账号池、生图工具、参考图编辑和设置卡有离线测试；尚未对真实 Sub2API 部署做线上探测，原生入口是否被某部署的转换层完整支持以实际部署为准。详见 [线路设计与证据](sub2api-line-plan.md)。

## 31. ChatGPT API：`chatgpt-api`

- **鉴权与端点**：账号池内每个账号独立保存 OpenAI API Key 与 Base URL；默认 `https://api.openai.com`，请求统一走 `/v1/responses`，只发送 Bearer 鉴权，不携带 ChatGPT 订阅的账号头、beta 头或 turn-state。凭据走 Windows DPAPI / macOS Keychain / Linux Secret Service，支持主备、轮询与粘性轮换；401/403 标记该账号失效，408/429/5xx 冷却后换号，400 不跨账号重试。
- **模型目录**：当前账号的 `GET /v1/models` 决定可用模型；已知 id 继承随包能力表，未知 GPT-5/6 id 使用共享 272K 窗口，其他未知 id 用保守默认值（128K 上下文、16K 输出），用户可在设置页覆盖上下文窗口。快照按 Key+端点指纹隔离，冷启动先读本地快照，网络刷新在后台进行；随包兜底表不被用户白名单过滤，显式空选仍表示全部关闭。
- **请求能力**：原生 Responses 请求体支持系统指令、函数工具、并行工具调用、`max_output_tokens`、推理强度（GPT-6.3 / 6.2 支持到 `max`）与摘要、`text.verbosity`、优先服务层 `service_tier=priority` 和 `include: ['reasoning.encrypted_content']`；图片以 data URL 内联，单次图片预算 **1.5 MB**，单图自身超限时先派生缩小版本再计算预算。
- **音频输入**：GPT-6.3 Astra 可从输入框接收 `.wav` / `.mp3` / `.m4a` / `.webm` / `.ogg` 录音。音频不再自动内联，模型先收到带 id 的 `<audio ...>` 标签，宿主会预取时长供模型直接选择片段（单段最多 20 分钟）；切片不转码，后续请求仍按现有规则进行无损请求压缩。其他模型不会注入该工具或音频读取提示。
- **视频理解**：本机装有 ffmpeg 时，对话里的视频以 `input_video_reference`（`execution: client`）引用，请求声明官方 `video_read` 工具；模型发出的 `video_metadata_call` / `video_read_call` 由插件的 `video_read` 在本机读取并以对应的 `*_output` 项回传，原始调用项连同 `compression` 原样回放。该路径只有离线测试，没有真实 API Key 验证。
- **持续模式**：GPT-6.3 Astra 的「持续」档会发送 `reasoning.experimental.persistent.deadline=24h`、`background: true` 与托管 `clock` 工具，同时省略 `reasoning.effort` 和 `max_output_tokens`；这是 beta 能力，可能明显增加 token 与费用，且后台模式会临时存储请求数据。SSE 连接断开时，用原账号凭据、同一 response ID 和最后一个非 keepalive 事件序号续流（单次调用最多重连 8 次），不会重新 POST 创建第二份后台任务；已创建任务后不会因传输错误切换到其它账号重做。用户取消、流超时、重连失败或消费端提前离开时会尽力调用对应后台响应取消端点，清理请求的 10 秒超时不会覆盖原始错误。
- **缓存对齐**：GPT-6.2+ 的可复用指令放在输入首条 `developer` 消息，避免顶层 `instructions` 按未缓存输入计费；GPT-5.6+ 使用 `prompt_cache_options.ttl`（30 分钟 / 12 小时），文档列出的旧模型可显式使用 `prompt_cache_retention: '24h'`；旧模型才发送 `prompt_cache_key`。同一 DSH 会话优先复用上次账号，映射持久化到本机 `storages/chatgpt-api-affinity.json`（只保存会话哈希与账号 id），只有该账号冷却或鉴权失败才换号。设置页可切换保留策略，并用 Responses `usage` 显示缓存读取、写入、可计量请求与读取命中率；没有缓存明细的请求显示为未计量，不伪造 0%。
- **请求压缩**：仅官方 `https://api.openai.com/v1/responses` 的大型 JSON POST 使用 zstd（`Content-Encoding: zstd`）并移除手工 `Content-Length`；原始体与压缩体均须不超过 128 MiB，原始大小不得超过压缩后的 100 倍，解压后逐字节一致。自定义 Base URL、小请求和其它接口保持原文。压缩失败直接原文，415 或明确编码拒绝时同账号原文重发一次并按端点暂停压缩 30 分钟；`DSH_CHATGPT_API_REQUEST_COMPRESSION=0` 可关闭。
- **服务端压缩**：默认开启。普通请求带 `context_management: [{ type: 'compaction', compact_threshold: 窗口的 90% }]`，窗口与告知 DSH 的值一致（用户覆盖优先，其次 GPT 共享默认和目录值）；响应中的加密 `compaction` 项随输出项保存并在下一轮历史最前回放，只回放本线路 provider 标记的项。DSH 的压力、模型切换、临期、手动和上下文溢出压缩会在本次摘要请求中把阈值降到允许立即压缩的下限，让服务端先压缩再生成所需摘要；模型不支持、设置关闭、端点此前拒绝或本次压缩失败时才回退本地摘要。端点以 400 明确拒绝该字段时，同一次调用内去掉字段重试并把拒绝结果记忆到进程结束。
- **不做**：额度/余额显示、输入框徽章、媒体生成工具、Chat Completions 自动回退、订阅端点。
- **路由**：`GET status`、`POST settings`、`POST accounts`、`POST test`、`POST catalog/refresh`；写操作全部执行 Origin + Host 同源校验。
- **验证边界**：离线测试覆盖请求体、压缩项回放、压缩拒绝降级、账号切换、目录 codec 与设置页；当前工作区没有真实 OpenAI API Key，未做外网生成调用，真实服务端压缩、优先服务层额度和各模型实际上限需实机确认。详见 [线路设计与证据](chatgpt-api-line-plan.md)。

## 32. 华为云 CodeArts（码道）：`codearts`

- **登录**：设置页发起 OAuth2 授权，PKCE verifier 与 DPoP P-256 私钥只留在宿主；回调由宿主本地回环服务接收，卡片只轮询流程状态。refresh token 与 DPoP 私钥绑定，两者一起加密存储。
- **请求**：聊天走 CodeArts 的 OpenAI 兼容端点，但必须用 STS 临时 AK/SK 做华为云 `SDK-HMAC-SHA256` 签名，并附 `x-auth-token`；`Chat-Id` / `Session-Id` 在签名后追加，用于上游会话计数与缓存亲和。
- **目录**：登录后读取账号的 `/v1/model/builtin`，并可合并 agent-center 与福利目录；条目按上游字段生成能力，缺失的窗口/输出预算只作保守兜底。目录持久化到本机快照，离线冷启动仍有模型可选；设置页支持模型勾选与上下文窗口覆盖。
- **思考**：默认对 `deepseek-v4.1-flash` 启用「精简思考示范」，显式关闭思考时不注入，且不限制思考档位；其他 CodeArts 模型可在设置中选中并回放同线路、同模型自身的历史思考。
- **额度**：读取 `/snap-manager/v1/statistics/plugin` 的积分指标；总量未知或为 0 时显示未知，不画 0% 进度条。额度读取失败不会阻断聊天。
- **账号池**：复用共享 `AccountPoolCore`，支持主账号、顺序/轮询/粘性、429 冷却、失效重登、删除和单账号额度。
- **验证边界**：登录/签名/聊天端点来自 `dsh-codearts` 1.4.18 与 CodeArts2API 的公开实现；本环境没有华为云账号，未做真实登录和聊天外网验收，详见 [线路设计与证据](codearts-line-plan.md)。OAuth 与模型网关来自客户端协议而非公开 API，上游变更时可能需要重新登录或等待线路适配。

## 33. Vercel Token Pass：`vercel-token-pass`

- **认证**：设置页保存一个 Vercel AI Gateway API Key，聊天发往 `https://ai-gateway.vercel.sh/v1/chat/completions`。支持普通 Key 与 Token Pass-scoped Key；普通 Key 在套餐额度耗尽或上游故障时可能改用 AI Gateway 余额扣费，需要严格限制在 Token Pass 时应使用 Token Pass-scoped Key。额度请在 Vercel 控制台查看。
- **目录**：公开 `/v1/models` 只保留官方 8 个精选 ID：Kimi K3、Kimi K3.1 Pro、GLM 5.3、GLM 5.3 Flash、DeepSeek V4.1 Flash、DeepSeek V4.1 Flash 1017、DeepSeek V4.1 Flash 1214 与 Amazon Ergo 1.0；实时目录、快照与随包表不会自动加入其它按量模型。无 Key 也可刷新，冷启动先读本地快照。
- **协议**：OpenAI Chat SSE，按目录发送 `reasoning.effort`，支持 `delta.reasoning`、工具增量与同模型 `reasoning_content` 回放；图片按目录声明内联，视频/PDF 尚未桥接。
- **缓存**：可选 Gateway 自动缓存标记，隐式缓存可能始终发生；发送散列会话亲和头，缓存读写分开统计，写入不算命中。实际上游 TTL 未公开，不作留存保证。
- **额度**：没有公开可用推理 Key 读取的 Token Pass 额度接口，卡片链接控制台且不画 0% 条。连接测试不证明实际由 Token Pass 结算；应检查 Observability 的最终提供方。
- **路由**：`GET status`、`PUT/POST/DELETE credentials`、`POST settings`、`POST connection`、`POST cache/reset`、`POST catalog/refresh`；写操作全部执行同源校验。
- **验证边界**：官方文档与公开目录已核对，协议、存储、UI 和身份测试均离线完成；未用真实 Token Pass Key 验证生成、扣费、额度窗口或缓存命中。详见 [线路设计与证据](vercel-token-pass-line-plan.md)。

## Composio Arena（`composio`，实验）

- **认证与调用**：使用 Composio Dashboard 的已登录会话（加密保存 `orgSlug` 与 `wos-session`），支持多账号池与 JSON 批量导入；可粘贴导出的 `/api/arena` 请求头、`wos-session`、旧会话 JSON，或账号数组 / `{accounts:[...]}`，仅提取保存 `wos-session` 与组织标识。组织 slug 兼容 `.`、`+` 等正常符号。号池对 401/403 标记账号失效、对 429 冷却并切换；5xx 不切换。换号后丢弃旧云端会话映射，以完整本地上下文和完整工具协议重建会话。以包含文本与可选图片文件部件的消息 POST `/api/arena`，解析 AI SDK UI SSE；同一账号的 DSH 会话自动续用已建立的云端会话，只发送新增消息及新增图片。客户端自定义的 `tools` 定义会被忽略，因此 DSH 工具通过受控文本协议桥接，而不是伪装成原生工具。项目 `ak_` Key 属于 Tool Router，不能访问这组 Dashboard Arena 模型。
- **单消息字节预算**：Dashboard 在单条 `message` 达到 256 KB 时返回 HTTP 413，因此线路在发送前按整个消息对象（含 JSON 转义、文本和图片部件）的实际 UTF-8 字节测量，并预留 8 KB 安全余量。超出时先省略最旧的图片和较早的会话，用明确文字替代被省略的位置；最新输入与完整的工具协议/提醒优先保留。系统背景仍放不下时保留开头与结尾并插入省略标记，只有必要控制内容本身装不下才以不可重试的本地错误拒绝，不把必被 413 拒绝的请求发往上游。
- **模型**：13 个当前页面可用模型：GPT-6.1 Sol、GPT-6.2 Sol、GPT-6.2 Astra、GPT-6.3 Astra、Claude Opus 5.5、Gemini 4 Argon/Carbon/Hydrogen/Neon、Muse Wonder、Kimi K3.1 Pro、DeepSeek V4 Pro、Gemma 4 31B；不暴露页面中已排除的 Claude Fable 5.2。各模型按自身支持列表提供 `none/minimal/low/medium/high/xhigh/max` 的适用子集。全部 13 个模型（包括 DeepSeek V4 Pro）统一声明并允许图片输入，由上游决定是否接受；线路只转发对话中的 PNG、JPEG、GIF 或 WebP 图片，不扩展 PDF、视频或图片输出；历史回放会省略思考块（思考由云端 `reasoningEffort` 执行，不回放旧思维链文本），非图片文件附件以 `[file]` 占位，因此作为顾问或从其他思考模型切换过来都能正常接收历史。
- **窗口与能力**：从 Vercel AI Gateway 公开模型目录核对 2026-12-21 的真实上下文与最大输出：GPT-6.1/6.2 Sol、6.2/6.3 Astra 为 1,050,000 / 128,000；Claude Opus 5.5 为 1,000,000 / 128,000；Gemini 4 Argon/Carbon/Hydrogen/Neon 为 1,000,000 / 1,000,000；Muse Wonder 为 1,048,576 / 1,048,576；Kimi K3.1 Pro 为 1,000,000 / 262,144；DeepSeek V4 Pro 为 1,048,600 / 1,048,600；Gemma 4 31B 为 256,000 / 131,072。输出上限极大时，DSH 默认请求预算采用不挤占输入的保守值（当前为 131,072），仍允许在预算内显式请求更高输出。上下文覆盖最小 4,416。图片由主机附件服务读取为请求版本并作为 AI SDK `file` 部件随文本发送，明文提示词只保留图片位置标记，不含 base64；每张图在本地位图估算中按 1,600 tokens 保守预留，不是上游视觉 token 的精确计量。usage 按 DSH 不重叠计数映射。
- **续聊与恢复**：主对话按 DSH `sessionId` 建立主机私有映射，保存远端会话 ID、模型、思考档位、已发送消息数与摘要、工具目录 Fingerprint 与首次完整协议是否已注入；助手/工具循环和后续用户轮次只发送尚未出现在云端的本地消息与新图片。重启后映射仍可复用；模型或思考档位改变、编辑/回滚导致前缀变化、云端会话失效（404）时自动新建远端会话并重发完整本地上下文与历史图片。非 404 失败保留映射供重试，避免把一次请求拆成多个云端会话。辅助请求不占用对话映射。
- **本地工具桥接**：模型可请求调用 DSH 提供的本地工具。插件发送完整工具名、说明与 JSON Schema，并只解析符合 `<dsh_local_tool_call>` 协议的文本为 DSH `tool-call` 块。回复中的未声明工具、畸形或不完整调用不会转发任何可执行块；适配器在同一远端会话内追加纠正提示，只列出本次允许的顶层工具名并要求重答，最多两次，仍无效才报错。原生服务端工具事件仍直接拒绝，被拒绝轮次的上游用量并入报告。完整协议只在一个云端会话首次提供本地工具时注入一次；后续目录变化只在该会话内发送新的工具目录，不重复整段协议。调用由 DSH 在本机按原有权限与审批流程执行，工具结果和失败状态进入下一轮文本。下游只能取得实际执行后回传的结果，不能直接访问文件系统或自行执行命令。
- **路由与存储**：`/composio/api` 提供 status、credentials、settings、connection、accounts；账号池使用主机加密存储，旧单 Key 槽位自动迁移并镜像当前主账号。会话与 Cookie 仅保存在主机，不能进入聊天或客户端配置；状态只返回 `orgSlug`、别名与冷却/失效信息。
- **路由与界面**：`/composio/api` 下的 status、credentials PUT/POST/DELETE、settings POST、connection POST、cache/reset no-op、accounts POST（设为主账号、删除、清冷却、恢复失效状态、切换调度策略）、accounts/import POST（单条或 JSON 批量导入），全部写操作同源校验。复用单 Key 设置存储、共享账号池与 API-key 卡片，Hub 使用官方 SVG 图标。完整证据、响应形状、错误分类、图标哈希与未验证边界见 [线路设计与证据](composio-line-plan.md)。
