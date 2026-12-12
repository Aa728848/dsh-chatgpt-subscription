/**
 * Widens a native composer audio file into a plugin `audio` block at
 * `agent/pre-step`, before FileBlocks become handle text and before the LLM call.
 * The user's file card stays in the transcript; the model receives the clip.
 */

import { isRecord } from './json-utils.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { collectNativeAudioBlocks, audioMediaTypeForFileName } from './native-audio.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from './llm-compat.ts'

interface AdmissionContext {
  on?: (event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
}

/** Only routes that really declare audio get a block. */
export type ResolveModelModalities = (
  provider: string,
  model: string,
  signal?: AbortSignal,
) => Promise<{ readonly inputModalities?: readonly string[] }>

/** Provider id to the largest native file that route reads. */
export type NativeAudioLimits = Readonly<Record<string, number>>

function messageHasAudioFile(messages: readonly unknown[], maxBytes: number): boolean {
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'file' || !isRecord(block.attachment)) continue
      const name = block.attachment.name
      const bytes = block.attachment.bytes
      if (typeof name !== 'string' || typeof bytes !== 'number' || bytes < 0 || bytes > maxBytes) continue
      if (audioMediaTypeForFileName(name) !== undefined) return true
    }
  }
  return false
}

export function installNativeAudioAdmission(
  ctx: unknown,
  limits: NativeAudioLimits,
  resolveModelInfo: ResolveModelModalities,
): void {
  const host = ctx as AdmissionContext
  if (typeof host.on !== 'function') return
  host.on('agent/pre-step', async (payload, next) => {
    if (!isRecord(payload) || !isRecord(payload.modelSelection)) return next()
    const provider = payload.modelSelection.provider
    const model = payload.modelSelection.model
    if (typeof provider !== 'string' || typeof model !== 'string') return next()
    const maxBytes = limits[provider]
    if (maxBytes === undefined) return next()
    if (!Array.isArray(payload.messages) || !messageHasAudioFile(payload.messages, maxBytes)) return next()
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
    const blocks = collectNativeAudioBlocks(decision.messages, maxBytes)
    if (blocks.length === 0) return decision
    const summary = blocks.length === 1
      ? `Attached audio ${blocks[0]!.name} for the next request.`
      : `Attached ${blocks.length} audio files for the next request.`
    const notice = createUserMessage({
      content: blocks.map(block => ({ type: 'audio', attachment: block.attachment })) as unknown as ContentBlock[],
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
