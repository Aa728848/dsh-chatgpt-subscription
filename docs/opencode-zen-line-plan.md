# OpenCode Zen 线路实现计划与证据

## 上游事实（全部来自实测或源码，带来源）

| 事实 | 值 | 来源 |
| --- | --- | --- |
| Chat / Responses 基址 | `https://opencode.ai/zen/v1` | yetone/magpie `internal/provider/presets.go`（`opencode-zen` 预设，Chat/Responses 同址） |
| Anthropic Messages 基址 | `https://opencode.ai/zen` | 同上 |
| 目录端点 | `GET https://opencode.ai/zen/v1/models` | 2026-11-29 实测：无需凭据，HTTP 200，110 条 `data[]` |
| 免费模型免 Key | 是（magpie `NoKey: true`，KeyHint「optional: free models need no key」） | `presets.go` 同上；本线路以此为依据实现可选凭据 |
| 免费额度会被限流 | 无名额 Key 直接调用免费模型返回 HTTP 429 `{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached."}}` | 2026-11-29 实测（`curl` 直连 `/zen/v1/chat/completions`，model `big-pickle`） |
| 错误信封不是 OpenAI 形状 | `{"type":"error","error":{"type","message"}}` | 同上实测；`openCodeZenErrorDetail` 按此解析，避免把 JSON 塞进卡片 |
| 目录 records 形状 | `id/name/type/capabilities/limit/modalities/cost/api` | 实测响应体；解析规则对齐仓库既有 `opencode-go` 的实现 |

## 本轮范围与取舍

- **三种线上形状全部接入**：`chat-completions`、`responses`、`messages`，由目录条目自己声明的 `api` 形状决定 URL 与解析器，绝不按模型名猜协议（见下节）。一个模型同时声明多种形状时按 `chat-completions → responses → messages` 的顺序取第一个，使双形状模型落在最便宜的路由上。
- **不显示额度卡**：Zen 没有套餐窗口概念，上游也不提供名额端点。输入框胶囊只显示实测缓存命中率；没有测量结果时渲染占位，绝不显示 0%。
- **凭据可选**：`OpenCodeZenCredentials.apiKey` 允许为 `null`，此时请求不带 `authorization` 头（匿名请求与空 Bearer 是两种请求）；付费模型在无 Key 时以 `MISSING_CREDENTIAL` 明确报错。

## 已跟进的本仓库既有能力

| 能力 | 落点 |
| --- | --- |
| 思考档位 | 仅在目录声明了 `capabilities.reasoning.effort` 时发送；设置页给默认档位，逐模型求交集；上游声明的 `xhigh` 与 `max` 也属于支持的档位 |
| 缓存保护 | `withStaticPrefixOrdering` + `sharedPrefixGroupKey`（分组键含协议与 tier）+ `PrefixRequestCoordinator` + 活动记录与提示 |
| 缓存统计 | `cache-stats.ts` 累计命中/未命中/写出/推理 token；分母为 0 时卡片渲染占位 |
| 模型调优 | `resolveModel` 暴露上下文窗口、`outputReservation` 预留，上下文覆盖走 `ContextWindowEditor` |
| 多模态 | 图片按模型声明决定内联或替换为可见占位文本；单请求内联上限 12 MiB，超出按最旧优先卸载 |
| 目录快照 | `catalog-snapshot.ts` 成对写入/解析，测试用生产序列化器往返 |
| 白名单三态 | `enabledModelIds: null | [] | [...]`，`parseOpenCodeZenSettings` 保持三态；冷启动不过滤兜底表（`listModels` 只在目录实时时过滤） |
| 三语 | 客户端 zh/en 在 `locales.ts`；ru 与 host i18n 的注册由 Lead 统一收口 |

## 三种线上形状

| 形状 | 端点 | 请求构造 | 流解析 |
| --- | --- | --- | --- |
| `chat-completions` | `https://opencode.ai/zen/v1/chat/completions` | `mapper.ts` `buildOpenCodeZenChatRequest` | `mapper.ts` 行级状态机 |
| `responses` | `https://opencode.ai/zen/v1/responses` | `mapper-responses.ts` | `codex-chatgpt/responses-client.ts` 的 `parseResponsesStream`（复用，不重写） |
| `messages` | `https://opencode.ai/zen/messages` | `mapper-messages.ts` | `relayone/mapper-anthropic.ts` 的流状态机（复用，不重写） |

- 端点常量在 `types.ts`，选择逻辑在 `protocol.ts`（`openCodeZenProtocolTarget` / `createOpenCodeZenLineDriver`）。
- `responses` 与 `messages` 的 finish 块会被改写成 `replayState.response = { provider: 'opencode-zen', protocol }`；`openCodeZenReplayBlocks` 只回放带本线路 provider 标记的块，别人的回放状态一律从对话记录重建。
- 三种形状共用一个用量口径（`readOpenCodeZenUsageMetadata`）：`inputTokens` 是扣掉缓存命中后的未命中量，Anthropic 的 `cache_read_input_tokens` / `cache_creation_input_tokens` 与 OpenAI 的 `prompt_tokens_details.cached_tokens` 一并读入，命中率不会重复计数。
- 解析器报错里带的是复用方线路的名字，`openCodeZenProtocolError` 统一改写成 OpenCode Zen。

## left-unverified（下一轮必须先读的部分）

1. **付费模型的真实可用性未验证**：没有真实 Key，未验证 `/zen/v1/chat/completions` 对 paid 模型的实际形态（是否与目录的 `api.chat-completions` 一致）。
2. **免费额度窗口未知**：只知道会 429，不知道限额口径（次数 / token / 时间窗），因此没有做任何本地倒计时或乐观重试。
3. **`x-opencode-session` 头的作用未验证**：沿用 `opencode-go` 的做法发送，若上游忽略它则只影响缓存亲和性，不影响正确性。
4. **目录中 `cost` 为 0 的判定**：以 `cost.text.input.price === 0` 判免费；若上游改用缺省字段表示免费，需要在 `isFreePrice` 里补一条。
5. **两种原生形状没有真机请求记录**：`/zen/v1/responses` 与 `/zen/messages` 的请求体、SSE 事件序列与错误信封均未实测（无可用 Key），实现依据是同一厂家 `opencode-go` 的成品 mapper 与 `codex-chatgpt`/`relayone` 的既有解析器。首个真机失败应先看事件名，再看 mapper。
6. **协议回退只在「形状被拒」时发生**：404 未知路由、405/415、以及 400/422 里明确说 unsupported api/protocol 的才回退到 chat；上下文超限这类 400 一律上抛，避免把真实失败伪装成兼容性问题。该判定（`isOpenCodeZenProtocolUnsupported`）来自 `opencode-go` 的同名函数，Zen 侧未独立验证上游措辞。
