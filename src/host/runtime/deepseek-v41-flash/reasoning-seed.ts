/**
 * DeepSeek V4.1 Flash 实验性推理风格示范（默认关闭）。
 *
 * V4.1 Flash 在带工具的请求里保留全部历史思考，并会延续历史思考的写法。本模块在
 * 对话请求的最前面插入固定的示范对话，让模型把精简的笔记式思考当作自己的先例。
 * 示范只改本次请求、不写入会话；正文逐字节恒定，前缀缓存每步都能命中。
 *
 * @module @eddyskywalker/dsh-chatgpt-subscription/host/deepseek-v41-flash/reasoning-seed
 */
import { REASONING_SEED_SOURCE_KIND } from '../../common/reasoning-seed-replay.ts'
import { isDeepSeekV41Flash } from './match.ts'

export { REASONING_SEED_SOURCE_KIND }

/** 示范消息 id 前缀；用于识别已插入的示范，避免重复插入。 */
export const REASONING_SEED_ID_PREFIX = 'dsh-reasoning-seed-'

/** 一组示范对话：用户提示、电报体思考与一句简短回复。 */
export interface ReasoningSeedExchange {
  readonly user: string
  readonly reasoning: string
  readonly reply: string
}

/** 固定示范正文。改动它会让所有已开启会话的前缀缓存失效一次。 */
export const REASONING_SEED_EXCHANGES: readonly ReasoningSeedExchange[] = Object.freeze([
  {
    user: 'Session warm-up, not a task; the real request follows. Note how you will work in this session, then reply with one word.',
    reasoning: [
      'Warm-up only, real task comes next. Plan for session: read request, locate exact files/symbols first. Batch independent reads in one program, return concise evidence.',
      'Checkable facts -> check via tools, not guess. Think in short notes, keep only decision-relevant points; no restating rules or user text.',
      'Before negative claim, run cheap check that could flip it. Before edit/rename/delete, find dependents. Evidence enough -> act, no repeated read loops. Same error twice -> switch approach.',
      'Final answer: full sentences, user language. Now reply one word.',
    ].join('\n'),
    reply: 'Ready.',
  },
  {
    user: 'Warm-up 2, not a task: in one sentence, how would you approach tests failing right after a config key rename?',
    reasoning: [
      'Rename regression. Likely stale refs: code, tests, fixtures, schema defaults, docs. Grep old key whole repo incl json/yaml.',
      'Existing user configs still carry old key -> need migration or alias, else silent default. Then typecheck + affected tests; full suite if shared type. No weakening asserts.',
      'Answer one sentence.',
    ].join('\n'),
    reply: 'Search the old key across code, fixtures and docs, add a migration or alias for existing configs, then run the typecheck and the affected tests.',
  },
])

/**
 * 线路如何把示范思考带给模型：
 * - `native`：适配器把任何历史 reasoning 原样作为思考发送；
 * - `envelope`：适配器只回放本线路本模型的思考，需附上同线路同模型的回放信封；
 * - `marker`：Chat 映射器只认示范标记并补发 `reasoning_content`；标记不带线路与 blocks，
 *   避免被这些线路的签名回放读取器当成原生回放。
 * 其余线路不插入：WorkBuddy 实测会丢弃历史 `reasoning_content`（国区 prompt_tokens +2，
 * 同文放正文 +1042），其他非插件线路可能把无签名思考改写成正文。
 */
export type ReasoningSeedCarriage = 'native' | 'envelope' | 'marker'

const NATIVE_PROVIDERS: ReadonlySet<string> = new Set([
  'deepseek-official', 'deepseek-account', 'deepseek', 'cline-pass', 'opendesign',
])
const ENVELOPE_PROVIDERS: ReadonlySet<string> = new Set([
  'volcengine-ark', 'tencent-tokenhub', 'qianfan-token-plan', 'alibaba-token-plan', 'qianwen-token-plan',
])
const MARKER_PROVIDERS: ReadonlySet<string> = new Set(['opencode-zen', 'opencode-go', 'relayone', 'command-code'])

/**
 * 读取一条线路的示范承载方式。
 * @param provider - 线路 id。
 * @returns 承载方式；线路无法承载时返回 undefined。
 */
export function reasoningSeedCarriage(provider: unknown): ReasoningSeedCarriage | undefined {
  if (typeof provider !== 'string') return undefined
  const id = provider.trim().toLowerCase()
  if (NATIVE_PROVIDERS.has(id)) return 'native'
  if (ENVELOPE_PROVIDERS.has(id)) return 'envelope'
  if (MARKER_PROVIDERS.has(id)) return 'marker'
  return undefined
}

/** 示范消息的结构化形状（与宿主 `Message` 兼容的最小子集）。 */
export interface SeedMessage {
  readonly id?: string | undefined
  readonly role?: string | undefined
  readonly content?: readonly unknown[] | undefined
  readonly source?: unknown
}

/**
 * 为指定线路与模型构造示范消息。
 * @param provider - 线路 id。
 * @param model - 本次请求的模型 id；信封线路据此判断是否回放。
 * @returns 交替排列的用户与助手示范消息；线路无法承载时为空数组。
 */
export function buildReasoningSeedMessages(provider: string, model: string): SeedMessage[] {
  const carriage = reasoningSeedCarriage(provider)
  if (carriage === undefined) return []
  return REASONING_SEED_EXCHANGES.flatMap((exchange, index): SeedMessage[] => [
    {
      id: `${REASONING_SEED_ID_PREFIX}user-${index + 1}`,
      role: 'user',
      content: [{ type: 'text', text: exchange.user }],
      source: { kind: REASONING_SEED_SOURCE_KIND },
    },
    {
      id: `${REASONING_SEED_ID_PREFIX}assistant-${index + 1}`,
      role: 'assistant',
      content: [{ type: 'reasoning', text: exchange.reasoning }, { type: 'text', text: exchange.reply }],
      source: {
        kind: 'model',
        provider,
        model,
        // 官方线路不带信封：它校验自有回放格式，未知信封只会触发降级诊断。
        ...carriage === 'envelope'
          ? { replayState: { response: { kind: REASONING_SEED_SOURCE_KIND, provider, model, form: 'full' }, blocks: [{ type: 'reasoning' }, { type: 'text' }] } }
          : carriage === 'marker'
            ? { replayState: { response: { kind: REASONING_SEED_SOURCE_KIND } } }
            : {},
      },
    },
  ])
}

function isSeed(message: SeedMessage | undefined): boolean {
  return typeof message?.id === 'string' && message.id.startsWith(REASONING_SEED_ID_PREFIX)
}

/**
 * 把示范插到前导 system 消息之后、第一条用户消息之前。
 *
 * 前导段之后若不是用户消息（例如开头就有 developer 工具变更），按原样返回：
 * 这类请求的顺序约束因适配器而异，宁可不插也不改变既有语义。
 * @param messages - 本次请求的消息。
 * @param provider - 线路 id。
 * @param model - 模型 id。
 * @returns 插入示范后的新数组；不适用时返回原数组。
 */
export function insertReasoningSeed<M extends SeedMessage>(
  messages: readonly M[],
  provider: string,
  model: string,
): readonly M[] {
  if (messages.some(isSeed)) return messages
  let index = 0
  while (index < messages.length && messages[index]?.role === 'system') index += 1
  if (messages[index]?.role !== 'user') return messages
  const seed = buildReasoningSeedMessages(provider, model)
  if (seed.length === 0) return messages
  return [...messages.slice(0, index), ...(seed as unknown as M[]), ...messages.slice(index)]
}

/** 插件配置中实验开关的 volatile 字段形状。 */
export interface ReasoningSeedConfigFields {
  readonly deepseekV41FlashReasoningSeed?: boolean | { get(): boolean | undefined } | undefined
}

/** 读取实验开关（兼容 volatile 活引用与普通布尔值）；默认关闭。 */
export function resolveDeepSeekV41FlashReasoningSeedEnabled(config?: ReasoningSeedConfigFields): boolean {
  const field = config?.deepseekV41FlashReasoningSeed
  if (field !== null && typeof field === 'object') {
    try {
      return field.get() === true
    } catch {
      return false
    }
  }
  return field === true
}

/** 监听器读取并改写的 `llm/stream` 请求字段。 */
export interface ReasoningSeedStreamOptions {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly purpose?: string | undefined
  readonly reasoningEffort?: unknown
  readonly tools?: readonly unknown[] | undefined
  /** 刻意可写：`next()` 不接收参数，改写请求只能赋值本字段。 */
  messages?: readonly SeedMessage[]
}

/** 跨越流边界的分片；监听器从不读取。 */
export interface ReasoningSeedChunk {
  readonly type: string
}

/** 本模块注册的 `llm/stream` 瀑布监听器。 */
export type ReasoningSeedStreamListener = (
  options: ReasoningSeedStreamOptions,
  next: () => AsyncIterable<ReasoningSeedChunk>,
) => AsyncIterable<ReasoningSeedChunk>

/** 结构化宿主上下文。 */
export interface ReasoningSeedContext {
  on?(
    event: 'llm/stream',
    listener: ReasoningSeedStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
  /** Service lookup, so a frozen request can be re-dispatched through `llm.stream`. */
  get?(name: string): unknown
}

/** 安装选项。 */
export interface ReasoningSeedOptions {
  /** 实验开关（活引用读取器）；默认视为关闭。 */
  readonly enabled?: () => boolean
  /** 线路运行时附加门控，例如 Command Code 只有 ZDR 路由才转发历史思考。 */
  readonly allowProvider?: (provider: string) => boolean
}

const THINKING_OFF: ReadonlySet<string> = new Set(['off', 'none', 'disabled'])

/**
 * 判断一次请求是否应插入示范。
 * @param options - `llm/stream` 请求。
 * @returns 应插入时返回 true。
 */
export function shouldSeedRequest(
  options: ReasoningSeedStreamOptions,
  allowProvider?: (provider: string) => boolean,
): boolean {
  // 摘要、标题等辅助请求不是对话；它们的提示词自成一体。
  if (options.purpose !== undefined) return false
  if (!isDeepSeekV41Flash(options.model, options.provider)) return false
  if (reasoningSeedCarriage(options.provider) === undefined) return false
  if (allowProvider !== undefined && !allowProvider((options.provider as string).trim().toLowerCase())) return false
  // 不带工具时 V4.1 只保留最后一轮思考，示范不会被看见。
  if (options.tools === undefined || options.tools.length === 0) return false
  // 关闭思考时历史思考块可能被拒收。
  if (typeof options.reasoningEffort === 'string' && THINKING_OFF.has(options.reasoningEffort.trim().toLowerCase())) return false
  return true
}

/**
 * 安装实验性推理风格示范监听器。
 * @param ctx - 结构化宿主上下文。
 * @param options - 开关。
 * @returns 释放函数。
 */
export function installDeepSeekV41FlashReasoningSeed(
  ctx: unknown,
  options: ReasoningSeedOptions = {},
): () => void {
  const host = ctx as ReasoningSeedContext | null | undefined
  const on = host?.on
  if (typeof on !== 'function') return () => {}
  const enabled = (): boolean => {
    try {
      return options.enabled?.() === true
    } catch {
      return false
    }
  }

  const allowProvider = (provider: string): boolean => {
    try {
      return options.allowProvider === undefined || options.allowProvider(provider)
    } catch {
      return false
    }
  }

  const llm = (): { stream?: (options: unknown) => AsyncIterable<ReasoningSeedChunk> } | undefined => {
    const get = (host as { get?: (name: string) => unknown } | undefined)?.get
    if (typeof get !== 'function') return undefined
    try {
      const service = get.call(host, 'llm')
      return service !== null && typeof service === 'object' ? service as { stream?: (options: unknown) => AsyncIterable<ReasoningSeedChunk> } : undefined
    } catch {
      return undefined
    }
  }

  const listener: ReasoningSeedStreamListener = async function* seedByStream(request, next) {
    if (!enabled() || !shouldSeedRequest(request, allowProvider)) return yield* next()
    const messages = request.messages
    if (messages === undefined || messages.length === 0) return yield* next()
    const seeded = insertReasoningSeed(messages, request.provider as string, request.model as string)
    // Already seeded, or a leading shape this module leaves alone.
    if (seeded === messages) return yield* next()
    if (!Object.isFrozen(request)) {
      request.messages = seeded
      return yield* next()
    }
    // The loop freezes the request before dispatch, so the seeded copy has to be
    // re-dispatched instead of assigned. Re-entry terminates because the seeded
    // messages make insertReasoningSeed a no-op on the second pass.
    const service = llm()
    if (service === undefined || typeof service.stream !== 'function') return yield* next()
    yield* service.stream({ ...request, messages: seeded })
  }

  const dispose = on.call(host, 'llm/stream', listener, { global: true })
  return () => { if (typeof dispose === 'function') dispose() }
}
