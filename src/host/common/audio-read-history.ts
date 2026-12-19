import type { ContentBlock, GenerateOptions, Message } from './llm-compat.ts'
import { isRecord } from './json-utils.ts'
import { AUDIO_READ_SUMMARY_PREFIX, AUDIO_READ_TOOL_NAME, parseAudioReadSummary } from './audio-read-tool.ts'
import { rememberAudioBlockDuration } from './audio-metadata.ts'

function readSpanSeconds(content: readonly ContentBlock[]): number | undefined {
  for (const inner of content) {
    if (inner.type !== 'text') continue
    const summary = parseAudioReadSummary(inner.text)
    const start = summary?.start_seconds
    const end = summary?.end_seconds
    if (typeof start === 'number' && typeof end === 'number' && Number.isFinite(start) && Number.isFinite(end) && end > start) {
      return end - start
    }
  }
  return undefined
}

function toolCallIdsNamed(messages: readonly Message[], name: string): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    for (const block of message.content) {
      if (isRecord(block) && block.type === 'tool-call' && block.name === name && typeof block.id === 'string') ids.add(block.id)
    }
  }
  return ids
}

/** Move audio_read results out of tool-result content into ordinary user audio content at request time. */
export function projectAudioReadHistory(options: GenerateOptions): GenerateOptions {
  const calls = toolCallIdsNamed(options.messages, AUDIO_READ_TOOL_NAME)
  let changed = false
  const messages: Message[] = []
  for (const message of options.messages) {
    const media: ContentBlock[] = []
    const callIds: string[] = []
    let messageChanged = false
    const content: ContentBlock[] = []
    for (const block of message.content) {
      const readsAudio = block.type === 'tool-result'
        && (calls.has(String(block.toolCallId)) || block.content.some(inner => inner.type === 'text' && inner.text.startsWith(AUDIO_READ_SUMMARY_PREFIX)))
      if (!readsAudio) {
        content.push(block)
        continue
      }
      const kept: ContentBlock[] = []
      const spanSeconds = readSpanSeconds(block.content)
      for (const inner of block.content) {
        if (inner.type === 'audio') {
          rememberAudioBlockDuration(inner, spanSeconds)
          media.push(inner)
        } else kept.push(inner)
      }
      if (kept.length !== block.content.length) {
        callIds.push(String(block.toolCallId))
        content.push({ ...block, content: kept })
        messageChanged = true
      } else {
        content.push(block)
      }
    }
    messages.push(messageChanged ? { ...message, content } : message)
    if (messageChanged) changed = true
    if (media.length > 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Attached is the audio returned by ' + AUDIO_READ_TOOL_NAME + ' for call ' + callIds.join(', ') + '.' },
          ...media,
        ],
      })
      changed = true
    }
  }
  return changed ? { ...options, messages } : options
}
