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
const QUOTA_REACHED = 'individual quota reached'
const MAX_WARNING_CHARS = 4096

function warningBody(line: string): string {
  return line.slice(line.startsWith('⚠️') ? 2 : 1).trim()
}

function invalidArgumentCandidate(body: string): boolean {
  return INVALID_ARGUMENT.startsWith(body) || (body.startsWith(INVALID_ARGUMENT + ':') && !body.includes('\n'))
}

function invalidArgumentFailure(body: string): boolean {
  return body.startsWith(INVALID_ARGUMENT)
}

// Quota notices only match the specific refusal sentence, never generic rate-limit prose the model
// might quote at the end of an answer: ACP_UPSTREAM_BLOCKED also starts a shared cooldown.
function quotaNoticeBody(body: string): boolean {
  if (body.includes('\n')) return false
  const lower = body.toLowerCase()
  if (!lower.startsWith(QUOTA_REACHED)) return false
  const next = lower.charAt(QUOTA_REACHED.length)
  return next === '' || !/[a-z0-9]/.test(next)
}

function quotaCandidate(body: string): boolean {
  return !body.includes('\n') && (QUOTA_REACHED.startsWith(body.toLowerCase()) || quotaNoticeBody(body))
}

function quotaResetDetail(body: string): string | undefined {
  const reset = /\bResets in ([0-9][0-9a-zA-Z: ]{0,63})/i.exec(body)?.[1]?.trim()
  return reset ? `Resets in ${reset}.` : undefined
}

/**
 * agy can report a failed prompt as a final warning line followed by a successful end_turn.
 * Hold only a possible diagnostic across text chunks, never reasoning, tool output or load replay.
 * A quoted example followed by more lines is normal text, as is an unlisted warning; only listed
 * failures fail, and only on end_turn.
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
        if (invalidArgumentCandidate(body) || quotaCandidate(body)) {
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
    return invalidArgumentFailure(warningBody(this.pending))
  }

  finish(stopReason?: string): string {
    const body = warningBody(this.pending)
    const failed = stopReason === 'end_turn'
    const invalid = failed && invalidArgumentFailure(body)
    const quota = failed && quotaNoticeBody(body)
    const text = this.pending
    this.pending = ''
    this.lineStart = true
    if (invalid) {
      // Do not copy arbitrary diagnostic payloads into the failure or the conversation.
      throw acpError('ACP_INVALID_PARAMS', INVALID_ARGUMENT)
    }
    if (quota) {
      // Surface only the bounded reset hint, never arbitrary trailing notice payloads.
      throw acpError('ACP_UPSTREAM_BLOCKED', quotaResetDetail(body))
    }
    return text
  }
}
