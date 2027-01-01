import { describe, expect, it } from 'vitest'
import type { AllowedModelRoute, AuthorizationAgent, SessionsResolver, SubagentModelSelectionPreference } from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { delegationDenialReason, dispatchRoleModelsFor, effectiveAllowedRoutes, enrichListSubagentModelsOutput, installSubagentModelAuthorization, mergePreferenceOverrides } from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { MANDATE_FENCE_CLOSE, MANDATE_FENCE_OPEN, parseMandateHeader } from '../../src/host/runtime/dispatch-ledger/header.ts'
import { createDispatchLedgerGuard } from '../../src/host/runtime/dispatch-ledger/guard.ts'
import { foldDispatchLedgerEvents } from '../../src/host/runtime/dispatch-ledger/ledger.ts'
import { dispatchPolicyDescriptor } from '../../src/host/runtime/dispatch-ledger/policy.ts'
import { DISPATCH_GUIDES, resolveDispatchGuideTopic } from '../../src/host/runtime/dispatch-ledger/guides.ts'
import type { SubagentRole, SubagentRoleModelsDto } from '../../src/shared/contracts.ts'

const SONNET: AllowedModelRoute = { provider: 'claude', model: 'claude-sonnet-4-6' }
const OPUS: AllowedModelRoute = { provider: 'claude', model: 'claude-opus-4-6' }
const NO_SESSIONS: SessionsResolver = { get: () => undefined }
const POLICY = dispatchPolicyDescriptor({ tools: ['subagent', 'subagent_fork'], routes: [SONNET, OPUS] })

function mandatePrompt(role?: SubagentRole, body?: string): string {
  const fields = {
    v: 2, kind: 'dispatch', brief_id: 'b-role', run_id: 'r-role', idem: 'i-role',
    mandate_version: 1, prompt_ref: 'plan-v3',
    policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
    ...(role === undefined ? {} : { role }),
    task: ['task://role-test'], boundary: ['src/**'], followup: ['ctx://role-test'], parent_mandate: null,
  }
  return MANDATE_FENCE_OPEN + '\n' + JSON.stringify(fields) + '\n' + MANDATE_FENCE_CLOSE
    + '\n' + (body ?? (role === undefined ? 'do the work' : `Role: ${role}`))
}

function agent(main: AllowedModelRoute = SONNET): AuthorizationAgent {
  const events = [{ type: 'subagent/model-selection-policy', data: { allowedModels: [SONNET, OPUS] } }]
  return {
    options: { provider: main.provider, model: main.model },
    session: { eventAt: (seq: number) => events[seq] as { type?: unknown; data?: unknown } | undefined },
  }
}

function unrecordedAgent(main: AllowedModelRoute = SONNET): AuthorizationAgent {
  return { options: { provider: main.provider, model: main.model }, session: { eventAt: () => undefined } }
}

function preference(
  roleModels: Readonly<SubagentRoleModelsDto>,
  overrides: Partial<SubagentModelSelectionPreference> = {},
): SubagentModelSelectionPreference {
  return { enabled: true, allowedModels: [SONNET, OPUS], defaultAllowParentFork: true, roleModels, ...overrides }
}

describe('dispatch role routing', () => {
  it('accepts the exact configured route and leaves unconfigured roles on normal selection', () => {
    const pref = preference({ reviewer: OPUS })
    expect(delegationDenialReason(agent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...OPUS }, pref, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(agent(), 'subagent',
      { prompt: mandatePrompt('executor'), ...SONNET }, pref, NO_SESSIONS)).toBeUndefined()
  })

  it('enforces a Host-allowed role route and keeps role-only models out of other delegation', () => {
    const pref = preference({ reviewer: OPUS }, { defaultAllowedModels: [SONNET], liveService: true })
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...OPUS }, pref, NO_SESSIONS)).toBeUndefined()
    const wrongRoleRoute = delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...SONNET }, pref, NO_SESSIONS)
    expect(wrongRoleRoute).toContain('Dispatch role "reviewer"')
    expect(wrongRoleRoute).toContain('configured to use claude/claude-opus-4-6')
    expect(wrongRoleRoute).toContain('Pass provider "claude" and model "claude-opus-4-6"')
    expect(wrongRoleRoute).toContain('never substitute a generic-pool model')
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('executor'), ...OPUS }, pref, NO_SESSIONS)).toContain('not on the Session allowlist')
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt(), ...OPUS }, pref, NO_SESSIONS)).toContain('not on the Session allowlist')
    const directAgent: AuthorizationAgent = {
      options: { provider: SONNET.provider, model: SONNET.model },
      session: { header: { agentPreset: 'direct' }, eventAt: () => undefined },
    }
    expect(dispatchRoleModelsFor(directAgent, pref)).toBeUndefined()
    expect(delegationDenialReason(directAgent, 'subagent',
      { prompt: mandatePrompt('reviewer'), ...OPUS }, pref, NO_SESSIONS)).toContain('not on the Session allowlist')
  })

  it('falls back to the generic pool when a role model is unavailable', () => {
    const pref = preference({ reviewer: OPUS }, {
      allowedModels: [SONNET], defaultAllowedModels: [SONNET], liveService: true,
    })
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...OPUS }, pref, NO_SESSIONS)).toContain('not on the Session allowlist')
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...SONNET }, pref, NO_SESSIONS)).toBeUndefined()
  })

  it('allows fork as the final fallback but still respects the fork switch', () => {
    const pref = preference({ reviewer: OPUS }, {
      allowedModels: [OPUS], defaultAllowedModels: [], liveService: true, defaultAllowParentFork: true,
    })
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt('executor'), ...SONNET }, pref, NO_SESSIONS)).toContain('none of the configured child routes')
    expect(delegationDenialReason(unrecordedAgent(), 'subagent',
      { prompt: mandatePrompt(), ...OPUS }, pref, NO_SESSIONS)).toContain('none of the configured child routes')
    expect(delegationDenialReason(agent(SONNET), 'subagent_fork', { prompt: mandatePrompt('reviewer') },
      pref, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])).toBeUndefined()
    const denied = delegationDenialReason(agent(SONNET), 'subagent_fork', { prompt: mandatePrompt('reviewer') },
      { ...pref, defaultAllowParentFork: false }, NO_SESSIONS, ['subagent'], 'session', ['subagent_fork'])
    expect(denied).toContain('same-route forking is disabled')
  })

  it('does not activate an empty allowlist when only role defaults exist', () => {
    const pref = mergePreferenceOverrides(undefined, { roleModels: { reviewer: SONNET } })
    expect(pref?.enabled).toBe(false)
    expect(effectiveAllowedRoutes(agent(), pref, NO_SESSIONS)).toBeUndefined()
    expect(delegationDenialReason(agent(), 'subagent',
      { prompt: mandatePrompt('reviewer'), ...SONNET }, pref, NO_SESSIONS)).toBeUndefined()
  })

  it('shows Dispatch-only preferences and the generic-to-fork fallback in discovery', () => {
    const output = enrichListSubagentModelsOutput(
      '', [SONNET], undefined, { tool: 'subagent_fork', available: true },
      { reviewer: SONNET, optimizer: OPUS }, [SONNET],
    )
    expect(output).toContain('Dispatch role routes (required for a matching Dispatch mandate; not candidates for other presets or unroled delegation)')
    expect(output).toContain('reviewer -> provider: "claude", model: "claude-sonnet-4-6"')
    expect(output).toContain('optimizer -> provider: "claude", model: "claude-opus-4-6" (unavailable; use the generic pool or fork)')
    const empty = enrichListSubagentModelsOutput(
      '', [], undefined, { tool: 'subagent_fork', available: true }, { reviewer: SONNET }, [SONNET])
    expect(empty).toContain('The generic pool is empty; use subagent_fork')
  })

  it('keeps Host-allowed role routes available when the generic-pool filter is narrower', async () => {
    const GENERIC: AllowedModelRoute = { provider: 'workbuddy-subscription', model: 'deepseek-v4.1-flash' }
    const UIUX: AllowedModelRoute = { provider: 'claude-api', model: 'claude-opus-5-5' }
    const REVIEWER: AllowedModelRoute = { provider: 'sub2api', model: 'gpt-6.3-astra' }
    const ARCHITECT: AllowedModelRoute = { provider: 'kimi-code', model: 'k3.1-pro' }
    const roleModels = { executor: GENERIC, uiux: UIUX, architect: ARCHITECT, optimizer: GENERIC, reviewer: REVIEWER }
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    let guard: ((execution: unknown) => string | undefined) | undefined
    const ctx = {
      tools: { guard: (handler: (execution: unknown) => string | undefined) => { guard = handler; return () => undefined } },
      get: (name: string) => name === 'subagentModelSelection'
        ? { allowedRoutes: () => [GENERIC, UIUX, ARCHITECT, REVIEWER], defaultRoute: () => GENERIC }
        : undefined,
      on: (event: string, fn: (...args: unknown[]) => unknown) => {
        listeners.set(event, fn)
        return () => undefined
      },
    }
    installSubagentModelAuthorization(ctx as never, NO_SESSIONS, {
      routingOverrides: () => ({ defaultAllowedModels: [GENERIC], roleModels, defaultAllowParentFork: true }),
    })
    const roleAgent: AuthorizationAgent = {
      options: GENERIC,
      model: { current: () => GENERIC },
      session: { header: { agentPreset: 'dispatch' }, eventAt: () => undefined },
    }
    const pref: SubagentModelSelectionPreference = {
      enabled: true, allowedModels: [GENERIC, UIUX, ARCHITECT, REVIEWER], defaultAllowedModels: [GENERIC], roleModels,
      defaultAllowParentFork: true, liveService: true,
    }
    expect(effectiveAllowedRoutes(roleAgent, pref, NO_SESSIONS)).toEqual([GENERIC])

    const postExecute = listeners.get('tools/post-execute')
    if (postExecute === undefined) throw new Error('tools/post-execute hook not installed')
    const decision = await postExecute(
      { name: 'list_subagent_models', agent: roleAgent },
      { isError: false, value: 'workbuddy-subscription — WorkBuddy' },
      async () => ({ kind: 'accept' }),
    ) as { kind: string; value: string }
    expect(decision.kind).toBe('accept')
    expect(decision.value).toContain('- uiux -> provider: "claude-api", model: "claude-opus-5-5"')
    expect(decision.value).toContain('- reviewer -> provider: "sub2api", model: "gpt-6.3-astra"')
    expect(decision.value).toContain('- architect -> provider: "kimi-code", model: "k3.1-pro"')
    expect(decision.value).not.toContain('(unavailable; use the generic pool or fork)')

    const denied = guard?.({ name: 'subagent', agent: roleAgent, arguments: { prompt: mandatePrompt('uiux'), ...GENERIC } })
    expect(denied).toContain('Dispatch role "uiux"')
    expect(denied).toContain('configured to use claude-api/claude-opus-5-5')
    expect(denied).toContain('Pass provider "claude-api" and model "claude-opus-5-5"')

    const architectDenied = guard?.({ name: 'subagent', agent: roleAgent, arguments: { prompt: mandatePrompt('architect'), ...GENERIC } })
    expect(architectDenied).toContain('Dispatch role "architect"')
    expect(architectDenied).toContain('configured to use kimi-code/k3.1-pro')
    expect(guard?.({ name: 'list_subagent_models', agent: roleAgent, arguments: { provider: 'claude-api' } })).toBeUndefined()
    expect(guard?.({ name: 'list_subagent_models', agent: roleAgent, arguments: { provider: 'claude-api', model: 'claude-opus-5-5' } })).toBeUndefined()
    expect(guard?.({ name: 'list_subagent_models', agent: roleAgent, arguments: { provider: 'claude-api', model: 'missing-model' } })).toContain('not on the Session allowlist')
  })

  it('parses optional dispatch roles without changing legacy headers or allowing report roles', () => {
    expect(parseMandateHeader(mandatePrompt('reviewer')).header?.role).toBe('reviewer')
    expect(parseMandateHeader(mandatePrompt('uiux')).header?.role).toBe('uiux')
    expect(parseMandateHeader(mandatePrompt('architect')).header?.role).toBe('architect')
    expect(parseMandateHeader(mandatePrompt()).header?.role).toBeUndefined()
    const report = {
      v: 2, kind: 'report', brief_id: 'b-role', run_id: 'r-role', idem: 'i-role',
      mandate_version: 1, prompt_ref: 'plan-v3',
      policy: { id: POLICY.id, version: POLICY.version, sha256: POLICY.sha256 },
      role: 'reviewer', status: 'ready',
    }
    const text = MANDATE_FENCE_OPEN + '\n' + JSON.stringify(report) + '\n' + MANDATE_FENCE_CLOSE
    expect(parseMandateHeader(text).state).toBe('invalid')
    expect(parseMandateHeader(mandatePrompt('admin' as SubagentRole)).state).toBe('invalid')
  })

  it('rejects a body role that conflicts with the Mandate role', () => {
    const guard = createDispatchLedgerGuard({ policyFor: () => POLICY, promptRef: 'plan-v3' })
    const denial = guard({
      name: 'subagent', callId: 'call-role',
      arguments: { prompt: mandatePrompt('reviewer', 'Role: executor\nreview the diff') },
      agent: { session: { id: 'root', eventAt: () => undefined } },
    })
    expect(denial).toContain('MANDATE_MALFORMED')
    expect(denial).toContain('Role: reviewer')
  })

  it('preserves the dispatch role in the durable ledger projection', () => {
    const state = foldDispatchLedgerEvents([{
      type: 'tool/call', seq: 1, time: 1001,
      data: { turn: 1, step: 1, callId: 'call-role', name: 'subagent',
        arguments: JSON.stringify({ description: 'review', prompt: mandatePrompt('reviewer') }) },
    }])
    expect(Object.values(state.runs)[0]?.role).toBe('reviewer')
  })

  it('clears a denied run role on generic retry', () => {
    const call = (seq: number, callId: string, prompt: string) => ({
      type: 'tool/call', seq, time: 1000 + seq,
      data: { turn: 1, step: 1, callId, name: 'subagent', arguments: JSON.stringify({ description: 'retry', prompt }) },
    })
    const state = foldDispatchLedgerEvents([
      call(1, 'call-denied', mandatePrompt('reviewer')),
      {
        type: 'tool/result', seq: 2, time: 1002,
        data: { turn: 1, step: 1, message: { id: 'm2', role: 'tool', source: { kind: 'tool' },
          toolCallId: 'call-denied', isError: true,
          content: [{ type: 'text', text: 'DISPATCH_LEDGER_V2:MANDATE_MALFORMED: bad role' }] } },
      },
      call(3, 'call-generic', mandatePrompt()),
    ])
    expect(Object.values(state.runs)[0]?.role).toBeUndefined()
  })

  it('publishes the role guide on demand', () => {
    expect(resolveDispatchGuideTopic('roles')).toBe('roles')
    for (const token of ['Executor', 'UIUX', 'Optimizer', 'Reviewer', 'immutable final diff', 'generic pool', 'subagent_fork']) {
      expect(DISPATCH_GUIDES.roles).toContain(token)
    }
  })
})
