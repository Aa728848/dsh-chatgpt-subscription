import { describe, expect, it } from 'vitest'
import { Session } from '@deepseek-ai/dsh-session'
import type { ToolGuard } from '@deepseek-ai/dsh-tools'
import {
  type AllowedModelRoute,
  type AuthorizationAgent,
  type PolicySession,
  type SessionsResolver,
  type SubagentModelSelectionPreference,
  DEFAULT_PARENT_FORK_TOOLS,
  DEFAULT_SUBAGENT_INHERIT_TOOLS,
  NO_ALLOWLIST_ROUTING_NOTICE,
  authorizedRoutesFor,
  createSubagentAuthorization,
  delegationDenialReason,
  delegationModeOf,
  effectiveAllowParentFork,
  effectiveAllowedRoutes,
  enrichListSubagentModelsOutput,
  explicitRoutePair,
  filterListSubagentModelsOutput,
  mergePreferenceOverrides,
  resolveRootSessionAndMainRoute,
  inheritOverrideReason,
  inheritRouteDenialReason,
  inheritedRouteOf,
  installSubagentModelAuthorization,
  liveSubagentModelSelectionPreference,
  normalizeDelegationToolNames,
  normalizeInheritToolNames,
  parseAllowedRoutes,
  policyRoutesOf,
  rewriteAuthorizedPromptAssembly,
  rewriteAuthorizedToolDescriptions,
  routeParameterProbe,
  readSubagentSessionPolicy,
  writeSubagentSessionPolicy,
  sessionPolicySnapshotFor,
  SUBAGENT_SESSION_POLICY_RECORD,
  subagentModelSelectionPreference,
  unauthorizedRouteReason,
  validateAuthorizationScope,
  validateDelegationToolNames,
  validateInheritToolNames,
} from '../../src/host/runtime/guards/subagent-model-authorization.ts'

const SONNET: AllowedModelRoute = { provider: 'claude', model: 'claude-sonnet-4-6' }
const OPUS: AllowedModelRoute = { provider: 'claude', model: 'claude-opus-4-6' }
const MINIMAX: AllowedModelRoute = { provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' }
const SLASHED: AllowedModelRoute = { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' }
const PREFERENCE: SubagentModelSelectionPreference = { enabled: true, allowedModels: [SONNET, OPUS] }
const NO_SESSIONS: SessionsResolver = { get: () => undefined }
const DEEPSEEK_OPTIONS = { provider: 'deepseek-official', model: 'deepseek-flash' }

/** Minimal Session double over a dense event list. */
function session(
  events: readonly unknown[],
  header: { origin?: unknown; parentSession?: unknown } = {},
): PolicySession {
  return {
    header,
    eventAt(seq: number) {
      return events[seq] as { type?: unknown; data?: unknown } | undefined
    },
  }
}

/** A session double whose request header names the route the next request uses. */
function routedSession(
  routes: readonly AllowedModelRoute[],
  config: { provider?: string; model?: string; reasoningEffort?: string },
  header: { origin?: unknown; parentSession?: unknown } = {},
): PolicySession {
  const events = [policyEvent(routes)]
  return {
    header,
    eventAt: (seq: number) => events[seq] as { type?: unknown; data?: unknown } | undefined,
    requestHeader: () => ({ config }),
  }
}

/** Session registry double backed by an id map. */
function registry(entries: Record<string, PolicySession>): SessionsResolver {
  return { get: id => entries[id] }
}

function policyEvent(routes: readonly AllowedModelRoute[]): unknown {
  return { type: 'subagent/model-selection-policy', data: { allowedModels: [...routes] } }
}

/** An agent whose Session recorded the allowlist the delegation tool snapshots. */
function recordingAgent(
  routes: readonly AllowedModelRoute[],
  options: { provider?: string; model?: string } = DEEPSEEK_OPTIONS,
): AuthorizationAgent {
  return { options, session: session([policyEvent(routes)]) }
}

/** Settings-provider double serving one resolved namespace value. */
function settingsServing(value: unknown) {
  return {
    register(_namespace: unknown, schema: { (input: unknown): unknown }) {
      return { get: () => schema(value) }
    },
  }
}

const SETTINGS = settingsServing({ enabled: true, allowedModels: [SONNET, OPUS] })

describe('subagent model authorization', () => {
  it('parses only well-formed routes out of a policy payload', () => {
    expect(parseAllowedRoutes({ allowedModels: [SONNET, { provider: 'x' }, { provider: '', model: 'm' },
      { provider: 'a', model: '' }, 7] })).toEqual([SONNET])
    expect(parseAllowedRoutes({ allowedModels: [] })).toBeUndefined()
    expect(parseAllowedRoutes({ allowedModels: 'nope' })).toBeUndefined()
    expect(parseAllowedRoutes(undefined)).toBeUndefined()
  })

  it('reads the policy a Session recorded and tolerates gaps and failing accessors', () => {
    expect(policyRoutesOf(session([{ type: 'session' }, policyEvent([SONNET])]))).toEqual([SONNET])
    expect(policyRoutesOf(session([{ type: 'session' }]))).toBeUndefined()
    expect(policyRoutesOf(undefined)).toBeUndefined()
    expect(policyRoutesOf({})).toBeUndefined()
    expect(policyRoutesOf({ eventAt() { throw new Error('log unavailable') } })).toBeUndefined()
  })

  it('inherits an ancestor policy only through a subagent lineage', () => {
    const child = session([{ type: 'session' }], { origin: 'subagent', parentSession: 'parent' })
    const root = session([policyEvent([SONNET])])
    expect(authorizedRoutesFor({ session: child }, registry({ parent: root }))).toEqual([SONNET])
    expect(authorizedRoutesFor(
      { session: session([], { parentSession: 'parent' }) },
      registry({ parent: root }),
    )).toBeUndefined()
    expect(authorizedRoutesFor(
      { session: session([], { origin: 'subagent', parentSession: 'missing' }) },
      registry({}),
    )).toBeUndefined()
    expect(authorizedRoutesFor({}, registry({}))).toBeUndefined()
  })

  it('reads the Host preference and refuses an unusable settings service', () => {
    expect(subagentModelSelectionPreference(settingsServing({ enabled: true, allowedModels: [SONNET] }) as never))
      .toEqual({ enabled: true, allowedModels: [SONNET] })
    expect(subagentModelSelectionPreference(undefined)).toBeUndefined()
    expect(subagentModelSelectionPreference({} as never)).toBeUndefined()
    expect(subagentModelSelectionPreference({
      register() { throw new Error('namespace unavailable') },
    } as never)).toBeUndefined()
  })

  it('denies an explicit route outside the allowlist with the authorized routes', () => {
    const reason = delegationDenialReason(
      recordingAgent([SONNET, OPUS]),
      'subagent',
      { provider: 'codex-chatgpt', model: 'gpt-6-astra' },
      PREFERENCE,
      NO_SESSIONS,
    )
    expect(reason).toContain('codex-chatgpt/gpt-6-astra')
    expect(reason).toContain('claude/claude-sonnet-4-6, claude/claude-opus-4-6')
  })

  it('requires an explicit route even when the parent model is authorized', () => {
    const reason = delegationDenialReason(
      recordingAgent([SONNET, OPUS], { provider: 'claude', model: 'claude-sonnet-4-6' }),
      'subagent',
      {},
      PREFERENCE,
      NO_SESSIONS,
    )
    expect(reason).toContain('requires an explicit child model')
    expect(reason).toContain('list_subagent_models')
    expect(reason).toContain('claude/claude-sonnet-4-6, claude/claude-opus-4-6')
  })

  it('denies a half-specified route and names the missing field', () => {
    const agent = recordingAgent([SONNET, OPUS])
    const missingProvider = delegationDenialReason(
      agent, 'subagent', { model: 'claude-sonnet-4-6' }, PREFERENCE, NO_SESSIONS,
    )
    expect(missingProvider).toContain('requires an explicit child model')
    expect(missingProvider).toContain('model "claude-sonnet-4-6"')
    expect(missingProvider).toContain('provider must be named together')

    const missingModel = delegationDenialReason(
      agent, 'subagent', { provider: 'claude' }, PREFERENCE, NO_SESSIONS,
    )
    expect(missingModel).toContain('provider "claude"')
    expect(missingModel).toContain('model must be named together')

    // Empty strings are not a named pair either: they cannot be authorized.
    expect(delegationDenialReason(agent, 'subagent', { provider: '', model: '' }, PREFERENCE, NO_SESSIONS))
      .toContain('not on the Session allowlist')
  })

  it('stays out of the way for authorized routes, other tools, and disabled authorization', () => {
    const agent = recordingAgent([SONNET, OPUS], { provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'claude', model: 'claude-sonnet-4-6',
    }, PREFERENCE, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(agent, 'subagent', { provider: 'claude', model: 'claude-opus-4-6' },
      PREFERENCE, NO_SESSIONS)).toBeUndefined()
    // `subagent_fork` is not an explicit-route tool, so a plain name list still
    // leaves it alone; inherit mode is configured separately.
    expect(delegationDenialReason(agent, 'subagent_fork', {}, PREFERENCE, NO_SESSIONS)).toBeUndefined()
    const disabledAgent = recordingAgent([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(delegationDenialReason(disabledAgent, 'subagent', {}, { enabled: false, allowedModels: [SONNET] },
      NO_SESSIONS)).toBeUndefined()
  })

  it('keeps a recorded policy authoritative when the settings service is absent', () => {
    const agent = recordingAgent([SONNET, OPUS], { provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(delegationDenialReason(agent, 'subagent', {}, undefined, NO_SESSIONS))
      .toContain('requires an explicit child model')
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'claude', model: 'claude-sonnet-4-6',
    }, undefined, NO_SESSIONS)).toBeUndefined()
  })

  it('leaves a Session that recorded no policy on the built-in behavior', () => {
    const agent: AuthorizationAgent = { options: DEEPSEEK_OPTIONS }
    expect(delegationDenialReason(agent, 'subagent', { provider: 'codex-chatgpt', model: 'gpt-6-astra' },
      PREFERENCE, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(agent, 'subagent', {}, PREFERENCE, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason({}, 'subagent', {}, PREFERENCE, NO_SESSIONS)).toBeUndefined()
  })

  it('governs an unrecorded Session only under preference scope', () => {
    const agent: AuthorizationAgent = { options: DEEPSEEK_OPTIONS }
    expect(delegationDenialReason(agent, 'subagent', {}, PREFERENCE, NO_SESSIONS, ['subagent'], 'preference'))
      .toContain('requires an explicit child model')
    expect(delegationDenialReason(agent, 'subagent', { provider: 'claude', model: 'claude-sonnet-4-6' },
      PREFERENCE, NO_SESSIONS, ['subagent'], 'preference')).toBeUndefined()
  })

  it('denies an explicit route that is not registered rather than resolving it locally', () => {
    const agent = recordingAgent([SONNET, OPUS])
    expect(delegationDenialReason(agent, 'subagent', { provider: 'not-registered', model: 'some-model' },
      PREFERENCE, NO_SESSIONS)).toContain('is not on the Session allowlist')
    expect(delegationDenialReason(agent, 'subagent', { provider: 'not-registered', model: 'claude-sonnet-4-6' },
      PREFERENCE, NO_SESSIONS)).toContain('is not on the Session allowlist')
    expect(unauthorizedRouteReason(undefined, undefined, [SONNET], false)).toContain('the inherited route')
  })

  it('prefers the recorded Session policy over the current preference', () => {
    const agent = recordingAgent([SONNET], { provider: 'claude', model: 'claude-opus-4-6' })
    // OPUS is authorized by the current preference only, and the Session
    // recorded SONNET alone, so the recorded list decides both the verdict and
    // the routes the denial names.
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'claude', model: 'claude-opus-4-6',
    }, PREFERENCE, NO_SESSIONS)).toContain('claude/claude-sonnet-4-6')
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'claude', model: 'claude-opus-4-6',
    }, PREFERENCE, NO_SESSIONS)).not.toContain('claude-opus-4-6 with')
  })

  it('binds the guard to the Session policy, the preference, and the configured names', () => {
    const authorize = createSubagentAuthorization({
      settings: SETTINGS as never,
      sessions: NO_SESSIONS,
      toolNames: ['delegate'],
    })
    const unrecorded: AuthorizationAgent = { options: DEEPSEEK_OPTIONS }
    expect(authorize(unrecorded, 'subagent', {})).toBeUndefined()
    expect(authorize(unrecorded, 'delegate', {})).toBeUndefined()
    expect(authorize(recordingAgent([SONNET, OPUS]), 'delegate', {}))
      .toContain('requires an explicit child model')
    const permissive = createSubagentAuthorization({
      settings: SETTINGS as never,
      sessions: NO_SESSIONS,
      toolNames: ['subagent'],
      scope: 'preference',
    })
    expect(permissive(unrecorded, 'subagent', {})).toContain('requires an explicit child model')
    expect(permissive(unrecorded, 'subagent', { provider: 'claude', model: 'claude-sonnet-4-6' }))
      .toBeUndefined()
  })

  it('resolves each tool name to the mode the guard enforces on it', () => {
    expect(delegationModeOf([{ name: 'subagent', mode: 'explicit' }], 'subagent')).toBe('explicit')
    expect(delegationModeOf([{ name: 'subagent_fork', mode: 'inherit' }], 'subagent_fork')).toBe('inherit')
    expect(delegationModeOf([{ name: 'subagent', mode: 'explicit' }], 'read')).toBeUndefined()
    // Precedence is first-match, so a name listed in both lists is not ambiguous
    // inside the decision function; the installer rejects that configuration.
    expect(delegationModeOf([
      { name: 'x', mode: 'explicit' }, { name: 'x', mode: 'inherit' },
    ], 'x')).toBe('explicit')
  })

  it('reads the inherited route from the request header, falling back only when it says nothing', () => {
    expect(inheritedRouteOf({ session: routedSession([SONNET], { provider: 'kimi-code', model: 'k3' }) }))
      .toEqual({ provider: 'kimi-code', model: 'k3', reasoningEffort: undefined })
    // The header is authoritative: stale creation options must not win after a
    // mid-session model switch.
    expect(inheritedRouteOf({
      options: { provider: 'claude', model: 'claude-sonnet-4-6' },
      session: routedSession([SONNET], { provider: 'kimi-code', model: 'k3' }),
    })).toMatchObject({ provider: 'kimi-code', model: 'k3' })
    // A header naming no route leaves the declared options in charge.
    expect(inheritedRouteOf({
      options: { provider: 'claude', model: 'claude-sonnet-4-6' },
      session: routedSession([SONNET], {}),
    })).toMatchObject({ provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(inheritedRouteOf({ options: DEEPSEEK_OPTIONS }))
      .toMatchObject({ provider: 'deepseek-official', model: 'deepseek-flash' })
    expect(inheritedRouteOf(undefined)).toEqual({ provider: undefined, model: undefined })
    // An unavailable fold degrades to the declared options rather than throwing.
    expect(inheritedRouteOf({
      options: DEEPSEEK_OPTIONS,
      session: { header: {}, requestHeader() { throw new Error('fold unavailable') } },
    })).toMatchObject({ provider: 'deepseek-official', model: 'deepseek-flash' })
  })

  it('denies an inherit-mode delegation whose inherited route is not authorized', () => {
    const agent = { session: routedSession([SONNET], { provider: 'kimi-code', model: 'k3' }) }
    const reason = delegationDenialReason(
      agent, 'spawn_teammate', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', ['spawn_teammate'],
    )
    expect(reason).toContain('spawn_teammate')
    expect(reason).toContain('"kimi-code/k3"')
    // The Session recorded SONNET alone, so that — not the wider preference —
    // is the list the denial must name.
    expect(reason).toContain('claude/claude-sonnet-4-6')
  })

  it('allows an inherit-mode delegation when the inherited route is authorized', () => {
    const agent = { session: routedSession([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' }) }
    expect(delegationDenialReason(
      agent, 'spawn_teammate', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', ['spawn_teammate'],
    )).toBeUndefined()
  })

  it('denies subagent_fork while the fork switch is off, even when the main model is on the list', () => {
    // Regression: the main route being authorized for cold spawns used to let the
    // fork through regardless of the switch.
    const agent = { session: routedSession([SONNET], SONNET) }
    const reason = delegationDenialReason(
      agent, 'subagent_fork', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )
    expect(reason).toContain('same-route forking is disabled')
    expect(reason).toContain('"subagent"')
    expect(reason).toContain('claude/claude-sonnet-4-6')
    // The same Session still cold-spawns on that route.
    expect(delegationDenialReason(agent, 'subagent', SONNET, PREFERENCE, NO_SESSIONS)).toBeUndefined()

    const enabled = { ...PREFERENCE, defaultAllowParentFork: true }
    const forkAgent = { session: routedSession([SONNET], SONNET) }
    expect(delegationDenialReason(
      forkAgent, 'subagent_fork', {}, enabled, NO_SESSIONS,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toBeUndefined()
  })

  it('lets only the main agent fork, even while the fork switch is on', () => {
    const KIMI: AllowedModelRoute = { provider: 'kimi-code', model: 'k3' }
    const build = () => {
      const root = routedSession([SONNET], KIMI)
      const child = routedSession([SONNET], SONNET, { origin: 'subagent', parentSession: 'root' })
      return { sessions: registry({ root, child }), agent: { session: child } }
    }
    const off = build()
    expect(delegationDenialReason(
      off.agent, 'subagent_fork', {}, PREFERENCE, off.sessions,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('same-route forking is disabled')
    const on = build()
    const enabled = { ...PREFERENCE, allowParentForkByMainModel: { 'kimi-code/k3': true } }
    const nested = delegationDenialReason(
      on.agent, 'subagent_fork', {}, enabled, on.sessions,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )
    expect(nested).toContain('available only to the main agent')
    expect(nested).toContain('claude/claude-sonnet-4-6')
    // The main agent of the same lineage still forks on its main route.
    const main = { session: routedSession([SONNET], KIMI) }
    expect(delegationDenialReason(
      main, 'subagent_fork', {}, enabled, NO_SESSIONS,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toBeUndefined()
  })

  it('states the fork posture in model discovery', () => {
    const on = enrichListSubagentModelsOutput('', [SONNET], undefined, { tool: 'subagent_fork', available: true })
    expect(on).toContain('"subagent_fork" is available to the main agent')
    const off = enrichListSubagentModelsOutput('', [SONNET], undefined, { tool: 'subagent_fork', available: false })
    expect(off).toContain('"subagent_fork" is unavailable to this agent')
    // Without a policy the posture is not stated: the tool follows its built-in behavior.
    expect(enrichListSubagentModelsOutput('', undefined, undefined, { tool: 'subagent_fork', available: false }))
      .not.toContain('Same-route fork')
    // Enriching twice keeps one statement.
    expect(enrichListSubagentModelsOutput(on, [SONNET], undefined, { tool: 'subagent_fork', available: true })).toBe(on)
  })

  it('denies an inherit-mode delegation that tries to name a route it cannot accept', () => {
    // The inherited route IS authorized, so only the override can deny this call:
    // that proves the override check runs before the route check.
    const agent = { session: routedSession([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' }) }
    const reason = delegationDenialReason(
      agent, 'subagent_fork', { provider: 'claude', model: 'claude-opus-4-6' },
      PREFERENCE, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'],
    )
    expect(reason).toContain('accepts no')
    expect(reason).toContain('claude/claude-opus-4-6')
  })

  it('leaves inherit mode inert without a recorded allowlist', () => {
    const agent = { session: routedSession([SONNET], { provider: 'kimi-code', model: 'k3' }) }
    expect(delegationDenialReason(
      { options: DEEPSEEK_OPTIONS }, 'subagent_fork', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', ['subagent_fork'],
    )).toBeUndefined()
    // A disabled preference suspends it everywhere, exactly like explicit mode.
    expect(delegationDenialReason(
      agent, 'subagent_fork', {}, { enabled: false, allowedModels: [SONNET] }, NO_SESSIONS,
      ['subagent'], 'session', ['subagent_fork'],
    )).toBeUndefined()
  })

  it('renders inherit-mode reasons without a route and without a named pair', () => {
    expect(inheritRouteDenialReason('subagent_fork', undefined, undefined, [SONNET]))
      .toContain("the calling agent's route")
    expect(inheritRouteDenialReason('subagent_fork', 'a', 'b', [SONNET], 'high')).toContain('(high)')
    // Option A's remedy must be reachable: fork is denied because the SESSION's
    // route is unauthorized, so the refusal has to say the tool returns once the
    // session moves to an authorized model — otherwise the model has no way out.
    const denied = inheritRouteDenialReason('subagent_fork', 'kimi-code', 'k3', [SONNET])
    expect(denied).toContain('unavailable for now')
    expect(denied).toContain('works again')
    expect(denied).toContain('claude/claude-sonnet-4-6')
    expect(inheritOverrideReason('subagent_fork', 'a', 'b')).toContain('"a/b"')
  })

  it('policies spawn_teammate as an inherit tool, never as an explicit one', () => {
    // The Agent Teams runtime starts every teammate with no agentOptions, so the
    // tool exposes no route parameters. Treating it as explicit would deny every
    // creation with "name provider and model" — an instruction the model cannot
    // follow, because the schema has no such fields.
    expect(DEFAULT_SUBAGENT_INHERIT_TOOLS).toContain('spawn_teammate')
    expect(DEFAULT_SUBAGENT_INHERIT_TOOLS).not.toContain('subagent')
    expect(normalizeInheritToolNames(undefined)).toContain('spawn_teammate')

    const unauthorized = { session: routedSession([SONNET], { provider: 'kimi-code', model: 'k3' }) }
    const reason = delegationDenialReason(
      unauthorized, 'spawn_teammate', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )
    // The denial must be the inherit one — it names the tool and routes the
    // model at tools it can actually re-route, not at unfillable fields.
    expect(reason).toContain('spawn_teammate')
    expect(reason).toContain('"kimi-code/k3"')
    expect(reason).toContain('claude/claude-sonnet-4-6')
    expect(reason).not.toContain('requires an explicit child model')

    // An authorized Lead route lets the teammate through untouched.
    const authorized = { session: routedSession([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' }) }
    expect(delegationDenialReason(
      authorized, 'spawn_teammate', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toBeUndefined()

    // A named route is meaningless on a tool with no route fields: denying it is
    // the override branch, which is the only thing that can still deny a call
    // whose inherited route is already authorized.
    expect(delegationDenialReason(
      authorized, 'spawn_teammate', { provider: 'claude', model: 'claude-opus-4-6' },
      PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('accepts no')

    // Opting out of the default restores the untouched behavior.
    expect(delegationDenialReason(
      unauthorized, 'spawn_teammate', {}, PREFERENCE, NO_SESSIONS,
      ['subagent'], 'session', [],
    )).toBeUndefined()
  })

  it('installs inherit names and rejects a tool listed in both modes', () => {
    const registered: ToolGuard[] = []
    const ctx = {
      tools: { guard: (guard: ToolGuard) => { registered.push(guard); return () => undefined } },
      get: () => undefined,
    }
    installSubagentModelAuthorization(ctx as never, registry({}), {
      toolNames: ['subagent'],
      inheritToolNames: ['subagent_fork'],
    })
    expect(registered).toHaveLength(1)
    expect(() => installSubagentModelAuthorization(ctx as never, registry({}), {
      toolNames: ['subagent', 'subagent_fork'],
      inheritToolNames: ['subagent_fork'],
    })).toThrow(/both an explicit and an inherit tool/)
    // Emptiness is a legal opt-out here, unlike the explicit list.
    expect(validateInheritToolNames([])).toEqual([])
    expect(() => { validateInheritToolNames([' fork']) }).toThrow(/non-empty trimmed string/)
    expect(normalizeInheritToolNames(undefined)).toEqual([...DEFAULT_SUBAGENT_INHERIT_TOOLS])
    expect(normalizeInheritToolNames([])).toEqual([])
    expect(normalizeInheritToolNames([' subagent_fork ', 'subagent_fork'])).toEqual(['subagent_fork'])
  })

  it('normalizes and validates delegation names and scope at the configuration boundary', () => {
    expect(normalizeDelegationToolNames(undefined)).toEqual(['subagent'])
    expect(normalizeDelegationToolNames([])).toEqual(['subagent'])
    expect(normalizeDelegationToolNames([' subagent ', 'subagent', 'delegate']))
      .toEqual(['subagent', 'delegate'])
    expect(validateDelegationToolNames(['subagent'])).toEqual(['subagent'])
    expect(() => { validateDelegationToolNames([]) }).toThrow(/at least one delegation tool/)
    expect(() => { validateDelegationToolNames([' delegate']) }).toThrow(/non-empty trimmed string/)
    expect(validateAuthorizationScope('session')).toBe('session')
    expect(validateAuthorizationScope('preference')).toBe('preference')
    expect(() => { validateAuthorizationScope('everything') }).toThrow(/must be "session" or "preference"/)
  })

  it('registers one monotonic guard on the Host tool registry', () => {
    const registered: ToolGuard[] = []
    let disposed = 0
    const ctx = {
      tools: { guard: (guard: ToolGuard) => { registered.push(guard); return () => { disposed += 1 } } },
      get: (name: string) => name === 'settings' ? SETTINGS : undefined,
    }
    const dispose = installSubagentModelAuthorization(
      ctx as never,
      registry({}),
      { toolNames: ['subagent'] },
    )
    expect(registered).toHaveLength(1)
    const guard = registered[0]!
    const exec = { name: 'subagent', arguments: {}, agent: recordingAgent([SONNET, OPUS]), signal: new AbortController().signal }
    expect(guard(exec as never)).toContain('requires an explicit child model')
    expect(guard({ ...exec, name: 'read' } as never)).toBeUndefined()
    // An agent without a recorded policy stays on the built-in behavior under
    // session scope, even when its own route would be authorized.
    expect(guard({
      ...exec,
      agent: { options: { provider: 'claude', model: 'claude-sonnet-4-6' } },
    } as never)).toBeUndefined()
    expect(guard({
      ...exec,
      arguments: { provider: 'claude', model: 'claude-sonnet-4-6' },
    } as never)).toBeUndefined()
    dispose()
    expect(disposed).toBe(1)
    expect(() => installSubagentModelAuthorization(ctx as never, registry({}), { toolNames: [] }))
      .toThrow(/at least one delegation tool/)
  })

  it('names the split when a model repeats the provider prefix', () => {
    const agent = recordingAgent([MINIMAX])
    // `list_subagent_models` prints every route as `provider/model`, and the
    // `model` parameter is documented as the id for that provider — so a model
    // that copies the printed line into `model` while naming `provider`
    // separately sends a doubled id. That is the route the user authorized, not
    // a different one, and it is refused with the exact split rather than an
    // opaque "not on the allowlist": accepting the doubled id would only hand
    // an unresolvable model to the adapter.
    const prefixed = delegationDenialReason(agent, 'subagent', {
      provider: 'minimax-code', model: 'minimax-code/MiniMax-M3.1-Flash',
    }, PREFERENCE, NO_SESSIONS)
    expect(prefixed).toContain('passed a whole route as `model`')
    expect(prefixed).toContain('provider "minimax-code", model "MiniMax-M3.1-Flash"')
    expect(prefixed).not.toContain('is not on the Session allowlist')
    // The same authorized route passed as two fields is accepted unchanged.
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'minimax-code', model: 'MiniMax-M3.1-Flash',
    }, PREFERENCE, NO_SESSIONS)).toBeUndefined()
    expect(explicitRoutePair('minimax-code', 'minimax-code/MiniMax-M3.1-Flash'))
      .toEqual({ provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' })

    // An id that merely contains a slash belongs to its own provider and is
    // left untouched, so a genuine cross-provider id is never rewritten.
    expect(explicitRoutePair('minimax-code', 'deepseek/deepseek-v4.1-flash'))
      .toEqual({ provider: 'minimax-code', model: 'deepseek/deepseek-v4.1-flash' })
    // A model id that legitimately contains the provider prefix is authorized
    // exactly as written, and the prefix reading must not shadow it.
    expect(delegationDenialReason(recordingAgent([SLASHED]), 'subagent', {
      provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash',
    }, PREFERENCE, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(agent, 'subagent', {
      provider: 'minimax-code', model: 'deepseek/deepseek-v4.1-flash',
    }, PREFERENCE, NO_SESSIONS)).toContain('is not on the Session allowlist')

    // A half-specified pair never resolves, and a prefix with nothing behind it
    // is not a model id either.
    expect(explicitRoutePair('minimax-code', undefined)).toBeUndefined()
    expect(explicitRoutePair(undefined, 'MiniMax-M3.1-Flash')).toBeUndefined()
    expect(explicitRoutePair('', 'MiniMax-M3.1-Flash')).toBeUndefined()
    expect(explicitRoutePair('p', 'p/')).toEqual({ provider: 'p', model: 'p/' })

    // A doubled id that resolves to no authorized route is still reported as
    // the unauthorized route it is, with the authorized list.
    const reason = delegationDenialReason(agent, 'subagent', {
      provider: 'minimax-code', model: 'minimax-code/MiniMax-M2',
    }, PREFERENCE, NO_SESSIONS)
    expect(reason).toContain('minimax-code/minimax-code/MiniMax-M2')
    expect(reason).toContain('minimax-code/MiniMax-M3.1-Flash')
    expect(reason).toContain('is not on the Session allowlist')
  })

  it('enriches list_subagent_models output with split authorized routes and rewrites misleading tool descriptions', async () => {
    expect(effectiveAllowedRoutes(recordingAgent([MINIMAX]), PREFERENCE, NO_SESSIONS)).toEqual([MINIMAX])
    expect(effectiveAllowedRoutes(recordingAgent([MINIMAX]), { enabled: false, allowedModels: [MINIMAX] }, NO_SESSIONS))
      .toBeUndefined()

    const rawProviderList = 'minimax-code — MiniMax Code'
    const enriched = enrichListSubagentModelsOutput(rawProviderList, [MINIMAX])
    expect(enriched).toContain('minimax-code — MiniMax Code')
    expect(enriched).toContain('already filtered by the Session allowlist')
    expect(enriched).toContain('- minimax-code/MiniMax-M3.1-Flash -> provider: "minimax-code", model: "MiniMax-M3.1-Flash"')
    // Idempotent when called twice.
    expect(enrichListSubagentModelsOutput(enriched, [MINIMAX])).toBe(enriched)
    // With no allowlist the output states the opposite fact instead of staying
    // silent: the tool row is mounted statically, so a mounted tool must not be
    // readable as an active allowlist.
    const unlisted = enrichListSubagentModelsOutput(rawProviderList, undefined)
    expect(unlisted).toContain('minimax-code — MiniMax Code')
    expect(unlisted).toContain('No allowlist is in force for this Session')
    expect(unlisted).toContain('normal inheritance/default behavior')
    expect(unlisted).toContain('limited to the parent route')
    expect(unlisted).not.toContain('routing is unrestricted')
    expect(unlisted).not.toContain('Authorized child routes for this Session')
    // Idempotent there too, and a bare empty output becomes the notice alone.
    expect(enrichListSubagentModelsOutput(unlisted, undefined)).toBe(unlisted)
    expect(enrichListSubagentModelsOutput('', undefined)).toBe(NO_ALLOWLIST_ROUTING_NOTICE)
    expect(enrichListSubagentModelsOutput('', [MINIMAX])).not.toContain('No allowlist is in force')
    // The notice stays a statement of two facts. This listener is host-level and
    // reaches Sessions that never touch the dispatch preset, so a recommendation
    // to change a setting would be noise in most of them — and a model that reads
    // it as an instruction repeats it in unrelated summaries.
    expect(NO_ALLOWLIST_ROUTING_NOTICE).not.toContain('Settings')
    expect(NO_ALLOWLIST_ROUTING_NOTICE).not.toContain('Subagents')
    expect(NO_ALLOWLIST_ROUTING_NOTICE).not.toContain('enable')

    const upstreamListDesc = 'Discover LLM routes for subagents without changing the current Agent. '
      + 'Catalog membership is advisory: an adapter may accept an unlisted model id.'
    const upstreamSubagentDesc = 'Delegate a self-contained task. '
      + 'Child LLM selection is optional. Omit `provider`, `model`, and `reasoning_effort` to use configured child defaults and inherit compatible missing values from the parent Agent.'
    expect(rewriteAuthorizedToolDescriptions(upstreamListDesc, [MINIMAX]))
      .toContain("Output is already filtered to this Session's allowlist (minimax-code/MiniMax-M3.1-Flash)")
    expect(rewriteAuthorizedToolDescriptions(upstreamListDesc, [MINIMAX]))
      .not.toContain('Catalog membership is advisory')
    expect(rewriteAuthorizedToolDescriptions(upstreamSubagentDesc, [MINIMAX]))
      .toContain('Child LLM selection is required in this Session')
    expect(rewriteAuthorizedToolDescriptions(upstreamSubagentDesc, [MINIMAX]))
      .not.toContain('Child LLM selection is optional')

    const currentSubagentDesc = 'Delegate a self-contained task. '
      + 'Supply `provider` and `model` together. Omitted values use child defaults, falling back to compatible parent values. '
      + 'When the effective route changes, an omitted `reasoning_effort` uses the model\'s default.'
    const currentRewritten = rewriteAuthorizedToolDescriptions(currentSubagentDesc, [MINIMAX])
    expect(currentRewritten).toContain('Child LLM selection is required in this Session')
    expect(currentRewritten).not.toContain('Omitted values use child defaults')
    expect(currentRewritten).toContain('an omitted `reasoning_effort` uses the model\'s default.')
    expect(rewriteAuthorizedToolDescriptions('Child LLM provider id.', [MINIMAX]))
      .toContain('Required in this Session: pass an authorized provider id')
    expect(rewriteAuthorizedToolDescriptions('Model id within that provider.', [MINIMAX]))
      .toContain('Required in this Session: pass the authorized model id')

    const assembly = {
      sections: [{ name: 'tools:sdk', text: `${upstreamListDesc}\n${upstreamSubagentDesc}` }],
      tools: [
        {
          name: 'list_subagent_models',
          description: upstreamListDesc,
          parameters: { type: 'object', properties: {} },
        },
        {
          name: 'subagent',
          description: upstreamSubagentDesc,
          parameters: {
            type: 'object',
            properties: {
              provider: {
                type: 'string',
                description: 'LLM provider route for the child. Supply together with model; omit both to use configured child defaults or inherit the parent route.',
              },
              model: {
                type: 'string',
                description: 'Model id interpreted by provider. Supply together with provider; omit both to use configured child defaults or inherit the parent route.',
              },
            },
          },
        },
      ],
    }
    const rewritten = rewriteAuthorizedPromptAssembly(assembly, [MINIMAX])
    expect(rewritten.sections[0]!.text).not.toContain('Catalog membership is advisory')
    expect(rewritten.sections[0]!.text).not.toContain('Child LLM selection is optional')
    expect(rewritten.tools[0]!.description).toContain("Output is already filtered to this Session's allowlist")
    expect(rewritten.tools[1]!.description).toContain('Child LLM selection is required in this Session')
    const props = (rewritten.tools[1]!.parameters as { properties: Record<string, { description: string }> }).properties
    expect(props['provider']!.description).toContain('Required in this Session: pass an authorized provider id')
    expect(props['model']!.description).toContain('Required in this Session: pass the authorized model id (without the provider/ prefix)')
    // 0.2.2-rc.2 wording (`Omit provider, model, and reasoning_effort...` and `; requires model`/`provider`).
    expect(rewriteAuthorizedToolDescriptions(
      'Omit `provider`, `model`, and `reasoning_effort` to use child defaults, falling back to compatible parent values.',
      [MINIMAX],
    )).toContain('Child LLM selection is required in this Session')
    expect(rewriteAuthorizedToolDescriptions('Child LLM provider id; requires `model`.', [MINIMAX]))
      .toContain('Required in this Session: pass an authorized provider id')
    expect(rewriteAuthorizedToolDescriptions('Model id within that provider; requires `provider`.', [MINIMAX]))
      .toContain('Required in this Session: pass the authorized model id (without the provider/ prefix)')
    // Unrestricted sessions keep the original assembly reference untouched.
    expect(rewriteAuthorizedPromptAssembly(assembly, undefined)).toBe(assembly)

    // Verify the event hooks registered by installSubagentModelAuthorization.
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let disposedEvents = 0
    const ctx = {
      tools: { guard: () => () => undefined },
      get: (name: string) => name === 'settings' ? SETTINGS : undefined,
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(event, fn)
        return () => { disposedEvents += 1 }
      },
    }
    const dispose = installSubagentModelAuthorization(ctx as never, NO_SESSIONS)
    const postExecute = listeners.get('tools/post-execute')!
    const postDecision = await postExecute(
      { name: 'list_subagent_models', agent: recordingAgent([MINIMAX]) },
      { isError: false, value: rawProviderList },
      async () => ({ kind: 'accept' }),
    ) as { kind: string; value: string }
    expect(postDecision.kind).toBe('accept')
    expect(postDecision.value).toContain('provider: "minimax-code", model: "MiniMax-M3.1-Flash"')

    // The unlisted posture reaches the model through the same hook without
    // pretending that the host's own parent-route restriction disappeared.
    const unlistedDecision = await postExecute(
      { name: 'list_subagent_models', agent: recordingAgent([]) },
      { isError: false, value: rawProviderList },
      async () => ({ kind: 'accept' }),
    ) as { kind: string; value: string }
    expect(unlistedDecision.kind).toBe('accept')
    expect(unlistedDecision.value).toContain(NO_ALLOWLIST_ROUTING_NOTICE)
    expect(unlistedDecision.value).toContain(rawProviderList)

    const assembleHook = listeners.get('system-prompt/assemble')!
    const assembledOut = await assembleHook(
      assembly,
      { scope: recordingAgent([MINIMAX]) },
      async () => assembly,
    ) as typeof assembly
    expect(assembledOut.sections[0]!.text).toContain('Child LLM selection is required in this Session')

    dispose()
    expect(disposedEvents).toBe(2)
  })
})

describe('per-main-model subagent routing', () => {
  const DEEPSEEK: AllowedModelRoute = { provider: 'deepseek-official', model: 'deepseek-flash' }
  const CODEX: AllowedModelRoute = { provider: 'codex-chatgpt', model: 'gpt-6-astra' }
  const BY_MAIN: SubagentModelSelectionPreference = {
    enabled: true,
    allowedModels: [SONNET, OPUS],
    defaultAllowedModels: [MINIMAX],
    byMainModel: {
      'codex-chatgpt/gpt-6-astra': [CODEX],
    },
  }

  /** A root Session that recorded its policy and whose header names its main route. */
  function rootSession(
    routes: readonly AllowedModelRoute[],
    mainRoute: { provider?: string; model?: string },
  ): PolicySession {
    return routedSession(routes, mainRoute)
  }

  it('uses only exact routes also recorded by the native policy, including after resuming', () => {
    const updated = {
      ...BY_MAIN,
      byMainModel: { 'codex-chatgpt/gpt-6-astra': [MINIMAX, CODEX] },
    }
    const resumed = { session: rootSession([CODEX, SONNET], CODEX) }
    const fresh = { session: rootSession([CODEX, MINIMAX, SONNET], CODEX) }
    expect(effectiveAllowedRoutes(resumed, updated, NO_SESSIONS)).toEqual([CODEX])
    expect(delegationDenialReason(resumed, 'subagent', CODEX, updated, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(resumed, 'subagent', MINIMAX, updated, NO_SESSIONS))
      .toContain('is not on the Session allowlist')
    expect(effectiveAllowedRoutes(fresh, updated, NO_SESSIONS)).toEqual([MINIMAX, CODEX])
    expect(delegationDenialReason(fresh, 'subagent', MINIMAX, updated, NO_SESSIONS)).toBeUndefined()
  })

  it('does not fall back to implicit delegation when none of the configured routes is recorded', () => {
    const resumed = { session: rootSession([SONNET, OPUS], CODEX) }
    expect(effectiveAllowedRoutes(resumed, BY_MAIN, NO_SESSIONS)).toEqual([])
    for (const args of [{}, CODEX, SONNET]) {
      expect(delegationDenialReason(resumed, 'subagent', args, BY_MAIN, NO_SESSIONS))
        .toContain('start a new Session')
    }
    expect(delegationDenialReason(
      resumed, 'subagent_fork', {}, BY_MAIN, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'],
    )).toContain('start a new Session')
  })

  it('publishes the same policy in model discovery and blocks queries outside it', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let guard: ToolGuard | undefined
    const ctx = {
      tools: { guard: (handler: ToolGuard) => { guard = handler; return () => undefined } },
      on: (event: string, fn: (...args: unknown[]) => unknown) => { listeners.set(event, fn) },
    }
    installSubagentModelAuthorization(ctx as never, NO_SESSIONS, {
      routingOverrides: () => ({ byMainModel: BY_MAIN.byMainModel }),
    })
    const postExecute = listeners.get('tools/post-execute')!
    const query = (agent: AuthorizationAgent, args: unknown) =>
      guard!({ name: 'list_subagent_models', agent, arguments: args } as never)
    const discover = (agent: AuthorizationAgent) => postExecute(
      { name: 'list_subagent_models', agent },
      { isError: false, value: 'claude — Claude' },
      async () => ({ kind: 'accept' }),
    ) as Promise<{ kind: string; value: string }>

    const resumed = { session: rootSession([SONNET], CODEX) }
    expect(await query(resumed, {})).toBeUndefined()
    expect(await query(resumed, { provider: CODEX.provider })).toContain('start a new Session')
    const blocked = await discover(resumed)
    expect(blocked.value).toContain('Authorized child routes for this Session: (none)')
    expect(blocked.value).toContain('start a new Session')
    expect(blocked.value).not.toContain('claude')
    expect(blocked.value).not.toContain(NO_ALLOWLIST_ROUTING_NOTICE)

    const fresh = { session: rootSession([SONNET, CODEX], CODEX) }
    expect(await query(fresh, CODEX)).toBeUndefined()
    expect(await query(fresh, SONNET)).toContain('is not on the Session allowlist')
    const available = await discover(fresh)
    expect(available.value).toContain('provider: "codex-chatgpt", model: "gpt-6-astra"')
    expect(available.value).not.toContain('claude')
  })

  it('checks a descendant against its own recorded policy after the root locks its filter', () => {
    const root = rootSession([CODEX, SONNET], CODEX)
    const child = session([policyEvent([SONNET])], { origin: 'subagent', parentSession: 'root' })
    const sessions = registry({ root })
    expect(effectiveAllowedRoutes({ session: root }, BY_MAIN, sessions)).toEqual([CODEX])
    expect(effectiveAllowedRoutes({ session: child }, BY_MAIN, sessions)).toEqual([])
    expect(delegationDenialReason({ session: child }, 'subagent', CODEX, BY_MAIN, sessions))
      .toContain('start a new Session')
  })

  it('applies the entry for the root Session main model, then the fallback list, then the policy', () => {
    const codexRoot = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    expect(effectiveAllowedRoutes({ session: codexRoot }, BY_MAIN, NO_SESSIONS)).toEqual([CODEX])
    // An unmatched main model falls back to the deployment's fallback list.
    const deepseekRoot = rootSession([SONNET, OPUS, MINIMAX, CODEX], DEEPSEEK)
    expect(effectiveAllowedRoutes({ session: deepseekRoot }, BY_MAIN, NO_SESSIONS)).toEqual([MINIMAX])
    // A deployment with no override configured keeps the Session policy.
    const plain = rootSession([SONNET, OPUS], DEEPSEEK)
    expect(effectiveAllowedRoutes({ session: plain }, PREFERENCE, NO_SESSIONS)).toEqual([SONNET, OPUS])
    // An override can never invent an allowlist for a Session that governs none.
    expect(effectiveAllowedRoutes({ session: session([]) }, BY_MAIN, NO_SESSIONS)).toBeUndefined()
    expect(effectiveAllowedRoutes({ session: session([]) }, BY_MAIN, NO_SESSIONS, 'preference')).toEqual([MINIMAX])
    // An explicit "off" still suspends enforcement everywhere.
    expect(effectiveAllowedRoutes({ session: session([]) }, { ...BY_MAIN, enabled: false }, NO_SESSIONS)).toBeUndefined()
  })

  it('resolves the main model from the ROOT Session, never from the child', () => {
    const root = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    const child = session([policyEvent([SONNET, OPUS, MINIMAX, CODEX])], { origin: 'subagent', parentSession: 'root' })
    const sessions = registry({ root })
    // The child's own route is irrelevant: the main model belongs to the root.
    const childAgent = { session: child, options: DEEPSEEK }
    expect(resolveRootSessionAndMainRoute(childAgent, sessions).mainRoute).toEqual({
      provider: 'codex-chatgpt', model: 'gpt-6-astra',
    })
    expect(effectiveAllowedRoutes(childAgent, BY_MAIN, sessions)).toEqual([CODEX])
  })

  it('reads the main route from the live model accessor and the delegation hint', () => {
    const live = session([policyEvent([SONNET, OPUS])])
    expect(resolveRootSessionAndMainRoute({ session: live, model: { current: () => DEEPSEEK } }, NO_SESSIONS).mainRoute)
      .toEqual(DEEPSEEK)
    const hinted = session([policyEvent([SONNET, OPUS])])
    expect(resolveRootSessionAndMainRoute({ session: hinted }, NO_SESSIONS, CODEX).mainRoute).toEqual(CODEX)
    // A header that names the route outranks the creation options, which go stale
    // after a mid-session switch.
    const switched = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    expect(resolveRootSessionAndMainRoute({ session: switched, options: DEEPSEEK }, NO_SESSIONS).mainRoute)
      .toEqual({ provider: 'codex-chatgpt', model: 'gpt-6-astra' })
  })

  it('locks the first resolved main route so the allowlist never drifts mid-session', () => {
    // A Session whose main model is switched AFTER its policy was first read
    // keeps the routes it started with: re-pointing them would change the
    // prompt-advertised list mid-conversation and invalidate its prefix cache.
    const events = [policyEvent([SONNET, OPUS, MINIMAX, CODEX])]
    let config: { provider?: string; model?: string } = { provider: 'codex-chatgpt', model: 'gpt-6-astra' }
    const lockable: PolicySession = {
      eventAt: (seq: number) => events[seq] as { type?: unknown; data?: unknown } | undefined,
      requestHeader: () => ({ config }),
    }
    const agent = { session: lockable }
    expect(effectiveAllowedRoutes(agent, BY_MAIN, NO_SESSIONS, 'session', true)).toEqual([CODEX])
    config = DEEPSEEK
    // Locked: the answer is still the entry for the model the Session started on.
    expect(effectiveAllowedRoutes(agent, BY_MAIN, NO_SESSIONS, 'session', true)).toEqual([CODEX])
    expect(resolveRootSessionAndMainRoute(agent, NO_SESSIONS).mainRoute)
      .toEqual({ provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    // A different Session object is a different lock.
    const other = rootSession([SONNET, OPUS, MINIMAX, CODEX], DEEPSEEK)
    expect(effectiveAllowedRoutes({ session: other }, BY_MAIN, NO_SESSIONS, 'session', true)).toEqual([MINIMAX])
  })

  it('locks the resolved route LIST so a Settings edit never rewrites a running session prompt', () => {
    // The main route is only the key into byMainModel. Editing the list while a
    // session runs must not change what that session advertises: the
    // prompt-assembly hook rewrites the subagent description and the tools:sdk
    // section from it, so a mid-conversation change loses the prefix cache and
    // contradicts the card's "applies to new sessions" promise.
    const live = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    const agent = { session: live }
    expect(effectiveAllowedRoutes(agent, BY_MAIN, NO_SESSIONS, 'session', true)).toEqual([CODEX])

    // A later step sees an edited preference: the entry is replaced and the
    // fallback list changes too.
    const edited: SubagentModelSelectionPreference = {
      ...BY_MAIN,
      defaultAllowedModels: [{ provider: 'claude', model: 'claude-sonnet-4-6' }],
      byMainModel: { 'codex-chatgpt/gpt-6-astra': [MINIMAX] },
    }
    // The running session keeps the list it started with...
    expect(effectiveAllowedRoutes(agent, edited, NO_SESSIONS, 'session', true)).toEqual([CODEX])
    expect(effectiveAllowedRoutes(agent, edited, NO_SESSIONS, 'session', true)).not.toEqual([MINIMAX])
    // ...including through the prompt hook, which must not rewrite a locked
    // session's description with the new list.
    const upstreamDesc = 'Delegate a task. Child LLM selection is optional. '
      + 'Omit `provider`, `model`, and `reasoning_effort` to use configured child defaults and inherit compatible missing values from the parent Agent.'
    const assembly = {
      sections: [{ name: 'tools:sdk', text: upstreamDesc }],
      tools: [{ name: 'subagent', description: upstreamDesc }],
    }
    const rewritten = rewriteAuthorizedPromptAssembly(assembly, effectiveAllowedRoutes(agent, edited, NO_SESSIONS, 'session', true))
    expect(rewritten.sections[0]!.text).toContain('codex-chatgpt/gpt-6-astra')
    expect(rewritten.sections[0]!.text).not.toContain('minimax-code/MiniMax-M3.1-Flash')

    // A session created AFTER the edit picks the new list up.
    const fresh = rootSession([SONNET, OPUS, MINIMAX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    expect(effectiveAllowedRoutes({ session: fresh }, edited, NO_SESSIONS, 'session', true)).toEqual([MINIMAX])
    // The fallback list is locked the same way for a main model with no entry.
    const deepseekLive = rootSession([SONNET, OPUS, MINIMAX, CODEX], DEEPSEEK)
    expect(effectiveAllowedRoutes({ session: deepseekLive }, BY_MAIN, NO_SESSIONS, 'session', true)).toEqual([MINIMAX])
    const editedFallback: SubagentModelSelectionPreference = {
      ...BY_MAIN,
      defaultAllowedModels: [CODEX],
    }
    expect(effectiveAllowedRoutes({ session: deepseekLive }, editedFallback, NO_SESSIONS, 'session', true))
      .toEqual([MINIMAX])
    expect(effectiveAllowedRoutes({ session: rootSession([SONNET, OPUS, MINIMAX, CODEX], DEEPSEEK) }, editedFallback, NO_SESSIONS, 'session', true))
      .toEqual([CODEX])
    // A session with a request header locks on first use even without the flag.
    const headerLocked = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    expect(effectiveAllowedRoutes({ session: headerLocked }, BY_MAIN, NO_SESSIONS)).toEqual([CODEX])
    expect(effectiveAllowedRoutes({ session: headerLocked }, edited, NO_SESSIONS)).toEqual([CODEX])
  })

  it('denies a delegation outside the overridden list with that list in the reason', () => {
    const codexRoot = rootSession([SONNET, OPUS, MINIMAX, CODEX], { provider: 'codex-chatgpt', model: 'gpt-6-astra' })
    const agent = { session: codexRoot }
    // SONNET is on the Session policy but not on this main model's entry.
    expect(delegationDenialReason(agent, 'subagent', { provider: SONNET.provider, model: SONNET.model }, BY_MAIN, NO_SESSIONS))
      .toContain('codex-chatgpt/gpt-6-astra')
    expect(delegationDenialReason(agent, 'subagent', { provider: CODEX.provider, model: CODEX.model }, BY_MAIN, NO_SESSIONS))
      .toBeUndefined()
  })

  it('merges live overrides into the preference, including without a settings namespace', () => {
    expect(mergePreferenceOverrides(PREFERENCE, undefined)).toBe(PREFERENCE)
    expect(mergePreferenceOverrides(undefined, undefined)).toBeUndefined()
    expect(mergePreferenceOverrides(undefined, { defaultAllowedModels: [MINIMAX] })).toEqual({
      enabled: true, allowedModels: [MINIMAX], defaultAllowedModels: [MINIMAX],
    })
    expect(mergePreferenceOverrides(undefined, { byMainModel: { 'a/b': [CODEX] } })).toEqual({
      enabled: true, allowedModels: [], byMainModel: { 'a/b': [CODEX] },
    })
    expect(mergePreferenceOverrides(PREFERENCE, { byMainModel: { 'a/b': [CODEX] } })).toEqual({
      enabled: true, allowedModels: [SONNET, OPUS], byMainModel: { 'a/b': [CODEX] },
    })
  })

  it('filters upstream provider and model lines that this Session does not authorize', () => {
    const providerList = [
      'minimax-code — MiniMax Code',
      'codex-chatgpt — ChatGPT Subscription',
      'claude — Claude',
    ].join('\n')
    const filteredProviders = enrichListSubagentModelsOutput(providerList, [CODEX])
    expect(filteredProviders).toContain('codex-chatgpt — ChatGPT Subscription')
    expect(filteredProviders).not.toContain('minimax-code — MiniMax Code')
    expect(filteredProviders).not.toContain('claude — Claude')
    expect(filteredProviders).toContain('codex-chatgpt/gpt-6-astra -> provider: "codex-chatgpt", model: "gpt-6-astra"')

    const modelList = 'codex-chatgpt/gpt-6-astra — GPT-6 Astra\ncodex-chatgpt/gpt-5.6-sol — GPT-5.6 Sol\nminimax-code/MiniMax-M3.1-Flash — MiniMax'
    const filteredModels = enrichListSubagentModelsOutput(modelList, [CODEX])
    expect(filteredModels).toContain('codex-chatgpt/gpt-6-astra — GPT-6 Astra')
    expect(filteredModels).not.toContain('gpt-5.6-sol')
    expect(filteredModels).not.toContain('minimax-code/MiniMax-M3.1-Flash')

    // Everything filtered out still says something true instead of nothing.
    expect(enrichListSubagentModelsOutput('minimax-code — MiniMax Code', [CODEX])).toContain('(no LLM providers)')
    expect(enrichListSubagentModelsOutput('minimax-code/MiniMax-M3.1-Flash — MiniMax', [CODEX]))
      .toContain('(no advertised models for minimax-code)')
    // A reasoning-efforts block is detail the call asked for, never filtered.
    const withEfforts = 'codex-chatgpt/gpt-6-astra — GPT-6 Astra\nReasoning efforts:\n- high\n- low'
    expect(filterListSubagentModelsOutput(withEfforts, [CODEX])).toBe(withEfforts)
    // Text that matches neither rendering is passed through untouched.
    expect(filterListSubagentModelsOutput('Nothing here.', [CODEX])).toBe('Nothing here.')
    // An unrestricted Session filters nothing at all.
    expect(filterListSubagentModelsOutput(providerList, [])).toBe(providerList)
  })
})

describe('route-parameter adaptivity', () => {
  const undeclared = () => false
  const declared = () => true
  const unanswerable = () => undefined

  it('enforces the inherited route instead of demanding a parameter the tool lacks', () => {
    const reason = delegationDenialReason(
      recordingAgent([SONNET, OPUS]), 'subagent', {}, PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], undeclared,
    )
    expect(reason).toContain('keeps its child on')
    expect(reason).toContain('deepseek-official/deepseek-flash')
    expect(reason).not.toContain('requires an explicit child model')
  })

  it('lets a parameterless delegation through when the inherited route is authorized', () => {
    const agent = recordingAgent([SONNET, OPUS], { provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(delegationDenialReason(
      agent, 'subagent', {}, PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], undeclared,
    )).toBeUndefined()
  })

  it('authorizes a complete pair even when the probe says the tool has no parameters', () => {
    // A false probe answer must never make an explicit dispatch impossible to
    // satisfy: the pair is still judged against the allowlist, and an
    // unauthorized one is refused for THAT reason rather than for its shape.
    const agent = recordingAgent([SONNET, OPUS])
    expect(delegationDenialReason(
      agent, 'subagent', { provider: 'claude', model: 'claude-sonnet-4-6' },
      PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], undeclared,
    )).toBeUndefined()
    expect(delegationDenialReason(
      agent, 'subagent', { provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' },
      PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], undeclared,
    )).toContain('is not on the Session allowlist')
    // A half-named route still gets the diagnostic that names the real problem.
    const partial = delegationDenialReason(
      agent, 'subagent', { provider: 'claude' }, PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], undeclared,
    )
    expect(partial).toContain('exposes no provider/model parameter')
    expect(partial).not.toContain('requires an explicit child model')
  })

  it('keeps the configured mode when the registry cannot answer', () => {
    const agent = recordingAgent([SONNET, OPUS])
    for (const probe of [unanswerable, declared]) {
      expect(delegationDenialReason(
        agent, 'subagent', {}, PREFERENCE, NO_SESSIONS, ['subagent'], 'session', [], probe,
      )).toContain('requires an explicit child model')
    }
  })

  it('reads the live parameter table through the tools registry', () => {
    // The registry serves the model-facing JSON Schema, so the argument names sit
    // under `properties`. A probe that read the parameter object directly would
    // answer `false` for every real tool and deny each explicit dispatch, which is
    // exactly the regression this shape guards.
    const withRoutes = routeParameterProbe({ tools: { definitions: () => [
      { name: 'subagent', parameters: { type: 'object', properties: { provider: {}, model: {}, prompt: {} } } },
    ] } } as never)
    expect(withRoutes?.({}, 'subagent')).toBe(true)

    // A definition that flattens the names onto the parameter object is still read.
    const flattened = routeParameterProbe({ tools: { definitions: () => [
      { name: 'subagent', parameters: { provider: {}, model: {}, prompt: {} } },
    ] } } as never)
    expect(flattened?.({}, 'subagent')).toBe(true)

    const withoutRoutes = routeParameterProbe({ tools: { definitions: () => [
      { name: 'subagent', parameters: { type: 'object', properties: { prompt: {}, description: {} } } },
    ] } } as never)
    expect(withoutRoutes?.({}, 'subagent')).toBe(false)
    expect(withoutRoutes?.({}, 'absent')).toBeUndefined()

    expect(routeParameterProbe({} as never)).toBeUndefined()
    expect(routeParameterProbe({ tools: {} } as never)).toBeUndefined()
    const throwing = routeParameterProbe({ tools: { definitions: () => { throw new Error('no scope') } } } as never)
    expect(throwing?.({}, 'subagent')).toBeUndefined()
  })

  it('unlocks subagent_fork via allowParentFork without adding the main model to spawn allowlist or spawn_teammate', () => {
    expect(DEFAULT_PARENT_FORK_TOOLS).toEqual(['subagent_fork'])
    const K31_PRO: AllowedModelRoute = { provider: 'kimi-code', model: 'k3.1-pro' }
    const FAST_CHILD: AllowedModelRoute = { provider: 'kimi-code', model: 'k2.7-code-highspeed' }

    const merged = mergePreferenceOverrides(
      { enabled: true, allowedModels: [FAST_CHILD] },
      {
        defaultAllowedModels: [FAST_CHILD],
        byMainModel: { 'kimi-code/k3.1-pro': [FAST_CHILD] },
        defaultAllowParentFork: false,
        allowParentForkByMainModel: { 'kimi-code/k3.1-pro': true },
      },
    )!
    const mainAgent = { session: routedSession([FAST_CHILD], K31_PRO) }

    // 1. Cold-spawn allowlist and discovery still exclude k3.1-pro.
    expect(effectiveAllowedRoutes(mainAgent, merged, NO_SESSIONS)).toEqual([FAST_CHILD])
    expect(enrichListSubagentModelsOutput('kimi-code/k3.1-pro — K3.1 Pro\nkimi-code/k2.7-code-highspeed — K2.7 HS', [FAST_CHILD]))
      .not.toContain('k3.1-pro')
    expect(delegationDenialReason(
      mainAgent, 'subagent', { provider: 'kimi-code', model: 'k3.1-pro' },
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('is not on the Session allowlist')

    // 2. Same-model subagent_fork is allowed when allowParentFork is true for k3.1-pro.
    expect(effectiveAllowParentFork(mainAgent, merged, NO_SESSIONS)).toBe(true)
    expect(delegationDenialReason(
      mainAgent, 'subagent_fork', {},
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toBeUndefined()

    // 3. Explicit or partial route override on subagent_fork is still rejected.
    expect(delegationDenialReason(
      mainAgent, 'subagent_fork', { provider: 'kimi-code', model: 'k2.7-code-highspeed' },
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('accepts no')
    expect(delegationDenialReason(
      mainAgent, 'subagent_fork', { provider: 'kimi-code' },
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('accepts no')

    // 4. spawn_teammate remains governed by the standard inherit check.
    expect(delegationDenialReason(
      mainAgent, 'spawn_teammate', {},
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('spawn_teammate')

    // 5. Another main model without allowParentFork still falls back to defaultAllowParentFork (false).
    const otherMain = { session: routedSession([FAST_CHILD], { provider: 'claude', model: 'claude-opus-4-6' }) }
    expect(effectiveAllowParentFork(otherMain, merged, NO_SESSIONS)).toBe(false)
    expect(delegationDenialReason(
      otherMain, 'subagent_fork', {},
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('subagent_fork')

    // 6. Mid-session switch away from the locked main model does not carry k3.1-pro's fork right onto an unauthorized route.
    let liveRoute: AllowedModelRoute = K31_PRO
    const switchableSession: PolicySession = {
      eventAt: (seq: number) => (seq === 0 ? { type: 'subagent/model-selection-policy', data: { allowedModels: [FAST_CHILD] } } : undefined),
      requestHeader: () => ({ config: liveRoute }),
    }
    const switchableAgent: AuthorizationAgent = { session: switchableSession }
    expect(delegationDenialReason(
      switchableAgent, 'subagent_fork', {},
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toBeUndefined()
    liveRoute = OPUS
    expect(delegationDenialReason(
      switchableAgent, 'subagent_fork', {},
      merged, NO_SESSIONS, ['subagent'], 'session', [...DEFAULT_SUBAGENT_INHERIT_TOOLS],
    )).toContain('claude/claude-opus-4-6')
  })
})

describe('路由约束写进工具描述', () => {
  const assembly = {
    sections: [{ name: 'tools:sdk', text: 'subagent_fork: Delegate a task to a subagent that inherits this conversation.' }],
    tools: [
      {
        name: 'subagent',
        description: 'Delegate a task to a subagent (spawn).',
        parameters: { type: 'object', properties: {} },
      },
      {
        name: 'subagent_fork',
        description: 'Delegate a task to a subagent that inherits this conversation.',
        parameters: { type: 'object', properties: { cwd: { type: 'string' } } },
      },
      {
        name: 'read',
        description: 'Read a file.',
        parameters: { type: 'object', properties: {} },
      },
    ],
  }

  it('显式工具与继承工具各拿到一句指向对方的说明，别的工具一个字不动', () => {
    const rewritten = rewriteAuthorizedPromptAssembly(
      assembly, [MINIMAX], ['subagent'], ['subagent_fork'],
    )
    expect(rewritten.tools[0]!.description).toContain('Never pass provider/model to "subagent_fork"')
    expect(rewritten.tools[1]!.description).toContain('This tool takes no provider/model')
    expect(rewritten.tools[1]!.description).toContain('call "subagent" with provider and model')
    expect(rewritten.tools[2]!.description).toBe('Read a file.')
    // PTC 模式下整段 SDK 正文就是工具面，所以那句也要落在正文末尾一次。
    expect(rewritten.sections[0]!.text).toContain('Never pass provider/model to "subagent_fork"')
    // 同一份装配再走一次不会叠第二句。
    const twice = rewriteAuthorizedPromptAssembly(rewritten, [MINIMAX], ['subagent'], ['subagent_fork'])
    expect(twice.tools[0]!.description.split('Never pass provider/model').length - 1).toBe(1)
    // 没有 allowlist 的会话，装配原样返回。
    expect(rewriteAuthorizedPromptAssembly(assembly, undefined, ['subagent'], ['subagent_fork'])).toBe(assembly)
  })

  it('同源分叉关闭时，fork 工具与 SDK 正文写明不可用，且只写一次', () => {
    const rewritten = rewriteAuthorizedPromptAssembly(
      assembly, [MINIMAX], ['subagent'], ['subagent_fork'], undefined, ['subagent_fork'],
    )
    expect(rewritten.tools[1]!.description).toContain('Same-route forking is unavailable')
    expect(rewritten.tools[1]!.description).not.toContain('This tool takes no provider/model')
    expect(rewritten.tools[0]!.description).not.toContain('Same-route forking is unavailable')
    expect(rewritten.sections[0]!.text).toContain('Same-route forking is unavailable')
    const twice = rewriteAuthorizedPromptAssembly(
      rewritten, [MINIMAX], ['subagent'], ['subagent_fork'], undefined, ['subagent_fork'],
    )
    expect(twice.sections[0]!.text.split('Same-route forking is unavailable').length - 1).toBe(1)
    expect(twice.tools[1]!.description.split('Same-route forking is unavailable').length - 1).toBe(1)
  })

  it('拒绝文案点名可以换用的显式工具，并提示保留父路由的另一种做法', () => {
    const named = inheritOverrideReason('subagent_fork', 'opendesign', 'deepseek-v4.1-flash-eco', ['subagent'])
    expect(named).toContain('delegate through "subagent" with provider and model')
    expect(named).toContain('Remove those fields to keep the child on your own route')
    // 未给显式工具名时退回旧说法，不产生半截句子。
    expect(inheritOverrideReason('subagent_fork', 'a', 'b'))
      .toContain('a tool that supports explicit child model selection')
  })

  it('0.2.3-alpha.3：defaultModel 落在当前会话白名单内时允许省略，并改写新版 provider 参数描述', () => {
    const CODEX: AllowedModelRoute = { provider: 'codex-chatgpt', model: 'gpt-6-astra' }
    const upstream023ProviderDesc = 'LLM provider id for the subagent. Set it with `model` only when the task requires a specific model. Use a provider id listed by `list_subagent_models`.'
    // 1. 未配 defaultModel 时：新版 provider 描述被改写为显式必选
    const strict = rewriteAuthorizedToolDescriptions(upstream023ProviderDesc, [MINIMAX, CODEX])
    expect(strict).toContain('Required in this Session: pass an authorized provider id')
    expect(strict).not.toContain('only when the task requires a specific model')

    // 2. 0.2.3-alpha.3 活服务配置了 defaultRoute() 且落在白名单内 -> 读取到 defaultModel
    const pref = liveSubagentModelSelectionPreference({
      allowedRoutes: () => [MINIMAX, CODEX],
      defaultRoute: () => MINIMAX,
    })
    expect(pref?.defaultModel).toEqual(MINIMAX)

    const agent = { session: routedSession([MINIMAX, CODEX], OPUS) }
    // 三者全省略 -> 放行走 defaultModel
    expect(delegationDenialReason(agent, 'subagent', { prompt: 'work' }, pref, NO_SESSIONS)).toBeUndefined()
    // 仅传 reasoning_effort 省略 provider/model -> 仍拦截（上游不会走 defaultRoute）
    expect(delegationDenialReason(agent, 'subagent', { prompt: 'work', reasoning_effort: 'high' }, pref, NO_SESSIONS))
      .toContain('requires an explicit child model')
    // 显式传白名单外模型 -> 仍拦截
    expect(delegationDenialReason(agent, 'subagent', { provider: 'claude', model: 'claude-opus-4-6' }, pref, NO_SESSIONS))
      .toContain('is not on the Session allowlist')
    // inherit 工具不受 defaultModel 影响
    expect(delegationDenialReason(
      agent, 'subagent_fork', {}, pref, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'],
    )).toContain('subagent_fork')

    // 3. defaultModel 在全局白名单但被按主模型路由覆盖排除 -> 拒绝省略（新会话以按主模型规则锁定）
    const narrowed = mergePreferenceOverrides(pref, {
      byMainModel: { 'claude/claude-opus-4-6': [CODEX] },
    })
    const narrowedAgent = { session: routedSession([MINIMAX, CODEX], OPUS) }
    expect(delegationDenialReason(narrowedAgent, 'subagent', { prompt: 'work' }, narrowed, NO_SESSIONS))
      .toContain('requires an explicit child model')

    // 4. defaultModel 不在白名单内 -> 拒绝省略
    const outsidePref = liveSubagentModelSelectionPreference({
      allowedRoutes: () => [CODEX],
      defaultRoute: () => MINIMAX,
    })
    expect(delegationDenialReason(
      { session: routedSession([CODEX], OPUS) }, 'subagent', { prompt: 'work' }, outsidePref, NO_SESSIONS,
    )).toContain('requires an explicit child model')

    // 5. 文案与 list_subagent_models 输出在有已授权 defaultModel 时明确告知可省略直走默认模型
    const defaultRewritten = rewriteAuthorizedToolDescriptions(upstream023ProviderDesc, [MINIMAX, CODEX], MINIMAX)
    expect(defaultRewritten).toContain('Omit provider, model, and reasoning_effort together')
    expect(defaultRewritten).toContain('minimax-code/MiniMax-M3.1-Flash')
    expect(enrichListSubagentModelsOutput('minimax-code — MiniMax Code', [MINIMAX, CODEX], MINIMAX))
      .toContain('use the authorized default minimax-code/MiniMax-M3.1-Flash')
  })
})

describe('#165 会话级子代理模型快照', () => {
  it('首次授权固化完整策略，后续全局变化不影响根会话与子会话', () => {
    const rootAgent = recordingAgent([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' })
    Object.assign(rootAgent.session!.header!, { id: 'root' })
    const sessions: SessionsResolver = { get: id => id === 'root' ? rootAgent.session : undefined }
    const initial: SubagentModelSelectionPreference = {
      enabled: true, allowedModels: [SONNET], defaultModel: SONNET, defaultAllowParentFork: true,
    }
    expect(effectiveAllowedRoutes(rootAgent, initial, sessions, 'session', true)).toEqual([SONNET])
    expect(sessionPolicySnapshotFor(rootAgent, sessions)).toMatchObject({
      enabled: true, allowedModels: [SONNET], defaultModel: SONNET, allowParentFork: true,
    })

    const changed: SubagentModelSelectionPreference = {
      enabled: true, allowedModels: [OPUS], defaultModel: OPUS, defaultAllowParentFork: false,
    }
    expect(effectiveAllowedRoutes(rootAgent, changed, sessions, 'session', true)).toEqual([SONNET])
    expect(effectiveAllowParentFork(rootAgent, changed, sessions, true)).toBe(true)
    expect(delegationDenialReason(rootAgent, 'subagent', {}, changed, sessions)).toContain('claude-sonnet-4-6')

    const child: AuthorizationAgent = { session: { header: { origin: 'subagent', parentSession: 'root' } } }
    expect(effectiveAllowedRoutes(child, changed, sessions, 'session', true)).toEqual([SONNET])
    expect(effectiveAllowParentFork(child, changed, sessions, true)).toBe(true)

    const restored: AuthorizationAgent = {
      session: {
        events: [{ type: SUBAGENT_SESSION_POLICY_RECORD, ignorable: true, data: sessionPolicySnapshotFor(rootAgent, sessions) }],
      },
    }
    expect(sessionPolicySnapshotFor(restored, NO_SESSIONS)).toMatchObject({ allowedModels: [SONNET], defaultModel: SONNET })
  })

  it('真实 Session 追加新快照并立即生效，默认模型必须在列表内', () => {
    const rootSession = Session.create('policy-write' as never)
    const agent: AuthorizationAgent = { session: rootSession }
    const written = writeSubagentSessionPolicy(agent, NO_SESSIONS, {
      enabled: true, allowedModels: [SONNET], defaultModel: SONNET, allowParentFork: true,
    })
    expect(written).toMatchObject({ allowedModels: [SONNET], defaultModel: SONNET, allowParentFork: true })
    expect(rootSession.snapshotEvents().at(-1)).toMatchObject({ type: SUBAGENT_SESSION_POLICY_RECORD, ignorable: true })
    const updated = writeSubagentSessionPolicy(agent, NO_SESSIONS, {
      enabled: true, allowedModels: [SONNET, OPUS], defaultModel: OPUS, allowParentFork: false,
    })
    expect(updated).toMatchObject({ defaultModel: OPUS, allowParentFork: false })
    expect(sessionPolicySnapshotFor(agent, NO_SESSIONS)).toMatchObject({ defaultModel: OPUS, allowParentFork: false })
    expect(() => writeSubagentSessionPolicy(agent, NO_SESSIONS, {
      enabled: true, allowedModels: [SONNET], defaultModel: OPUS, allowParentFork: false,
    })).toThrow('must be in the allowed route list')
  })

  it('原生并集包含快照并在卸载时恢复，插件仍按快照拒绝其他路线', () => {
    const service = { allowedRoutes: () => [OPUS] }
    const ctx = {
      tools: { guard: () => () => undefined },
      get: (name: string) => name === 'subagentModelSelection' ? service : undefined,
    }
    const dispose = installSubagentModelAuthorization(ctx as never, NO_SESSIONS)
    const agent = recordingAgent([SONNET], { provider: 'claude', model: 'claude-sonnet-4-6' })
    expect(effectiveAllowedRoutes(agent, { enabled: true, allowedModels: [SONNET], liveService: true }, NO_SESSIONS, 'session', true)).toEqual([SONNET])
    expect(service.allowedRoutes()).toEqual(expect.arrayContaining([SONNET, OPUS]))
    expect(delegationDenialReason(agent, 'subagent', { provider: OPUS.provider, model: OPUS.model },
      { enabled: true, allowedModels: [OPUS], liveService: true }, NO_SESSIONS)).toContain('not on the Session allowlist')
    dispose()
    expect(service.allowedRoutes()).toEqual([OPUS])
  })
})
