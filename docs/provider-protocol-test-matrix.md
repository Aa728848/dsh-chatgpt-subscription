# Provider protocol test matrix

本表记录新线路接入时的协议与验收证据；既有线路保持原有记录，新增行只追加。

豆包工作本机浏览器导入与上下文证据口径（2026-12-29）：宿主只支持 Windows Chrome/Edge 的固定 `Default` 与 `Profile N`，候选 ID 由宿主生成，显式扫描后再确认；候选扫描只读取域名、Cookie 名称和有效期，不读取 Cookie 明文、完整密文或 DPAPI 密钥；确认后才读取完整行。只读 SQLite 仅筛 `doubao.com` 域、`path=/`、未过期或零过期会话 Cookie，支持明文与 v10/v11 AES-256-GCM；数据库 v24 及以上验证并移除 `SHA256(host_key)` 前缀，v20 App-Bound、未知前缀、锁定数据库和 DPAPI/密钥失败均明确拒绝，不绕过浏览器保护。离线测试 `test/providers/doubao-work/local-browser-cookies.test.ts` 使用临时 SQLite 与假 DPAPI 注入检查域/路径/过期筛选、确认重扫、v24 哈希、加密分支、拒绝原因与响应脱敏；`ui.test.tsx` 另验证仅按请求扫描、仅对可导入候选项显示确认、确认后自动请求官方菜单刷新，以及刷新失败时保留已导入账号。上述测试没有读取真实浏览器凭据、数据库或 Local State，也没有未执行的 live 通过记录。官方公开帮助不披露豆包工作菜单的上下文长度；当前 bundled 非自动行来自第三方公开项目的菜单观察，自动与未知行是本地保守预算。契约、合并、快照和界面已逐行保存并显示四类来源（官方实时菜单、已保存菜单、第三方菜单快照、本地保守预算），目录级 `live` 不再提升未出现在本次账号菜单中的基线行。

MOSBRIDGE Chat 流式空值回归（2026-12-27）：用固定离线 SSE 帧复现正文增量携带空 `tool_calls` 数组，以及工具调用后续增量携带空名称与空 ID 的网关形态。验证空工具列表不再关闭正在输出的正文块，工具名和调用 ID 保持已经收到的非空值，参数拼接完成后正常生成工具调用；不依赖真实 Key。

WorkBuddy 国际服 K3.2 Flash 目录（2026-12-25）：用两个已登录国际服账号只读请求 `/v3/config`。沿用 CLI 身份的旧请求返回 28 条原始模型（解析后 26 条），不含任何 K3.2 行；仅把请求身份换成完整 WorkBuddy 桌面客户端头后，其中一个账号返回 42 条原始模型（解析后 40 条），国际服明确列出 `kimi-k3.2-flash` 与 `kimi-k3.2-flash-paid`（同为 Kimi-K3.2-Flash）：`defaultLength=300000`、`maxAllowedSize=1000000`、最大输出 128000、支持图片、五档 `low/medium/high/xhigh/max`、默认 `high`、不可关闭思考；倍率分别为 `x0.00` 与 `x0.10`。国区桌面身份返回 60 条原始模型（解析后 49 条），其中只有 `kimi-k3.2-flash`，倍率 `x0.10`，窗口和思考档位相同。目录请求现使用桌面身份，与用户可选的对话身份解耦，其他控制面沿用原身份。离线兜底同步基础行（两区、默认 300K／最高 1M、CN 0.10／国际 0.00）与付费行（国际区、0.10），并登记能力分档 `standard`、`kimi-k32-flash` 画像映射及字段级事实；其他随实时目录新出现的型号仍走动态目录与保守通用路径，未把未实测行为写入专用名单。未发送真实推理请求，不验证实际推理、计费或限流。

Hy4.1 flash 多线路同步（2026-12-24）：混元官方更新日志与 Hugging Face 模型卡确认 Hy4.1 flash 为 1M（1,048,576）上下文、混合稀疏注意力 + 滑动窗口（1:3）的开源权重模型，并点名 WorkBuddy、腾讯云 TokenHub、OpenRouter、OpenCode 等接入方。登录态读取 WorkBuddy 国区 `/v3/config`，其中一个已滚动到的账号返回两条新行 `hy4.1-flash`（`x0.00 credits`，限免档）与 `hy4.1-flash-paid`（`x0.03 credits`）：默认上下文 `defaultLength=300000`、最大 `maxAllowedSize=1000000`、最大输入 960K、输出 64K、图片输入、仅 `high` 思考档且不可关闭；同时旧 `hy4flash` 对仍在同账号目录中，国际区目录未列出，因此离线兜底只加两条中国区记录并保留旧行。公开 `GET https://opencode.ai/inference/go/v1/models` 返回 `hy4-flash` 的名称变为 `Hy4.1 flash`（1,048,576／65,536、`none/high`、图文），公开 Zen 目录返回 `hy4-flash-free` 的名称变为 `Hy4.1 flash Free`（1,048,576／65,536、原始档位 `none/high`、适配器仅展示 `high`、零价格）；两者仍带旧 `canonical_id=tencent/hy4-flash`，Go 无需静态目录而 Zen 补齐冷启动兜底。公开 `GET https://api.commandcode.ai/provider/v1/models` 当日返回 119 条并新增 `tencent/hy4.1-flash`（`Tencent Hy4.1 Flash`、`context_length=1024000`、仅声明 Chat Completions），旧 `tencent/hy4-flash`／`tencent/hy4` 仍在，故在 Command Code 的 live-only 覆盖层补丁中记录目录事实，并以官方模型卡补图文输入、默认且唯一正向 `high` 档与开源权重；实时目录未声明输出上限，`maxTokens` 保持 `null`，离线兜底随之呈现该行。同步了精确 ID、线路作用域旧 ID 覆盖、轻量能力档位、新 `hunyuan-hy41-flash` 画像（`swa-deep`、通用护栏、无定制纪律段）与 WorkBuddy、OpenCode Go、OpenCode Zen、Command Code 的字段级事实。核对腾讯 TokenHub 个人版套餐文档、企业版文档及混元调用指南时仍只列旧 `hy4-flash`／`hy4`，公告中的 API 上线不等于 Token Plan 已提供，故不改 TokenHub 静态套餐目录；公告提及的 OpenRouter `tencent/hy4.1-flash` 在本插件没有独立线路，OpenDesign 当日公开价目仍只列旧 `hy4-flash`，MOSBRIDGE 当日报价未命中混元条目，两者均未出现新模型，不扩表。以上均为公开目录或账号目录只读核对与离线测试，未发送真实推理请求，不验证计费、限流或思考回放。

Kimi K3.2 Flash 多线路扩展（2026-12-23）：公开 `GET https://opencode.ai/inference/go/v1/models` 与仓库保存的当日实时解析快照确认 `kimi-k3.2-flash`（1,048,576 上下文与输出上限、低／高／最高三档、默认高档、文本／图片／视频）；Qoder 全球区登录态目录同日把 `kmodel` 指向 `Kimi-K3.2-Flash`（`kmodel_latest` 仍为 K3.1 Pro，旧 K2.8 Preview 行被替换），返回五档思考、不可关闭、0.1× 倍率，随包全球区兜底按 500K 工作窗口呈现；WorkBuddy 国区实时 `/v3/config` 行确认 `kimi-k3.2-flash`（1M／128K、五档、默认高档不可关闭、0.10 倍率），离线兜底仅加国区行；MOSBRIDGE `/api/pricing` 新增该模型且使用中的目录出现带价格后缀的 `kimi-k3.2-flash (0.12x)`，元数据从通用 256K／低中高修正为 1,048,576 上下文、32,768 保守输出预算、图文与低／高／最高档。同步了四条线路的精确能力分档、家族画像映射与字段级事实记录；离线测试覆盖实时目录解析、兜底表区域隔离、价格后缀下能力读取、画像正向命中及未知后缀／未新增线路不泄漏。未向这些线路发送真实推理请求，不验证实际计费、限流或视频桥接。

今日上新模型的第三方线路适配（2026-12-22）：核对 OpenDesign 公开价格目录（61 条，新增 `kimi-k3.2-flash`、`claude-opus-5.6`、`claude-sonnet-5.6`）、OpenCode Zen 公开实时目录（`claude-opus-5-6`／`claude-sonnet-5-6` 仅 Messages、1M/128K、五档）以及 GitHub Copilot 官方公告与 models.dev 行（同两款可用、五档 effort）。离线测试覆盖：OpenDesign 57 条随包目录的单价／窗口／模态／档位、K3.2 未公布最大输出不臆测、`opendesign/kimi-k3.2-flash` 专用运行画像正向命中与仅短名／后缀／跨线路不继承；Copilot 两款精确 ID 强制声明、省略声明时五档、显式不支持清空、其他模型维持三档、快照保留 `xhigh`/`max` 并丢弃未知标签、设置解析与请求体透传两档新强度；OpenCode Zen 冷启动与实时 fixture 五档解析、快照往返、未选档位发送自适应思考且省略 `output_config.effort`（保留服务端 medium）、显式 `xhigh`/`max` 透传且不发送 temperature。同日核对的 Command Code 已适配、Vercel Token Pass 仍为精选清单、Cline Pass 推荐列表与 OpenCode Go 尚无新增、MOSBRIDGE 公开定价未上架，故未扩表。未用真实账号向上述第三方线路发送推理请求，不验证真实计费与限流。

MOSBRIDGE 工具结果图片（2026-12-22）：离线验证 Responses、Chat、Anthropic 三种协议的 mapper 与实际出站 JSON（模拟 fetch 与附件存储）：工具结果内嵌套的图片块在模型声明图片输入时转为真实图片载荷，纯文本模型不发送图片且保留文字标签，附件不可读或非支持格式降级为明确文字提示；覆盖多图聚合、并行工具调用顺序、未知调用说明暂存不打断工具消息段、压缩边界裁剪旧图、末尾批次刷新及深层/循环嵌套有界终止，并附固定种子 PBT 验证顺序与图片归属守恒。Anthropic 分支为离线协议契约验证，未用真实 MOSBRIDGE Key 单独线上复现。

Claude Opus 5.6 / Sonnet 5.6 与当轮提醒（2026-12-22）：核对 Anthropic 官方模型总览、两款模型 overview / what’s-new / migration-guide、preserved-thinking、mid-conversation-system-messages、fast-mode 页面、Claude Code 2.1.354 changelog、Artificial Analysis 评测文章以及 Command Code 公开 `/provider/v1/models`、Vercel AI Gateway `/v1/models` 在线响应。离线覆盖：`claude`（20 行表与 pi-ai 1.11.0 的 18 条参考快照保真锁：5.6 两行已从 `LOCALLY_CURATED_MODEL_IDS` 转为快照转录，`REFERENCE_ENTRY_COUNT` 为 18；`fable-5-2`/`opus-5-5`/`haiku-5-5` 保留 `SNAPSHOT_AGREES_BUT_CURATED_WINS` 声明的 `thinkingMode` 分歧，`claude-sonnet-4-5` 及日期别名行保留非快照策展）与 `claude-api` 的 5.6 目录行、`[1m]` 继承与 `fast` 等后缀负向隔离。`claude` 5.6 转录为 `mid-convo`（adaptive + `block_binding: drop_block` + `output_config.effort`，未选档位或 `none` 时发送 `high`），`claude-api` 5.6 仍为 `adaptive`（未选档位省略 `output_config` 保留服务端 medium 默认）；两者共同覆盖五档 effort 透传、`none` 不产生 `disabled`、禁 temperature 与禁第一方 speed、前缀绑定与对应 beta 头、mid-conversation system 列表。流式覆盖 `schema_enforcement_failed` 在闭合与未闭合（无 `content_block_stop`、部分 JSON）工具块旁均映射为 `PROVIDER_ERROR` 且不输出可回放残缺工具（同步覆盖 RelayOne 与 Command Code 的 Anthropic 流与 `model_context_window_exceeded`），空 `thinking_delta` 心跳不产伪 `reasoning-delta` 且正常收束（字节级看门狗脉冲由 `readStreamLines` 保证）。`clear_at` 单轮提醒在两条第一方线路同步覆盖 6 个独立提醒来源与工具参数纠错 summary 前缀，验证跨轮条目字节不变、不带 `cache_control`、尾部 `clear_at` 下保留前一 user 断点、非法槽位/不支持模型/上游拒绝折叠时不转 system，以及持久约束来源不误清；Haiku 仅在体含 `clear_at` 时补 beta 头。能力三档 5.6 精确 ID 与点号变体为 `frontier` 且 `-fast`/`:free`/未知点版本返回 `undefined`，闭源模型不进 `open-models` 画像。Command Code live-only 覆盖表及默认选择迁移回滚长度精确匹配。以上均为离线契约测试与公开元数据核对，未用真实账号向 5.6 发送推理请求，不验证实际订阅版本地板或计费。

AWS Quick 虚拟 outpost 与额度调度（2026-12-20）：离线模拟 QBS `putOutpost`／`unregisterOutpost` 请求、租户主机校验、`mcp__client_tools` 能力与 `preload_skills`、工具别名解析和外部账号承载工具，并验证并行调用、同连接回传、去重及归属拒绝。账号池验证 `profile/usage` 数值归一化、额度耗尽冷却到重置、百分比展示与额度接口失败不影响健康线路。未用真实账号验证虚拟设备注册、预加载事件、工具执行或额度接口兼容性。

AWS Quick 原生工具并行步（2026-12-20）：离线模拟 `tool_start`／`tool_arguments` 公告、`turn_usage` 生成结束与多个 `tool_call`，验证 DSH 只收到一次 `tool-calls` 结束、重复调用 ID 被忽略、多个结果按 ID 回传到原连接，以及声明其他 `outpost_id` 的调用被拒绝。账号池离线验证 HTTP 429 与 `RATE_LIMIT` 冷却，普通 400 不冷却。以上为聊天事件级模拟，未验证真实 Quick 账号的并行工具执行、实际限流返回形态或上游版本兼容性。

Codex 订阅：离线验证未设置偏好时自动请求推理摘要，保留已保存的跟随服务商、关闭、简洁与详细选项；标准 Responses 与 Lite 分别校验请求字段。

GPT-6.3 Astra「持续」模式：离线覆盖 Codex 订阅和 ChatGPT API 的请求映射，以及 Command Code、Sub2API（Chat / Responses）的目录与旧会话隔离；不代表在线长任务验证。

Codex / MOSBRIDGE / Sub2API 远程压缩：合成截图覆盖编码体积、清晰度、工具输出和文本阈值，并验证用户窗口覆盖、服务端计数锚点、锚点缺失回退及新压缩回答不写锚点。ChatGPT API 验证告知 DSH 的窗口与服务端压缩阈值一致。Kimi Code：模拟端点比对主请求与压缩的账号、缓存键、工具和消息前缀，验证辅助用量隔离；虚拟时钟验证普通空闲续热及失效取消。离线结果不代表服务端实际命中率。

本地压缩模型选择：离线覆盖 26 条本地线路的独立改派，5 条服务端压缩线路不显示入口且不接受来源配置；验证 Kimi 旧设置、并发保存、单线路清除、互选防循环及失败回退。

Claude API 服务端摘要：离线验证将末尾的动态预算和交接清单传入服务端摘要指令，保持对话、系统与工具前缀不变，不验证线上费用和实际摘要质量。请求压缩：离线验证官方 Anthropic 端点签名后 gzip、自定义网关 zstd，解压逐字节一致，仅压缩大请求 Messages POST，环境开关、压缩失败原文直传、415/明确编码拒绝同账号原文重发及按端点冷却，并覆盖压缩后的上下文预算恢复重新签名压缩；不验证真实上行带宽与首字延迟。

Sub2API 请求压缩：离线覆盖 Chat、Messages、Responses、Gemini 四种模型入口的大 JSON zstd 压缩与逐字节还原，目录 GET、生图 JSON 和 multipart 保持原文，验证原文超过 64 MiB 保持 identity、压缩失败兜底、415 同账号原文重发且不记账号故障、按协议入口冷却，以及压缩后的上下文预算恢复与推理摘要重试；不验证真实 Sub2API 部署的上行带宽和首字延迟。Sub2API 音频预算：离线验证 Responses 用户消息实际发送的内联音频 data URL 合计上限为 192 MiB，低于网关默认 256 MiB 的整包上限；超出时从最旧录音开始替换为省略说明并保留最新录音，持久化输入不变；工具结果中不会上线的音频不计入预算，并验证 64 层 tool-result 嵌套的遍历与替换有界。另验证单段 audio_read 上限为 20 分钟、64 MiB 24 kHz 单声道 PCM16 水合预算按最旧逐出并保留最新一段，以及上游音频过长时最多逐出 3 次并重建请求；不覆盖真实网关对所有音频形状的长度判定。Sub2API 首段等待：离线验证首段预算 360 秒高于共享 120 秒空闲预算、传输响应头与响应体空闲超时均为 420 秒且高于首段预算，并验证首个响应块可在共享空闲预算之后、首段预算之前到达。音频按需读取：离线验证用户音频准入只注入标签、不注入音频块，宿主预取时长后标签可不再要求 `metadata_only`，按 id 解析附件，`audio_read` 时间范围校验，工具结果音频移动到后续用户消息，以及 `audio_read` 只对声明音频支持的模型出现在请求工具表中。

Claude 订阅请求压缩：官方端点只接受 gzip（社区实测 zstd 会被 400 拒绝），离线验证大型签名 Messages POST 经 gzip 传输、预算恢复后重新签名并重新压缩、压缩拒绝同账号原文重发与冷却；不验证真实订阅上行带宽和首字延迟。

OpenAI API 与 Codex 请求压缩：离线验证仅官方 Responses POST 使用 zstd、还原逐字节一致、OpenAI 公布的 128 MiB 与 100 倍压缩比边界、环境开关、压缩失败与编码拒绝回退，以及 ChatGPT API 服务端压缩重试和 Codex HTTP 模型调用仍携带压缩；不验证真实 OpenAI API Key 或流式首字延迟。

OpenCode Go/Zen 请求压缩：离线验证官方 Go 四个模型入口与 Zen 三个模型入口的大型 JSON POST 使用 gzip、还原逐字节一致，目录 GET、小请求、其它主机与路径保持原文，覆盖环境开关、压缩失败和 415 回退；不验证真实托管端点上行带宽。

其余线路未找到请求体压缩支持证据，保持原文上传；不能据此断言上游永远不会支持。Ollama 源码只在 OpenAI/Anthropic 兼容入口解压 zstd，本插件的本地原生 `/api/chat` 和云直连不在该中间件覆盖范围，因此未启用。

DeepSeek V4.1 Flash 1214：OpenCode Zen、WorkBuddy、Qoder 和 Command Code 的离线请求覆盖声明工具但未调用、并行调用逆序返回、连续调用、普通轮次、压缩后保留区和跨模型/跨线路拒绝回放。MiniMax Code 单独验证同模型轮换账号时保留合规签名块、换模型不复用签名；不把任一网关的行为推广到其他线路。

跨线路离线回归覆盖同一网关切换模型与切回、精确型号和未登记后缀、模型专属压缩阈值、图片报价错位回退、并行读取中的部分失败和桌面摘要。模型分档与缓存测试不代表实测上游服务时长或任务质量。

GPT 系列图片预算：Codex、ChatGPT API、Command Code、WorkBuddy、OpenDesign 与 Cline Pass 覆盖单图尺寸或字节超限先缩放、缩放失败退回原占位、多图最旧优先省略，以及工具返回图片路径；不访问真实附件上游。

Codex WebSocket 传输：本地最小 WebSocket 服务端覆盖首次完整发送、续接只发新增条目、历史或请求字段变化时完整发送、续接失效时换新连接完整重发、连接满 50 分钟在两次请求之间换新连接、60 分钟上限错误（响应开始前换新连接完整重发，开始后退役连接并按 `TRANSPORT` 重试，均不回退 HTTP）、响应前错误转为 HTTP 状态、响应开始前断开改走 HTTP 并冷却、连续握手失败停用、握手声明的消息上限、读取中途停止关闭连接、同一对话并发请求走 HTTP；客户端层验证主回合续接、辅助请求走 HTTP、无法连接时回退 HTTP、被上限打断的回答报 `TRANSPORT` 且重试走新连接；图片预算只计实际发送的条目，完整发送与 HTTP 请求体逐项一致。2026-12-15 经 clash 实测：增量请求只发新问题仍能识别首轮图片（2701 输入 token 中 2673 命中缓存），新连接上的 `previous_response_id` 返回 400，8 MiB 单帧消息正常完成。

Kimi 高速亲和：离线验证成功流测速、降速后改选、新会话绑定与跨月重启恢复、账号和区域隔离、热关闭和压缩复用。测试不访问上游，不验证实际速度。

Kimi Code 订阅信息（2026-12-24）：对照[模型配置](https://www.kimi.com/code/docs/kimi-code/models.html)和[会员权益](https://www.kimi.com/code/docs/kimi-code/membership.html)，离线验证精确 ID 的下线提醒不改变模型可选性、Flash 定性额度不生成数值倍率或传给未知后缀、K3.1 Pro 两档标注估算、按量 API 输出值不写入订阅事实。额度解析同时覆盖仅返回 5 小时和会员月度窗口的响应及带周窗口的旧响应。未用真实账号验证消费与下线时间。

Kimi K3.2 Flash（2026-12-22）：官方模型配置页、更新日志、发布博客（含基准大图与已知局限）与本机实时 `GET /v1/models` 快照核对 `k3.2-flash`（1M 上下文、图片/视频输入、`low/high/max` 默认 `high`、不可关闭思考、消息级动态工具）；官方基准图中 DS V4.1 Flash 1214 列与 DeepSeek 官方 HF README 交叉一致，能力档位与运行画像对标 1214（`standard`，思考档位不改）。离线测试覆盖静态回退与实时目录两条路径的模型解析、`max` 上送不被画像改写、关闭思考提升为 `low`、OpenAI 视频块与 Anthropic 省略、24 MiB 请求体上限、压缩预置保留量、25 分钟缓存策略继承、跨线路/同名异线/后缀隔离，以及画像尾部纪律段逐字节恒定、无进展分级软提醒触发与计数不复位（插件 notice 不计作真实用户输入）、纯软提醒模式下 120K 字符 Max 推理流完整通过且 `cancel`/`steer` 零调用、热关闭与 `minimal` 总门控。测试未向真实上游发送 K3.2 Flash 推理请求，不验证实际推理速度、额度消耗或缓存命中率。

Responses：离线覆盖 Sub2API、MOSBRIDGE、OpenCode Go / Zen、Command Code 的 GPT 摘要请求与共享降级逻辑；校验增量与终态摘要去重、首段顺序、命名空间前缀、计费信息和工具调用未完成时的中断。模拟上游读取失败、底层连接断开与完成后断开，验证可重试分类不覆盖取消、鉴权和上下文错误。未实测网关延迟或命中率。

| Provider | 认证 | 目录 | 协议与流式 | 推理 / 工具 / 额度与关键机制 | 离线验证与实测边界 |
| --- | --- | --- | --- | --- | --- |
| `opencode-go` | Console API Key，Host 加密 | 官方 live catalog + 账号隔离快照 | OpenAI Chat / Responses / Anthropic Messages / Gemini 四协议 SSE | `reasoning_content` / `reasoning` 按目录档位；流式工具调用与 tool result 续轮；图片按目录声明内联（12 MiB 预算）；rolling / weekly / monthly 额度；稳定 `x-opencode-session` | 26 项专项离线测试；实测 `glm-5.3` 与 `deepseek-v4.1-flash-1017` 文本、工具、续轮、三窗额度、cost=0 |
| `copilot` | GitHub 设备码 OAuth，Host 加密池 | 官方 live catalog + 落盘快照 + 随包兜底 | OpenAI Chat SSE，文本、工具与图片 | 设备码轮询状态机、会话令牌重换、目录 codec、胶囊评级方向 | 离线覆盖上述协议与状态机 |
| `volcengine-ark` | 套餐 Key + 可选 AccessKey（签名仅本机） | 随包套餐目录（两套端点） | OpenAI Chat SSE | 两套餐端点、窗口解析、AccessKey 缺省时的占位 | 离线覆盖两套端点与窗口解析 |
| `qianfan-token-plan` | 套餐 Key（个人版/团队版） | 随包 14 模型静态表 | OpenAI Chat SSE | 双部署端点、无额度接口的显式态、codec 往返 | 离线覆盖双部署与 codec 往返 |
| `longcat` | 单一 API Key | 实时 listing + 快照 + 随包兜底 | OpenAI Chat SSE | 快照冷启动、缓存命中率分母为 0 的占位 | 离线覆盖快照冷启动与命中率占位 |
| `xiaomi-mimo` | Token Plan Key | 随包区域表 | OpenAI Chat SSE | 三区域端点、无思考字段的逐字段断言 | 离线覆盖三区域与无思考字段断言 |
| `tencent-tokenhub` | 套餐 Key + 可选 SecretId/SecretKey | 随包双站表 | OpenAI Chat SSE | TC3 签名结构、企业版窗口解析、个人版无接口态 | 离线覆盖签名结构与双态展示 |
| `alibaba-token-plan` | 套餐 Key + 可选 AccessKey | 随包三部署静态目录：24 个当前模型 + 旧预览别名 | OpenAI Chat SSE | ACS3 签名结构、console token 缓存、Qwen Cloud 无接口态；逐模型思考档位、混合模型显式关闭、常开模型不提供关闭、旧选择迁移 | 离线覆盖签名结构、三部署表、目录资格／模态／档位、请求体映射与迁移；未用真实套餐 Key 逐模型实测 |
| `opencode-zen` | 可无凭据 | 实时公开 listing + 快照 | Chat/Responses/Messages 三形状 SSE | 形状选择、被拒回退、回放守卫、用量口径 | 离线覆盖三形状路由与回退 |
| `grok` | Grok Build 设备码 / API Key | 实时 listing + 快照 + 随包兜底 | Responses / OpenAI Chat SSE；Imagine Images/Videos | 设备码凭据解析、两种 `cached_tokens`、订阅头与 `conv-id`、Responses 工具项映射、gRPC-web 额度、Imagine 工具注册、账户池迁移 | 离线覆盖凭据、映射、额度与账户池迁移；未做真实订阅账号实测 |
| `sub2api` | 自托管 Base URL + API Key，Host 加密池 | 实时 `/v1/models` 多形状解析 + 账号隔离快照；常见模型元数据补全；模型条目带协议 | Responses / Anthropic Messages / Gemini / Chat SSE；Images 生图与编辑；默认按模型分流，remote-v2 加密压缩 | 默认思考档、缓存读写分计、稳定前缀、账号粘性、401/429 换号、压缩检查点作用域 | 目录三形状、模型级协议分流与旧账号迁移、四协议 mapper、remote-v2 压缩、回退、账号池、生图/编辑/附件与设置卡；未做真实部署调用 |
| `chatgpt-api` | OpenAI API Key + 独立 Base URL，Host 加密池 | 实时 `/v1/models` + 凭据/端点隔离快照 + 随包兜底 | Responses SSE，加密推理与压缩项回放 | GPT-6.3 / 6.2+ developer 前缀、5.6+ cache TTL、旧模型 24h retention、会话账号粘性（跨重启）、缓存命中率卡片、reasoning summary / verbosity / priority；`context_management` 压缩及 400 降级 | 目录 codec、请求映射、缓存字段分代、压缩回放、压缩拒绝重试、账号粘性/切换、设置页；未做真实 Key 外网调用 |
| `codearts` | 华为云 OAuth2（PKCE + DPoP）→ 临时 STS AK/SK，Host 加密多账号池 | 实时 `/v1/model/builtin` + agent/福利合并 + 落盘快照 + 随包保守参数表 | OpenAI Chat SSE，含 `reasoning_content`、工具增量与旧版累计帧 | `SDK-HMAC-SHA256` 签名结构、DPoP proof、token 解析与续期、积分未知态、stable chat id、账户池 | 协议/存储/目录/映射/适配器 31 项离线测试；未做真实华为云登录与聊天调用 |
| `workbuddy-subscription`（网关对齐增量） | 沿用既有登录与号池 | 沿用 `/v3/config` | OpenAI Chat SSE（gzip）/ OpenAI Responses / Anthropic Messages / Gemini Generate Content | 6020/6021 不冷却不换号、402/14018 冷却到 UTC+8 04:00、11158 账号+模型冷却持久化、11140 不换号；`usage.credit` / `usage.quota` 护栏；按账号 `prompt_cache_key` 与点名拒绝一次降级；空 text 段补位；`<think:…>` 流式剥离；默认关闭的自动领取、每日活跃上报、国际区网页活跃与订阅工具；账号模型规则与今日到期软偏好；成长任务回读确认 | 离线覆盖分流、持久化往返、缓存键与降级、末帧解析、分块无关属性测试、自动领取与工具请求形态、活动事件与网页会话收尾、UI 折叠开关；规则拒绝优先/全阻断、UTC+8 到期候选、国际区优先、任务并发防旧写与领奖未确认；以上端点与版本号均未用真实账号实测 |
| `antigravity-acp` | 官方 CLI，优先 `auth/status` | `session/options` / 临时 `session/new` + 快照 | ACP v1 stdio JSON-RPC | 标准/厂商系统提示、按能力启用图片与 MCP、原生子代理 | 离线覆盖会话桥身份、线路代理、慢调用回执、图片交接、顾问选图与任务取消、版本协商、启动中止、作用域隔离、跨进程恢复、双通道工具权限与续接、旧工具偏好一次性迁移与写入失败回退、缺名通知去重及脱敏、Auto 选项和旧版模式协商与降级、超时重接、拒绝与未知终态、文本 400、文本额度耗尽识别（含恢复倒计时、保留指针续接与不污染压缩摘要）、有损重放后的会话复用、分叉指针接管与并发唯一归属、并发落盘、历史预算和压缩；未实测账号、Auto 可用环境、服务端检查点阈值或历史保留策略 |

| `qianwen-token-plan`（媒体增量） | 单一 Token Plan API Key，Host 加密 | 既有 23 个聊天模型不变，媒体模型独立于聊天目录 | Chat SSE 不变；新增原生同步生图与异步视频提交/查询 | `qwen_generate_image` / `qwen_generate_video`；附件与工作区保存、参考素材约束、失败不重提、本地超时、密钥脱敏、生图开关与全局门禁 | 离线 mock 覆盖请求形态、下载、持久化、设置页默认媒体模型选择与注册矩阵；未使用真实套餐 Key 实测媒体生成 |

| `vercel-token-pass` | 单一 AI Gateway Key，Host 加密 | 公开 `/v1/models` 仅收 8 个精选 ID + 快照 + 随包表 | OpenAI Chat SSE；`delta.reasoning`、工具与同模型回放 | `reasoning.effort`、自动缓存标记、散列会话亲和、缓存读写分计；401/403/429 分态；无额度接口与非精选计费拒绝 | 目录 codec、请求/流式/存储/路由/UI/身份离线覆盖；公开目录已在线读取，未用真实 Key 验证生成、扣费、窗口或缓存命中 |

边界：未断言缓存命中、Go Teams 套餐名或 `dispatch` 行为基准；Global 地区权限由用户在工作区设置。


| `composio` | Dashboard 登录会话（`orgSlug` + `wos-session`），Host 加密多账号池；接受旧 JSON、裸 Cookie、完整导出请求头与 JSON 批量导入，组织 slug 兼容 `.`、`+` | Dashboard Arena 13 个模型、各模型推理档位与图片输入声明；本地预算仅估算 | `/api/arena` 文本与 AI SDK `file` 图片部件 → AI SDK UI SSE → 文本/usage/finish 合成；不映射上游工具事件 | 12 个视觉模型支持 PNG/JPEG/GIF/WebP 输入，DeepSeek V4 Pro 纯文本；仅文本输出；本地位图含每图 1,600 tokens 保守预留，最小上下文 4,416；不广告 defaultMaxTokens；不声称原生 DSH 工具或缓存指标 | 离线覆盖图片解析/编号/续聊/重建/错误、单协议会话复用、未声明工具同会话有界自纠与用量合并、重试映射、SSE、脱敏、预算与语言包；单消息预算按实际序列化 UTF-8 字节覆盖中文、emoji、JSON 转义、精确 262,144 字节传输边界、系统/旧历史/旧图片逐级省略与顾问大投影，必要工具目录超限在本地拒绝且不调用上游；另覆盖请求头导入、点号/加号 slug、旧凭据迁移、401/429 切换与 5xx 不切换、换号后完整上下文重建；真实会话验证 GPT-6.1 Sol 的 `file` 请求及 Gemma 4 31B 经完整适配器均能读回合成标注图片，并保留既有 GPT-6.1 Sol、Claude Opus 5.5、Gemma 4 31B 文本探测 |
| `doubao-work` | 原始网页 Cookie（手动导入/替换，或 Windows Chrome/Edge 显式候选扫描后确认导入；Host 加密多账号池，最多 200 个；无登录或自动续期） | 账号 `POST /alice/slot/action_bar_v3/brief_list` 的已证实菜单响应 + 已保存菜单 + bundled 9 项与 7 个精确可选型号（第三方基线，非官方）；契约、合并、快照与界面逐行区分官方实时菜单、已保存菜单、第三方菜单快照、本地保守预算，未知 ID 用 128K 本地预算且不继承能力，目录级 `live` 不覆盖未出现的基线行 | 网页 `POST /chat/completion` SSE；单回答内只跟随 `fetch_type=2` 的续流；每轮重新压平完整历史并创建新远端会话，不持久化 `conversation_id`；文本桥接工具，无原生 function calling；图片仅内部 opt-in：prepare→Apply→TOS→Commit 后附 `10052` 块；动态上传主机要求全部解析地址严格公网并固定连接，生产默认关闭 | 官方未披露上下文；256K 默认、300K 与显式 1M profile 仅是第三方快照或实时菜单观察；仅超过 300,000 才发送 1m，本地 32,768 输出预留且不发送 `max_tokens`；生产默认图片关闭且不广告（内部 opt-in 协议仅离线验证），历史思考回放、自定义 gzip/zstd、提示缓存指标均关闭或不声明；图片阶段只有 prepare/Apply 的 AUTH/RATE_LIMIT 可换号，TOS/Commit 的传输、响应、顶层业务错误或 `ResponseMetadata.Error` 不确定时统一为不可重试错误；聊天首个响应流前对认证失败/429 至多换号一次，整个请求至多一次，429 错误体毫秒值优先、`Retry-After` 头兜底，缺失用 60 秒，聊天与图片的显式 0 都用共享下限 10 秒；替换 Cookie 后旧租约不污染新状态；额度合并多 section，设置页显示当前账号缓存并支持刷新；自动签到默认关闭，缺完整查询不报 inactive | 12 个豆包专项离线测试文件覆盖 Cookie/号池/适配器、本机 Chrome/Edge 候选与确认导入（临时 SQLite、假 DPAPI、v24 域名哈希）、请求与传输、SSE 分块与仅思考、目录/快照/1M、额度/签到、UI 与三语文案，以及图片上传、请求、适配器与随机探针；图片测试覆盖空 DNS、严格公网、固定解析与 DNS rebinding、认证限流映射、显式 0、Commit 业务错误、TOS/Commit 不确定边界、错误脱敏和探针门槛；专项与共享模型测试应全部通过，并运行 `npm run check:models` 通过。证据来自公开实现与一条官方工作模式说明，不是官方稳定 API；未读取真实 Chrome/Edge 凭据、数据库或 Local State，也未用真实 Cookie 验证线上聊天、续流、额度、`brief_list` 菜单或签到，也未执行随机四象限探针的 `--live` 或复测 1M、240,000 字符保险线或流式事件组合 |
