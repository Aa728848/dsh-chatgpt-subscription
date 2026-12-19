import { describe, expect, it } from 'vitest'
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS } from '../../src/host/common/idle-watchdog.ts'
import { STREAM_IDLE_TIMEOUT_MS as CLAUDE } from '../../src/host/providers/claude/types.ts'
import { STREAM_IDLE_TIMEOUT_MS as COMMAND_CODE } from '../../src/host/providers/command-code/types.ts'
import { STREAM_IDLE_TIMEOUT_MS as GLM } from '../../src/host/providers/glm-coding-plan/types.ts'
import {
  STREAM_FIRST_OUTPUT_TIMEOUT_MS as KIMI_FIRST_OUTPUT,
  STREAM_IDLE_TIMEOUT_MS as KIMI,
  TRANSPORT_HEADERS_TIMEOUT_MS as KIMI_HEADERS,
} from '../../src/host/providers/kimi-code/types.ts'
import { STREAM_IDLE_TIMEOUT_MS as MINIMAX } from '../../src/host/providers/minimax-code/types.ts'
import { STREAM_IDLE_TIMEOUT_MS as OLLAMA } from '../../src/host/providers/ollama/types.ts'
import {
  STREAM_FIRST_OUTPUT_TIMEOUT_MS as SUB2API_FIRST_OUTPUT,
  TRANSPORT_BODY_TIMEOUT_MS as SUB2API_BODY,
  TRANSPORT_HEADERS_TIMEOUT_MS as SUB2API_HEADERS,
} from '../../src/host/providers/sub2api/types.ts'
import { STREAM_IDLE_TIMEOUT_MS as WORKBUDDY } from '../../src/host/providers/workbuddy/types.ts'
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS as CLINE_PASS } from '../../src/host/providers/cline-pass/types.ts'
import { DEFAULT_STREAM_IDLE_TIMEOUT_MS as OPENDESIGN } from '../../src/host/providers/opendesign/types.ts'

/**
 * The application idle budget must sit strictly inside the transport's 300 s
 * deadline, or a stalled stream ends as a severed connection instead of a
 * retryable timeout.
 */
const TRANSPORT_STREAM_TIMEOUT_MS = 300_000

/**
 * Routes whose silence budget is the shared one; qoder and step-code import it
 * directly and have no local value to assert.
 */
const SHARED_BUDGET_LINES: ReadonlyArray<readonly [string, number]> = [
  ['claude', CLAUDE],
  ['cline-pass', CLINE_PASS],
  ['command-code', COMMAND_CODE],
  ['glm-coding-plan', GLM],
  ['kimi-code', KIMI],
  ['minimax-code', MINIMAX],
  ['opendesign', OPENDESIGN],
  ['workbuddy', WORKBUDDY],
]

describe('every route fails a silent stream before the transport does', () => {
  it('keeps the shared idle budget strictly inside the transport stream timeout', () => {
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBeLessThan(TRANSPORT_STREAM_TIMEOUT_MS)
  })

  it('leaves enough room for the slowest first byte measured on a real session', () => {
    // A 210k-token prompt was measured at 65 s to first chunk; the header pulse adds
    // a separate streaming window.
    expect(DEFAULT_STREAM_IDLE_TIMEOUT_MS).toBeGreaterThanOrEqual(90_000)
  })

  it.each(SHARED_BUDGET_LINES)('keeps the %s budget on the shared value', (_line, value) => {
    expect(value).toBe(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
  })

  it('gives Kimi a six-minute first-chunk window inside its own transport safety net', () => {
    expect(KIMI_FIRST_OUTPUT).toBe(360_000)
    expect(KIMI_HEADERS).toBe(420_000)
    expect(KIMI_FIRST_OUTPUT).toBeGreaterThan(KIMI)
    expect(KIMI_FIRST_OUTPUT).toBeLessThan(KIMI_HEADERS)
  })

  it('gives Sub2API a six-minute first-chunk window inside its own transport safety net', () => {
    expect(SUB2API_FIRST_OUTPUT).toBe(360_000)
    expect(SUB2API_HEADERS).toBe(420_000)
    expect(SUB2API_BODY).toBe(420_000)
    expect(SUB2API_FIRST_OUTPUT).toBeGreaterThan(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
    expect(SUB2API_FIRST_OUTPUT).toBeLessThan(SUB2API_HEADERS)
    expect(SUB2API_FIRST_OUTPUT).toBeLessThan(SUB2API_BODY)
  })

  it('keeps ollama longer than the shared budget, on purpose', () => {
    // Local inference is compute-bound and may emit nothing for minutes, so Ollama
    // keeps the documented larger budget.
    expect(OLLAMA).toBeGreaterThan(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
  })
})
