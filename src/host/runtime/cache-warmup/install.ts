// 工具始终注册；存储、会话或投影服务缺席时安静降级。

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  CACHE_WARMUP_DEFAULTS,
  FileResultReferenceStore,
  cacheWarmupBudget,
  cacheWarmupSnapshot,
  cacheWarmupUsageVersion,
  projectToolResult,
  recordCacheWarmupUsage,
  type CacheWarmupDurableHint,
  type PreviewBudget,
  type ProjectionResult,
  type ResultReferenceStore,
} from './index.ts'
import {
  cacheWarmupErrorLabel,
  logCacheWarmup,
  type CacheWarmupExitReason,
  type CacheWarmupLogEvent,
  type CacheWarmupLogger,
} from './logging.ts'
import { CACHE_WARMUP_PTC_TRANSPORT_TOOLS, isPtcTransportName } from './projection.ts'
import {
  CACHE_WARMUP_RESULT_TOOL,
  createCacheWarmupResultTool,
  type CacheWarmupCheckpointInput,
  type CacheWarmupCheckpointResult,
} from './result-tool.ts'
import { CACHE_WARMUP_RETRIEVAL_TOOLS, cacheWarmupExactEvidenceIntentOf, cacheWarmupNavigationIntentOf } from './retrieval-intent.ts'
import type { CacheWarmupSettings } from './settings.ts'
import { isControlledProvider, matchesControlledProviderList } from '../../common/model-request-control.ts'
import { promptCachePolicyOf } from '../../common/prompt-cache-policy.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'

export const CACHE_WARMUP_PROVIDER = 'kimi-code'

export const CACHE_WARMUP_SOURCE_TOOL = 'run_code'

// 只投影程序传输、Shell 与后台任务输出；read/edit/grep 等源码工具保持原样。
export const CACHE_WARMUP_SOURCE_TOOLS: ReadonlySet<string> = new Set([
  ...CACHE_WARMUP_PTC_TRANSPORT_TOOLS,
  'win_bash',
  'bash',
  'pwsh',
  'job_output',
])

export const CACHE_WARMUP_SECTION_NAME = 'plugin:cache-warmup'

export const CACHE_WARMUP_SECTION_ORDER = 225

const CHECKPOINT_GUIDANCE = '- When `[METER]` shows context crossing the soft watermark and you finish a logical milestone, you may call `cache_warmup_result` with `action: "checkpoint"` and concise `handoffNotes` to request one-shot compaction at the end of the turn, or add `timing: "next_safe_step"` to request it at the next safe step while busy (a one-time request, not immediate; `armCompaction: false` cancels it).'

export const CACHE_WARMUP_GUIDANCE = [
  '## Result previews',
  '',
  'On large `run_code`/`code_run` results this line may replace the output with a preview: a short description plus one or more `ref://<session>/<sha256>` handles.',
  '',
  '- A preview is **not** the full result. It states `complete`, `omitted` and `nextOffset` explicitly; treat an incomplete preview as incomplete data, not as the whole output.',
  '- To read the original, call `cache_warmup_result` with `action: "page"` and that `refId` (pass `query` to jump directly to a literal keyword/error in text logs, or follow `offset` / `nextOffset` until `complete` is true).',
  '- Page in small slices (`limit` around 64-120 lines, `maxBytes` at most 8-16 KB) and read only the slice you actually need. Reading a whole stored result back in one call re-sends what the preview just saved.',
  '- `action: "release"` drops the stored copy. The preview already in the conversation stays identical; it simply can no longer be read back.',
  CHECKPOINT_GUIDANCE,
  '- Source code, type and contract definitions, and mixed evidence are never summarized: their bodies stay verbatim in the stored result. A composite `code_run` result may arrive as a member index; use the ref to read the exact body.',
  '- When a program returns many reads, matches or edits, return a filtered or summarized subset rather than the whole batch: everything you return is processed again on the next turn.',
].join('\n')

const GUIDANCE_WITHOUT_CHECKPOINT = CACHE_WARMUP_GUIDANCE.replace(CHECKPOINT_GUIDANCE + '\n', '')

export type ModelRequestCheck = () => boolean

export function cacheWarmupSectionText(compactOnModelRequest?: ModelRequestCheck) {
  return () => compactOnModelRequest?.() === false ? GUIDANCE_WITHOUT_CHECKPOINT : CACHE_WARMUP_GUIDANCE
}

export interface CacheWarmupRoute {
  readonly provider?: string
  readonly model?: string
  readonly sessionId?: string
}

interface CacheWarmupAgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: { readonly id?: unknown }
    requestHeader?(): { readonly config?: { readonly provider?: unknown } } | undefined
  }
  readonly options?: { readonly provider?: unknown }
}

export function cacheWarmupRouteOf(agent: unknown): CacheWarmupRoute {
  const record = (typeof agent === 'object' && agent !== null ? agent : undefined) as CacheWarmupAgentLike | undefined
  const session = record?.session
  let provider: string | undefined
  try {
    provider = stringOf(session?.requestHeader?.()?.config?.provider)
  } catch {
    // 会话正在拆除、或这一代宿主没有 requestHeader：退回 agent options。
    provider = undefined
  }
  if (provider === undefined) provider = stringOf(record?.options?.provider)
  const detected = readScopeRoute(agent)
  if (provider === undefined) provider = detected.provider
  const model = detected.model
  // 会话 id 只认会话头，退一步才用 agent 自己的 id：前者是日志与引用归属的真名。
  const sessionId = stringOf(session?.header?.id) ?? stringOf(record?.id)
  return {
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(sessionId === undefined ? {} : { sessionId }),
  }
}

export interface CacheWarmupOptions {
  // 必须是函数：volatile 设置保存时就地改值，apply 时缓存一次会让开关在会话中途失效。
  settings: () => CacheWarmupSettings
  store?: () => ResultReferenceStore | undefined
  observeTool?: (exec: unknown, result: unknown, decision: unknown) => void
  durableHint?: (sessionId: string, provider?: string) => CacheWarmupDurableHint | undefined
  admitRoute?: (route: CacheWarmupRoute) => boolean
  parallelReads?: (route: CacheWarmupRoute) => boolean
  /** Optional provider cache TTL lookup used by passive stream usage recording. */
  cacheTtlMs?: (provider: string, model?: string) => number | undefined
  compactOnModelRequest?: ModelRequestCheck
  /** Optional milestone checkpoint handler (including next_safe_step requests with timing and agent). */
  onCheckpoint?: (input: CacheWarmupCheckpointInput) => CacheWarmupCheckpointResult | undefined
}

export interface CacheWarmupContext {
  effect?<T>(execute: () => T, label?: string): unknown
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  get?(name: string): unknown
  logger?: CacheWarmupLogger
}

interface ToolsService {
  register(tool: ToolDefinition): () => void
  get?(name: string, scope?: unknown): unknown
}

interface PromptSectionContextLike {
  readonly scope?: unknown
  readonly agent?: unknown
  readonly modelSelection?: unknown
}

interface SystemPromptService {
  section(section: {
    name: string
    order: number
    retirement?: string
    text: (context?: PromptSectionContextLike) => string
  }): () => void
}

interface CacheWarmupSnapshotLike {
  readonly warmup?: unknown
  readonly consecutiveHits?: unknown
  readonly hitRatio?: unknown
}

interface CacheWarmupMetrics {
  readonly warmup?: boolean
  readonly consecutiveHits?: number
  readonly hitRatio?: number
}

function exitReasonOf(consecutiveHits: number | undefined): CacheWarmupExitReason {
  return consecutiveHits !== undefined && consecutiveHits >= CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired
    ? 'settled'
    : 'dropped'
}

const MOUNTED = Symbol.for('dsh-chatgpt-subscription.mounted-modules')

const MODULE_ID = 'cache-warmup'

function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

function claimMount(ctx: CacheWarmupContext): (() => void) | undefined {
  const registry = globalThis as { [MOUNTED]?: unknown }
  const existing = registry[MOUNTED]
  const mounted = existing instanceof Set ? existing as Set<string> : new Set<string>()
  if (existing !== mounted) registry[MOUNTED] = mounted
  if (mounted.has(MODULE_ID)) return undefined
  mounted.add(MODULE_ID)
  const release = (): void => { mounted.delete(MODULE_ID) }
  // 两条释放路径：调用方自己卸（返回值），以及整个上下文被拆掉时兜底。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => release, 'dsh-chatgpt-subscription: cache warmup mount')
  }
  return release
}

function readCacheWarmupSnapshot(sessionId: string, provider?: string, model?: string): CacheWarmupSnapshotLike | undefined {
  try {
    const raw: unknown = cacheWarmupSnapshot(sessionId, undefined, provider, model)
    return typeof raw === 'object' && raw !== null ? raw as CacheWarmupSnapshotLike : undefined
  } catch {
    return undefined
  }
}

export function installCacheWarmup(ctx: CacheWarmupContext, options: CacheWarmupOptions): () => void {
  const release = claimMount(ctx)
  if (release === undefined) return () => undefined

  const serviceOf = <T>(name: string): T | undefined => {
    const read = ctx.get
    if (typeof read !== 'function') return undefined
    try {
      return read.call(ctx, name) as T | undefined
    } catch {
      // 这一代宿主没有这个服务：按缺席处理，而不是让整个 apply 抛出去。
      return undefined
    }
  }

  const track = (execute: () => unknown, label: string): void => {
    if (typeof ctx.effect === 'function') ctx.effect(execute, label)
    else execute()
  }

  const loggerOf = (): CacheWarmupLogger | undefined => ctx.logger ?? serviceOf<CacheWarmupLogger>('logger')

  const log = (event: CacheWarmupLogEvent): void => {
    logCacheWarmup(loggerOf(), event)
  }

  let ownedStore: ResultReferenceStore | undefined

  const storeOf = (): ResultReferenceStore | undefined => {
    if (options.store !== undefined) {
      try {
        return options.store()
      } catch (error) {
        // 只记稳定身份（name/code）：异常消息可能带着路径、命令片段或原文。
        loggerOf()?.warn?.('[dsh-chatgpt-subscription] cache warmup store injection failed: ' + cacheWarmupErrorLabel(error))
        return undefined
      }
    }
    if (ownedStore !== undefined) return ownedStore
    try {
      // 构造参数由核心的 CACHE_WARMUP_DEFAULTS 补齐；这里不替它编造路径或上限。
      const construct = FileResultReferenceStore as unknown as new () => ResultReferenceStore
      ownedStore = new construct()
      void ownedStore.maintain?.().catch(() => undefined)
    } catch (error) {
      loggerOf()?.warn?.('[dsh-chatgpt-subscription] cache warmup store unavailable: ' + cacheWarmupErrorLabel(error))
      return undefined
    }
    return ownedStore
  }

  // 工具：始终注册。存储缺席或开关关闭时返回结构化错误/原样结果，而不是让工具
  // 清单在会话中途变化（那会让整段工具前缀失效）。
  track(() => {
    const tools = serviceOf<ToolsService>('tools')
    if (tools === undefined) {
      // 老宿主、或工具服务比本模块晚 settle：安静降级。
      return () => undefined
    }
    return tools.register(createCacheWarmupResultTool({
      provider: CACHE_WARMUP_PROVIDER,
      allowProvider: provider => isControlledProvider(provider),
      ...(options.admitRoute === undefined ? {} : { allowRoute: options.admitRoute }),
      routeOf: exec => cacheWarmupRouteOf((exec as { agent?: unknown } | undefined)?.agent),
      store: storeOf,
      historyEnabled: () => options.settings().retrievalEnabled === true,
      compactOnModelRequest: options.compactOnModelRequest,
      ...(options.onCheckpoint === undefined ? {} : { onCheckpoint: options.onCheckpoint }),
      log,
    }))
  }, 'dsh-chatgpt-subscription: cache warmup result tool')

  // 引导词：同一会话内首步锁定、绝不随开关中途改字（保护前缀缓存）；同时按工具可见性
  // 与受支持线路门控——在非插件未准入线路或禁用了该工具的 scope 中返回空串，
  // 避免浪费系统提示词 token 并配合 0.2.3+ `retirement` 优雅退役。
  const sectionTextBySession = new WeakMap<object, string>()
  const isRouteEligibleForGuidance = (route: CacheWarmupRoute): boolean => {
    if (route.provider === undefined) return true
    if (isControlledProvider(route.provider)) return true
    if (options.admitRoute !== undefined) {
      try {
        return options.admitRoute(route) === true
      } catch {
        return false
      }
    }
    return false
  }
  const baseSectionText = cacheWarmupSectionText(options.compactOnModelRequest)
  track(() => {
    const systemPrompt = serviceOf<SystemPromptService>('systemPrompt')
    if (systemPrompt === undefined) return () => undefined
    return systemPrompt.section({
      name: CACHE_WARMUP_SECTION_NAME,
      order: CACHE_WARMUP_SECTION_ORDER,
      retirement: 'The cache_warmup_result tool is no longer available. Its instructions no longer apply.',
      text: (context?: PromptSectionContextLike): string => {
        const scope = context?.scope ?? context?.agent
        if (scope === undefined) return baseSectionText()
        const tools = serviceOf<ToolsService>('tools')
        if (typeof tools?.get === 'function') {
          try {
            if (tools.get(CACHE_WARMUP_RESULT_TOOL) !== undefined && tools.get(CACHE_WARMUP_RESULT_TOOL, scope) === undefined) {
              return ''
            }
          } catch {
            // 探测失败（例如 0.2.3 根注册表尚未挂载）不阻止正常渲染。
          }
        }
        const bucket = typeof scope === 'object' && scope !== null
          ? ((scope as { session?: unknown }).session && typeof (scope as { session?: unknown }).session === 'object'
              ? (scope as { session: object }).session
              : scope)
          : undefined
        if (bucket !== undefined) {
          const locked = sectionTextBySession.get(bucket)
          if (locked !== undefined) return locked
        }
        const scopeRoute = readScopeRoute(scope, context?.modelSelection)
        const fallbackRoute = cacheWarmupRouteOf(scope)
        const resolved: CacheWarmupRoute = {
          provider: scopeRoute.provider ?? fallbackRoute.provider,
          model: scopeRoute.model ?? fallbackRoute.model,
          sessionId: scopeRoute.sessionId ?? fallbackRoute.sessionId,
        }
        const text = isRouteEligibleForGuidance(resolved) ? baseSectionText() : ''
        if (bucket !== undefined && resolved.provider !== undefined) {
          sectionTextBySession.set(bucket, text)
        }
        return text
      },
    })
  }, 'dsh-chatgpt-subscription: cache warmup prompt section')

  const warmupState = new Map<string, boolean>()

  const trackWarmup = (sessionId: string, budget: PreviewBudget, provider?: string, model?: string): CacheWarmupMetrics => {
    const snapshot = readCacheWarmupSnapshot(sessionId, provider, model)
    const warmup = booleanOf(snapshot?.warmup) ?? booleanOf(budget.warmup)
    const consecutiveHits = numberOf(snapshot?.consecutiveHits) ?? numberOf(budget.consecutiveHits)
    const hitRatio = numberOf(snapshot?.hitRatio) ?? numberOf(budget.hitRatio)
    const scope = (provider ?? CACHE_WARMUP_PROVIDER) + ':' + sessionId
    const previous = warmupState.get(scope)
    if (previous === true && warmup === false) {
      const reason = exitReasonOf(consecutiveHits)
      log({
        event: 'warmup-exit',
        session: sessionId,
        reason,
        ...(consecutiveHits === undefined ? {} : { consecutiveHits }),
        ...(hitRatio === undefined ? {} : { hitRatio }),
      })
    }
    if (warmup !== undefined) warmupState.set(scope, warmup)
    return {
      ...(warmup === undefined ? {} : { warmup }),
      ...(consecutiveHits === undefined ? {} : { consecutiveHits }),
      ...(hitRatio === undefined ? {} : { hitRatio }),
    }
  }

  const projectDecision = async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    decision: PostToolDecision,
  ): Promise<PostToolDecision> => {
    if (decision.kind !== 'accept') return decision
    const sourceTool = CACHE_WARMUP_SOURCE_TOOLS.has(exec.name)
    const retrievalTool = CACHE_WARMUP_RETRIEVAL_TOOLS.has(exec.name)
    if (!sourceTool && !retrievalTool) return decision
    const settings = options.settings()
    // 两组开关独立：原日志路径行为不变；检索路径只有显式 true 才开启。
    const ptcRetrieval = isPtcTransportName(exec.name) && settings.retrievalEnabled === true
    if (sourceTool && !settings.enabled && !ptcRetrieval) return decision
    if (retrievalTool && settings.retrievalEnabled !== true) return decision
    const blocks = decision.content ?? result.content
    if (blocks.length === 0) return decision
    const baseNavigation = retrievalTool || ptcRetrieval ? cacheWarmupNavigationIntentOf(exec.agent) : undefined
    // grep/glob 超过最小预热预算时就允许进入核心判定；是否真正替换仍由核心的
    // 当前会话预算决定（预热 1200 / 稳态 8000）。只有可靠结构才会变成 preview，
    // 编辑/审查任务里的不可解析结果与原文回退规则完全不变。
    const isSearchPreviewCandidate =
      (exec.name === 'grep' || exec.name === 'glob')
      && blocks.reduce((sum, block) => {
        const text = typeof block === 'object' && block !== null && typeof (block as { text?: unknown }).text === 'string'
          ? (block as { text: string }).text
          : ''
        return sum + text.length
      }, 0) >= CACHE_WARMUP_DEFAULTS.warmupMaxChars
    const navigation = baseNavigation === true || isSearchPreviewCandidate ? true : baseNavigation
    // 明确审查/审计/逐行核对需要原文证据：即使 spill 已恢复全文，也不换成成员
    // 清单（普通检查/测试/分析提示词不触发，仍走无损成员清单）。只收紧复合清单策略。
    const preserveVerbatim = sourceTool && cacheWarmupExactEvidenceIntentOf(exec.agent)
    // 不确定、编辑或审查：连核心都不调用，原 value/content 决策原样交回。
    if (retrievalTool && navigation !== true) return decision
    if (sourceTool && !settings.enabled && navigation !== true) return decision
    const route = cacheWarmupRouteOf(exec.agent)
    const admittedProviders = settings.providers ?? [CACHE_WARMUP_PROVIDER]
    const routeAdmitted = route.provider !== undefined && (
      matchesControlledProviderList(route.provider, admittedProviders)
      || (admittedProviders.length > 0 && options.admitRoute?.(route) === true)
    )
    if (!routeAdmitted) return decision
    const sessionId = route.sessionId
    // 会话拿不到就不投影：refId 的归属、预算与命中率都按会话记账，猜一个桶名
    // 会让两个会话互相看不见彼此的引用。
    if (sessionId === undefined) return decision
    const store = storeOf()
    if (store === undefined) return decision
    // 宿主的内容块与核心的结果内容就是同一批对象：核心只替换其中的文本块，非文本
    // 块原样保留。这里只做一次形状桥接——核心的入参允许"纯文本"，宿主的决策只认
    // 块数组，两个形状之间不做任何内容改写。
    const content = blocks as unknown as ProjectionResult['content']

    let durable: CacheWarmupDurableHint | undefined
    try {
      durable = options.durableHint?.(sessionId, route.provider)
    } catch {
      durable = undefined
    }
    const budget: PreviewBudget = cacheWarmupBudget(sessionId, Date.now(), durable, route.provider, route.model)
    // 投影是锦上添花：它抛一次错，不能让一条本来成功的工具结果变成失败，所以
    // 用 `catch` 收成 undefined 而不是让异常冒到宿主的事件瀑布上。
    const projected = await projectToolResult({
      toolName: exec.name,
      provider: route.provider,
      sessionId,
      content,
      isError: result.isError === true,
      ...(navigation === undefined ? {} : { navigation }),
      ...(preserveVerbatim ? { preserveVerbatim: true } : {}),
      ...(ptcRetrieval && navigation && !preserveVerbatim && options.parallelReads?.(route) !== false ? { parallelReads: true } : {}),
      ...(sourceTool && !settings.enabled && ptcRetrieval ? { retrievalOnly: true } : {}),
      budget,
      store,
    }).catch((error: unknown): ProjectionResult | undefined => {
      // 同上：这条消息只说明"这次跳过了"，不说明"为什么"——原因交给 name/code。
      loggerOf()?.warn?.('[dsh-chatgpt-subscription] cache warmup projection skipped: ' + cacheWarmupErrorLabel(error))
      return undefined
    })
    if (projected === undefined) return decision

    const metrics = trackWarmup(sessionId, budget, route.provider, route.model)
    log({
      event: 'projection',
      session: sessionId,
      strategy: String(projected.metrics.strategy),
      changed: projected.changed === true,
      inputChars: projected.metrics.inputChars,
      outputChars: projected.metrics.outputChars,
      omittedChars: projected.metrics.omittedChars,
      ...(route.provider === 'antigravity-acp'
        ? {
            maxChars: budget.maxChars,
            ...(budget.acpCounterStatus === undefined ? {} : { acpCounterStatus: budget.acpCounterStatus }),
            ...(budget.acpReadDelta === undefined ? {} : { acpReadDelta: budget.acpReadDelta }),
            ...(budget.acpWriteDelta === undefined ? {} : { acpWriteDelta: budget.acpWriteDelta }),
          }
        : {}),
      ...(metrics.warmup === undefined ? {} : { warmup: metrics.warmup }),
    })

    if (projected.changed !== true) return decision
    // 只替换 content。additionalContexts 必须原样带过去：那是别的监听器挂上来
    // 的上下文（催促、插件注入），丢掉它们等于让本模块吃掉别人的功能。
    return {
      kind: 'accept',
      content: blocksOf(projected.content),
      ...(decision.additionalContexts === undefined ? {} : { additionalContexts: decision.additionalContexts }),
    }
  }

  // 旁路采集主请求流 usage：对于未自行调用 recordCacheWarmupUsage 的适配器，
  // 用实际流用量解锁 1200 -> 8000 字符稳态预算；若适配器已写入则跳过，避免重复记账。
  const readTokenCount = (record: Record<string, unknown>, key: string): number => {
    const raw = record[key]
    return typeof raw === 'number' && Number.isFinite(raw) && raw > 0 ? raw : 0
  }
  const disposeStreamListener = ctx.on?.('llm/stream', ((
    request: { readonly provider?: unknown; readonly model?: unknown; readonly sessionId?: unknown; readonly purpose?: unknown } | undefined,
    next: () => unknown,
  ): unknown => {
    if (request === undefined || request.purpose !== undefined) return next()
    const provider = stringOf(request.provider)
    const sessionId = stringOf(request.sessionId)
    if (provider === undefined || sessionId === undefined) return next()
    const model = stringOf(request.model)
    if (!isControlledProvider(provider) && options.admitRoute?.({ provider, model, sessionId }) !== true) {
      return next()
    }
    const startedAt = Date.now()
    const beforeVersion = cacheWarmupUsageVersion(sessionId, provider)
    const result = next()
    const wrapIterable = (iterable: AsyncIterable<unknown>): AsyncIterable<unknown> => ({
      async *[Symbol.asyncIterator](): AsyncIterator<unknown> {
        let sawUsage = false
        let inputTokens = 0
        let cacheReadTokens = 0
        let cacheWriteTokens = 0
        let outputTokens = 0
        try {
          for await (const chunk of iterable) {
            if (typeof chunk === 'object' && chunk !== null) {
              const record = chunk as { readonly type?: unknown; readonly usage?: unknown }
              if ((record.type === 'usage' || record.type === 'finish') && typeof record.usage === 'object' && record.usage !== null) {
                const usage = record.usage as Record<string, unknown>
                const nextIn = readTokenCount(usage, 'inputTokens')
                const nextRead = readTokenCount(usage, 'cacheReadTokens')
                const nextWrite = readTokenCount(usage, 'cacheWriteTokens')
                const nextOut = readTokenCount(usage, 'outputTokens')
                if (nextIn > 0 || nextRead > 0 || nextWrite > 0 || nextOut > 0) {
                  sawUsage = true
                  inputTokens = nextIn
                  cacheReadTokens = nextRead
                  cacheWriteTokens = nextWrite
                  outputTokens = nextOut
                }
              }
            }
            yield chunk
          }
        } finally {
          const totalTokens = inputTokens + cacheReadTokens + cacheWriteTokens
          if (sawUsage && totalTokens > 0 && cacheWarmupUsageVersion(sessionId, provider) === beforeVersion) {
            let cacheTtlMs: number | undefined
            try {
              cacheTtlMs = options.cacheTtlMs?.(provider, model) ?? promptCachePolicyOf(provider).ttlMs
            } catch {
              cacheTtlMs = undefined
            }
            recordCacheWarmupUsage({
              sessionId,
              provider,
              ...(model === undefined ? {} : { model }),
              inputTokens,
              cacheReadTokens,
              outputTokens,
              totalTokens,
              at: startedAt,
              ...(cacheTtlMs !== undefined ? { cacheTtlMs } : {}),
            })
          }
        }
      },
    })
    if (result !== null && typeof result === 'object' && Symbol.asyncIterator in result) {
      return wrapIterable(result as AsyncIterable<unknown>)
    }
    if (result !== null && typeof result === 'object' && typeof (result as PromiseLike<unknown>).then === 'function') {
      return Promise.resolve(result).then(resolved => (
        resolved !== null && typeof resolved === 'object' && Symbol.asyncIterator in resolved
          ? wrapIterable(resolved as AsyncIterable<unknown>)
          : resolved
      ))
    }
    return result
  }) as never)

  // 新结果投影。监听器**先** await next()：只对已经落定的决策动手，绝不抢先
  // 替换别的监听器还没说话的结果。
  const disposeListener = ctx.on?.('tools/post-execute', (async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    try { options.observeTool?.(exec, result, decision) } catch { /* Observation never changes the tool result. */ }
    return projectDecision(exec, result, decision)
  }) as never)

  // 卸载时清掉会话状态并交出挂载权：同一进程里的下一份挂载不该读到上一份的
  // 预热状态——也不该被一个已经卸掉的实例挡在门外。
  return () => {
    disposeStreamListener?.()
    disposeListener?.()
    warmupState.clear()
    release()
  }
}

function blocksOf(content: ProjectionResult['content']): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  // 进去时就是宿主的内容块，出来时同一批对象原样交回（见 projectDecision 的桥接）。
  return content as unknown as ContentBlock[]
}
