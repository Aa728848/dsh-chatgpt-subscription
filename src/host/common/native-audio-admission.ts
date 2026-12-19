/**
 * Keeps user audio out of the request until the model asks for a range through
 * `audio_read`. The label carries the id the tool resolves back to the stored
 * attachment; the recording itself is never inlined here.
 */

import { isRecord } from './json-utils.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { messagesHaveAudioFile, collectNativeAudioBlocks } from './native-audio.ts'
import type { ResolveModelModalities } from './native-video-admission.ts'
import { rememberAudio } from './audio-ids.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from './llm-compat.ts'
import type { AudioAttachmentRef } from './audio.ts'
import { prefetchAudioMetadata, type AudioMetadata, type AudioReadStore } from './audio-read.ts'
import { rememberAudioMetadata } from './audio-metadata.ts'

interface AdmissionContext {
  on?: (event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
}

export interface NativeAudioAdmissionDependencies {
  readonly files?: AudioReadStore
  readonly probe?: (ref: AudioAttachmentRef, signal?: AbortSignal) => Promise<AudioMetadata | undefined>
}

const AUDIO_LABEL_RE = /<audio\b[^>]*\bid="([^"]+)"/g

function quoted(name: string): string {
  return name.replace(/["\r\n]/g, "'")
}

function audioLabelText(id: string, name: string, bytes: number, metadata?: AudioMetadata): string {
  const known = metadata === undefined ? '' : ' duration_seconds="' + metadata.duration_seconds + '"'
  const guidance = metadata === undefined
    ? 'Call audio_read with audio="' + id + '" and metadata_only=true first to learn its duration, '
    : 'The duration is already known; call audio_read with audio="' + id + '" and start_seconds/end_seconds, '
  return '<audio id="' + id + '" file="' + quoted(name) + '" bytes="' + bytes + known + '">\n'
    + 'This recording is not sent inline. ' + guidance
    + 'requesting only the time ranges you need (default 30 s, max 20 minutes per call). '
    + 'Use metadata_only=true when you need codec or sample-rate details; do not assume you heard any part until audio_read returns it.\n</audio>'
}

function existingLabelIds(messages: readonly unknown[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'text' || typeof block.text !== 'string') continue
      for (const match of block.text.matchAll(AUDIO_LABEL_RE)) {
        if (typeof match[1] === 'string') ids.add(match[1])
      }
    }
  }
  return ids
}

export function installNativeAudioAdmission(
  ctx: unknown,
  providers: readonly string[],
  resolveModelInfo: ResolveModelModalities,
  dependencies: NativeAudioAdmissionDependencies = {},
): void {
  const host = ctx as AdmissionContext
  if (typeof host.on !== 'function') return
  const routes = new Set(providers)
  host.on('agent/pre-step', async (payload, next) => {
    if (!isRecord(payload) || !isRecord(payload.modelSelection)) return next()
    const provider = payload.modelSelection.provider
    const model = payload.modelSelection.model
    if (typeof provider !== 'string' || typeof model !== 'string' || !routes.has(provider)) return next()
    if (!Array.isArray(payload.messages) || !messagesHaveAudioFile(payload.messages)) return next()
    const signal = isRecord(payload.signal) && typeof payload.signal.aborted === 'boolean'
      ? payload.signal as unknown as AbortSignal
      : undefined
    let accepted = false
    try {
      const info = await resolveModelInfo(provider, model, signal)
      accepted = info.inputModalities?.includes('audio') === true
    } catch {
      return next()
    }
    if (!accepted) return next()

    const decision = await next()
    if (!isRecord(decision) || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    const { blocks, oversized } = collectNativeAudioBlocks(decision.messages)
    const candidates = [...blocks, ...oversized.map(item => ({ name: item.name, attachment: item.attachment }))]
    if (candidates.length === 0) return decision
    const labelled = existingLabelIds(decision.messages)
    const pending: Array<{ id: string; name: string; attachment: AudioAttachmentRef }> = []
    for (const candidate of candidates) {
      const id = rememberAudio(candidate.attachment)
      if (labelled.has(id)) continue
      labelled.add(id)
      pending.push({ id, name: candidate.name, attachment: candidate.attachment })
    }
    if (pending.length === 0) return decision
    const metadata = await Promise.all(pending.map(async (item) => {
      try {
        if (dependencies.probe !== undefined) {
          const value = await dependencies.probe(item.attachment, signal)
          if (value !== undefined) rememberAudioMetadata(item.attachment.attachmentId, value)
          return value
        }
        if (dependencies.files !== undefined) return await prefetchAudioMetadata(item.attachment, dependencies.files, signal)
        return undefined
      } catch {
        return undefined
      }
    }))
    const labels = pending.map((item, index) => audioLabelText(item.id, item.name, item.attachment.bytes, metadata[index]))
    const content = [{ type: 'text', text: labels.join('\n') }] as unknown as ContentBlock[]
    const summary = labels.length === 1
      ? 'Audio is available through audio_read.'
      : labels.length + ' audio files are available through audio_read.'
    const notice = createUserMessage({
      content,
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
