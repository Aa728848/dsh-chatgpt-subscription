/**
 * Drop unpaired tool_use/tool_result blocks; one gap is a non-retryable 400.
 * Messages left empty are removed, and refolding stays caller-owned because each
 * line has different role-collapse semantics.
 */

export interface ToolPairingTurn {
  role: string
  content: Array<Record<string, unknown>>
}

interface PendingCall {
  messageIndex: number
  blockIndex: number
  id: string
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * A `tool_use` must be answered by the first following user turn; otherwise it
 * is an orphan. A `tool_result` with no waiting call is also dropped. If clearing
 * leaves no history, return the input unchanged rather than send an empty list.
 */
export function cleanOrphanedToolCalls<T extends ToolPairingTurn>(
  messages: T[],
  refold: (entries: T[]) => T[],
): T[] {
  const result: T[] = []
  let pending: PendingCall[] = []

  const dropUnanswered = (answered: ReadonlySet<string>): void => {
    const byMessage = new Map<number, number[]>()
    for (const call of pending) {
      if (answered.has(call.id)) continue
      const indices = byMessage.get(call.messageIndex)
      if (indices === undefined) byMessage.set(call.messageIndex, [call.blockIndex])
      else indices.push(call.blockIndex)
    }
    for (const [messageIndex, indices] of byMessage) {
      const message = result[messageIndex]
      if (message === undefined) continue
      // Indices are relative to the original content, and a message is removed at most
      // once per pass, so earlier deletions cannot shift them.
      message.content = message.content.filter((_block, index) => !indices.includes(index))
    }
    pending = []
  }

  for (const message of messages) {
    if (message.role === 'assistant') {
      // An unanswered call from the previous assistant turn is an orphan; a new
      // assistant turn will not answer it.
      dropUnanswered(new Set())
      const messageIndex = result.length
      for (let blockIndex = 0; blockIndex < message.content.length; blockIndex += 1) {
        const block = message.content[blockIndex]
        if (block.type !== 'tool_use') continue
        const id = asString(block.id)
        if (id === undefined) continue
        pending.push({ messageIndex, blockIndex, id })
      }
      result.push({ ...message, content: [...message.content] })
      continue
    }
    // Only matching calls still waiting count; unmatched results would trigger
    // "tool call result does not follow tool call".
    const answered = new Set<string>()
    const content: Array<Record<string, unknown>> = []
    for (const block of message.content) {
      if (block.type === 'tool_result') {
        const id = asString(block.tool_use_id)
        if (id === undefined || !pending.some((call) => call.id === id)) continue
        answered.add(id)
        content.push(block)
        continue
      }
      content.push(block)
    }
    dropUnanswered(answered)
    result.push({ ...message, content })
  }
  // A trailing assistant turn's unanswered calls are orphans too.
  dropUnanswered(new Set())

  const nonEmpty = result.filter((message) => message.content.length > 0)
  // If everything was cleared, send the input unchanged: an empty message list is
  // a different failure.
  return nonEmpty.length === 0 ? messages : refold(nonEmpty)
}
