const QODER_V41_FLASH_REPLAY_NAMES: ReadonlySet<string> = new Set(['DeepSeek-Flash', 'DeepSeek-V4-Flash', 'dfmodel'])

/**
 * Qoder（订阅）线路对话端的 wire mapping。
 *
 * 这条线路的协议面**不是** OpenAI：它把一份 OpenAI 形状的对话包进 Qoder 自己的
 * \`RemoteChatAsk\` 信封，过一道自定义 body codec，再用 COSY 头签名（cosy.ts）。
 * 本文件只管「对话形状 ⇄ 信封里的 \`messages\`/\`parameters\`」与「信封 SSE ⇄ DSH chunks」；
 * 签名与编码在 cosy.ts，传输在 adapter.ts——三层各管一层，是因为每层都有独立的
 * fixture/测试锁定它（cosy 层有 frozen fixtures，本层有 mapper 测试）。
 *
 * 逐字来源（docs/qoder-line-plan.md §3.5/§3.6）：
 *
 * - 请求信封字段集：qodercli2api \`infer-user-no-org.json\` 的 \`body_raw\`（frozen fixture）；
 * - \`parameters\` 里的思考控制：pi-provider \`stream.ts\`（\`enable_thinking\` 布尔 +
 *   \`reasoning_effort\` 档位，仅当目录的 \`thinking_config.enabled.efforts\` 存在才发档位）；
 * - 响应信封：\`data:{headers, body, statusCodeValue}\`，\`body\` 再解析出 OpenAI chunk；
 *   \`[DONE]\` 两种形态（裸帧与信封 \`body:"[DONE]"\`）都结束读取；\`event:finish\` 是
 *   权威终止事件（qodercli2api §7）；
 * - usage 口径：\`prompt_tokens\` **含** \`cached_tokens\`，DSH 互斥计数所以减回去
 *   （pi-provider \`stream.ts\` 同一减法）。
 *
 * 与 step-code mapper 同源的辅助（消息投影、图片预算、tool_call 聚合）按同一套写，
 * 因为上游信封里装的确实是 OpenAI 形状的消息数组。
 *
 * @module dsh-chatgpt-subscription/qoder-mapper
 */

import { randomUUID, createHash } from 'node:crypto'
import type { QoderModelEntry } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME, QODER_MAX_OUTPUT_TOKENS, convergeQoderEffort } from './types.ts'
import type { QoderReasoningEffort } from '../../../shared/qoder-contracts.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow, isHttpContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  extractSystemText,
  midConversationSystemToUserMessage,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  MAX_REQUEST_IMAGE_BYTES as SHARED_IMAGE_BUDGET,
  NO_RESOLVED_IMAGES,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  attachmentLabel,
  imageBlockToInline,
  offloadOldestRequestImages as offloadOldestImagesWithinBudget,
  resolveRequestImages,
  unavailableImageText,
  type AttachmentImageReader,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { ReasoningKeyDialect } from '../../common/reasoning-dialect.ts'
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'

const qoderReasoningDialect = new ReasoningKeyDialect()

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImage, ResolvedRequestImages }

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

/** 丢掉 NUL（多个网关都拒 prompt 里的 NUL）。 */
function sanitizeText(text: string): string {
  return text.replace(/\0/g, '')
}

/** 一个有限非负数字，或 undefined 让解析链跳过它。 */
function optionalNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed === '') return undefined
    const parsed = Number(trimmed)
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined
  }
  return undefined
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') {
    const lower = value.trim().toLowerCase()
    if (lower === 'true') return true
    if (lower === 'false') return false
  }
  return undefined
}

function numberOr(value: unknown, fallback: number): number {
  return optionalNumber(value) ?? fallback
}

/**
 * 读一条点路径（如 \`prompt_tokens_details.cached_tokens\`）。
 */
function numberAtPath(source: Record<string, unknown>, path: string): number | undefined {
  let cursor: unknown = source
  for (const key of path.split('.')) {
    if (!isRecord(cursor)) return undefined
    cursor = cursor[key]
  }
  return optionalNumber(cursor)
}

// ---------------------------------------------------------------------------
// 请求侧常量
// ---------------------------------------------------------------------------

/**
 * 一次请求允许携带的 Base64 图片总量。
 *
 * Qoder 没有公开的逐请求图片上限，所以这是防御性预算而不是文档化限制：
 * 与 step-code 取同一个 12 MB，让失控的对话降级成占位文本而不是拖垮传输。
 */
export const QODER_MAX_REQUEST_IMAGE_BYTES = 12 * 1024 * 1024

/** 共享图片预算，供想要插件保守上限的调用方使用。 */
export const QODER_SHARED_IMAGE_BUDGET = SHARED_IMAGE_BUDGET

/**
 * \`request_id\` 重复时上游报的业务错误码（逐字 qodercli2api §5：
 * 服务端对重复值返回 code 103）。它**不是**可安全自动重试的状态——
 * 重试必须用新的 request_id，而不是重发同一份。
 */
export const QODER_ERROR_DUPLICATE_REQUEST_ID = '103'

/** token 失效的业务错误码（CN 报「Login expired」，pi-provider oauth.ts 注释）。 */
export const QODER_ERROR_LOGIN_EXPIRED = '105'

/**
 * 响应侧「缓存读入量」的解析优先级，从先到后。
 *
 * 1. \`prompt_tokens_details.cached_tokens\` —— OpenAI 规范的字段（pi-provider 的主读法）；
 * 2. **顶层 \`cached_tokens\`** —— Qoder 网关可能直接平铺（step-code 线路的教训：
 *    官方文档只展示顶层字段时，它必须在自己那条分支上被认）；
 * 3. \`prompt_cache_hit_tokens\` —— DeepSeek 一族网关的命名（Qoder 的部分模型上游是它）；
 * 4. 0。
 *
 * 都不命中时取 0：0 表示「上游没报」，而不是「一定没命中」。
 */
export const QODER_CACHE_READ_FIELD_ORDER = [
  'prompt_tokens_details.cached_tokens',
  'cached_tokens',
  'prompt_cache_hit_tokens',
] as const

// ---------------------------------------------------------------------------
// 请求图片
// ---------------------------------------------------------------------------

/**
 * 一次请求超过 {@link QODER_MAX_REQUEST_IMAGE_BYTES} 时，把最旧的内联图片换成
 * 可见占位文本。持久历史不动，只有即将发出的这份请求变（与兄弟线路同一机制）。
 */
export function offloadOldestQoderRequestImages(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): GenerateOptions {
  return offloadOldestImagesWithinBudget(options, QODER_MAX_REQUEST_IMAGE_BYTES, images)
}

// ---------------------------------------------------------------------------
// 消息投影（DSH 词汇 → 信封里的 OpenAI 形状）
// ---------------------------------------------------------------------------

/** 信封里的消息形状（OpenAI Chat Completions 词汇）。 */
type QoderWireMessage = Record<string, unknown>

function textOf(content: unknown): string {
  if (typeof content === 'string') return sanitizeText(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(sanitizeText(block.text))
    else if (block.type === 'tool-result') parts.push(textOf(block.content))
  }
  return parts.join('')
}

function toolResultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .map((block) => {
      if (!isRecord(block)) return ''
      if (block.type === 'text' && typeof block.text === 'string') return sanitizeText(block.text)
      if (block.type === 'tool-result') return toolResultText(block.content)
      // 工具结果里的图片只命名不内联：role:"tool" 的消息只能带文本。
      if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
      return ''
    })
    .join('')
}

/** 图片发不出去时的占位文本。 */
function visionRefusalText(block: Record<string, unknown>, supportsImages: boolean): string {
  if (!supportsImages) {
    const label = attachmentLabel(block)
    const subject = label ? label : 'the attached image'
    return '[image omitted: ' + subject + ' — the selected Qoder model does not declare image input (is_vl).]'
  }
  return unavailableImageText(block)
}

/** 一条工具结果里的 \`image_url\` 块；它们搭后面那条 user 消息的车。 */
function toolResultImageBlocks(
  blocks: unknown,
  images: ResolvedRequestImages,
  supportsImages: boolean,
): QoderWireMessage[] {
  if (!Array.isArray(blocks)) return []
  const out: QoderWireMessage[] = []
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'image') {
      const inline = supportsImages ? imageBlockToInline(block, images) : undefined
      if (inline && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        out.push({ type: 'image_url', image_url: { url: 'data:' + inline.mediaType + ';base64,' + inline.data } })
      } else {
        out.push({ type: 'text', text: visionRefusalText(block, supportsImages) })
      }
      continue
    }
    if (block.type === 'tool-result') out.push(...toolResultImageBlocks(block.content, images, supportsImages))
  }
  return out
}

/**
 * 工具参数保留模型自己产出的 JSON 文本（不 parse 再串行化：大数、unicode 转义与
 * 键序都是模型产出的证据，而执行侧按字符串比对参数）。
 */
function toolCallArguments(raw: unknown): string {
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return '{}'
  try {
    return JSON.stringify(raw)
  } catch {
    return '{}'
  }
}

/**
 * 收窄一个 tool_call id 到 Qoder 接受的形状（\`^[a-zA-Z0-9_-]{1,64}$\`，
 * 逐字 pi-provider transform.ts 的注释）。线上重写，映射不回内部——
 * DSH 自己的 id 本来就在这个形状里，这只是对上游边界的防守。
 */
export function qoderWireToolCallId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, '-')
  const trimmed = sanitized.replace(/^-+|-+$/g, '')
  const safe = trimmed === '' ? 'call' : trimmed
  return safe.length <= 64 ? safe : safe.slice(0, 64)
}

function isToolResultMessage(message: Message): boolean {
  return message.source?.kind === 'tool'
}

function leadingInstructionEndIndex(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) {
    end += 1
  }
  return end
}

function nonSystemMessages(options: GenerateOptions): Message[] {
  const leadingEnd = leadingInstructionEndIndex(options.messages)
  const out: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system' && message.role !== 'developer') {
      out.push(message)
      continue
    }
    const reminder = midConversationSystemToUserMessage(message, sanitizeText)
    if (reminder !== undefined) out.push(reminder)
  }
  return out
}

/** 收集前导连续 system/developer 贡献到领头的 system 文本；中置增量留在历史原位保缓存。 */
function leadingSystemText(options: GenerateOptions): string | undefined {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const leadingEnd = leadingInstructionEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') parts.push(text)
  }
  return parts.length === 0 ? undefined : parts.join('\n\n')
}

function qoderUserContent(
  message: Message,
  images: ResolvedRequestImages,
  supportsImages: boolean,
): string | QoderWireMessage[] {
  if (!Array.isArray(message.content)) return ''
  const parts: QoderWireMessage[] = []
  let hasImage = false
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') parts.push({ type: 'text', text })
    } else if (block.type === 'image') {
      const inline = supportsImages ? imageBlockToInline(block, images) : undefined
      if (inline && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        hasImage = true
        parts.push({ type: 'image_url', image_url: { url: 'data:' + inline.mediaType + ';base64,' + inline.data } })
      } else {
        parts.push({ type: 'text', text: visionRefusalText(block, supportsImages) })
      }
    }
  }
  // 没有图时用裸字符串形态；块数组形态只在有非文本内容时才需要。
  if (!hasImage) return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).join('')
  return parts
}

/** 推理回放的诊断计数（按**消息**计，不按块计）。 */
export interface QoderReplayDiagnostics {
  /** 历史消息的推理来自别的 provider/模型，或根本没有来源标记：整条不回放。 */
  skippedForeignReasoning: number
  /** 来源标记在、但这一块在标记里没有位置（旧版本拼出来的消息）：不回放。 */
  skippedUnmarkedReasoning: number
  /** 块在标记里，但没有可见文本（密文或空串形态）：跳过，不要回放一个空串。 */
  skippedEmptyReasoning: number
}

export function createQoderReplayDiagnostics(): QoderReplayDiagnostics {
  return { skippedForeignReasoning: 0, skippedUnmarkedReasoning: 0, skippedEmptyReasoning: 0 }
}

/**
 * Qoder 的 V4.1 Flash 实时目录叫 `DeepSeek-Flash`、兜底表叫 `DeepSeek-V4-Flash`，上行 key 是 `dfmodel`。
 * 自有回放标记按上行 key 生成，示范信封按可见 id 生成；两者必须视为同一模型，
 * 但仍只放行这一对已知别名，换到 Qwen/GLM/Kimi 时继续拒绝。
 */
function qoderReplayModelMatches(responseModel: unknown, model: string): boolean {
  return responseModel === model
    || (typeof responseModel === 'string' && QODER_V41_FLASH_REPLAY_NAMES.has(responseModel) && QODER_V41_FLASH_REPLAY_NAMES.has(model))
}

/**
 * 把助手消息拆成上游要的三段，并决定**这条消息的推理能不能回放**。
 *
 * 回放的前提是 `message.source.replayState` 记着同一 provider、同一模型：Qoder 这条线路
 * 可以在 Auto / Ultimate / Qwen / DeepSeek / GLM / Kimi 之间随时切换，换过模型之后上一轮
 * 的思考就不属于当前模型。把它当作当前模型的思考回传，既是错误上下文，也白花 token，
 * 个别上游还会因此直接报错。没有来源标记的消息（旧版本插件写的、别的客户端写的）同样
 * 不回放 —— 我们不知道它来自谁，就不假装知道。
 *
 * 例外只有一种：推理风格示范。它不是模型自己的思考，信封里记的是本次请求的可见 id
 * （与上行 key 对不上），所以按「示范 + 可见 id 与本次请求一致」放行。
 */
function qoderAssistantContent(
  message: Message,
  model: string,
  replay: QoderReplayDiagnostics,
  requestedModel?: string,
): { content: string; toolCalls: QoderWireMessage[]; reasoning: string } {
  const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  const marked = response?.provider === PROVIDER_ID
    && Array.isArray(state?.blocks)
    && (qoderReplayModelMatches(response.model, model)
      || (response.kind === REASONING_SEED_SOURCE_KIND
        && typeof requestedModel === 'string'
        && response.model === requestedModel))
  const markedBlocks: unknown[] | undefined = marked ? (state!.blocks as unknown[]) : undefined
  const textParts: string[] = []
  const toolCalls: QoderWireMessage[] = []
  const reasoningParts: string[] = []
  let skippedForeign = false
  for (const [index, block] of message.content.entries()) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') textParts.push(sanitizeText(block.text))
    else if (block.type === 'reasoning') {
      if (markedBlocks === undefined) {
        skippedForeign = true
        continue
      }
      const marker = markedBlocks[index]
      if (marker === undefined || marker === null) {
        replay.skippedUnmarkedReasoning += 1
        continue
      }
      if (typeof block.text !== 'string' || block.text.trim() === '') {
        replay.skippedEmptyReasoning += 1
        continue
      }
      // 推理回放在带外字段：Qoder 用 reasoning_content 返回它，放进可见 content
      // 会污染后续轮次（pi-provider transform.ts 同一决定）。
      reasoningParts.push(sanitizeText(block.text))
    } else if (block.type === 'tool-call' && typeof block.name === 'string') {
      const id = typeof block.id === 'string' && block.id !== '' ? block.id : 'call_' + toolCalls.length
      toolCalls.push({
        id: qoderWireToolCallId(id),
        type: 'function',
        function: { name: block.name, arguments: toolCallArguments(block.arguments) },
      })
    }
  }
  if (skippedForeign) replay.skippedForeignReasoning += 1
  return { content: textParts.join(''), toolCalls, reasoning: reasoningParts.join('') }
}

// ---------------------------------------------------------------------------
// 请求 envelope
// ---------------------------------------------------------------------------

/** 线上请求需要的、而对话本身不携带的旋钮。 */
export interface QoderWireRequestOptions {
  /** 所选模型是否声明图片输入（\`is_vl\`）。 */
  supportsImages?: boolean
  /** 调用方没给输出上限时用的上限；通常取目录行的 \`defaultMaxTokens\`。 */
  defaultMaxTokens?: number
  /** 该模型是否推理模型（不是推理模型就一个思考字段都不发）。 */
  reasoning?: boolean
  /** 该模型声明的真实档位梯子；空 = 没有 effort 字段（toggle 形态或不推理）。 */
  reasoningEfforts?: readonly string[]
  /** 思考能否关闭（目录 \`thinking_config.disabled\`）。 */
  thinkingDisableable?: boolean
}

/** 出厂默认：不认图、不发思考字段、没有梯子。 */
export const DEFAULT_QODER_WIRE_REQUEST_OPTIONS: QoderWireRequestOptions = {
  supportsImages: false,
  reasoning: false,
  reasoningEfforts: [],
}

/**
 * 一行目录的线上旋钮（字段逐列复制只住在这一处；adapter 只加它自己的覆盖）。
 */
export function qoderRequestOptionsFor(
  entry: QoderModelEntry | undefined,
  overrides: { defaultMaxTokens?: number } = {},
): QoderWireRequestOptions {
  const base: QoderWireRequestOptions = entry === undefined
    ? { ...DEFAULT_QODER_WIRE_REQUEST_OPTIONS }
    : {
        supportsImages: entry.supportsImages,
        defaultMaxTokens: entry.defaultMaxTokens,
        reasoning: entry.reasoning,
        reasoningEfforts: entry.reasoningEfforts,
        thinkingDisableable: entry.thinkingDisableable,
      }
  return {
    ...base,
    ...(overrides.defaultMaxTokens === undefined ? {} : { defaultMaxTokens: overrides.defaultMaxTokens }),
  }
}

/**
 * 发到线上的思考控制（\`parameters\` 里的两个字段），或两个都不发。
 *
 * 逐字 pi-provider \`stream.ts\` 的语义（来源 \`@qoder-ai/qodercli\`）：
 *
 * - 模型不是推理模型 → 一个字段都不发；
 * - 推理模型但调用方没选档位 → \`enable_thinking: false\`（不默认让它想——
 *   想了更慢更费额度，用户没要求）；
 * - 调用方选了档位：收敛到模型真实梯子（types.ts 的 convergeQoderEffort）；
 *   梯子是 effort 形态才发 \`reasoning_effort\`，toggle 形态只发开关；
 *   收敛到 \`none\`（或模型说思考可关而调用方要关）→ \`enable_thinking: false\`。
 */
export function resolveQoderThinking(
  requested: unknown,
  request: QoderWireRequestOptions,
): { enable_thinking: boolean; reasoning_effort?: string } | undefined {
  if (request.reasoning !== true) return undefined
  const requestedEffort = typeof requested === 'string' && requested.trim() !== '' ? requested.trim() : undefined
  if (requestedEffort === undefined) return { enable_thinking: false }
  const ladder = request.reasoningEfforts ?? []
  if (ladder.length === 0) {
    // toggle 形态：没有 effort 字段可发，只有开/关。
    return { enable_thinking: requestedEffort !== 'none' }
  }
  const converged = convergeQoderEffort(requestedEffort, ladder)
  if (converged === null) return { enable_thinking: false }
  if (converged === 'none') return { enable_thinking: false }
  return { enable_thinking: true, reasoning_effort: converged }
}

/**
 * 中和 Qoder 上游的品牌身份句检测。
 *
 * 受控 A/B（shuishuipingan/qoder2api-hub docs/risk-control-and-queueing.md §7）确认：
 * `You are <Brand>,` 与 `powered by <Brand>.` 会被上游判成第三方客户端，返回
 * `10605 / queueType:p1 / queueCount:0 / serviceAvailable:false`；这是硬拒绝伪装成
 * 排队，等待不会放行。DSH 的系统提示首句正好是
 * `You are an AI agent powered by DeepSeek Harness.`。
 *
 * 只做字符级最小中和：在紧跟品牌名的逗号/句号前插一个空格，品牌、语序与语义全部保留；
 * 自家品牌 Qoder 豁免，避免扰动普通请求的前缀缓存。函数是幂等的。
 */
export function neutralizeQoderIdentityPhrases(text: string): string {
  const brand = '([A-Z][A-Za-z0-9]*(?:[ -][A-Z0-9][A-Za-z0-9]*)*)'
  return text
    .replace(new RegExp('\\bYou are ' + brand + ',', 'g'), (match, name: string) =>
      name === 'Qoder' ? match : 'You are ' + name + ' ,')
    .replace(new RegExp('\\bpowered by ' + brand + '\\.', 'g'), (match, name: string) =>
      name === 'Qoder' ? match : 'powered by ' + name + ' .')
}

/** 对一条 wire 消息里的所有文本字段做身份句中转（内容、reasoning、内容块 text）。 */
function guardQoderWireMessage(message: QoderWireMessage): QoderWireMessage {
  const next: QoderWireMessage = { ...message }
  if (typeof next.content === 'string') next.content = neutralizeQoderIdentityPhrases(next.content)
  else if (Array.isArray(next.content)) {
    next.content = next.content.map((part) =>
      isRecord(part) && typeof part.text === 'string'
        ? { ...part, text: neutralizeQoderIdentityPhrases(part.text) }
        : part,
    )
  }
  for (const key of ['reasoning_content', 'reasoning'] as const) {
    if (typeof next[key] === 'string') next[key] = neutralizeQoderIdentityPhrases(next[key] as string)
  }
  return next
}

/**
 * 会话 id：稳定段来自账号+模型，会话段来自宿主给的 sessionId。
 * request_set_id 是按用户 turn 稳定的独立值，见 qoderRequestSetId。
 */
export function qoderSessionId(uid: string, modelKey: string, sessionId: string | undefined): string {
  const stablePart = createHash('sha256').update('qoder-session').update('\0' + uid).update('\0' + modelKey).digest('hex').slice(0, 16)
  return stablePart + '-' + (sessionId === undefined || sessionId.trim() === '' ? randomUUID() : sessionId.trim())
}

/**
 * 一个用户 turn 的稳定 request_set_id。
 *
 * 官方 SDK 在整个 agent turn 内复用同一个 requestSetId（工具步进不换），
 * 只在用户下一条消息时换新的；队列恢复也按这个 id 分组。这里用
 * sessionId + 最后一条 user 消息 id 生成确定性 UUID：同一轮所有步骤相同，
 * 不同轮/不同会话不同。没有 user 消息时退回会话级稳定值，不随工具结果变化。
 */
export function qoderRequestSetId(sessionId: string | undefined, messages: readonly Message[]): string {
  let lastUser: Message | undefined
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (message?.role === 'user'
      && !isToolResultMessage(message)
      && !message.content.some((block) => block.type === 'tool-result')) {
      lastUser = message
      break
    }
  }
  const messageId = typeof lastUser?.id === 'string' ? lastUser.id.trim() : ''
  const text = lastUser === undefined
    ? ''
    : lastUser.content
        .map((block) => block.type === 'text' && typeof block.text === 'string' ? block.text : '')
        .join('')
  const seed = 'qoder-request-set' + String.fromCharCode(0) + (sessionId?.trim() ?? '') + String.fromCharCode(0) + (messageId !== '' ? messageId : text)
  // 连 sessionId 都没有时只能每次生成一个；正常 DSH 请求一定有 sessionId。
  if (seed === 'qoder-request-set' + String.fromCharCode(0) + String.fromCharCode(0)) return randomUUID()
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = bytes.toString('hex')
  return hex.slice(0, 8) + '-' + hex.slice(8, 12) + '-' + hex.slice(12, 16)
    + '-' + hex.slice(16, 20) + '-' + hex.slice(20, 32)
}

/** 装配一份 RemoteChatAsk 的调用方材料。 */
export interface QoderChatRequestContext {
  /** 上行模型 key（\`X-Model-Key\` / \`model_config.key\`）。 */
  modelKey: string
  /** 目录行（\`model_config\` 的其余字段从这里还原成上游形状）。 */
  entry: QoderModelEntry | undefined
  /** 当前生效的 COSY 版本（\`business.version\` 填它，与官方 CLI 一致）。 */
  cosyVersion: string
  /** 同一用户轮次稳定的 business.begin_at。 */
  businessBeginAt?: number
  /** DSH 会话 id（缓存亲和的稳定段之外的那一段）。 */
  sessionId?: string
  /**
   * 推理回放的诊断累计（由本函数填入，调用方读回记账）。
   *
   * 建成出入参而不是返回值：这个函数的返回值是要签名的那份 body 字节，
   * 往里塞诊断字段会改变序列化结果。
   */
  replay?: QoderReplayDiagnostics
  /**
   * 当前账号的 uid（上游账号 id，\`Cosy-User\` 头用的同一个值）。
   *
   * 它进 \`session_id\` 的**稳定段**：同一段对话在同一个账号下要落在同一段会话上
   * （缓存亲和），换账号就必须换一段，否则两个账号的对话会串到同一段会话上去。
   * 缺 uid 时退回旧兜底（稳定段只由模型决定）——那是「我们只知道这么多」，
   * 不是编一个账号出来。
   */
  uid?: string | null
}

/**
 * 拼一份 RemoteChatAsk 请求体（**未编码**的 JSON 对象）。
 *
 * 字段集与取值逐字按 frozen fixture 的 \`body_raw\`（docs/qoder-line-plan.md §3.5）；
 * 顶层 \`system\` 与领头的 \`role:system\` 消息**都填**（官方 CLI 两处都填——
 * fixture 锁定；pi-provider 实测顶层字段被服务端忽略，填两份是无害的冗余）。
 *
 * 返回对象之后，调用方（adapter）**必须**用 \`JSON.stringify\` 串行化一次、
 * 拿那一份字节去编码+签名+发送：签名覆盖的是字节，任何中间的一道
 * parse/re-marshal 都会让签名的字节与发送的字节漂移。
 */
export function buildQoderChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  request: QoderWireRequestOptions,
  context: QoderChatRequestContext,
): Record<string, unknown> {
  const supportsImages = request.supportsImages === true
  const replay = context.replay ?? createQoderReplayDiagnostics()
  const messages: QoderWireMessage[] = []
  // 领头的 system 消息（顶层 system 字段服务端忽略，见文件头）。
  const system = leadingSystemText(options)
  if (system !== undefined) messages.push({ role: 'system', content: system })

  const conversation = nonSystemMessages(options)
  for (let index = 0; index < conversation.length; index++) {
    const message = conversation[index]!
    if (isToolResultMessage(message)) {
      // 并行工具调用会连着发好几条 tool 消息，中间夹一个 user 会断开这一串。
      // 整串扫完，图片收集起来，串后追加一条 user（pi-provider transform.ts 同一形状）。
      const imageBlocks: QoderWireMessage[] = []
      while (index < conversation.length && isToolResultMessage(conversation[index]!)) {
        const current = conversation[index]!
        const block = current.content[0]
        const callId = isRecord(block) && typeof block.toolCallId === 'string' ? block.toolCallId : ''
        messages.push({ role: 'tool', tool_call_id: qoderWireToolCallId(callId), content: toolResultText(current.content) })
        imageBlocks.push(...toolResultImageBlocks(current.content, images, supportsImages))
        index += 1
      }
      index -= 1
      if (imageBlocks.length > 0) messages.push({ role: 'user', content: imageBlocks })
      continue
    }
    if (message.role === 'assistant') {
      const { content, toolCalls, reasoning } = qoderAssistantContent(message, context.modelKey, replay, options.model)
      // 上游会丢掉 content 为 null 的 assistant 消息（pi-provider 注释逐字），
      // 于是后面的 tool 结果变成孤儿。有调用或推理但没可见文本时注入一个空格占位。
      const entry: QoderWireMessage = {
        role: 'assistant',
        content: content !== '' ? content : (toolCalls.length > 0 || reasoning !== '' ? ' ' : null),
      }
      if (reasoning !== '') Object.assign(entry, { [qoderReasoningDialect.outboundKey()]: reasoning })
      if (toolCalls.length > 0) entry.tool_calls = toolCalls
      if (entry.content !== null) messages.push(entry)
      continue
    }
    const content = qoderUserContent(message, images, supportsImages)
    if (typeof content === 'string' && content === '') continue
    messages.push({ role: 'user', content })
  }

  const entry = context.entry
  const modelKey = context.modelKey
  // 上游参数校验的硬上限：DSH 按旧模型元数据可能传 131072，这里必须钳回 32768，
  // 否则请求在到达模型前就被 400 拒绝；比上限小得多的请求保持原值。
  const outputLimit = Math.min(
    request.defaultMaxTokens ?? entry?.defaultMaxTokens ?? QODER_MAX_OUTPUT_TOKENS,
    QODER_MAX_OUTPUT_TOKENS,
  )
  const maxTokens = Math.max(1, Math.min(options.maxTokens ?? outputLimit, outputLimit))
  const tools = options.tools && options.tools.length > 0
    ? options.tools.map((tool) => ({
        type: 'function',
        function: { name: tool.name, description: tool.description, parameters: stripMetaSchema(tool.parameters) },
      }))
    : []
  // 出站前统一做身份句中转；必须在 recordId 之前，保证重试的字节稳定。
  for (let index = 0; index < messages.length; index++) {
    messages[index] = guardQoderWireMessage(messages[index]!)
  }
  const requestSetId = qoderRequestSetId(context.sessionId, options.messages)
  const requestId = randomUUID()

  const thinking = resolveQoderThinking(options.reasoningEffort, request)
  const parameters: Record<string, unknown> = { max_tokens: maxTokens }
  if (options.temperature !== undefined) parameters.temperature = options.temperature
  // DSH 的 GenerateOptions 没有 top_p，这里不发（fixture 里的 top_p 是合成构造器自己的输入）。
  if (thinking !== undefined) {
    parameters.enable_thinking = thinking.enable_thinking
    if (thinking.reasoning_effort !== undefined) parameters.reasoning_effort = thinking.reasoning_effort
  }

  const lastUserText = qoderBusinessName(options.messages)

  // 字段顺序按 fixture 的 lexical 序（它是签名覆盖的字节的一部分；顺序本身
  // 不影响服务端，但固定顺序让 fixture 对照与排障可读）。
  return {
    agent_id: 'agent_common',
    aliyun_user_type: '',
    business: {
      begin_at: context.businessBeginAt ?? Date.now(),
      id: requestSetId,
      name: lastUserText.substring(0, 30),
      product: 'cli',
      stage: 'start',
      type: 'agent',
      version: context.cosyVersion,
    },
    // 官方 fixture 的 chat_context 是 {}（infer-user-no-org.json）；pi-provider 填了
    // extra.modelConfig。按 fixture 发最小形态（计划 §9 风险 10）。
    chat_context: {},
    // 官方 SDK 把 chat_record_id 设为本次 request_id（唯一），不是请求内容哈希。
    chat_record_id: requestId,
    chat_task: 'FREE_INPUT',
    custom_model: null,
    is_reply: true,
    is_retry: false,
    messages,
    // model_config 还原成上游形状（fixture 的 model_config 字段集）。
    model_config: {
      key: modelKey,
      format: 'openai',
      source: entry?.source ?? 'system',
      enable: true,
      display_name: entry?.name ?? modelKey,
      is_vl: entry?.supportsImages === true,
      is_reasoning: entry?.reasoning === true,
      max_input_tokens: entry?.defaultContextWindow ?? 0,
    },
    parameters,
    request_id: requestId,
    request_set_id: requestSetId,
    // 稳定段 = 账号 + 模型（见 {@link qoderSessionId}）。uid 缺失时退回旧兜底。
    session_id: qoderSessionId(context.uid ?? '', modelKey, context.sessionId),
    session_type: 'qodercli',
    source: 1,
    stream: true,
    // 顶层 `system` 服务端实测忽略，真正生效的是领头 `role:system` 消息。
    // 两份都发会让大系统提示的请求体接近翻倍，把请求推进上游的托管排队通道
    // （2026-12 真机：33K 提示 + 工具时 encoded body 约 106KB，稳定 10605/p1；
    // 只留消息里那份后恢复）。保留字段形状，但不再重复正文。
    system: '',
    task_id: 'common',
    tools,
    version: '3',
  }
}

/** business.name 使用本轮最后一条用户文本的前 30 字符。 */
export function qoderBusinessName(messages: GenerateOptions['messages']): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]!.role !== 'user') continue
    const content = messages[i]!.content
    const text = typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? content.map((part) => (isRecord(part) && typeof part.text === 'string' ? part.text : '')).join('')
        : ''
    return text.substring(0, 30)
  }
  return ''
}

// ---------------------------------------------------------------------------
// Usage
// ---------------------------------------------------------------------------

/** 一帧 usage 读下来的归一化结果。 */
export interface QoderParsedUsage {
  /** 端点的聚合 prompt 计数（缓存拆分前）。 */
  promptTokens: number
  /** 未命中输入，与两个缓存桶互斥。 */
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

/** 一帧 usage 的缓存读入量，按 {@link QODER_CACHE_READ_FIELD_ORDER} 逐条走。 */
export function readQoderCacheReadTokens(usage: Record<string, unknown>): number {
  for (const path of QODER_CACHE_READ_FIELD_ORDER) {
    const value = numberAtPath(usage, path)
    if (value !== undefined) return value
  }
  return 0
}

/**
 * 归一化一帧 \`usage\` 到 DSH 的互斥计数。
 *
 * Qoder 遵循 OpenAI 语义：\`prompt_tokens\` **含** \`cached_tokens\`，所以缓存两桶
 * 从聚合里减回去（pi-provider \`stream.ts\` 的同一减法）。\`cacheable_tokens\` 是容量
 * 指标而不是写入计数（首轮写入时它也是 0），**不**映射到 cacheWrite。
 *
 * \`usage.credits\` / \`billable\`（Qoder 的计费字段）不进 DSH 的 TokenUsage——
 * 它没有对应的格子，而订阅单价未公开，折成金额是编造（计划 §5）。
 */
export function parseQoderUsage(raw: unknown): QoderParsedUsage | undefined {
  if (!isRecord(raw)) return undefined
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined
  const promptTokens = numberOr(raw.prompt_tokens, 0)
  const cacheRead = readQoderCacheReadTokens(raw)
  const cacheWrite = optionalNumber(details?.cache_write_tokens) ?? 0
  const outputDetails = isRecord(raw.completion_tokens_details) ? raw.completion_tokens_details : undefined
  return {
    promptTokens,
    inputTokens: Math.max(0, promptTokens - cacheRead - cacheWrite),
    outputTokens: numberOr(raw.completion_tokens, 0),
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    reasoningTokens: numberOr(outputDetails?.reasoning_tokens, 0),
  }
}

// ---------------------------------------------------------------------------
// 信封 SSE 解析
// ---------------------------------------------------------------------------

interface PendingToolCall {
  blockIndex: number
  id: string
  name: string
  arguments: string
  started: boolean
}

/** 一条 Qoder 流式响应的累计状态。 */
export interface QoderStreamState {
  blocks: OutboundContentBlock[]
  /**
   * 本次请求的上行模型 key，写进 `finish.replayState` 用于下一轮的回放判定。
   *
   * 用**上行 key** 而不是用户可见的模型 id：换模型时它一定变（这正是我们要拦的），
   * 而上游改名时它也不匹配 —— 不匹配的代价是「不回放」，比把别的模型的思考当自己的
   * 回放出去安全得多。
   */
  replayModel: string | null
  current: OpenTextBlock | null
  /** wire tool index -> 累计中的调用。 */
  toolCalls: Map<number, PendingToolCall>
  hasContent: boolean
  hasToolCall: boolean
  finishReason: string | null
  /** 终止依据到了（\`[DONE]\` 任一形态或 \`event:finish\`）。 */
  done: boolean
  /** 终止 chunks 已经发出过。 */
  finished: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
  sawUsage: boolean
}

interface OpenTextBlock {
  index: number
  type: 'text' | 'reasoning'
  text: string
}

export function createQoderStreamState(modelKey?: string): QoderStreamState {
  return {
    blocks: [],
    replayModel: modelKey ?? null,
    current: null,
    toolCalls: new Map(),
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    done: false,
    finished: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    sawUsage: false,
  }
}

function closeCurrent(state: QoderStreamState): StreamChunk[] {
  const current = state.current
  if (current === null) return []
  const { index, type, text } = current
  const block: OutboundContentBlock = { type, text }
  state.blocks[index] = block
  state.current = null
  return [{ type: 'block-end', index, block }]
}

function closeToolCalls(state: QoderStreamState): StreamChunk[] {
  const out: StreamChunk[] = []
  for (const [wireIndex, call] of [...state.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
    if (!call.started || call.name === '') {
      // 整条流都没给 name：丢弃这次调用，绝不把空 name 写进会话。
      state.toolCalls.delete(wireIndex)
      continue
    }
    const block: OutboundContentBlock = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: call.arguments === '' ? '{}' : call.arguments,
    }
    state.blocks[call.blockIndex] = block
    out.push({ type: 'block-end', index: call.blockIndex, block })
    state.toolCalls.delete(wireIndex)
  }
  return out
}

function openTextBlock(
  state: QoderStreamState,
  type: 'text' | 'reasoning',
): { chunks: StreamChunk[]; block: OpenTextBlock } {
  const out = closeCurrent(state)
  const index = state.blocks.length
  const block: OpenTextBlock = { index, type, text: '' }
  state.current = block
  state.blocks.push({ type, text: '' })
  out.push({ type: 'block-start', index, blockType: type })
  return { chunks: out, block }
}

function appendTextDelta(
  state: QoderStreamState,
  type: 'text' | 'reasoning',
  text: string,
): StreamChunk[] {
  const out: StreamChunk[] = [...closeToolCalls(state)]
  let block = state.current
  if (block === null || block.type !== type) {
    const opened = openTextBlock(state, type)
    out.push(...opened.chunks)
    block = opened.block
  }
  block.text += text
  state.hasContent = true
  out.push(
    type === 'reasoning'
      ? { type: 'reasoning-delta', index: block.index, text }
      : { type: 'text-delta', index: block.index, text },
  )
  return out
}

function openToolCall(
  state: QoderStreamState,
  entry: Record<string, unknown>,
  wireIndex: number,
): { chunks: StreamChunk[]; call: PendingToolCall } {
  const out = closeCurrent(state)
  const blockIndex = state.blocks.length
  const fn = isRecord(entry.function) ? entry.function : undefined
  const call: PendingToolCall = {
    blockIndex,
    id: asString(entry.id) ?? 'call_' + wireIndex,
    name: asString(fn?.name) ?? '',
    arguments: '',
    started: false,
  }
  state.blocks.push({ type: 'tool-call', id: toToolCallId(call.id), name: call.name, arguments: '' })
  state.toolCalls.set(wireIndex, call)
  return { chunks: out, call }
}

function applyToolDelta(entry: Record<string, unknown>, state: QoderStreamState): StreamChunk[] {
  const wireIndex = typeof entry.index === 'number' ? entry.index : 0
  const fn = isRecord(entry.function) ? entry.function : undefined
  const out: StreamChunk[] = []

  let call = state.toolCalls.get(wireIndex)
  const incomingId = asString(entry.id)
  // 网关在流第二个并行调用时省略 `index`（或重复 `0`）会把两次调用并进同一个块：
  // 后到的 id/name 覆盖先前的，两段参数碎片还会拼成 `{...}{...}` —— 那不是 JSON。
  // 已经定下的 id 之后又来了不同的非空 id，就是一次新调用：这里先把被顶掉的那次
  // 结清（与 closeToolCalls 同一套 id 归一化），新调用再另开自己的块。
  if (call !== undefined && incomingId !== undefined && call.id !== 'call_' + wireIndex && incomingId !== call.id) {
    // 没有 name 的调用从未对宿主可见（见下方延迟 block-start）；被顶掉时也不要
    // 补一个空名 block-end，否则会写出一条无法匹配工具结果的 tool/call。
    if (call.started && call.name !== '') {
      const closedBlock: OutboundContentBlock = {
        type: 'tool-call',
        id: toToolCallId(call.id),
        name: call.name,
        arguments: call.arguments === '' ? '{}' : call.arguments,
      }
      state.blocks[call.blockIndex] = closedBlock
      out.push({ type: 'block-end', index: call.blockIndex, block: closedBlock })
    }
    state.toolCalls.delete(wireIndex)
    call = undefined
  }
  if (call === undefined) {
    const opened = openToolCall(state, entry, wireIndex)
    out.push(...opened.chunks)
    call = opened.call
  } else {
    if (call.id === 'call_' + wireIndex) {
      const id = asString(entry.id)
      if (id !== undefined) call.id = id
    }
    const name = asString(fn?.name)
    if (name !== undefined && name !== '') call.name = name
  }

  // 参数碎片逐字拼接，调用完整后才解析一次（模型产出的证据不在中途改写）。
  const argsDelta = asString(fn?.arguments) ?? ''
  if (argsDelta !== '') call.arguments += argsDelta

  // name 未到就不要先发 block-start：宿主会把空 name 固化成一条 `tool/call`，
  // 之后即使补到 name 也改不回那条会话事件（真机：progress_update 重试被写成
  // name=""、callId=""，随后 v4 校验因工具结果无法匹配而整轮失败）。
  // 先缓存参数，等 name 到了再把完整参数一次发出去。
  if (!call.started) {
    if (call.name === '') return out
    call.started = true
    state.hasToolCall = true
    state.hasContent = true
    state.blocks[call.blockIndex] = {
      type: 'tool-call',
      id: toToolCallId(call.id),
      name: call.name,
      arguments: call.arguments === '' ? '{}' : call.arguments,
    }
    out.push({ type: 'block-start', index: call.blockIndex, blockType: 'tool-call' })
    out.push({
      type: 'tool-call-delta',
      index: call.blockIndex,
      id: toToolCallId(call.id),
      name: call.name,
      argumentsDelta: call.arguments,
    })
    return out
  }
  if (argsDelta !== '' || out.length > 0) {
    out.push({
      type: 'tool-call-delta',
      index: call.blockIndex,
      id: toToolCallId(call.id),
      ...(call.name === '' ? {} : { name: call.name }),
      argumentsDelta: argsDelta,
    })
  }
  return out
}

/**
 * 喂一行 SSE。
 *
 * 信封形状（qodercli2api §7，pi-provider \`stream.ts\` 同一读法）：
 *
 * - \`data:{"headers":{…},"body":"<inner JSON string>","statusCodeValue":200}\`：
 *   \`body\` 再解析一次得到 OpenAI \`chat.completion.chunk\`；
 * - \`statusCodeValue != 200\` 是**错误信封**，转成 LlmError 抛出；
 * - \`[DONE]\` 两种形态都结束：裸 \`data:[DONE]\` 与信封 \`body:"[DONE]"\`；
 * - \`event:finish\` 是权威终止事件（它自己的 data 里是耗时统计，不是内容）；
 * - 心跳与其它 \`event:\` 帧不产生任何 chunk（调用方在字节层喂看门狗）。
 */
export function processQoderStreamLine(line: string, state: QoderStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished) return []
  if (trimmed === 'event:finish' || trimmed.startsWith('event:finish ')) {
    state.done = true
    return closeQoderStream(state)
  }
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '[DONE]') {
    state.done = true
    return closeQoderStream(state)
  }
  if (payload === '') return []

  const envelope = safeJsonParse(payload)
  if (!isRecord(envelope)) return []

  // 错误信封：状态非 200 的外层。**信封层与 body 里的事实一起参与分类**——
  // 上游把「排队中」（403 + RESOURCE_LIMIT / REOSURCE_LIMIT）这些事实放在哪一层并不确定，
  // 且 statusCodeValue 也可能是缺失的（只靠 statusCode: "FORBIDDEN" 或内层业务码报错）。
  const statusCode = optionalNumber(envelope.statusCodeValue) ?? statusFromQoderText(envelope.statusCode)
  if (statusCode !== undefined && statusCode !== 200) {
    throw classifyQoderEnvelopeFailure(statusCode, envelope)
  }

  const rawBody = envelope.body
  const innerStr = asString(rawBody)
  // 信封包着的 [DONE]（qodercli2api §7 明确它有这一形态）。
  if (innerStr === '[DONE]') {
    state.done = true
    return closeQoderStream(state)
  }
  const parsedInner = innerStr !== undefined
    ? (innerStr === '' ? undefined : safeJsonParse(innerStr))
    : rawBody
  if (!isRecord(parsedInner)) return []
  const inner = parsedInner

  const out: StreamChunk[] = []

  // 内层也可能直接是错误载荷（外层 statusCodeValue 仍是 200，但 inner 自身或 inner.error
  // 带着排队 / 额度 / 登录过期等业务事实，且没有 choices 与 usage）。
  const errorPayload = isRecord(inner.error) ? inner.error : undefined
  const hasStreamPayload = Array.isArray(inner.choices) || isRecord(inner.usage)
  if (errorPayload !== undefined || !hasStreamPayload) {
    const innerFacts = qoderFailureFacts([envelope, inner])
    const innerStatus = inferQoderStatusFromFacts(innerFacts)
    if (
      innerStatus !== undefined
      || isQoderQuotaExhausted(innerFacts, undefined)
      || isQoderResourceLimited(innerFacts, undefined)
    ) {
      const detailText = innerStr ?? JSON.stringify(inner)
      throw classifyQoderFailureFacts(innerStatus, detailText.trim().slice(0, MAX_FAILURE_DETAIL_LENGTH), innerFacts)
    }
    if (errorPayload !== undefined) {
      throw new LlmError(
        PROVIDER_NAME + ' stream error: ' + (asString(errorPayload.message) ?? 'unknown error'),
        isContextOverflow(errorPayload) ? CONTEXT_OVERFLOW_CODE : 'PROVIDER_ERROR',
      )
    }
  }

  // usage 先记账：端点把它放在最后一帧，而那帧可能同时带 finish_reason。
  const usage = parseQoderUsage(inner.usage)
  if (usage !== undefined) {
    state.sawUsage = true
    state.inputTokens = usage.inputTokens
    state.cacheReadTokens = usage.cacheReadTokens
    state.cacheWriteTokens = usage.cacheWriteTokens
    state.outputTokens = usage.outputTokens
    state.reasoningTokens = usage.reasoningTokens
  }

  const choices: unknown[] = Array.isArray(inner.choices) ? inner.choices : []
  const choice = isRecord(choices[0]) ? choices[0] : undefined
  const delta = choice !== undefined && isRecord(choice.delta) ? choice.delta : undefined

  if (delta !== undefined) {
    qoderReasoningDialect.observe(delta)
    const reasoning = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoning !== undefined && reasoning !== '') {
      out.push(...appendTextDelta(state, 'reasoning', sanitizeText(reasoning)))
    }
    const content = asString(delta.content)
    if (content !== undefined && content !== '') {
      out.push(...appendTextDelta(state, 'text', sanitizeText(content)))
    }
    const toolDeltas: unknown[] = Array.isArray(delta.tool_calls) ? delta.tool_calls : []
    for (const entry of toolDeltas) {
      if (!isRecord(entry)) continue
      out.push(...applyToolDelta(entry, state))
    }
  }

  const finish = choice === undefined ? undefined : asString(choice.finish_reason)
  if (finish !== undefined && finish !== '') {
    state.finishReason = finish
    // 块在这里收；usage 与 finish 由 closeQoderStream 各发一次，usage 永远在 finish 前。
    out.push(...closeCurrent(state))
    out.push(...closeToolCalls(state))
  }

  return out
}

/** 一次应答的 DSH 记账（缓存字段为 0 时省略）。 */
export function qoderStreamTokenUsage(state: QoderStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
    ...(state.reasoningTokens > 0 ? { reasoningTokens: state.reasoningTokens } : {}),
  }
}

function finishReasonFor(state: QoderStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  if (reason === 'length' || reason === 'max_tokens') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_calls' || reason === 'function_call') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/**
 * 冲刷所有打开的块，然后发 usage 与终止 finish。
 *
 * 顺序是硬要求：DSH 在 \`finish\` 上结算一次调用，之后到达的 usage 永远入不了账。
 */
export function closeQoderStream(state: QoderStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = [...closeCurrent(state), ...closeToolCalls(state)]
  if (state.sawUsage) out.push({ type: 'usage', usage: qoderStreamTokenUsage(state) })
  const replay = qoderReplayState(state)
  out.push({ type: 'finish', reason: finishReasonFor(state), ...(replay === undefined ? {} : { replayState: replay }) })
  return out
}

/**
 * 这条助手消息的来源标记：只有它能让下一轮判断「这些思考是不是当前模型的」。
 *
 * `blocks` 与消息内容**按索引对齐**：推理块占位为 `{}`，其余为 `null`。没有可对齐的块序
 * 就不写标记（而不是写一个空数组）：空数组会让回放侧以为「每个块都没标记」，
 * 而缺少标记本来就会被跳过 —— 两种情形该有不同的计数。
 */
function qoderReplayState(state: QoderStreamState): { response: unknown; blocks: unknown[] } | undefined {
  if (state.replayModel === null) return undefined
  if (!state.blocks.some(block => block.type === 'reasoning')) return undefined
  return {
    response: { provider: PROVIDER_ID, model: state.replayModel, form: 'plaintext' },
    blocks: state.blocks.map(block => (block.type === 'reasoning' ? {} : null)),
  }
}

/**
 * 没有终止事件的流是被截断的回复，不是一份完整答案。
 */
export function assertQoderStreamComplete(state: QoderStreamState): void {
  if (!state.done && state.finishReason === null) {
    throw new LlmError(PROVIDER_NAME + ' stream ended before its terminal event', 'PROVIDER_ERROR')
  }
}

// ---------------------------------------------------------------------------
// 失败分类
// ---------------------------------------------------------------------------

/** 错误体里引用回消息的最大长度。 */
const MAX_FAILURE_DETAIL_LENGTH = 600

/**
 * 上游「资源不足 / 排队中」的业务码与 subCode。
 *
 * 上游把它作为 **HTTP 200 + SSE 错误信封** 送达（\`statusCodeValue: 403\`），
 * body 里带着 403 → 10605 的码链、\`subCode: RESOURCE_LIMIT\`、排队人数与
 * \`retryAfterSeconds\`。它描述的是**上游容量**，不是凭据——把它分类成 AUTH
 * 会把用户引向「重建令牌 / 重新登录」的死路，而那把令牌根本没坏。
 */
export const QODER_ERROR_RESOURCE_LIMIT = '10605'

/** 上游排队时的 subCode（与 {@link QODER_ERROR_RESOURCE_LIMIT} 成对出现）。 */
export const QODER_ERROR_SUB_RESOURCE_LIMIT = 'RESOURCE_LIMIT'

/** 上游排队 subCode 的已知拼写变体（上游历史报文偶现 `REOSURCE_LIMIT`）。 */
export const QODER_ERROR_SUB_RESOURCE_LIMIT_TYPO = 'REOSURCE_LIMIT'

const RESOURCE_LIMIT_SUB_CODES: ReadonlySet<string> = new Set([
  QODER_ERROR_SUB_RESOURCE_LIMIT,
  QODER_ERROR_SUB_RESOURCE_LIMIT_TYPO,
  'QUEUE_LIMIT',
  'MODEL_QUEUE',
  'CAPACITY_LIMIT',
])

/**
 * 上游「额度用尽」的业务码（另一种 403，body 里带 `pricingUrl`）。
 *
 * 它与排队是**两回事**：排队等一会儿就好，额度用尽只能等周期重置或加购。
 */
export const QODER_ERROR_QUOTA_EXCEEDED = '112'

/**
 * 上游「每日额度用尽」的业务码（403，`Billing daily count exceeded`）。
 *
 * 每日额度会按上游的周期重置；它与 112 一样只影响本次请求，不代表凭据失效。
 * 归 AUTH 会把仍然有效的登录态误标成「需重新登录」。
 */
export const QODER_ERROR_DAILY_QUOTA_EXCEEDED = '110'

/**
 * 一次失败里上游报出来的事实（信封层与 body 层都扫，所以字段在哪一层都不丢）。
 *
 * 这些字段是上游自己的词汇：`queueCount` / `retryAfterSeconds` /
 * `serviceAvailable` / `isQueued` 描述的是上游当下的容量状态。
 */
export interface QoderFailureFacts {
  /** 出现过的业务码（字符串化；码链可能不止一个，如 403 → 10605）。 */
  codes: string[]
  /** 出现过的 subCode。 */
  subCodes: string[]
  /** 收集到的错误消息文本（用于识别未带标准 subCode 的排队/容量提示）。 */
  messages?: string[]
  /** 排队人数（上游报「前面还有多少人在等」）。 */
  queueCount?: number
  /** 上游建议的重试等待秒数。 */
  retryAfterSeconds?: number
  /** 上游报的服务可用性。 */
  serviceAvailable?: boolean
  /** 上游报「本次请求被排队」。 */
  isQueued?: boolean
  /** 被排队的模型 key（上游的模型标识，不是 DSH 的公开 id）。 */
  modelKey?: string
  /** 额度用尽时的购买页。 */
  pricingUrl?: string
  /** 额度用尽时的升级页。 */
  upgradeUrl?: string
  /** 上游报「额度已用尽」。 */
  quotaExceeded?: boolean
}

/** 事实扫描的深度与节点上限：上游的错误体很小，但别让它变成一次无界的走树。 */
const FAILURE_FACT_MAX_DEPTH = 8
const FAILURE_FACT_MAX_NODES = 240

/** 一个码字段的值（字符串或数字）转成字符串。 */
function qoderCodeText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

/** 一个 URL 字段的值。 */
function qoderUrlText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

/** 信封外层 `statusCode` 文本或数字到 HTTP 状态码的映射。 */
function statusFromQoderText(value: unknown): number | undefined {
  const num = optionalNumber(value)
  if (num !== undefined && num >= 100 && num <= 599) return Math.trunc(num)
  if (typeof value !== 'string') return undefined
  const upper = value.trim().toUpperCase()
  switch (upper) {
    case 'OK':
      return 200
    case 'BAD_REQUEST':
      return 400
    case 'UNAUTHORIZED':
      return 401
    case 'FORBIDDEN':
      return 403
    case 'NOT_FOUND':
      return 404
    case 'TOO_MANY_REQUESTS':
      return 429
    case 'INTERNAL_SERVER_ERROR':
      return 500
    case 'BAD_GATEWAY':
      return 502
    case 'SERVICE_UNAVAILABLE':
      return 503
    case 'GATEWAY_TIMEOUT':
      return 504
    default:
      return undefined
  }
}

/** 从内层业务码推断隐含的 HTTP 状态码（当外层 statusCodeValue 仍是 200 或缺失时）。 */
function inferQoderStatusFromFacts(facts: QoderFailureFacts): number | undefined {
  for (const code of facts.codes) {
    if (code === '401' || code === '403' || code === '404' || code === '429' || code === '500' || code === '502' || code === '503' || code === '504') {
      return Number(code)
    }
  }
  if (facts.codes.includes(QODER_ERROR_LOGIN_EXPIRED)) return 401
  return undefined
}

/**
 * 扫一遍上游的失败载荷，把认得的字段收成事实。
 *
 * 为什么要扫而不是只取顶层：上游把这几个字段放在**不同层**（信封外层 / body /
 * body 里的 error / data / detail 对象，且其中某层还可能是再次 JSON.stringify 的字符串），
 * 而码是**一条链**（403 → 10605）。逐层找比猜位置可靠：猜错位置就等于把「排队」读成「凭据被拒」。
 */
export function qoderFailureFacts(roots: readonly unknown[]): QoderFailureFacts {
  const facts: QoderFailureFacts = { codes: [], subCodes: [], messages: [] }
  const budget = { nodes: FAILURE_FACT_MAX_NODES }
  for (const root of roots) collectQoderFailureFacts(root, facts, 0, budget)
  return facts
}

function collectQoderFailureFacts(
  node: unknown,
  facts: QoderFailureFacts,
  depth: number,
  budget: { nodes: number },
): void {
  if (depth > FAILURE_FACT_MAX_DEPTH || budget.nodes <= 0) return
  if (typeof node === 'string') {
    const trimmed = node.trim()
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      const parsed = safeJsonParse(trimmed)
      if (parsed !== undefined) {
        collectQoderFailureFacts(parsed, facts, depth + 1, budget)
      }
    }
    return
  }
  if (Array.isArray(node)) {
    for (const item of node) collectQoderFailureFacts(item, facts, depth + 1, budget)
    return
  }
  if (!isRecord(node)) return
  budget.nodes -= 1
  for (const [key, value] of Object.entries(node)) {
    switch (key) {
      case 'code':
      case 'errorCode':
      case 'error_code':
      case 'errCode':
      case 'err_code': {
        const text = qoderCodeText(value)
        if (text !== undefined && !facts.codes.includes(text)) facts.codes.push(text)
        break
      }
      case 'subCode':
      case 'sub_code':
      case 'subErrorCode':
      case 'sub_error_code': {
        const text = qoderCodeText(value)
        if (text !== undefined && !facts.subCodes.includes(text)) facts.subCodes.push(text)
        break
      }
      case 'queueCount':
      case 'queue_count':
      case 'queueSize':
      case 'queue_size':
      case 'waitingCount':
      case 'waiting_count':
        facts.queueCount ??= optionalNumber(value)
        break
      case 'retryAfterSeconds':
      case 'retry_after_seconds':
      case 'retryAfter':
      case 'retry_after':
        facts.retryAfterSeconds ??= optionalNumber(value)
        break
      case 'serviceAvailable':
      case 'service_available': {
        const b = optionalBoolean(value)
        if (b !== undefined) facts.serviceAvailable ??= b
        break
      }
      case 'isQueued':
      case 'is_queued':
      case 'queued': {
        const b = optionalBoolean(value)
        if (b !== undefined) facts.isQueued ??= b
        break
      }
      case 'modelKey':
      case 'model_key':
        facts.modelKey ??= qoderCodeText(value)
        break
      case 'pricingUrl':
      case 'pricing_url':
        facts.pricingUrl ??= qoderUrlText(value)
        break
      case 'upgradeUrl':
      case 'upgrade_url':
        facts.upgradeUrl ??= qoderUrlText(value)
        break
      case 'isQuotaExceeded':
      case 'is_quota_exceeded':
      case 'quotaExceeded':
      case 'quota_exceeded': {
        const b = optionalBoolean(value)
        if (b !== undefined) facts.quotaExceeded ??= b
        break
      }
      case 'message':
      case 'msg':
      case 'errorMessage':
      case 'error_message':
      case 'rawMessage':
      case 'raw_message':
      case 'reason': {
        if (typeof value === 'string' && value.trim() !== '') {
          facts.messages ??= []
          facts.messages.push(value.trim())
        }
        break
      }
      default:
        break
    }
    collectQoderFailureFacts(value, facts, depth + 1, budget)
  }
}

/**
 * 文本里是否明确指出了「当前模型暂时不可用」。
 *
 * 上游还有一类未带 `RESOURCE_LIMIT` 结构字段的 403：文案只说模型暂时不可用、
 * 请稍后重试。它是容量 / 模型可用性问题，不是凭据被拒——归 AUTH 会让有额度的
 * 账号被提示重新登录，也失去切换到同线路其它模型的机会。
 *
 * 只认带 model / service / upstream 或「模型 / 服务 / 上游」限定的措辞，
 * 不拿一句泛泛的 `try again later` 改写普通 403（登录失效的文案也可能这么说）。
 */
const QODER_MODEL_UNAVAILABLE_WORDING =
  /\bmodel\b[^"\\\n]{0,48}\b(?:temporarily\s+)?(?:unavailable|not\s+available|busy)\b|\b(?:service|upstream)\b[^"\\\n]{0,32}\b(?:temporarily\s+)?unavailable\b|(?:模型|服务|上游)[^"\\\n]{0,24}(?:暂不可用|暂时不可用|不可用|繁忙|暂忙)/i

/** 文本里是否明确指出了排队 / 资源不足（不含笼统的 rate limit，免得改写普通 429）。 */
function hasQoderQueueWording(text: string): boolean {
  return /RESO?URCE_LIMIT|REOSURCE_LIMIT|\b10605\b|queueCount|queue_count|isQueued|is_queued|正在排队|排队等待|模型排队|queue(?:d|ing)\b/i.test(text)
}

/**
 * 上游是不是在说「资源不足 / 排队中」。
 *
 * 认两种凭据：上游**点名**的（`RESOURCE_LIMIT` / `REOSURCE_LIMIT` / 10605）与 403 搭配的容量信号
 * （服务不可用 / 这次在排队 / 前面排了人 / 消息明说排队）。点名的凭据压过状态码——429 带上
 * RESOURCE_LIMIT 说的是「上游没容量」，不是「这个账号被限流」（与 kimi-code 把
 * 「引擎过载」从 429 里分出来是同一判断）；只有排队人数这种弱信号时，429 的含义
 * 不变，号池照旧冷却账号并轮转。
 */
export function isQoderResourceLimited(
  facts: QoderFailureFacts,
  status: number | undefined,
  detail = '',
): boolean {
  if (facts.subCodes.some((code) => RESOURCE_LIMIT_SUB_CODES.has(code.toUpperCase()))) return true
  if (facts.codes.some((code) => RESOURCE_LIMIT_SUB_CODES.has(code.toUpperCase()))) return true
  if (facts.codes.includes(QODER_ERROR_RESOURCE_LIMIT)) return true
  const combinedText = [detail, ...(facts.messages ?? [])].join(' ')
  if (/RESO?URCE_LIMIT|REOSURCE_LIMIT|\b10605\b/i.test(combinedText)) return true
  if (isQoderModelUnavailable(facts, status, detail)) return true
  if (status !== undefined && status !== 403) return false
  return facts.serviceAvailable === false
    || facts.isQueued === true
    || (facts.queueCount !== undefined && facts.queueCount > 0)
    || hasQoderQueueWording(combinedText)
}

/** 上游是否明确报告「当前模型暂时不可用」（403 且带模型级措辞）。 */
export function isQoderModelUnavailable(
  facts: QoderFailureFacts,
  status: number | undefined,
  detail = '',
): boolean {
  if (status !== 403) return false
  const combinedText = [detail, ...(facts.messages ?? [])].join(' ')
  return QODER_MODEL_UNAVAILABLE_WORDING.test(combinedText)
}

const QODER_QUEUE_FAILURE_MARKER = new WeakSet<LlmError>()

/**
 * 排队失败里上游报的结构化容量事实（queueCount / retryAfterSeconds / serviceAvailable）。
 *
 * 分类时只把它们写进 message，等待策略却要读回数字：从文案里再正则一次等于把同一事实
 * 解析两遍，且文案一改就静默失效。挂在 error 上比挂在代码里可靠。
 */
const QODER_QUEUE_FACTS = new WeakMap<LlmError, QoderFailureFacts>()

/** 判断一个 {@link LlmError} 是否是 Qoder 上游模型排队 / 资源不足引起的失败。 */
export function isQoderQueueFailure(error: unknown): boolean {
  if (!(error instanceof LlmError)) return false
  if (QODER_QUEUE_FAILURE_MARKER.has(error)) return true
  return error.code === 'SERVER' && /正在排队|RESOURCE_LIMIT|REOSURCE_LIMIT|10605/.test(error.message)
}

/** 一次排队失败里上游给出的容量事实（等待与轮询策略的输入）。 */
export interface QoderQueueHint {
  /** 上游建议的重试等待秒数。 */
  retryAfterSeconds?: number
  /** 上游报的排队人数。 */
  queueCount?: number
  /** 上游报的服务可用性。 */
  serviceAvailable?: boolean
  /** 上游报「本次请求被排队」。 */
  isQueued?: boolean
  /** 被排队的上游模型 key。 */
  modelKey?: string
}

/**
 * 从一次排队失败里取出上游给的容量事实。
 *
 * 不是排队失败返回 undefined（调用方据此保留原有分类）。是排队但没带结构化事实时返回
 * 空对象——「什么都没说」与「不是排队」是两件事，前者仍可按其它信号处理。
 */
export function qoderQueueHintOf(error: unknown): QoderQueueHint | undefined {
  if (!(error instanceof LlmError) || !isQoderQueueFailure(error)) return undefined
  const facts = QODER_QUEUE_FACTS.get(error)
  const hint: QoderQueueHint = {}
  if (facts?.retryAfterSeconds !== undefined) hint.retryAfterSeconds = facts.retryAfterSeconds
  if (facts?.queueCount !== undefined) hint.queueCount = facts.queueCount
  if (facts?.serviceAvailable !== undefined) hint.serviceAvailable = facts.serviceAvailable
  if (facts?.isQueued !== undefined) hint.isQueued = facts.isQueued
  if (facts?.modelKey !== undefined) hint.modelKey = facts.modelKey
  // 结构化事实没挂上时，LlmError 自己带的等待提示仍是上游说的数字。
  if (hint.retryAfterSeconds === undefined) {
    const after = (error as { providerRetryAfterMs?: unknown }).providerRetryAfterMs
    if (typeof after === 'number' && Number.isFinite(after) && after > 0) {
      hint.retryAfterSeconds = Math.ceil(after / 1000)
    }
  }
  return hint
}

/**
 * 本回合已经按上游建议等待过、仍然排队的最终失败。
 *
 * 归 PROVIDER_ERROR（这是上游容量，不是凭据），且**不再带** `providerRetryAfterMs`：等待
 * 已经在本回合内做过，SERVER 会被 DSH 默认策略再次自动重试，把整段等待重复多轮。文案要
 * 说清是「等过了仍然没容量」，而不是让用户以为一次都没试。
 */
export function qoderQueueExhaustedError(base: LlmError, attempts: number, waitedMs: number): LlmError {
  if (!(base instanceof LlmError)) return base
  const waited = Math.max(1, Math.round(waitedMs / 1000))
  const err = new LlmError(
    base.message + '（已按上游建议等待 ' + waited + ' 秒、重试 ' + attempts + ' 次，上游仍然没有容量）',
    'PROVIDER_ERROR',
  )
  QODER_QUEUE_FAILURE_MARKER.add(err)
  return err
}

/**
 * 上游是不是在说「额度用尽」。
 *
 * 认三种凭据：业务码 112 / 110，以及 403 搭配的额度信号（`isQuotaExceeded` / 购买页）。
 * 额度用尽不是「这个账号坏了」，所以它归 QUOTA 而不是 AUTH——它只能等周期重置或加购。
 */
function isQoderQuotaExhausted(facts: QoderFailureFacts, status: number | undefined): boolean {
  if (facts.codes.includes(QODER_ERROR_QUOTA_EXCEEDED)) return true
  if (facts.codes.includes(QODER_ERROR_DAILY_QUOTA_EXCEEDED)) return true
  if (status !== undefined && status !== 403) return false
  return facts.quotaExceeded === true || facts.pricingUrl !== undefined
}

/** 上游排队 / 资源不足的文案：说清「不是凭据问题」，并带上上游给的排队事实。 */
function qoderResourceLimitMessage(facts: QoderFailureFacts, status: number | undefined): string {
  const details: string[] = []
  const codes = [...facts.subCodes, ...facts.codes]
    .filter((code) => code !== '' && code !== String(status))
  if (codes.length > 0) details.push('code ' + codes.join(' / '))
  if (facts.queueCount !== undefined) details.push('队列 ' + facts.queueCount + ' 人')
  if (facts.retryAfterSeconds !== undefined) details.push('上游建议 ' + facts.retryAfterSeconds + ' 秒后再试')
  if (facts.modelKey !== undefined) details.push('modelKey ' + facts.modelKey)
  const tail = details.length === 0 ? '' : '：' + details.join('，')
  return PROVIDER_NAME + ' 上游资源不足，这个模型正在排队' + tail
    + '。这是上游容量问题，不是凭据问题——账号仍是登录状态，不需要重新登录；稍后重试即可。'
}

/** 上游模型级暂时不可用的文案：说清与额度 / 凭据无关，并说明会自动换模型。 */
function qoderModelUnavailableMessage(facts: QoderFailureFacts, status: number | undefined): string {
  const details: string[] = []
  const codes = [...facts.subCodes, ...facts.codes]
    .filter((code) => code !== '' && code !== String(status))
  if (codes.length > 0) details.push('code ' + codes.join(' / '))
  if (facts.modelKey !== undefined) details.push('modelKey ' + facts.modelKey)
  const tail = details.length === 0 ? '' : '：' + details.join('，')
  return PROVIDER_NAME + ' 当前模型暂时不可用' + tail
    + '。这不是账号或额度问题，不需要重新登录；本线路会先切换到其它已启用模型，稍后也可以重试。'
}

/** 上游额度用尽的文案：额度恢复前这一请求不会成功，并给出上游给的购买/升级页。 */
function qoderQuotaExhaustedMessage(facts: QoderFailureFacts, status: number | undefined): string {
  const details: string[] = []
  const codes = facts.codes.filter((code) => code !== '' && code !== String(status))
  if (codes.length > 0) details.push('code ' + codes.join(' / '))
  const url = facts.pricingUrl ?? facts.upgradeUrl
  if (url !== undefined) details.push(url)
  const tail = details.length === 0 ? '' : '：' + details.join('，')
  return PROVIDER_NAME + ' 额度已用尽，当前请求被上游拒绝' + tail
    + '。额度恢复之前这一请求不会成功；可以等周期重置，或在额度页升级套餐。'
}

/**
 * 把一次失败（非 2xx 响应，或信封里的错误状态）分类成 DSH failure。
 *
 * 错误码是 harness 的共享词汇而不是本线路自己的：号池认得 `AUTH`
 * （「这个账号必须重新登录」），而重试集合不会捡起一次套餐拒绝。
 * Qoder 的业务码各有归处：
 *
 * - `103`（重复 request_id）不是可安全自动重试的状态（qodercli2api §8 原话）；
 * - `105`（Login expired）归 AUTH；
 * - `10605` / `RESOURCE_LIMIT`（上游排队、资源不足）归 **SERVER**——它描述的是
 *   上游容量，换账号与重新登录都救不了，退避重试才有意义（与 kimi-code 的
 *   「引擎过载」同一判断：过载不是账号被限流，所以不借 RATE_LIMIT 的语义）；
 * - `112`（额度用尽，带 pricingUrl）归 **QUOTA**——额度恢复前这一请求不可能成功，
 *   而 DSH 正是用这个码显示「当前请求的额度已用尽」。
 *
 * 剩下认不出原因的 403 仍然归 AUTH：那时「凭据被拒」是上游最常见的那一种。
 * 但把一次排队误报成「API 密钥无效」会让人去重建一把根本没坏的令牌，
 * 所以上面两条必须先于它判掉。
 */
export function classifyQoderFailure(status: number, detail: string): LlmError {
  const trimmed = detail.trim().slice(0, MAX_FAILURE_DETAIL_LENGTH)
  return classifyQoderFailureFacts(status, trimmed, qoderFailureFacts([safeJsonParse(detail)]))
}

/**
 * 信封路径的失败分类。
 *
 * 上游把排队人数、`subCode` 这些事实放在**信封层**还是 body 里都可能（body 本身
 * 还是一段 JSON 字符串，要再解析一次），所以两处都扫：只读 body 会把「排队」读成
 * 「凭据被拒」。
 */
export function classifyQoderEnvelopeFailure(status: number, envelope: Record<string, unknown>): LlmError {
  const rawBody = envelope.body
  const bodyText = asString(rawBody) ?? (isRecord(rawBody) ? JSON.stringify(rawBody) : '')
  const trimmed = bodyText.trim().slice(0, MAX_FAILURE_DETAIL_LENGTH)
  return classifyQoderFailureFacts(status, trimmed, qoderFailureFacts([envelope, safeJsonParse(bodyText)]))
}

/** 事实齐了以后的那次判定（AUTH / QUOTA / SERVER 的先后是硬要求）。 */
function classifyQoderFailureFacts(
  status: number | undefined,
  detail: string,
  facts: QoderFailureFacts,
): LlmError {
  const suffix = detail === '' ? '' : ': ' + detail
  const code = facts.codes.length > 0 ? facts.codes[0] : undefined
  const options = status === undefined ? {} : { status }

  if (status === 401 || facts.codes.includes(QODER_ERROR_LOGIN_EXPIRED)) {
    return new LlmError(
      PROVIDER_NAME + ' rejected the credential (' + (status ?? 'no status')
        + (code === undefined ? '' : ', code ' + code) + '). Sign the account in again.' + suffix,
      'AUTH',
      options,
    )
  }
  if (isQoderQuotaExhausted(facts, status)) {
    return new LlmError(qoderQuotaExhaustedMessage(facts, status) + suffix, 'QUOTA', options)
  }
  if (isQoderModelUnavailable(facts, status, detail)) {
    const after = facts.retryAfterSeconds
    const err = new LlmError(
      qoderModelUnavailableMessage(facts, status) + suffix,
      'SERVER',
      after === undefined || after <= 0
        ? options
        : { ...options, providerRetryAfterMs: after * 1000 },
    )
    QODER_QUEUE_FAILURE_MARKER.add(err)
    QODER_QUEUE_FACTS.set(err, facts)
    return err
  }
  if (isQoderResourceLimited(facts, status, detail)) {
    // 上游自己给了等待秒数就照它说：交给 harness 的重试策略（超过本线路的
    // maxDelayMs 时 harness 就不再自动重试，直接把这条事实呈现给用户）。
    const after = facts.retryAfterSeconds
    const err = new LlmError(
      qoderResourceLimitMessage(facts, status) + suffix,
      'SERVER',
      after === undefined || after <= 0
        ? options
        : { ...options, providerRetryAfterMs: after * 1000 },
    )
    QODER_QUEUE_FAILURE_MARKER.add(err)
    QODER_QUEUE_FACTS.set(err, facts)
    return err
  }
  if (status === 403) {
    return new LlmError(
      PROVIDER_NAME + ' rejected the credential (' + status
        + (code === undefined ? '' : ', code ' + code) + '). Sign the account in again.' + suffix,
      'AUTH',
      options,
    )
  }
  if (code === QODER_ERROR_DUPLICATE_REQUEST_ID) {
    return new LlmError(
      PROVIDER_NAME + ' rejected a duplicated request id (code 103).' + suffix,
      'PROVIDER_ERROR',
      options,
    )
  }
  if (status === 418) {
    // 418 是上游的瞬时拒绝，与 5xx 同属传输层可重试故障：既不是凭据问题，也不是额度问题。
    // 归 SERVER 让重试策略用短退避重试；不要归 AUTH，那会让用户被提示重新登录。
    return new LlmError(
      PROVIDER_NAME + ' upstream is temporarily refusing requests (' + status + ').' + suffix,
      'SERVER',
      options,
    )
  }
  if (status === 429) {
    return new LlmError(PROVIDER_NAME + ' rate limit or plan limit (' + status + ').' + suffix, 'RATE_LIMIT', options)
  }
  if (status !== undefined && isHttpContextOverflow(status, detail)) {
    return new LlmError(
      PROVIDER_NAME + ' says the conversation no longer fits the model window.' + suffix,
      CONTEXT_OVERFLOW_CODE,
      options,
    )
  }
  if (status === 404) {
    return new LlmError(
      PROVIDER_NAME + ' does not know this model or route (' + status + ').' + suffix,
      'NOT_FOUND',
      options,
    )
  }
  if (status !== undefined && status >= 500) {
    return new LlmError(PROVIDER_NAME + ' upstream error (' + status + ').' + suffix, 'SERVER', options)
  }
  return new LlmError(
    PROVIDER_NAME + ' request failed (' + (status ?? 'no status') + ').' + suffix,
    'PROVIDER_ERROR',
    options,
  )
}
