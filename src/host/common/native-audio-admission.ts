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

interface AdmissionContext {
  on?: (event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
}

const AUDIO_LABEL_RE = /<audio\b[^>]*\bid="([^"]+)"/g

function quoted(name: string): string {
  return name.replace(/["\r\n]/g, "'")
}

function audioLabelText(id: string, name: string, bytes: number): string {
  return '<audio id="' + id + '" file="' + quoted(name) + '" bytes="' + bytes + '">\n'
    + 'This recording is not sent inline. Use the audio_read tool with audio="' + id + '" and metadata_only=true first, '
    + 'then request only the time ranges you need. Do not assume you heard any part until audio_read returns it.\n</audio>'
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
    const labels: string[] = []
    for (const candidate of candidates) {
      const id = rememberAudio(candidate.attachment)
      if (labelled.has(id)) continue
      labelled.add(id)
      labels.push(audioLabelText(id, candidate.name, candidate.attachment.bytes))
    }
    if (labels.length === 0) return decision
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
