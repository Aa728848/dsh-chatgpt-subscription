import type { ContentBlock, GenerateOptions, Message } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'
import { createVideoLabelState, videoLabelText } from '../../common/video-label.ts'
import { VIDEO_READ_SUMMARY_PREFIX, VIDEO_READ_TOOL_NAME } from '../../common/video-read-tool.ts'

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
export function projectSub2ApiVideoHistory(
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
      for (const inner of block.content) {
        if (inner.type === 'image' || inner.type === 'audio') media.push(inner)
        else kept.push(inner)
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

/** Native user audio is only accepted on the Responses protocol for this line. */
export function hasSub2ApiUserAudio(options: GenerateOptions): boolean {
  return options.messages.some(message => message.role === 'user'
    && message.content.some(block => block.type === 'audio'))
}

/** Keep image frames visible while stating that a non-Responses protocol drops sound. */
export function omitSub2ApiAudio(options: GenerateOptions): GenerateOptions {
  let changed = false
  const omit = (blocks: readonly ContentBlock[]): ContentBlock[] => blocks.map(block => {
    if (block.type === 'audio') {
      changed = true
      return { type: 'text', text: '[audio omitted: this Sub2API protocol does not carry audio input; video frames remain visible]' }
    }
    if (block.type === 'tool-result' && block.content.some(inner => inner.type === 'audio')) {
      return { ...block, content: omit(block.content) }
    }
    return block
  })
  const messages = options.messages.map(message => {
    const content = omit(message.content)
    return content.every((block, index) => block === message.content[index]) ? message : { ...message, content }
  })
  return changed ? { ...options, messages } : options
}