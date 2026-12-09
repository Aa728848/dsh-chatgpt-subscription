/**
 * Splits a reasoning trace that leaked into the answer channel back out of it. A model whose
 * reasoning parser misfires sends its whole chain of thought as content, wrapped in
 * `<think:SUFFIX>` … `</think:SUFFIX>` where the suffix is a checkpoint token, not a request id.
 * Without this the user reads the trace as the answer and the replayed history carries it as text.
 *
 * Only content that OPENS with the tag is rewritten: a reply that merely mentions the tag later
 * is left alone. The bare `<think>` spelling is not handled; no model on this route uses it.
 */

const THINK_OPEN = '<think:'
const THINK_CLOSE = '</think:'
/** Longest suffix a tag may carry before it is treated as ordinary text. */
const MAX_TAG_LENGTH = 80

export interface ThinkTagState {
  decided: boolean
  on: boolean
  inTag: boolean
  pending: string
}

export interface ThinkTagSegment {
  kind: 'reasoning' | 'text'
  text: string
}

export function createThinkTagState(): ThinkTagState {
  return { decided: false, on: false, inTag: false, pending: '' }
}

/** Longest tail of `text` that could still grow into `marker`. */
function partialTail(text: string, marker: string): number {
  const max = Math.min(text.length, marker.length - 1)
  for (let length = max; length > 0; length -= 1) {
    if (marker.startsWith(text.slice(text.length - length))) return length
  }
  return 0
}

/**
 * Feed one content piece; returns the reasoning and text it resolves to, in order. `flush` ends the
 * stream: whatever is held back is resolved rather than kept.
 */
export function feedThinkTag(state: ThinkTagState, piece: string, flush = false): ThinkTagSegment[] {
  state.pending += piece
  if (!state.decided) {
    if (!flush && state.pending.length < THINK_OPEN.length && THINK_OPEN.startsWith(state.pending)) return []
    state.decided = true
    state.on = state.pending.startsWith(THINK_OPEN)
  }
  if (!state.on) {
    const text = state.pending
    state.pending = ''
    return text === '' ? [] : [{ kind: 'text', text }]
  }

  const out: ThinkTagSegment[] = []
  const emit = (text: string): void => {
    if (text === '') return
    const kind = state.inTag ? 'reasoning' : 'text'
    const last = out[out.length - 1]
    if (last !== undefined && last.kind === kind) last.text += text
    else out.push({ kind, text })
  }
  // Each pass consumes at least one tag or ends the loop, so it always terminates.
  while (state.pending !== '') {
    const marker = state.inTag ? THINK_CLOSE : THINK_OPEN
    const at = state.pending.indexOf(marker)
    if (at === -1) {
      const keep = flush ? 0 : partialTail(state.pending, marker)
      emit(state.pending.slice(0, state.pending.length - keep))
      state.pending = state.pending.slice(state.pending.length - keep)
      break
    }
    emit(state.pending.slice(0, at))
    const end = state.pending.indexOf('>', at + marker.length)
    if (end === -1 || end - at > MAX_TAG_LENGTH) {
      // An unterminated tag: wait for the rest, unless the stream ended or it
      // is too long to be a tag, in which case it is ordinary text.
      if (!flush && end === -1 && state.pending.length - at <= MAX_TAG_LENGTH) {
        state.pending = state.pending.slice(at)
        break
      }
      emit(state.pending.slice(at))
      state.pending = ''
      break
    }
    state.pending = state.pending.slice(end + 1)
    state.inTag = !state.inTag
  }
  return out
}
