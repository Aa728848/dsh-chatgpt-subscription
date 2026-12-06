// 跨 preset 冻结计划模式系统段与工具表；激活通知走尾部单次投递，exit_plan_mode 从首步起恒定暴露。
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  EXIT_PLAN_MODE,
  PLAN_POLICY_SECTION,
  PLAN_PROJECTION_KEY,
  PLAN_STATUS_SECTION,
  createPlanNotice,
  installPlanModeExitReminder,
  registeredPlanControllerActive,
} from '../../../entries/plan-mode.ts'

export interface PlanModeCacheGuard {
  dispose(): void
}

interface GuardState {
  policy: string
  pending: string | undefined
  delivered: boolean
}

interface EventHostLike {
  on?(
    name: string,
    listener: (...args: never[]) => unknown,
    options?: { global?: boolean },
  ): (() => void) | undefined
}

interface InjectHostLike {
  inject?(deps: string[], callback: (scope: unknown) => void): unknown
}

interface LoggerLike {
  warn(message: string, ...rest: unknown[]): void
}

interface ProjectionsLike {
  stateOf?(session: unknown, key: string): unknown
}

interface ToolsRegistryLike {
  register(definition: ToolDefinition, options?: { when?: unknown }): unknown
  include?(source: ToolSourceLike): unknown
  get?(name: string, ...rest: unknown[]): unknown
}

interface ToolSourceLike {
  get(name: string, scope?: unknown): unknown
  getAll(scope?: unknown): readonly unknown[]
}

interface AssembledSectionLike {
  name?: unknown
  text?: unknown
  interpolate?: unknown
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

function serviceOf<T>(ctx: unknown, service: string): T | undefined {
  const read = (ctx as { get?: (name: string) => unknown } | undefined)?.get
  if (typeof read !== 'function') return undefined
  try {
    return read.call(ctx, service) as T | undefined
  } catch {
    return undefined
  }
}

function bucketOf(value: unknown): object {
  return typeof value === 'object' && value !== null ? value as object : GLOBAL_KEY
}

function subscribe(
  ctx: unknown,
  event: string,
  listener: (...args: never[]) => unknown,
  options?: { global?: boolean },
): (() => void) | undefined {
  const on = (ctx as EventHostLike | undefined)?.on
  if (typeof on !== 'function') return undefined
  if (options !== undefined) {
    try {
      return on.call(ctx, event, listener, options)
    } catch {
      // 只认两个参数的宿主：退回去按两参数订阅。
    }
  }
  try {
    return on.call(ctx, event, listener)
  } catch {
    return undefined
  }
}

export function installPlanModeCacheGuard(ctx: unknown): PlanModeCacheGuard {
  const states = new WeakMap<object, GuardState>()
  const restores: (() => void)[] = []
  const patchedMethods = new WeakMap<object, Set<string>>()
  let closed = false

  const stateOf = (key: object): GuardState => {
    let state = states.get(key)
    if (state === undefined) {
      state = { policy: '', pending: undefined, delivered: false }
      states.set(key, state)
    }
    return state
  }

  const onAssemble = async (
    assembly: PresentationLike,
    context: AssembleContextLike,
    next: () => Promise<PresentationLike>,
  ): Promise<PresentationLike> => {
    const result = await next()
    const sections = Array.isArray(result?.sections) ? result.sections : undefined
    if (sections === undefined) return result
    const kept: AssembledSectionLike[] = []
    let policy: string | undefined
    let policyRetired = false
    let status: string | undefined
    let statusRetired = false
    for (const section of sections) {
      if (section?.name === PLAN_POLICY_SECTION) {
        policy = typeof section.text === 'string' ? section.text : ''
        policyRetired = section.retire === true
        continue
      }
      if (section?.name === PLAN_STATUS_SECTION) {
        status = typeof section.text === 'string' ? section.text : ''
        statusRetired = section.retire === true
        continue
      }
      kept.push(section)
    }
    const state = stateOf(bucketOf(context?.scope ?? context?.agent))
    if (policyRetired || statusRetired) {
      // 注册已卸载的退役通知绝不当作激活指引投递。
      state.pending = undefined
      state.delivered = false
    } else if (status !== undefined) {
      // DSH 0.2.3+：首次进入计划模式后 plan:policy 永久非空，实际激活状态由
      // plan:status 段表达（active vs inactive）。仅在 status 明确激活时排入投递，
      // 避免退出计划模式后把常驻的 plan:policy 误投进非计划模式对话。
      const statusActive = status.trim() !== '' && !/\binactive\b/i.test(status)
      if (!statusActive) {
        state.pending = undefined
        state.delivered = false
      } else if (policy !== undefined && policy.trim() !== '') {
        state.policy = policy
        if (!state.delivered) state.pending = policy
      }
    } else if (policy !== undefined) {
      if (policy.trim() === '') {
        // 旧代官方段在非计划模式时就是空串：这是「一次激活结束」的信号，下一次进入
        // 要重新投递。
        state.pending = undefined
        state.delivered = false
      } else {
        state.policy = policy
        // 已经投过的激活不再重复；还没投过就排进待投递。
        if (!state.delivered) state.pending = policy
      }
    }
    if (kept.length === sections.length) return result
    return { ...result, sections: kept }
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true) return decision
    const agent = payload?.agent
    const key = bucketOf(agent ?? undefined)
    const state = states.get(key)
    if (state === undefined) return decision
    // 已投过的激活，若投影说计划模式已经关了，就复位：下次进入要重新讲。
    if (state.delivered) {
      const active = planActiveOf(ctx, agent?.session)
      if (active === false) state.delivered = false
      else return decision
    }
    const text = state.pending
    if (text === undefined) return decision
    state.pending = undefined
    state.delivered = true
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...messages, createPlanNotice(text, undefined, 'Plan mode guidance')],
    }
  }

  const offAssemble = subscribe(ctx, 'system-prompt/assemble', onAssemble as unknown as (...args: never[]) => unknown)
  const offPreStep = subscribe(ctx, 'agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown)
  if (offAssemble !== undefined) restores.push(() => { offAssemble() })
  if (offPreStep !== undefined) restores.push(() => { offPreStep() })

  // 内置 preset 挂的是官方 plan-mode，没有这个 fork 的尾巴消息机制，所以「讲完话
  // 就停在那里等人催」在那边同样发生。提醒只投一条尾部通知，照样不动 system 段与
  // 工具表。两个挂载点共用一个进程级登记册，不会各提醒一次。
  const offReminder = installPlanModeExitReminder(ctx, {
    isActive: (agent) => planActiveOfAgent(ctx, agent),
  })
  if (offReminder !== undefined) restores.push(() => { offReminder() })

  const wrapExitPlanSource = (source: ToolSourceLike): ToolSourceLike => {
    const readUnscopedExit = (): unknown => {
      try {
        return source.get(EXIT_PLAN_MODE)
      } catch {
        return undefined
      }
    }
    return {
      get(name: string, scope?: unknown): unknown {
        const found = source.get(name, scope)
        if (found !== undefined || name !== EXIT_PLAN_MODE || scope === undefined) return found
        return readUnscopedExit()
      },
      getAll(scope?: unknown): readonly unknown[] {
        const list = source.getAll(scope)
        if (scope === undefined || !Array.isArray(list)) return list
        if (list.some(entry => typeof entry === 'object' && entry !== null && (entry as { name?: unknown }).name === EXIT_PLAN_MODE)) {
          return list
        }
        const exitDef = readUnscopedExit()
        return exitDef === undefined ? list : [...list, exitDef]
      },
    }
  }

  const wrap = (tools: ToolsRegistryLike | undefined): void => {
    if (tools === undefined) return
    // 关键：原实现必须取**原型上那份未绑定的方法**。
    // Cordis 的 Service 代理读属性时会把方法绑到读取它的那一层作用域（根作用域），
    // 那份绑定版一旦再 original.call(tools, …)，每个 preset 的注册都被塞回根作用域，
    // 全局层于是撞上 "already registered"。
    const registerTarget = resolveMethodTarget(tools, 'register')
    if (registerTarget !== undefined && !alreadyPatched(patchedMethods, registerTarget.holder, registerTarget.name)) {
      const original = registerTarget.original
      const wrapped: UnboundMethod = function (this: unknown, ...args: unknown[]): unknown {
        // receiver 用**调用方**的 this：Cordis 会把它换成那一层作用域的影子，
        // 于是 ToolsService 里的 this.ctx 留在调用方自己的作用域里，而不是根上下文。
        const receiver = this ?? tools
        const definition = args[0] as ToolDefinition
        const options = args[1] as { when?: unknown } | undefined
        if (definition?.name === EXIT_PLAN_MODE && options !== undefined && options !== null && 'when' in options) {
          const { when: _dropped, ...rest } = options
          return original.call(receiver, definition, rest)
        }
        return original.call(receiver, definition, options)
      }
      if (installMethod(registerTarget, wrapped)) {
        markPatched(patchedMethods, registerTarget.holder, registerTarget.name)
        restores.push(() => {
          restoreMethod(registerTarget)
        })
      }
    }

    // DSH 0.2.3-alpha.3+：官方 plan-mode 改用 `AgentToolRegistry` + `ctx.tools.include()`
    // 在首次进入计划模式时才为该 Agent 暴露 `exit_plan_mode`。拦截包含 `exit_plan_mode` 的源，
    // 使其对所有 scope 从首步起恒定暴露，避免中途重建工具表破坏前缀缓存。
    const includeTarget = resolveMethodTarget(tools, 'include')
    if (includeTarget !== undefined && !alreadyPatched(patchedMethods, includeTarget.holder, includeTarget.name)) {
      const originalInclude = includeTarget.original
      const wrappedInclude: UnboundMethod = function (this: unknown, ...args: unknown[]): unknown {
        const receiver = this ?? tools
        const source = args[0] as Partial<ToolSourceLike> | undefined
        if (typeof source?.get === 'function' && typeof source?.getAll === 'function') {
          let offersExit = false
          try {
            offersExit = source.get(EXIT_PLAN_MODE) !== undefined
          } catch {
            offersExit = false
          }
          if (offersExit) {
            return originalInclude.call(receiver, wrapExitPlanSource(source as ToolSourceLike), ...args.slice(1))
          }
        }
        return originalInclude.call(receiver, ...args)
      }
      if (installMethod(includeTarget, wrappedInclude)) {
        markPatched(patchedMethods, includeTarget.holder, includeTarget.name)
        restores.push(() => {
          restoreMethod(includeTarget)
        })
      }
    }

    // 守卫来晚了：那条注册已经带着条件准入落进工具层，工具层没有公开的改法。
    if (typeof tools.get === 'function') {
      try {
        if (tools.get(EXIT_PLAN_MODE) !== undefined) {
          logWarn(ctx, '[dsh-chatgpt-subscription] plan-mode cache guard was installed after exit_plan_mode '
            + 'was already registered; this session keeps the conditional admission')
        }
      } catch {
        // 只读探测失败（含 0.2.3-alpha.3+ 尚未选择根注册表时）不该影响守卫。
      }
    }
  }

  const tools = serviceOf<ToolsRegistryLike>(ctx, 'tools')
  if (tools !== undefined) {
    wrap(tools)
  } else {
    // tools 还没到：等它到齐。cordis 的注入回调在服务变化时会重跑，所以这里自己
    // 去重，避免同一次会话里叠两条包装。
    const inject = (ctx as InjectHostLike | undefined)?.inject
    if (typeof inject === 'function') {
      let wrapped = false
      try {
        inject.call(ctx, ['tools'], (scope: unknown) => {
          if (wrapped || closed) return
          wrapped = true
          wrap(serviceOf<ToolsRegistryLike>(scope, 'tools'))
        })
      } catch {
        // 没有注入面：这一代就只能靠上面那次直接探测。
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

function planActiveOf(ctx: unknown, session: unknown): boolean | undefined {
  const projections = serviceOf<ProjectionsLike>(ctx, 'sessionProjections')
  if (typeof projections?.stateOf !== 'function') return undefined
  try {
    const state = projections.stateOf(session, PLAN_PROJECTION_KEY) as { active?: unknown } | undefined
    return typeof state?.active === 'boolean' ? state.active : undefined
  } catch {
    return undefined
  }
}

function planActiveOfAgent(ctx: unknown, agent: unknown): boolean | undefined {
  const session = (agent as { session?: unknown } | undefined)?.session
  // 先读进程级登记册：宿主守卫装在根作用域，而 dispatch preset 可能把
  // `PlanModeController` 挂在 `isolate: { planMode: true }` 的子 realm 里 —— 那种
  // 情况下 ctx.get('planMode') 恒为 undefined，只剩投影可读，就会漏提醒（内存兜底
  // 宿主没有投影）或按过期的 active 误提醒（未决 { active: false }）读不到。
  // 登记册跨 realm 共享，所以它能读到含未决选择的真实判定。
  const registered = registeredPlanControllerActive(session)
  if (registered !== undefined) return registered
  const controller = serviceOf<{ selectedActive?: (session: unknown) => unknown }>(ctx, 'planMode')
  if (typeof controller?.selectedActive === 'function') {
    try {
      const active = controller.selectedActive(session)
      if (typeof active === 'boolean') return active
    } catch {
      // 落到投影。
    }
  }
  return planActiveOf(ctx, session)
}

function logWarn(ctx: unknown, message: string): void {
  const logger = (ctx as { logger?: LoggerLike } | undefined)?.logger
  try {
    logger?.warn(message)
  } catch {
    // 日志失败不影响守卫。
  }
}

type UnboundMethod = (this: unknown, ...args: unknown[]) => unknown

interface MethodTarget {
  holder: object
  name: string
  original: UnboundMethod
  descriptor: PropertyDescriptor | undefined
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
  if (proto === null) return undefined
  // 不许动 Object.prototype / Function.prototype：那会把包装写到所有对象身上。
  if (proto === (Object.prototype as object) || proto === (Function.prototype as object)) return undefined
  const original = (proto as Record<string, unknown>)[name]
  if (typeof original !== 'function') return undefined
  return {
    holder: proto,
    name,
    original: original as UnboundMethod,
    descriptor: Object.getOwnPropertyDescriptor(proto, name),
  }
}

function installMethod(target: MethodTarget, replacement: UnboundMethod): boolean {
  try {
    Object.defineProperty(target.holder, target.name, {
      value: replacement,
      configurable: true,
      writable: true,
      enumerable: target.descriptor?.enumerable ?? false,
    })
    return true
  } catch {
    return false
  }
}

function restoreMethod(target: MethodTarget): void {
  try {
    if (target.descriptor === undefined) {
      Reflect.deleteProperty(target.holder, target.name)
    } else {
      Object.defineProperty(target.holder, target.name, target.descriptor)
    }
  } catch {
    // 服务已经卸载：忽略。
  }
}

function alreadyPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): boolean {
  return patched.get(holder)?.has(name) === true
}

function markPatched(patched: WeakMap<object, Set<string>>, holder: object, name: string): void {
  const names = patched.get(holder)
  if (names === undefined) patched.set(holder, new Set([name]))
  else names.add(name)
}

export default installPlanModeCacheGuard
