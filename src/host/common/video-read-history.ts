import type { ContentBlock, GenerateOptions, Message } from './llm-compat.ts'
import { isRecord } from './json-utils.ts'
import { createVideoLabelState, videoLabelText } from './video-label.ts'
import { VIDEO_READ_SUMMARY_PREFIX, VIDEO_READ_TOOL_NAME, parseVideoReadSummary } from './video-read-tool.ts'
import { rememberAudioBlockDuration } from './audio-metadata.ts'

function soundtrackSeconds(content: readonly ContentBlock[]): number | undefined {
  for (const inner of content) {
    if (inner.type !== 'text') continue
    const audio = parseVideoReadSummary(inner.text)?.audio
    if (audio != null && Number.isFinite(audio.start_seconds) && Number.isFinite(audio.end_seconds) && audio.end_seconds > audio.start_seconds) {
      return audio.end_seconds - audio.start_seconds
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

/**
 * A route that reads video through the local tool needs two wire facts: a label
 * carrying the id video_read accepts, and the tool's frames/soundtrack as ordinary
 * user content. Neither is a native video attachment, so the file never travels.
 */
export function projectVideoReadHistory(
  options: GenerateOptions,
  videoRead: boolean,
): GenerateOptions {
  const videoCalls = toolCallIdsNamed(options.messages, VIDEO_READ_TOOL_NAME)
  const hasReader = (options.tools ?? []).some(tool => tool.name === VIDEO_READ_TOOL_NAME)
  const labels = createVideoLabelState(videoRead && hasReader)
  let changed = false
  const messages: Message[] = []
  for (const message of options.messages) {
    const content: ContentBlock[] = []
    let messageChanged = false
    for (const block of message.content) {
      if (message.role === 'user' && block.type === 'video') {
        content.push({ type: 'text', text: videoLabelText(block as unknown as Record<string, unknown>, labels) })
        messageChanged = true
        changed = true
        continue
      }
      content.push(block)
    }
    if (!videoRead) {
      messages.push(messageChanged ? { ...message, content } : message)
      continue
    }
    const media: ContentBlock[] = []
    const calls: string[] = []
    const nextContent: ContentBlock[] = []
    for (const block of content) {
      const readsVideo = block.type === 'tool-result'
        && (videoCalls.has(String(block.toolCallId)) || block.content.some(inner => inner.type === 'text' && inner.text.startsWith(VIDEO_READ_SUMMARY_PREFIX)))
      if (!readsVideo) {
        nextContent.push(block)
        continue
      }
      const kept: ContentBlock[] = []
      const spanSeconds = soundtrackSeconds(block.content)
      for (const inner of block.content) {
        if (inner.type === 'image') media.push(inner)
        else if (inner.type === 'audio') {
          rememberAudioBlockDuration(inner, spanSeconds)
          media.push(inner)
        } else kept.push(inner)
      }
      if (kept.length !== block.content.length) {
        calls.push(String(block.toolCallId))
        nextContent.push({ ...block, content: kept })
        messageChanged = true
      } else {
        nextContent.push(block)
      }
    }
    messages.push(messageChanged ? { ...message, content: nextContent } : message)
    if (media.length > 0) {
      messages.push({
        role: 'user',
        content: [
          { type: 'text', text: 'Attached are the frames and audio returned by ' + VIDEO_READ_TOOL_NAME + ' for call ' + calls.join(', ') + '.' },
          ...media,
        ],
      })
      changed = true
    }
  }
  return changed ? { ...options, messages } : options
}
