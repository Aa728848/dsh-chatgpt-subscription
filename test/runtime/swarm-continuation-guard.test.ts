import { describe, expect, it, vi } from 'vitest'
import { installSwarmContinuationGuard } from '../../src/host/runtime/swarm/continuation-guard.ts'
import { rememberSwarmWorker, type SwarmRegistry } from '../../src/host/runtime/swarm/registry.ts'
import { defaultOrchestration } from '../../src/shared/orchestration.ts'
import { isRealUserMessage } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'

function freshRegistry(): SwarmRegistry { return { boards: new Map(), controllers: new Map() } }
function message(text: string, source: Record<string, unknown>): Record<string, unknown> {
  return { role: 'user', content: [{ type: 'text', text }], source }
}
function digest(lines: readonly string[]): string {
  return ['[Thread digest: grouped by who must act.]', '', `Completed (${String(lines.length)}):`, ...lines.map(line => `- ${line}`)].join('\n')
}
function harness(registry: SwarmRegistry, presetId?: string) {
  let listener: ((payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) | undefined
  const dispose = vi.fn()
  const host = { on: (name: string, value: typeof listener) => { expect(name).toBe('agent/pre-step'); listener = value; return dispose } }
  const stop = installSwarmContinuationGuard(host, registry)
  const step = (sessionId: string, messages: readonly unknown[], stepNumber = 1, claimed = messages) => listener!(
    { agent: { presetId, session: { id: sessionId } }, messages: claimed, turn: 1, step: stepNumber },
    async () => ({ kind: 'enter', messages }),
  )
  return { step, stop, dispose }
}

describe('swarm continuation guard', () => {
  it('notifies the Dispatch lead on real requests only, never treats the policy as user input', async () => {
    const registry = freshRegistry()
    const prefs = defaultOrchestration()
    prefs.execution = 'strict'
    registry.orchestrationSource = () => prefs
    const { step, stop } = harness(registry, 'dispatch')
    const human = message('Implement a change', { kind: 'user' })
    const result = await step('main', [human]) as { messages: unknown[] }
    expect(result.messages).toHaveLength(2)
    expect(isRealUserMessage(result.messages[1])).toBe(false)
    expect(await step('main', [])).toEqual({ kind: 'enter', messages: [] })
    prefs.execution = 'auto'
    expect(await step('main', [human])).toEqual({ kind: 'enter', messages: [human] })
    stop()
  })

  it('drops host settlement notices for swarm workers without rejecting the step and preserves human input', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, 'worker-12345678', 'lead', 'a')
    const { step, stop, dispose } = harness(registry)
    const notice = message('closing output', { kind: 'subagent-settled', form: 'notice', senderSessionId: 'worker-12345678' })
    const human = message('do this next', { kind: 'user' })

    expect(await step('lead', [notice])).toEqual({ kind: 'enter', messages: [] })
    expect(await step('lead', [notice, human])).toEqual({ kind: 'enter', messages: [human] })
    expect(await step('other', [notice])).toEqual({ kind: 'enter', messages: [notice] })
    stop()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('drops an external thread digest when all its threads are swarm workers', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, '36b8fd57-1111-2222-3333-444444444444', 'lead', 'a')
    rememberSwarmWorker(registry, 'complete-worker', 'lead', 'b')
    const { step } = harness(registry)
    const swarmOnly = message(digest(['36b8fd57: ran: tests; showed: pass', 'complete-worker: done']), { kind: 'user' })
    const mixed = message(digest(['36b8fd57: ran: tests', 'another-agent: a normal teammate']), { kind: 'user' })

    expect(await step('lead', [swarmOnly])).toEqual({ kind: 'enter', messages: [] })
    expect(await step('lead', [mixed])).toEqual({ kind: 'enter', messages: [mixed] })
  })

  it('recognizes nested workers through their owners and suppresses evidence rework prompts', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, 'nested-worker', 'nested-lead', 'inner')
    rememberSwarmWorker(registry, 'nested-lead', 'root-lead', 'outer')
    const { step } = harness(registry)
    const nestedDigest = message(digest(['nested-w: ran: checks']), { kind: 'user' })
    const rework = message('Agent lead sent a message: Evidence check rejected your closing report because required sections are missing: showed', { kind: 'agent-message' })
    const normal = message('Agent lead sent a message: continue with this scope', { kind: 'agent-message' })

    expect(await step('root-lead', [nestedDigest])).toEqual({ kind: 'enter', messages: [] })
    expect(await step('nested-worker', [rework])).toEqual({ kind: 'enter', messages: [] })
    expect(await step('nested-worker', [normal])).toEqual({ kind: 'enter', messages: [normal] })
  })

  it('stays inert when the host has no event bus or the step has no messages', async () => {
    const registry = freshRegistry()
    expect(typeof installSwarmContinuationGuard(undefined, registry)).toBe('function')
    const { step } = harness(registry)
    expect(await step('lead', [])).toEqual({ kind: 'enter', messages: [] })
  })

  it('keeps a live turn going when a late swarm notice is the only next-step input', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, 'worker-12345678', 'lead', 'a')
    const { step } = harness(registry)
    const lateNotice = message('closing output', { kind: 'subagent-settled', form: 'notice', senderSessionId: 'worker-12345678' })

    // Step 2 is the continuation after the lead's tool result. The host must enter
    // the next model step with the existing tool history, not end the turn as blocked.
    expect(await step('lead', [lateNotice], 2)).toEqual({ kind: 'enter', messages: [] })
  })

  it('does not let synthetic context revive a turn whose only input was a suppressed notice', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, 'worker-12345678', 'lead', 'a')
    const { step } = harness(registry)
    const lateNotice = message('closing output', { kind: 'subagent-settled', form: 'notice', senderSessionId: 'worker-12345678' })
    const runtimeContext = message('fresh PTC environment', { kind: 'runtime-context', form: 'snapshot' })

    expect(await step('lead', [lateNotice, runtimeContext], 1, [lateNotice])).toEqual({ kind: 'enter', messages: [] })
    // The same holds after a tool step: removing both leaves the live turn with an empty
    // input batch, which keeps its tool history without spending a model call on context
    // that the next real step can project again.
    expect(await step('lead', [lateNotice, runtimeContext], 2, [lateNotice])).toEqual({ kind: 'enter', messages: [] })
  })

  it('prefers structured source metadata for digest and rework notices', async () => {
    const registry = freshRegistry()
    rememberSwarmWorker(registry, 'worker-struct', 'lead', 'a')
    const { step } = harness(registry)
    const structuredDigest = message('Completed:\n- worker-struct: ok', { kind: 'thread-digest' })
    const structuredRework = message('please add missing sections', { kind: 'evidence-rework' })

    expect(await step('lead', [structuredDigest])).toEqual({ kind: 'enter', messages: [] })
    expect(await step('worker-struct', [structuredRework])).toEqual({ kind: 'enter', messages: [] })
  })
})
