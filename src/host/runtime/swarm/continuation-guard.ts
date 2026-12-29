/** Drop automatic wake-ups that would make a swarm member or its lead speak twice, without ending a live turn. */
import { type SwarmRegistry, swarmRegistry } from './registry.ts'

const MAX_OWNER_HOPS = 32
const EVIDENCE_REWORK = 'Evidence check rejected your closing report because required sections are missing:'

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? value as Record<string, unknown> : undefined
}

function sessionIdOf(agent: unknown): string {
  const record = recordOf(agent)
  const session = recordOf(record?.session)
  if (typeof session?.id === 'string' && session.id !== '') return session.id
  return typeof record?.id === 'string' ? record.id : ''
}

function textOf(message: Record<string, unknown>): string {
  const content = message.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    const record = recordOf(block)
    return record?.type === 'text' && typeof record.text === 'string' ? record.text : ''
  }).join('\n')
}

/** Follow the recorded ownership chain so nested swarms are attributed to their root lead too. */
function belongsTo(registry: SwarmRegistry, workerId: string, ownerId: string): boolean {
  const records = registry.workerSessions
  if (records === undefined || ownerId === '') return false
  let current = workerId
  for (let hop = 0; hop < MAX_OWNER_HOPS; hop += 1) {
    const record = records.get(current)
    if (record === undefined) return false
    if (record.ownerSessionId === ownerId) return true
    if (!records.has(record.ownerSessionId)) return false
    current = record.ownerSessionId
  }
  return false
}

function bulletNamesWorker(line: string, workerId: string, label: string): boolean {
  for (const candidate of [workerId, workerId.slice(0, 8), label]) {
    if (candidate.length === 0 || !line.startsWith(`- ${candidate}`)) continue
    const rest = line.slice(2 + candidate.length)
    if (rest === '' || /^[\s:\[(]/.test(rest)) return true
  }
  return false
}

/** The external agents panel groups unrelated threads globally; only its swarm-only digest is redundant here. */
function isSwarmOnlyDigest(text: string, ownerId: string, registry: SwarmRegistry): boolean {
  if (!text.trimStart().startsWith('[Thread digest:')) return false
  const records = registry.workerSessions
  if (records === undefined) return false
  let total = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('- ') || line === '- none') continue
    total += 1
    let swarm = false
    for (const [workerId, record] of records) {
      if (!belongsTo(registry, workerId, ownerId)) continue
      if (bulletNamesWorker(line, workerId, record.label)) { swarm = true; break }
    }
    if (!swarm) return false
  }
  return total > 0
}

function isSuppressed(ownerId: string, message: Record<string, unknown>, registry: SwarmRegistry): boolean {
  const records = registry.workerSessions
  if (records === undefined || records.size === 0) return false
  const source = recordOf(message.source)
  const kind = typeof source?.kind === 'string' ? source.kind : ''
  const sender = typeof source?.senderSessionId === 'string' ? source.senderSessionId : ''
  if (kind === 'subagent-settled' && sender !== '' && belongsTo(registry, sender, ownerId)) return true
  const text = textOf(message)
  // The agents panel may ask a finished member for a second evidence report. Swarm workers
  // already return their evidence to the board, so such a late follow-up must not restart them.
  if (records.has(ownerId) && (kind === 'agent-message' || kind === 'user') && text.includes(EVIDENCE_REWORK)) return true
  return isSwarmOnlyDigest(text, ownerId, registry)
}

interface PreStepDecisionLike {
  readonly kind?: unknown
  readonly messages?: unknown
}

interface PreStepPayloadLike {
  readonly agent?: unknown
  readonly messages?: unknown
  readonly step?: unknown
}

/** Installed on the host root so every nested lead and leaf shares the same notification taxonomy. */
export function installSwarmContinuationGuard(host: unknown, registry: SwarmRegistry = swarmRegistry()): () => void {
  const context = recordOf(host)
  const on = context?.on
  if (typeof on !== 'function') return () => undefined
  let dispose: unknown
  try {
    dispose = on.call(host, 'agent/pre-step', async (payload: unknown, next: () => Promise<unknown>): Promise<unknown> => {
      const decision = await next() as PreStepDecisionLike | undefined
      try {
        if (decision === undefined || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
        const input = recordOf(payload) as PreStepPayloadLike | undefined
        const ownerId = sessionIdOf(input?.agent)
        if (ownerId === '') return decision
        const claimed = Array.isArray(input?.messages) ? input.messages as unknown[] : []
        const continuingTurn = typeof input?.step === 'number' && input.step > 1
        if (!continuingTurn && claimed.length > 0) {
          const allSuppressed = claimed.every((message) => {
            const record = recordOf(message)
            return record !== undefined && isSuppressed(ownerId, record, registry)
          })
          // Synthetic runtime context is appended after pre-step listeners run. It must not
          // revive a turn whose only claimed input was a redundant swarm notification: the
          // host would otherwise call the model even though no real input remains.
          if (allSuppressed) return { kind: 'enter', messages: [] }
        }
        const messages = decision.messages as unknown[]
        const kept = messages.filter((message) => {
          const record = recordOf(message)
          return record === undefined || !isSuppressed(ownerId, record, registry)
        })
        if (kept.length === messages.length) return decision
        // A rejected step ends the whole turn. That is wrong when the lead is already
        // continuing after a tool result and a late member notice is the only next-step
        // input: it would discard the completed tool work and leave the swarm wake spent.
        // An empty first batch already opens no model step in every supported host, while
        // an empty later batch keeps the current turn alive with its existing tool history.
        return { ...decision, messages: kept }
      } catch {
        return decision
      }
    })
  } catch {
    return () => undefined
  }
  return () => {
    try {
      if (typeof dispose === 'function') (dispose as () => void)()
      else (dispose as { dispose?: () => void } | undefined)?.dispose?.()
    } catch { /* host already disposed */ }
  }
}
