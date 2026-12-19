import { IDLE_WARMUP_REASONS, type IdleWarmupReason, type IdleWarmupSuccess } from '../../../shared/kimi-code-idle.ts'
import { isRecord } from '../../common/json-utils.ts'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { CommonSessionCacheStateStore } from '../../common/session-cache-state.ts'
import type {
  KimiCodePrefixDiagnostic,
  KimiCodeRequestAttemptDiagnostic,
  KimiCodeRequestDiagnostic,
  KimiCodeRequestUsageDiagnostic,
} from '../../../shared/kimi-code-contracts.ts'

/**
 * Conversations kept in the document.
 *
 * The hint only ever describes a conversation that ran recently, so an install
 * that opens hundreds of sessions does not need all of them on disk. Old entries
 * are dropped by {@link SessionCacheStateStore.write} in updatedAt order, which
 * is the same order the "most recent conversation" fallback reads.
 */
export const MAX_SESSION_RECORDS = 64
/** Bounded request evidence retained per conversation. */
export const MAX_REQUEST_DIAGNOSTICS = 20

/** One conversation's cache state, as it survives the process. */
export interface KimiCodeSessionCacheRecord {
  /** Last main request, excluding background cache touches. */
  lastActiveAt: number
  /**
   * Prompt tokens of the most recent request (cache read + fresh input + cache write).
   *
   * The LAST request, not the rolling total: the expiry hint is about how much
   * the next turn will have to reprocess, and summing every turn of a long
   * conversation would overstate that by an order of magnitude.
   */
  totalTokens: number
  /** Rolling totals for the card, mirroring the mapper's per-session stats. */
  requests: number
  cachedTokens: number
  freshTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheWrite5mTokens: number
  cacheWrite1hTokens: number
  /**
   * Whether the service stated a cache-write count for this conversation. A missing field reads
   * as not provided, so the card can distinguish zero writes from silence without inventing one.
   */
  cacheWriteReported?: boolean
  /** Cause attributed to the most recent request's prefix break, when there was one. */
  lastDrift?: string
  /**
   * Prompt tokens of this conversation's FIRST request that came from cache. The only measurement of
   * cross-session inheritance: a brand-new conversation can read a prefix another conversation wrote
   * minutes earlier, because the service matches the cache by content rather than by conversation.
   */
  firstRequestCachedTokens?: number
  /** Total prompt tokens that first request carried (cache read + fresh input + cache write). */
  firstRequestPromptTokens?: number
  /** Cache-read tokens from the most recent request, when this build recorded them. */
  lastRequestCachedTokens?: number
  /** Newly processed input tokens from the most recent request. */
  lastRequestFreshTokens?: number
  /** Prompt size of the request before the most recent one; the continuation baseline. */
  previousRequestPromptTokens?: number
  /** Pool account that served the most recent successful usage-bearing request. */
  lastAccountId?: string
  /** When that successful account observation was recorded, epoch ms. */
  lastAccountAt?: number
  /** Most recent requests, oldest first, capped at MAX_REQUEST_DIAGNOSTICS. */
  recentRequests?: KimiCodeRequestDiagnostic[]
  idleWarmup?: IdleWarmupReason
  idleWarmupSuccess?: IdleWarmupSuccess
  /** A timer belongs to the running process; never restore it from disk. */
  idleWarmupNextAt?: number | undefined
  auxiliaryRequests?: Array<KimiCodeRequestDiagnostic & { purpose: string }>
  /**
   * Consecutive warmup-qualified hits recorded for this session, when non-zero.
   *
   * Optional and only persisted on secondary/explicit state updates so the
   * initial turn record shape stays byte-identical when no warmup streak exists.
   */
  warmupConsecutiveHits?: number
  /**
   * Identities of the images this session has already given back to the image budget. Durable because
   * the budget is STICKY: a picture that was omitted stays omitted for the rest of the conversation, and
   * a restart that forgot that would send the picture again and rebuild the cached prefix on the very
   * next turn.
   */
  budgetDropped?: string[]
  /** Base64 image bytes the most recent request carried. */
  lastRequestImageBytes?: number
  /** Image occurrences the most recent request replaced with a placeholder. */
  lastDroppedImages?: number
  /** Main conversation recency for pruning and ordering, unaffected by idle replays. */
  updatedAt: number
}

/** Where the document lives; beside the other plugin-owned JSON. */
export function sessionCacheStatePath(): string {
  return path.join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-kimi-cache.json')
}

/**
 * Whether a scheduled write should reach the disk.
 *
 * A unit test that exercises the request path must not overwrite the state file
 * of the machine running it; tests build their own store against a temporary
 * path (which always writes) and call {@link SessionCacheStateStore.flush}.
 */
function persistenceEnabled(): boolean {
  return process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test'
}

/**
 * Per-session cache state held in one JSON document.
 *
 * Reads are synchronous because every caller is answering a status request or
 * closing a turn, both of which are allowed to block on a file this size. Writes
 * are debounced: a turn reports once, and several turns in flight must not
 * rewrite the document several times.
 */
export class SessionCacheStateStore extends CommonSessionCacheStateStore<KimiCodeSessionCacheRecord> {
  constructor(filePath = sessionCacheStatePath(), maxEntries = MAX_SESSION_RECORDS) {
    super({
      filePath,
      maxEntries,
      allowWrite: filePath !== sessionCacheStatePath() || persistenceEnabled(),
      normalizeRecord,
    })
  }

  /** Append bounded request evidence, including a first request that failed before usage. */
  noteRequest(sessionId: string, request: KimiCodeRequestDiagnostic, purpose?: string): void {
    if (sessionId.trim() === '') return
    const existing = this.read(sessionId)
    const base: KimiCodeSessionCacheRecord = existing ?? {
      lastActiveAt: purpose === undefined ? request.startedAt : 0,
      totalTokens: 0,
      requests: 0,
      cachedTokens: 0,
      freshTokens: 0,
      outputTokens: 0,
      cacheWriteTokens: 0,
      cacheWrite5mTokens: 0,
      cacheWrite1hTokens: 0,
      updatedAt: request.endedAt,
    }
    if (purpose !== undefined) {
      const auxiliaryRequests = normalizeAuxiliaryRequests([
        ...base.auxiliaryRequests ?? [], { ...request, purpose },
      ])
      this.write(sessionId, { ...base, auxiliaryRequests })
      return
    }
    this.write(sessionId, {
      ...base,
      lastActiveAt: Math.max(base.lastActiveAt, request.endedAt),
      recentRequests: [...base.recentRequests ?? [], request].slice(-MAX_REQUEST_DIAGNOSTICS),
      updatedAt: request.endedAt,
    })
  }

  noteIdleWarmupStatus(sessionId: string, reason: IdleWarmupReason, nextAt?: number): void {
    this.update(sessionId, state => ({ ...state, idleWarmup: reason, idleWarmupNextAt: nextAt }))
  }

  noteIdleWarmupSuccess(sessionId: string, accountId: string, success: IdleWarmupSuccess): void {
    this.update(sessionId, record => {
      if (record.lastAccountId !== accountId || success.at < record.lastActiveAt
        || success.at < (record.lastAccountAt ?? 0)) return record
      return { ...record, idleWarmupSuccess: success, lastAccountAt: success.at }
    })
  }

  /** Update the warmup streak without creating a record for an unknown session. */
  noteWarmupStreak(sessionId: string, consecutiveHits: number): void {
    this.update(sessionId, existing => {
      const normalized = count(consecutiveHits)
      if (normalized > 0) return { ...existing, warmupConsecutiveHits: normalized }
      if (existing.warmupConsecutiveHits === undefined) return existing
      const { warmupConsecutiveHits: _dropped, ...rest } = existing
      return rest
    })
  }
}

function optionalText(value: unknown, maxLength = 256): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim().slice(0, maxLength) : undefined
}

function nullableCount(value: unknown): number | null | undefined {
  return value === null ? null : nonNegative(value)
}

function normalizeAttempt(value: unknown): KimiCodeRequestAttemptDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const startedAt = finite(value.startedAt)
  if (startedAt === undefined) return undefined
  const poolAction = value.poolAction === 'retry-same-account' || value.poolAction === 'cooldown-and-rotate'
    || value.poolAction === 'mark-auth-failed' || value.poolAction === 'none'
    ? value.poolAction
    : undefined
  const status = nonNegative(value.status)
  const endedAt = finite(value.endedAt)
  const retryAfterMs = nonNegative(value.retryAfterMs)
  const accountId = optionalText(value.accountId)
  const code = optionalText(value.code)
  const providerRequestId = optionalText(value.providerRequestId, 128)
  return {
    startedAt,
    ...(accountId === undefined ? {} : { accountId }),
    ...(endedAt === undefined ? {} : { endedAt }),
    ...(status === undefined ? {} : { status }),
    ...(code === undefined ? {} : { code }),
    ...(poolAction === undefined ? {} : { poolAction }),
    ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    ...(providerRequestId === undefined ? {} : { providerRequestId }),
  }
}

function normalizeUsage(value: unknown): KimiCodeRequestUsageDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const freshTokens = nonNegative(value.freshTokens)
  const outputTokens = nonNegative(value.outputTokens)
  const cacheReadTokens = nullableCount(value.cacheReadTokens)
  const cacheWriteTokens = nullableCount(value.cacheWriteTokens)
  const reasoningTokens = nullableCount(value.reasoningTokens)
  if (freshTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined
    || cacheWriteTokens === undefined || reasoningTokens === undefined) return undefined
  return { freshTokens, cacheReadTokens, cacheWriteTokens, outputTokens, reasoningTokens }
}

function normalizePrefix(value: unknown): KimiCodePrefixDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const { hash, cacheKey, system, tools, messages, messageCount, difference } = value
  const digest = (field: unknown): field is string => typeof field === 'string' && /^[a-f0-9]{24}$/.test(field)
  if (!digest(hash) || !digest(cacheKey) || !digest(system) || !digest(tools) || !digest(messages)
    || typeof messageCount !== 'number' || !Number.isSafeInteger(messageCount) || messageCount < 0) return undefined
  return { hash, cacheKey, system, tools, messages, messageCount,
    ...(difference === 'model' || difference === 'cacheKey' || difference === 'system' || difference === 'tools'
      || difference === 'messages' || difference === 'stable' ? { difference } : {}),
  }
}

function normalizeRequestDiagnostic(value: unknown): KimiCodeRequestDiagnostic | undefined {
  if (!isRecord(value)) return undefined
  const id = optionalText(value.id, 128)
  const model = optionalText(value.model, 256)
  const startedAt = finite(value.startedAt)
  const endedAt = finite(value.endedAt)
  const wire = value.wire === 'openai' || value.wire === 'anthropic' ? value.wire : undefined
  const outcome = value.outcome === 'success' || value.outcome === 'error' || value.outcome === 'aborted'
    ? value.outcome
    : undefined
  if (id === undefined || model === undefined || startedAt === undefined || endedAt === undefined
    || wire === undefined || outcome === undefined) return undefined
  const usage = normalizeUsage(value.usage)
  const prefix = normalizePrefix(value.prefix)
  const attempts = (Array.isArray(value.attempts) ? value.attempts : [])
    .slice(-MAX_REQUEST_DIAGNOSTICS)
    .map(normalizeAttempt)
    .filter((attempt): attempt is KimiCodeRequestAttemptDiagnostic => attempt !== undefined)
  const accountId = optionalText(value.accountId)
  const previousAccountId = optionalText(value.previousAccountId)
  const code = optionalText(value.code)
  const finishReason = optionalText(value.finishReason)
  const guard = isRecord(value.toolGuard) ? value.toolGuard : undefined
  const guardName = optionalText(guard?.toolName)
  const guardBytes = nonNegative(guard?.bytes)
  const guardRule = guard?.rule === 'argument-bytes' || guard?.rule === 'repeated-key' ? guard.rule : undefined
  return {
    id,
    startedAt,
    endedAt,
    model,
    wire,
    accountChanged: value.accountChanged === true,
    outcome,
    attempts,
    ...(prefix === undefined ? {} : { prefix }),
    ...(accountId === undefined ? {} : { accountId }),
    ...(previousAccountId === undefined ? {} : { previousAccountId }),
    ...(code === undefined ? {} : { code }),
    ...(finishReason === undefined ? {} : { finishReason }),
    ...(usage === undefined ? {} : { usage }),
    ...(guardName === undefined || guardBytes === undefined || guardRule === undefined
      ? {}
      : { toolGuard: { toolName: guardName, bytes: guardBytes, rule: guardRule } }),
  }
}

function normalizeRecentRequests(value: unknown): KimiCodeRequestDiagnostic[] {
  if (!Array.isArray(value)) return []
  return value
    .map(normalizeRequestDiagnostic)
    .filter((request): request is KimiCodeRequestDiagnostic => request !== undefined)
    .slice(-MAX_REQUEST_DIAGNOSTICS)
}

function normalizeAuxiliaryRequests(value: unknown): Array<KimiCodeRequestDiagnostic & { purpose: string }> {
  if (!Array.isArray(value)) return []
  return value.slice(-MAX_REQUEST_DIAGNOSTICS).flatMap(item => {
    if (!isRecord(item)) return []
    const request = normalizeRequestDiagnostic(item)
    if (request === undefined) return []
    const purpose = typeof item.purpose === 'string' && /^[a-z][a-z0-9_-]{0,47}$/.test(item.purpose)
      ? item.purpose : 'auxiliary'
    return [{ ...request, purpose }]
  })
}

function normalizeRecord(value: unknown): KimiCodeSessionCacheRecord | undefined {
  if (!isRecord(value)) return undefined
  const lastActiveAt = finite(value.lastActiveAt)
  const updatedAt = finite(value.updatedAt)
  if (lastActiveAt === undefined || updatedAt === undefined) return undefined
  const drift = typeof value.lastDrift === 'string' && value.lastDrift !== '' ? value.lastDrift : undefined
  const firstRequestCachedTokens = nonNegative(value.firstRequestCachedTokens)
  const firstRequestPromptTokens = nonNegative(value.firstRequestPromptTokens)
  const lastRequestCachedTokens = nonNegative(value.lastRequestCachedTokens)
  const lastRequestFreshTokens = nonNegative(value.lastRequestFreshTokens)
  const previousRequestPromptTokens = nonNegative(value.previousRequestPromptTokens)
  const lastAccountId = typeof value.lastAccountId === 'string' && value.lastAccountId.trim() !== ''
    ? value.lastAccountId.trim()
    : undefined
  const lastAccountAt = nonNegative(value.lastAccountAt)
  const warmupStreak = count(value.warmupConsecutiveHits)
  const budgetDropped = droppedImageKeys(value.budgetDropped)
  const lastRequestImageBytes = nonNegative(value.lastRequestImageBytes)
  const lastDroppedImages = nonNegative(value.lastDroppedImages)
  const recentRequests = normalizeRecentRequests(value.recentRequests)
  const auxiliaryRequests = normalizeAuxiliaryRequests(value.auxiliaryRequests)
  // Pending checks cannot survive a restart; completed touches can.
  const idleWarmup = IDLE_WARMUP_REASONS.find(reason => reason !== 'scheduled' && reason === value.idleWarmup)
  const success = value.idleWarmupSuccess
  const idleWarmupSuccess = isRecord(success) && lastAccountId !== undefined && lastAccountAt !== undefined
    && success.at === lastAccountAt && Number.isSafeInteger(lastAccountAt) && lastAccountAt >= lastActiveAt
    && typeof success.count === 'number' && Number.isSafeInteger(success.count) && success.count > 0 && success.count <= 6
    ? { at: lastAccountAt, count: success.count } : undefined
  const cacheWriteReported = value.cacheWriteReported === true ? true : undefined
  return {
    lastActiveAt,
    updatedAt,
    totalTokens: count(value.totalTokens),
    requests: count(value.requests),
    cachedTokens: count(value.cachedTokens),
    freshTokens: count(value.freshTokens),
    outputTokens: count(value.outputTokens),
    cacheWriteTokens: count(value.cacheWriteTokens),
    cacheWrite5mTokens: count(value.cacheWrite5mTokens),
    cacheWrite1hTokens: count(value.cacheWrite1hTokens),
    ...(cacheWriteReported === undefined ? {} : { cacheWriteReported }),
    ...(drift === undefined ? {} : { lastDrift: drift }),
    ...(firstRequestCachedTokens === undefined ? {} : { firstRequestCachedTokens }),
    ...(firstRequestPromptTokens === undefined ? {} : { firstRequestPromptTokens }),
    ...(lastRequestCachedTokens === undefined ? {} : { lastRequestCachedTokens }),
    ...(lastRequestFreshTokens === undefined ? {} : { lastRequestFreshTokens }),
    ...(previousRequestPromptTokens === undefined ? {} : { previousRequestPromptTokens }),
    ...(lastAccountId === undefined ? {} : { lastAccountId }),
    ...(lastAccountAt === undefined ? {} : { lastAccountAt }),
    ...(recentRequests.length > 0 ? { recentRequests } : {}),
    ...(auxiliaryRequests.length > 0 ? { auxiliaryRequests } : {}),
    ...(idleWarmup === undefined ? {} : { idleWarmup }),
    ...(idleWarmupSuccess === undefined ? {} : { idleWarmupSuccess }),
    ...(warmupStreak > 0 ? { warmupConsecutiveHits: warmupStreak } : {}),
    ...(budgetDropped.length > 0 ? { budgetDropped } : {}),
    ...(lastRequestImageBytes === undefined ? {} : { lastRequestImageBytes }),
    ...(lastDroppedImages === undefined ? {} : { lastDroppedImages }),
  }
}

/**
 * How many dropped image identities one record keeps.
 *
 * A session that pastes hundreds of pictures would otherwise grow this
 * document without bound, and it is a diagnostic file: the identities that
 * matter are the ones a later turn still has to replace.
 */
const MAX_BUDGET_DROPPED_KEYS = 512

/**
 * The dropped image identities a stored record carries.
 *
 * Only non-empty strings, deduplicated and capped: the file is written from
 * whatever the process happened to hold, and a malformed entry must not take
 * the record down with it.
 */
function droppedImageKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  const keys: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry === '') continue
    if (seen.has(entry)) continue
    seen.add(entry)
    keys.push(entry)
    if (keys.length >= MAX_BUDGET_DROPPED_KEYS) break
  }
  return keys
}

/** A stored byte or image count, or undefined when the field is absent or absurd. */
function nonNegative(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return undefined
  return Math.floor(value)
}

/** A replay can renew a prefix after the last in-memory main request. */
export function cacheActivityAt(record: Pick<KimiCodeSessionCacheRecord, 'lastActiveAt' | 'idleWarmupSuccess'>, memoryLastActiveAt?: number): number {
  const main = memoryLastActiveAt ?? record.lastActiveAt
  return Math.max(main, record.idleWarmupSuccess?.at ?? main)
}

export function kimiWarmupHint(record: KimiCodeSessionCacheRecord) {
  const total = record.cachedTokens + record.freshTokens
  return {
    lastActiveAt: cacheActivityAt(record),
    lastWarmedAt: record.idleWarmupSuccess?.at,
    consecutiveHits: record.warmupConsecutiveHits ?? 0,
    hitRatio: total > 0 ? record.cachedTokens / total : 0,
  }
}

export interface SessionCacheViewInput {
  /** Last activity the process remembers, if the conversation ran in it. */
  memoryLastActiveAt?: number
  /** Prompt tokens the process has seen for this conversation; 0 when none. */
  memoryTotalTokens: number
}

// The durable size is one prompt; process totals may span multiple turns or sessions.
export function resolveSessionCacheView(
  sessionId: string | undefined,
  memory: SessionCacheViewInput,
  durable: KimiCodeSessionCacheRecord | undefined,
): { lastActiveAt?: number; totalTokens: number } {
  const unnamed = sessionId === undefined || sessionId.trim() === ''
  if (unnamed) {
    return {
      ...(durable === undefined ? {} : { lastActiveAt: cacheActivityAt(durable) }),
      totalTokens: durable?.totalTokens ?? 0,
    }
  }
  return {
    lastActiveAt: durable ? cacheActivityAt(durable, memory.memoryLastActiveAt) : memory.memoryLastActiveAt,
    totalTokens: durable?.totalTokens ?? memory.memoryTotalTokens,
  }
}

/** The process-wide store the adapter writes and the routes read. */
export const sessionCacheState = new SessionCacheStateStore()

function finite(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function count(value: unknown): number {
  const number = finite(value)
  return number === undefined || number < 0 ? 0 : Math.floor(number)
}
