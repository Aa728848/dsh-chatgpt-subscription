/** Drop automatic wake-ups that would make a swarm member or its lead speak twice, without ending a live turn. */
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { PLUGIN_MESSAGE_SOURCE_KIND } from '../../common/llm-compat.ts'
import { activePreset } from '../active-preset.ts'
import { isRealUserMessage } from '../deepseek-v41-flash/goal-intake.ts'
import { isDelegatedCaller } from '../guards/dispatch-execution-guard.ts'
import { type SwarmRegistry, swarmRegistry } from './registry.ts'

const MAX_OWNER_HOPS = 32
const DIGEST_SOURCE_KINDS = new Set(['thread-digest', 'agent-digest'])
const DIGEST_SOURCE_FORMS = new Set(['digest'])
const EVIDENCE_REWORK_SOURCE_KINDS = new Set(['evidence-rework'])
const EVIDENCE_REWORK_TEXT = 'Evidence check rejected your closing report because required sections are missing:'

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

function ownedWorkersOf(ownerId: string, registry: SwarmRegistry): Array<{ workerId: string; shortId: string; label: string }> {
  const records = registry.workerSessions
  if (records === undefined || ownerId === '') return []
  const owned: Array<{ workerId: string; shortId: string; label: string }> = []
  for (const [workerId, record] of records) {
    if (!belongsTo(registry, workerId, ownerId)) continue
    owned.push({ workerId, shortId: workerId.slice(0, 8), label: record.label })
  }
  return owned
}

function bulletNamesWorker(line: string, candidate: string): boolean {
  if (candidate.length === 0 || !line.startsWith(`- ${candidate}`)) return false
  const rest = line.slice(2 + candidate.length)
  return rest === '' || /^[\s:\[(]/.test(rest)
}

/** Prefer structured source metadata; fall back to the legacy thread-digest header text. */
function isDigestMessage(message: Record<string, unknown>, text: string): boolean {
  const source = recordOf(message.source)
  const kind = typeof source?.kind === 'string' ? source.kind : ''
  const form = typeof source?.form === 'string' ? source.form : ''
  if (DIGEST_SOURCE_KINDS.has(kind) || DIGEST_SOURCE_FORMS.has(form)) return true
  return text.trimStart().startsWith('[Thread digest:')
}

/** The external agents panel groups unrelated threads globally; only its swarm-only digest is redundant here. */
function isSwarmOnlyDigest(message: Record<string, unknown>, text: string, ownerId: string, registry: SwarmRegistry): boolean {
  if (!isDigestMessage(message, text)) return false
  const owned = ownedWorkersOf(ownerId, registry)
  if (owned.length === 0) return false
  let total = 0
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith('- ') || line === '- none') continue
    total += 1
    let swarm = false
    for (const worker of owned) {
      if (bulletNamesWorker(line, worker.workerId) || bulletNamesWorker(line, worker.shortId) || bulletNamesWorker(line, worker.label)) {
        swarm = true
        break
      }
    }
    if (!swarm) return false
  }
  return total > 0
}

function isEvidenceRework(sourceKind: string, text: string): boolean {
  if (EVIDENCE_REWORK_SOURCE_KINDS.has(sourceKind)) return true
  return (sourceKind === 'agent-message' || sourceKind === 'user') && text.includes(EVIDENCE_REWORK_TEXT)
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
  if (records.has(ownerId) && isEvidenceRework(kind, text)) return true
  return isSwarmOnlyDigest(message, text, ownerId, registry)
}

interface PreStepDecisionLike {
  readonly kind?: unknown
  readonly messages?: unknown
}

interface PreStepPayloadLike {
  readonly agent?: unknown
  readonly messages?: unknown
}

export function strictSwarmLead(agent: unknown, registry: SwarmRegistry): boolean {
  return registry.orchestrationSource?.().execution === 'strict'
    && activePreset(agent) === 'dispatch' && !isDelegatedCaller(agent)
}

/** Tail-only: a real request receives the current choice even below the L2 guide threshold.
 * Synthetic queue notifications must never start another turn on their own. */
function strictNotice() {
  return createUserMessage({
    source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary: 'Strict swarm' },
    content: [{ type: 'text', text: '[Dispatch setting for this request: strict swarm] For work items, even L0/L1, use code_run tools.swarm_board after any necessary approvals. Read its collaboration guide. Only clarify, plan, verify and accept. No direct edits or ordinary subagents. Do not create a swarm for conversation alone.' }],
  })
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
        if (claimed.length > 0) {
          const allSuppressed = claimed.every((message) => {
            const record = recordOf(message)
            return record !== undefined && isSuppressed(ownerId, record, registry)
          })
          // Synthetic runtime context is appended after pre-step listeners run. It must not
          // revive a turn whose only claimed input was a redundant swarm notification.
          if (allSuppressed) return { kind: 'enter', messages: [] }
        }
        const messages = decision.messages as unknown[]
        const kept = messages.filter((message) => {
          const record = recordOf(message)
          return record === undefined || !isSuppressed(ownerId, record, registry)
        })
        if (kept.length && strictSwarmLead(input?.agent, registry) && kept.some(isRealUserMessage)) {
          return { ...decision, messages: [...kept, strictNotice()] }
        }
        if (kept.length === messages.length) return decision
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
