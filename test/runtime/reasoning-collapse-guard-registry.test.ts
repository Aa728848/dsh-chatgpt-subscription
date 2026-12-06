import { describe, expect, it } from 'vitest'
import { installReasoningCollapseGuard, type GuardChunk, type ReasoningCollapseContext, type GuardStreamListener } from '../../src/host/runtime/reasoning-collapse-guard/index.ts'


const COLLAPSED = 'Let me call. Go. Calling. Go. '.repeat(400)
const PARTS = COLLAPSED.match(/.{1,64}/g) ?? []

interface RecordingAgent {
  readonly id: string
  readonly cancels: unknown[]
  readonly steers: unknown[]
  cancel(cause: unknown): void
  steer(message: unknown): void
}

/**
 * `breakOff` reaches the Agent through `agent.cancel?.()` / `agent.steer?.()`
 * and both must be real methods present from the start; a fixture that
 * omitted either would record nothing and look like a production failure.
 */
function recordingAgent(id: string): RecordingAgent {
  const cancels: unknown[] = []
  const steers: unknown[] = []
  return {
    id,
    cancels,
    steers,
    cancel(cause: unknown) { cancels.push(cause) },
    steer(message: unknown) { steers.push(message) },
  }
}

function productionLikeContext(agent: RecordingAgent | undefined): {
  ctx: ReasoningCollapseContext
  listeners: GuardStreamListener[]
} {
  const listeners: GuardStreamListener[] = []
  const services: Record<string, unknown> = {
    agents: { get: (id: unknown) => (agent !== undefined && id === agent.id ? agent : undefined) },
  }
  const ctx = {
    on(event: string, listener: unknown) {
      if (event === 'llm/stream') listeners.push(listener as GuardStreamListener)
      return () => undefined
    },
    logger: { warn: () => undefined },
    get: (name: string) => services[name],
  } as unknown as ReasoningCollapseContext
  Object.defineProperty(ctx, 'agents', {
    get() { throw new Error('cannot get property "agents" without inject') },
  })
  return { ctx, listeners }
}

async function drain(listeners: GuardStreamListener[]): Promise<number> {
  const source = async function* (): AsyncIterable<GuardChunk> {
    for (const part of PARTS) yield { type: 'reasoning-delta', text: part }
  }
  let produced = 0
  for (const listener of listeners) {
    const options = { model: 'm', sessionId: 'session-a', signal: new AbortController().signal }
    for await (const _ of listener(options, source)) produced++
  }
  return produced
}

describe('reasoning-collapse guard: the Agent registry read on a real boundary', () => {
  it('cancels and queues the resume when the Agent predates the guard and agents was never injected', async () => {
    const agent = recordingAgent('session-a')
    const { ctx, listeners } = productionLikeContext(agent)
    installReasoningCollapseGuard(ctx, { cooldownMs: 0, minWindowChars: 100, now: () => 0 })

    expect(listeners).toHaveLength(1)
    const produced = await drain(listeners)
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(produced).toBeLessThan(PARTS.length)
    expect(agent.cancels).toHaveLength(1)
    expect(agent.steers).toHaveLength(1)
  })

  it('still cuts the runaway when no registry can be reached at all', async () => {
    const { ctx, listeners } = productionLikeContext(undefined)
    delete (ctx as { get?: unknown }).get
    installReasoningCollapseGuard(ctx, { cooldownMs: 0, minWindowChars: 100, now: () => 0 })

    const produced = await drain(listeners)

    // Nothing to resume, but the runaway is still cut rather than left to burn
    // the whole output budget.
    expect(produced).toBeLessThan(PARTS.length)
  })
})
