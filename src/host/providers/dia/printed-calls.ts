/** Recover tool calls that Dia models print as invoke XML instead of the requested JSON bridge tag. */
import type { StreamChunk } from '../../common/llm-compat.ts'

const INVOKE_OPEN = /<\s*invoke\b([^<>]*)>/i
const INVOKE_CLOSE = /<\s*\/\s*invoke\s*>/i
const PARAMETER = /<\s*parameter\b([^<>]*)>([\s\S]*?)<\s*\/\s*parameter\s*>/gi
const NAME_ATTR = /\bname\s*=\s*(?:"([^"]+)"|'([^']+)')/i
const WRAPPER = /<\s*\/??\s*(?:tool_calls|function_calls|calls|tool_call)\s*>/gi
const MAX_CALLS = 32

function trailingPotentialTag(text: string): number {
  const at = text.lastIndexOf('<')
  if (at < 0) return text.length
  const tail = text.slice(at).toLowerCase()
  return ['<invoke', '<tool_calls', '<function_calls', '<calls', '<tool_call'].some(tag => tag.startsWith(tail) || tail.startsWith(tag)) ? at : text.length
}

function parseInvoke(region: string, aliases: Record<string, string>): { name: string; input: Record<string, string> } | null {
  const open = INVOKE_OPEN.exec(region)
  if (open === null) return null
  const attr = NAME_ATTR.exec(open[1] ?? '')
  const rawName = (attr?.[1] ?? attr?.[2] ?? '').trim()
  const name = aliases[rawName] ?? rawName
  if (name === '') return null
  const close = region.search(INVOKE_CLOSE)
  const body = region.slice((open.index ?? 0) + open[0].length, close < 0 ? undefined : close)
  const input: Record<string, string> = Object.create(null) as Record<string, string>
  PARAMETER.lastIndex = 0
  let count = 0
  for (let match = PARAMETER.exec(body); match !== null; match = PARAMETER.exec(body)) {
    const param = NAME_ATTR.exec(match[1] ?? '')
    const key = (param?.[1] ?? param?.[2] ?? '').trim()
    if (key === '') continue
    input[key] = (match[2] ?? '').trim()
    count += 1
  }
  return count === 0 ? null : { name, input }
}

export interface DiaPrintedCallNormalizer { push(text: string): string; finish(): string; readonly recovered: number }

/** Rewrite complete printed invoke blocks into the existing JSON bridge syntax, hiding duplicates. */
export function createDiaPrintedCallNormalizer(aliases: Record<string, string> = {}): DiaPrintedCallNormalizer {
  let pending = ''
  let recovered = 0
  const seen = new Set<string>()
  const transform = (text: string, final: boolean): string => {
    pending += text
    let output = ''
    for (;;) {
      const open = INVOKE_OPEN.exec(pending)
      if (open === null) {
        const cut = trailingPotentialTag(pending)
        output += pending.slice(0, cut).replace(WRAPPER, '')
        pending = final ? '' : pending.slice(cut)
        break
      }
      if ((open.index ?? 0) > 0) {
        output += pending.slice(0, open.index).replace(WRAPPER, '')
        pending = pending.slice(open.index)
        continue
      }
      const close = INVOKE_CLOSE.exec(pending)
      if (close === null) {
        if (final) pending = ''
        break
      }
      const region = pending.slice(0, (close.index ?? 0) + close[0].length)
      pending = pending.slice(region.length)
      const call = parseInvoke(region, aliases)
      if (call === null || recovered >= MAX_CALLS) continue
      const key = JSON.stringify([call.name, call.input])
      if (seen.has(key)) continue
      seen.add(key); recovered += 1
      output += '<client_tool_call>' + JSON.stringify(call) + '</client_tool_call>'
    }
    return output
  }
  return {
    push(text) { return transform(text, false) },
    finish() { return transform('', true) },
    get recovered() { return recovered },
  }
}

/** Display-only removal for reasoning deltas. Signed replay keeps the original thinking text. */
export function createDiaReasoningSanitizer(): { push(text: string): string; finish(): string } {
  let pending = ''
  const transform = (text: string, final: boolean): string => {
    pending += text
    let output = ''
    for (;;) {
      const open = INVOKE_OPEN.exec(pending)
      if (open === null) {
        const cut = trailingPotentialTag(pending)
        output += pending.slice(0, cut).replace(WRAPPER, '')
        pending = final ? '' : pending.slice(cut)
        break
      }
      if ((open.index ?? 0) > 0) {
        output += pending.slice(0, open.index).replace(WRAPPER, '')
        pending = pending.slice(open.index)
        continue
      }
      const close = INVOKE_CLOSE.exec(pending)
      if (close === null) {
        if (final) pending = ''
        break
      }
      pending = pending.slice((close.index ?? 0) + close[0].length)
    }
    return output
  }
  return { push: text => transform(text, false), finish: () => transform('', true) }
}

interface ReasoningDisplay { sanitizer: ReturnType<typeof createDiaReasoningSanitizer>; visible: string }

/** Keep raw printed markup out of live reasoning chunks and their closing display block. */
export class DiaReasoningDisplayFilter {
  private readonly blocks = new Map<number, ReasoningDisplay>()
  filter(chunks: readonly StreamChunk[]): StreamChunk[] {
    const out: StreamChunk[] = []
    for (const chunk of chunks) {
      if (chunk.type === 'reasoning-delta') {
        let state = this.blocks.get(chunk.index)
        if (state === undefined) { state = { sanitizer: createDiaReasoningSanitizer(), visible: '' }; this.blocks.set(chunk.index, state) }
        const text = state.sanitizer.push(chunk.text)
        state.visible += text
        if (text !== '') out.push({ ...chunk, text })
        continue
      }
      if (chunk.type === 'block-end' && chunk.block.type === 'reasoning') {
        let state = this.blocks.get(chunk.index)
        if (state === undefined) { state = { sanitizer: createDiaReasoningSanitizer(), visible: '' }; this.blocks.set(chunk.index, state) }
        state.visible += state.sanitizer.finish()
        out.push({ ...chunk, block: { ...chunk.block, text: state.visible } })
        this.blocks.delete(chunk.index)
        continue
      }
      out.push(chunk)
    }
    return out
  }
}
