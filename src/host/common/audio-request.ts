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

function audioRefOf(block: Record<string, unknown>): AudioAttachmentRef | undefined {
  const attachment = block.attachment
  if (!isRecord(attachment) || typeof attachment.attachmentId !== 'string') return undefined
  return attachment as unknown as AudioAttachmentRef
}

/** Audio rides user messages only; any other role never reaches the wire. */
export function requestHasAudio(options: GenerateOptions): boolean {
  return options.messages.some((message) => message.role === 'user' && Array.isArray(message.content)
    && message.content.some((block) => isRecord(block) && block.type === 'audio'))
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
  for (const message of options.messages) {
    if (message.role !== 'user' || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'audio') continue
      const ref = audioRefOf(block)
      if (ref !== undefined) refs.set(ref.attachmentId, ref)
    }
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
