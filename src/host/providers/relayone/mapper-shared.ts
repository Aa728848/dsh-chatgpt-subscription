import {
  extractSystemText,
  formatToolUpdateNotice,
  type ContentBlock,
  type GenerateOptions,
  type Message,
} from '../../common/llm-compat.ts'
import {
  MAX_TOOL_RESULT_DEPTH,
  attachmentLabel,
  imageBlockToInline,
  unavailableImageText,
  type InlineImage,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'

export function isRelayOneRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
export const relayOneString = (value: unknown): string | undefined => typeof value === 'string' ? value : undefined
export const relayOneNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
export function relayOneArgsText(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === undefined || value === null) return '{}'
  try { return JSON.stringify(value) } catch { return '{}' }
}
export function relayOneSafeJson(value: string): unknown {
  try { return JSON.parse(value) as unknown } catch { return undefined }
}
export function relayOneValidArguments(value: string): boolean {
  const parsed = relayOneSafeJson(value === '' ? '{}' : value)
  return isRelayOneRecord(parsed)
}
export function relayOneTextOf(content: unknown): string {
  return contentText(content, 0)
}

function contentText(
  content: unknown,
  depth: number,
): string {
  if (depth >= MAX_TOOL_RESULT_DEPTH) return ''
  if (typeof content === 'string') return content.replace(/\0/g, '')
  if (!Array.isArray(content)) return ''
  return content.map(block => {
    if (!isRelayOneRecord(block)) return ''
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') return block.text.replace(/\0/g, '')
    if (block.type === 'tool-result') return contentText(block.content, depth + 1)
    if (block.type === 'image') return '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']'
    return ''
  }).filter(Boolean).join('\n')
}
export function relayOneToolResult(message: Message): ContentBlock & { type: 'tool-result' } | undefined {
  return message.content.find((block): block is ContentBlock & { type: 'tool-result' } => block.type === 'tool-result')
}
export function relayOneInstructionText(message: Message): string {
  const toolNotice = formatToolUpdateNotice(message.content)
  const filtered = message.content.filter(block => block.type !== 'tool-addition' && block.type !== 'tool-removal')
  const extracted = message.role === 'system'
    ? extractSystemText(filtered, value => value.replace(/\0/g, ''))
    : ''
  const text = extracted !== '' ? extracted : relayOneTextOf(filtered).trim()
  return [toolNotice, text].filter(Boolean).join('\n\n')
}
export function relayOneLeadingInstructionEndIndex(messages: readonly Message[]): number {
  let end = 0
  while (end < messages.length && (messages[end]?.role === 'system' || messages[end]?.role === 'developer')) {
    end += 1
  }
  return end
}
export function relayOneSystemText(options: GenerateOptions): string {
  const parts = [typeof options.system === 'string' ? options.system.trim() : '']
  const leadingEnd = relayOneLeadingInstructionEndIndex(options.messages)
  for (let index = 0; index < leadingEnd; index += 1) {
    const text = relayOneInstructionText(options.messages[index]!)
    if (text !== '') parts.push(text)
  }
  return parts.filter(Boolean).join('\n\n')
}
function originModelMatches(
  message: Message,
  response: Record<string, unknown> | undefined,
  expectedModel?: string,
): boolean {
  if (expectedModel === undefined || expectedModel.trim() === '') return true
  const origin = relayOneString(response?.model)
    ?? relayOneString((message.source as { model?: unknown } | undefined)?.model)
  return origin === undefined || origin.trim().toLowerCase() === expectedModel.trim().toLowerCase()
}

export function relayOneReplayOutputItems(
  message: Message,
  expected?: { readonly provider?: string; readonly model?: string },
): Record<string, unknown>[] | null {
  if (message.source?.kind !== 'model') return null
  const replay = message.source.replayState
  if (!isRelayOneRecord(replay)) return null
  const response = isRelayOneRecord(replay.response) ? replay.response : undefined
  if (expected?.provider !== undefined && expected.provider.trim() !== '') {
    const want = expected.provider.trim()
    const sourceProvider = relayOneString((message.source as { provider?: unknown }).provider)
    const replayProvider = relayOneString(response?.provider)
    if (sourceProvider !== undefined && sourceProvider !== want) return null
    if (replayProvider !== undefined && replayProvider !== want) return null
  }
  if (!originModelMatches(message, response, expected?.model)) return null
  const items = Array.isArray(replay.outputItems) ? replay.outputItems
    : response !== undefined && Array.isArray(response.outputItems) ? response.outputItems : null
  if (items === null) return null
  return structuredClone(items.filter(isRelayOneRecord))
}
export function relayOneReplayBlocks(
  message: Message,
  expectedProvider = 'relayone',
  expectedModel?: string,
): (Record<string, unknown> | null)[] | null {
  if (message.source?.kind !== 'model' || !isRelayOneRecord(message.source.replayState)) return null
  const sourceProvider = relayOneString((message.source as { provider?: unknown }).provider)
  if (sourceProvider !== undefined && sourceProvider !== expectedProvider) return null
  const replay = message.source.replayState
  const response = isRelayOneRecord(replay.response) ? replay.response : undefined
  if (response?.provider !== expectedProvider || !Array.isArray(replay.blocks)) return null
  if (!originModelMatches(message, response, expectedModel)) return null
  return replay.blocks.map(block => isRelayOneRecord(block) ? structuredClone(block) : null)
}
function imagePart(block: Record<string, unknown>, images: ResolvedRequestImages, accepted: boolean) {
  if (!accepted) return { unavailable: '[image omitted: the selected MOSBRIDGE model does not declare image input]' }
  return imageBlockToInline(block, images) ?? { unavailable: unavailableImageText(block) }
}

/** Tool content starts one level below the message, just as in request image budgeting. */
export type RelayOneToolPart =
  | { type: 'text'; text: string }
  | { type: 'image'; image: InlineImage; text: string }

export function relayOneToolOutput(content: readonly ContentBlock[], images: ResolvedRequestImages, accepted: boolean) {
  const parts: RelayOneToolPart[] = []
  const inline: InlineImage[] = []
  const walk = (value: unknown, depth: number): void => {
    if (depth >= MAX_TOOL_RESULT_DEPTH) return
    if (typeof value === 'string') {
      const text = value.replace(/\0/g, '')
      if (text !== '') parts.push({ type: 'text', text })
      return
    }
    if (!Array.isArray(value)) return
    for (const block of value) {
      if (!isRelayOneRecord(block)) continue
      if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') {
        const text = block.text.replace(/\0/g, '')
        if (text !== '') parts.push({ type: 'text', text })
      } else if (block.type === 'tool-result') walk(block.content, depth + 1)
      else if (block.type === 'image') {
        const part = imagePart(block, images, accepted)
        if ('unavailable' in part) parts.push({ type: 'text', text: part.unavailable })
        else {
          inline.push(part)
          parts.push({ type: 'image', image: part, text: '[image: ' + (attachmentLabel(block) ?? 'attached image') + ']' })
        }
      }
    }
  }
  walk(content, 1)
  return { parts, inline, text: parts.map(part => part.text).join('\n') }
}

export function relayOneImageParts(
  content: readonly ContentBlock[],
  images: ResolvedRequestImages,
  accepted: boolean,
): Array<InlineImage | { unavailable: string }> {
  const result: Array<InlineImage | { unavailable: string }> = []
  for (const block of content) {
    if (block.type !== 'image') continue
    result.push(imagePart(block as unknown as Record<string, unknown>, images, accepted))
  }
  return result
}
export function relayOneEffort(
  options: GenerateOptions,
  configured: string | null,
  supported: readonly string[],
): string | undefined {
  const requested = typeof options.reasoningEffort === 'string' && options.reasoningEffort.trim() !== ''
    ? options.reasoningEffort.trim() : configured
  return requested !== null && requested !== undefined && supported.includes(requested) ? requested : undefined
}
