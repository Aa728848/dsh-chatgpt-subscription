/**
 * Widens a composer recording into a plugin `audio` block at `agent/pre-step`,
 * the last point before FileBlocks become handle text and before the LLM call.
 * The user's file card stays in the transcript; the model receives the audio.
 */

import { isRecord } from './json-utils.ts'
import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { collectNativeAudioBlocks, messagesHaveAudioFile, type OversizedNativeAudio } from './native-audio.ts'
import type { ResolveModelModalities } from './native-video-admission.ts'
import { formatMediaBytes } from './video.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from './llm-compat.ts'

interface AdmissionContext {
  on?: (event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
}

export function oversizedAudioText(file: OversizedNativeAudio): string {
  return '[audio not attached: ' + file.name + ' is ' + formatMediaBytes(file.bytes)
    + ', and one inline recording may be at most ' + formatMediaBytes(file.maxBytes)
    + '. Ask the user for a shorter or more compressed excerpt if you need to hear it.]'
}

/**
 * `providers` lists the routes whose request builders map `audio` blocks; a route
 * there still gets a block only when its model declares audio input.
 */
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
    // Cross-realm signals fail `instanceof`; the host already narrowed this field,
    // so pass it through structurally.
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
    if (blocks.length === 0 && oversized.length === 0) return decision
    const content = [
      ...blocks.map(block => ({ type: 'audio', attachment: block.attachment })),
      ...oversized.map(file => ({ type: 'text', text: oversizedAudioText(file) })),
    ] as unknown as ContentBlock[]
    const summary = blocks.length === 0
      ? 'Audio too large to attach.'
      : blocks.length === 1
        ? `Attached audio ${blocks[0]!.name} for the next request.`
        : `Attached ${blocks.length} audio clips for the next request.`
    const notice = createUserMessage({
      content,
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
