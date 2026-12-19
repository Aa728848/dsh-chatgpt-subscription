/**
 * Request-side audio for Responses wires: read each recording once per request
 * and render it the way the official Codex client does, as an opening label, the
 * inline `input_audio` part and a closing label.
 */

import { isRecord } from './json-utils.ts'
import type { GenerateOptions } from './llm-compat.ts'
import { audioBlockLabel, audioDataUrlPrefix, isAudioMediaType, type AudioAttachmentRef } from './audio.ts'
import { readNativeAudioFile, type NativeFileStore } from './native-audio.ts'

export type ResolvedRequestAudio =
  | { readonly kind: 'inline'; readonly url: string }
  | { readonly kind: 'unavailable' }

export type ResolvedRequestAudios = ReadonlyMap<string, ResolvedRequestAudio>

export const NO_RESOLVED_AUDIO: ResolvedRequestAudios = new Map()

const OMITTED_AUDIO_TEXT = '[audio omitted to keep the request within its size budget; older recordings are omitted first. '
  + 'If this recording is still needed, attach a shorter excerpt or ask the user to describe it.]'

const MAX_TOOL_RESULT_DEPTH = 64

export interface RequestAudioBudgetOptions {
  /** Whether this wire actually sends recordings nested inside tool results. */
  readonly includeToolResultAudio?: boolean
}

/** Serialized data-URL size of an attachment that the audio wire can resolve. */
function requestAudioBytes(block: Record<string, unknown>): number | undefined {
  const ref = audioRefOf(block)
  if (ref === undefined || !Number.isFinite(ref.bytes) || ref.bytes <= 0) return undefined
  return audioDataUrlPrefix(ref.mediaType).length + Math.ceil(ref.bytes / 3) * 4
}

function collectRequestAudioBytes(content: unknown, lengths: number[], includeToolResultAudio: boolean, depth = 0): void {
  if (!Array.isArray(content) || depth >= MAX_TOOL_RESULT_DEPTH) return
  for (const block of content) {
    if (!isRecord(block)) continue
    if (block.type === 'audio') {
      const bytes = requestAudioBytes(block)
      if (bytes !== undefined) lengths.push(bytes)
      continue
    }
    if (includeToolResultAudio && block.type === 'tool-result') {
      collectRequestAudioBytes(block.content, lengths, includeToolResultAudio, depth + 1)
    }
  }
}

/** Serialized audio payload lengths per occurrence, in request order. */
export function requestAudioPayloadLengths(
  options: GenerateOptions,
  budget: RequestAudioBudgetOptions = {},
): number[] {
  const lengths: number[] = []
  const includeToolResultAudio = budget.includeToolResultAudio !== false
  for (const message of options.messages) {
    if (message.role !== 'user') continue
    collectRequestAudioBytes(message.content, lengths, includeToolResultAudio)
  }
  return lengths
}

/**
 * Drop the oldest audio occurrences above the whole-request budget, replacing
 * them with stated omissions; durable history stays unchanged.
 */
export function offloadOldestRequestAudio(
  options: GenerateOptions,
  maxBytes: number,
  budget: RequestAudioBudgetOptions = {},
): GenerateOptions {
  const lengths = requestAudioPayloadLengths(options, budget)
  const excess = lengths.reduce((sum, bytes) => sum + bytes, 0) - maxBytes
  if (excess <= 0) return options

  let omitted = 0
  let freed = 0
  for (const bytes of lengths) {
    if (freed >= excess) break
    freed += bytes
    omitted += 1
  }

  const includeToolResultAudio = budget.includeToolResultAudio !== false
  const remaining = { count: omitted }
  const replaceIn = (content: unknown, depth = 0): { content: unknown; replaced: boolean } => {
    if (!Array.isArray(content) || remaining.count === 0 || depth >= MAX_TOOL_RESULT_DEPTH) {
      return { content, replaced: false }
    }
    let replaced = false
    const next = content.map((block) => {
      if (remaining.count === 0 || !isRecord(block)) return block
      if (block.type === 'audio' && requestAudioBytes(block) !== undefined) {
        remaining.count -= 1
        replaced = true
        return { type: 'text', text: OMITTED_AUDIO_TEXT }
      }
      if (includeToolResultAudio && block.type === 'tool-result' && Array.isArray(block.content)) {
        const inner = replaceIn(block.content, depth + 1)
        if (inner.replaced) {
          replaced = true
          return { ...block, content: inner.content }
        }
      }
      return block
    })
    return { content: next, replaced }
  }

  let changed = false
  const messages = options.messages.map((message) => {
    if (remaining.count === 0 || message.role !== 'user' || !Array.isArray(message.content)) return message
    const mapped = replaceIn(message.content)
    if (!mapped.replaced) return message
    changed = true
    return { ...message, content: mapped.content } as typeof message
  })
  return changed ? { ...options, messages } : options
}

function audioRefOf(block: Record<string, unknown>): AudioAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string') return undefined
  return attachment as unknown as AudioAttachmentRef
}

/**
 * Audio rides user messages and tool results (a video read's soundtrack); in
 * any other place it never reaches the wire.
 */
function audioBlocksOf(options: GenerateOptions): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = []
  for (const message of options.messages) {
    if (!Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block)) continue
      if (block.type === 'audio' && message.role === 'user') blocks.push(block)
      if (block.type === 'tool-result' && Array.isArray(block.content)) {
        for (const inner of block.content) if (isRecord(inner) && inner.type === 'audio') blocks.push(inner)
      }
    }
  }
  return blocks
}

export function requestHasAudio(options: GenerateOptions): boolean {
  return audioBlocksOf(options).length > 0
}

/**
 * Bytes stay in DSH's attachment store until here. An unreadable recording
 * becomes `unavailable`, which the wire states, rather than vanishing.
 */
export async function resolveRequestAudio(
  options: GenerateOptions,
  files: Partial<NativeFileStore> | undefined,
  signal?: AbortSignal,
): Promise<ResolvedRequestAudios> {
  const refs = new Map<string, AudioAttachmentRef>()
  for (const block of audioBlocksOf(options)) {
    const ref = audioRefOf(block)
    if (ref !== undefined) refs.set(ref.attachmentId, ref)
  }
  if (refs.size === 0) return NO_RESOLVED_AUDIO
  const reader = files?.readFileStream
  const resolved = new Map<string, ResolvedRequestAudio>()
  await Promise.all([...refs].map(async ([attachmentId, ref]) => {
    if (reader === undefined || !isAudioMediaType(ref.mediaType)) {
      resolved.set(attachmentId, { kind: 'unavailable' })
      return
    }
    try {
      const read = await readNativeAudioFile({ readFileStream: reader.bind(files) }, ref, signal)
      resolved.set(attachmentId, {
        kind: 'inline',
        url: audioDataUrlPrefix(read.mediaType) + Buffer.from(read.data).toString('base64'),
      })
    } catch (error) {
      // Cancellation is not a read failure: a placeholder would answer a turn the
      // caller deliberately stopped.
      if (signal?.aborted === true || (isRecord(error) && error.name === 'AbortError')) throw error
      resolved.set(attachmentId, { kind: 'unavailable' })
    }
  }))
  return resolved
}

export interface AudioWireState {
  readonly accepted: boolean
  readonly resolved: ResolvedRequestAudios
  /** Labels count the recordings actually attached, in request order. */
  attached: number
}

export function createAudioWireState(accepted: boolean, resolved: ResolvedRequestAudios = NO_RESOLVED_AUDIO): AudioWireState {
  return { accepted, resolved, attached: 0 }
}

function quoted(name: string): string {
  return name.replace(/["\r\n]/g, "'")
}

/** The resolved data URL for one block, or undefined when it cannot be sent. */
export function resolvedAudioUrl(block: Record<string, unknown>, state: AudioWireState): string | undefined {
  if (!state.accepted) return undefined
  const ref = audioRefOf(block)
  const resolved = ref === undefined ? undefined : state.resolved.get(ref.attachmentId)
  return resolved?.kind === 'inline' ? resolved.url : undefined
}

/**
 * Wire parts for a tool result's audio, which the official client frames with the
 * plain `<audio>` tags it uses for non-file audio.
 */
export function toolResultAudioParts(content: readonly unknown[], state: AudioWireState): Array<Record<string, unknown>> {
  const parts: Array<Record<string, unknown>> = []
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'audio') continue
    const url = resolvedAudioUrl(block, state)
    if (url === undefined) {
      const name = audioBlockLabel(block as { attachment?: { name?: string; attachmentId?: string } })
      parts.push({ type: 'input_text', text: state.accepted
        ? '[audio unavailable: ' + name + ' could not be read]'
        : '[audio omitted: ' + name + ' - the selected model does not accept audio input]' })
      continue
    }
    parts.push({ type: 'input_text', text: '<audio>' }, { type: 'input_audio', audio_url: url }, { type: 'input_text', text: '</audio>' })
  }
  return parts
}

/** Wire parts for one `audio` block of a user message. */
export function audioInputParts(block: Record<string, unknown>, state: AudioWireState): Array<Record<string, unknown>> {
  const name = audioBlockLabel(block as { attachment?: { name?: string; attachmentId?: string } })
  if (!state.accepted) {
    return [{ type: 'input_text', text: '[audio omitted: ' + name + ' - the selected model does not accept audio input]' }]
  }
  const ref = audioRefOf(block)
  const resolved = ref === undefined ? undefined : state.resolved.get(ref.attachmentId)
  if (resolved?.kind !== 'inline') {
    return [{ type: 'input_text', text: '[audio unavailable: ' + name + ' could not be read]' }]
  }
  state.attached += 1
  return [
    { type: 'input_text', text: '<audio name=[Audio #' + state.attached + '] path="' + quoted(name) + '">' },
    { type: 'input_audio', audio_url: resolved.url },
    { type: 'input_text', text: '</audio>' },
  ]
}
