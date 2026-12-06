/**
 * Keep the three waits separate: preparation, response headers, and headers to
 * first content. A single total hides which one is slow.
 */
export type StreamTimingOutcome = 'completed' | 'error' | 'aborted'

export interface StreamTimingRecord {
  provider: string
  model: string
  attempt?: number
  /** Stream start to immediately before fetch. */
  preFetchMs: number
  /** Fetch start to response headers; null when no response arrived. */
  headersMs: number | null
  /** Headers to first content chunk; null when none arrived. */
  firstContentMs: number | null
  totalMs: number
  outcome: StreamTimingOutcome
}
