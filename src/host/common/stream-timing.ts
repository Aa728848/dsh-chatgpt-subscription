/**
 * Optional stream timing record for diagnosing a slow first token.
 *
 * The three waits are kept separate on purpose: credential/body preparation,
 * response headers (network + upstream prefill), and the gap from headers to the
 * first content chunk (queue heartbeat / silent prefill). A single total hides
 * which of them is responsible.
 */
export type StreamTimingOutcome = 'completed' | 'error' | 'aborted'

export interface StreamTimingRecord {
  provider: string
  model: string
  /** Which network attempt this record describes; qoder may retry before content. */
  attempt?: number
  /** Stream start → immediately before the fetch call. */
  preFetchMs: number
  /** Fetch start → response headers. Null when no response arrived. */
  headersMs: number | null
  /** Response headers → first content chunk. Null when the stream produced none. */
  firstContentMs: number | null
  /** Stream start → the record was written. */
  totalMs: number
  outcome: StreamTimingOutcome
}
