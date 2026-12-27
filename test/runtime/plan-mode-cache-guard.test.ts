import { describe, expect, it } from 'vitest'
import { PLAN_POLICY_SECTION, PLAN_PROJECTION_KEY, PLAN_STATUS_SECTION } from '../../src/entries/plan-mode.ts'
import { installPlanModeCacheGuard } from '../../src/host/runtime/guards/plan-mode-cache-guard.ts'

const POLICY = 'Only plan. Do not edit files.'

interface Notice { source: { kind: string; summary?: string }; content: Array<{ text: string }> }

/** A session whose history a compaction can replace, driven through the guard's two listeners. */
function planSession({ surface = true }: { surface?: boolean } = {}) {
  type Listener = (first: unknown, second: unknown, third?: unknown) => Promise<unknown>
  const listeners = new Map<string, Listener>()
  const events: Array<{ type: string; data: unknown }> = []
  let nodes: number[] = []
  let generation = 0
  let active = true
  const add = (type: string, data: unknown): void => { nodes.push(events.push({ type, data }) - 1) }
  const session = { id: 'plan-session', eventAt: (seq: number) => events[seq] }
  if (surface) Object.defineProperty(session, 'surface', { get: () => ({ nodes, replaceGeneration: generation }) })
  const agent = { session }
  const ctx = {
    on: (event: string, listener: Listener) => { listeners.set(event, listener); return () => listeners.delete(event) },
    get: (service: string) => service === 'sessionProjections'
      ? { stateOf: (_: unknown, key: string) => key === PLAN_PROJECTION_KEY ? { active } : undefined }
      : undefined,
    logger: { warn: () => undefined },
  }
  const guard = installPlanModeCacheGuard(ctx)
  return {
    guard,
    /** Run one step and commit what it admits; returns the guidance delivered with it. */
    async step(text: string): Promise<string[]> {
      const sections = [
        { name: PLAN_POLICY_SECTION, text: POLICY },
        { name: PLAN_STATUS_SECTION, text: active ? 'Plan mode is active.' : 'Plan mode is currently inactive.' },
      ]
      await listeners.get('system-prompt/assemble')!({ sections }, { scope: agent }, async () => ({ sections }))
      const decision = await listeners.get('agent/pre-step')!(
        { agent },
        async () => ({ kind: 'enter', messages: [{ source: { kind: 'user' }, content: [{ type: 'text', text }] }] }),
      ) as { messages: Notice[] }
      for (const message of decision.messages) add('user/message', message)
      add('assistant/message', {})
      return decision.messages.filter(message => message.source.kind !== 'user').map(message => message.content[0]!.text)
    },
    /** Replace everything but the last `keep` nodes with one summary. */
    compact(keep = 0): void {
      const tail = keep === 0 ? [] : nodes.slice(-keep)
      nodes = []
      add('user/message', { source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'summary' }] })
      nodes.push(...tail)
      generation += 1
    },
    leave(): void { active = false },
  }
}

describe('plan mode guidance across compactions', () => {
  it('is delivered again once after a compaction removed it', async () => {
    const plan = planSession()
    expect(await plan.step('first')).toEqual([POLICY])
    expect(await plan.step('second')).toEqual([])

    plan.compact()
    expect(await plan.step('after the compaction')).toEqual([POLICY])
    expect(await plan.step('later')).toEqual([])

    plan.compact()
    expect(await plan.step('after another compaction')).toEqual([POLICY])
    plan.guard.dispose()
  })

  it('is not repeated while the compacted context still holds it', async () => {
    const plan = planSession()
    await plan.step('first')
    // The kept tail is the guidance and the answer after it.
    plan.compact(2)
    expect(await plan.step('after the compaction')).toEqual([])
    expect(await plan.step('later')).toEqual([])
    plan.guard.dispose()
  })

  it('is not delivered after plan mode ended', async () => {
    const plan = planSession()
    await plan.step('first')
    plan.leave()
    plan.compact()
    expect(await plan.step('after the compaction')).toEqual([])
    plan.guard.dispose()
  })

  it('stays a single delivery on hosts that do not expose the context', async () => {
    const plan = planSession({ surface: false })
    expect(await plan.step('first')).toEqual([POLICY])
    plan.compact()
    expect(await plan.step('after the compaction')).toEqual([])
    plan.guard.dispose()
  })
})
