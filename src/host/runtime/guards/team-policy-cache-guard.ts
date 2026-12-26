// Freeze team:policy and the team tool table across /team toggles; activation changes are delivered once at the tail instead of rebuilding the prefix.
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-llm/types'
import {
  bucketOf,
  logWarn,
  observeToolsService,
  patchToolsIncludeForNames,
  runCleanups,
  subscribeEvent,
  type AssembleContextLike,
  type AssembledSectionLike,
  type PreStepDecisionLike,
  type PreStepPayloadLike,
  type PresentationLike,
} from './cache-guard-shared.ts'

export const TEAM_POLICY_SECTION = 'team:policy'

export const TEAM_TOOL_NAMES: readonly string[] = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

export const TEAM_BOARD_NOTICE_SOURCE_KIND = 'team-board-notice'

declare module '@deepseek-ai/dsh-llm/types' {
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

function unwrapVolatile(value: unknown): unknown {
  if (typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function') {
    try {
      return (value as { get(): unknown }).get()
    } catch {
      return undefined
    }
  }
  return value
}

export function resolveTeamPolicyCacheGuardEnabled(
  config: { teamPolicyCacheGuard?: unknown } | undefined,
): boolean {
  return unwrapVolatile(config?.teamPolicyCacheGuard) !== false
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
      if (!stats.seen && !stats.warned) {
        stats.warned = true
        logWarn(ctx, `[dsh-chatgpt-subscription] team policy cache guard is enabled but no "${TEAM_POLICY_SECTION}" `
          + 'section has appeared; the guard is inert on this deployment')
      }
      return result
    }
    const state = stateOf(bucketOf(context?.scope ?? context?.agent))
    if (retired || policy.trim() === '') {
      if (state.delivered) state.revoked = true
      state.delivered = false
      state.pending = undefined
    } else {
      state.policy = policy
      // 板重新启用时取消待补投的「已关闭」通知。
      state.revoked = false
      if (!state.delivered) state.pending = policy
    }
    return kept.length === sections.length ? result : { ...result, sections: kept }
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
        // 新一次激活正文优先于撤销通知。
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

  const offAssemble = subscribeEvent(ctx, 'system-prompt/assemble', onAssemble as unknown as (...args: never[]) => unknown)
  const offPreStep = subscribeEvent(ctx, 'agent/pre-step', onPreStep as unknown as (...args: never[]) => unknown)
  if (offAssemble !== undefined) restores.push(() => { offAssemble() })
  if (offPreStep !== undefined) restores.push(() => { offPreStep() })

  // 恒定暴露 4 个 `team_task_*` 原始定义（未启用时上游会以 `TEAM_DISABLED` 拒绝调用）；
  // 卸载时仅在仍居包装链顶层时还原，避免与其他拦截 `include` 的守卫交叉踩踏。
  observeToolsService(
    ctx,
    () => closed,
    (tools) => {
      patchToolsIncludeForNames(
        tools,
        patchedMethods,
        restores,
        TEAM_TOOL_NAMES,
        () => !closed && enabled(),
        { guardTopOnRestore: true },
      )
    },
    true,
  )

  return {
    dispose(): void {
      if (closed) return
      closed = true
      runCleanups(restores)
    },
  }
}

export default installTeamPolicyCacheGuard
