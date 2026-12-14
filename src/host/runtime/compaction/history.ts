import { isObjectRecord as record } from '../guards/cache-guard-shared.ts'
import { checkpointData, userRequest, visibleText } from './task-evidence.ts'

const SESSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/
const ID = /^[a-f0-9-]{36}$/i
const MAX_TEXT = 512 * 1024

/** Issue a read-only pointer to an in-flight DSH transaction, not a second copy of its transcript. */
export function historyRef(session: Record<string, unknown>): string | undefined {
  if (typeof session.id !== 'string' || !SESSION.test(session.id) || typeof session.eventAt !== 'function'
    || typeof session.seq !== 'number' || !Number.isSafeInteger(session.seq) || session.seq < 1) return
  const event = session.eventAt(session.seq - 1)
  const id = event?.data?.compactionId
  if (event?.type !== 'compaction/start' || typeof id !== 'string' || !ID.test(id)) return
  return `ref://${session.id}/history/${session.seq - 1}/${id}`
}

/** A guessed log offset is never a read capability: require the matching committed checkpoint and its own handle. */
export function readCompactedText(exec: unknown, sessionId: string, refId: string): string | undefined {
  if (!record(exec) || !record(exec.agent) || !record(exec.agent.session) || !SESSION.test(sessionId)) return
  const session = exec.agent.session
  if (session.id !== sessionId || typeof session.eventAt !== 'function' || typeof session.deriveEventMessage !== 'function'
    || typeof session.seq !== 'number' || refId.length > 240 || !refId.startsWith(`ref://${sessionId}/history/`)) return
  const [, , , , seq, id] = refId.split('/')
  if (!seq || !id || !ID.test(id) || !/^\d{1,15}$/.test(seq)) return
  const start = Number(seq)
  if (start >= session.seq || !Number.isSafeInteger(start) || refId !== `ref://${sessionId}/history/${start}/${id}`) return
  const opening = session.eventAt(start)
  if (opening?.type !== 'compaction/start' || opening.data?.compactionId !== id) return
  let selected: unknown[] | undefined
  let committed = false
  for (let i = start + 1; i < Math.min(start + 256, session.seq); i++) {
    const event = session.eventAt(i)
    if (selected && event?.type === 'user/message' && event.data?.source?.compactionId === id) {
      committed = checkpointData(event.data)?.history === refId
    }
    if (event?.data?.compactionId !== id) continue
    if (event.type === 'compaction/summary') {
      const data = event.data
      const marker = data.summary?.at(-1)?.text
      if (typeof marker !== 'string' || !marker.includes(refId) || !Array.isArray(data.shadowedSeqs)) return
      selected = data.shadowedSeqs
    } else if (event.type === 'compaction/end') {
      if (!committed || !selected || event.data.error !== undefined) return
      const rows: string[] = []
      let remaining = MAX_TEXT
      let truncated = selected.length > 1024
      for (const index of selected.slice(-1024).reverse()) {
        if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || index >= start) return
        const message = session.deriveEventMessage(session.eventAt(index))
        const text = message?.role === 'user' ? userRequest(message)
          : message?.role === 'assistant' || message?.role === 'tool' ? visibleText(message, remaining + 1) : undefined
        if (!text) continue
        rows.push(`[${index} ${message.role}] ` + text.slice(0, remaining))
        remaining -= text.length
        if (remaining <= 0) { truncated = true; break }
      }
      return (truncated ? '[Bounded history excerpt]\n' : '') + rows.reverse().join('\n')
    }
  }
  return undefined
}
