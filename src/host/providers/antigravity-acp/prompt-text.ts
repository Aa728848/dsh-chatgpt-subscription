import { acpError } from './errors.ts'

export function readChunkText(update: Record<string, unknown>): string {
  const content = update.content
  if (typeof content === 'string') return content
  if (typeof content === 'object' && content !== null) {
    const text = (content as Record<string, unknown>).text
    if (typeof text === 'string') return text
  }
  return ''
}

const INVALID_ARGUMENT = 'INVALID_ARGUMENT (code 400)'
const MAX_WARNING_CHARS = 4096

function warningBody(line: string): string {
  return line.slice(line.startsWith('⚠️') ? 2 : 1).trim()
}

/**
 * agy can report a failed prompt as a final warning line followed by a successful end_turn.
 * Hold only a possible diagnostic across text chunks, never reasoning, tool output or load replay.
 * A quoted example followed by more lines is normal text, as is a different warning.
 */
export class AcpPromptText {
  private pending = ''
  private lineStart = true

  push(chunk: string): string {
    const text = this.pending + chunk
    this.pending = ''
    const marker = text.lastIndexOf('⚠')
    if (marker >= 0 && text.length - marker <= MAX_WARNING_CHARS) {
      const start = text.lastIndexOf('\n', marker) + 1
      if ((start > 0 || this.lineStart) && text.slice(start, marker).trim() === '') {
        const candidate = text.slice(marker)
        const body = warningBody(candidate)
        if (INVALID_ARGUMENT.startsWith(body) || (body.startsWith(INVALID_ARGUMENT + ':') && !body.includes('\n'))) {
          this.pending = candidate
          this.lineStart = true
          return text.slice(0, marker)
        }
      }
    }
    const newline = text.lastIndexOf('\n')
    this.lineStart = (newline >= 0 || this.lineStart) && text.slice(newline + 1).trim() === ''
    return text
  }

  get invalidArgument(): boolean {
    return warningBody(this.pending).startsWith(INVALID_ARGUMENT)
  }

  finish(stopReason?: string): string {
    const failed = stopReason === 'end_turn' && this.invalidArgument
    const text = this.pending
    this.pending = ''
    this.lineStart = true
    if (failed) {
      // Do not copy arbitrary diagnostic payloads into the failure or the conversation.
      throw acpError('ACP_INVALID_PARAMS', INVALID_ARGUMENT)
    }
    return text
  }
}
