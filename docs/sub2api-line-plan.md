# Sub2API 线路设计与证据

## 范围

- Provider id：`sub2api`，路由前缀 `/sub2api/api`。只连接用户自己的 Sub2API 部署，不代理某个固定运营方的账号。
- 账号：`Base URL + API Key` 绑定为一个账号，可加入共享 `AccountPoolCore`；URL 允许自托管 HTTP/HTTPS，拒绝内嵌凭据、query 与 hash。
- 协议：新账号默认 `auto`，按目录中的实际模型逐条选择：OpenAI 模型走 Responses，Claude 系列走 Anthropic Messages，其余模型走 Chat Completions。也可在账号上显式固定 `responses` / `chat` / `messages` / `gemini`，显式模式优先。原生入口不可用时回退到 `/v1/chat/completions`，并记住回退结果。
- 思考示范：仅 Chat Completions 通道回放 `reasoning_content`；账号显式固定 Responses、Messages 或 Gemini 时不注入，避免留下无法回放的示范消息。默认仍只对 CodeArts 的 DeepSeek V4.1 Flash 开启；显式关闭思考时不注入，不限制思考档位。
- 目录：读取当前 Key 的 `/v1/models`，兼容 OpenAI `data[].id`、Anthropic `data[].id/display_name`、Gemini `models[].name` 三种形态；上游显式声明的上下文、输出和图片能力优先，缺失时用常见模型的内置元数据补全，未知模型仍回退到保守的 128K / 8K 预算。
- 额度：Sub2API 的公开推理网关不提供套餐用量接口；本线路不显示额度条，也不把未知写成 0。
- 默认思考档位：设置页「增强功能」可在已启用模型支持的档位中选择全局默认；模型不支持所选档位时回退该模型目录默认。账号池已支持多部署/多 Key、主备、轮询、粘性与失败换号，本次不改变其边界。
- 生图：`sub2api_generate_image` 使用当前账号的部署 URL 与 Key，支持同步生图、参考图编辑、base64/公网 URL 结果与原生附件展示。默认模型由用户明确填写，普通目录仅提供候选，不按名称推断能力。
- 原生音频：`gpt-6.3-astra` 在 Responses 协议下可接收音频；实测 `gpt-6.2-sol` 会明确拒绝音频输入，因此不为其声明音频。非 Responses 协议不会静默丢弃原生音频。用户上传的音频只注入带 id 的读取标签；宿主会预取时长写入标签，模型通过 `audio_read` 直接按时间范围取片（单段最多 20 分钟），缺少时长时才先读元数据。切片不转码以保留音质，结果音频在后续请求注入。工具只在模型声明支持音频且协议为 Responses 时出现在请求工具表中。单段内联 data URL 上限为 50 MiB；Responses 用户消息中实际发送的音频合计预算为 192 MiB，在网关默认 256 MiB 整包上限内为非音频内容留出余量；另有按官方 64 MiB 24 kHz 单声道 PCM16 水合预算估算的总时长预算（约 23.3 分钟），超出时从最旧录音开始以省略说明替代并保留最新一段，不会上线的工具结果音频不占用这些预算；上游明确返回音频过长时最多再逐出 3 次并重建请求，只剩最后一段时直接报错。最终请求原文超过 64 MiB 时不使用 zstd 压缩，避免落到网关解压后的 64 MiB 上限。
- 首段等待：首个响应块使用 360 秒独立预算，首块到达后恢复 120 秒流式空闲预算；该线路的传输响应头与响应体空闲超时均设为 420 秒，确保应用层先于 undici 的 300 秒默认传输超时给出明确 `TIMEOUT`。
- 视频理解：每个 Sub2API 账号可在账号卡片下独立开启；仅当实际为该请求服务的账号开启、模型为 `gpt-6.3-astra` 且本机 ffmpeg 可用时，请求才注入 `video_read`。模型收到带视频标识的文本，工具结果中的关键帧和音轨转入后续用户消息；原视频不直接发送。该能力不依赖 sub2api 的上游 video_read 桥接，也不要求非流式请求。

## 官方依据

- 项目与协议说明：https://github.com/Wei-Shaw/sub2api
- 路由表：`backend/internal/server/routes/gateway.go` —— `/v1/models`、`/v1/chat/completions`、`/v1/responses`、`/v1/messages`、Gemini 兼容入口、`/v1/images/generations`、`/v1/images/edits` 和 `/v1/sub2api/billing`。本次已核对上游 main 的同步 Images 路由。
- 模型列表：`backend/internal/handler/gateway_handler.go` 的 `Models` 与 `writeModelsList`；不同平台返回 OpenAI、Anthropic 或 Gemini 形状，模型能力并不总是附带。
- Anthropic 缓存断点：`backend/internal/service/gateway_messages_cache.go`。该功能是可选的网关设置，本线路不依赖它重写历史。
- 官方标记：`assets/logo.svg`，2026-12-01 获取，HTTP 200，2010 字节，SHA-256 `ce1f2ac07efcfff80904a9582578b5db8fdd14a3118a5c7b58f408ed06df18e1`。

## 实现接缝

- `src/shared/sub2api-contracts.ts`：公开 DTO、URL 规范化、provider id 与路由前缀；不含 Key。
- `src/host/providers/sub2api/`：账号池、设置、目录快照、目录客户端、Chat/Responses/Messages/Gemini mapper、remote-v2 压缩、生图工具、adapter、同源路由、进程内缓存统计。
- `src/client/providers/sub2api/`：共享 `AccountPoolSection`、`ModelChecklist`、`ContextWindowEditor`、`LineProxySection` 与简洁的部署/模型/缓存分区。
- 共享注册：`LINE_PROXY_PROVIDER_IDS`、`CONTROLLED_PROVIDERS`、`DIAGNOSTIC_PROVIDERS`、`PROMPT_CACHE_POLICIES`、PTC/Timeline 缓存守卫、工具结果修剪跳过名单、Hub 卡片与三语字典。

## 缓存与优化保护

- `PROMPT_CACHE_POLICIES.sub2api` 声明 `mode: automatic`、`scope: account`、`staticPrefix: true`、`affinity: true`。所有主请求发送稳定、匿名的 `X-Session-Affinity`，但非 OpenAI 模型的 Chat 请求除外：Sub2API 的 OpenAI 网关会把该头当作 `prompt_cache_key` 注入 Responses 转换结果，而 DeepSeek 拒绝该字段。仅 OpenAI 模型在 Responses 与 OpenAI Chat 发送 `prompt_cache_key`，Messages 发送 `metadata.user_id`。这些标识来自 DSH 会话、Key+部署与模型，不包含原始会话名。
- GPT-6.2+ 主请求把稳定指令放在首条 `developer` 输入，`openai/` 命名空间和裸型号采用同一布局，不改实际模型 ID。模型和账号不变时可跨轮保留相同的输入前缀。
- 支持推理摘要的已知 GPT 型号在启用推理的主请求中带 `reasoning.summary: auto`。辅助与压缩请求省略摘要。400/422 明确指出摘要参数时只移除该字段重试一次，按部署、凭据和模型记忆拒绝结果。
- Sub2API 明确读取 `session_id` / `conversation_id` / `X-Session-Affinity` 作为会话信号；Sub2API 的账号粘性 TTL 由部署侧的 `sticky_session_ttl_seconds` 管理，插件不伪造 TTL。
- `prompt_cache_retention` 与 request-side `prompt_cache_options` 在部分模型会直接返回 400，`cache_control` 又由部署侧按策略剥离并重写，因此本线路不发送客户端 TTL 或预热字段；`DSH_SUB2API_REMOTE_COMPACTION` 只控制 Responses 的服务端压缩，不是缓存 TTL。
- Responses 在 GPT/Codex 模型上启用 remote compaction v2：请求带 `x-codex-beta-features: remote_compaction_v2`，正文追加 `compaction_trigger`，只接受恰好一个 `encrypted_content` 检查点。检查点按 Key+部署作用域写入 assistant replay，下一轮用加密项替换更早的 wire 输入；DSH 继续保留完整本地记录用于展示和编辑。
- `DSH_SUB2API_REMOTE_COMPACTION=0` 可整体关闭该路径，回到完整 transcript 与 DSH 压缩。
- 四个模型入口的最终 JSON 超过 4 KiB 时使用 zstd（level 1）请求体压缩；模型列表 GET、生图 JSON 与 multipart 不压缩。压缩失败直接原文；415 或明确的编码不支持 400 时同账号原文重发一次，并按协议入口冷却 30 分钟，不触发账号故障或换号。`DSH_SUB2API_REQUEST_COMPRESSION=0` 可关闭。
- 压缩检查点被上游拒绝时，删除该轮检查点、按完整 transcript 重试一次，并释放本会话的本地压缩；跨 Key、跨模型或跨部署的检查点不会重放。
- 同一个 DSH 会话优先回到上次服务它的账号；这保住了该账号上的前缀缓存，也避免轮换在会话中途把前缀搬到冷账号。
- 新 Key 不要求覆盖当前账号池目录的全部模型；不同模型组的 Key 可以共存。运行期按账号解析请求模型，不支持的账号会在未产出前排除并尝试下一个。
- 缓存读取与缓存写入分开统计；没有分母时 UI 显示占位，不把未知命中率写成 `0%`。
- Responses 按 `input_tokens_details.cached_tokens` 统计读取，Chat 使用 `prompt_tokens_details.cached_tokens`，显式写入计数单独统计；不根据响应 ID 或 HTTP 200 推断命中。
- 401/403/429 只在尚未产生输出时换号；上下文溢出和普通请求错误不会跨账号重试。

## 已知边界

- 自动入口按模型协议生效；同一账号内 GPT、Claude 与其他模型可以分别走 Responses、Anthropic Messages 与 Chat，同一池也可混用显式协议。模型目录仍来自稳定账号。协议端点返回 404/405/415 或不支持字样时回退 Chat，不会把普通参数错误伪装成协议回退。
- 账号池的模型目录来自当前稳定账号。新增 Key 不做全量覆盖校验；某账号缺少当前模型时会被排除并尝试下一个，若没有账号能服务该模型则返回明确的 NOT_FOUND，而不是静默换模型。
- 未对真实 Sub2API 部署做线上探测；Responses 压缩、Messages SSE 和 Gemini SSE 目前由离线夹具验证，若某部署的转换层拒绝这些原生入口，运行时会回退 Chat。
- 普通 `/v1/models` 不提供可靠的生图类型，独立 `/v1/images/batches/models` 又受批量功能、定价和分组权限限制，因此默认生图模型由用户填写，目录候选不代表能力确认。异步与批量生图任务未接入。
- 未验证真实缓存命中率、网关对 `max_tokens`/`max_completion_tokens` 的接受差异，以及自托管服务的限流头；这些都不在 UI 中宣称。

## 验证

- `npx tsc -b --pretty false`
- `npx tsc -p test/tsconfig.json --pretty false`
- `npx vitest run test/providers/sub2api`
- `npm test`；`npm run build`；`npm pack --dry-run`
