import { describe, expect, it } from 'vitest'
import { delegatedRoleGuard, isDelegatedExploreAgent } from '../../src/host/runtime/supervisor/role-guard.ts'

const root = { session: { header: { origin: 'user' } } }
const child = { session: { header: { origin: 'subagent' } } }

describe('delegated explore role guard', () => {
  it('recognizes only the host subagent session origin', () => {
    expect(isDelegatedExploreAgent(root)).toBe(false)
    expect(isDelegatedExploreAgent(child)).toBe(true)
    expect(isDelegatedExploreAgent({ session: { header: {} } })).toBe(false)
    expect(isDelegatedExploreAgent(undefined)).toBe(false)
  })

  it.each([
    'supervisor',
    'subagent',
    'subagent_fork',
    'subagent_codex',
    'subagent_claude_code',
    'ask_user_question',
    'present',
    'ralph',
    'workflow',
    'plugin_manager',
    'list_agents',
    'wait_agent',
    'interrupt_agent',
  ])('denies root-only tool %s for a delegated child', (name) => {
    expect(delegatedRoleGuard({ name, agent: child })).toContain(`cannot use ${name}`)
  })

  it.each(['send_message', 'read', 'write', 'run_code', 'web_search'])(
    'keeps leaf tool %s available to a delegated child',
    (name) => {
      expect(delegatedRoleGuard({ name, agent: child })).toBeUndefined()
    },
  )

  it('leaves root sessions and unknown origins untouched', () => {
    expect(delegatedRoleGuard({ name: 'supervisor', agent: root })).toBeUndefined()
    expect(delegatedRoleGuard({ name: 'subagent', agent: { session: { header: {} } } })).toBeUndefined()
    expect(delegatedRoleGuard({ name: 'supervisor' })).toBeUndefined()
  })

  it('applies the same boundary to fork and resumed child sessions', () => {
    const fork = { session: { header: { origin: 'subagent', resumed: false } } }
    const resumed = { session: { header: { origin: 'subagent', resumed: true } } }
    expect(delegatedRoleGuard({ name: 'subagent_fork', agent: fork })).toContain('cannot use subagent_fork')
    expect(delegatedRoleGuard({ name: 'supervisor', agent: resumed })).toContain('cannot use supervisor')
  })

  it('falls back to subagents.rootOf and agents.roots when session header omits origin', () => {
    const parentAgent = { id: 'root-1', session: { header: {} } }
    const childAgent = { id: 'child-1', session: { header: {} } }
    const ctxWithRootOf = {
      get: (name: string) => name === 'subagents'
        ? { rootOf: (caller: unknown) => caller === childAgent ? parentAgent : caller }
        : undefined,
    }
    expect(isDelegatedExploreAgent(childAgent, ctxWithRootOf)).toBe(true)
    expect(isDelegatedExploreAgent(parentAgent, ctxWithRootOf)).toBe(false)
    expect(delegatedRoleGuard({ name: 'supervisor', agent: childAgent }, ctxWithRootOf)).toContain('cannot use supervisor')

    const ctxWithRoots = {
      get: (name: string) => name === 'agents' ? { roots: () => [parentAgent] } : undefined,
    }
    expect(isDelegatedExploreAgent(childAgent, ctxWithRoots)).toBe(true)
    expect(delegatedRoleGuard({ name: 'present', agent: childAgent }, ctxWithRoots)).toContain('cannot use present')
  })
})
