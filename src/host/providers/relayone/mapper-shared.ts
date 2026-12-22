import {
  extractSystemText,
  formatToolUpdateNotice,
  type ContentBlock,
  type GenerateOptions,
  type Message,
} from '../../common/llm-compat.ts'
import {
  attachmentLabel,
  imageBlockToInline,
  SUPPORTED_IMAGE_MEDIA_TYPES,
  unavailableImageText,
  type ResolvedRequestImages,
} from '../../common/request-images.ts'

const MAX_RELAYONE_TOOL_RESULT_DEPTH = 64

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
export function relayOneTextOf(content: unknown, depth = 0): string {
  if (typeof content === 'string') return content.replace(/\0/g, '')
  if (!Array.isArray(content) || depth >= MAX_RELAYONE_TOOL_RESULT_DEPTH) return ''
  return content.map(block => {
    if (!isRelayOneRecord(block)) return ''
    if ((block.type === 'text' || block.type === 'reasoning') && typeof block.text === 'string') return block.text.replace(/\0/g, '')
    if (block.type === 'tool-result') return relayOneTextOf(block.content, depth + 1)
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
export function relayOneImageParts(
  content: readonly ContentBlock[],
  images: ResolvedRequestImages,
  accepted: boolean,
): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  const result: Array<{ mediaType: string; data: string } | { unavailable: string }> = []
  for (const block of content) {
    if (block.type !== 'image') continue
    if (!accepted) {
      result.push({ unavailable: '[image omitted: the selected MOSBRIDGE model does not declare image input]' })
      continue
    }
    const inline = imageBlockToInline(block as unknown as Record<string, unknown>, images)
    result.push(inline !== undefined && SUPPORTED_IMAGE_MEDIA_TYPES.has(inline.mediaType)
      ? inline
      : { unavailable: unavailableImageText(block as unknown as Record<string, unknown>) })
  }
  return result
}

function collectRelayOneToolImageBlocks(content: unknown, out: ContentBlock[], depth: number): void {
  if (!Array.isArray(content) || depth >= MAX_RELAYONE_TOOL_RESULT_DEPTH) return
  for (const block of content) {
    if (!isRelayOneRecord(block)) continue
    if (block.type === 'image') out.push(block as unknown as ContentBlock)
    else if (block.type === 'tool-result') collectRelayOneToolImageBlocks(block.content, out, depth + 1)
  }
}

/** Images inside a tool result, including nested tool results; callers gate on model image support. */
export function relayOneToolResultImages(
  content: unknown,
  images: ResolvedRequestImages,
): Array<{ mediaType: string; data: string } | { unavailable: string }> {
  const blocks: ContentBlock[] = []
  collectRelayOneToolImageBlocks(content, blocks, 0)
  return relayOneImageParts(blocks, images, true)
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
