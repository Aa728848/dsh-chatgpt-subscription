/**
 * Widens a native composer video into a plugin `video` block at `agent/pre-step`,
 * the last point before FileBlocks become handle text and before the LLM call.
 * The user's file card stays in the transcript; the model receives the clip.
 */

import { createUserMessage } from '@deepseek-ai/dsh-llm/message'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { collectNativeVideoBlocks, videoMediaTypeForFileName } from './native-video.ts'
import { PLUGIN_MESSAGE_SOURCE_KIND } from './llm-compat.ts'

interface AdmissionContext {
  on?: (event: string, listener: (payload: unknown, next: () => Promise<unknown>) => Promise<unknown>) => unknown
}

/** Only routes that really declare video get a block. */
export type ResolveModelModalities = (
  provider: string,
  model: string,
  signal?: AbortSignal,
) => Promise<{ readonly inputModalities?: readonly string[] }>

/** Provider id to the largest native file that route reads. */
export type NativeVideoLimits = Readonly<Record<string, number>>

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function messageHasVideoFile(messages: readonly unknown[], maxBytes: number): boolean {
  for (const message of messages) {
    if (!isRecord(message) || !Array.isArray(message.content)) continue
    for (const block of message.content) {
      if (!isRecord(block) || block.type !== 'file' || !isRecord(block.attachment)) continue
      const name = block.attachment.name
      const bytes = block.attachment.bytes
      if (typeof name !== 'string' || typeof bytes !== 'number' || bytes < 0 || bytes > maxBytes) continue
      if (videoMediaTypeForFileName(name) !== undefined) return true
    }
  }
  return false
}

export function installNativeVideoAdmission(
  ctx: unknown,
  limits: NativeVideoLimits,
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
    if (!Array.isArray(payload.messages) || !messageHasVideoFile(payload.messages, maxBytes)) return next()
    // Cross-realm signals fail `instanceof`; the host already narrowed this field,
    // so pass it through structurally.
    const signal = isRecord(payload.signal) && typeof payload.signal.aborted === 'boolean'
      ? payload.signal as unknown as AbortSignal
      : undefined
    let accepted = false
    try {
      const info = await resolveModelInfo(provider, model, signal)
      accepted = info.inputModalities?.includes('video') === true
    } catch {
      return next()
    }
    if (!accepted) return next()

    const decision = await next()
    if (!isRecord(decision) || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
    const blocks = collectNativeVideoBlocks(decision.messages, maxBytes)
    if (blocks.length === 0) return decision
    const summary = blocks.length === 1
      ? `Attached video ${blocks[0]!.name} for the next request.`
      : `Attached ${blocks.length} videos for the next request.`
    const notice = createUserMessage({
      content: blocks.map(block => ({ type: 'video', attachment: block.attachment })) as unknown as ContentBlock[],
      source: { kind: PLUGIN_MESSAGE_SOURCE_KIND, form: 'notice', summary },
    })
    return { ...decision, messages: [...decision.messages, notice] }
  })
}
