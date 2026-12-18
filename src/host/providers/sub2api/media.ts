import type { ContentBlock, GenerateOptions } from '../../common/llm-compat.ts'

export { projectVideoReadHistory as projectSub2ApiVideoHistory } from '../../common/video-read-history.ts'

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
