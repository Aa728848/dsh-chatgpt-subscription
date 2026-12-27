/**
 * 进展更新的宿主编译点：注册 `progress_update` 工具、恒定系统提示词分节、语言覆盖
 * 通知、只读路由与催促计数。所有设置每次使用时重读，保存后无需重挂插件行。
 */

import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolDefinition, ToolExecution } from '@deepseek-ai/dsh-tools'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  counterSessionIdOf,
  createNudgeContext,
  stepKeyOf,
  type NudgeAgent,
  type NudgeSessionLookup,
  type TurnBoundaryLookup,
} from './nudge.ts'
import {
  PROGRESS_SECTION_NAME,
  PROGRESS_SECTION_ORDER,
  PROGRESS_UPDATE_LANGUAGES,
  createLanguageNotice,
  progressSectionText,
  resolveLanguageNotice,
  type ProgressUpdateLanguage,
} from './prompt.ts'
import {
  mergeProjectedUpdates,
  progressActivityOf,
  progressUpdatesProjection,
  readProjectedProgress,
  type ProgressActivity,
  type SessionProjectionServiceLike,
} from './projection.ts'
import { makeProgressUpdatesRoute, type ProgressUpdatesReader } from './routes.ts'
import {
  NUDGE_THRESHOLD,
  createProgressUpdateStore,
  shouldNudge,
  type ProgressTask,
  type ProgressUpdate,
  type ProgressUpdateStore,
} from './store.ts'
import type { ScaffoldingMode } from '../../../shared/runtime-meter.ts'
import { resolveScaffoldingDecision } from '../scaffolding-policy.ts'
import { isRealUserMessage } from '../deepseek-v41-flash/goal-intake.ts'
import { NOTIFY_USER_TOOL, createProgressUpdateTool } from './tool.ts'

export interface ProgressUpdatesSettings {
  enabled: boolean
  nudgeThreshold: number
  language: ProgressUpdateLanguage
  scaffoldingMode?: ScaffoldingMode
}

/**
 * volatile 字段在运行时是 `{ get() }` 活引用，保存时就地写新值而不重挂插件行；
 * 因此每次使用都要沿引用重读，不能缓存成快照。
 */
interface ConfigRef<T> {
  get(): T | undefined
}

export type ProgressUpdatesConfigField<T> = ConfigRef<T> | T | undefined

export interface ProgressUpdatesConfigFields {
  progressUpdates?: ProgressUpdatesConfigField<boolean>
  progressUpdatesNudgeThreshold?: ProgressUpdatesConfigField<number>
  progressUpdatesLanguage?: ProgressUpdatesConfigField<ProgressUpdateLanguage>
  scaffoldingMode?: ProgressUpdatesConfigField<ScaffoldingMode>
}

export function readProgressConfigField<T>(field: ProgressUpdatesConfigField<T>): T | undefined {
  if (field === undefined || field === null) return undefined
  if (typeof field === 'object' && typeof (field as ConfigRef<T>).get === 'function') {
    return (field as ConfigRef<T>).get()
  }
  return field as T
}

export function resolveProgressUpdatesSettings(config?: ProgressUpdatesConfigFields): ProgressUpdatesSettings {
  const enabled = readProgressConfigField(config?.progressUpdates)
  const threshold = readProgressConfigField(config?.progressUpdatesNudgeThreshold)
  const language = readProgressConfigField(config?.progressUpdatesLanguage)
  const rawMode = readProgressConfigField(config?.scaffoldingMode)
  const explicitMode: ScaffoldingMode | undefined = rawMode === 'full' || rawMode === 'minimal' ? rawMode : undefined
  return {
    enabled: enabled !== false,
    // 缺省沿用 store 的冻结阈值（24），两处不会漂移。
    nudgeThreshold: typeof threshold === 'number' && Number.isSafeInteger(threshold) && threshold > 0
      ? threshold
      : NUDGE_THRESHOLD,
    // 白名单校验：未知语言字符串按 auto 处理，不原样拼进提示词。
    language: language !== undefined && PROGRESS_UPDATE_LANGUAGES.includes(language) ? language : 'auto',
    ...(explicitMode === undefined ? {} : { scaffoldingMode: explicitMode }),
  }
}

export interface ProgressUpdatesOptions {
  /**
   * 读取当前设置。必须是函数：volatile 字段保存时不重挂插件行，apply 时求值一次
   * 会让开关在会话中途失效。
   */
  settings: () => ProgressUpdatesSettings
}

export interface ProgressUpdatesContext {
  effect?<T>(execute: () => T, label?: string): unknown
  on?(event: string, listener: (...args: never[]) => unknown): () => void
  get?(name: string): unknown
}

interface ToolsService {
  register(tool: ToolDefinition): () => void
  get?(name: string, scope?: unknown): unknown
}

interface PromptSectionContextLike {
  readonly scope?: unknown
  readonly agent?: unknown
}

interface SystemPromptService {
  section(section: {
    name: string
    order: number
    retirement?: string
    text: (context?: PromptSectionContextLike) => string
  }): () => void
}

interface WebServerService {
  register(route: WebRoute): () => void
}

interface LoggerService {
  warn(message: string): void
}

interface PreStepPayloadLike {
  agent?: unknown
  signal?: { aborted?: boolean }
}

interface PreStepDecisionLike {
  kind?: string
  messages?: unknown[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** 会话服务中本模块读取的最小结构面；成员可选，缺少时少一条读取路径而非挂载失败。 */
interface SessionsLookup {
  get?(id: string): SessionLike | undefined
  list?(): readonly SessionLike[]
}

interface SessionLike {
  readonly header?: {
    readonly id?: unknown
    readonly parentSession?: unknown
  }
}

/** 血缘回溯深度上限，与 nudge 的计数会话回溯保持一致。 */
const LINEAGE_DEPTH_LIMIT = 16

/**
 * 找出一个会话当前活跃的全部子孙。重开后历史子孙不在 `list()` 里，只能合并仍活跃
 * 的支系；深度上限只防损坏日志造成死循环。
 */
function descendantSessionsOf(rootId: string, sessions: SessionsLookup): SessionLike[] {
  const list = sessions.list
  if (typeof list !== 'function') return []
  let all: readonly SessionLike[]
  try {
    all = list.call(sessions)
  } catch {
    return []
  }
  if (!Array.isArray(all) || all.length === 0) return []

  const childrenOf = new Map<string, SessionLike[]>()
  for (const session of all) {
    const parent = typeof session?.header?.parentSession === 'string' ? session.header.parentSession : undefined
    if (parent === undefined) continue
    const bucket = childrenOf.get(parent)
    if (bucket === undefined) childrenOf.set(parent, [session])
    else bucket.push(session)
  }

  const found: SessionLike[] = []
  const seen = new Set<string>([rootId])
  let frontier: string[] = [rootId]
  for (let depth = 0; depth < LINEAGE_DEPTH_LIMIT && frontier.length > 0; depth += 1) {
    const next: string[] = []
    for (const parentId of frontier) {
      for (const child of childrenOf.get(parentId) ?? []) {
        const childId = typeof child.header?.id === 'string' ? child.header.id : undefined
        if (childId !== undefined) {
          if (seen.has(childId)) continue
          seen.add(childId)
          next.push(childId)
        }
        found.push(child)
      }
    }
    frontier = next
  }
  return found
}

/**
 * 已挂载模块登记表走 global symbol，同一包的两份实例仍共享判定；重复注册同名工具
 * 或提示词分节会让宿主启动失败。
 */
const MOUNTED = Symbol.for('dsh-chatgpt-subscription.mounted-modules')

const MODULE_ID = 'progress-updates'

/** 把催促追加到 post-execute 决策，同时保留决策原有的附加上下文。 */
function withNudge(decision: PostToolDecision, context: UserMessage): PostToolDecision {
  const additionalContexts = [...decision.additionalContexts ?? [], context]
  if (decision.kind === 'block') {
    return { kind: 'block', feedback: decision.feedback, additionalContexts }
  }
  if (decision.value !== undefined) {
    return { kind: 'accept', value: decision.value, additionalContexts }
  }
  if (decision.content !== undefined) {
    return { kind: 'accept', content: decision.content, additionalContexts }
  }
  return { kind: 'accept', additionalContexts }
}

/** 单实例守卫；已挂载时交出挂载权并返回 undefined。 */
function claimMount(ctx: ProgressUpdatesContext): (() => void) | undefined {
  const registry = globalThis as { [MOUNTED]?: unknown }
  const existing = registry[MOUNTED]
  const mounted = existing instanceof Set ? existing as Set<string> : new Set<string>()
  if (existing !== mounted) registry[MOUNTED] = mounted
  if (mounted.has(MODULE_ID)) return undefined
  mounted.add(MODULE_ID)
  const release = (): void => { mounted.delete(MODULE_ID) }
  // 两条释放路径：调用方主动卸载，以及整个上下文被拆掉时兜底。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => release, 'dsh-chatgpt-subscription: progress updates mount')
  }
  return release
}

/** 挂载进展更新的宿主半边；重复挂载返回空操作。 */
export function installProgressUpdates(ctx: ProgressUpdatesContext, options: ProgressUpdatesOptions): () => void {
  const release = claimMount(ctx)
  if (release === undefined) return () => undefined

  // 每次调用重读服务：宿主树可能在本模块挂载之后才 settle。
  const serviceOf = <T>(name: string): T | undefined => {
    const read = ctx.get
    return typeof read === 'function' ? read.call(ctx, name) as T | undefined : undefined
  }

  // 上下文没有 effect 时立即执行，便于测试使用假上下文。
  const track = (execute: () => unknown, label: string): void => {
    if (typeof ctx.effect === 'function') ctx.effect(execute, label)
    else execute()
  }

  const sessionsOf = (): NudgeSessionLookup | undefined => serviceOf<NudgeSessionLookup>('sessions')

  const projectionsOf = (): TurnBoundaryLookup | undefined => serviceOf<TurnBoundaryLookup>('sessionProjections')

  /**
   * 会话投影服务：登记与读取进展折叠。服务缺席（旧宿主或没装 agent-loop）时安静
   * 回退到内存实现，而不是安装失败。
   */
  const sessionProjectionsOf = (): SessionProjectionServiceLike | undefined =>
    serviceOf<SessionProjectionServiceLike>('sessionProjections')

  track(() => {
    const projections = sessionProjectionsOf()
    if (typeof projections?.register !== 'function') return () => undefined
    try {
      return projections.register(progressUpdatesProjection())
    } catch (error) {
      serviceOf<LoggerService>('logger')?.warn(
        '[dsh-chatgpt-subscription] progress updates projection not registered: ' + String(error),
      )
      return () => undefined
    }
  }, 'dsh-chatgpt-subscription: progress update projection')

  /** 会话维度状态；键是归并后的计数会话 id。 */
  const stores = new Map<string, ProgressUpdateStore>()

  // Step sequence numbers are local to the emitting session, not to the shared family counter.
  const countedSteps = new Map<string, string>()
  const alreadyCounted = (agent: NudgeAgent | undefined): boolean => {
    const step = stepKeyOf(agent, projectionsOf())
    if (step === undefined) return false
    const emitter = counterSessionIdOf(agent) ?? 'session'
    if (countedSteps.get(emitter) === step) return true
    countedSteps.delete(emitter)
    countedSteps.set(emitter, step)
    if (countedSteps.size > 1024) countedSteps.delete(countedSteps.keys().next().value!)
    return false
  }
  const delegated = (agent: NudgeAgent | undefined): boolean => {
    const header = agent?.session?.header
    return header?.origin === 'subagent' || Boolean(header?.parentSession)
  }
  const canNudge = (agent: unknown, settings: ProgressUpdatesSettings): boolean => settings.enabled
    && resolveScaffoldingDecision({
      mode: settings.scaffoldingMode ?? 'adaptive', meterMode: 'off', scope: agent,
    }).allowProgressNudge
  const due = (store: ProgressUpdateStore, threshold: number): boolean => {
    const rounds = store.state().roundsSinceUpdate
    return threshold === NUDGE_THRESHOLD ? shouldNudge(rounds) : rounds >= threshold
  }

  const storeOf = (key: string): ProgressUpdateStore => {
    let store = stores.get(key)
    if (store === undefined) {
      store = createProgressUpdateStore()
      stores.set(key, store)
    }
    return store
  }

  /** 一次工具调用归属的计数会话 id；无法判定时归入默认桶。 */
  const counterKeyOf = (exec: unknown): string =>
    counterSessionIdOf((exec as { agent?: NudgeAgent } | undefined)?.agent, sessionsOf()) ?? 'session'

  /**
   * 从会话日志折叠的进展是面板首选：重开、刷新、宿主重启后仍在。读取需要会话服务、
   * 投影服务和对应会话对象，任一缺失就回退到内存快照。
   */
  const projectedProgressOf = (
    sessionId: string,
  ): { updates: readonly ProgressUpdate[]; activity?: ProgressActivity } | undefined => {
    if (sessionId === '') return undefined
    const sessions = sessionsOf() as SessionsLookup | undefined
    if (sessions === undefined) return undefined
    const projections = sessionProjectionsOf()
    if (projections === undefined) return undefined

    let own: unknown
    try {
      own = sessions.get?.(sessionId)
    } catch {
      return undefined
    }
    if (own === undefined) return undefined
    const ownRead = readProjectedProgress(projections, own)
    if (ownRead === undefined) return undefined

    const lists: (readonly ProgressUpdate[])[] = [ownRead.updates]
    const states = ownRead.state === undefined ? [] : [ownRead.state]
    for (const child of descendantSessionsOf(sessionId, sessions)) {
      // 单个子孙读取失败只少一份历史，不应让整次读取降级。
      const childRead = readProjectedProgress(projections, child)
      if (childRead !== undefined) {
        lists.push(childRead.updates)
        if (childRead.state !== undefined) states.push(childRead.state)
      }
    }
    const updates = lists.length === 1 ? ownRead.updates : mergeProjectedUpdates(lists)
    const activity = progressActivityOf(states)
    return activity === undefined ? { updates } : { updates, activity }
  }

  /**
   * 浏览器读取面：先读持久化投影，再回退到内存；没有 session 或未知 id 时使用合成桶。
   */
  /** 读取宿主 Todo 投影；只复制 DTO，不追加会话消息。 */
  const projectedTasksOf = (sessionId: string): readonly ProgressTask[] => {
    if (sessionId === '') return []
    try {
      const sessions = sessionsOf() as SessionsLookup | undefined
      const projections = sessionProjectionsOf()
      const own = sessions?.get?.(sessionId)
      if (own === undefined || projections === undefined) return []
      const state = (projections as unknown as {
        stateOf(session: unknown, key: 'todos'): unknown
      }).stateOf(own, 'todos')
      if (!Array.isArray(state)) return []
      const tasks: ProgressTask[] = []
      for (const item of state) {
        if (!isRecord(item) || typeof item.content !== 'string') continue
        const status = item.status
        if (status !== 'pending' && status !== 'in_progress' && status !== 'completed') continue
        tasks.push({
          id: sessionId + ':todo:' + tasks.length,
          content: item.content,
          status,
          ...(typeof item.activeForm === 'string' ? { activeForm: item.activeForm } : {}),
        })
      }
      return tasks
    } catch {
      return []
    }
  }

  const reader: ProgressUpdatesReader = {
    tasksOf: projectedTasksOf,
    activityOf: (sessionId: string) => projectedProgressOf(sessionId)?.activity,
    updatesOf: (sessionId: string) => {
      const projected = projectedProgressOf(sessionId)?.updates
      if (projected !== undefined) return projected
      const direct = stores.get(sessionId)
      if (direct !== undefined) return direct.state().updates
      if (sessionId !== '') {
        // 允许用未归并的子会话 id 查询，回溯到它的计数会话。
        const merged = counterSessionIdOf({ id: sessionId }, sessionsOf())
        const parent = merged === undefined ? undefined : stores.get(merged)
        if (parent !== undefined) return parent.state().updates
        return []
      }
      const fallback = stores.get('session')
      return fallback === undefined ? [] : fallback.state().updates
    },
  }

  track(() => {
    const tools = serviceOf<ToolsService>('tools')
    if (tools === undefined) {
      serviceOf<LoggerService>('logger')?.warn('[dsh-chatgpt-subscription] progress updates tool skipped: no tools service')
      return () => undefined
    }
    const tool = createProgressUpdateTool({
      isEnabled: () => options.settings().enabled,
      sink: () => ({
        push: (update: ProgressUpdate) => {
          if (!options.settings().enabled) return false
          // 工具执行是最可靠的汇报信号：Code Mode 嵌套调用可能只让外层 code_run 经过
          // post-execute，只在 post-execute 清零会继续催促已汇报的会话。
          const store = storeOf(update.source ?? 'session')
          store.push(update)
          store.markUpdated()
          return true
        },
      }),
      sourceOf: exec => {
        alreadyCounted((exec as { agent?: NudgeAgent } | undefined)?.agent)
        return counterKeyOf(exec)
      },
    })
    return tools.register(tool)
  }, 'dsh-chatgpt-subscription: progress update tool')

  // 系统提示属于缓存前缀：正文不随开关或语言变化。开关语义交给工具的 displayed:false，
  // 语言档位交给尾部消息，避免会话中途改写前缀。
  const baseProgressText = progressSectionText()
  track(() => {
    const systemPrompt = serviceOf<SystemPromptService>('systemPrompt')
    if (systemPrompt === undefined) return () => undefined
    return systemPrompt.section({
      name: PROGRESS_SECTION_NAME,
      order: PROGRESS_SECTION_ORDER,
      retirement: 'The progress_update tool is no longer available. Its instructions no longer apply.',
      text: (context?: PromptSectionContextLike): string => {
        const scope = context?.scope ?? context?.agent
        if (scope !== undefined) {
          const tools = serviceOf<ToolsService>('tools')
          if (typeof tools?.get === 'function') {
            try {
              if (tools.get(NOTIFY_USER_TOOL) !== undefined && tools.get(NOTIFY_USER_TOOL, scope) === undefined) {
                return ''
              }
            } catch {
            }
          }
        }
        return baseProgressText()
      },
    })
  }, 'dsh-chatgpt-subscription: progress update prompt section')

  const rememberedLanguages = new WeakMap<object, ProgressUpdateLanguage>()

  const languageBucketOf = (agent: unknown): object | undefined => {
    if (!isRecord(agent)) return undefined
    const session = agent['session']
    if (isRecord(session)) return session
    return agent
  }

  const disposePreStepListener = ctx.on?.('agent/pre-step', (async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    try {
      if (decision === undefined || decision.kind === 'reject') return decision
      if (payload?.signal?.aborted === true) return decision
      const messages = Array.isArray(decision.messages) ? decision.messages : []
      // 空决策本来不发模型请求；塞入消息会把“不请求”改成“请求”，属于行为变更。
      if (messages.length === 0) return decision
      const bucket = languageBucketOf(payload?.agent)
      if (bucket === undefined) return decision
      const current = options.settings()
      const outcome = resolveLanguageNotice(current.language, rememberedLanguages.get(bucket))
      rememberedLanguages.set(bucket, outcome.remembered)
      const extras: UserMessage[] = []
      if (outcome.notice) extras.push(createLanguageNotice(outcome.notice.text, outcome.notice.summary))
      // A child reaching the threshold never wakes the root. Deliver only on a real root request.
      const agent = payload?.agent as NudgeAgent | undefined
      const root = counterSessionIdOf(agent)
      const store = root && !delegated(agent) ? stores.get(root) : undefined
      if (store && store.state().roundsSinceUpdate > 0) {
        if (messages.some(isRealUserMessage) || !canNudge(agent, current)) store.markUpdated()
        else if (due(store, current.nudgeThreshold)) extras.push(createNudgeContext(store.markNudged().nudges))
      }
      return extras.length ? { ...decision, messages: [...messages, ...extras] } : decision
    } catch {
      // 旁路失败不得影响这一步，更不得吞掉 next() 的结果。
      return decision
    }
  }) as never)

  // 开关关闭也注册取数路由：客户端需要拿到“当前为空”而不是报错。
  track(() => {
    const webServer = serviceOf<WebServerService>('webServer')
    if (webServer === undefined) return () => undefined
    return webServer.register(makeProgressUpdatesRoute(reader))
  }, 'dsh-chatgpt-subscription: progress update route')

  // 24 轮催促：按会话计数、按模型步去重；同一并行步骤的多个工具结果只算一轮，
  // 每条工具结果最多注入一次。
  const disposeListener = ctx.on?.('tools/post-execute', (async (
    exec: ToolExecution,
    _result: unknown,
    next: () => Promise<PostToolDecision>,
  ): Promise<PostToolDecision> => {
    const decision = await next()
    const current = options.settings()
    const agent = (exec as { agent?: NudgeAgent }).agent
    if (!canNudge(agent, current)) return decision
    const key = counterKeyOf(exec)
    const store = storeOf(key)
    const counted = alreadyCounted(agent)
    if (exec.name === NOTIFY_USER_TOOL) {
      store.markUpdated()
      return decision
    }
    if (counted) return decision
    store.bumpRound()
    if (delegated(agent) || (counterSessionIdOf(agent) ?? 'session') !== key || !due(store, current.nudgeThreshold)) return decision
    return withNudge(decision, createNudgeContext(store.markNudged().nudges))
  }) as never)

  // 卸载时清掉会话状态并交出挂载权，避免下一份挂载继承旧计数。
  return () => {
    disposeListener?.()
    if (typeof disposePreStepListener === 'function') disposePreStepListener()
    stores.clear()
    countedSteps.clear()
    // rememberedLanguages 是 WeakMap：键消失时自动释放，无需 clear()。
    release()
  }
}
