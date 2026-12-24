import { describe, expect, it } from 'vitest'
import type { AllowedModelRoute, AuthorizationAgent, PolicySession, SubagentModelSelectionPreference } from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import {
  delegationDenialReason,
  enrichListSubagentModelsOutput,
  installSubagentModelAuthorization,
  isDispatchRoleIsolationSession,
  liveSubagentModelSelectionPreference,
  mergePreferenceOverrides,
  strictDispatchRoleNotice,
} from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { MANDATE_FENCE_CLOSE, MANDATE_FENCE_OPEN } from '../../src/host/runtime/dispatch-ledger/header.ts'
import { dispatchPolicyDescriptor } from '../../src/host/runtime/dispatch-ledger/policy.ts'
import { DISPATCH_PRESET } from '../../src/host/runtime/presets/agent-preset.ts'
import type { SubagentRole, SubagentRoleModelsDto } from '../../src/shared/contracts.ts'

const EXECUTOR: AllowedModelRoute = { provider: 'qoder', model: 'deepseek-flash' }
const UIUX: AllowedModelRoute = { provider: 'kimi-code', model: 'k3.2-flash' }
const REVIEWER: AllowedModelRoute = { provider: 'sub2api', model: 'gpt-6.3-astra' }
const POOL_A: AllowedModelRoute = { provider: 'workbuddy-subscription', model: 'pool-a' }
const POOL_B: AllowedModelRoute = { provider: 'workbuddy-subscription', model: 'pool-b' }
const DEFAULT_CHILD: AllowedModelRoute = { provider: 'ollama', model: 'default-child' }

const HOST_ROUTES: readonly AllowedModelRoute[] = [POOL_A, POOL_B, EXECUTOR, UIUX, REVIEWER, DEFAULT_CHILD]
const NO_SESSIONS = { get: () => undefined }
const POLICY = dispatchPolicyDescriptor({ tools: ['subagent', 'subagent_fork'], routes: HOST_ROUTES })

function mandate(role?: SubagentRole, body?: string, overrides: Record<string, unknown> = {}): string {
  const fields = {
    v: 2, kind: 'dispatch', brief_id: 'b-iso', run_id: 'r-iso', idem: 'i-iso',
    mandate_version: 1, prompt_ref: 'plan-v1',
    policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
    ...(role === undefined ? {} : { role }),
    task: ['task://slice'], boundary: ['src/**'], followup: ['ctx://slice'], parent_mandate: null,
    ...overrides,
  }
  return MANDATE_FENCE_OPEN + '\n' + JSON.stringify(fields) + '\n' + MANDATE_FENCE_CLOSE
    + '\n' + (body ?? (role === undefined ? 'do work' : `Role: ${role}\n\nDo the work`))
}

function dispatchAgent(main: AllowedModelRoute = POOL_A, preset = 'dispatch'): AuthorizationAgent {
  return {
    options: { provider: main.provider, model: main.model },
    model: { current: () => main },
    session: {
      header: { agentPreset: preset },
      requestHeader: () => ({ config: { provider: main.provider, model: main.model } }),
      eventAt: () => undefined,
    },
  }
}

function pref(roleModels: Readonly<SubagentRoleModelsDto>, overrides: Partial<SubagentModelSelectionPreference> = {}): SubagentModelSelectionPreference {
  return {
    enabled: true,
    liveService: true,
    allowedModels: HOST_ROUTES,
    defaultAllowedModels: [POOL_A, POOL_B],
    defaultModel: DEFAULT_CHILD,
    roleModels,
    ...overrides,
  }
}

describe('Dispatch role isolation (strict Dispatch preset sessions)', () => {
  it('identifies Dispatch through mounted/header and selection-event facts, not non-Dispatch presets', () => {
    expect(isDispatchRoleIsolationSession(dispatchAgent())).toBe(true)
    expect(isDispatchRoleIsolationSession(dispatchAgent(POOL_A, 'direct'))).toBe(false)
    expect(isDispatchRoleIsolationSession(dispatchAgent(POOL_A, 'reverse'))).toBe(false)
    const selectedSession: PolicySession = {
      header: {},
      events: [{ type: 'agent-preset/selected', data: { agentPreset: 'dispatch' } }],
      eventAt: () => undefined,
    } as PolicySession
    expect(isDispatchRoleIsolationSession({ session: selectedSession })).toBe(true)
  })

  it('rejects unheadered, unroled and malformed role prompts in Dispatch even with a pool route', () => {
    const p = pref({ reviewer: REVIEWER })
    for (const prompt of [
      'plain task without a header',
      'Role: executor\n\nbody claims a role without a Mandate header',
      mandate(),
      '```dsh-mandate-v2\n{"v":2}\n```\nRole: executor',
    ]) {
      const denial = delegationDenialReason(dispatchAgent(), 'subagent', { prompt, ...POOL_A }, p, NO_SESSIONS)
      expect(denial).toContain('role-defined subagents only')
      expect(denial).toContain('generic unroled subagents belong to other presets')
      expect(denial).toContain('dispatch_ledger {action:"self"}')
    }
  })

  it('keeps reviewer routing strict for normalized mandates and surfaces invalid fields before dispatch', () => {
    const policy = pref({ reviewer: REVIEWER })
    const check = (version: unknown, route: AllowedModelRoute) => {
      const prompt = mandate('reviewer', undefined, {
        policy: { ...POLICY, version }, review_chain: 'ui', review_target: 'a'.repeat(40) + '..' + 'b'.repeat(40),
      })
      return delegationDenialReason(dispatchAgent(), 'subagent', { prompt, ...route }, policy, NO_SESSIONS)
    }
    expect(check(1, REVIEWER)).toBeUndefined()
    expect(check(1, POOL_A)).toContain('Dispatch role "reviewer"')
    const failure = check(false, REVIEWER)
    expect(failure).toContain('policy.version')
    expect(failure).toContain('Next:')
  })

  it('forces an available configured role route that lies outside the generic pool', () => {
    const p = pref({ uiux: UIUX })
    const ok = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('uiux'), ...UIUX }, p, NO_SESSIONS)
    expect(ok).toBeUndefined()
    const wrongPool = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('uiux'), ...POOL_A }, p, NO_SESSIONS)
    expect(wrongPool).toContain('Dispatch role "uiux"')
    expect(wrongPool).toContain('kimi-code/k3.2-flash')
    expect(wrongPool).toContain('never substitute a generic-pool model')
    const otherRole = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('uiux'), ...EXECUTOR }, p, NO_SESSIONS)
    expect(otherRole).toContain('Pass provider "kimi-code" and model "k3.2-flash"')
    const omitted = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('uiux') }, p, NO_SESSIONS)
    expect(omitted).toContain('omitting route fields would run the default subagent model')
  })

  it('uses the settings default subagent model (never the pool) when a role model is unbound', () => {
    const p = pref({ reviewer: REVIEWER })
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor') }, p, NO_SESSIONS)).toBeUndefined()
    // Empty strings are omitted route fields in native delegationModelRequest.
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('executor'), provider: '', model: '', reasoning_effort: '' }, p, NO_SESSIONS)).toBeUndefined()

    for (const args of [{ ...POOL_A }, { ...POOL_B }, { ...REVIEWER }, { provider: DEFAULT_CHILD.provider }]) {
      const denial = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor'), ...args }, p, NO_SESSIONS)
      expect(denial).toContain('uses the default subagent model: ollama/default-child')
      expect(denial).toContain('Omit provider, model, and reasoning_effort')
    }
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('executor'), reasoning_effort: 'high' }, p, NO_SESSIONS)).toContain('uses the default subagent model')
    // Default model lies in HOST_ROUTES, so passing that exact pair explicitly is accepted too.
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('executor'), ...DEFAULT_CHILD }, p, NO_SESSIONS)).toBeUndefined()
  })

  it('uses the default subagent model when a role model is no longer in the Host allowlist', () => {
    // REVIEWER is bound but omitted from Host allowedRoutes (e.g. retired in catalog).
    const p = pref({ reviewer: REVIEWER }, { allowedModels: [POOL_A, POOL_B, EXECUTOR, DEFAULT_CHILD] })
    const boundUnavailable = delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('reviewer'), ...REVIEWER }, p, NO_SESSIONS)
    expect(boundUnavailable).toContain('uses the default subagent model: ollama/default-child')
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('reviewer'), ...POOL_A }, p, NO_SESSIONS)).toContain('uses the default subagent model')
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('reviewer') }, p, NO_SESSIONS)).toBeUndefined()
  })

  it('honors the default subagent model even outside the generic pool and even when the pool is invalid', () => {
    const p = pref({ reviewer: REVIEWER }, {
      allowedModels: [POOL_A, POOL_B],
      defaultModel: DEFAULT_CHILD, // not in allowedModels or defaultAllowedModels
    })
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor') }, p, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(dispatchAgent(), 'subagent',
      { prompt: mandate('executor'), ...DEFAULT_CHILD }, p, NO_SESSIONS)).toContain('Omit provider, model, and reasoning_effort')
  })

  it('falls back to parent inheritance on omission when no default subagent model is configured', () => {
    const p = pref({ reviewer: REVIEWER }, { defaultModel: undefined })
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor') }, p, NO_SESSIONS)).toBeUndefined()
    const denial = delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor'), ...POOL_A }, p, NO_SESSIONS)
    expect(denial).toContain('no fixed default subagent model is set')
  })

  it('still requires role subagents when model selection is disabled, routing them via default omission', () => {
    const p = pref({ reviewer: REVIEWER }, { enabled: false, defaultModel: DEFAULT_CHILD })
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('reviewer'), ...REVIEWER }, p, NO_SESSIONS))
      .toContain('uses the default subagent model')
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('reviewer') }, p, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: 'plain', ...POOL_A }, p, NO_SESSIONS))
      .toContain('role-defined subagents only')
  })

  it('prevents subagent_fork from bypassing role or default-model routes and respects the fork switch', () => {
    const parent = POOL_A
    // Role route differs from parent: fork cannot change model, so it must be rejected.
    const boundOther = pref({ reviewer: REVIEWER }, { defaultAllowParentFork: true })
    const forkWrong = delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('reviewer') },
      boundOther, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])
    expect(forkWrong).toBeDefined()
    expect(forkWrong).toContain('sub2api/gpt-6.3-astra')

    // Role route equals parent route and fork is enabled: fork allowed; explicit provider on fork still rejected.
    const boundParent = pref({ reviewer: parent }, { defaultAllowParentFork: true })
    expect(delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('reviewer') },
      boundParent, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])).toBeUndefined()
    expect(delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('reviewer'), ...REVIEWER },
      boundParent, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])).toBeDefined()
    expect(delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('reviewer') },
      { ...boundParent, defaultAllowParentFork: false }, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork']))
      .toContain('same-route forking is disabled')

    // Role unbound and fallback defaultModel differs from parent: fork cannot apply defaultModel.
    const unbound = pref({}, { defaultAllowParentFork: true, defaultModel: DEFAULT_CHILD })
    const forkFallback = delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('executor') },
      unbound, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])
    expect(forkFallback).toContain('omitted so the default subagent model runs')
    // Role unbound and no defaultModel set: child default is parent inheritance, which fork preserves.
    const unboundInherit = pref({}, { defaultAllowParentFork: true, defaultModel: undefined })
    expect(delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: mandate('executor') },
      unboundInherit, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])).toBeUndefined()
    // Fork without Mandate role is still rejected.
    expect(delegationDenialReason(dispatchAgent(parent), 'subagent_fork', { prompt: 'no header' },
      unboundInherit, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])).toContain('role-defined subagents only')
  })

  it('leaves other presets on generic pool and normal subagent rules without role-only access', () => {
    const p = pref({ reviewer: REVIEWER })
    for (const preset of ['direct', 'reverse', 'custom-preset']) {
      const agent = dispatchAgent(POOL_A, preset)
      // Unroled ordinary prompt with pool model works as before.
      expect(delegationDenialReason(agent, 'subagent', { prompt: 'ordinary task', ...POOL_A }, p, NO_SESSIONS)).toBeUndefined()
      // Role-only model cannot be selected by other presets.
      const roleOnlyDenial = delegationDenialReason(agent, 'subagent', { prompt: 'ordinary task', ...REVIEWER }, p, NO_SESSIONS)
      expect(roleOnlyDenial).toContain('not on the Session allowlist')
      // Even a Mandate carrying role does not activate Dispatch-only role preferences in other presets.
      expect(delegationDenialReason(agent, 'subagent', { prompt: mandate('reviewer'), ...POOL_A }, p, NO_SESSIONS)).toBeUndefined()
      const notice = enrichListSubagentModelsOutput('', [POOL_A, POOL_B], DEFAULT_CHILD, undefined, undefined, HOST_ROUTES)
      expect(notice).not.toContain('Dispatch role routes')
      expect(notice).toContain('pool-a')
    }
  })

  it('renders role-only discovery, preserves detail effort blocks, and stays idempotent', () => {
    const notice = strictDispatchRoleNotice({ uiux: UIUX, reviewer: REVIEWER }, DEFAULT_CHILD, [EXECUTOR, UIUX, DEFAULT_CHILD])
    expect(notice).toContain('- uiux -> provider: "kimi-code", model: "k3.2-flash"')
    expect(notice).toContain('reviewer -> provider: "sub2api", model: "gpt-6.3-astra" (unavailable')
    expect(notice).toContain('executor: unbound; omit provider, model, and reasoning_effort')
    expect(notice).toContain('Default subagent model fallback: ollama/default-child')

    const summary = enrichListSubagentModelsOutput('workbuddy-subscription — WorkBuddy', undefined, DEFAULT_CHILD, undefined,
      { uiux: UIUX, reviewer: REVIEWER }, [EXECUTOR, UIUX, DEFAULT_CHILD], true)
    expect(summary.startsWith(notice + '\n\nReasoning effort:')).toBe(true)
    expect(summary).not.toContain('-> provider: "workbuddy-subscription"')
    expect(summary).not.toContain('Authorized child routes')
    expect(enrichListSubagentModelsOutput(summary, undefined, DEFAULT_CHILD, undefined,
      { uiux: UIUX, reviewer: REVIEWER }, [EXECUTOR, UIUX, DEFAULT_CHILD], true)).toBe(summary)

    const detailRaw = 'kimi-code/k3.2-flash — K3.2 Flash\nReasoning efforts:\nhigh (default) — High\nlow — Low'
    const detail = enrichListSubagentModelsOutput(detailRaw, undefined, DEFAULT_CHILD, undefined,
      { uiux: UIUX }, [UIUX], true)
    expect(detail).toContain('Reasoning efforts:\nhigh (default) — High\nlow — Low')
    expect(detail).toContain('Dispatch role routes')
    expect(enrichListSubagentModelsOutput(detail, undefined, DEFAULT_CHILD, undefined, { uiux: UIUX }, [UIUX], true)).toBe(detail)
  })

  it('enforces the same policy end-to-end via installed hooks and live defaultRoute()', async () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let guard: ((execution: unknown) => string | undefined) | undefined
    const roleModels = { uiux: UIUX, reviewer: REVIEWER }
    const liveDefault = { current: DEFAULT_CHILD }
    const ctx = {
      tools: { guard: (handler: (execution: unknown) => string | undefined) => { guard = handler; return () => undefined } },
      get: (name: string) => name === 'subagentModelSelection'
        ? {
            allowedRoutes: () => [POOL_A, POOL_B, UIUX], // REVIEWER not Host-allowed; DEFAULT_CHILD not explicitly allowed
            defaultRoute: () => liveDefault.current,
          }
        : undefined,
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(event, fn)
        return () => undefined
      },
    }
    installSubagentModelAuthorization(ctx as never, NO_SESSIONS, {
      inheritToolNames: ['subagent_fork', 'spawn_teammate'],
      routingOverrides: () => ({ defaultAllowedModels: [POOL_A, POOL_B], roleModels, defaultAllowParentFork: true }),
    })
    const agent = dispatchAgent(POOL_A)
    // Unbound executor falls back to settings defaultModel, never pool.
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('executor'), ...POOL_A } })).toContain('pool')
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('executor') } })).toBeUndefined()
    // Unavailable reviewer also falls back to defaultModel.
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('reviewer'), ...REVIEWER } }))
      .toContain('ollama/default-child')
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('reviewer') } })).toBeUndefined()
    // Changing defaultRoute() live applies on the very next call.
    liveDefault.current = POOL_B
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('executor'), ...POOL_B } })).toBeUndefined()
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('executor') } })).toBeUndefined()
    expect(guard?.({ name: 'subagent', agent, arguments: { prompt: mandate('executor'), ...DEFAULT_CHILD } })).toBeDefined()

    // Discovery: generic pool route cannot be detail-queried in Dispatch, role route can.
    expect(guard?.({ name: 'list_subagent_models', agent, arguments: { provider: POOL_A.provider, model: POOL_A.model } })).toBeDefined()
    expect(guard?.({ name: 'list_subagent_models', agent, arguments: { provider: UIUX.provider, model: UIUX.model } })).toBeUndefined()

    const postExecute = listeners.get('tools/post-execute')!
    const summaryDecision = await postExecute(
      { name: 'list_subagent_models', agent },
      { isError: false, value: 'workbuddy-subscription — WorkBuddy' },
      async () => ({ kind: 'accept' }),
    ) as { value: string }
    expect(summaryDecision.value).toContain('Dispatch role routes')
    expect(summaryDecision.value).toContain('- uiux -> provider: "kimi-code", model: "k3.2-flash"')
    expect(summaryDecision.value).not.toContain('-> provider: "workbuddy-subscription"')

    // Prompt assembly advertises role rules and never the empty-pool fatal notice.
    const assemble = listeners.get('system-prompt/assemble')!
    const assembled = await assemble({}, { agent }, async () => ({
      sections: [{ name: 'tools:sdk', text: 'Child LLM selection is optional.' }],
      tools: [{ name: 'subagent', description: 'Delegate a task.' }, { name: 'subagent_fork', description: 'Fork.' }],
    })) as { sections: Array<{ text: string }>; tools: Array<{ description: string }> }
    expect(assembled.tools[0]!.description).toContain('Dispatch delegates role subagents only')
    expect(assembled.sections[0]!.text).toContain('Dispatch delegates role subagents only')
    expect(assembled.tools[1]!.description).toContain('subagent_fork')
    expect(guard?.({ name: 'subagent_fork', agent, arguments: { prompt: mandate('uiux') } })).toContain('kimi-code/k3.2-flash')
    // Other inherit-mode delegation tools (spawn_teammate) cannot bypass role routing either.
    expect(guard?.({ name: 'spawn_teammate', agent, arguments: { prompt: 'plain teammate task' } })).toContain('role-defined subagents only')
    expect(guard?.({ name: 'spawn_teammate', agent, arguments: { prompt: mandate('uiux') } })).toBeDefined()
    expect(guard?.({ name: 'spawn_teammate', agent: dispatchAgent(UIUX), arguments: { prompt: mandate('uiux') } })).toBeUndefined()
  })

  it('keeps fallback working when only role defaults are configured without an active pool allowlist', () => {
    const overridesOnly = mergePreferenceOverrides(undefined, { roleModels: { executor: EXECUTOR } })
    expect(overridesOnly?.enabled).toBe(false)
    // Model selection off: role route is not Host-allowed explicitly -> defaultModel omission path.
    expect(delegationDenialReason(dispatchAgent(), 'subagent', { prompt: mandate('executor') }, overridesOnly, NO_SESSIONS)).toBeUndefined()
  })

  it('keeps the no-route-parameter probe consistent with role routing', () => {
    const p = pref({ executor: EXECUTOR })
    // Tool exposes no provider/model: bound role requires inherited route to match.
    expect(delegationDenialReason(dispatchAgent(EXECUTOR), 'subagent', { prompt: mandate('executor') },
      p, NO_SESSIONS, ['subagent'], 'session', [], () => false)).toBeUndefined()
    expect(delegationDenialReason(dispatchAgent(POOL_A), 'subagent', { prompt: mandate('executor') },
      p, NO_SESSIONS, ['subagent'], 'session', [], () => false)).toBeDefined()
    // Unbound role with tool lacking route params: omission inherits/default behavior allowed.
    expect(delegationDenialReason(dispatchAgent(POOL_A), 'subagent', { prompt: mandate('uiux') },
      p, NO_SESSIONS, ['subagent'], 'session', [], () => false)).toBeUndefined()

  })

  it('ships preset persona R2 aligned with role-only Dispatch and no pool fallback', () => {
    const persona = (DISPATCH_PRESET.plugins.find(row => row.id === 'persona')?.config as { prefix: string }).prefix
    expect(persona).toContain('Role subagents only (Mandate role required)')
    expect(persona).not.toContain('absent means generic')
    expect(persona).not.toContain('use the generic pool, then subagent_fork')
  })

  it('liveSubagentModelSelectionPreference exposes defaultRoute independently of pool contents', () => {
    const live = liveSubagentModelSelectionPreference({
      allowedRoutes: () => { throw new Error('INVALID_MODEL_SELECTION_SETTINGS') },
      defaultRoute: () => DEFAULT_CHILD,
    })
    expect(live?.defaultModel).toEqual(DEFAULT_CHILD)
  })
})
