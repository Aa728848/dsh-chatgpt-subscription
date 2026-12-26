import { asString, isRecord } from './json-utils.ts'
import { LlmError } from './llm-compat.ts'

/**
 * Map known Anthropic-compatible in-band failures to the status they stand for: 529 overload,
 * 429 rate limit, 5xx server failure. Unknown types stay null so the mapper's verdict is preserved.
*/
export function inBandAnthropicStatus(error: unknown): number | null {
  const type = readErrorType(error)
  if (type === null) return null
  return ANTHROPIC_IN_BAND_STATUS[type] ?? null
}

const ANTHROPIC_IN_BAND_STATUS: Readonly<Record<string, number>> = {
  overloaded_error: 529,
  rate_limit_error: 429,
  api_error: 500,
}

/**
 * Responses failures carry evidence in `type`, `code` and the free-text
 * message; read all three or miss the documented `server_error` body.
 * `audio_processing_unavailable` is an outage of the backend's own audio service.
 * Codes that reject the recording itself (`invalid_audio`, `audio_too_large`) stay
 * unlisted: sending the same audio again cannot succeed.
 * Unrecognized failures keep the mapper's verdict.
 */
export function inBandResponsesCode(error: unknown, message: string): string | null {
  const fields = isRecord(error) ? error : {}
  const rawCode = (asString(fields.code) ?? asString(fields.type) ?? '').toLowerCase()
  const text = message.toLowerCase()
  if (text.includes('rate limit') || rawCode === 'rate_limit' || rawCode === 'rate_limit_exceeded') return 'RATE_LIMIT'
  if (text.includes('overload')
    || text.includes('server error')
    || rawCode === 'server_error'
    || rawCode === 'upstream_stream_read_error'
    || rawCode === 'upstream_error' || rawCode === 'upstream' || rawCode === 'stream_error'
    || (rawCode === '' && text.trim() === 'upstream response stream was interrupted')
    || rawCode === 'service_unavailable'
    || rawCode === 'audio_processing_unavailable'
    || rawCode === 'internal_error') return 'SERVER'
  return null
}

/**
 * Call only while nothing reached the caller, so a fresh retry is safe. Only the
 * CODE changes: keep the mapper's message and attach no synthetic status because
 * the response really was a 200.
 */
export function reclassifyInBandError(
  thrown: LlmError,
  rawError: unknown,
  classify: (status: number, bodyText: string) => { code: string; retryable: boolean },
  statusFor: (error: unknown) => number | null = inBandAnthropicStatus,
): LlmError {
  const status = statusFor(rawError)
  if (status === null) return thrown
  const failure = classify(status, JSON.stringify({ error: rawError }))
  if (!failure.retryable) return thrown
  return new LlmError(thrown.message, failure.code, { cause: thrown })
}

/**
 * Responses version: the transient verdict is only a question, so classify the
 * status it stands for and use that code, matching the HTTP path.
 */
export function reclassifyInBandResponsesError(
  thrown: LlmError,
  rawError: unknown,
  message: string,
  classify: (status: number, bodyText: string) => { code: string; retryable: boolean },
): LlmError {
  const code = inBandResponsesCode(rawError, message)
  if (code === null) return thrown
  const failure = classify(code === 'RATE_LIMIT' ? 429 : 500, JSON.stringify({ error: rawError, message }))
  if (!failure.retryable) return thrown
  return new LlmError(thrown.message, failure.code, { cause: thrown })
}

function readErrorType(error: unknown): string | null {
  if (!isRecord(error)) return null
  return typeof error.type === 'string' ? error.type : null
}
