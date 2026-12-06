import { createHash } from 'node:crypto'
import {
  LlmError,
  extractSystemText,
  formatMidConversationSystemReminder,
  formatToolUpdateNotice,
  leadingSystemEndIndex,
  midConversationUpdateToUserMessage,
  type ContentBlock,
  type FinishReason,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { toToolCallId } from '../../common/brand-compat.ts'
import { cleanOrphanedToolCalls } from '../../common/orphan-tool-calls.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow } from '../../common/context-overflow.ts'
import {
  NO_RESOLVED_IMAGES,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  imageBlockToInline,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import type { GlmReasoningEffort, GlmRegion } from '../../../shared/glm-coding-plan-contracts.ts'
import {
  CHAT_PATH_ANTHROPIC,
  DEFAULT_MAX_TOKENS,
  ERROR_CODE,
  PROVIDER_ID,
  PROVIDER_NAME,
  USER_AGENT,
  apiBaseForRegion,
  convergeGlmEffort,
} from './types.ts'

/**
 * Anthropic Messages 协议版本头。
 */
export const GLM_ANTHROPIC_VERSION = '2023-06-01'

/**
 * 本线路「这个选项在 Anthropic 面上送不出去」的稳定错误码。
 *
 * 语义与 harness 的 `HarnessError.code` 一致：稳定的机器可路由码，不要去解析 message。
 * 存在的理由是**不许静默忽略**——一个送不出去的选项如果被悄悄丢掉，用户看到的是一个
 * 「按默认设置跑」的回合，而不是一次能指认到具体选项的失败。
 */
export const UNSUPPORTED_OPTION_CODE = 'UNSUPPORTED_OPTION'

export type AnthropicBlock = Record<string, unknown>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback
}

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

function sanitizeText(text: string): string {
  return text.replace(/\0/g, '')
}

/**
 * Anthropic 面的完整 URL：`{模型面 base}{CHAT_PATH_ANTHROPIC}/v1/messages`。
 *
 * base 取 `./types.ts` 的 `apiBaseForRegion`（国际区 `https://api.z.ai`、国区
 * `https://open.bigmodel.cn`，都受 `DSH_GLM_*_API_HOST` 覆盖），路径前缀取同文件的
 * `CHAT_PATH_ANTHROPIC`。区域是**凭据的属性**，调用方必须传入该凭据所属的区域。
 */
export function glmAnthropicUrl(region: GlmRegion, env: NodeJS.ProcessEnv = process.env): string {
  return apiBaseForRegion(region, env) + CHAT_PATH_ANTHROPIC + '/v1/messages'
}

/**
 * Anthropic 面请求头，认证是**双头**且同值。
 */
export function glmAnthropicHeaders(
  apiKey: string,
  extra: Record<string, string> = {},
): Record<string, string> {
  const key = apiKey.trim()
  if (key === '') {
    throw new LlmError(
      PROVIDER_NAME + ' 的 Anthropic 面需要一把 Coding Plan API Key；空凭据不会变成一个能通过鉴权的请求。',
      'AUTH',
    )
  }
  return {
    'content-type': 'application/json',
    accept: 'text/event-stream',
    'user-agent': USER_AGENT,
    ...extra,
    'x-api-key': key,
    authorization: 'Bearer ' + key,
    'anthropic-version': GLM_ANTHROPIC_VERSION,
  }
}

/**
 * 把 DSH 的档位收敛到该模型真实接受的梯子上。
 *
 * 跨两套词汇表排名（`none`/`minimal`/`low`/`medium`/`high`/`xhigh`/`max` 与上游的三档
 * 一起排）之后取最近一档，平手向上取——与本仓库其余各线路的收敛一致，宁可多想一点，
 * 也不要少想。排名表在 `./types.ts` 的 `convergeGlmEffort()` 内，本文件不复制一份。
 */
export function glmEffortForLadder(
  ladder: readonly string[],
  requested: string | undefined | null,
): GlmReasoningEffort | null {
  if (ladder.length === 0) return null
  const value = (requested ?? '').trim()
  if (value === '') return null
  return convergeGlmEffort(value, ladder)
}

export interface GlmThinkingControl {
  fields: Record<string, unknown>
  /** 模型这次会不会思考。用于判断与思考互斥的选项（例如 temperature）。 */
  thinking: boolean
}

/**
 * 请求体里的思考控制字段：**开/关**由 `thinking.type` 说，**深度**由 `output_config.effort` 说。
 */
export function glmThinkingControl(
  ladder: readonly string[],
  requested: string | undefined | null,
  sendReasoningEffort: boolean = true,
  thinkingDisableable: boolean = false,
): GlmThinkingControl {
  // 关思考：只发 `thinking.type: disabled`，**不带** `output_config`——
  // 官方 GLM-5.2 那条 map 的 disabled 分支里没有 output_config。
  if (thinkingDisableable && isDisabledEffort(requested)) {
    return { fields: { thinking: { type: 'disabled' } }, thinking: false }
  }
  if (ladder.length === 0) return { fields: {}, thinking: false }
  const effort = glmEffortForLadder(ladder, requested)
  const fields: Record<string, unknown> = { thinking: { type: 'enabled' } }
  if (effort !== null && sendReasoningEffort) fields.output_config = { effort }
  return { fields, thinking: true }
}

/**
 * 调用方给的档位是不是「不要思考」。
 *
 * DSH 的规范写法是 `none`（见 `../qoder/mapper.ts`）；`disabled` 也认，
 * 因为官方规则集的 `reasoningLevel` 词汇里用的就是它。
 */
function isDisabledEffort(requested: string | undefined | null): boolean {
  const value = (requested ?? '').trim().toLowerCase()
  return value === 'none' || value === 'disabled'
}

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

function blockLabel(block: Record<string, unknown>): string {
  const attachment = isRecord(block.attachment) ? block.attachment : undefined
  return asString(attachment?.name) ?? asString(attachment?.attachmentId) ?? 'attached image'
}

function toolResultText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  return blocks.map((block) => {
    if (!isRecord(block)) return ''
    if (block.type === 'text' && typeof block.text === 'string') return sanitizeText(block.text)
    if (block.type === 'tool-result') return toolResultText(block.content)
    if (block.type === 'image') return '[image: ' + blockLabel(block) + ']'
    return ''
  }).join('')
}

/**
 * 一个工具结果的 `content`：纯文本走字符串，**带图**才走块数组。
 *
 * 返回 undefined 表示没有任何可内联的图，于是调用方发字节相同的纯文本字符串——
 * 一个普通工具结果在网上的形态不因为本文件而改变。
 */
function toolResultWireContent(
  blocks: unknown,
  images: ResolvedRequestImages,
): AnthropicBlock[] | undefined {
  if (!Array.isArray(blocks)) return undefined
  const out: AnthropicBlock[] = []
  let hasImage = false
  for (const block of blocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: sanitizeText(block.text) })
      continue
    }
    if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      if (inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)) {
        out.push({ type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } })
        hasImage = true
        continue
      }
      out.push({ type: 'text', text: unavailableImageText(block) })
      continue
    }
    if (block.type === 'tool-result') {
      const nested = toolResultWireContent(block.content, images)
      if (nested !== undefined) {
        hasImage = true
        out.push(...nested)
      }
    }
  }
  if (!hasImage) return undefined
  // Messages 线要求至少一个块，所以第一块不是文本时补一块空文本。
  if (out[0]?.type !== 'text') out.unshift({ type: 'text', text: '' })
  return out
}

function anthropicUserContent(message: Message, images: ResolvedRequestImages): AnthropicBlock[] {
  if (!Array.isArray(message.content)) return []
  const blocks: AnthropicBlock[] = []
  for (const block of message.content) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      const inline = imageBlockToInline(block, images)
      blocks.push(inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)
        ? { type: 'image', source: { type: 'base64', media_type: inline.mediaType, data: inline.data } }
        : { type: 'text', text: unavailableImageText(block) })
      continue
    }
    if (block.type === 'tool-result') {
      const withImages = toolResultWireContent(block.content, images)
      blocks.push({
        type: 'tool_result',
        tool_use_id: asString(block.toolCallId) ?? '',
        content: withImages ?? toolResultText(block.content),
        ...(block.isError === true ? { is_error: true } : {}),
      })
    }
  }
  const toolNotice = formatToolUpdateNotice(message.content)
  if (toolNotice !== '') {
    blocks.push({ type: 'text', text: formatMidConversationSystemReminder(toolNotice) })
  }
  return blocks
}

/** 签名思考块回放的来源绑定范围。 */
export interface GlmAnthropicReplayScope {
  readonly provider?: string
  readonly route?: string
  readonly model: string
}

function computeVisibleContentHash(blocks: unknown): string {
  if (!Array.isArray(blocks)) return ''
  const canonical = blocks.map((b) => {
    if (!isRecord(b)) return null
    const type = asString(b.type) ?? ''
    if (type === 'text' || type === 'reasoning') return [type, sanitizeText(asString(b.text) ?? '')]
    if (type === 'tool-call') {
      const raw = typeof b.arguments === 'string' ? b.arguments : safeStringify(b.arguments)
      return [type, asString(b.id) ?? '', asString(b.name) ?? '', raw]
    }
    return [type]
  })
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex').slice(0, 32)
}

/**
 * 仅当历史消息携带上游原发、带有效 `signature`（或 `redacted_thinking.data`）且
 * `provider/route/model/visibleContentHash` 全部精确匹配的 `replayState` 时，原样回放
 * 思考块以支持 GLM-5.2/5.3/5.4 的 Preserved / Interleaved Thinking（GLM-5.4 默认开启
 * `clear_thinking: false`，原样回放带签名思考块可维持跨轮推理连续性与前缀缓存命中率）；
 * 任何无签名或跨模型/跨线路/已被改写的块一律静默跳过，绝不发出无签名 thinking 块引发 400。
 */
function replayedGlmThinkingBlock(
  message: Message,
  index: number,
  expectedScope?: GlmAnthropicReplayScope,
  block?: Record<string, unknown>,
): AnthropicBlock | undefined {
  if (expectedScope === undefined) return undefined
  const source = message.source
  if (source === undefined || source === null || !isRecord(source)) return undefined
  if (source.provider && source.provider !== PROVIDER_ID && source.provider !== 'dsh-chatgpt-subscription') {
    return undefined
  }
  if (source.model && source.model !== expectedScope.model) return undefined
  const state = source.replayState
  if (!isRecord(state)) return undefined
  const resp = isRecord(state.response) ? state.response : state
  const stateRoute = asString(resp.route) ?? asString(resp.provider)
  const stateModel = asString(resp.model)
  if (!stateRoute || !stateModel) return undefined
  const expectedRoute = expectedScope.route ?? expectedScope.provider ?? PROVIDER_ID
  if (stateRoute !== expectedRoute || stateModel !== expectedScope.model) return undefined

  const rawBlocks = Array.isArray(state.blocks)
    ? state.blocks
    : Array.isArray(resp.blocks)
      ? resp.blocks
      : undefined
  if (rawBlocks === undefined || rawBlocks.length !== message.content.length) return undefined
  const candidate = rawBlocks[index]
  if (!isRecord(candidate)) return undefined

  const stateHash = asString(resp.visibleContentHash)
  if (!stateHash || stateHash.trim() === '') return undefined
  if (computeVisibleContentHash(message.content) !== stateHash) return undefined

  const visibleText = asString(block?.text) ?? ''
  if (candidate.type === 'redacted_thinking') {
    if (visibleText !== '') return undefined
    const data = asString(candidate.data)
    if (!data || data.trim() === '') return undefined
    return { type: 'redacted_thinking', data }
  }
  if (candidate.type === 'thinking') {
    const nativeThinking = asString(candidate.thinking) ?? ''
    if (sanitizeText(nativeThinking) !== sanitizeText(visibleText)) return undefined
    const signature = asString(candidate.signature)
    if (!signature || signature.trim() === '') return undefined
    return { type: 'thinking', thinking: nativeThinking, signature }
  }
  return undefined
}

/**
 * 一个 assistant 轮要回放的内容块。
 * **有签名才回放**：当上游下发了带 `signature` 的 `thinking` 块（或 `redacted_thinking`）
 * 并随消息存入 `replayState` 且来源/内容指纹全部匹配时原样回放，以维持 GLM-5.2/5.3
 */
function anthropicAssistantContent(
  message: Message,
  replayScope?: GlmAnthropicReplayScope,
): AnthropicBlock[] {
  const blocks: AnthropicBlock[] = []
  if (!Array.isArray(message.content)) return blocks
  for (let i = 0; i < message.content.length; i += 1) {
    const block = message.content[i]
    if (!isRecord(block)) continue
    if (block.type === 'reasoning') {
      const replayed = replayedGlmThinkingBlock(message, i, replayScope, block)
      if (replayed !== undefined) blocks.push(replayed)
      continue
    }
    if (block.type === 'text' && typeof block.text === 'string') {
      const text = sanitizeText(block.text)
      if (text !== '') blocks.push({ type: 'text', text })
      continue
    }
    if (block.type === 'tool-call' && typeof block.name === 'string') {
      const raw = typeof block.arguments === 'string' ? block.arguments : safeStringify(block.arguments)
      const parsed = safeJsonParse(raw)
      blocks.push({
        type: 'tool_use',
        id: asString(block.id) ?? 'toolu_' + String(blocks.length),
        name: block.name,
        input: isRecord(parsed) ? parsed : {},
      })
    }
  }
  return blocks
}

/** 工具参数不是字符串时按 JSON 序列化；无法序列化就退回 `{}` 而不是抛错中断整轮。 */
function safeStringify(value: unknown): string {
  if (value === undefined || value === null) return '{}'
  try {
    return JSON.stringify(value) ?? '{}'
  } catch {
    return '{}'
  }
}

/**
 * 相邻同角色轮合并。
 *
 * DSH 消息序列里可能连续两条 user（注入的上下文提示 + 真正的用户轮），而工具结果本身就是
 * user 角色消息；Messages 线要的是一个 user 轮，所以同角色的连续轮按顺序折叠。
 */
function mergeAnthropicMessages(
  entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }>,
): Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> {
  const merged: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const entry of entries) {
    if (entry.content.length === 0) continue
    const last = merged[merged.length - 1]
    if (last !== undefined && last.role === entry.role) {
      last.content = [...last.content, ...entry.content]
      continue
    }
    merged.push({ role: entry.role, content: [...entry.content] })
  }
  return merged
}

/**
 * Anthropic 的**缓存断点**标记。
 */
const EPHEMERAL_CACHE_CONTROL: { readonly type: 'ephemeral' } = Object.freeze({ type: 'ephemeral' })

/**
 * 一个块**能不能**带缓存断点。
 */
function isCacheableBlock(block: AnthropicBlock): boolean {
  if (block.type === 'text') return typeof block.text === 'string' && block.text !== ''
  return block.type === 'image' || block.type === 'tool_use' || block.type === 'tool_result'
}

/**
 * 给最后一个可缓存块挂上缓存断点；一个可缓存块都没有就**不动**。
 *
 * 「最后一个」而不是「最后一个块」：一条消息的末尾可能是不可缓存的空块，
 * 断点要落在它前面那个真正有内容的块上，否则这一轮的前缀缓存等于没开。
 */
export function glmAnthropicMarkCacheBreakpoint(content: AnthropicBlock[]): AnthropicBlock[] {
  for (let index = content.length - 1; index >= 0; index -= 1) {
    const block = content[index]!
    if (!isCacheableBlock(block)) continue
    const marked = [...content]
    marked[index] = { ...block, cache_control: EPHEMERAL_CACHE_CONTROL }
    return marked
  }
  return content
}

/**
 * 全部 system 贡献 → 开头的一段 `system` **块数组**。
 */
export function glmAnthropicSystemBlocks(options: GenerateOptions): AnthropicBlock[] {
  const parts: string[] = []
  if (typeof options.system === 'string' && options.system.trim() !== '') parts.push(options.system)
  const leadingEnd = leadingSystemEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = extractSystemText(options.messages[index]!.content, sanitizeText)
    if (text !== '') parts.push(text)
  }
  if (parts.length === 0) return []
  const blocks: AnthropicBlock[] = parts.map((text, index) => ({
    type: 'text',
    text: index === parts.length - 1 ? text : text + '\n\n',
  }))
  return glmAnthropicMarkCacheBreakpoint(blocks)
}

/** 只有真实工具结果消息才带 `source.kind === 'tool'`（手工拼的请求可能一条来源都没有）。 */
function isToolResultMessage(message: Message): boolean {
  return message.source?.kind === 'tool'
}

function nonSystemMessages(options: GenerateOptions): Message[] {
  const leadingEnd = leadingSystemEndIndex(options.messages)
  const out: Message[] = []
  for (let index = leadingEnd; index < options.messages.length; index += 1) {
    const message = options.messages[index]!
    if (message.role !== 'system' && message.role !== 'developer') {
      out.push(message)
      continue
    }
    const reminder = midConversationUpdateToUserMessage(message, sanitizeText)
    if (reminder !== undefined) out.push(reminder)
  }
  return out
}

/** 本面送不出去的选项，报 `UNSUPPORTED_OPTION` 而不是丢掉。 */
function unsupported(detail: string): LlmError {
  return new LlmError(PROVIDER_NAME + ' 的 Anthropic 面不支持该选项：' + detail, UNSUPPORTED_OPTION_CODE)
}

export interface GlmAnthropicRequestOptions {
  ladder?: readonly string[]
  images?: ResolvedRequestImages
  sendReasoningEffort?: boolean
  /**
   * 该模型是否接受关闭思考，默认 false。
   *
   * 取目录的 `thinkingDisableable`（逐模型事实，见 `./model-catalog.ts`）：
   * 官方规则集里 GLM-5.2 / GLM-5-Turbo 的 `reasoningLevel.values` 含 `disabled`，
   * GLM-5.3 家族不含。**不声明就不发关闭值**——发一个模型不认的值会被上游当错误拒绝。
   */
  thinkingDisableable?: boolean
  defaultMaxTokens?: number
  /** 已签名思考块回放校验范围（可选；缺省时自动按当前 `PROVIDER_ID` + `options.model` 匹配）。 */
  replayScope?: GlmAnthropicReplayScope
}

/**
 * 构造一个 Anthropic Messages 请求体。
 *
 * 字段顺序对服务端无意义，只是读起来顺。
 *
 * @param options - harness 归一化后的会话（`normalizeGenerateOptions` 的产物）。
 */
export function buildGlmAnthropicRequest(
  options: GenerateOptions,
  request: GlmAnthropicRequestOptions = {},
): Record<string, unknown> {
  const ladder = request.ladder ?? []
  const images = request.images ?? NO_RESOLVED_IMAGES
  const control = glmThinkingControl(
    ladder,
    options.reasoningEffort === undefined || options.reasoningEffort === null
      ? null
      : String(options.reasoningEffort),
    request.sendReasoningEffort ?? true,
    request.thinkingDisableable ?? false,
  )

  // 思考开启时 temperature 与之互斥（Anthropic 公开契约里 thinking 开启的请求不接受
  // temperature）。这里选择**报错**而不是丢掉它：丢掉之后用户拿到的是「按默认值跑」的
  // 关思考（`thinking.type: disabled`）时这个互斥不成立——Anthropic 只在思考**开启**时
  // 排斥 temperature，所以 `control.thinking` 为 false 时 temperature 照常下发。
  if (control.thinking && options.temperature !== undefined) {
    throw unsupported('模型思考开启时不能同时指定 temperature（thinking 与 temperature 在本协议里互斥）。')
  }

  // `toolUpdate: 'in-history'` 模式下，中途新增工具会携带 `deferLoading: true` 追加在声明表末尾，
  // 并在消息序列里以 `tool-addition` 激活；本面剥离 `deferLoading`（GLM 端点不认 `defer_loading` 字段）
  // 并将工具增删块渲染为原位 `<system-reminder>`，从而在移除工具时完全保住前缀缓存。
  const tools = options.tools ?? []

  const replayScope: GlmAnthropicReplayScope = request.replayScope ?? {
    provider: PROVIDER_ID,
    route: PROVIDER_ID,
    model: options.model,
  }
  const entries: Array<{ role: 'user' | 'assistant'; content: AnthropicBlock[] }> = []
  for (const message of nonSystemMessages(options)) {
    if (isToolResultMessage(message) || message.role !== 'assistant') {
      entries.push({ role: 'user', content: anthropicUserContent(message, images) })
      continue
    }
    entries.push({ role: 'assistant', content: anthropicAssistantContent(message, replayScope) })
  }

  const system = glmAnthropicSystemBlocks(options)
  const maxTokens = options.maxTokens ?? request.defaultMaxTokens ?? DEFAULT_MAX_TOKENS

  const merged = cleanOrphanedToolCalls(mergeAnthropicMessages(entries), mergeAnthropicMessages)
  const lastMessageIndex = merged.length - 1
  const messages = lastMessageIndex < 0
    ? merged
    : merged.map((message, index) =>
        index === lastMessageIndex
          ? { ...message, content: glmAnthropicMarkCacheBreakpoint(message.content) }
          : message,
      )

  return {
    model: options.model,
    max_tokens: maxTokens,
    // 必须为 true。适配器把每个响应体当 SSE 读，不带这个字段端点回的是一次性 JSON。
    stream: true,
    messages,
    ...(system.length === 0 ? {} : { system }),
    ...(tools.length > 0
      ? {
          tools: tools.map((tool) => ({
            name: tool.name,
            description: tool.description,
            input_schema: stripMetaSchema(tool.parameters),
          })),
        }
      : {}),
    ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
    ...(options.stop !== undefined && options.stop.length > 0 ? { stop_sequences: [...options.stop] } : {}),
    // toolHistory 是会话折叠出来的工具声明轨迹，而本面每轮发完整工具表——它在这里是冗余
    ...control.fields,
  }
}

interface PendingToolCall {
  index: number
  id: string
  name: string
  arguments: string
}

interface PendingThinking {
  index: number
  kind: 'thinking' | 'redacted_thinking'
  text: string
  signature: string
  data: string
}

export interface GlmAnthropicStreamState {
  blocks: OutboundContentBlock[]
  /** 与 `blocks` 下标对齐的原生已签名思考块（无签名块为 null）。 */
  replayBlocks: Array<AnthropicBlock | null>
  provenance?: GlmAnthropicReplayScope
  openText: Map<number, { index: number; text: string }>
  toolCalls: Map<number, PendingToolCall>
  pending: Map<number, PendingThinking>
  hasContent: boolean
  hasToolCall: boolean
  finishReason: string | null
  /** 带内 `error` 事件的原始对象，记下来供适配层判断此刻还能不能安全重试。 */
  streamError?: Record<string, unknown>
  sawMessageStart: boolean
  sawMessageStop: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  sawUsage: boolean
  finished: boolean
}

export function createGlmAnthropicStreamState(
  provenance?: GlmAnthropicReplayScope,
): GlmAnthropicStreamState {
  return {
    blocks: [],
    replayBlocks: [],
    ...(provenance === undefined ? {} : { provenance }),
    openText: new Map(),
    toolCalls: new Map(),
    pending: new Map(),
    hasContent: false,
    hasToolCall: false,
    finishReason: null,
    sawMessageStart: false,
    sawMessageStop: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    sawUsage: false,
    finished: false,
  }
}

function closeTextBlock(state: GlmAnthropicStreamState, contentIndex: number): StreamChunk[] {
  const open = state.openText.get(contentIndex)
  if (open === undefined) return []
  state.openText.delete(contentIndex)
  const block: OutboundContentBlock = { type: 'text', text: open.text }
  state.blocks[open.index] = block
  state.hasContent = true
  return [{ type: 'block-end', index: open.index, block }]
}

function openTextAt(
  state: GlmAnthropicStreamState,
  contentIndex: number,
): { chunks: StreamChunk[]; block: { index: number; text: string } } {
  const existing = state.openText.get(contentIndex)
  if (existing !== undefined) return { chunks: [], block: existing }
  const index = state.blocks.length
  state.blocks.push({ type: 'text', text: '' })
  const block = { index, text: '' }
  state.openText.set(contentIndex, block)
  return { chunks: [{ type: 'block-start', index, blockType: 'text' }], block }
}

/**
 * 关闭一个工具调用：**拼接后不再重新序列化**。
 */
function closeToolCall(state: GlmAnthropicStreamState, contentIndex: number): StreamChunk[] {
  const pending = state.toolCalls.get(contentIndex)
  if (pending === undefined) return []
  state.toolCalls.delete(contentIndex)
  const block: OutboundContentBlock = {
    type: 'tool-call',
    id: toToolCallId(pending.id),
    name: pending.name,
    arguments: pending.arguments === '' ? '{}' : pending.arguments,
  }
  state.blocks[pending.index] = block
  state.hasToolCall = true
  state.hasContent = true
  return [{ type: 'block-end', index: pending.index, block }]
}

/**
 * 打开一个思考块，并把 content_block_start 已带的思考文本立刻发出去。
 *
 * 边流边发，不等到 content_block_stop：DSH 用首个非空增量起算首 token 时间，
 * 而它除的那个 usage 把每个思考 token 都算在内；等块结束才发会让计时在思考做完之后才开始。
 */
function openThinkingBlock(
  state: GlmAnthropicStreamState,
  contentIndex: number,
  block: Record<string, unknown>,
  kind: PendingThinking['kind'],
): StreamChunk[] {
  const index = state.blocks.length
  state.blocks.push({ type: 'reasoning', text: '' })
  const seed = kind === 'thinking' ? (asString(block.thinking) ?? '') : ''
  state.pending.set(contentIndex, {
    index,
    kind,
    text: seed,
    signature: asString(block.signature) ?? '',
    data: asString(block.data) ?? '',
  })
  const out: StreamChunk[] = [{ type: 'block-start', index, blockType: 'reasoning' }]
  if (seed !== '') out.push({ type: 'reasoning-delta', index, text: seed })
  return out
}

function closeThinkingBlock(state: GlmAnthropicStreamState, contentIndex: number): StreamChunk[] {
  const pending = state.pending.get(contentIndex)
  if (pending === undefined) return []
  state.pending.delete(contentIndex)
  // redacted_thinking 没有可见文本，绝不把它还原成「可见的思考」。
  const text = pending.kind === 'thinking' ? pending.text : ''
  const block: OutboundContentBlock = { type: 'reasoning', text }
  state.blocks[pending.index] = block
  if (pending.kind === 'redacted_thinking' && pending.data.trim() !== '') {
    state.replayBlocks[pending.index] = { type: 'redacted_thinking', data: pending.data }
  } else if (pending.kind === 'thinking' && pending.signature.trim() !== '') {
    state.replayBlocks[pending.index] = {
      type: 'thinking',
      thinking: pending.text,
      signature: pending.signature,
    }
  } else {
    state.replayBlocks[pending.index] = null
  }
  state.hasContent = true
  return [{ type: 'block-end', index: pending.index, block }]
}

/** 按 DSH 下标顺序冲掉所有还开着的块。 */
function flushOpenBlocks(state: GlmAnthropicStreamState): StreamChunk[] {
  const closers: Array<{ index: number; close: () => StreamChunk[] }> = []
  for (const [contentIndex, open] of state.openText) {
    closers.push({ index: open.index, close: () => closeTextBlock(state, contentIndex) })
  }
  for (const [contentIndex, pending] of state.toolCalls) {
    closers.push({ index: pending.index, close: () => closeToolCall(state, contentIndex) })
  }
  for (const [contentIndex, pending] of state.pending) {
    closers.push({ index: pending.index, close: () => closeThinkingBlock(state, contentIndex) })
  }
  closers.sort((left, right) => left.index - right.index)
  const out: StreamChunk[] = []
  for (const closer of closers) out.push(...closer.close())
  return out
}

/**
 * usage 的映射。
 *
 * 三个计数与 DSH 的文档一样是**不相交**的：`input_tokens` 只算未命中缓存的部分，
 * `cache_read_input_tokens` / `cache_creation_input_tokens` 各自单列。
 * 把缓存命中加进 inputTokens 会让每个被缓存的轮次都算两遍。
 */
function tokenUsage(state: GlmAnthropicStreamState): TokenUsage {
  return {
    inputTokens: state.inputTokens,
    outputTokens: state.outputTokens,
    ...(state.cacheReadTokens > 0 ? { cacheReadTokens: state.cacheReadTokens } : {}),
    ...(state.cacheWriteTokens > 0 ? { cacheWriteTokens: state.cacheWriteTokens } : {}),
  }
}

function finishReasonFor(state: GlmAnthropicStreamState): FinishReason {
  const reason = state.finishReason ?? ''
  // max-tokens 排在 tool-calls 前面：装配器只有在被告知截断时才会丢掉被截断的工具调用。
  if (reason === 'max_tokens' || reason === 'length') return { kind: 'max-tokens' }
  if (state.hasToolCall || reason === 'tool_use' || reason === 'tool_calls') return { kind: 'tool-calls' }
  return { kind: 'stop' }
}

/**
 * 冲掉所有打开的块，然后发 usage，最后发终止的 finish。
 */
export function closeGlmAnthropicStream(state: GlmAnthropicStreamState): StreamChunk[] {
  if (state.finished) return []
  state.finished = true
  const out = flushOpenBlocks(state)
  if (state.sawUsage) out.push({ type: 'usage', usage: tokenUsage(state) })
  const paddedBlocks = state.blocks.map((_, i) => state.replayBlocks[i] ?? null)
  const hasReplay = paddedBlocks.some((block) => block !== null)
  const replayState = hasReplay && state.provenance !== undefined
    ? {
        response: {
          provider: state.provenance.provider ?? PROVIDER_ID,
          route: state.provenance.route ?? PROVIDER_ID,
          model: state.provenance.model,
          visibleContentHash: computeVisibleContentHash(state.blocks),
        },
        blocks: paddedBlocks,
      }
    : undefined
  out.push({
    type: 'finish',
    reason: finishReasonFor(state),
    ...(replayState === undefined ? {} : { replayState }),
  })
  return out
}

/**
 * 流没有走到终止事件 = 被截断的回复，不是完整答案。
 *
 * 已经发出的内容只是模型没说完那句话的前缀，把它冲成一个干净 stop 就是把一次截断
 * 报成一次成功——这正是这条检查存在的理由。
 */
export function assertGlmStreamComplete(state: GlmAnthropicStreamState): void {
  if (!state.sawMessageStop && state.finishReason === null) {
    throw new LlmError(PROVIDER_NAME + ' 的 Anthropic 面流在终止事件之前结束', 'PROVIDER_ERROR')
  }
}

export function glmStreamHasContent(state: GlmAnthropicStreamState): boolean {
  return state.hasContent
}

function applyUsage(
  state: GlmAnthropicStreamState,
  usage: Record<string, unknown>,
  cumulativeOutput: boolean,
): void {
  state.sawUsage = true
  state.inputTokens = numberOr(usage.input_tokens, state.inputTokens)
  state.cacheReadTokens = numberOr(usage.cache_read_input_tokens, state.cacheReadTokens)
  state.cacheWriteTokens = numberOr(usage.cache_creation_input_tokens, state.cacheWriteTokens)
  // message_delta 给的是累计值，替换而不是累加（累加会把长回答的输出算成二次的）；
  // message_start 给的是一个零值桩，所以那里按「增量」处理。
  state.outputTokens = cumulativeOutput
    ? numberOr(usage.output_tokens, state.outputTokens)
    : state.outputTokens + numberOr(usage.output_tokens, 0)
}

/**
 * 把一条 Messages SSE 行喂进状态，返回这一行该发出的 DSH 块。
 *
 * 忽略不携带内容的行：SSE 注释（心跳）、`event:` 名字行（载荷自带的 `type` 才是权威）、
 * 空行与本构建不认识的事件类型。`error` 事件**抛错**：回复已经结束，
 * 继续把它冲成一个干净 stop 等于把错误答案报成成功答案。
 */
export function processGlmAnthropicStreamLine(
  line: string,
  state: GlmAnthropicStreamState,
): StreamChunk[] {
  const trimmed = line.trim()
  // finished 之后任何输入都返回空：finish 之后不得再有块。
  if (state.finished || trimmed === '') return []
  if (trimmed.startsWith(':')) return []
  if (trimmed.startsWith('event:')) return []
  if (!trimmed.startsWith('data:')) return []
  const payload = trimmed.slice(5).trim()
  if (payload === '' || payload === '[DONE]') return []

  const event = safeJsonParse(payload)
  if (!isRecord(event)) return []
  const type = asString(event.type)
  const out: StreamChunk[] = []

  if (type === 'message_start') {
    state.sawMessageStart = true
    const message = isRecord(event.message) ? event.message : undefined
    const usage = message !== undefined && isRecord(message.usage) ? message.usage : undefined
    if (usage !== undefined) applyUsage(state, usage, false)
    const stop = message === undefined ? undefined : asString(message.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    return out
  }

  if (type === 'content_block_start') {
    const contentIndex = numberOr(event.index, -1)
    const block = isRecord(event.content_block) ? event.content_block : {}
    const blockType = asString(block.type)

    if (blockType === 'tool_use') {
      // 同一 content 下标上再开一次工具调用是上游异常，但旧调用必须先关掉，
      // 否则它的参数会永远停在半截。
      out.push(...closeToolCall(state, contentIndex))
      const index = state.blocks.length
      const id = asString(block.id) ?? 'toolu_' + String(index)
      const name = asString(block.name) ?? ''
      // 否则一条 input 永远不来片段的流会拼出 '{}'。
      const seed = isRecord(block.input) && Object.keys(block.input).length > 0 ? JSON.stringify(block.input) : ''
      state.toolCalls.set(contentIndex, { index, id, name, arguments: seed })
      state.blocks.push({ type: 'tool-call', id: toToolCallId(id), name, arguments: seed })
      state.hasToolCall = true
      state.hasContent = true
      out.push({ type: 'block-start', index, blockType: 'tool-call' })
      out.push({ type: 'tool-call-delta', index, id: toToolCallId(id), name, argumentsDelta: seed })
      return out
    }

    if (blockType === 'thinking' || blockType === 'redacted_thinking') {
      out.push(...closeThinkingBlock(state, contentIndex))
      out.push(...openThinkingBlock(state, contentIndex, block, blockType))
      return out
    }

    // 而不是在这里被悄悄丢掉。
    out.push(...openTextAt(state, contentIndex).chunks)
    return out
  }

  if (type === 'content_block_delta') {
    const contentIndex = numberOr(event.index, -1)
    const delta = isRecord(event.delta) ? event.delta : {}
    const deltaType = asString(delta.type)

    if (deltaType === 'input_json_delta') {
      const pending = state.toolCalls.get(contentIndex)
      const partial = asString(delta.partial_json) ?? ''
      if (pending !== undefined && partial !== '') {
        pending.arguments += partial
        out.push({
          type: 'tool-call-delta',
          index: pending.index,
          id: toToolCallId(pending.id),
          name: pending.name,
          argumentsDelta: partial,
        })
      }
      return out
    }

    if (deltaType === 'signature_delta') {
      const pending = state.pending.get(contentIndex)
      const signature = asString(delta.signature) ?? ''
      if (pending !== undefined && signature !== '') pending.signature += signature
      return out
    }

    if (deltaType === 'thinking_delta' || deltaType === 'reasoning_delta') {
      const pending = state.pending.get(contentIndex)
      const text = sanitizeText(asString(delta.thinking) ?? asString(delta.text) ?? '')
      if (pending === undefined || pending.kind !== 'thinking' || text === '') return out
      pending.text += text
      out.push({ type: 'reasoning-delta', index: pending.index, text })
      return out
    }

    // GLM 家族在兼容网关上可能用 `reasoning_content` 而不是 thinking 块
    // 本面到底发哪一种没有实测样本（**未验证**），所以两种都认。
    const reasoningField = asString(delta.reasoning_content) ?? asString(delta.reasoning)
    if (reasoningField !== undefined && reasoningField !== '' && deltaType !== 'text_delta') {
      const pending = state.pending.get(contentIndex)
      if (pending !== undefined && pending.kind === 'thinking') {
        const clean = sanitizeText(reasoningField)
        pending.text += clean
        out.push({ type: 'reasoning-delta', index: pending.index, text: clean })
        return out
      }
      // 绝不把思考文本并进正在接收的文本块。
      out.push(...closeTextBlock(state, contentIndex))
      const index = state.blocks.length
      const clean = sanitizeText(reasoningField)
      state.blocks.push({ type: 'reasoning', text: clean })
      state.hasContent = true
      out.push({ type: 'block-start', index, blockType: 'reasoning' })
      out.push({ type: 'reasoning-delta', index, text: clean })
      return out
    }

    // text_delta，以及任何长得像它的东西。文本增量可以不带 content_block_start
    // （只发增量的代理），所以它属于哪个块在这里惰性打开，而不是被丢掉。
    const text = asString(delta.text)
    if (text === undefined || text === '') return out
    const opened = openTextAt(state, contentIndex)
    out.push(...opened.chunks)
    const clean = sanitizeText(text)
    opened.block.text += clean
    state.hasContent = true
    out.push({ type: 'text-delta', index: opened.block.index, text: clean })
    return out
  }

  if (type === 'content_block_stop') {
    const contentIndex = numberOr(event.index, -1)
    if (state.toolCalls.has(contentIndex)) return closeToolCall(state, contentIndex)
    if (state.pending.has(contentIndex)) return closeThinkingBlock(state, contentIndex)
    return closeTextBlock(state, contentIndex)
  }

  if (type === 'message_delta') {
    const delta = isRecord(event.delta) ? event.delta : undefined
    const stop = delta === undefined ? undefined : asString(delta.stop_reason)
    if (stop !== undefined && stop !== '') state.finishReason = stop
    const usage = isRecord(event.usage) ? event.usage : undefined
    // Anthropic 公开形态：message_start 给一个零值 usage 桩，真正的计数在终止增量里。
    if (usage !== undefined) applyUsage(state, usage, true)
    return out
  }

  if (type === 'message_stop') {
    state.sawMessageStop = true
    return closeGlmAnthropicStream(state)
  }

  if (type === 'error') {
    const error = isRecord(event.error) ? event.error : {}
    const verdict = classifyGlmUpstreamError({ body: error })
    state.streamError = error
    const code = verdict.businessCode === null && isContextOverflow(error) ? CONTEXT_OVERFLOW_CODE : verdict.llmCode
    throw new LlmError(
      PROVIDER_NAME + ' 流错误'
      + (verdict.businessCode === null ? '' : '（业务码 ' + String(verdict.businessCode) + '）')
      + '：' + (asString(error.message) ?? '未知错误'),
      code,
    )
  }

  return out
}

export interface GlmUpstreamErrorVerdict {
  /** 该转成哪一个 `LlmError.code`（重试策略按它判读）。 */
  llmCode: string
    /**
     * 这一类失败值不值得重试。
     */
  retryable: boolean
  businessCode: number | null
  status: number | null;
  disposition: string;
}

/** 从上游错误正文里取出业务码（平台信封是 `{code, message}`，内层 `{error:{code}}` 也见过）。 */
function businessCodeOf(body: unknown): number | null {
  if (typeof body === 'number' && Number.isFinite(body)) return body
  if (!isRecord(body)) return null
  for (const key of ['code', 'error_code', 'errorCode']) {
    const value = body[key]
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) return Number(value.trim())
  }
  const nested = isRecord(body.error) ? body.error : undefined
  if (nested !== undefined && nested !== body) return businessCodeOf(nested)
  return null
}

const VERDICT_BY_CODE: ReadonlyMap<number, { llmCode: string; retryable: boolean; disposition: string }> = new Map([
  // 401 四条：处置是重新登录或提前刷新业务 JWT，重试同一个请求没有意义。
  [ERROR_CODE.AUTH_MISSING, { llmCode: 'AUTH', retryable: false, disposition: '凭据没有出现在请求头里：检查请求头构造或凭据存储。' }],
  [ERROR_CODE.AUTH_INVALID, { llmCode: 'AUTH', retryable: false, disposition: '凭据无效：重新登录本线路。' }],
  [ERROR_CODE.AUTH_EXPIRED, { llmCode: 'AUTH', retryable: false, disposition: '凭据已过期：业务 JWT 可提前 120 秒自取，access_token 只能重新登录。' }],
  [ERROR_CODE.TWO_FACTOR_REQUIRED, { llmCode: 'AUTH', retryable: false, disposition: '这把 Key 需要二次验证：换一把已过二验的 Key，或联系管理员。' }],
  // 429 里的额度类：立即重试只会继续失败并多烧一次额度。
  [ERROR_CODE.NO_BALANCE, { llmCode: 'QUOTA', retryable: false, disposition: '没有余额也没有可用资源包。' }],
  [ERROR_CODE.USAGE_LIMIT, { llmCode: 'QUOTA', retryable: false, disposition: '具名用量窗口已用尽：等窗口重置（正文带重置时刻）。' }],
  [ERROR_CODE.PLAN_LIMIT, { llmCode: 'QUOTA', retryable: false, disposition: '周度或月度额度已用尽：等窗口重置。' }],
  [ERROR_CODE.USAGE_LIMIT_5H, { llmCode: 'QUOTA', retryable: false, disposition: '近 5 小时用量上限：等窗口重置，或充值后继续额外用量。' }],
  [ERROR_CODE.USAGE_LIMIT_7D, { llmCode: 'QUOTA', retryable: false, disposition: '近 7 天用量上限：等窗口重置，或充值后继续额外用量。' }],
  [ERROR_CODE.USAGE_LIMIT_5H_SPEND_LIMIT, { llmCode: 'QUOTA', retryable: false, disposition: '近 5 小时用量上限且月度消费上限不允许额外用量：等窗口重置或调整消费上限。' }],
  [ERROR_CODE.USAGE_LIMIT_7D_SPEND_LIMIT, { llmCode: 'QUOTA', retryable: false, disposition: '近 7 天用量上限且月度消费上限不允许额外用量：等窗口重置或调整消费上限。' }],
  [ERROR_CODE.EXTRA_USAGE_UNAVAILABLE_5H, { llmCode: 'QUOTA', retryable: false, disposition: '近 5 小时额外用量不可用（月度消费上限）：等窗口重置或调整消费上限。' }],
  [ERROR_CODE.EXTRA_USAGE_UNAVAILABLE_7D, { llmCode: 'QUOTA', retryable: false, disposition: '近 7 天额外用量不可用（月度消费上限）：等窗口重置或调整消费上限。' }],
  [ERROR_CODE.RATE_LIMIT_BLOCKED, { llmCode: 'QUOTA', retryable: false, disposition: '限流类终局拒绝（官方判不可重试）：等一段时间或换账号再试。' }],
  [ERROR_CODE.FAIR_USE_LIMITED, { llmCode: 'QUOTA', retryable: false, disposition: '触发了公平使用策略的频率限制：按官方说明需提交申请才能恢复访问。' }],
  [ERROR_CODE.PLAN_EXPIRED, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: 'Coding Plan 套餐已失效：续费后才能继续。' }],
  [ERROR_CODE.MODEL_NOT_IN_PLAN, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '当前套餐不包含这个模型：在模型目录里关掉它。' }],
  [ERROR_CODE.ENTERPRISE_PLAN_EXPIRED, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '企业套餐已过期：联系企业管理员续期。' }],
  [ERROR_CODE.KEY_RESTRICTED_TO_ENTERPRISE, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '这把 Key 只限企业套餐场景：换一把对应的 Key。' }],
  // 400 / 403：请求本身错了，重试是同一次错误再来一遍。
  [ERROR_CODE.UNKNOWN_MODEL, { llmCode: 'NOT_FOUND', retryable: false, disposition: '未知模型 id：本地目录不该发出这种 id，出现即目录错了。' }],
  [ERROR_CODE.WRONG_METHOD, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '该模型不提供这个调用方式：检查目录声明的协议面。' }],
  [ERROR_CODE.MISSING_PARAM, { llmCode: 'INVALID_ARGS', retryable: false, disposition: '缺必填参数：请求体构造有缺口。' }],
  [ERROR_CODE.INVALID_PARAM, { llmCode: 'INVALID_ARGS', retryable: false, disposition: '参数取值被拒（例如不支持的思考档位）：检查档位收敛结果。' }],
  [ERROR_CODE.INVALID_API_PARAM, { llmCode: 'INVALID_ARGS', retryable: false, disposition: 'API 参数非法：检查请求体里的参数名与取值。' }],
  [ERROR_CODE.CONFLICTING_PARAMS, { llmCode: 'INVALID_ARGS', retryable: false, disposition: '两个参数不能同时出现：去掉其中一个再试。' }],
  [ERROR_CODE.NO_PERMISSION, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '账号的套餐不包含这个 API。' }],
  [ERROR_CODE.API_OFFLINE, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '该 API 已下线：换一条线路或联系平台。' }],
  [ERROR_CODE.API_NOT_FOUND, { llmCode: 'NOT_FOUND', retryable: false, disposition: '该 API 不存在：检查端点配置。' }],
  [ERROR_CODE.PROMPT_TOO_LONG, { llmCode: CONTEXT_OVERFLOW_CODE, retryable: false, disposition: '提示词超出模型窗口：先压缩再请求。' }],
  [ERROR_CODE.CONTENT_FILTERED, { llmCode: 'PROVIDER_ERROR', retryable: false, disposition: '上游内容过滤拒绝了这次输入：改写输入，不要重试。' }],
  [ERROR_CODE.RATE_LIMITED, { llmCode: 'RATE_LIMIT', retryable: true, disposition: '请求频率限制：退避后重试，号池可换一个账号。' }],
  [ERROR_CODE.RATE_LIMIT_TRANSIENT, { llmCode: 'RATE_LIMIT', retryable: true, disposition: '瞬时限流：退避后重试，号池可换一个账号。' }],
  [ERROR_CODE.OVERLOADED, { llmCode: 'SERVER', retryable: true, disposition: '瞬时服务过载：退避后重试。' }],
  [ERROR_CODE.OVERLOADED_BUSINESS, { llmCode: 'SERVER', retryable: true, disposition: '上游业务过载：退避后重试。' }],
  [ERROR_CODE.API_CALL_FAILED, { llmCode: 'SERVER', retryable: true, disposition: '上游 API 调用出错：退避后重试。' }],
  [ERROR_CODE.API_CALL_ERROR, { llmCode: 'SERVER', retryable: true, disposition: '上游 API 调用过程出错：退避后重试。' }],
  [ERROR_CODE.NETWORK_ERROR, { llmCode: 'SERVER', retryable: true, disposition: '上游网络错误：退避后重试。' }],
])

/**
 * 把一次上游失败判读成机器可路由的结论。
 *
 * 分类**不能停在状态行**：多个真实条件共用同一个 HTTP 状态（表里 429 有十几条，
 * 401 有四条），所以正文里的业务码才是判据，状态行只在本面没给出业务码时兜底。
 */
export function classifyGlmUpstreamError(
  input: { status?: number | undefined; body?: unknown },
): GlmUpstreamErrorVerdict {
  const status = typeof input.status === 'number' && Number.isFinite(input.status) ? input.status : null
  const businessCode = businessCodeOf(input.body)
  const hit = businessCode === null ? undefined : VERDICT_BY_CODE.get(businessCode)
  if (hit !== undefined) {
    return { llmCode: hit.llmCode, retryable: hit.retryable, businessCode, status, disposition: hit.disposition }
  }
  if (status !== null && status >= 500) {
    return { llmCode: 'SERVER', retryable: true, businessCode, status, disposition: '上游 5xx：退避后重试。' }
  }
  if (status !== null && status === 429) {
    return {
      llmCode: 'PROVIDER_ERROR',
      retryable: false,
      businessCode,
      status,
      disposition: '未识别的 429：本线路大多数 429 是额度类，等一下或看正文再试。',
    }
  }
  if (status === 401 || status === 403) {
    return { llmCode: 'AUTH', retryable: false, businessCode, status, disposition: '鉴权失败：重新登录。' }
  }
  return {
    llmCode: 'PROVIDER_ERROR',
    retryable: false,
    businessCode,
    status,
    disposition: '未识别的上游失败。',
  }
}

/**
 * 构造一次上游失败（不抛，交给调用方决定抛点）。
 *
 * 让调用方（适配层）既拿到 `LlmError` 的稳定 code，又拿到「这次到底该不该重试」的
 * 判读结果——两者不是一回事：code 决定路由，retryable 决定重试策略。
 */
export function glmUpstreamError(input: { status?: number | undefined; body?: unknown }): LlmError {
  const verdict = classifyGlmUpstreamError(input)
  const detail = isRecord(input.body)
    ? (asString(input.body.message) ?? (isRecord(input.body.error) ? asString(input.body.error.message) : undefined))
    : undefined
  return new LlmError(
    PROVIDER_NAME + ' 请求失败'
    + (verdict.businessCode === null ? '' : '（业务码 ' + String(verdict.businessCode) + '）')
    + (verdict.status === null ? '' : '（HTTP ' + String(verdict.status) + '）')
    + '：' + (detail ?? '未知失败')
    + ' ' + verdict.disposition,
    verdict.llmCode,
    verdict.status === null ? undefined : { status: verdict.status },
  )
}

export type { ContentBlock }
