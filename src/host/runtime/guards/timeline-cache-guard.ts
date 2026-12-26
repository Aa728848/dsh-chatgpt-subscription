// Freeze the timeline system section and timeline_tasks descriptions; live changes replay once at the tail while the cached prefix stays byte-stable.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import { isDeepSeekV41FlashScope } from '../deepseek-v41-flash/match.ts'
import { isOpenModelPrefixCacheProtected } from '../open-models/profiles.ts'
import { KIMI_CODE_PROVIDER, MINIMAX_CODE_PROVIDER, readScopeProvider } from './ptc-sdk-cache-guard.ts'

export const TIMELINE_SECTION = 'timeline:planning'

export const TIMELINE_TASK_TOOL = 'timeline_tasks'

export const DEFAULT_TIMELINE_CACHE_PROVIDERS: readonly string[] = Object.freeze([
  KIMI_CODE_PROVIDER,
  MINIMAX_CODE_PROVIDER,
  'qianwen-token-plan',
  'glm-coding-plan',
  'step-code',
  'ollama',
  'claude-api',
  'claude',
  'claude-subscription',
  'codex-chatgpt',
  'copilot',
  'volcengine-ark',
  'qianfan-token-plan',
  'longcat',
  'xiaomi-mimo',
  'tencent-tokenhub',
  'alibaba-token-plan',
  'opencode-go',
  'opencode-zen',
  'relayone',
  'command-code',
  'cline-pass',
  'opendesign',
  'workbuddy-subscription',
  'qoder',
  'grok',
  'sub2api',
  'chatgpt-api',
  'codearts',
  'vercel-token-pass',
])

export const TIMELINE_NOTICE_SOURCE_KIND = 'timeline-cache-notice'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'timeline-cache-notice': { kind: 'timeline-cache-notice' } & { form?: 'notice', summary?: string }
  }
}

export interface TimelineCacheGuard {
  dispose(): void
}

export interface TimelineCacheGuardOptions {
  readonly enabled?: () => boolean
  readonly providers?: readonly string[]
  readonly matchScope?: (scope: unknown, modelSelection?: unknown) => boolean
}

export function resolveTimelineCacheGuardEnabled(
  config: { timelineCacheGuard?: unknown } | undefined,
): boolean {
  const field = config?.timelineCacheGuard
  if (typeof field === 'object' && field !== null && typeof (field as { get?: unknown }).get === 'function') {
    try {
      return (field as { get(): unknown }).get() !== false
    } catch {
      return true
    }
  }
  return field !== false
}

interface GuardState {
  frozen: string
  pending: string | undefined
}

interface GuardStats {
  seen: boolean
  warned: boolean
  warnedTools: boolean
}

interface EventHostLike {
  on?(name: string, listener: (...args: never[]) => unknown): (() => void) | undefined
}

interface LoggerLike {
  warn(message: string, ...rest: unknown[]): void
}

interface AssembledSectionLike {
  name?: unknown
  text?: unknown
  retire?: unknown
}

interface PresentationLike {
  sections?: AssembledSectionLike[]
  tools?: readonly ToolDefinitionLike[]
}

interface AssembleContextLike {
  scope?: unknown
  agent?: unknown
  modelSelection?: unknown
}

interface PreStepDecisionLike {
  kind?: string
  messages?: unknown[]
}

interface PreStepPayloadLike {
  agent?: unknown
  signal?: { aborted?: boolean }
}

type DefinitionsMethod = (this: unknown, scope?: unknown, toolSet?: unknown) => readonly unknown[]

interface ToolDefinitionLike {
  name?: unknown
  description?: unknown
}

const GLOBAL_KEY = Object.freeze({})

function bucketOf(value: unknown): object {
  return typeof value === 'object' && value !== null ? value as object : GLOBAL_KEY
}

function subscribe(
  ctx: unknown,
  event: string,
  listener: (...args: never[]) => unknown,
): (() => void) | undefined {
  const on = (ctx as EventHostLike | undefined)?.on
  if (typeof on !== 'function') return undefined
  try {
    return on.call(ctx, event, listener)
  } catch {
    return undefined
  }
}

function logWarn(ctx: unknown, message: string): void {
  try {
    (ctx as { logger?: LoggerLike } | undefined)?.logger?.warn(message)
  } catch {
    // 日志失败不影响守卫。
  }
}

function createNotice(text: string, summary: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: TIMELINE_NOTICE_SOURCE_KIND, form: 'notice', summary },
  })
}

export function timelineGuidanceUpdateText(text: string): string {
  return 'Timeline planning guidance was updated. It replaces any earlier Timeline planning instruction '
    + 'you were given; follow this version from now on.\n\n' + text
}

export function installTimelineCacheGuard(
  ctx: unknown,
  options: TimelineCacheGuardOptions = {},
): TimelineCacheGuard {
  const providers = new Set<string>(options.providers ?? DEFAULT_TIMELINE_CACHE_PROVIDERS)
  const matchScope = options.matchScope ?? (
    options.providers === undefined
      ? (scope: unknown, modelSelection?: unknown): boolean =>
          isDeepSeekV41FlashScope(scope, modelSelection)
          || isOpenModelPrefixCacheProtected(scope, modelSelection)
      : undefined
  )
  const isProtected = (scope: unknown, modelSelection?: unknown): boolean => {
    const provider = readScopeProvider(scope)
    if (provider !== undefined && providers.has(provider)) return true
    if (matchScope === undefined) return false
    try {
      return matchScope(scope, modelSelection) === true
    } catch {
      return false
    }
  }
  const states = new WeakMap<object, GuardState>()
  const stats: GuardStats = { seen: false, warned: false, warnedTools: false }
  const restores: (() => void)[] = []
  const alreadyWrapped = new WeakSet<object>()
  const patchedMethods = new WeakMap<object, Set<string>>()
  let disposed = false

  // 缺省即开启：调用方只传线路名单时，守卫仍然工作；只有显式给出读取器且返回 false
  // 才关闭。读取器抛错按关闭处理——一个坏掉的设置读取不该在每步装配里反复抛。
  const enabled = (): boolean => {
    const read = options.enabled
    if (read === undefined) return true
    try {
      return read() === true
    } catch {
      return false
    }
  }

  const stateOf = (key: object): GuardState => {
    let state = states.get(key)
    if (state === undefined) {
      state = { frozen: '', pending: undefined }
      states.set(key, state)
    }
    return state
  }

  const onAssemble = async (
    _assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ): Promise<PresentationLike> => {
    const result = await next()
    if (disposed || !enabled()) return result
    const scope = context?.scope ?? context?.agent
    if (!isProtected(scope, context?.modelSelection)) return result

    const tools = Array.isArray(result?.tools) ? result.tools : undefined
    const frozenTools = tools !== undefined ? freezeDefinitions(scope, tools) as readonly ToolDefinitionLike[] : undefined
    const toolsChanged = frozenTools !== undefined && frozenTools !== tools

    const sections = Array.isArray(result?.sections) ? result.sections : undefined
    if (sections === undefined) {
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    const index = sections.findIndex(section => section?.name === TIMELINE_SECTION)
    if (index < 0) {
      // 启用却一直没见过这个段：说明 timeline 没装，或它改了段名，本守卫在空转。
      if (!stats.seen && !stats.warned) {
        stats.warned = true
        logWarn(
          ctx,
          '[dsh-chatgpt-subscription] timeline cache guard is enabled but no "'
          + TIMELINE_SECTION + '" section has appeared; the guard is inert on this deployment',
        )
      }
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    stats.seen = true
    const current = sections[index]
    const state = stateOf(bucketOf(scope))
    if (current?.retire === true) {
      // DSH 0.2.3+ 退役段：原样放行退役通知，不以旧冻结正文覆盖，也不再投递过期更新。
      state.pending = undefined
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    const text = typeof current?.text === 'string' ? current.text : ''
    if (text === '') {
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    if (state.frozen === '') {
      // 首次见到：这一份就是本会话的基线，原样放行。
      state.frozen = text
      state.pending = undefined
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    if (text !== state.frozen) {
      // 变了：记下待投递的新正文，但**继续回放冻结副本**，系统段逐字节恒定。
      state.pending = text
    }
    if (text === state.frozen) {
      return toolsChanged ? { ...result, tools: frozenTools } : result
    }
    const frozenSections = sections.map((section, position) =>
      position === index ? { ...section, text: state.frozen } : section)
    return {
      ...result,
      sections: frozenSections,
      ...(toolsChanged ? { tools: frozenTools } : {}),
    }
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (disposed || decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true) return decision
    if (!enabled()) return decision
    const state = states.get(bucketOf(payload?.agent))
    const text = state?.pending
    if (state === undefined || text === undefined) return decision
    state.pending = undefined
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...messages, createNotice(timelineGuidanceUpdateText(text), 'Timeline guidance updated')],
    }
  }

  const frozenToolDescriptions = new WeakMap<object, Map<string, string>>()

  const descriptionsOf = (scope: unknown): Map<string, string> => {
    const bucket = bucketOf(scope)
    let table = frozenToolDescriptions.get(bucket)
    if (table === undefined) {
      table = new Map<string, string>()
      frozenToolDescriptions.set(bucket, table)
    }
    return table
  }

  const freezeDefinitions = (scope: unknown, list: readonly unknown[]): readonly unknown[] => {
    const table = descriptionsOf(scope)
    let changed = false
    const frozen = list.map((entry) => {
      if (typeof entry !== 'object' || entry === null) return entry
      const definition = entry as ToolDefinitionLike
      if (definition.name !== TIMELINE_TASK_TOOL) return entry
      // getter 在这里被求值一次；之后只用快照比较，不再重复读。
      const description = definition.description
      if (typeof description !== 'string') return entry
      const seen = table.get(TIMELINE_TASK_TOOL)
      if (seen === undefined) {
        table.set(TIMELINE_TASK_TOOL, description)
        return entry
      }
      if (seen === description) return entry
      changed = true
      // 换成一份新对象，绝不就地改注册表里的定义。
      return { ...(entry as Record<string, unknown>), description: seen }
    })
    return changed ? frozen : list
  }

  const resolveMethodTarget = (
    service: unknown,
  ): { holder: object; name: 'definitions'; original: DefinitionsMethod; descriptor?: PropertyDescriptor } | undefined => {
    if (typeof service !== 'object' || service === null) return undefined
    const own = service as Record<string, unknown>
    const proto = Object.getPrototypeOf(service) as object | null
    const validProto = proto !== null && proto !== (Object.prototype as object) && proto !== (Function.prototype as object)
      ? proto
      : undefined
    // 仅包装旧代 `definitions()`；DSH 0.2.3-alpha.3+ 移除 `definitions()` 后，`ToolStep.declares()`
    // 依赖 `getAll()` 返回的原始 `ToolDefinition` 对象引用相等，因此新代绝不浅拷贝 `getAll()`，
    // 改由 `system-prompt/assemble` 冻结 `assembly.tools` 描述。
    if (Object.prototype.hasOwnProperty.call(own, 'definitions')) {
      const original = own['definitions']
      if (typeof original === 'function') {
        return {
          holder: own,
          name: 'definitions',
          original: original as DefinitionsMethod,
          descriptor: Object.getOwnPropertyDescriptor(own, 'definitions'),
        }
      }
    }
    if (validProto !== undefined) {
      const original = (validProto as Record<string, unknown>)['definitions']
      if (typeof original === 'function') {
        return {
          holder: validProto,
          name: 'definitions',
          original: original as DefinitionsMethod,
          descriptor: Object.getOwnPropertyDescriptor(validProto, 'definitions'),
        }
      }
    }
    return undefined
  }

  const wrapToolsService = (tools: unknown): boolean => {
    if (disposed || typeof tools !== 'object' || tools === null) return false
    if (alreadyWrapped.has(tools)) return false
    const target = resolveMethodTarget(tools)
    if (target === undefined) {
      // DSH 0.2.3-alpha.3+ 暴露 `getAll()` 而无 `definitions()`：描述冻结已由 `system-prompt/assemble`
      // 接管，不打告警也不触碰 `getAll()` 引用身份。
      if (typeof (tools as { getAll?: unknown }).getAll === 'function') {
        alreadyWrapped.add(tools)
        return false
      }
      if (!stats.warnedTools) {
        stats.warnedTools = true
        logWarn(
          ctx,
          '[dsh-chatgpt-subscription] timeline cache guard cannot freeze the task tool description: '
          + 'this tool registry exposes no definitions() or getAll()',
        )
      }
      return false
    }
    const patchedIn = patchedMethods.get(target.holder)
    if (patchedIn?.has(target.name) === true) {
      alreadyWrapped.add(tools)
      return false
    }
    const original = target.original
    const replacement = function (this: unknown, scope?: unknown, toolSet?: unknown): readonly unknown[] {
      // receiver 用**调用方**的 this：服务里的 this.ctx 留在调用方那一层作用域。
      const receiver = this ?? tools
      const list = original.call(receiver, scope, toolSet)
      if (!Array.isArray(list) || disposed || !enabled()) return list
      if (!isProtected(scope)) return list
      return freezeDefinitions(scope, list)
    }
    try {
      Object.defineProperty(target.holder, target.name, {
        value: replacement,
        configurable: true,
        writable: true,
        enumerable: target.descriptor?.enumerable ?? false,
      })
    } catch {
      return false
    }
    const names = patchedMethods.get(target.holder) ?? new Set<string>()
    names.add(target.name)
    patchedMethods.set(target.holder, names)
    alreadyWrapped.add(tools)
    restores.push(() => {
      try {
        if (target.descriptor === undefined) Reflect.deleteProperty(target.holder, target.name)
        else Object.defineProperty(target.holder, target.name, target.descriptor)
      } catch {
        // 卸载期的单点失败不影响其余卸载。
      }
    })
    return true
  }

  const wrapServiceFrom = (target: unknown): boolean => {
    if (typeof target !== 'object' || target === null) return false
    const get = (target as { get?: unknown }).get
    if (typeof get !== 'function') return false
    try {
      return wrapToolsService(get.call(target, 'tools'))
    } catch {
      return false
    }
  }

  wrapServiceFrom(ctx)
  // 工具服务可能在本守卫挂载之后才出现（Cordis 的注入面）：等它来。
  const inject = (ctx as { inject?: unknown } | undefined)?.inject
  if (typeof inject === 'function') {
    try {
      ;(inject as (services: string[], callback: (scope: unknown) => void) => unknown).call(
        ctx,
        ['tools'],
        (scope: unknown) => {
          if (disposed) return
          wrapServiceFrom(scope)
        },
      )
    } catch {
      // 没有注入面：只能靠上面那次直接探测。
    }
  }

  const offAssemble = subscribe(ctx, 'system-prompt/assemble', onAssemble as unknown as (...args: never[]) => unknown)
  const offPreStep = subscribe(ctx, 'agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown)
  if (offAssemble !== undefined) restores.push(() => { offAssemble() })
  if (offPreStep !== undefined) restores.push(() => { offPreStep() })

  return {
    dispose(): void {
      if (disposed) return
      disposed = true
      for (const restore of restores.splice(0)) {
        try {
          restore()
        } catch {
          // 卸载期的单点失败不影响其余卸载。
        }
      }
    },
  }
}

export default installTimelineCacheGuard
