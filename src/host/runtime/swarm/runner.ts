/** Managed worker adapter: shared Dispatch/Swarm role routes first, then the default model; read-only roles never nest. */
import { liveSubagentModelSelectionPreference } from '../guards/subagent-model-authorization.ts'
import type { SubagentRole, SubagentRoleModelsDto } from '../../../shared/contracts.ts'
import { swarmRegistry } from './registry.ts'
import { resolveSwarmOptions, sliceBound } from './model.ts'
import type { SwarmRole, SwarmState, SwarmTask, SwarmRoute, SwarmRunOptions } from './model.ts'

export interface SwarmWorkerHooks {
  memberId?: string
  interrupt: () => boolean
  dispose: () => void
}

export interface SwarmWorkerRequest {
  readonly agent: unknown
  readonly task: SwarmTask
  readonly state: SwarmState
  readonly route: SwarmRoute
  readonly signal: AbortSignal
  /** Called as soon as the activation handle exists so the board learns memberId and stop handles before settlement. */
  readonly onStarted?: (hooks: SwarmWorkerHooks) => void
}
export interface SwarmWorkerOutcome { memberId?: string; summary: string; stopReason?: string; error?: string; partial?: boolean; summaryEmpty?: boolean }
export type SwarmWorkerRunner = (request: SwarmWorkerRequest) => Promise<SwarmWorkerOutcome>

/** Shared with Dispatch role settings: builder->executor, scout->optimizer, critic->reviewer. */
export const SWARM_ROLE_TO_SUBAGENT_ROLE: Record<SwarmRole, SubagentRole> = {
  builder: 'executor',
  scout: 'optimizer',
  critic: 'reviewer',
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
function safeGet(host: unknown, name: string): unknown {
  try { return (host as { get?: (name: string) => unknown })?.get?.(name) } catch { return undefined }
}
function normalizedRoute(value: unknown): SwarmRoute | undefined {
  const route = recordOf(value)
  if (route === undefined) return undefined
  const provider = typeof route.provider === 'string' ? route.provider.trim() : ''
  const model = typeof route.model === 'string' ? route.model.trim() : ''
  return provider === '' || model === '' ? undefined : { provider, model }
}
function routeKey(route: SwarmRoute): string { return route.provider + '/' + route.model }
function dedupeRoutes(values: readonly unknown[]): SwarmRoute[] {
  const selected: SwarmRoute[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const route = normalizedRoute(value)
    if (route === undefined) continue
    const key = routeKey(route)
    if (seen.has(key)) continue
    seen.add(key)
    selected.push(route)
  }
  return selected
}

/** The subagent default setting: an explicit route, otherwise inheritance of this agent's live route. */
export function defaultSubagentRoute(agent: unknown): SwarmRoute | undefined {
  const record = recordOf(agent)
  try {
    const current = normalizedRoute((record?.model as { current?: () => unknown } | undefined)?.current?.())
    if (current !== undefined) return current
  } catch { /* fall through to the session creation route */ }
  const session = recordOf(record?.session)
  const header = recordOf(session?.header)
  const options = recordOf(session?.options)
  return normalizedRoute(header?.provider !== undefined ? header : options)
}

/** Fallback route ignores the cold-spawn pool: use the default subagent model, or inherit the parent route. */
export function resolveSwarmRoutes(host: unknown, agent: unknown): SwarmRoute[] {
  const parentRoute = defaultSubagentRoute(agent)
  const preference = liveSubagentModelSelectionPreference(host, parentRoute)
  const fallback = normalizedRoute(preference?.defaultModel) ?? parentRoute
  return fallback === undefined ? [] : [fallback]
}

/** Use shared role bindings (Dispatch + Swarm) first, then the default subagent model; never consult the cold-spawn pool. */
export function resolveSwarmRoleRoutes(
  host: unknown,
  agent: unknown,
  role: SwarmRole,
  options?: SwarmRunOptions,
  roleModelsSource?: () => Readonly<SubagentRoleModelsDto> | undefined,
): SwarmRoute[] {
  const parentRoute = defaultSubagentRoute(agent)
  const preference = liveSubagentModelSelectionPreference(host, parentRoute)
  const defaultModel = normalizedRoute(preference?.defaultModel)
  const fallback = defaultModel ?? parentRoute
  const roleModels = roleModelsSource !== undefined
    ? roleModelsSource()
    : (swarmRegistry().roleModelsSource?.() ?? preference?.roleModels)
  const mappedRole = SWARM_ROLE_TO_SUBAGENT_ROLE[role]
  const boundRoleRoute = normalizedRoute(roleModels?.[mappedRole])

  const authorized = new Set<string>()
  if (fallback !== undefined) authorized.add(routeKey(fallback))
  if (defaultModel !== undefined) authorized.add(routeKey(defaultModel))
  if (roleModels !== undefined) {
    for (const candidate of Object.values(roleModels)) {
      const normalized = normalizedRoute(candidate)
      if (normalized !== undefined) authorized.add(routeKey(normalized))
    }
  }

  const preferred: SwarmRoute[] = []
  const override = normalizedRoute(options?.roleRoutes?.[role])
  if (override !== undefined && (authorized.has(routeKey(override)) || preference === undefined)) {
    preferred.push(override)
  }
  if (boundRoleRoute !== undefined) {
    preferred.push(boundRoleRoute)
  }
  return dedupeRoutes([...preferred, ...(fallback !== undefined ? [fallback] : [])])
}

function outputText(output: unknown): string {
  if (!Array.isArray(output)) return typeof output === 'string' ? output : ''
  return output.map((block) => {
    const record = recordOf(block)
    return record !== undefined && record.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).filter(Boolean).join('\n').trim()
}

function integerDepth(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}
/** Depth recorded by the managed subagent runtime; runtime options may deepen but never lower it. */
export function delegationDepthOf(agent: unknown): number {
  const record = recordOf(agent)
  const session = recordOf(record?.session)
  const header = recordOf(session?.header)
  const options = recordOf(record?.options)
  return Math.max(integerDepth(header?.delegationDepth), integerDepth(options?.subagentDepth))
}

/** Only builder workers with remaining depth may open nested swarms; read-only roles always run direct. */
export function workerPreset(childDepth: number, state: SwarmState, role: SwarmRole = 'builder'): { agentPreset: 'swarm' | 'direct'; nestedAllowed: boolean } {
  const nestedAllowed = role === 'builder' && childDepth < state.limits.maxDepth
  return { agentPreset: nestedAllowed ? 'swarm' : 'direct', nestedAllowed }
}

function roleBoundaryOf(role: SwarmTask['role'], enforceReadOnly: boolean): string {
  if (role === 'scout') {
    return enforceReadOnly
      ? 'Role boundary (SCOUT, read-only): Do not create, edit, move, or delete files (write tools and mutating shell commands are blocked by policy). Put all findings in your final message — downstream tasks receive that text, not report files.'
      : 'Role boundary (SCOUT, read-only intent): Prefer not to modify project files. Put all findings in your final message — downstream tasks receive that text.'
  }
  if (role === 'critic') {
    return enforceReadOnly
      ? 'Role boundary (CRITIC, read-only review): Do not modify implementation files or apply fixes yourself (write tools and mutating shell commands are blocked by policy). Return prioritized findings in your final message with severity, file:line, and concrete failure scenarios, plus what you verified.'
      : 'Role boundary (CRITIC, read-only review intent): Prefer not to modify implementation files. Return prioritized findings in your final message with severity, file:line, and concrete failure scenarios, plus what you verified.'
  }
  return enforceReadOnly
    ? 'Role boundary (BUILDER): Implement only your assigned scope inside writeScope (out-of-scope file writes are blocked by policy) and run relevant checks before reporting.'
    : 'Role boundary (BUILDER): Implement only your assigned scope inside writeScope and run relevant checks before reporting.'
}

function prerequisiteLines(task: SwarmTask, state: SwarmState): string[] {
  if (task.dependsOn.length === 0) return ['Prerequisites: none']
  const opts = resolveSwarmOptions(state.options)
  if (!opts.includePrerequisites) return [`Completed prerequisites: ${task.dependsOn.join(', ')}`]
  const byId = new Map(state.tasks.map(item => [item.id, item]))
  const lines = ['Prerequisite results (build on these; do not redo completed upstream work):']
  let remaining = opts.prereqTotalChars
  let omitted = 0
  for (const depId of task.dependsOn) {
    if (remaining <= 0) { omitted += 1; continue }
    const dep = byId.get(depId)
    if (dep === undefined) { lines.push(`- ${depId}: (missing task record)`); continue }
    const head = `--- Prerequisite [${dep.id}] ${dep.title} (status=${dep.status}) ---`
    const body = dep.summary !== undefined && dep.summary.trim() !== ''
      ? dep.summary
      : (dep.error !== undefined ? `(no summary; error: ${dep.error})` : '(no summary text)')
    const textOut = sliceBound(body, Math.min(opts.prereqSummaryChars, remaining))
    lines.push(head, textOut)
    remaining -= textOut.length
  }
  if (omitted > 0) lines.push(`(${omitted} prerequisite ${omitted === 1 ? 'summary' : 'summaries'} omitted: prereqTotalChars budget reached)`)
  return lines
}

/** Prompt carries role boundaries, upstream digests, and prior retry context; output contract stays compact and self-contained. */
export function workerPrompt(task: SwarmTask, state: SwarmState, nestedAllowed = false): string {
  const opts = resolveSwarmOptions(state.options)
  const role = nestedAllowed
    ? 'You are a worker for the parent swarm and also the lead of any nested swarm you open in your own session. Use the assigned brief as the already-clarified scope: do not interview the user. With remaining depth you may call swarm_board inside your own session. When the assigned task has at least two genuinely independent deliverables with disjoint write scopes, split those slices in a nested swarm instead of running them as one serial chain; do not open a nested swarm merely to fill idle slots and never mutate or accept the parent swarm. Keep nesting within the remaining configured depth; leaf workers must execute directly.'
    : 'You are a worker, not a lead. The swarm policy is disabled for this task and swarm_board is not available. Perform the task directly with your own tools and do not delegate or spawn another swarm or subagent.'
  const relevant = task.criteriaIds !== undefined && task.criteriaIds.length > 0
    ? state.criteria.filter(item => task.criteriaIds!.includes(item.id))
    : state.criteria
  const writeScopeLine = task.writeScope.length > 0
    ? `Write scope: ${task.writeScope.join(', ')}`
    : (task.role === 'builder' ? 'Write scope: the paths named in the brief; do not widen it' : 'Write scope: none (read-only role)')
  const lines = [
    '[Swarm worker task]',
    `Swarm: ${state.goal}`,
    `Task: ${task.id} — ${task.title}`,
    `Role: ${task.role}`,
    `Brief: ${task.brief}`,
    ...prerequisiteLines(task, state),
    writeScopeLine,
    task.criteriaIds !== undefined && task.criteriaIds.length > 0 ? 'Acceptance criteria relevant to this task:' : 'Acceptance criteria for the whole swarm:',
    ...relevant.map(item => `- [${item.id}] ${item.text}`),
  ]
  if (task.priorAttempts !== undefined && task.priorAttempts.length > 0) {
    const last = task.priorAttempts[task.priorAttempts.length - 1]!
    lines.push('', `Previous attempt context (retry attempt #${task.attempts + 1}):`)
    if (last.memberId !== undefined) lines.push(`Previous member session: ${last.memberId}`)
    if (last.error !== undefined) lines.push(`Last error: ${sliceBound(last.error, 600)}`)
    if (last.summary !== undefined) lines.push(`Partial progress already reached:${'\n'}${sliceBound(last.summary, 3000)}`)
    lines.push('Check files and artifacts this attempt already produced on disk first; continue from existing progress instead of redoing finished work.')
  }
  lines.push('', roleBoundaryOf(task.role, opts.enforceReadOnly), role)
  lines.push(task.role === 'builder'
    ? "Do not overwrite files outside your write scope. Keep other workers' edits intact."
    : "Keep other workers' files intact; read-only roles must not edit project files.")
  if (process.platform === 'win32') {
    lines.push('Environment tip: on Windows in code mode, shell inside code_run is tools.win_bash (tools.pwsh/tools.bash may be absent); list tools once with code_tools_list if unsure rather than retrying a missing name.')
  }
  lines.push(task.role === 'builder'
    ? 'Return a compact, self-contained result: what you changed or found, exact file/evidence paths and line references, commands/checks run and their results, and any remaining risk. If evidence exceeds your summary budget, write detailed logs to a non-code artifact inside writeScope and cite its path. Only the swarm lead can verify criteria or accept it.'
    : 'Return a compact, self-contained result: put key conclusions and exact file:line references first (within your summary budget), followed by commands/checks run and their results, and any remaining risk. Only the swarm lead can verify criteria or accept it.')
  return lines.join('\n')
}

export function createSwarmWorkerRunner(host: unknown, _fallbackRootSession?: string): SwarmWorkerRunner {
  return async ({ agent, task, state, route, signal, onStarted }) => {
    const subagents = safeGet(host, 'subagents') as {
      getProvider?: (name: string) => unknown
      interrupt?: (targetSessionId: string, authority: { kind: 'ancestor'; agent: unknown }) => unknown
      startActivation?: (spec: Record<string, unknown>) => Promise<{ childId?: unknown; name?: unknown; result?: Promise<unknown>; dispose?: () => unknown }>
    } | undefined
    if (subagents === undefined || typeof subagents.startActivation !== 'function' || typeof subagents.getProvider !== 'function') {
      throw new Error('swarm worker unavailable: this host does not expose the managed subagents service')
    }
    if (subagents.getProvider('spawn') === undefined) throw new Error('swarm worker unavailable: the managed "spawn" subagent provider is not registered')
    const childDepth = delegationDepthOf(agent) + 1
    const { agentPreset, nestedAllowed } = workerPreset(childDepth, state, task.role)
    const started = await subagents.startActivation({
      provider: 'spawn',
      label: `swarm:${task.id}`,
      prompt: [{ type: 'text', text: workerPrompt(task, state, nestedAllowed) }],
      parent: agent,
      signal,
      delivery: 'caller',
      agentPreset,
      agentOptions: { provider: route.provider, model: route.model },
      maxDepth: state.limits.maxDepth,
    })
    if (started === undefined || started.result === undefined) throw new Error('swarm worker did not return a completion handle')
    const memberId = typeof started.childId === 'string' ? started.childId : typeof started.name === 'string' ? started.name : undefined
    if (onStarted !== undefined) {
      onStarted({
        ...(memberId !== undefined ? { memberId } : {}),
        interrupt: () => {
          // interrupt() is optional across supported DSH generations; signal abort still runs regardless.
          if (typeof subagents.interrupt !== 'function' || memberId === undefined) return false
          try { subagents.interrupt(memberId, { kind: 'ancestor', agent }); return true } catch { return false }
        },
        dispose: () => {
          if (typeof started.dispose !== 'function') return
          try { Promise.resolve(started.dispose()).catch(() => undefined) } catch { /* best-effort cleanup */ }
        },
      })
    }
    const result = recordOf(await started.result) ?? {}
    const stopReason = typeof result.stopReason === 'string' ? result.stopReason : undefined
    const summary = outputText(result.output)
    const diagnostic = typeof result.diagnostic === 'string' ? result.diagnostic.trim() : ''
    if (stopReason !== undefined && stopReason !== 'completed') {
      // Preserve partial text and identity on the board instead of throwing them away in an Error message.
      return {
        ...(memberId !== undefined ? { memberId } : {}),
        summary,
        ...(stopReason === undefined ? {} : { stopReason }),
        error: (diagnostic || `worker stopped with ${stopReason}`).slice(0, 2000),
        partial: summary.length > 0,
      }
    }
    return {
      ...(memberId !== undefined ? { memberId } : {}),
      summary: summary || (diagnostic || '(worker returned no text)'),
      ...(stopReason === undefined ? {} : { stopReason }),
      ...(summary === '' ? { summaryEmpty: true } : {}),
    }
  }
}
