/**
 * Version bridge for the harness conversation model: 0.1.7 flattened tool
 * results into `role:'tool'` messages. Normalize once at the adapter boundary so
 * every mapper keeps the pre-0.1.7 vocabulary on every supported generation.
 */

import {
  LlmError as HarnessLlmError,
  type ContentBlock as HarnessContentBlock,
  type GenerateOptions as HarnessGenerateOptions,
  type ToolSchema as HarnessToolSchema,
} from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm/message'

export {
  type FinishReason,
  type StreamChunk,
  type TokenUsage,
} from '@deepseek-ai/dsh-llm'

export type LlmErrorOptionsCompat = ConstructorParameters<typeof HarnessLlmError>[2]

export interface LlmErrorConstructorCompat {
  new (message: string, code: string, options?: LlmErrorOptionsCompat): HarnessLlmError
  readonly prototype: HarnessLlmError
}

export type LlmError = HarnessLlmError

/**
 * 0.2.2-rc.3 把 `LlmError` 的 code 收窄为内置枚举，但运行时与插件线路仍用自定义码。
 * 保留同一运行时引用，仅在编译期放宽为 `string`，兼容全世代。
 */
export const LlmError: LlmErrorConstructorCompat =
  HarnessLlmError as unknown as LlmErrorConstructorCompat

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'dsh-chatgpt-subscription': { kind: 'dsh-chatgpt-subscription' } & ContextFormed
  }
}

export const PLUGIN_MESSAGE_SOURCE_KIND = 'dsh-chatgpt-subscription' as const

export interface ToolResultBlock {
  type: 'tool-result'
  toolCallId: string
  content: ContentBlock[]
  isError?: boolean
}

export interface ToolAdditionBlock {
  type: 'tool-addition'
  toolName: string
}

export interface ToolRemovalBlock {
  type: 'tool-removal'
  toolName: string
}

/**
 * Shared harness blocks stay harness-typed; `ToolResultBlock` supplies the one
 * spelling the mappers match on.
 */
export type ContentBlock = Exclude<HarnessContentBlock, { type: 'tool-result' }>
  | ToolResultBlock
  | ToolAdditionBlock
  | ToolRemovalBlock

/**
 * Outbound values are shared harness blocks without `tool-result`: the harness
 * has no such block to accept.
 */
export type OutboundContentBlock = Exclude<ContentBlock, ToolResultBlock | ToolAdditionBlock | ToolRemovalBlock>

export interface MessageSource {
  readonly kind: string
  readonly callId?: unknown
  readonly provider?: unknown
  readonly replayState?: unknown
  readonly complete?: unknown
  readonly reset?: unknown
  readonly sections?: readonly unknown[]
}

export interface Message {
  readonly id?: unknown
  readonly role: 'system' | 'developer' | 'user' | 'assistant'
  readonly content: ContentBlock[]
  readonly source?: MessageSource
}

type HarnessToolHistory = HarnessGenerateOptions extends { toolHistory?: infer History } ? History : unknown

export type GenerateOptions = Omit<HarnessGenerateOptions, 'messages' | 'tools' | 'purpose'> & {
  messages: Message[]
  tools?: Array<HarnessToolSchema & { deferLoading?: true }>
  toolHistory?: HarnessToolHistory
  purpose?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readBlocks(raw: unknown): ContentBlock[] {
  if (!Array.isArray(raw)) return []
  return raw.filter((block): block is ContentBlock => isRecord(block) && typeof block.type === 'string')
}

/**
 * Used where generations spell fields differently: a present but empty value must
 * not shadow a real one further down the chain.
 */
function firstNonEmptyString(...values: unknown[]): string {
  for (const value of values) {
    if (typeof value === 'string' && value !== '') return value
  }
  return ''
}

/**
 * Some generations put the call id inside the result block or in both places;
 * reading only message-level fields leaves `toolCallIdOf` nothing to find.
 */
function embeddedToolResult(content: readonly ContentBlock[]): ToolResultBlock | undefined {
  if (content.length !== 1) return undefined
  const [block] = content
  return block?.type === 'tool-result' ? block : undefined
}

/**
 * The call id ties a result to its call; an empty one makes every result an
 * orphan (WorkBuddy rejects with `11148`). Read message, source and result block,
 * and never let an empty string shadow a later real id.
 */
function toolCallIdOf(raw: Record<string, unknown>, source: Record<string, unknown> | undefined, embedded: ToolResultBlock | undefined): string {
  return firstNonEmptyString(raw.toolCallId, raw.callId, source?.callId, embedded?.toolCallId)
}

/**
 * Join trimmed non-empty system text blocks with blank lines, matching DSH
 * 0.2.3+; joining with `''` would glue prompt sections together.
 */
export function extractSystemText(
  content: unknown,
  sanitize?: (text: string) => string,
): string {
  const clean = (value: string): string => (sanitize ? sanitize(value) : value).trim()
  if (typeof content === 'string') return clean(content)
  if (!Array.isArray(content)) return ''
  const parts: string[] = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
    const text = clean(block.text)
    if (text !== '') parts.push(text)
  }
  return parts.join('\n\n')
}

/**
 * Only messages before this index belong to the initial top-level system prompt;
 * later system messages are mid-conversation updates that must stay in place for
 * prefix caching.
 */
export function leadingSystemEndIndex(
  messages: readonly Message[],
  includeLeading?: (message: Message) => boolean,
): number {
  let end = 0
  while (end < messages.length) {
    const message = messages[end]
    if (message === undefined || message.role !== 'system') break
    if (includeLeading !== undefined && !includeLeading(message)) break
    end += 1
  }
  return end
}

/** Wrap as `<system-reminder>`, matching DSH's pi-ai fallback. */
export function formatMidConversationSystemReminder(text: string): string {
  const escaped = text.replaceAll('</system-reminder>', '<\\/system-reminder>')
  return `<system-reminder>\n${escaped}\n</system-reminder>`
}

/**
 * Render tool add/remove updates as imperative text so `toolUpdate: 'in-history'`
 * routes keep top-level tool declarations and prefix caches intact.
 */
export function formatToolUpdateNotice(content: readonly ContentBlock[] | undefined): string {
  if (!Array.isArray(content) || content.length === 0) return ''
  const added: string[] = []
  const removed: string[] = []
  for (const block of content) {
    if (!isRecord(block)) continue
    const name = typeof block.toolName === 'string' ? block.toolName.trim() : ''
    if (name === '') continue
    if (block.type === 'tool-addition') added.push(name)
    else if (block.type === 'tool-removal') removed.push(name)
  }
  const quote = (names: readonly string[]): string => names.map(name => `"${name}"`).join(', ')
  const lines: string[] = []
  if (added.length > 0) {
    lines.push(added.length === 1
      ? `[The tool ${quote(added)} is now available.]`
      : `[The tools ${quote(added)} are now available.]`)
  }
  if (removed.length > 0) {
    lines.push(removed.length === 1
      ? `[${quote(removed)} is no longer available. Do not call it again: any call will fail.]`
      : `[${quote(removed)} are no longer available. Do not call them again: any call will fail.]`)
  }
  return lines.join('\n')
}

/** Preserve non-text blocks such as images; undefined when there is nothing to send. */
export function midConversationSystemToUserMessage(
  message: Message,
  sanitize?: (text: string) => string,
): Message | undefined {
  const text = extractSystemText(message.content, sanitize)
  const extras = Array.isArray(message.content)
    ? message.content.filter((block) => block.type !== 'text' && block.type !== 'tool-addition' && block.type !== 'tool-removal')
    : []
  if (text === '' && extras.length === 0) return undefined
  const content: ContentBlock[] = [
    ...(text === '' ? [] : [{ type: 'text' as const, text: formatMidConversationSystemReminder(text) }]),
    ...extras,
  ]
  return { ...message, role: 'user', content }
}

/**
 * Gateways without mid-conversation system/developer roles must still receive
 * updates in place, or prefix caches and tool availability changes are lost.
 */
export function midConversationUpdateToUserMessage(
  message: Message,
  sanitize?: (text: string) => string,
): Message | undefined {
  const toolNotice = formatToolUpdateNotice(message.content)
  const plainText = extractSystemText(message.content, sanitize)
  const combined = [toolNotice, plainText].filter(part => part !== '').join('\n\n')
  const extras = Array.isArray(message.content)
    ? message.content.filter((block) => block.type !== 'text' && block.type !== 'tool-addition' && block.type !== 'tool-removal')
    : []
  if (combined === '' && extras.length === 0) return undefined
  const content: ContentBlock[] = [
    ...(combined === '' ? [] : [{ type: 'text' as const, text: formatMidConversationSystemReminder(combined) }]),
    ...extras,
  ]
  return { ...message, role: 'user', content }
}

/**
 * Re-wrap role:'tool' as a user message with one ToolResultBlock, preserving
 * kind:'tool'. A multi-block system message is pre-joined; other shapes stay.
 */
export function normalizeMessages(messages: readonly unknown[] | undefined): Message[] {
  const normalized: Message[] = []
  for (const raw of messages ?? []) {
    if (!isRecord(raw)) continue
    let content = readBlocks(raw.content)
    if (raw.role === 'tool') {
      const source = isRecord(raw.source) ? raw.source : undefined
      const embedded = embeddedToolResult(content)
      const callId = toolCallIdOf(raw, source, embedded)
      const isError = raw.isError === true || embedded?.isError === true
      normalized.push({
        id: raw.id,
        role: 'user',
        content: [{
          type: 'tool-result',
          toolCallId: callId,
          content: embedded === undefined ? content : embedded.content,
          ...(isError ? { isError: true } : {}),
        }],
        source: { kind: 'tool', callId },
      })
      continue
    }
    const role = typeof raw.role === 'string' ? raw.role as Message['role'] : 'user'
    if (role === 'system' && content.length >= 2 && content.every((block) => block.type === 'text')) {
      const joined = extractSystemText(content)
      content = joined === '' ? [] : [{ type: 'text', text: joined }]
    }
    normalized.push({
      id: raw.id,
      role,
      content,
      ...(isRecord(raw.source) ? { source: raw.source as unknown as MessageSource } : {}),
    })
  }
  return normalized
}

/** Return the same options with normalized `Message` history. */
export function normalizeGenerateOptions(options: HarnessGenerateOptions): GenerateOptions {
  return { ...options, messages: normalizeMessages(options.messages) }
}
