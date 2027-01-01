// 跨 preset 冻结计划模式系统段与工具表；激活通知走尾部单次投递，exit_plan_mode 从首步起恒定暴露。
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import {
  EXIT_PLAN_MODE,
  PLAN_NOTICE_SOURCE_KIND,
  PLAN_POLICY_SECTION,
  PLAN_PROJECTION_KEY,
  PLAN_STATUS_SECTION,
  createPlanNotice,
  installPlanModeExitReminder,
  registeredPlanControllerActive,
} from '../../../entries/plan-mode.ts'
import {
  bucketOf,
  logWarn,
  observeToolsService,
  patchToolsIncludeForNames,
  patchUnboundMethod,
  runCleanups,
  serviceOf,
  subscribeEvent,
  type AssembleContextLike,
  type AssembledSectionLike,
  type PreStepDecisionLike,
  type PreStepPayloadLike,
  type PresentationLike,
} from './cache-guard-shared.ts'

export interface PlanModeCacheGuard {
  dispose(): void
}

interface GuardState {
  policy: string
  pending: string | undefined
  delivered: boolean
  /** 投递指引时的上下文替换代数；压缩或替换历史后会前进。 */
  generation: number | undefined
}

interface SurfaceSessionLike {
  readonly surface?: { readonly nodes?: readonly number[]; readonly replaceGeneration?: number } | undefined
  eventAt?(seq: number): { readonly type?: unknown; readonly data?: unknown } | undefined
}

interface ProjectionsLike {
  stateOf?(session: unknown, key: string): unknown
}

interface ToolsRegistryLike {
  register(definition: ToolDefinition, options?: { when?: unknown }): unknown
  include?(source: unknown): unknown
  get?(name: string, ...rest: unknown[]): unknown
}

const EXIT_PLAN_TOOL_NAMES: readonly string[] = [EXIT_PLAN_MODE]

const GUIDANCE_SUMMARY = 'Plan mode guidance'

export function installPlanModeCacheGuard(ctx: unknown): PlanModeCacheGuard {
  const states = new WeakMap<object, GuardState>()
  const restores: (() => void)[] = []
  const patchedMethods = new WeakMap<object, Set<string>>()
  let closed = false

  const stateOf = (key: object): GuardState => {
    let state = states.get(key)
    if (state === undefined) {
      state = { policy: '', pending: undefined, delivered: false, generation: undefined }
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
      // DSH 0.2.3+ 首次进入计划模式后 plan:policy 永久非空，仅在 plan:status 明确激活时排入投递。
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
        state.pending = undefined
        state.delivered = false
      } else {
        state.policy = policy
        if (!state.delivered) state.pending = policy
      }
    }
    return kept.length === sections.length ? result : { ...result, sections: kept }
  }

  const onPreStep = async (
    payload: PreStepPayloadLike,
    next: () => Promise<PreStepDecisionLike | undefined>,
  ): Promise<PreStepDecisionLike | undefined> => {
    const decision = await next()
    if (decision === undefined || decision.kind === 'reject') return decision
    if (payload?.signal?.aborted === true) return decision
    const agent = payload?.agent
    const state = states.get(bucketOf(agent ?? undefined))
    if (state === undefined) return decision
    // 已投过的激活，若投影表明计划模式已关闭则复位，供下次进入重新投递。
    if (state.delivered) {
      const active = planActiveOf(ctx, agent?.session)
      if (active === false) state.delivered = false
      else if (guidanceDropped(agent?.session, state)) state.pending = state.policy
      else return decision
    }
    const text = state.pending
    if (text === undefined) return decision
    state.pending = undefined
    state.delivered = true
    state.generation = replaceGenerationOf(agent?.session)
    const messages = Array.isArray(decision.messages) ? decision.messages : []
    return {
      ...decision,
      messages: [...messages, createPlanNotice(text, undefined, GUIDANCE_SUMMARY)],
    }
  }

  const offAssemble = subscribeEvent(ctx, 'system-prompt/assemble', onAssemble as unknown as (...args: never[]) => unknown)
  const offPreStep = subscribeEvent(ctx, 'agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown)
  if (offAssemble !== undefined) restores.push(() => { offAssemble() })
  if (offPreStep !== undefined) restores.push(() => { offPreStep() })

  const offReminder = installPlanModeExitReminder(ctx, {
    isActive: (agent) => planActiveOfAgent(ctx, agent),
  })
  if (offReminder !== undefined) restores.push(() => { offReminder() })

  const wrap = (tools: ToolsRegistryLike): void => {
    const reg = patchUnboundMethod(
      tools,
      'register',
      patchedMethods,
      (original) => function (this: unknown, ...args: unknown[]): unknown {
        const receiver = this ?? tools
        const definition = args[0] as ToolDefinition
        const options = args[1] as { when?: unknown } | undefined
        if (definition?.name === EXIT_PLAN_MODE && options !== undefined && options !== null && 'when' in options) {
          const { when: _dropped, ...rest } = options
          return original.call(receiver, definition, rest)
        }
        return original.call(receiver, definition, options)
      },
    )
    if (reg.status === 'patched') restores.push(reg.restore)

    // DSH 0.2.3-alpha.3+ 通过 `ctx.tools.include()` 按 scope 暴露 `exit_plan_mode`；恒定暴露以避免重建工具表。
    patchToolsIncludeForNames(tools, patchedMethods, restores, EXIT_PLAN_TOOL_NAMES, () => true)

    if (typeof tools.get === 'function') {
      try {
        if (tools.get(EXIT_PLAN_MODE) !== undefined) {
          logWarn(ctx, '[dsh-chatgpt-subscription] plan-mode cache guard was installed after exit_plan_mode '
            + 'was already registered; this session keeps the conditional admission')
        }
      } catch {
        // 只读探测失败不影响守卫。
      }
    }
  }

  observeToolsService<ToolsRegistryLike>(ctx, () => closed, wrap, true)

  return {
    dispose(): void {
      if (closed) return
      closed = true
      runCleanups(restores)
    },
  }
}

function replaceGenerationOf(session: unknown): number | undefined {
  const generation = (session as SurfaceSessionLike | undefined)?.surface?.replaceGeneration
  return typeof generation === 'number' ? generation : undefined
}

/**
 * 系统段已被摘除，指引只存在于那一条通知里，被压缩掉后不会有别处补上。
 * 只在替换代数变化后查一次，避免每步扫描历史；读不到上下文的宿主保持只投一次。
 */
function guidanceDropped(session: unknown, state: GuardState): boolean {
  const generation = replaceGenerationOf(session)
  if (generation === undefined || generation === state.generation) return false
  const live = session as SurfaceSessionLike
  const nodes = live.surface?.nodes
  if (!Array.isArray(nodes) || typeof live.eventAt !== 'function') return false
  const kept = nodes.some((seq) => {
    const event = live.eventAt?.(seq)
    const source = (event?.data as { source?: { kind?: unknown; summary?: unknown } } | undefined)?.source
    return event?.type === 'user/message' && source?.kind === PLAN_NOTICE_SOURCE_KIND && source.summary === GUIDANCE_SUMMARY
  })
  state.generation = generation
  return !kept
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

export function planActiveOfAgent(ctx: unknown, agent: unknown): boolean | undefined {
  const session = (agent as { session?: unknown } | undefined)?.session
  // 优先读取跨 realm 进程级登记册，避免 isolated sub-realm 下 `ctx.get('planMode')` 恒为 undefined。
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

export default installPlanModeCacheGuard
