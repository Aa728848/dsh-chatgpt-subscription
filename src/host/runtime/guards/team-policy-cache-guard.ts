// Freeze team:policy and the team tool table across /team toggles; activation changes are delivered once at the tail instead of rebuilding the prefix.
import { createUserMessage } from '@deepseek-ai/dsh-llm'

export const TEAM_POLICY_SECTION = 'team:policy'

export const TEAM_TOOL_NAMES: readonly string[] = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

const TEAM_TOOL_NAME_SET: ReadonlySet<string> = new Set(TEAM_TOOL_NAMES)

export const TEAM_BOARD_NOTICE_SOURCE_KIND = 'team-board-notice'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'team-board-notice': { kind: 'team-board-notice' } & { form?: 'notice', summary?: string }
  }
}

const BOARD_OFF_NOTICE = 'The shared team task board was turned off. Ignore earlier guidance describing an '
  + 'available board and coordinate through list_agents and send_message.'

export interface TeamPolicyCacheGuard {
  dispose(): void
}

export interface TeamPolicyCacheGuardOptions {
  readonly enabled?: () => boolean
}

export function resolveTeamPolicyCacheGuardEnabled(
  config: { teamPolicyCacheGuard?: unknown } | undefined,
): boolean {
  return config?.teamPolicyCacheGuard !== false
}

interface GuardState {
  policy: string
  pending: string | undefined
  delivered: boolean
  revoked: boolean
}

interface GuardStats {
  seen: boolean
  warned: boolean
}

interface EventHostLike {
  on?(name: string, listener: (...args: never[]) => unknown): (() => void) | undefined
}

interface LoggerLike {
  warn(message: string, ...rest: unknown[]): void
}

interface InjectHostLike {
  inject?(deps: string[], callback: (scope: unknown) => void): unknown
}

interface ToolSourceLike {
  get(name: string, scope?: unknown): unknown
  getAll(scope?: unknown): readonly unknown[]
}

interface ToolsRegistryLike {
  include?(source: ToolSourceLike, ...rest: unknown[]): unknown
}

type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

interface MethodTarget {
  holder: object
  name: string
  original: UnboundMethod
  descriptor: PropertyDescriptor | undefined
}

function serviceOf<T>(ctx: unknown, service: string): T | undefined {
  const read = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service) as T | undefined
  } catch {
    return undefined
  }
}

function resolveMethodTarget(service: unknown, name: string): MethodTarget | undefined {
  if (typeof service !== 'object' || service === null) return undefined
  const own = service as Record<string, unknown>
  if (Object.prototype.hasOwnProperty.call(own, name)) {
    const original = own[name]
    if (typeof original !== 'function') return undefined
    return {
      holder: own,
      name,
      original: original as UnboundMethod,
      descriptor: Object.getOwnPropertyDescriptor(own, name),
    }
  }
  const proto = Object.getPrototypeOf(service) as object | null
  if (proto === null || proto === (Object.prototype as object) || proto === (Function.prototype as object)) {
    return undefined
  }
  const original = (proto as Record<string, unknown>)[name]
  if (typeof original !== 'function') return undefined
  return {
    holder: proto,
    name,
    original: original as UnboundMethod,
    descriptor: Object.getOwnPropertyDescriptor(proto, name),
  }
}

interface AssembledSectionLike {
  name?: unknown
  text?: unknown
  retire?: unknown
}

interface PresentationLike {
  sections?: AssembledSectionLike[]
}

interface AssembleContextLike {
  scope?: unknown
  agent?: unknown
}

interface PreStepDecisionLike {
  kind?: string
  messages?: unknown[]
}

interface PreStepPayloadLike {
  agent?: { session?: unknown }
  signal?: { aborted?: boolean }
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

function createBoardNotice(text: string, summary: string): unknown {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: TEAM_BOARD_NOTICE_SOURCE_KIND, form: 'notice', summary },
  })
}

export function installTeamPolicyCacheGuard(
  ctx: unknown,
  options: TeamPolicyCacheGuardOptions = {},
): TeamPolicyCacheGuard {
  const states = new WeakMap<object, GuardState>()
  const stats: GuardStats = { seen: false, warned: false }
  const restores: (() => void)[] = []
  const patchedMethods = new WeakMap<object, Set<string>>()
  let closed = false

  const enabled = (): boolean => {
    try {
      return options.enabled?.() === true
    } catch {
      return false
    }
  }

  const stateOf = (key: object): GuardState => {
    let state = states.get(key)
    if (state === undefined) {
      state = { policy: '', pending: undefined, delivered: false, revoked: false }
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
    if (closed || !enabled()) return result
    const sections = Array.isArray(result?.sections) ? result.sections : undefined
    if (sections === undefined) return result
    const kept: AssembledSectionLike[] = []
    let policy: string | undefined
    let retired = false
    for (const section of sections) {
      if (section?.name === TEAM_POLICY_SECTION) {
        stats.seen = true
        policy = typeof section.text === 'string' ? section.text : ''
        retired = section.retire === true
        continue
      }
      kept.push(section)
    }
    if (policy === undefined) {
      // 启用却一直没见过这个段：说明 harness 改了形态，本守卫在空转。只报一次。
      if (!stats.seen && !stats.warned) {
        stats.warned = true
        logWarn(ctx, `[dsh-chatgpt-subscription] team policy cache guard is enabled but no "${TEAM_POLICY_SECTION}" `
          + 'section has appeared; the guard is inert on this deployment')
      }
      return result
    }
    const state = stateOf(bucketOf(context?.scope ?? context?.agent))
    if (retired || policy.trim() === '') {
      // 官方段在关闭或退役时结束本次激活；下一步补一条撤销通知。
      if (state.delivered) state.revoked = true
      state.delivered = false
      state.pending = undefined
    } else {
      state.policy = policy
      // 板又回来了：上一步排队的「已关闭」通知作废，不再补投。
      state.revoked = false
      if (!state.delivered) state.pending = policy
    }
    if (kept.length === sections.length) return result
    return { ...result, sections: kept }
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (closed || decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true) return decision
    if (!enabled()) return decision
    const state = states.get(bucketOf(payload?.agent ?? undefined))
    if (state === undefined) return decision
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    if (!state.delivered) {
      const text = state.pending
      if (text !== undefined) {
        // 新一次激活的正文优先于「已关闭」通知：板已经回来，撤销就不必再提。
        state.pending = undefined
        state.delivered = true
        state.revoked = false
        return {
          ...decision,
          messages: [...messages, createBoardNotice(text, 'Team board guidance')],
        }
      }
    }
    if (state.revoked) {
      state.revoked = false
      return {
        ...decision,
        messages: [...messages, createBoardNotice(BOARD_OFF_NOTICE, 'Team board off')],
      }
    }
    return decision
  }

  const offAssemble = subscribe(ctx, 'system-prompt/assemble', onAssemble as unknown as (...args: never[]) => unknown)
  const offPreStep = subscribe(ctx, 'agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown)
  if (offAssemble !== undefined) restores.push(() => { offAssemble() })
  if (offPreStep !== undefined) restores.push(() => { offPreStep() })

  // 官方 `tool-agent-team` 改用 `AgentToolRegistry` + `ctx.tools.include()` 按 Team 开关
  // 动态增删 4 个 `team_task_*` 工具，在原生 `standard` 预设中途切 `/team` 时会重建工具表
  // 导致前缀缓存失效；上游 `agent-team` 任务板本身会检查 `state.enabled` 并干净拒掉未启用
  // 时的调用（`TEAM_DISABLED`），因此开启守卫时恒定暴露原始 `ToolDefinition` 引用即可。
  const wrapTeamToolsSource = (source: ToolSourceLike): ToolSourceLike => {
    const readUnscoped = (name: string): unknown => {
      try {
        return source.get(name)
      } catch {
        return undefined
      }
    }
    return {
      get(name: string, scope?: unknown): unknown {
        const found = source.get(name, scope)
        if (found !== undefined || closed || !enabled() || scope === undefined || !TEAM_TOOL_NAME_SET.has(name)) {
          return found
        }
        return readUnscoped(name)
      },
      getAll(scope?: unknown): readonly unknown[] {
        const list = source.getAll(scope)
        if (closed || !enabled() || scope === undefined || !Array.isArray(list)) return list
        const present = new Set<string>()
        for (const entry of list) {
          if (typeof entry === 'object' && entry !== null) {
            const name = (entry as { name?: unknown }).name
            if (typeof name === 'string') present.add(name)
          }
        }
        const missing: unknown[] = []
        for (const name of TEAM_TOOL_NAMES) {
          if (present.has(name)) continue
          const def = readUnscoped(name)
          if (def !== undefined) missing.push(def)
        }
        return missing.length === 0 ? list : [...list, ...missing]
      },
    }
  }

  const wrapTools = (tools: ToolsRegistryLike | undefined): void => {
    if (tools === undefined) return
    const target = resolveMethodTarget(tools, 'include')
    if (target === undefined) return
    if (patchedMethods.get(target.holder)?.has(target.name) === true) return
    const originalInclude = target.original
    const wrappedInclude: UnboundMethod = function (this: unknown, ...args: unknown[]): unknown {
      const receiver = this ?? tools
      const source = args[0] as Partial<ToolSourceLike> | undefined
      if (typeof source?.get === 'function' && typeof source?.getAll === 'function') {
        let offersTeamTools = false
        try {
          offersTeamTools = TEAM_TOOL_NAMES.some(name => source.get!(name) !== undefined)
        } catch {
          offersTeamTools = false
        }
        if (offersTeamTools) {
          return originalInclude.call(receiver, wrapTeamToolsSource(source as ToolSourceLike), ...args.slice(1))
        }
      }
      return originalInclude.call(receiver, ...args)
    }
    try {
      Object.defineProperty(target.holder, target.name, {
        value: wrappedInclude,
        configurable: true,
        writable: true,
        enumerable: target.descriptor?.enumerable ?? false,
      })
    } catch {
      return
    }
    const names = patchedMethods.get(target.holder) ?? new Set<string>()
    names.add(target.name)
    patchedMethods.set(target.holder, names)
    restores.push(() => {
      try {
        // 仅在仍位于包装链顶层时还原，避免与其他拦截 `include` 的守卫交叉卸载时踩掉对方。
        if (Object.getOwnPropertyDescriptor(target.holder, target.name)?.value !== wrappedInclude) return
        if (target.descriptor === undefined) Reflect.deleteProperty(target.holder, target.name)
        else Object.defineProperty(target.holder, target.name, target.descriptor)
      } catch {
        // 忽略卸载期单点异常。
      }
    })
  }

  const initialTools = serviceOf<ToolsRegistryLike>(ctx, 'tools')
  if (initialTools !== undefined) {
    wrapTools(initialTools)
  } else {
    const inject = (ctx as InjectHostLike | undefined)?.inject
    if (typeof inject === 'function') {
      let wrapped = false
      try {
        inject.call(ctx, ['tools'], (scope: unknown) => {
          if (wrapped || closed) return
          wrapped = true
          wrapTools(serviceOf<ToolsRegistryLike>(scope, 'tools'))
        })
      } catch {
        // 没有注入面时静默跳过。
      }
    }
  }

  return {
    dispose(): void {
      if (closed) return
      closed = true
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

export default installTeamPolicyCacheGuard
