import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { isObjectRecord as record, serviceOf } from '../guards/cache-guard-shared.ts'
import { checkpointData, encodeCheckpoint, startsNewTask, TaskEvidence, type CheckpointData } from './task-evidence.ts'
import { asRuntimeEventHost, subscribeRuntimeEvent } from '../event-host.ts'
import { historyRef } from './history.ts'

interface Meter {
  measure(session: unknown): { nodes: readonly { seq: number; tokens: number }[] }
  estimateMessage(message: unknown): number
}

/** Bound supplementary data by the actual selected message prices, not by the full session size. */
function fits(engine: unknown, session: Record<string, unknown>, messages: readonly unknown[], summary: unknown[], regionTokens?: number): boolean {
  if (!record(engine) || typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function') return false
  const meter = serviceOf<Meter>(engine.ctx, 'tokenMeter')
  if (!meter) return false
  const framed = createUserMessage({
    content: summary as Parameters<typeof createUserMessage>[0]['content'],
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Compaction evidence' },
  })
  const price = meter.estimateMessage(framed)
  if (!Number.isSafeInteger(price) || price < 0) return false
  if (regionTokens !== undefined) return regionTokens > price + 256
  const ids = new Set<string>()
  for (const message of messages.slice(-2048)) {
    if (record(message) && message.role !== 'system' && typeof message.id === 'string') ids.add(message.id)
  }
  let available = 0
  const nodes = meter.measure(session).nodes
  for (let i = nodes.length - 1; i >= Math.max(0, nodes.length - 4096); i--) {
    const node = nodes[i]!
    const message = session.deriveEventMessage(session.eventAt(node.seq))
    if (!record(message) || typeof message.id !== 'string' || !ids.delete(message.id)) continue
    if (!Number.isSafeInteger(node.tokens) || node.tokens < 0) return false
    available += node.tokens
    if (available > price + 256) return true
  }
  return false
}

function previousFacts(messages: readonly unknown[]): CheckpointData | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const previous = checkpointData(messages[i])
    if (previous) return previous
  }
  return undefined
}

function cautionFor(data: CheckpointData, text: string): string | undefined {
  if ([...data.files, ...data.checks].some(item => /failed|exit (?!0$)/.test(item))) {
    return 'Some recorded operations failed or lack confirmation. Reconcile later results before claiming success.'
  }
  if (text.trim().length < 80 || /(.{24,96})\1{2}/.test(text.slice(0, 1024))) {
    return 'Brief or repetitive handoff. Check the recorded request and original evidence before proceeding.'
  }
  return undefined
}

export class CompactionHandoff {
  readonly evidence = new TaskEvidence()
  private readonly historyEnabled: () => boolean

  constructor(historyEnabled: () => boolean) {
    this.historyEnabled = historyEnabled
  }

  /** A selected summary region can exclude the live tail. Reset only on a real incoming boundary. */
  bindTaskBoundary(ctx: unknown): () => void {
    return subscribeRuntimeEvent(asRuntimeEventHost(ctx), 'session/event', (session: unknown, event: unknown) => {
      if (record(session) && record(event) && event.type === 'user/message' && startsNewTask(event.data)) {
        this.evidence.reset(session)
      }
    }) ?? (() => {})
  }

  async summarize(
    engine: unknown, agent: unknown, messages: readonly unknown[], roll: number, run: () => unknown, regionTokens?: number,
  ): Promise<unknown> {
    if (!record(agent) || !record(agent.session)) return run()
    const session = agent.session
    let data: CheckpointData
    try {
      const previous = previousFacts(messages)
      const facts = this.evidence.collect(session, messages, previous)
      const history = this.historyEnabled() ? historyRef(session) : undefined
      data = { ...facts, roll, ...(history ? { history } : {}) }
    } catch { return run() }
    // An upstream failure belongs to the host retry policy; never replay a summarizer here.
    const result = await run()
    try {
      if (!record(result) || result.llmStreamCall !== true || !Array.isArray(result.summary) || !result.summary.length) return result
      if (!data.history && !roll && !data.requests.length && !data.files.length && !data.checks.length) return result
      const caution = cautionFor(data, result.summary[0]?.text ?? '')
      if (caution) data.caution = caution
      const text = encodeCheckpoint(data)
      if (text.length > 4096) return result
      const summary = [...result.summary, { type: 'text', text }]
      if (fits(engine, session, messages, summary, regionTokens)) return { ...result, summary }
    } catch { /* A missing optional host feature must not invalidate an otherwise usable summary. */ }
    return result
  }
}
