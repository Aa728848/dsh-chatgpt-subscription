import { describe, expect, it } from 'vitest'
import { LlmError } from '../../src/host/common/llm-compat.ts'
import {
  inBandAnthropicStatus,
  inBandResponsesCode,
  reclassifyInBandError,
  reclassifyInBandResponsesError,
} from '../../src/host/common/stream-error.ts'

/**
 * A line's failure classifier, reduced to the helper's shape. A 429 naming a spent
 * balance is not a rate limit, so in-band failure must reach the same verdict as
 * status delivery.
 */
function classify(status: number, bodyText: string): { code: string; retryable: boolean } {
  if (status === 429 && /balance|recharge|arrears/i.test(bodyText)) {
    return { code: 'PROVIDER_ERROR', retryable: false }
  }
  if (status === 429) return { code: 'RATE_LIMIT', retryable: true }
  if (status >= 500) return { code: 'SERVER', retryable: true }
  return { code: 'PROVIDER_ERROR', retryable: false }
}

const OVERLOAD = 'Overloaded'

describe('in-band error helpers', () => {
  it('names the status each Anthropic-compatible type stands for', () => {
    expect(inBandAnthropicStatus({ type: 'overloaded_error', message: OVERLOAD })).toBe(529)
    expect(inBandAnthropicStatus({ type: 'rate_limit_error', message: 'Too many requests' })).toBe(429)
    expect(inBandAnthropicStatus({ type: 'api_error', message: 'Internal server error' })).toBe(500)
  })

  it('refuses to name a status for anything else', () => {
    // A fallback would file an unknown type, or a credential refusal, as a retryable
    // server error.
    for (const type of ['invalid_request_error', 'authentication_error', 'request_too_large', 'some_future_error']) {
      expect(inBandAnthropicStatus({ type, message: 'nope' })).toBeNull()
    }
    expect(inBandAnthropicStatus(null)).toBeNull()
    expect(inBandAnthropicStatus('overloaded_error')).toBeNull()
    expect(inBandAnthropicStatus({ message: 'no type at all' })).toBeNull()
  })

  it('reads BOTH structured fields of a Responses error', () => {
    // The retry-policy body names `type`, not `code`, and its message lacks the usual
    // prose, so both fields are read.
    const documented = {
      message: 'Upstream model provider is temporarily unavailable. Please try again in a moment.',
      type: 'server_error',
    }
    expect(inBandResponsesCode(documented, documented.message)).toBe('SERVER')
    expect(inBandResponsesCode({ code: 'server_error', message: 'x' }, 'x')).toBe('SERVER')
    expect(inBandResponsesCode({ code: 'rate_limit_exceeded', message: 'x' }, 'x')).toBe('RATE_LIMIT')
    // A bare-string envelope carries no object, so the prose is the only evidence.
    expect(inBandResponsesCode(null, 'The engine is currently overloaded.')).toBe('SERVER')
    expect(inBandResponsesCode(null, 'Rate limit exceeded for this key')).toBe('RATE_LIMIT')
    expect(inBandResponsesCode({ code: 'invalid_request' }, 'bad request')).toBeNull()
  })

  it('retries an audio service outage but not a rejected recording', () => {
    const outage = 'Audio processing is temporarily unavailable. Please try again.'
    expect(inBandResponsesCode({ code: 'audio_processing_unavailable', message: outage }, outage)).toBe('SERVER')
    for (const code of ['invalid_audio', 'invalid_audio_data', 'invalid_audio_format', 'audio_too_short', 'audio_too_large']) {
      expect(inBandResponsesCode({ code }, 'The audio input was rejected.')).toBeNull()
    }
  })

  it('reclassifies a retryable Anthropic-type failure and preserves the message', () => {
    const thrown = new LlmError('stream error (overloaded_error): Overloaded', 'PROVIDER_ERROR')
    const reclassified = reclassifyInBandError(thrown, { type: 'overloaded_error', message: OVERLOAD }, classify)
    expect(reclassified.code).toBe('SERVER')
    expect(reclassified.message).toBe(thrown.message)
    expect(reclassified.cause).toBe(thrown)
    expect((reclassified as { failure?: { status?: number } }).failure?.status).toBeUndefined()
  })

  it('keeps the mapper verdict whenever the classifier would not retry', () => {
    for (const type of ['invalid_request_error', 'authentication_error', 'some_future_error']) {
      const thrown = new LlmError('Kimi stream error', 'PROVIDER_ERROR')
      expect(reclassifyInBandError(thrown, { type, message: 'nope' }, classify)).toBe(thrown)
    }
  })

  it('asks the line classifier about a Responses verdict instead of trusting it', () => {
    // Trust the classifier, not the heuristic: a 429 with spent-balance wording is
    // not retryable, even when delivered in-band.
    const rawError = { code: 'rate_limit_exceeded', message: 'insufficient balance, please recharge your account' }
    const thrown = new LlmError('responses stream failed: insufficient balance', 'PROVIDER_ERROR')
    expect(reclassifyInBandResponsesError(thrown, rawError, rawError.message, classify)).toBe(thrown)
    const transient = { code: 'rate_limit_exceeded', message: 'Too many requests' }
    expect(reclassifyInBandResponsesError(thrown, transient, transient.message, classify).code).toBe('RATE_LIMIT')
  })
})
