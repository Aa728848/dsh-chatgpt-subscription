# Composio Arena 实验线路：设计与当前证据

## 定位

`composio` 是实验性多模型桥接线路，支持纯文本及受控的本地工具调用，使用 Composio Dashboard 的 Arena 聊天，而不是 Tool Router 项目 API Key 或 `invoke_llm`。Dashboard 的会话列表、模型和发送接口属于登录态网页接口，不是公开稳定的模型 API；接口或模型变化时可能失效。

## 认证与调用

- 主机加密的单 Key 槽位保存 JSON：`{"orgSlug":"...","cookie":"wos-session=..."}`。会话 Cookie 与组织只保存在主机。
- 首轮以单条文本消息 POST `https://dashboard.composio.dev/api/arena`，`conversationId:null` 建立会话并从响应头 `x-conversation-id` 记录 ID；后续沿用该 ID 并仅发送新增本地消息。body 还包含实际 `model`、可选 `reasoningEffort`、`toolChoice:'none'` 和 AI SDK `message`。请求带 Dashboard Cookie、`x-org-slug` 与 `x-trpc-source: nextjs-react`。
- 响应为 AI SDK UI SSE。线路收集 `text-delta` 的最终文本，从 `message-metadata` / `finish.messageMetadata.usage` 读取用量，接受 `stop` 与 `length`；拒绝未知结束原因、空正文、缺失结束事件或流内 `error`。上游发来原生服务端工具事件时明确报错，不把它们的执行或结果并入本地工具调用。
- 上游 Dashboard Bench 的条款由用户自行接受；未在界面同意的账号会收到 403「Accept the Bench terms before sending a message.」，线路保留该提示并脱敏会话内容。

## 模型与预算

- 目录来自 2026-12-21 当前前端定义：GPT-6.1 Sol、GPT-6.2 Sol、GPT-6.2 Astra、GPT-6.3 Astra、Claude Opus 5.5、Gemini 4 Argon/Carbon/Hydrogen/Neon、Muse Wonder、Kimi K3.1 Pro、DeepSeek V4 Pro、Gemma 4 31B。页面校验明确排除 Claude Fable 5.2，因此不列出。
- 各模型只暴露自身支持的推理档位：Gemma 无档位；Gemini Argon/Carbon 为 low/medium/high；Hydrogen/Neon 多 xhigh；Muse 含 minimal；Kimi 为 low/high/max；DeepSeek 含 none；其余按自身列表。适配器拒绝不支持的显式档位，设置默认档位仅应用于支持的模型。
- 真实窗口与推理能力来自 Vercel AI Gateway 公共 `/v1/models` 的同 ID 条目（2026-12-21）：各模型上下文与最大输出见供应商文档，不再统一填 32K/4K。默认输出预算取 `outputReservation(context,maxOutput)`；Gemini、Muse Wonder、DeepSeek 的声明最大输出等于上下文，DSH 默认预算改用安全的 131,072，显式请求仍受真实最大输出与本地输入预算共同约束。事实行保留合成 unknown 路由，避免把路由能力错误绑定到全局模型 tier。

## 同会话续聊

- 实测已有 `conversationId` 的后续消息能够引用前文；仅发送新问题即可取回先前提供的代码词。主对话把 `sessionId` 映射保存到主机私有状态（最多 256 条、保留 30 天），键值不含 Cookie，只有本地消息摘要、远端 ID、模型/档位和工具目录 Fingerprint。
- 正常续聊跳过本地已保存的上一条助手回复，只投影新增结果或用户消息；工具目录未变时不重发工具 Schema。目录新增、变化或清空时发送相应更新。映射校验失败、模型/档位切换或服务端返回 404 时自动新建会话并以完整上下文恢复。辅助请求继续单次发送。

## 响应与用量

- 纯文本回复合成一个 text 块；模型输出符合本地协议的调用标签时，合成 text（如有）及一个或多个 DSH `tool-call` 块，以 `tool-calls` 结束。不提供图片或原生结构化输出。
- 本地工具结果由 DSH 执行后以 `tool-result` 进入下一轮提示词；插件投影为 `[local tool result ...]`，保留失败状态，不将结果当作新的用户指令。
- `inputTokens = input_tokens - cached_input_tokens`，`outputTokens = output_tokens`，`totalTokens = input_tokens + output_tokens`；缓存读取和推理 token 仅在有效非负计数下上报。
- 401 映射 `INVALID_CREDENTIAL`（会话过期）、403 同样凭证错误并保留条款提示、429 `RATE_LIMIT`、5xx `SERVER`、400 `INVALID_REQUEST`、网络失败 `TRANSPORT`、取消 `ABORTED`。错误与传输异常按完整 Cookie 与 secret 值脱敏。

## 本地工具桥接

- 实测 `/api/arena` 忽略客户端自带 `tools` 与自定义 `toolChoice`：请求 `local_echo` 时模型仍调用了 Dashboard 内置 `COMPOSIO_SEARCH_TOOLS`。因此不依赖未公开的原生工具扩展，也不开放本地 MCP 或隧道。
- 仅当 DSH 请求携带工具时，将工具目录与调用协议加入提示词；协议要求模型只输出带 `dsh_local_tool_call` 标签的 JSON，不接受普通代码块或伪文字调用。适配器生成新的调用 ID，并在解析前核对工具名属于本次 DSH 声明集合。
- 云端只能提出调用；本机 DSH 决定是否授权并执行。结果（包括错误）只文本回传，不会执行模型给出的本地命令。上游仍可能看到工具 Schema 和已返回的结果，遵循与普通对话相同的云端外发边界。

## 验证

- 当前已用真实 Dashboard 会话验证：模型列表返回 13 项；GPT-6.1 Sol、Claude Opus 5.5、Gemma 4 31B 分别经完整适配器返回 `OK`、正确 usage 与 stop。
- 本地工具桥接已用 GPT-6.1 Sol 实际两轮验证：第一轮输出 `local_echo` 调用并得到 `tool-calls`；模拟 DSH 返回本地结果 `PING-7429` 后，第二轮正确引用该结果并正常结束。离线测试覆盖工具声明投影、声明集合外拒绝、畸形标签拒绝、原生服务端工具拒绝与规范化 `tool-result` 回放。
- 原有 Tool Router `invoke_llm` 路径的模块与测试仍保留作历史对照但不再被适配器调用；正式路径为 `arena-client.ts`。
