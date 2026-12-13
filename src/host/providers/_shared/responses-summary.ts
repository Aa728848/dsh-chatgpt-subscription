import { isRecord } from '../../common/json-utils.ts'

const MAX_VISIBLE_CHARS = 12_000
const TRUNCATED = '\n\n[Reasoning summary truncated to keep the DSH web UI responsive.]'

/** Gateways can send the same public summary as deltas, a completed part, an item,
 * and terminal output. Track each part separately; never read reasoning content or ciphertext. */
export class ResponsesSummary {
  private readonly items = new Map<string | number, { id?: string; parts: Map<number, string> }>()
  private remaining = MAX_VISIBLE_CHARS
  private truncated = false

  consume(event: Record<string, unknown>): string {
    if (this.truncated) return ''
    switch (event.type) {
      case 'response.reasoning_summary_text.delta':
        return this.append(event.item_id, event.output_index, event.summary_index, event.delta, true)
      case 'response.reasoning_summary_text.done':
        return this.append(event.item_id, event.output_index, event.summary_index, event.text)
      case 'response.reasoning_summary_part.done':
        return isRecord(event.part) && event.part.type === 'summary_text'
          ? this.append(event.item_id, event.output_index, event.summary_index, event.part.text) : ''
      case 'response.output_item.done':
        return this.item(event.item, event.output_index)
      case 'response.completed':
      case 'response.incomplete': {
        const output = isRecord(event.response) ? event.response.output : null
        if (!Array.isArray(output)) return ''
        let text = ''
        for (let i = 0; i < output.length && !this.truncated; i++) text += this.item(output[i], i)
        return text
      }
      default: return ''
    }
  }

  private item(item: unknown, index: unknown): string {
    if (!isRecord(item) || item.type !== 'reasoning' || !Array.isArray(item.summary)) return ''
    let text = ''
    for (let i = 0; i < item.summary.length && !this.truncated; i++) {
      const part = item.summary[i]
      if (isRecord(part) && part.type === 'summary_text') text += this.append(item.id, index, i, part.text)
    }
    return text
  }

  private append(id: unknown, index: unknown, part: unknown, value: unknown, delta = false): string {
    if (typeof value !== 'string' || value === '') return ''
    const slot = typeof index === 'number' ? index : 0
    const itemId = typeof id === 'string' && id !== '' ? id : undefined
    const position = typeof part === 'number' ? part : 0
    // Bridge missing ids by position, but never equate two different ids when the index is absent.
    const indexed = this.items.get(slot)
    const identified = itemId === undefined ? undefined : this.items.get(itemId)
    const item = identified ?? (indexed?.id && itemId && indexed.id !== itemId ? undefined : indexed)
      ?? { parts: new Map<number, string>() }
    if (itemId !== undefined) {
      item.id = itemId
      this.items.set(itemId, item)
    }
    if (typeof index === 'number' || indexed === undefined) this.items.set(slot, item)
    const previous = item.parts.get(position) ?? ''
    if (!delta && !value.startsWith(previous)) return ''
    const suffix = delta ? value : value.slice(previous.length)
    if (suffix === '') return ''
    const separator = previous === '' && this.remaining < MAX_VISIBLE_CHARS ? '\n\n' : ''
    const text = (separator + suffix.slice(0, this.remaining)).slice(0, this.remaining)
    this.truncated = separator.length + suffix.length > this.remaining
    this.remaining -= text.length
    if (!this.truncated) item.parts.set(position, previous + suffix)
    return this.truncated ? text + TRUNCATED : text
  }
}
