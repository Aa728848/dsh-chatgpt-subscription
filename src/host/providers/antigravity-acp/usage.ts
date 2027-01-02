/**
 * Normalize ACP's cumulative output counters into per-step usage. A larger sample contributes only
 * its increment; a smaller sample starts a new baseline; a null cursor can only establish that
 * baseline and must not report usage.
 */
import type { TokenUsage } from '@deepseek-ai/dsh-llm'

/** One raw `session/prompt` usage object, before it is attached to a DSH step. */
export interface AcpUsageSample {
  readonly inputTokens: number
  readonly outputTokens: number
  readonly thoughtTokens?: number
  readonly totalTokens?: number
  readonly cachedReadTokens?: number
  readonly cachedWriteTokens?: number
}

/** The last cumulative output counters seen on one ACP session. */
export interface AcpUsageCursor {
  readonly outputTokens: number
  readonly thoughtTokens: number
}

/** The increment for this step, plus the cursor to keep for the next one. */
export interface NormalizedAcpUsage {
  readonly usage?: TokenUsage
  readonly cursor: AcpUsageCursor
}

function count(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
}

/**
 * Read the fields ACP actually returned, preserving every absent value as absent. `cachedReadTokens`
 * and `cachedWriteTokens` stay on this sample for the status card and are not copied into
 * {@link TokenUsage} here: ACP may report them cumulatively. The adapter can attach a verified
 * single-request cache-read split from the CLI transcript when settling a turn.
 */
export function readAcpUsage(raw: Record<string, unknown>): AcpUsageSample | undefined {
  const inputTokens = count(raw.inputTokens)
  const outputTokens = count(raw.outputTokens)
  if (inputTokens === undefined || outputTokens === undefined) return undefined
  const thoughtTokens = count(raw.thoughtTokens)
  const totalTokens = count(raw.totalTokens)
  const cachedReadTokens = count(raw.cachedReadTokens)
  const cachedWriteTokens = count(raw.cachedWriteTokens)
  return {
    inputTokens,
    outputTokens,
    ...(thoughtTokens === undefined ? {} : { thoughtTokens }),
    ...(totalTokens === undefined ? {} : { totalTokens }),
    ...(cachedReadTokens === undefined ? {} : { cachedReadTokens }),
    ...(cachedWriteTokens === undefined ? {} : { cachedWriteTokens }),
  }
}

/**
 * Turn one cumulative ACP sample into this step's usage. Only output-shaped counters are normalized.
 * `inputTokens` is copied as returned; the adapter replaces it, and adds cache reads, with the
 * verified single-request transcript split when one is available, because `session/prompt` may sum
 * uncached input across internal steps. `totalTokens` is omitted because its scope cannot be
 * reconciled with the normalized output; DSH reconstructs what it needs from the buckets.
 */
export function normalizeAcpUsage(
  sample: AcpUsageSample,
  cursor: AcpUsageCursor | null,
): NormalizedAcpUsage {
  const thoughtTokens = sample.thoughtTokens ?? cursor?.thoughtTokens ?? 0
  const current: AcpUsageCursor = { outputTokens: sample.outputTokens, thoughtTokens }
  if (cursor === null) return { cursor: current }
  const restarted = sample.outputTokens < cursor.outputTokens
  const outputTokens = restarted ? sample.outputTokens : sample.outputTokens - cursor.outputTokens
  const reasoningTokens = sample.thoughtTokens === undefined
    ? undefined
    : Math.max(0, Math.min(
      outputTokens,
      restarted ? sample.thoughtTokens : sample.thoughtTokens - cursor.thoughtTokens,
    ))
  return {
    cursor: current,
    usage: {
      inputTokens: sample.inputTokens,
      outputTokens,
      ...(reasoningTokens === undefined ? {} : { reasoningTokens }),
    },
  }
}
