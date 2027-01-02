/** Managed worker adapter: shared Dispatch/Swarm role routes first, then the default model; read-only roles never nest. */
import { directEvidence } from '../../../shared/swarm-handoffs.ts'
import type { OrchestrationSettings } from '../../../shared/orchestration.ts'
import { liveSubagentModelSelectionPreference } from '../guards/subagent-model-authorization.ts'
import type { SubagentRole, SubagentRoleModelsDto } from '../../../shared/contracts.ts'
import { swarmRegistry } from './registry.ts'
import { DEFAULT_SUBAGENT_LIMITS, type SwarmLimits } from '../../../shared/swarm-config.ts'
import { resolveSwarmOptions, sliceBound } from './model.ts'
import { EVIDENCE_GUIDE } from './handoff.ts'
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

/** Shared with Dispatch role settings: builder->executor, scout->optimizer, critic->reviewer, uiux->uiux, architect->architect. */
export const SWARM_ROLE_TO_SUBAGENT_ROLE: Record<SwarmRole, SubagentRole> = {
  builder: 'executor',
  scout: 'optimizer',
  critic: 'reviewer',
  uiux: 'uiux',
  architect: 'architect',
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}
function safeGet(host: unknown, name: string): unknown {
  try { return (host as { get?: (name: string) => unknown })?.get?.(name) } catch { return undefined }
}

/** Use the same live service as ordinary delegation. Older services expose only the configuration fields. */
export function resolveSubagentLimits(host: unknown): SwarmLimits {
  const service = safeGet(host, 'subagents') as {
    maxActiveSubagents?: number
    resolveMaxDepth?: () => number | undefined
    config?: Record<string, unknown>
  } | undefined
  const configured = (key: string): unknown => {
    const field = service?.config?.[key]
    const cell = recordOf(field)
    return typeof cell?.get === 'function' ? cell.get() : field
  }
  const active = service?.maxActiveSubagents ?? configured('maxActiveSubagents') ?? DEFAULT_SUBAGENT_LIMITS.maxActiveSubagents
  const depth = service?.resolveMaxDepth?.() ?? configured('maxDepth') ?? DEFAULT_SUBAGENT_LIMITS.maxDepth
  if (typeof active !== 'number' || !Number.isSafeInteger(active) || active < 1
    || typeof depth !== 'number' || !Number.isSafeInteger(depth) || depth < 0 || Object.is(depth, -0)) {
    throw new Error('Invalid subagent limits. Next: check concurrency and nesting depth in Subagent settings.')
  }
  return { maxActiveMembers: active, maxDepth: depth }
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
  settings?: OrchestrationSettings,
): SwarmRoute[] {
  const parentRoute = defaultSubagentRoute(agent)
  if (settings?.routing === 'parent') return parentRoute ? [parentRoute] : []
  const pool = settings?.candidates[role]
  if (pool?.length) return dedupeRoutes(pool)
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
  if (override !== undefined && authorized.has(routeKey(override))) {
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

/** Only implementation workers with remaining depth may open nested swarms; read-only roles always run direct. */
export function workerPreset(childDepth: number, state: SwarmState, role: SwarmRole = 'builder'): { agentPreset: 'dispatch' | 'direct'; nestedAllowed: boolean } {
  const nestedAllowed = (role === 'builder' || role === 'uiux') && childDepth < state.limits.maxDepth
  return { agentPreset: nestedAllowed ? 'dispatch' : 'direct', nestedAllowed }
}

function roleBoundaryOf(role: SwarmTask['role'], enforceReadOnly: boolean): string {
  if (role === 'scout') {
    return enforceReadOnly
      ? 'Role boundary (SCOUT, read-only): Do not create, edit, move, or delete files (write tools and mutating shell commands are blocked by policy). Put all findings in your final message — downstream tasks receive that text, not report files.'
      : 'Role boundary (SCOUT, read-only intent): Prefer not to modify project files. Put all findings in your final message — downstream tasks receive that text.'
  }
  if (role === 'architect') {
    return enforceReadOnly
      ? 'Role boundary (ARCHITECT, read-only): Do not modify any project files or run mutating commands. Return module boundaries, interfaces, invariants, trade-offs, risks and falsifiable validation steps as your final message. Do not decide product questions reserved for the user or Lead.'
      : 'Role boundary (ARCHITECT, read-only intent): Do not modify project files. Return module boundaries, interfaces, invariants, trade-offs, risks and falsifiable validation steps; do not make final product decisions.'
  }
  if (role === 'critic') {
    return enforceReadOnly
      ? 'Role boundary (CRITIC, read-only review): Do not modify implementation files or apply fixes yourself (write tools and mutating shell commands are blocked by policy). Return prioritized findings in your final message with severity, file:line, and concrete failure scenarios, plus what you verified.'
      : 'Role boundary (CRITIC, read-only review intent): Prefer not to modify implementation files. Return prioritized findings in your final message with severity, file:line, and concrete failure scenarios, plus what you verified.'
  }
  return enforceReadOnly
    ? `Role boundary (${role === 'uiux' ? 'UIUX' : 'BUILDER'}): Implement only your assigned scope inside writeScope (out-of-scope file writes are blocked by policy) and run relevant checks before reporting.${role === 'uiux' ? ' Deliver interface changes, visual checks and usable states within this scope.' : ''}`
    : `Role boundary (${role === 'uiux' ? 'UIUX' : 'BUILDER'}): Implement only your assigned scope inside writeScope and run relevant checks before reporting.`
}

function prerequisiteLines(task: SwarmTask, state: SwarmState): string[] {
  if (task.dependsOn.length === 0) return ['Prerequisites: none']
  const opts = resolveSwarmOptions(state.options)
  if (task.context === 'independent' || (!opts.includePrerequisites && (!task.context || task.context === 'summary'))) return [`Completed prerequisites: ${task.dependsOn.join(', ')}`]
  const byId = new Map(state.tasks.map(item => [item.id, item]))
  const lines = ['Prerequisite results (build on these; do not redo completed upstream work):']
  let remaining = opts.prereqTotalChars
  let omitted = 0
  for (const depId of task.dependsOn) {
    if (remaining <= 0) { omitted += 1; continue }
    const dep = byId.get(depId)
    if (dep === undefined) { lines.push(`- ${depId}: (missing task record)`); continue }
    const filtered = task.context === 'artifact-only' || task.context === 'evidence-only'
    const head = filtered ? `--- Inherited locators [${dep.id}] ---` : `--- Prerequisite [${dep.id}] ${dep.title} (status=${dep.status}) ---`
    let body = dep.summary?.trim() || (dep.error ? `(no summary; error: ${dep.error})` : '(no summary text)')
    if (task.context === 'artifact-only') body = (dep.artifacts ?? []).join('\n')
    if (task.context === 'evidence-only') body = directEvidence(dep).map(e => `[Inherited: ${dep.id}, ${e.kind}] ${e.text}`).join('\n')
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
    ? 'You are a worker for the parent swarm and also the lead of any nested swarm you open in your own session. Use the assigned brief as the already-clarified scope: do not interview the user. With remaining depth you may call swarm_board inside your own session via code_run tools.swarm_board. Use guide topic collaboration. Never launch ordinary subagents. After dispatch yield, then check holds and verify the work before accepting your nested board. When the assigned task has at least two genuinely independent deliverables with disjoint write scopes, split those slices in a nested swarm instead of running them as one serial chain; do not open a nested swarm merely to fill idle slots and never mutate or accept the parent swarm. Keep nesting within the remaining configured depth; leaf workers must execute directly.'
    : 'You are a worker, not a lead. The swarm policy is disabled for this task and swarm_board is not available. Perform the task directly with your own tools and do not delegate or spawn another swarm or subagent.'
  const relevant = task.criteriaIds !== undefined && task.criteriaIds.length > 0
    ? state.criteria.filter(item => task.criteriaIds!.includes(item.id))
    : state.criteria
  const writeScopeLine = task.writeScope.length > 0
    ? `Write scope: ${task.writeScope.join(', ')}`
    : (task.role === 'builder' || task.role === 'uiux' ? 'Write scope: the paths named in the brief; do not widen it' : 'Write scope: none (read-only role)')
  const lines = [
    '[Swarm worker task]',
    `Swarm: ${state.goal}`,
    `Task: ${task.id} — ${task.title}`,
    `Role: ${task.role}`,
    `Brief: ${task.brief}`,
    ...(task.decision ? [`Lead decision for this task: ${task.decision}`] : []),
    ...prerequisiteLines(task, state),
    writeScopeLine,
    task.criteriaIds !== undefined && task.criteriaIds.length > 0 ? 'Acceptance criteria relevant to this task:' : 'Acceptance criteria for the whole swarm:',
    ...relevant.map(item => `- [${item.id}] ${item.text}`),
  ]
  if (task.context || task.dependency || state.tasks.some(t => t.dependsOn.includes(task.id) && (t.context || t.dependency))) {
    lines.push(EVIDENCE_GUIDE)
    if (task.context === 'independent') lines.push('Develop an independent answer from primary sources. Include the strongest counterexample and a falsifiable check.')
    if (task.context === 'artifact-only') lines.push('Inspect the actual artifacts against the original criteria without relying on author conclusions.')
    if (state.options?.strategy === 'tournament' && task.role === 'scout') lines.push('Propose one option: scope, evidence, cost, rollback, rejection condition and smallest decisive experiment. Do not implement.')
  }
  if ((!task.context || task.context === 'summary') && task.priorAttempts !== undefined && task.priorAttempts.length > 0) {
    const last = task.priorAttempts[task.priorAttempts.length - 1]!
    lines.push('', `Previous attempt context (retry attempt #${task.attempts + 1}):`)
    if (last.memberId !== undefined) lines.push(`Previous member session: ${last.memberId}`)
    if (last.error !== undefined) lines.push(`Last error: ${sliceBound(last.error, 600)}`)
    if (last.summary !== undefined) lines.push(`Partial progress already reached:${'\n'}${sliceBound(last.summary, 3000)}`)
    lines.push('Check files and artifacts this attempt already produced on disk first; continue from existing progress instead of redoing finished work.')
  }
  lines.push('', roleBoundaryOf(task.role, opts.enforceReadOnly), role)
  lines.push(task.role === 'builder' || task.role === 'uiux'
    ? "Do not overwrite files outside your write scope. Keep other workers' edits intact."
    : "Keep other workers' files intact; read-only roles must not edit project files.")
  if (process.platform === 'win32') {
    lines.push('Environment tip: on Windows in code mode, shell inside code_run is tools.win_bash (tools.pwsh/tools.bash may be absent); list tools once with code_tools_list if unsure rather than retrying a missing name.')
  }
  lines.push(task.role === 'builder' || task.role === 'uiux'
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
    const summary = outputText(result.output).trim()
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
