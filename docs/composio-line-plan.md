# Composio Arena 实验线路：设计与当前证据

## 定位

`composio` 是实验性多模型桥接线路，支持文本、逐模型声明的图片输入及受控的本地工具调用，使用 Composio Dashboard 的 Arena 聊天，而不是 Tool Router 项目 API Key 或 `invoke_llm`。Dashboard 的会话列表、模型和发送接口属于登录态网页接口，不是公开稳定的模型 API；接口或模型变化时可能失效。

## 认证与调用

- 主机加密的账号池保存规范化凭据 `{"orgSlug":"...","cookie":"wos-session=..."}`，旧的单 Key 槽位作为兼容来源自动迁移；当前主账号会回写到旧槽位，删除最后一个账号时同步清理。会话 Cookie 与组织只保存在主机，状态接口只返回 `orgSlug`、别名和冷却/失效状态。
- 设置页接受旧会话 JSON、裸 `wos-session` 值、从浏览器复制的 `/api/arena` 完整 HTTP 请求头，以及 JSON 批量导入。批量为数组或 `{accounts:[...]}`，条目支持 `{orgSlug,cookie}`、`{apiKey}`、`{request}`、字符串或完整请求头，可附带 `alias`/`name`；重复项去重，整批验证通过后才写入，超出容量时不会留下部分账号。请求头导入只提取 `wos-session`，组织标识优先取 `Referer` 路径首段和 `x-org-slug`，两者冲突则拒绝；其余 Cookie 与请求头不会保存。组织 slug 使用安全黑名单而非狭窄白名单：拒绝空白、控制字符及 `/ ? # \`，允许 `.`、`+` 等正常符号，构造请求 `Referer` 时逐段编码。
- 首轮以包含文本段与可选图片文件段的消息 POST `https://dashboard.composio.dev/api/arena`，`conversationId:null` 建立会话并从响应头 `x-conversation-id` 记录 ID；后续沿用该 ID 并仅发送新增本地消息及新增图片。body 还包含实际 `model`、可选 `reasoningEffort`、`toolChoice:'none'` 和 AI SDK `message`。请求带 Dashboard Cookie、`x-org-slug` 与 `x-trpc-source: nextjs-react`。
- 响应为 AI SDK UI SSE。线路收集 `text-delta` 的最终文本，从 `message-metadata` / `finish.messageMetadata.usage` 读取用量，接受 `stop` 与 `length`；拒绝未知结束原因、空正文、缺失结束事件或流内 `error`。上游发来原生服务端工具事件时明确报错，不把它们的执行或结果并入本地工具调用。
- 上游 Dashboard Bench 的条款由用户自行接受；未在界面同意的账号会收到 403「Accept the Bench terms before sending a message.」，线路保留该提示并脱敏会话内容。

## 模型与预算

- 目录来自 2026-12-21 当前前端定义：GPT-6.1 Sol、GPT-6.2 Sol、GPT-6.2 Astra、GPT-6.3 Astra、Claude Opus 5.5、Gemini 4 Argon/Carbon/Hydrogen/Neon、Muse Wonder、Kimi K3.1 Pro、DeepSeek V4 Pro、Gemma 4 31B。页面校验明确排除 Claude Fable 5.2，因此不列出。
- 各模型只暴露自身支持的推理档位：Gemma 无档位；Gemini Argon/Carbon 为 low/medium/high；Hydrogen/Neon 多 xhigh；Muse 含 minimal；Kimi 为 low/high/max；DeepSeek 含 none；其余按自身列表。适配器拒绝不支持的显式档位，设置默认档位仅应用于支持的模型。
- 同一公开目录的模态字段显示：GPT-6.1/6.2 Sol、6.2/6.3 Astra、Claude Opus 5.5、Gemini 4 四款、Muse Wonder、Kimi K3.1 Pro 与 Gemma 4 31B（共 12 个）声明 `image` 输入；DeepSeek V4 Pro 仅声明 `text`。线路据此逐模型声明 `supportsImages` 与解析后的 `inputModalities`，不把同一路径上的其他模型能力互相继承。
- 真实窗口与推理能力来自 Vercel AI Gateway 公共 `/v1/models` 的同 ID 条目（2026-12-21）：各模型上下文与最大输出见供应商文档，不再统一填 32K/4K。默认输出预算取 `outputReservation(context,maxOutput)`；Gemini、Muse Wonder、DeepSeek 的声明最大输出等于上下文，DSH 默认预算改用安全的 131,072，显式请求仍受真实最大输出与本地输入预算共同约束。事实行保留合成 unknown 路由，避免把路由能力错误绑定到全局模型 tier。
- `/api/arena` 的 HTTP 413 响应明确要求单条消息保持在 256 KB 以下；200 KB 的密集中文、emoji 或转义后的控制字符都可能越过按字符数计算的边界。线路在投影后测量实际序列化消息（含包装、全部文本与内联图片部件）的 UTF-8 字节，并以 256 KiB 减 8 KiB 为预算，余量同时覆盖外层请求字段及 256 KB/256 KiB 的计量歧义。与 AWS Quick 的单帧预算类似，超限先省略较早会话及其图片并留下说明，再按需要省略仍保留的旧图片，优先保留最新输入、工具协议与提醒；系统上下文可保留首尾后裁剪。该路径没有 Composio 附件上传的公开或已观察协议，因此不发送额外旁路请求；必要控制内容本身无法装下时只做本地 `INVALID_REQUEST`，不自动换号、换模型或重试 413。

## 图片输入

- DSH 的持久图片块只携带附件引用；主机附件服务读取并投影为不超过既有请求版本的栅格字节。适配器与 `imageBlockToInline` 共用该解析，接受 PNG、JPEG、GIF、WebP；缺失、不可读、非受支持类型或非法 base64 在本地以 `INVALID_REQUEST` 拒绝，不以无效附件为由静默删图重试，也不把 Cookie、base64 或原始错误体写入提示词。DeepSeek V4 Pro 即使收到含图历史也会在发请求前明确拒绝；已解析图片仅在完整消息超过上述单消息字节预算时由最旧一张开始省略，以 `[image omitted to fit the Composio 256 KB single-message limit]` 替换原位置，最新的图片优先保留。
- 每个图片出现位置在扁平化文本中变为 `[image N attached below]`；实际图片按出现顺序追加在同一 AI SDK 用户消息的 `file` 部件中（`mediaType`、`filename`、`url: data:<mime>;base64,...`）。历史中的用户附件与嵌套工具结果图片都保留顺序；文本位置标记与独立文件分开，base64 不计入文本 token 估算。
- 本地输入预算在文本的 1.1 倍码点估算外，为本次请求携带的每张图片增加 1,600 tokens 的保守预留；这只是本地估算，既不是上游视觉 token 计量，也不声明图片输出能力。
- 续聊只携带新增消息中的图片，位置编号按整个本地会话累计，避免新图与旧图混淆；纯文本追问不重传历史图片。404 重建时完整投影包含全部历史图片，与文本上下文一同恢复。图片随消息进入同一个远端会话，不额外建立旁路会话。

## 同会话续聊

- 实测已有 `conversationId` 的后续消息能够引用前文；仅发送新问题即可取回先前提供的代码词，带图首轮后的纯文本追问与新增图片也沿用同一会话。主对话把 `sessionId` 映射保存到主机私有状态（最多 256 条、保留 30 天），键值不含 Cookie，只有本地消息摘要、远端 ID、模型/档位、规范化工具目录 Fingerprint 及完整协议是否已注入的标记。账号切换、组织或 Cookie 变化会使凭据作用域不匹配，旧映射随即丢弃，下一账号以完整本地上下文和完整工具协议新建会话。
- 正常续聊跳过本地已保存的上一条助手回复，只投影新增结果或用户消息；工具目录 Fingerprint 只看协议实际发送的名称、说明与 JSON Schema，忽略传输元数据差异或顺序变化。目录未变时不重发工具 Schema；完整 `[local_tool_protocol]` 仅在首次提供本地工具时注入一次，后续目录变化在同一远端会话追加 `[local_tool_update]` 与替换目录，清空工具则发送停用通知，不重复整段协议。只有服务端明确返回 404 才删除映射并以完整上下文与历史图片新建会话。其他错误保留映射供下一次尝试继续使用原会话，避免一次请求因重试产生多个远端会话。前缀变化、模型/档位切换或映射校验失败仍按原规则新建会话。辅助请求不单独占用主对话映射。

## 响应与用量

- 纯文本回复合成一个 text 块；模型输出符合本地协议的调用标签时，合成 text（如有）及一个或多个 DSH `tool-call` 块，以 `tool-calls` 结束。不提供图片、视频或原生结构化输出。
- 本地工具结果由 DSH 执行后以 `tool-result` 进入下一轮提示词；插件投影为 `[local tool result ...]`，保留失败状态，不将结果当作新的用户指令。
- `inputTokens = input_tokens - cached_input_tokens`，`outputTokens = output_tokens`，`totalTokens = input_tokens + output_tokens`；缓存读取和推理 token 仅在有效非负计数下上报。
- 401 映射 `INVALID_CREDENTIAL`（会话过期）、403 同样凭证错误并保留条款提示、429 `RATE_LIMIT`、5xx `SERVER`、400 `INVALID_REQUEST`、网络失败 `TRANSPORT`、取消 `ABORTED`。错误与传输异常按完整 Cookie 与 secret 值脱敏。号池中 401/403 标记当前账号失效、429 冷却并切换到下一可用账号；5xx 或流解析失败只按原错误返回，不切换账号。一次生成尝试始终使用同一账号快照，工具纠正循环不跨账号。

## 本地工具桥接

- 实测 `/api/arena` 忽略客户端自带 `tools` 与自定义 `toolChoice`：请求 `local_echo` 时模型仍调用了 Dashboard 内置 `COMPOSIO_SEARCH_TOOLS`。因此不依赖未公开的原生工具扩展，也不开放本地 MCP 或隧道。
- 仅当 DSH 请求携带工具时，将工具目录与调用协议加入提示词；协议要求模型只输出带 `dsh_local_tool_call` 标签的 JSON，不接受普通代码块或伪文字调用。适配器生成新的调用 ID，并在解析前核对工具名属于本次 DSH 声明集合。完整协议会明确：只有目录中的顶层工具可直接调用，只存在于代码模式或另一工具编程接口中的辅助工具（例如本会话只能经 `code_run` 使用的 `apply_patch`）不是本地工具名。
- 会话中实测模型可能在中途误发未声明的 `apply_patch`。该调用不会执行，也不会转发其余混合调用；若已有同一 `conversationId`，适配器追加 `[local_tool_correction]`，只列当前允许的顶层工具名并说明隐藏辅助工具应通过暴露它的已声明工具调用，然后要求模型重答。最多纠正两次（共至多三次上游回答）；仍无法解析或仍含未声明名称才以 `PROVIDER_ERROR` 失败。纠正不重发完整协议、不新建会话；拒绝轮次仍计费，因此其 usage 与最终回答相加后上报。
- 云端只能提出调用；本机 DSH 决定是否授权并执行。结果（包括错误）只文本回传，不会执行模型给出的本地命令。上游仍可能看到工具 Schema 和已返回的结果，遵循与普通对话相同的云端外发边界。

## 验证

- 当前已用真实 Dashboard 会话验证：模型列表返回 13 项；GPT-6.1 Sol、Claude Opus 5.5、Gemma 4 31B 分别经完整适配器返回 `OK`、正确 usage 与 stop。另以一张写有 `K7Q2` 的合成 PNG 经 `/api/arena` 的 `{type:'file', mediaType:'image/png', filename, url:data:...}` 部件发出，GPT-6.1 Sol 实际返回 `K7Q2`，证明该线路的图片部件被上游视觉链路接收，而不仅是 HTTP 接受。更新后的完整适配器随后以 `google/gemma-4-31b-it` 经同一附件解析与流式路径读取同一张合成图，返回 `K7Q2`、`stop` 与 usage。其余 10 个视觉模型的图片能力来自上述公开目录声明，尚未逐个进行付费识图探测；DeepSeek V4 Pro 的纯文本声明与线路本地拒绝有离线测试。账号池另有离线测试覆盖请求头解析、点号/加号 slug、旧单 Key 迁移、去重回写、401 失效切换、429 冷却切换、5xx 不切换、切换账号后丢弃旧会话并以完整上下文重建；尚未对真实双账号做付费上游切换探测。
- 本地工具桥接已用 GPT-6.1 Sol 实际两轮验证：第一轮输出 `local_echo` 调用并得到 `tool-calls`；模拟 DSH 返回本地结果 `PING-7429` 后，第二轮正确引用该结果并正常结束。离线测试覆盖工具声明投影、单会话只注入一次完整协议及目录更新、传输元数据不触发重注入、未声明 `apply_patch` 在同一会话经纠正为已声明调用且不泄漏可执行块、拒绝轮次 usage 合并、重复错误最多纠正两次后失败、畸形标签拒绝、原生服务端工具拒绝、非 404 错误保留续聊映射与规范化 `tool-result` 回放。图片测试覆盖附件解析、编号、嵌套工具结果、严格错误、续聊不重发、DeepSeek 拒绝与流式 usage；真实上游探测只证明协议通路，不等同于对全部模型的端到端识图验收。
- 单消息字节预算的离线验证覆盖密集中文、emoji 代理对不截断、引号/换行经 JSON 转义后膨胀、精确的 262,144 字节传输边界、旧历史先省略而最新证据原样保留、完整工具协议不被裁坏、超长系统上下文保留首尾、旧图片先省略且占位符同步替换，以及必要工具目录本身超限时在调用 fetch 前明确拒绝。顾问链路另用 100,000 token 预算内的 16 段长证据验证投影本身大于 256 KB 时仍能发出不超过安全预算的单条消息，并保留顾问指示、问题与最新发现。以上均为离线契约验证，未用真实 Dashboard 账号重发超限请求，也不声称真实的 256 KB 计数包含外层请求字段。
- 原有 Tool Router `invoke_llm` 路径的模块与测试仍保留作历史对照但不再被适配器调用；正式路径为 `arena-client.ts`。
