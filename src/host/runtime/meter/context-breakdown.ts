/**
 * Read-only context breakdown diagnostic API.
 * Computes sanitized token bucket shares, Top-N heavy tool results, cache hit ratio,
 * and milestone compaction state without ever exposing raw message text or credentials.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { WebRoute } from '@deepseek-ai/dsh-host-webserver'
import {
  MAX_CONTEXT_OMITTED_STORED,
  RUNTIME_CONTEXT_BREAKDOWN_PATH,
  type ContextBreakdownBucketDto,
  type ContextBreakdownDetailDto,
  type ContextBreakdownRequestTraceDto,
  type ContextBreakdownResponseDto,
  type ContextBreakdownSessionSummaryDto,
  type ContextBreakdownSummaryDiagnosticsDto,
  type ContextBreakdownToolEntryDto,
  type ContextBreakdownToolResultLimitsDto,
} from '../../../shared/runtime-meter.ts'
import { isRecord } from '../../common/json-utils.ts'
import { resolveEffectiveCacheTtl } from '../../common/cache-liveness.ts'
import { resolveModelCapabilityTier } from '../../common/model-capability-tier.ts'
import { cacheWarmupHitRatio, cacheWarmupUsageReports } from '../cache-warmup/usage.ts'
import {
  defaultMaxSoftTokens,
  defaultMinSafeOutputTokens,
  evaluateCompactionWatermarks,
} from '../compaction-gate.ts'
import { matchingRouteSample } from '../compaction/pressure.ts'
import { summarizeToolTarget } from '../deepseek-v41-flash/observation-tagger.ts'
import { DEEPSEEK_OFFICIAL_PROVIDERS, readSessionRoute, resolveDeepSeekFlashGeneration } from '../deepseek-v41-flash/match.ts'
import type { RuntimeMeterCollector } from './collector.ts'
import type { CompactAfterTurnController } from '../compact-after-turn/index.ts'

const MAX_LISTED_SESSIONS = 48
const MAX_EVENTS_SCANNED = 2000
const MAX_STREAM_RECORDS_SCANNED = 4096
const MAX_TRACE_ID_CHARS = 200
const TOP_TOOLS_LIMIT = 8
/** Conservative token estimate per image block without copying base64 payloads. */
const ESTIMATED_TOKENS_PER_IMAGE = 1600
const FLASH_IMAGE_TOKEN_CAP = 1024
/** Approximate chars-per-token divisor for mixed CJK/ASCII tool transcripts. */
const CHARS_PER_TOKEN = 3.2

interface SessionEventLike {
  readonly type?: unknown
  readonly seq?: unknown
  readonly time?: unknown
  readonly data?: unknown
}

interface SessionLike {
  readonly id?: unknown
  readonly header?: {
    readonly id?: unknown
    readonly title?: unknown
    readonly updatedAt?: unknown
    readonly createdAt?: unknown
  }
  readonly events?: readonly SessionEventLike[]
  snapshotEvents?(): readonly SessionEventLike[]
  requestHeader?(): {
    readonly config?: {
      readonly provider?: unknown
      readonly model?: unknown
      readonly contextWindow?: unknown
      readonly maxContextTokens?: unknown
      readonly maxTokens?: unknown
    }
  } | undefined
}

export interface ContextBreakdownModelLimits {
  readonly contextWindow?: number
  readonly reservedOutputTokens?: number
}

export interface ContextBreakdownDeps {
  readonly llm?: unknown
  readonly listSessions: () => readonly SessionLike[]
  readonly getSession?: (sessionId: string) => SessionLike | undefined
  readonly meterCollector?: () => RuntimeMeterCollector | undefined
  readonly compactController?: () => CompactAfterTurnController | undefined
  readonly resolveModelLimits?: (provider: string, model: string) => ContextBreakdownModelLimits | undefined
  readonly softRatio?: () => number
  readonly compactBeforeCacheExpiry?: () => boolean
  readonly cacheTtlMs?: (provider: string, model?: string) => number | undefined
  readonly now?: () => number
}

function estimateTokensFromChars(chars: number): number {
  if (!Number.isFinite(chars) || chars <= 0) return 0
  return Math.max(1, Math.round(chars / CHARS_PER_TOKEN))
}

function sessionIdOf(session: SessionLike | undefined): string | undefined {
  if (!isRecord(session)) return undefined
  if (isRecord(session['header']) && typeof session['header']['id'] === 'string' && session['header']['id'].trim() !== '') {
    return session['header']['id'].trim()
  }
  if (typeof session['id'] === 'string' && session['id'].trim() !== '') {
    return session['id'].trim()
  }
  return undefined
}

function eventsOf(session: SessionLike): readonly SessionEventLike[] {
  if (Array.isArray(session.events)) return session.events
  if (typeof session.snapshotEvents === 'function') {
    try {
      const snap = session.snapshotEvents()
      if (Array.isArray(snap)) return snap
    } catch {
      return []
    }
  }
  return []
}

const MAX_PRICED_IMAGES = 2048
// Bound the sum even if an adapter returns an invalid per-image estimate.
const MAX_IMAGE_TOKEN_ESTIMATE = 1_048_576
type ImageOccurrence = { block: Record<string, unknown>; toolIndex?: number }

/** The adapter prices an ordered request. Missing or misaligned prices keep the whole batch on estimates. */
function priceImages(
  llm: unknown, provider: string | undefined, model: string | undefined,
  images: readonly ImageOccurrence[], fallback: number, toolEntries: ContextBreakdownToolEntryDto[],
): number {
  if (!images.length) return 0
  let prices: unknown
  try {
    if (provider && model && isRecord(llm) && typeof llm.imageRequestPricing === 'function') {
      const pricing = llm.imageRequestPricing(provider, model)
      if (isRecord(pricing) && typeof pricing.priceImages === 'function') {
        prices = pricing.priceImages(images.map(image => image.block))
      }
    }
  } catch { /* Request pricing is optional. */ }
  const aligned = Array.isArray(prices) && prices.length === images.length ? prices : undefined
  const limit = fallback === FLASH_IMAGE_TOKEN_CAP ? FLASH_IMAGE_TOKEN_CAP : MAX_IMAGE_TOKEN_ESTIMATE
  let total = 0
  for (const [i, { block, toolIndex }] of images.entries()) {
    const price = aligned?.[i]
    const visual = price?.visualTokens
    const valid = Number.isSafeInteger(visual) && visual >= 0 && visual <= limit
    const tokens = (block.offloaded === true ? 0 : valid ? visual : fallback)
      + (valid && typeof price.text === 'string' ? estimateTokensFromChars(price.text.length) : 0)
    total += tokens
    if (toolIndex !== undefined) {
      const entry = toolEntries[toolIndex]!
      toolEntries[toolIndex] = { ...entry, estimatedTokens: entry.estimatedTokens + tokens }
    }
  }
  return total
}

function measureContentBlocks(
  content: unknown, images: ImageOccurrence[], fallback: number, toolIndex?: number,
): { textChars: number; imageTokens: number; imageChars: number } {
  if (typeof content === 'string') return { textChars: content.length, imageTokens: 0, imageChars: 0 }
  if (!Array.isArray(content)) return { textChars: 0, imageTokens: 0, imageChars: 0 }
  let textChars = 0
  let imageTokens = 0
  let imageChars = 0
  for (const block of content) {
    if (!isRecord(block)) continue
    const type = block['type']
    if (type === 'image' || type === 'image_url') {
      if (type === 'image' && isRecord(block.attachment) && images.length < MAX_PRICED_IMAGES) {
        images.push(toolIndex === undefined ? { block } : { block, toolIndex })
      } else if (block.offloaded !== true) {
        imageTokens += fallback
      }
      const data = block['data']
      if (typeof data === 'string') imageChars += data.length
      else if (isRecord(block['image_url']) && typeof block['image_url']['url'] === 'string') {
        imageChars += (block['image_url']['url'] as string).length
      }
      continue
    }
    if (typeof block['text'] === 'string') textChars += block['text'].length
    else if (typeof block['thinking'] === 'string') textChars += block['thinking'].length
    else if (typeof block['arguments'] === 'string') textChars += block['arguments'].length
  }
  return { textChars, imageTokens, imageChars }
}

function readWindowOf(session: SessionLike, meterWindow?: number): number | undefined {
  if (typeof meterWindow === 'number' && Number.isFinite(meterWindow) && meterWindow > 0) {
    return meterWindow
  }
  if (typeof session.requestHeader === 'function') {
    try {
      const cfg = session.requestHeader()?.config
      if (cfg !== undefined) {
        const candidate = cfg.contextWindow ?? cfg.maxContextTokens
        if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
          return candidate
        }
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

function readReservedOutputOf(
  session: SessionLike,
  meterReserved?: number,
  modelDefaultMaxTokens?: number,
): number | undefined {
  // Mirrors DSH `reservedCompletionTokens(header, info.defaultMaxTokens)`: explicit header wins.
  if (typeof session.requestHeader === 'function') {
    try {
      const candidate = session.requestHeader()?.config?.maxTokens
      if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate > 0) {
        return Math.floor(candidate)
      }
    } catch {
      // Ignore unreadable header before settlement.
    }
  }
  if (typeof meterReserved === 'number' && Number.isFinite(meterReserved) && meterReserved > 0) {
    return Math.floor(meterReserved)
  }
  if (typeof modelDefaultMaxTokens === 'number' && Number.isFinite(modelDefaultMaxTokens) && modelDefaultMaxTokens > 0) {
    return Math.floor(modelDefaultMaxTokens)
  }
  return undefined
}

function nonNegativeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function traceIdString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_TRACE_ID_CHARS) return undefined
  // Printable opaque identifiers only; never surface raw headers or multi-line payloads.
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code < 32 || code === 127) return undefined
  }
  return value.trim().length > 0 ? value : undefined
}

/**
 * Read `omittedSeqs` / `toolResultLimits` from the latest real `compaction/summary` event.
 * The summary record sits just before `compaction/end`, so scanning only the post-compaction
 * tail would miss it; older events without both fields return undefined.
 */
function readSummaryDiagnostics(allEvents: readonly SessionEventLike[]): ContextBreakdownSummaryDiagnosticsDto | undefined {
  const floor = Math.max(0, allEvents.length - MAX_EVENTS_SCANNED * 4)
  for (let i = allEvents.length - 1; i >= floor; i -= 1) {
    const event = allEvents[i]
    if (!isRecord(event) || event['type'] !== 'compaction/summary') continue
    const data = isRecord(event['data']) ? event['data'] : undefined
    if (data === undefined) return undefined

    let omittedSorted: number[] | undefined
    let omittedCount: number | undefined
    const rawOmitted = data['omittedSeqs']
    if (Array.isArray(rawOmitted)) {
      const unique = new Set<number>()
      // Count every valid entry in the array; only the stored `omittedSeqs` preview is capped.
      for (let j = 0; j < rawOmitted.length; j += 1) {
        const value = rawOmitted[j]
        if (nonNegativeInt(value)) unique.add(value)
      }
      if (unique.size > 0) {
        omittedSorted = [...unique].sort((a, b) => a - b)
        omittedCount = omittedSorted.length
      }
    }

    let toolResultLimits: ContextBreakdownToolResultLimitsDto | undefined
    const rawLimits = data['toolResultLimits']
    if (isRecord(rawLimits)) {
      const thresholdChars = rawLimits['thresholdChars']
      const headChars = rawLimits['headChars']
      const tailChars = rawLimits['tailChars']
      if (nonNegativeInt(thresholdChars) && thresholdChars >= 1
        && nonNegativeInt(headChars) && nonNegativeInt(tailChars)) {
        toolResultLimits = { thresholdChars, headChars, tailChars }
      }
    }

    const omittedSeqs = omittedSorted === undefined
      ? undefined
      : omittedSorted.slice(0, MAX_CONTEXT_OMITTED_STORED)
    if (omittedSeqs === undefined && toolResultLimits === undefined) return undefined
    const seq = nonNegativeInt(event['seq']) ? event['seq'] : undefined
    return {
      ...(seq === undefined ? {} : { summaryEventSeq: seq }),
      ...(omittedCount === undefined ? {} : { omittedCount }),
      ...(omittedSeqs === undefined ? {} : { omittedSeqs }),
      ...(toolResultLimits === undefined ? {} : { toolResultLimits }),
    }
  }
  return undefined
}

function traceFromFailureLike(value: unknown): { requestId?: string; traceId?: string } | undefined {
  if (!isRecord(value)) return undefined
  const requestId = traceIdString(value['requestId'])
  const traceId = traceIdString(value['traceId'])
  if (requestId === undefined && traceId === undefined) return undefined
  return {
    ...(requestId === undefined ? {} : { requestId }),
    ...(traceId === undefined ? {} : { traceId }),
  }
}

/**
 * Read provider requestId/traceId from real session records without persisting anything new:
 * `finish` chunks embedded in `assistant/message` / `assistant/attempt` streams (top-level on
 * success, inside `reason.failure` on error/aborted), and `turn/end` `reason.error` failures.
 * Identifiers from different requests are never merged.
 */
function readRequestTrace(allEvents: readonly SessionEventLike[]): ContextBreakdownRequestTraceDto | undefined {
  const floor = Math.max(0, allEvents.length - MAX_EVENTS_SCANNED)
  for (let i = allEvents.length - 1; i >= floor; i -= 1) {
    const event = allEvents[i]
    if (!isRecord(event)) continue
    const type = event['type']
    const data = isRecord(event['data']) ? event['data'] : undefined
    if (data === undefined) continue
    const eventSeq = nonNegativeInt(event['seq']) ? event['seq'] : undefined
    const turn = nonNegativeInt(data['turn']) ? data['turn'] : undefined

    if (type === 'assistant/message' || type === 'assistant/attempt') {
      const stream = data['stream']
      if (!Array.isArray(stream)) continue
      const scanned = Math.min(stream.length, MAX_STREAM_RECORDS_SCANNED)
      for (let j = stream.length - 1; j >= stream.length - scanned && j >= 0; j -= 1) {
        const record = stream[j]
        if (!isRecord(record) || record['type'] !== 'chunk') continue
        const chunk = isRecord(record['chunk']) ? record['chunk'] : undefined
        if (chunk === undefined || chunk['type'] !== 'finish') continue
        const reason = isRecord(chunk['reason']) ? chunk['reason'] : undefined
        const failure = reason !== undefined && isRecord(reason['failure']) ? reason['failure'] : undefined
        const requestId = traceIdString(chunk['requestId']) ?? traceIdString(failure?.['requestId'])
        const traceId = traceIdString(chunk['traceId']) ?? traceIdString(failure?.['traceId'])
        if (requestId === undefined && traceId === undefined) continue
        const step = nonNegativeInt(data['step']) ? data['step'] : undefined
        return {
          ...(requestId === undefined ? {} : { requestId }),
          ...(traceId === undefined ? {} : { traceId }),
          ...(turn === undefined ? {} : { turn }),
          ...(step === undefined ? {} : { step }),
          ...(eventSeq === undefined ? {} : { eventSeq }),
        }
      }
      continue
    }

    if (type === 'turn/end' && isRecord(data['reason']) && data['reason']['kind'] === 'error') {
      const ids = traceFromFailureLike(data['reason']['error'])
      if (ids !== undefined) {
        return {
          ...ids,
          ...(turn === undefined ? {} : { turn }),
          ...(eventSeq === undefined ? {} : { eventSeq }),
        }
      }
    }
  }
  return undefined
}

export function analyzeSessionContextBreakdown(
  session: SessionLike,
  deps: Pick<
    ContextBreakdownDeps,
    'meterCollector' | 'compactController' | 'resolveModelLimits' | 'softRatio' | 'compactBeforeCacheExpiry' | 'cacheTtlMs' | 'now' | 'llm'
  >,
): ContextBreakdownDetailDto | undefined {
  const sessionId = sessionIdOf(session)
  if (sessionId === undefined) return undefined

  const route = readSessionRoute(session)
  const meter = deps.meterCollector?.()
  const meterSnap = matchingRouteSample(meter?.latestSnapshot(sessionId), route)
  const compactionStats = meter?.compactionStats?.(sessionId)
  const provider = route.provider ?? meterSnap?.provider
  const model = route.model ?? meterSnap?.model
  const images: ImageOccurrence[] = []
  const fallback = provider && model && DEEPSEEK_OFFICIAL_PROVIDERS.has(provider)
    && resolveDeepSeekFlashGeneration({ provider, model }) === '1214' ? FLASH_IMAGE_TOKEN_CAP : ESTIMATED_TOKENS_PER_IMAGE
  const allEvents = eventsOf(session)
  let startIndex = 0
  for (let i = allEvents.length - 1; i >= 0; i -= 1) {
    if (allEvents[i]?.type === 'compaction/end') {
      startIndex = i
      break
    }
  }
  const boundedStart = Math.max(startIndex, allEvents.length - MAX_EVENTS_SCANNED)

  let systemChars = 0
  let conversationChars = 0
  let toolResultChars = 0
  let imageTokens = 0
  let imageChars = 0
  let latestEventTime = 0

  const callMetaById = new Map<string, { readonly name: string; readonly target?: string }>()
  const toolEntries: ContextBreakdownToolEntryDto[] = []

  for (let i = boundedStart; i < allEvents.length; i += 1) {
    const event = allEvents[i]
    if (!isRecord(event)) continue
    if (typeof event['time'] === 'number' && Number.isFinite(event['time']) && event['time'] > latestEventTime) {
      latestEventTime = event['time']
    }
    const type = typeof event['type'] === 'string' ? event['type'] : ''
    const data = isRecord(event['data']) ? event['data'] : undefined
    if (data === undefined) continue

    if (type === 'compaction/end') {
      if (typeof data['summary'] === 'string') systemChars += data['summary'].length
      continue
    }
    if (type === 'system/prompt' || type === 'session/system-prompt') {
      const measured = measureContentBlocks(data['text'] ?? data['content'], images, fallback)
      systemChars += measured.textChars
      imageTokens += measured.imageTokens
      imageChars += measured.imageChars
      continue
    }
    if (type === 'tool/call') {
      const callId = typeof data['callId'] === 'string' ? data['callId'] : undefined
      const name = typeof data['name'] === 'string' ? data['name'] : 'tool'
      let parsedArgs: unknown
      if (typeof data['arguments'] === 'string' && data['arguments'].length <= 8192) {
        try { parsedArgs = JSON.parse(data['arguments']) } catch { parsedArgs = undefined }
      } else if (isRecord(data['arguments'])) {
        parsedArgs = data['arguments']
      }
      if (callId !== undefined) {
        const target = summarizeToolTarget(name, parsedArgs)
        callMetaById.set(callId, { name, ...(target === undefined ? {} : { target }) })
      }
      const argChars = typeof data['arguments'] === 'string' ? data['arguments'].length : 0
      conversationChars += argChars + name.length
      continue
    }
    if (type === 'tool/result') {
      const msg = isRecord(data['message']) ? data['message'] : data
      const imageStart = images.length
      const measured = measureContentBlocks(msg['content'], images, fallback, toolEntries.length)
      toolResultChars += measured.textChars
      imageTokens += measured.imageTokens
      imageChars += measured.imageChars

      const source = isRecord(msg['source']) ? msg['source'] : undefined
      const callId = typeof msg['toolCallId'] === 'string'
        ? msg['toolCallId']
        : (typeof source?.['callId'] === 'string' ? source['callId'] : undefined)
      const meta = callId !== undefined ? callMetaById.get(callId) : undefined
      const toolName = meta?.name
        ?? (typeof data['name'] === 'string' ? data['name'] : undefined)
        ?? (typeof source?.['toolName'] === 'string' ? source['toolName'] : 'tool')
      const estimatedTokens = estimateTokensFromChars(measured.textChars) + measured.imageTokens
      if (estimatedTokens > 0 || images.length > imageStart) {
        toolEntries.push({
          toolName,
          ...(callId === undefined ? {} : { callId }),
          ...(meta?.target === undefined ? {} : { target: meta.target }),
          estimatedTokens,
          chars: measured.textChars,
          ...(typeof event['seq'] === 'number' ? { seq: event['seq'] } : {}),
        })
      }
      continue
    }

    const msg = isRecord(data['message']) ? data['message'] : data
    const measured = measureContentBlocks(msg['content'] ?? msg['text'], images, fallback)
    const role = typeof msg['role'] === 'string' ? msg['role'] : ''
    if (role === 'system') {
      systemChars += measured.textChars
    } else {
      conversationChars += measured.textChars
    }
    imageTokens += measured.imageTokens
    imageChars += measured.imageChars
  }

  imageTokens += priceImages(deps.llm, provider, model, images, fallback, toolEntries)
  toolEntries.sort((left, right) => right.estimatedTokens - left.estimatedTokens || right.chars - left.chars)
  const topTools = toolEntries.filter(entry => entry.estimatedTokens > 0).slice(0, TOP_TOOLS_LIMIT)

  const systemTokens = estimateTokensFromChars(systemChars)
  const conversationTokens = estimateTokensFromChars(conversationChars)
  const toolTokens = estimateTokensFromChars(toolResultChars)
  const rawTotalTokens = systemTokens + conversationTokens + toolTokens + imageTokens


  const reports = cacheWarmupUsageReports(sessionId, provider, model)
  const latestReport = reports.length > 0 ? reports[reports.length - 1] : undefined
  let cacheHitRatio: number | undefined = meterSnap?.cacheHitRatio
  let driftCause: string | undefined = meterSnap?.driftCause
  let reportedPromptTokens: number | undefined
  if (latestReport !== undefined) {
    const denom = latestReport.inputTokens + latestReport.cacheReadTokens
    if (denom > 0) {
      cacheHitRatio = cacheWarmupHitRatio(latestReport)
      reportedPromptTokens = denom
    }
    if (typeof latestReport.driftCause === 'string' && latestReport.driftCause.trim() !== '') {
      driftCause = latestReport.driftCause.trim()
    }
  }

  // If the upstream provider reported prompt tokens above the transcript body estimate,
  // attribute the difference to static system prompt + tool schema prefix.
  const effectiveSystemTokens = reportedPromptTokens !== undefined && reportedPromptTokens > rawTotalTokens
    ? systemTokens + (reportedPromptTokens - rawTotalTokens)
    : systemTokens
  const totalEstimatedTokens = effectiveSystemTokens + conversationTokens + toolTokens + imageTokens

  const shareOf = (tokens: number): number =>
    totalEstimatedTokens > 0 ? Math.min(1, Math.max(0, tokens / totalEstimatedTokens)) : 0

  const buckets: ContextBreakdownBucketDto[] = [
    { kind: 'system', estimatedTokens: effectiveSystemTokens, chars: systemChars, share: shareOf(effectiveSystemTokens) },
    { kind: 'conversation', estimatedTokens: conversationTokens, chars: conversationChars, share: shareOf(conversationTokens) },
    { kind: 'tool-results', estimatedTokens: toolTokens, chars: toolResultChars, share: shareOf(toolTokens) },
    { kind: 'images', estimatedTokens: imageTokens, chars: imageChars, share: shareOf(imageTokens) },
  ]

  const modelLimits = provider !== undefined && model !== undefined
    ? deps.resolveModelLimits?.(provider, model)
    : undefined
  const contextWindow = readWindowOf(session, meterSnap?.contextWindow ?? modelLimits?.contextWindow)
  const reservedOutputTokens = readReservedOutputOf(
    session,
    meterSnap?.reservedOutputTokens,
    modelLimits?.reservedOutputTokens,
  )
  const contextPercent = contextWindow !== undefined && contextWindow > 0
    ? Math.min(100, Math.max(0, Math.round((totalEstimatedTokens / contextWindow) * 100)))
    : undefined

  const capabilityTier = resolveModelCapabilityTier(model, provider)
  const nowMs = (deps.now ?? Date.now)()
  const ttlMs = provider !== undefined
    ? (latestReport?.cacheTtlMs
      ?? deps.cacheTtlMs?.(provider, model)
      ?? resolveEffectiveCacheTtl({ provider, model }).ttlMs)
    : undefined
  const cacheRemainingMs = latestReport !== undefined && ttlMs !== undefined && ttlMs > 0
    ? Math.max(0, ttlMs - Math.max(0, nowMs - latestReport.at))
    : undefined
  const watermark = evaluateCompactionWatermarks({
    contextTokens: totalEstimatedTokens,
    contextWindow,
    reservedOutputTokens,
    ...meterSnap?.pressurePolicy,
    capabilityTier,
    minSafeOutputTokens: defaultMinSafeOutputTokens(reservedOutputTokens, contextWindow),
    maxSoftTokens: defaultMaxSoftTokens(contextWindow, capabilityTier),
    softRatio: deps.softRatio?.(),
    cacheRemainingMs,
    cacheTtlMs: ttlMs,
    compactBeforeCacheExpiry: deps.compactBeforeCacheExpiry?.(),
  })
  const compactionCeiling = watermark.effectiveCeilingTokens
  const compactionPercent = compactionCeiling !== undefined && compactionCeiling > 0
    ? Math.min(100, Math.max(0, Math.round((totalEstimatedTokens / compactionCeiling) * 100)))
    : undefined

  const compactState = deps.compactController?.()?.state(sessionId)
  const rawTitle = isRecord(session.header) && typeof session.header.title === 'string' && session.header.title.trim() !== ''
    ? session.header.title.trim().slice(0, 120)
    : undefined
  const updatedAt = latestEventTime > 0
    ? latestEventTime
    : (typeof session.header?.updatedAt === 'number' && Number.isFinite(session.header.updatedAt)
      ? session.header.updatedAt
      : (meterSnap?.at ?? nowMs))

  const summary: ContextBreakdownSessionSummaryDto = {
    sessionId,
    ...(rawTitle === undefined ? {} : { title: rawTitle }),
    ...(provider === undefined ? {} : { provider }),
    ...(model === undefined ? {} : { model }),
    ...(capabilityTier === undefined ? {} : { capabilityTier }),
    estimatedContextTokens: totalEstimatedTokens,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(contextPercent === undefined ? {} : { contextPercent }),
    ...(reservedOutputTokens === undefined ? {} : { reservedOutputTokens }),
    ...(compactionCeiling === undefined ? {} : { compactionCeiling }),
    ...(compactionPercent === undefined ? {} : { compactionPercent }),
    ...(cacheHitRatio === undefined ? {} : { cacheHitRatio }),
    ...(driftCause === undefined ? {} : { driftCause }),
    ...(contextWindow === undefined ? {} : { watermarkStatus: watermark.status }),
    ...(compactState === undefined ? {} : { compactPhase: compactState.phase }),
    ...(compactState?.handoffNotes === undefined ? {} : { handoffNotes: compactState.handoffNotes }),
    updatedAt,
  }

  const summaryDiagnostics = readSummaryDiagnostics(allEvents)
  const requestTrace = readRequestTrace(allEvents)

  return {
    summary,
    ...(compactionStats ? { compactionStats } : {}),
    ...(summaryDiagnostics === undefined ? {} : { summaryDiagnostics }),
    ...(requestTrace === undefined ? {} : { requestTrace }),
    buckets,
    topTools,
    totalEstimatedTokens,
    eventCount: allEvents.length - boundedStart,
  }
}

export function buildContextBreakdownResponse(
  deps: ContextBreakdownDeps,
  requestedSessionId?: string,
): ContextBreakdownResponseDto {
  const detailsById = new Map<string, ContextBreakdownDetailDto>()
  const listed = deps.listSessions().slice(0, MAX_LISTED_SESSIONS)
  for (const session of listed) {
    const detail = analyzeSessionContextBreakdown(session, deps)
    if (detail !== undefined) detailsById.set(detail.summary.sessionId, detail)
  }

  const trimmedReq = requestedSessionId?.trim()
  if (trimmedReq !== undefined && trimmedReq !== '' && !detailsById.has(trimmedReq)) {
    const extra = deps.getSession?.(trimmedReq)
    if (extra !== undefined) {
      const detail = analyzeSessionContextBreakdown(extra, deps)
      if (detail !== undefined) detailsById.set(detail.summary.sessionId, detail)
    }
  }

  const sortedDetails = [...detailsById.values()]
    .sort((left, right) => right.summary.updatedAt - left.summary.updatedAt)
    .slice(0, MAX_LISTED_SESSIONS)
  const sessions = sortedDetails.map(item => item.summary)
  const selected = trimmedReq !== undefined && trimmedReq !== ''
    ? detailsById.get(trimmedReq)
    : sortedDetails[0]

  return {
    sessions,
    ...(selected === undefined ? {} : { selectedSessionId: selected.summary.sessionId, selected }),
  }
}

export function makeContextBreakdownRoute(deps: ContextBreakdownDeps): WebRoute {
  return {
    kind: 'exact',
    path: RUNTIME_CONTEXT_BREAKDOWN_PATH,
    handler: (req: IncomingMessage, res: ServerResponse): void => {
      if (req.method !== 'GET') {
        res.setHeader('allow', 'GET')
        res.writeHead(405, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: 'method not allowed' }))
        return
      }
      try {
        const url = new URL(req.url ?? '/', 'http://dsh.local')
        const sessionId = url.searchParams.get('sessionId') ?? url.searchParams.get('session') ?? undefined
        const payload = buildContextBreakdownResponse(deps, sessionId)
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: true, value: payload }))
      } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error)
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify({ ok: false, error: message }))
      }
    },
  }
}
