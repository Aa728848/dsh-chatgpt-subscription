/**
 * Per-step accounting for ACP's end-turn usage.
 *
 * ACP's end-turn usage is still a draft shape, and implementations disagree on
 * whether its counters describe one prompt turn or the whole session. agy
 * reports running output counters, so attaching a raw sample to one DSH step
 * would multiply the displayed output when a turn has several steps.
 *
 * The cursor keeps the last cumulative output counters seen on one ACP session.
 * A sample larger than the cursor contributes only its increment. A sample
 * smaller than the cursor means the server started a new count (for example,
 * a new turn), so the sample itself becomes the new baseline. A null cursor
 * means a resumed session whose previous counters are unknown: the first
 * sample can only establish the baseline and must not be reported as usage.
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
 * Read the fields ACP actually returned, preserving every absent value as absent.
 *
 * `cachedReadTokens` and `cachedWriteTokens` stay on this sample for the status
 * card. They are deliberately not copied into {@link TokenUsage}: DSH adds those
 * fields to its context-pressure sum, and ACP may report them cumulatively.
 *
 * @param raw - One `session/prompt` response `usage` object.
 * @returns The parsed sample, or undefined when the required counters are absent.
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
 * Turn one cumulative ACP sample into this step's usage.
 *
 * Only output-shaped counters are normalized. `inputTokens` stays per-request,
 * which is the shape observed on agy and the only input count DSH can use for
 * context pressure. `totalTokens` is omitted because its scope cannot be
 * reconciled with the normalized output; DSH reconstructs what it needs from
 * the buckets.
 *
 * @param sample - The current raw sample.
 * @param cursor - The previous cumulative output counters, or null when unknown.
 * @returns The step usage (absent for an unknown baseline) and the next cursor.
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
