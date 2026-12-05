/**
 * 「缓存预热」宿主集成的挂载点。
 * @module dsh-chatgpt-subscription/host/cache-warmup/install
 */

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  CACHE_WARMUP_DEFAULTS,
  FileResultReferenceStore,
  cacheWarmupBudget,
  cacheWarmupSnapshot,
  projectToolResult,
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
import { CACHE_WARMUP_RESULT_TOOL, createCacheWarmupResultTool } from './result-tool.ts'
import { CACHE_WARMUP_RETRIEVAL_TOOLS, cacheWarmupExactEvidenceIntentOf, cacheWarmupNavigationIntentOf } from './retrieval-intent.ts'
import type { CacheWarmupSettings } from './settings.ts'
import { CONTROLLED_PROVIDERS, type ControlledProvider } from '../../common/model-request-control.ts'
import { readScopeRoute } from '../deepseek-v41-flash/match.ts'

/**
 * 本模块服务的线路。
 *
 * Kimi 是缺少显式 provider 列表时的兼容回退；宿主正常接线会注入受控线路表。
 * 是否投影由当前设置决定，是否补读已有 ref 则由会话所有权与受支持路由决定。
 */
export const CACHE_WARMUP_PROVIDER = 'kimi-code'

/**
 * 默认被投影的主工具名（保留导出供向后兼容）。
 *
 * 它只是 PTC 家族的**第一个**名字，完整集合见
 * {@link CACHE_WARMUP_PTC_TRANSPORT_TOOLS}：判断「这条结果来自程序传输」一律用
 * `isPtcTransportName()`，不要再写第二个字面量比较。
 */
export const CACHE_WARMUP_SOURCE_TOOL = 'run_code'

/**
 * 允许进入结果投影的工具集合。
 *
 * 除了 PTC 家族的程序传输（`run_code` 与 Code Mode 的 `code_run`），宿主的独立
 * Shell 与后台任务输出工具（`win_bash`、`bash`、`pwsh`、`job_output`）同样经常
 * 吐出整屏测试/构建日志。源码读取/编辑类工具（`read`、`edit`、`grep`、`glob`、
 * CodeGraph 等）不在此列，保持 100% 原样。
 */
export const CACHE_WARMUP_SOURCE_TOOLS: ReadonlySet<string> = new Set([
  ...CACHE_WARMUP_PTC_TRANSPORT_TOOLS,
  'win_bash',
  'bash',
  'pwsh',
  'job_output',
])

/** 提示词分节名，全局唯一（重复注册会抛错）。 */
export const CACHE_WARMUP_SECTION_NAME = 'plugin:cache-warmup'

/**
 * 引导词在提示词里的排序位。
 *
 * 插件族占用的区间在部署人设之后、SDK 的 `PLAN_POLICY`(500) 之前；进展更新占了
 * 220，这里取 225，紧挨着它但不并列。
 */
export const CACHE_WARMUP_SECTION_ORDER = 225

/**
 * 一段**恒定**的引导词：告诉模型预览是什么、怎么补读。
 *
 * 文本与开关无关，这是刻意的——系统提示是缓存前缀的第一段，会话中途改一个字就
 * 让整段前缀失效、整段重新计费。开关的语义只交给 post-execute 与工具。
 */
export const CACHE_WARMUP_GUIDANCE = [
  '## Result previews',
  '',
  'On large `run_code`/`code_run` results this line may replace the output with a preview: a short description plus one or more `ref://<session>/<sha256>` handles.',
  '',
  '- A preview is **not** the full result. It states `complete`, `omitted` and `nextOffset` explicitly; treat an incomplete preview as incomplete data, not as the whole output.',
  '- To read the original, call `cache_warmup_result` with `action: "page"` and that `refId` (pass `query` to jump directly to a literal keyword/error in text logs, or follow `offset` / `nextOffset` until `complete` is true).',
  '- Page in small slices (`limit` around 64-120 lines, `maxBytes` at most 8-16 KB) and read only the slice you actually need. Reading a whole stored result back in one call re-sends what the preview just saved.',
  '- `action: "release"` drops the stored copy. The preview already in the conversation stays identical; it simply can no longer be read back.',
  '- Source code, type and contract definitions, and mixed evidence are never summarized: their bodies stay verbatim in the stored result. A composite `code_run` result may arrive as a member index; use the ref to read the exact body.',
  '- When a program returns many reads, matches or edits, return a filtered or summarized subset rather than the whole batch: everything you return is processed again on the next turn.',
].join('\n')

/**
 * 静态引导词的文本提供者。
 * @returns 一个永远返回同一段文本的函数（系统提示的稳定前缀）。
 */
export function cacheWarmupSectionText(): () => string {
  return () => CACHE_WARMUP_GUIDANCE
}

/** 一次工具调用所属的线路。 */
export interface CacheWarmupRoute {
  /** 当前会话被路由到的 provider id。 */
  readonly provider?: string
  /** 当前会话被路由到的 model id。 */
  readonly model?: string
  /** 当前会话标识；引用归属、预算与命中率都按它记账。 */
  readonly sessionId?: string
}

/** 事件里 agent 上本模块会读的部分（结构化类型，不绑定 SDK 版本）。 */
interface CacheWarmupAgentLike {
  readonly id?: unknown
  readonly session?: {
    readonly header?: { readonly id?: unknown }
    /** 会话当前被路由到的模型线路。老宿主上可能没有这个方法。 */
    requestHeader?(): { readonly config?: { readonly provider?: unknown } } | undefined
  }
  readonly options?: { readonly provider?: unknown }
}

/**
 * 读一次工具调用所属的线路。
 *
 * provider 先问会话的 request header（那是本轮请求真正走的那条线），再退回
 * agent 自己的 options。两处都没有就返回空对象——调用方据此放手，而不是猜一个。
 * @param agent - 事件里的调用方 agent。
 * @returns 线路信息；读不到的字段省略。
 */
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

/** 挂载选项。 */
export interface CacheWarmupOptions {
  /**
   * 读取当前设置。
   *
   * 必须是**函数**：loader 把 volatile 字段换成活引用，设置保存时就地写新值而不
   * 重挂插件行；apply 时求值一次存下来的写法会让开关在会话中途失效。
   */
  settings: () => CacheWarmupSettings
  /**
   * 结果引用存储。
   *
   * 缺省时按需构造一个 `FileResultReferenceStore()`（核心的 `CACHE_WARMUP_DEFAULTS`
   * 提供其余默认值）；注入一个工厂是为了让测试与别的部署换掉存储，而不必改这里。
   */
  store?: () => ResultReferenceStore | undefined
  /**
   * 进程重启后尚无内存报告时的持久化预热状态回退读取器（可选）。
   */
  durableHint?: (sessionId: string, provider?: string) => CacheWarmupDurableHint | undefined
  /**
   * 可选的模型级路由准入谓词：允许将单个模型（如官方线路的 DeepSeek V4.1 Flash）
   * 纳入入库前结果预览与 `cache_warmup_result` 补读，而不放开同线路或其它线路的
   * 其它模型。显式配置空 `providers: []` 全局关闭时仍保持关闭。
   */
  admitRoute?: (route: CacheWarmupRoute) => boolean
}

/** 本模块读得到的宿主上下文（Cordis Context 结构上满足；测试可用假对象）。 */
export interface CacheWarmupContext {
  /** Cordis 的副作用登记：回调返回的 disposer 会随插件卸载执行。 */
  effect?<T>(execute: () => T, label?: string): unknown
  /** Cordis 的事件总线。 */
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  /** 服务查找：**调用时**读可选服务，不触发 inject 断言。 */
  get?(name: string): unknown
  /** 宿主 logger（可选）。 */
  logger?: CacheWarmupLogger
}

/** 工具服务注册面。 */
interface ToolsService {
  register(tool: ToolDefinition): () => void
  get?(name: string, scope?: unknown): unknown
}

/** 提示词分节装配上下文（只读作用域与模型选择）。 */
interface PromptSectionContextLike {
  readonly scope?: unknown
  readonly agent?: unknown
  readonly modelSelection?: unknown
}

/** 提示词分节注册面。 */
interface SystemPromptService {
  section(section: {
    name: string
    order: number
    retirement?: string
    text: (context?: PromptSectionContextLike) => string
  }): () => void
}

/** {@link cacheWarmupSnapshot} 读出来、本模块会用的那几个字段。 */
interface CacheWarmupSnapshotLike {
  readonly warmup?: unknown
  readonly consecutiveHits?: unknown
  readonly hitRatio?: unknown
}

/** 一次投影读到的会话级指标（与 {@link CacheWarmupSnapshotLike} 同形，但已收窄）。 */
interface CacheWarmupMetrics {
  readonly warmup?: boolean
  readonly consecutiveHits?: number
  readonly hitRatio?: number
}

/**
 * 预热窗口结束时，本次算「稳住了」还是「掉了」。
 *
 * 阈值取核心契约里的 `consecutiveHitsRequired`（连续高命中率报告条数），而不是在
 * 这里另编一个命中率——判定标准只有核心一份，日志只如实记录它当时的结论。
 * @param consecutiveHits - 退出时的连续命中条数；读不到时 undefined。
 * @returns 稳定的退出原因。
 */
function exitReasonOf(consecutiveHits: number | undefined): CacheWarmupExitReason {
  return consecutiveHits !== undefined && consecutiveHits >= CACHE_WARMUP_DEFAULTS.consecutiveHitsRequired
    ? 'settled'
    : 'dropped'
}

/** 单实例登记表，走一个 global symbol（与进展更新模块共用一个表）。 */
const MOUNTED = Symbol.for('dsh-chatgpt-subscription.mounted-modules')

/** 本模块在登记表里的名字。 */
const MODULE_ID = 'cache-warmup'

/**
 * 读一个未知值为非空字符串。
 * @param value - 候选值。
 * @returns 非空字符串，其它类型的 undefined。
 */
function stringOf(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * 读一个未知值为有限数字。
 * @param value - 候选值。
 * @returns 有限数字，其它类型的 undefined。
 */
function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * 读一个未知值为布尔。
 * @param value - 候选值。
 * @returns 布尔，其它类型的 undefined。
 */
function booleanOf(value: unknown): boolean | undefined {
  return typeof value === 'boolean' ? value : undefined
}

/**
 * 单实例守卫：本模块已挂载时放弃本次安装。
 * @param ctx - 宿主上下文。
 * @returns 释放函数（交出挂载权）；已经挂载过时返回 undefined。
 */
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

/**
 * 读一次会话级指标快照。
 *
 * 形状按共享约定**结构化**推断，任何字段缺失都不影响日志；读不出来就返回
 * undefined，让调用方退回预算对象上的那一份。
 * @param sessionId - 会话标识。
 * @returns 快照，或读不到时的 undefined。
 */
function readCacheWarmupSnapshot(sessionId: string, provider?: string): CacheWarmupSnapshotLike | undefined {
  try {
    const read = cacheWarmupSnapshot as unknown as (session?: string, now?: number, route?: string) => unknown
    const raw = read(sessionId, undefined, provider)
    return typeof raw === 'object' && raw !== null ? raw as CacheWarmupSnapshotLike : undefined
  } catch {
    return undefined
  }
}

/**
 * 挂载「缓存预热」的宿主半边。
 * @param ctx - 宿主插件上下文。
 * @param options - 挂载选项（设置读取器、可选的存储工厂）。
 * @returns 卸载函数；重复挂载时返回一个空操作。
 */
export function installCacheWarmup(ctx: CacheWarmupContext, options: CacheWarmupOptions): () => void {
  const release = claimMount(ctx)
  if (release === undefined) return () => undefined

  /** 每次调用重新读服务：宿主树可能在本模块挂载之后才 settle，读一次存下来会漏。 */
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

  /** 登记一个副作用；上下文没有 effect 时立即执行（测试用假上下文）。 */
  const track = (execute: () => unknown, label: string): void => {
    if (typeof ctx.effect === 'function') ctx.effect(execute, label)
    else execute()
  }

  /** 日志出口（每次现读，logger 可能晚于本模块挂载）。 */
  const loggerOf = (): CacheWarmupLogger | undefined => ctx.logger ?? serviceOf<CacheWarmupLogger>('logger')

  /** 发一条指标日志。 */
  const log = (event: CacheWarmupLogEvent): void => {
    logCacheWarmup(loggerOf(), event)
  }

  /** 惰性构造出来的存储（注入优先）。 */
  let ownedStore: ResultReferenceStore | undefined

  /**
   * 取结果引用存储。
   *
   * 构造失败只意味着「这台主机上没有引用存储」：此时投影不生效（原样返回），
   * `cache_warmup_result` 返回结构化错误。都不是一次安装失败。
   * @returns 存储，或拿不到时的 undefined。
   */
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
      allowProvider: provider => CONTROLLED_PROVIDERS.includes(provider as ControlledProvider),
      ...(options.admitRoute === undefined ? {} : { allowRoute: options.admitRoute }),
      routeOf: exec => cacheWarmupRouteOf((exec as { agent?: unknown } | undefined)?.agent),
      store: storeOf,
      log,
    }))
  }, 'dsh-chatgpt-subscription: cache warmup result tool')

  // 引导词：同一会话内首步锁定、绝不随开关中途改字（保护前缀缓存）；同时按工具可见性
  // 与受支持线路门控——在 Claude / Codex 等不走缓存预热的线路或禁用了该工具的 scope 中
  // 返回空串，避免浪费系统提示词 token 并配合 0.2.3+ `retirement` 优雅退役。
  const sectionVisibleBySession = new WeakMap<object, boolean>()
  const isRouteEligibleForGuidance = (route: CacheWarmupRoute): boolean => {
    if (route.provider === undefined) return true
    if (CONTROLLED_PROVIDERS.includes(route.provider as ControlledProvider)) return true
    if (options.admitRoute !== undefined) {
      try {
        return options.admitRoute(route) === true
      } catch {
        return false
      }
    }
    return false
  }
  const baseSectionText = cacheWarmupSectionText()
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
          const locked = sectionVisibleBySession.get(bucket)
          if (locked !== undefined) return locked ? baseSectionText() : ''
        }
        const scopeRoute = readScopeRoute(scope, context?.modelSelection)
        const fallbackRoute = cacheWarmupRouteOf(scope)
        const resolved: CacheWarmupRoute = {
          provider: scopeRoute.provider ?? fallbackRoute.provider,
          model: scopeRoute.model ?? fallbackRoute.model,
          sessionId: scopeRoute.sessionId ?? fallbackRoute.sessionId,
        }
        const eligible = isRouteEligibleForGuidance(resolved)
        if (bucket !== undefined && resolved.provider !== undefined) {
          sectionVisibleBySession.set(bucket, eligible)
        }
        return eligible ? baseSectionText() : ''
      },
    })
  }, 'dsh-chatgpt-subscription: cache warmup prompt section')

  /** 上一轮看到的预热状态，用来在窗口结束时发一条 `warmup-exit`。 */
  const warmupState = new Map<string, boolean>()

  /**
   * 记账并（必要时）发一条 `warmup-exit`。
   * @param sessionId - 会话标识。
   * @param budget - 本轮读到的预算对象。
   */
  const trackWarmup = (sessionId: string, budget: PreviewBudget, provider?: string): CacheWarmupMetrics => {
    const snapshot = readCacheWarmupSnapshot(sessionId, provider)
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

  /**
   * 一次工具结果的投影。
   *
   * 决策取舍写在代码里，因为它全是「什么时候**不动**」：
   * - 不是 `accept`（`block` 的 feedback 是别人的东西）；
   * - 工具名不在源工具集合里（`run_code`/`code_run`/Shell/`job_output`）、线路不是
 *   本线、会话拿不到；
   * - 没有存储、内容为空。
   * 上面任何一条成立就原样返回同一个决策对象。
   *
   * 决策带了 `value` 不再是「不动」的理由：核心没真正生成预览时，末尾仍然
   * 原样交回同一个决策对象（`value` 一点不丢）；只有核心真的换了内容，
   * 才换成带预览的 `accept` 决策。
   * @param exec - 工具执行上下文。
   * @param result - 归一化后的执行结果。
   * @param decision - `next()` 交回来的决策。
   * @returns 投影后的决策（形状不变），或原决策。
   */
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
    // 编辑/审查/审计/核对/验证是逐字证据任务：即使 spill 已恢复全文，也不换成
    // 成员清单。它只收紧新的复合清单策略，不改变既有日志/批量结果的判定。
    const preserveVerbatim = sourceTool && cacheWarmupExactEvidenceIntentOf(exec.agent)
    // 不确定、编辑或审查：连核心都不调用，原 value/content 决策逐字交回。
    if (retrievalTool && navigation !== true) return decision
    if (sourceTool && !settings.enabled && navigation !== true) return decision
    const route = cacheWarmupRouteOf(exec.agent)
    const admittedProviders = settings.providers ?? [CACHE_WARMUP_PROVIDER]
    const routeAdmitted = route.provider !== undefined && (
      admittedProviders.includes(route.provider)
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
    // 块逐字保留。这里只做一次形状桥接——核心的入参允许"纯文本"，宿主的决策只认
    // 块数组，两个形状之间不做任何内容改写。
    const content = blocks as unknown as ProjectionResult['content']

    let durable: CacheWarmupDurableHint | undefined
    try {
      durable = options.durableHint?.(sessionId, route.provider)
    } catch {
      durable = undefined
    }
    const budget: PreviewBudget = durable === undefined
      ? cacheWarmupBudget(sessionId, Date.now(), undefined, route.provider)
      : cacheWarmupBudget(sessionId, Date.now(), durable, route.provider)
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
      ...(sourceTool && !settings.enabled && ptcRetrieval ? { retrievalOnly: true } : {}),
      budget,
      store,
    }).catch((error: unknown): ProjectionResult | undefined => {
      // 同上：这条消息只说明"这次跳过了"，不说明"为什么"——原因交给 name/code。
      loggerOf()?.warn?.('[dsh-chatgpt-subscription] cache warmup projection skipped: ' + cacheWarmupErrorLabel(error))
      return undefined
    })
    if (projected === undefined) return decision

    const metrics = trackWarmup(sessionId, budget, route.provider)
    log({
      event: 'projection',
      session: sessionId,
      strategy: String(projected.metrics.strategy),
      changed: projected.changed === true,
      inputChars: projected.metrics.inputChars,
      outputChars: projected.metrics.outputChars,
      omittedChars: projected.metrics.omittedChars,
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

  // 新结果投影。监听器**先** await next()：只对已经落定的决策动手，绝不抢先
  // 替换别的监听器还没说话的结果。
  const disposeListener = ctx.on?.('tools/post-execute', (async (
    exec: ToolExecution,
    result: Readonly<ToolExecutionResult>,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    return projectDecision(exec, result, decision)
  }) as never)

  // 卸载时清掉会话状态并交出挂载权：同一进程里的下一份挂载不该读到上一份的
  // 预热状态——也不该被一个已经卸掉的实例挡在门外。
  return () => {
    disposeListener?.()
    warmupState.clear()
    release()
  }
}

/**
 * 把投影结果的内容转回宿主的内容块数组。
 *
 * 核心的 `ProjectionResult.content` 允许纯文本（预览就是一段文本），也允许块数组
 * （只替换了其中一个文本块，非文本块原样保留）。宿主的 `PostToolDecision.content`
 * 只认块数组，所以纯文本在这里包成一个 text 块——包一层，不改字。
 * @param content - 核心交回来的内容。
 * @returns 宿主的块数组。
 */
function blocksOf(content: ProjectionResult['content']): ContentBlock[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }]
  // 进去时就是宿主的内容块，出来时同一批对象原样交回（见 projectDecision 的桥接）。
  return content as unknown as ContentBlock[]
}

/**
 * 本文件刻意**不保留**任何"把异常压成一句话"的辅助函数。
 *
 * 这里曾经有一个 `describe(error)`，把 `error.message` 截断后拼进宿主日志。它看上去
 * 无害（只取第一行、还截了长度），实际上是一条原文出口：异常消息里常常带着绝对
 * 路径、命令行片段、凭据，或者被读取结果的一段正文。三处降级日志现在统一走
 * {@link cacheWarmupErrorLabel}——只输出稳定的 name/code。
 */
