
import { STEP_CODE_PRICE_PER_MILLION_TOKENS } from './mapper.ts'

/**
 * Prompt-cache time-to-live.
 *
 * An idle gap longer than this is the likeliest explanation for a miss, and it
 * is the only cheap hint this diagnosis can give: the upstream offers no
 * "your entry expired" signal, so the idle period is the whole evidence.
 */
export const CACHE_TTL_MS = 5 * 60 * 1000

/**
 * Misses at or below this are cache-breakpoint granularity, not waste.
 *
 * A prefix cache breaks at block boundaries, so a few hundred tokens of drift
 * between two turns is normal re-shuffling. Reporting it teaches the user to
 * ignore the notice, which costs the one notice that mattered.
 */
export const NOISE_FLOOR_TOKENS = 1024

/**
 * Whether this route can put money on a cache number.
 */
export function isCacheWasteCostPriced(): boolean {
  return STEP_CODE_PRICE_PER_MILLION_TOKENS > 0
}

export interface StepCodeCacheUsage {
  inputTokens: number
  outputTokens?: number
  cacheReadTokens?: number
  /**
   * Always 0 on this route — the cache is automatic, so there is no client-side
   * write to count. Kept in the shape because the arithmetic below reads it.
   */
  cacheWriteTokens?: number
}

export interface StepCodeCacheTurn {
  readonly usage: StepCodeCacheUsage
  readonly timestamp: number
  /**
   * Identity of the model route, `{provider}/{model}`.
   *
   * Compared as a string rather than as two fields so a caller can extend it
   * (region, profile, wire) without this file needing to know what a "route" is.
   */
  readonly modelKey: string
}

/**
 * What the previous request in this segment left behind.
 *
 * Everything in its prompt should be a cache read on the next turn; that is the
 * premise the whole diagnosis rests on.
 */
export interface StepCodePreviousRequest {
  promptTokens: number
  readonly modelKey: string
  readonly timestamp: number
    /**
     * Sticky: some earlier request in this segment reported cache activity.
     * This is what separates two cases that look identical from the outside — a
     * total miss on a read-reporting endpoint versus an endpoint that reports no
     */
  readonly reportedCache: boolean
}

export interface StepCodeCacheMiss {
  missedTokens: number
  missedCost: number
  idleMs: number
  modelChanged: boolean
}

export interface StepCodeCacheWasteTotals {
  missedTokens: number
  missedCost: number
  missCount: number
}

/**
 * One entry of the ordered history this diagnosis scans.
 *
 * The two context-change kinds exist because compaction and branch summaries
 * legitimately REPLACE the prompt: the next turn's context is new content, not
 * re-billed content, so counting it as waste would be wrong.
 */
export type StepCodeCacheEntry =
  | { readonly kind: 'turn'; readonly turn: StepCodeCacheTurn }
  | { readonly kind: 'compaction' }
  | { readonly kind: 'branch-summary' }

export function promptTokensOf(usage: StepCodeCacheUsage): number {
  return usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
}

/**
 * The segment state one turn leaves behind, or undefined when it carries no
 * prompt and therefore cannot be a baseline.
 */
export function asPreviousRequest(
  turn: StepCodeCacheTurn,
  reportedCache: boolean,
): StepCodePreviousRequest | undefined {
  const promptTokens = promptTokensOf(turn.usage)
  if (promptTokens <= 0) return undefined
  return {
    promptTokens,
    modelKey: turn.modelKey,
    timestamp: turn.timestamp,
    // Sticky in both directions: a turn that reported cache activity arms the
    // flag for everything after it, and a turn that reported none keeps it.
    reportedCache: reportedCache || (turn.usage.cacheReadTokens ?? 0) > 0 || (turn.usage.cacheWriteTokens ?? 0) > 0,
  }
}

/**
 * Cache miss for one turn relative to the previous request, or undefined when
 * nothing is counted.
 */
export function detectCacheMiss(
  prev: StepCodePreviousRequest | undefined,
  turn: StepCodeCacheTurn,
): StepCodeCacheMiss | undefined {
  const usage = turn.usage
  const promptTokens = promptTokensOf(usage)
  // A zero-cache turn only counts when cache activity was reported before: on a
  // read-only endpoint that is a total miss, while on an endpoint that never
  if (prev === undefined || promptTokens <= 0) return undefined
  if ((usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0) === 0 && !prev.reportedCache) return undefined

  // Only the overlap is missable: tokens the previous prompt did not have could
  // not have been cached, and tokens the current prompt dropped are gone rather
  const missedTokens = Math.min(prev.promptTokens, promptTokens) - (usage.cacheReadTokens ?? 0)
  if (missedTokens <= NOISE_FLOOR_TOKENS) return undefined

  return {
    missedTokens,
    // The official client multiplies the miss by (paid rate - read rate); both
    // rates are 0 here (see the module note), so the difference is 0 and the
    // honest answer is 0 rather than a rate invented for the card.
    missedCost: 0,
    idleMs: Math.max(0, turn.timestamp - prev.timestamp),
    // A model switch re-bills the whole prompt and is therefore a real loss,
    // unlike a compaction, which is why it is reported and not exempted.
    modelChanged: turn.modelKey !== prev.modelKey,
  }
}

/**
 * Whether an idle period is long enough to suspect the cache entry expired.
 *
 * Strictly greater: an entry alive exactly to its TTL has not expired, and
 * rounding must not turn that into a warning.
 */
export function cacheLikelyExpired(idleMs: number): boolean {
  return idleMs > CACHE_TTL_MS
}

interface CacheScan {
  prev: StepCodePreviousRequest | undefined
  totals: StepCodeCacheWasteTotals
  misses: Map<StepCodeCacheTurn, StepCodeCacheMiss>
}

function emptyTotals(): StepCodeCacheWasteTotals {
  return { missedTokens: 0, missedCost: 0, missCount: 0 }
}

function addMiss(totals: StepCodeCacheWasteTotals, miss: StepCodeCacheMiss): void {
  totals.missedTokens += miss.missedTokens
  totals.missedCost += miss.missedCost
  totals.missCount += 1
}

/**
 * Walk the ordered history once and produce every answer the card needs.
 *
 * One walk rather than three: the same pass yields the totals, the per-turn
 * misses and the trailing segment state, so they cannot disagree with each
 * other, and a caller rebuilding a transcript from scratch re-derives exactly
 */
function scan(entries: readonly StepCodeCacheEntry[]): CacheScan {
  let prev: StepCodePreviousRequest | undefined
  const totals = emptyTotals()
  const misses = new Map<StepCodeCacheTurn, StepCodeCacheMiss>()

  for (const entry of entries) {
    if (entry.kind === 'compaction' || entry.kind === 'branch-summary') {
      // The context legitimately changed; the next turn's prompt is new content,
      // not re-billed content, so the baseline is dropped. Model switches are NOT
      // exempt: they re-bill the full prompt and must be counted.
      prev = undefined
      continue
    }
    const miss = detectCacheMiss(prev, entry.turn)
    if (miss !== undefined) {
      addMiss(totals, miss)
      misses.set(entry.turn, miss)
    }
    prev = asPreviousRequest(entry.turn, prev?.reportedCache ?? false) ?? prev
  }
  return { prev, totals, misses }
}

/**
 * Cumulative cache waste across a segment: prompt tokens that should have been
 * cache reads because they were in the previous turn's prompt, and were not.
 */
export function computeCacheWaste(entries: readonly StepCodeCacheEntry[]): StepCodeCacheWasteTotals {
  return scan(entries).totals
}

/**
 * Every counted miss, keyed by the turn that paid for it (by reference).
 *
 * The key is the turn object, so a caller re-deriving notices while rebuilding a
 * transcript can look a turn up without inventing a second identity for it.
 */
export function collectCacheMisses(
  entries: readonly StepCodeCacheEntry[],
): ReadonlyMap<StepCodeCacheTurn, StepCodeCacheMiss> {
  return scan(entries).misses
}

/**
 * The miss for a turn that has just completed.
 *
 * `entries` must NOT already contain `turn`: the caller passes the history as
 * of before the turn. A turn that is present twice would be compared against
 * itself, which always reads as a total miss.
 */
export function detectCacheMissForTurn(
  entries: readonly StepCodeCacheEntry[],
  turn: StepCodeCacheTurn,
): StepCodeCacheMiss | undefined {
  return detectCacheMiss(scan(entries).prev, turn)
}
