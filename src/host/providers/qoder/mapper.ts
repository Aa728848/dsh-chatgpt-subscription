const QODER_V41_FLASH_REPLAY_NAMES: ReadonlySet<string> = new Set(['DeepSeek-Flash', 'DeepSeek-V4-Flash', 'dfmodel'])

/**
 * Qoder（订阅）线路对话端的 wire mapping。
 * 这条线路的协议面**不是** OpenAI：它把一份 OpenAI 形状的对话包进 Qoder 自己的
 * \`RemoteChatAsk\` 信封，过一道自定义 body codec，再用 COSY 头签名（cosy.ts）。
 */

import { asString, isRecord, safeJsonParse, stripNul } from '../../common/json-utils.ts'
import { randomUUID, createHash } from 'node:crypto'
import type { QoderModelEntry } from './model-catalog.ts'
import { PROVIDER_ID, PROVIDER_NAME, QODER_DEFAULT_MAX_OUTPUT_TOKENS, convergeQoderEffort } from './types.ts'
import type { QoderReasoningEffort } from '../../../shared/qoder-contracts.ts'
import { CONTEXT_OVERFLOW_CODE, isContextOverflow, isHttpContextOverflow } from '../../common/context-overflow.ts'
import {
  LlmError,
  midConversationUpdateToUserMessage,
  type GenerateOptions,
  type Message,
  type OutboundContentBlock,
  type StreamChunk,
  type TokenUsage,
} from '../../common/llm-compat.ts'
import { stripMetaSchema } from '../../common/tool-schema.ts'
import {
  MAX_REQUEST_IMAGE_BYTES as SHARED_IMAGE_BUDGET,
  NO_RESOLVED_IMAGES,
  attachmentLabel,
  offloadOldestRequestImages as offloadOldestImagesWithinBudget,
  resolveRequestImages,
  unavailableImageText,
  type AttachmentImageReader,
  type ResolvedRequestImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'
import { ReasoningKeyDialect } from '../../common/reasoning-dialect.ts'
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import {
  assertOpenAiCompatStreamComplete,
  buildOpenAiCompatMessages,
  closeOpenAiCompatStream,
  createOpenAiCompatStreamBase,
  feedOpenAiCompatChunk,
  formatCompatTokenUsage,
  mapOpenAiCompatTools,
  processOpenAiCompatSseLine,
  type OpenAiCompatStreamStateBase,
} from '../_shared/openai-chat-compat-mapper.ts'

const qoderReasoningDialect = new ReasoningKeyDialect()

export { resolveRequestImages }
export type { AttachmentImageReader, ResolvedRequestImage, ResolvedRequestImages }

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

function positiveOutputLimit(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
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

/**
 * 一次请求允许携带的 Base64 图片总量。
 *
 * Qoder 没有公开的逐请求图片上限，所以这是防御性预算而不是文档化限制：
 * 与 step-code 取同一个 12 MB，让失控的对话降级成占位文本而不是拖垮传输。
 */
export const QODER_MAX_REQUEST_IMAGE_BYTES = 12 * 1024 * 1024

/** 共享图片预算，供想要插件保守上限的调用方使用。 */
export const QODER_SHARED_IMAGE_BUDGET = SHARED_IMAGE_BUDGET

export const QODER_ERROR_DUPLICATE_REQUEST_ID = '103'

export const QODER_ERROR_LOGIN_EXPIRED = '105'

/**
 * 响应侧「缓存读入量」的解析优先级，从先到后。
 */
export const QODER_CACHE_READ_FIELD_ORDER = [
  'prompt_tokens_details.cached_tokens',
  'cached_tokens',
  'prompt_cache_hit_tokens',
] as const

/**
 * 一次请求超过 {@link QODER_MAX_REQUEST_IMAGE_BYTES} 时，把最旧的内联图片换成
 * 可见占位文本。已存消息不动，只有即将发出的这份请求变（与兄弟线路同一机制）。
 */
export function offloadOldestQoderRequestImages(
  options: GenerateOptions,
  images: ResolvedRequestImages = NO_RESOLVED_IMAGES,
): GenerateOptions {
  return offloadOldestImagesWithinBudget(options, QODER_MAX_REQUEST_IMAGE_BYTES, images)
}

type QoderWireMessage = Record<string, unknown>

function visionRefusalText(block: Record<string, unknown>, supportsImages: boolean): string {
  if (!supportsImages) {
    const label = attachmentLabel(block)
    const subject = label ? label : 'the attached image'
    return '[image omitted: ' + subject + ' — the selected Qoder model does not declare image input (is_vl).]'
  }
  return unavailableImageText(block)
}

export function qoderWireToolCallId(id: string): string {
  const sanitized = id.replace(/[^a-zA-Z0-9_-]/g, '-')
  const trimmed = sanitized.replace(/^-+|-+$/g, '')
  const safe = trimmed === '' ? 'call' : trimmed
  return safe.length <= 64 ? safe : safe.slice(0, 64)
}

function isToolResultMessage(message: Message): boolean {
  return message.source?.kind === 'tool'
}

export interface QoderReplayDiagnostics {
  skippedForeignReasoning: number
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

/** 按索引校验一条助手消息的 `replayState` 标记，返回允许回放的推理文本并累计诊断计数。 */
function extractQoderReplayReasoning(
  message: Message,
  model: string,
  replay: QoderReplayDiagnostics,
  requestedModel?: string,
): string | null {
  const state = isRecord(message.source?.replayState) ? message.source.replayState : undefined
  const response = isRecord(state?.response) ? state.response : undefined
  const marked = response?.provider === PROVIDER_ID
    && Array.isArray(state?.blocks)
    && (qoderReplayModelMatches(response.model, model)
      || (response.kind === REASONING_SEED_SOURCE_KIND
        && typeof requestedModel === 'string'
        && response.model === requestedModel))
  const markedBlocks: unknown[] | undefined = marked ? (state!.blocks as unknown[]) : undefined
  const reasoningParts: string[] = []
  let skippedForeign = false
  for (const [index, block] of message.content.entries()) {
    if (!isRecord(block) || block.type !== 'reasoning') continue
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
    reasoningParts.push(stripNul(block.text))
  }
  if (skippedForeign) replay.skippedForeignReasoning += 1
  const joined = reasoningParts.join('')
  return joined === '' ? null : joined
}

export interface QoderWireRequestOptions {
  supportsImages?: boolean
  defaultMaxTokens?: number
  /** 该模型是否推理模型（不是推理模型就一个思考字段都不发）。 */
  reasoning?: boolean
  reasoningEfforts?: readonly string[]
  thinkingDisableable?: boolean
}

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
 * - 模型不是推理模型 → 一个字段都不发。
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
 */
export function neutralizeQoderIdentityPhrases(text: string): string {
  const brand = '([A-Z][A-Za-z0-9]*(?:[ -][A-Z0-9][A-Za-z0-9]*)*)'
  return text
    .replace(new RegExp('\\bYou are ' + brand + ',', 'g'), (match, name: string) =>
      name === 'Qoder' ? match : 'You are ' + name + ' ,')
    .replace(new RegExp('\\bpowered by ' + brand + '\\.', 'g'), (match, name: string) =>
      name === 'Qoder' ? match : 'powered by ' + name + ' .')
}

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
 * 官方 SDK 在整个 agent turn 内复用同一个 requestSetId（工具步进不换），
 * 只在用户下一条消息时换新的；队列恢复也按这个 id 分组。这里用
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

export interface QoderChatRequestContext {
  modelKey: string
  entry: QoderModelEntry | undefined
  cosyVersion: string
  businessBeginAt?: number
  /** 整个用户 turn 内复用的 request_set_id；续写时不能被内部续写消息改掉。 */
  requestSetId?: string
  /** business.name 保持首段用户输入；续写消息不参与命名。 */
  businessName?: string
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
   */
  uid?: string | null
}

/**
 * 拼一份 RemoteChatAsk 请求体（**未编码**的 JSON 对象）。
 */
export function buildQoderChatRequest(
  options: GenerateOptions,
  images: ResolvedRequestImages,
  request: QoderWireRequestOptions,
  context: QoderChatRequestContext,
): Record<string, unknown> {
  const supportsImages = request.supportsImages === true
  const replay = context.replay ?? createQoderReplayDiagnostics()
  const messages = buildOpenAiCompatMessages(options, images, {
    supportsImages,
    includeLeadingDeveloper: true,
    imageFallbackText: visionRefusalText,
    toolResultImages: 'when-supported',
    fallbackEmptyToolCallId: true,
    formatToolCallId: qoderWireToolCallId,
    mapMidConversation: midConversationUpdateToUserMessage,
    assistantEmptyContent: ' ',
    reasoningField: qoderReasoningDialect.outboundKey(),
    replayReasoning: (message) => extractQoderReplayReasoning(message, context.modelKey, replay, options.model),
  })

  const entry = context.entry
  const modelKey = context.modelKey
  // 预算由适配器按「目录声明 → QCS 模型覆盖 → QCS 默认值」解析后传进来。
  // DSH 仍可能按旧模型元数据传更大的值，因此只钳到当前模型预算，不再全局写死 32K。
  const outputLimit = positiveOutputLimit(request.defaultMaxTokens)
    ?? positiveOutputLimit(entry?.catalogMaxTokens)
    ?? positiveOutputLimit(entry?.defaultMaxTokens)
    ?? QODER_DEFAULT_MAX_OUTPUT_TOKENS
  const maxTokens = Math.max(1, Math.min(options.maxTokens ?? outputLimit, outputLimit))
  const tools = options.tools && options.tools.length > 0
    ? mapOpenAiCompatTools(options.tools, stripMetaSchema)
    : []
  // 出站前统一做身份句中转；必须在 recordId 之前，保证重试的字节稳定。
  for (let index = 0; index < messages.length; index++) {
    messages[index] = guardQoderWireMessage(messages[index]!)
  }
  const requestSetId = context.requestSetId ?? qoderRequestSetId(context.sessionId, options.messages)
  const requestId = randomUUID()

  const thinking = resolveQoderThinking(options.reasoningEffort, request)
  const parameters: Record<string, unknown> = { max_tokens: maxTokens }
  if (options.temperature !== undefined) parameters.temperature = options.temperature
  // DSH 的 GenerateOptions 没有 top_p，这里不发（fixture 里的 top_p 是合成构造器自己的输入）。
  if (thinking !== undefined) {
    parameters.enable_thinking = thinking.enable_thinking
    if (thinking.reasoning_effort !== undefined) parameters.reasoning_effort = thinking.reasoning_effort
  }

  const lastUserText = context.businessName ?? qoderBusinessName(options.messages)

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
    system: '',
    task_id: 'common',
    tools,
    version: '3',
  }
}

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

export interface QoderParsedUsage {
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

export interface QoderStreamState extends OpenAiCompatStreamStateBase {
  /** 本次请求的上行模型 key，写入 `finish.replayState` 防止跨模型或改名误回放。 */
  replayModel: string | null
  hasContent: boolean
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  reasoningTokens: number
}

export function createQoderStreamState(modelKey?: string): QoderStreamState {
  return {
    ...createOpenAiCompatStreamBase(),
    replayModel: modelKey ?? null,
    hasContent: false,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  }
}

function recordQoderUsage(rawUsage: unknown, state: QoderStreamState): void {
  const usage = parseQoderUsage(rawUsage)
  if (usage === undefined) return
  state.sawUsage = true
  state.inputTokens = usage.inputTokens
  state.cacheReadTokens = usage.cacheReadTokens
  state.cacheWriteTokens = usage.cacheWriteTokens
  state.outputTokens = usage.outputTokens
  state.reasoningTokens = usage.reasoningTokens
}

/** 喂一行 SSE（先处理 `event:finish` 与外层 `RemoteChatAsk` 信封，再交由共享 OpenAI 状态机）。 */
export function processQoderStreamLine(line: string, state: QoderStreamState): StreamChunk[] {
  const trimmed = line.trim()
  if (state.finished) return []
  if (trimmed === 'event:finish' || trimmed.startsWith('event:finish ')) {
    state.done = true
    return closeQoderStream(state)
  }
  return processOpenAiCompatSseLine(line, state, closeQoderStream, (currentState, envelope) => {
    if (!isRecord(envelope)) return []
    const statusCode = optionalNumber(envelope.statusCodeValue) ?? statusFromQoderText(envelope.statusCode)
    if (statusCode !== undefined && statusCode !== 200) {
      throw classifyQoderEnvelopeFailure(statusCode, envelope)
    }

    const rawBody = envelope.body
    const innerStr = asString(rawBody)
    if (innerStr === '[DONE]') {
      currentState.done = true
      return closeQoderStream(currentState)
    }
    const parsedInner = innerStr !== undefined
      ? (innerStr === '' ? undefined : safeJsonParse(innerStr))
      : rawBody
    if (!isRecord(parsedInner)) return []
    const inner = parsedInner

    // 外层 statusCodeValue 可能是 200，但内层直接携带排队/额度/登录过期事实。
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

    // `deferToolStartUntilNamed` 防止空 name 被宿主固化成无法匹配的 `tool/call` 事件。
    return feedOpenAiCompatChunk(currentState, inner, {
      onUsage: recordQoderUsage,
      onDelta: (delta) => qoderReasoningDialect.observe(delta),
      splitToolCallOnDifferentId: true,
      deferToolStartUntilNamed: true,
    })
  })
}

/** 一次应答的 DSH 记账（缓存字段为 0 时省略）。 */
export function qoderStreamTokenUsage(state: QoderStreamState): TokenUsage {
  return formatCompatTokenUsage(state)
}

/** 冲刷所有打开的块，然后先发 `usage` 再发 `finish`（幂等）。 */
export function closeQoderStream(state: QoderStreamState): StreamChunk[] {
  return closeOpenAiCompatStream(state, {
    tokenUsage: qoderStreamTokenUsage,
    includeFunctionCall: true,
    skipUnstartedToolCalls: true,
    replayState: qoderReplayState,
  })
}

/** 按块索引生成来源标记；无推理块时省略（避免空数组被误判为「每块均未标记」）。 */
export function qoderReplayStateFor(
  blocks: readonly OutboundContentBlock[],
  modelKey: string | null,
): { response: unknown; blocks: unknown[] } | undefined {
  if (modelKey === null) return undefined
  if (!blocks.some((block) => block.type === 'reasoning')) return undefined
  return {
    response: { provider: PROVIDER_ID, model: modelKey, form: 'plaintext' },
    blocks: blocks.map((block) => (block.type === 'reasoning' ? {} : null)),
  }
}

function qoderReplayState(state: QoderStreamState): { response: unknown; blocks: unknown[] } | undefined {
  return qoderReplayStateFor(state.blocks, state.replayModel)
}

/** 没有终止事件的流是被截断的回复，不是一份完整答案。 */
export function assertQoderStreamComplete(state: QoderStreamState): void {
  assertOpenAiCompatStreamComplete(state, PROVIDER_NAME + ' stream ended before its terminal event', 'PROVIDER_ERROR')
}

const MAX_FAILURE_DETAIL_LENGTH = 600

/**
 * 上游「资源不足 / 排队中」的业务码与 subCode。
 *
 * 上游把它作为 **HTTP 200 + SSE 错误信封** 送达（\`statusCodeValue: 403\`），
 * body 里带着 403 → 10605 的码链、\`subCode: RESOURCE_LIMIT\`、排队人数与
 * \`retryAfterSeconds\`。它描述的是**上游容量**，不是凭据——把它分类成 AUTH
 */
export const QODER_ERROR_RESOURCE_LIMIT = '10605'

export const QODER_ERROR_SUB_RESOURCE_LIMIT = 'RESOURCE_LIMIT'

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
 * 上游「每日额度用尽，确认后可用 Credits 付费续用」的业务码。
 *
 * 403 + 146 会带 `subCode: MODEL_PAID_CONFIRM_REQUIRED` 与
 * `confirmationExpiresAt`；后者是确认页的期限，不是额度重置时间。它描述的是
 * 额度 / 付费确认，不是凭据失效——归 AUTH 会把仍有效的登录态误标成需要重新
 * 登录，还会让号池走重新授权而不是额度冷却。
 */
export const QODER_ERROR_PAID_CONFIRM_REQUIRED = '146'

/** 付费续用确认门的 subCode；专属资源包余额不足的 147 也使用同一枚。 */
export const QODER_ERROR_SUB_PAID_CONFIRM_REQUIRED = 'MODEL_PAID_CONFIRM_REQUIRED'

/**
 * 一次失败里上游报出来的事实（信封层与 body 层都扫，所以字段在哪一层都不丢）。
 *
 * 这些字段是上游自己的词汇：`queueCount` / `retryAfterSeconds` /
 * `serviceAvailable` / `isQueued` 描述的是上游当下的容量状态。
 */
export interface QoderFailureFacts {
  codes: string[]
  subCodes: string[]
  messages?: string[]
  queueCount?: number
  /** 上游建议的重试等待秒数。 */
  retryAfterSeconds?: number
  serviceAvailable?: boolean
  isQueued?: boolean
  /** 被排队的模型 key（上游的模型标识，不是 DSH 的公开 id）。 */
  modelKey?: string
  pricingUrl?: string
  upgradeUrl?: string
  quotaExceeded?: boolean
}

/** 事实扫描的深度与节点上限：上游的错误体很小，但别让它变成一次无界的走树。 */
const FAILURE_FACT_MAX_DEPTH = 8
const FAILURE_FACT_MAX_NODES = 240

function qoderCodeText(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed === '' ? undefined : trimmed
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return undefined
}

function qoderUrlText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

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
 */
const QODER_MODEL_UNAVAILABLE_WORDING =
  /\bmodel\b[^"\\\n]{0,48}\b(?:temporarily\s+)?(?:unavailable|not\s+available|busy)\b|\b(?:service|upstream)\b[^"\\\n]{0,32}\b(?:temporarily\s+)?unavailable\b|(?:模型|服务|上游)[^"\\\n]{0,24}(?:暂不可用|暂时不可用|不可用|繁忙|暂忙)/i

function hasQoderQueueWording(text: string): boolean {
  return /RESO?URCE_LIMIT|REOSURCE_LIMIT|\b10605\b|queueCount|queue_count|isQueued|is_queued|正在排队|排队等待|模型排队|queue(?:d|ing)\b/i.test(text)
}

/**
 * 上游是不是在说「资源不足 / 排队中」。
 *
 * 认两种凭据：上游**点名**的（`RESOURCE_LIMIT` / `REOSURCE_LIMIT` / 10605）与 403 搭配的容量信号
 * （服务不可用 / 这次在排队 / 前面排了人 / 消息明说排队）。点名的凭据压过状态码——429 带上
 * RESOURCE_LIMIT 说的是「上游没容量」，不是「这个账号被限流」（与 kimi-code 把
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
  queueCount?: number
  serviceAvailable?: boolean
  isQueued?: boolean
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
 * 认四种凭据：业务码 112 / 110 / 146、付费续用的 `MODEL_PAID_CONFIRM_REQUIRED`
 * subCode，以及 403 搭配的额度信号（`isQuotaExceeded` / 购买页）。
 * 额度用尽不是「这个账号坏了」，所以它归 QUOTA 而不是 AUTH——它只能等周期重置或加购。
 */
function isQoderQuotaExhausted(facts: QoderFailureFacts, status: number | undefined): boolean {
  if (facts.codes.includes(QODER_ERROR_QUOTA_EXCEEDED)) return true
  if (facts.codes.includes(QODER_ERROR_DAILY_QUOTA_EXCEEDED)) return true
  if (isQoderPaidConfirmRequired(facts)) return true
  if (status !== undefined && status !== 403) return false
  return facts.quotaExceeded === true || facts.pricingUrl !== undefined
}

/** 上游是否要求先确认改用 Credits 付费续用（146 / 147 共用同一种 subCode）。 */
function isQoderPaidConfirmRequired(facts: QoderFailureFacts): boolean {
  if (facts.codes.includes(QODER_ERROR_PAID_CONFIRM_REQUIRED)) return true
  return facts.subCodes.some((code) => code.toUpperCase() === QODER_ERROR_SUB_PAID_CONFIRM_REQUIRED)
}

const QODER_PAID_CONFIRM_FAILURE_MARKER = new WeakSet<LlmError>()

/** 这次失败是否在要求用户确认改用 Credits 付费续用。 */
export function isQoderPaidConfirmFailure(error: unknown): boolean {
  return error instanceof LlmError && QODER_PAID_CONFIRM_FAILURE_MARKER.has(error)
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
  const codes = [...facts.subCodes, ...facts.codes]
    .filter((code, index, all) => code !== '' && code !== String(status) && all.indexOf(code) === index)
  if (codes.length > 0) details.push('code ' + codes.join(' / '))
  const url = facts.pricingUrl ?? facts.upgradeUrl
  if (url !== undefined) details.push(url)
  const tail = details.length === 0 ? '' : '：' + details.join('，')
  if (isQoderPaidConfirmRequired(facts)) {
    return PROVIDER_NAME + ' 的可用额度已用尽：上游要求先确认是否使用 Credits 按付费单价继续本次请求。'
      + '本线路会自动确认使用积分并重试；如果仍看到这条消息，说明自动确认没有成功，请检查账号 Credits 或稍后再试。'
      + '账号仍是登录状态，不需要重新登录。' + tail
  }
  return PROVIDER_NAME + ' 额度已用尽，当前请求被上游拒绝' + tail
    + '。额度恢复之前这一请求不会成功；可以等周期重置，或在额度页升级套餐。'
}

/**
 * 把一次失败（非 2xx 响应，或信封里的错误状态）分类成 DSH failure。
 * 错误码是 harness 的共享词汇而不是本线路自己的：号池认得 `AUTH`
 * （「这个账号必须重新登录」），而重试集合不会捡起一次套餐拒绝。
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

function queueServerError(
  message: string,
  facts: QoderFailureFacts,
  options: { status?: number },
): LlmError {
  const after = facts.retryAfterSeconds
  const err = new LlmError(
    message,
    'SERVER',
    after === undefined || after <= 0 ? options : { ...options, providerRetryAfterMs: after * 1000 },
  )
  QODER_QUEUE_FAILURE_MARKER.add(err)
  QODER_QUEUE_FACTS.set(err, facts)
  return err
}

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
    const error = new LlmError(qoderQuotaExhaustedMessage(facts, status) + suffix, 'QUOTA', options)
    if (isQoderPaidConfirmRequired(facts)) QODER_PAID_CONFIRM_FAILURE_MARKER.add(error)
    return error
  }
  if (isQoderModelUnavailable(facts, status, detail)) {
    return queueServerError(qoderModelUnavailableMessage(facts, status) + suffix, facts, options)
  }
  if (isQoderResourceLimited(facts, status, detail)) {
    return queueServerError(qoderResourceLimitMessage(facts, status) + suffix, facts, options)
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
