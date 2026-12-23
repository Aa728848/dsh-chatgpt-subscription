/**
 * Tool-result pruner loader row, forked from the official pruner. It keeps the frozen
 * replacement contract but skips prefix-caching providers, where rewriting history costs
 * more than the pruning saves; a host-level guard enforces the same rule across presets.
 */
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import z from '@deepseek-ai/schemastery'
import { codexRemoteCompactionEnabled } from '../host/providers/codex-chatgpt/codex-remote-compaction.ts'
import type { ResultReferenceStore } from '../host/runtime/cache-warmup/contracts.ts'
import { isDeepSeekV41FlashSession } from '../host/runtime/deepseek-v41-flash/match.ts'
import { isOpenModelSessionPrefixCacheProtected } from '../host/runtime/open-models/profiles.ts'


/** Replacement marker for removed text; byte-identical to the official pruner. */
export const PRUNE_MARKER = '\n\n[... tool result middle pruned ...]\n\n'

/** Low-friction defaults for coding-agent tool output; byte-identical to the official values. */
export const DEFAULTS: ResolvedConfig = deepFreeze({
  thresholdChars: 8192,
  headChars: 4096,
  tailChars: 1024,
})

/**
 * Providers skipped for the whole session: rewriting a historical tool result invalidates
 * their content-prefix cache from that point, costing more than pruning saves. The list can
 * be replaced through `skipProviders`; an empty array restores pruning everywhere.
 */
export const DEFAULT_SKIP_PROVIDERS: readonly string[] = deepFreeze([
  'kimi-code',
  'minimax-code',
  'qianwen-token-plan',
  // Other cache-prefix providers kept out by default: GLM Coding Plan, Step Code, Ollama,
  // Claude API, Copilot, Ark, plan/relay lines, Qoder, and ChatGPT API. Claude API also
  // rejects later thinking blocks once an earlier block is rewritten.
  'glm-coding-plan',
  'step-code',
  'ollama',
  'claude-api',
  'claude',
  'claude-subscription',
  'copilot',
  'volcengine-ark',
  'qianfan-token-plan',
  'longcat',
  'xiaomi-mimo',
  'tencent-tokenhub',
  'alibaba-token-plan',
  'opencode-go',
  'opencode-zen',
  'relayone',
  'command-code',
  'cline-pass',
  'opendesign',
  'workbuddy-subscription',
  'grok',
  'sub2api',
  'codearts',
  'qoder',
  'chatgpt-api',
  'vercel-token-pass',
  // Built-in DSH official prefix-cache providers: rewriting history mid-session invalidates
  // their server-side prefix cache (and breaks Anthropic thinking signatures).
  'anthropic',
  'openai',
  'deepseek',
  'deepseek-account',
  'gemini',
  'google',
  'moonshot',
  'kimi',
  'minimax',
])


export interface ToolResultPruneConfig {
  thresholdChars?: number
  headChars?: number
  tailChars?: number
  /**
   * Provider ids skipped for the whole session (defaults to `DEFAULT_SKIP_PROVIDERS`). Accepted
   * beside the official numeric options, so an official config can be reused unchanged.
   */
  skipProviders?: readonly string[]
}

export interface ResolvedConfig {
  readonly thresholdChars: number
  readonly headChars: number
  readonly tailChars: number
}

export interface PrunedEntry {
  readonly originalSeq: number
  readonly replacementSeq: number
  readonly callId: string
  readonly charsBefore: number
  readonly charsAfter: number
  /** Present when the full text was preserved in a ref store before replacing the middle. */
  readonly refId?: string
}

export interface PruneResult {
  readonly pruned: readonly PrunedEntry[]
  readonly charsRemoved: number
}

export interface LosslessPruneOptions {
  /** Optional reference store used to persist full tool output before replacing the middle. */
  readonly refStore?: Pick<ResultReferenceStore, 'put'>
  /** Explicit session id override for ref ownership; falls back to session header/id. */
  readonly sessionId?: string
  /**
   * Optional seq filter (e.g. deferred batch pruning keeping the most recent N turns intact).
   * Return `false` to skip pruning a candidate seq.
   */
  readonly includeSeq?: (seq: number, event: SessionEventLike) => boolean
  /**
   * Bypass provider prefix-cache skip checks only when the caller has already verified
   * the cache window is cold/expired and the provider has no thinking-signature constraint.
   */
  readonly bypassProviderSkip?: boolean
}

/** Format a lossless middle-replacement marker pointing back to the stored `ref://` copy. */
export function formatLosslessPruneMarker(
  refId: string,
  omittedChars: number,
  totalChars: number,
): string {
  const safeOmitted = Math.max(0, Math.floor(omittedChars))
  const safeTotal = Math.max(safeOmitted, Math.floor(totalChars))
  return `\n\n[... ${safeOmitted} of ${safeTotal} chars offloaded to ${refId}; read back via cache_warmup_result(action:"page", refId:"${refId}") ...]\n\n`
}

/**
 * Service name contract: the host-level guard looks the instance up by this name in both
 * `ctx.reflect.store` and `agent.ctx.get()`, so it is exported once.
 */
export const PRUNER_SERVICE_NAME = 'toolResultPruner'

const CONFIG_KEYS: ReadonlySet<string> = new Set([
  'thresholdChars',
  'headChars',
  'tailChars',
  'skipProviders',
])


export interface ToolResultMessageLike {
  readonly content?: readonly ContentBlock[]
  readonly source?: { readonly callId?: unknown }
  readonly [key: string]: unknown
}

export interface SessionEventLike {
  readonly type?: string
  readonly seq?: number
  readonly data?: unknown
}

export interface SessionSurfaceLike {
  readonly nodes?: readonly number[]
}

export interface SessionLike {
  readonly id?: unknown
  readonly header?: { readonly id?: unknown }
  readonly surface?: SessionSurfaceLike
  eventAt(seq: number): SessionEventLike | undefined
  deriveEventMessage(event: SessionEventLike): unknown
  append(type: string, data: unknown, options?: unknown): { readonly seq: number }
}

interface ProviderReadableSession {
  requestHeader?: () => { config?: { provider?: unknown } } | undefined
  provider?: unknown
}


/**
 * Local deep freeze: semantics match the harness helper, but the package is not a direct
 * dependency. Freezes the value and every object child, returning the same reference.
 */
function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.getOwnPropertyNames(value)) {
    const child = (value as Record<string, unknown>)[key]
    if (child !== null && typeof child === 'object') deepFreeze(child)
  }
  return value
}

/** Zero-allocation Unicode code-point counter matching `Array.from(text).length`. */
export function codePointLength(text: string): number {
  let count = 0
  const len = text.length
  for (let i = 0; i < len; i++) {
    const c = text.charCodeAt(i)
    if (c >= 0xd800 && c <= 0xdbff && i + 1 < len) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) i += 1
    }
    count += 1
  }
  return count
}

/** Convert a code-point offset in `[0, codePointLength(text)]` to a UTF-16 index without array allocation. */
function utf16OffsetForCodePoint(text: string, targetCp: number): number {
  if (targetCp <= 0) return 0
  let cp = 0
  let i = 0
  const len = text.length
  while (i < len && cp < targetCp) {
    const c = text.charCodeAt(i)
    i += c >= 0xd800 && c <= 0xdbff && i + 1 < len && text.charCodeAt(i + 1) >= 0xdc00 && text.charCodeAt(i + 1) <= 0xdfff ? 2 : 1
    cp += 1
  }
  return i
}

/**
 * Validate the character-budget config exactly like the official implementation: unknown
 * keys, non-positive thresholds, negative head/tail sizes or a marker that cannot fit throw.
 */
export function resolveConfig(config: ToolResultPruneConfig = {}): ResolvedConfig {
  for (const key of Object.keys(config)) {
    if (!CONFIG_KEYS.has(key)) {
      throw new Error(
        `ToolResultPruneConfig: unknown key "${key}" `
        + '(allowed: thresholdChars, headChars, tailChars, skipProviders)',
      )
    }
  }

  const resolved: ResolvedConfig = {
    thresholdChars: config.thresholdChars ?? DEFAULTS.thresholdChars,
    headChars: config.headChars ?? DEFAULTS.headChars,
    tailChars: config.tailChars ?? DEFAULTS.tailChars,
  }
  assertPositiveInteger('thresholdChars', resolved.thresholdChars)
  assertNonNegativeInteger('headChars', resolved.headChars)
  assertNonNegativeInteger('tailChars', resolved.tailChars)

  const emittedChars = resolved.headChars
    + codePointLength(PRUNE_MARKER)
    + resolved.tailChars
  if (emittedChars > resolved.thresholdChars) {
    throw new Error(
      `ToolResultPruneConfig: headChars + marker + tailChars (${emittedChars}) `
      + `must be at most thresholdChars (${resolved.thresholdChars})`,
    )
  }
  return deepFreeze(structuredClone(resolved))
}

export function resolveSkipProviders(skipProviders?: readonly string[]): ReadonlySet<string> {
  const source = skipProviders ?? DEFAULT_SKIP_PROVIDERS
  return new Set(source)
}

let defaultSkipProviderSet: ReadonlySet<string> | undefined

function defaultSkipProviders(): ReadonlySet<string> {
  defaultSkipProviderSet ??= new Set(DEFAULT_SKIP_PROVIDERS)
  return defaultSkipProviderSet
}

/** Read the session provider from `requestHeader().config.provider`, then the flat field. */
export function readSessionProvider(session: unknown): string | undefined {
  if (session === null || typeof session !== 'object') return undefined
  const candidate = session as ProviderReadableSession
  if (typeof candidate.requestHeader === 'function') {
    try {
      const provider = candidate.requestHeader()?.config?.provider
      if (typeof provider === 'string' && provider.length > 0) return provider
    } catch {
      // An older host has no request header, or it is unreadable before settlement: use the flat field.
    }
  }
  const flat = candidate.provider
  if (typeof flat === 'string' && flat.length > 0) return flat
  return undefined
}

/** Skip the whole session when its provider is in the skip set; no event is read or written. */
export function shouldSkipPruningForSession(
  session: unknown,
  skipProviders: ReadonlySet<string> = defaultSkipProviders(),
  skipDeepSeekV41Flash: boolean = skipProviders === defaultSkipProviderSet,
  skipOpenModels: boolean = skipProviders === defaultSkipProviderSet,
): boolean {
  const provider = readSessionProvider(session)
  if (provider !== undefined) {
    if (provider === 'codex-chatgpt' && codexRemoteCompactionEnabled()) return true
    if (skipProviders.has(provider)) return true
  }
  if (skipDeepSeekV41Flash && isDeepSeekV41FlashSession(session)) return true
  if (skipOpenModels && isOpenModelSessionPrefixCacheProtected(session)) return true
  return false
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`ToolResultPruneConfig: ${name} (${value}) must be a positive integer`)
  }
}

function assertNonNegativeInteger(name: string, value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`ToolResultPruneConfig: ${name} (${value}) must be a non-negative integer`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readEventMessage(event: SessionEventLike): ToolResultMessageLike | undefined {
  const data = event.data
  if (!isRecord(data)) return undefined
  const message = data['message']
  if (!isRecord(message)) return undefined
  return message as ToolResultMessageLike
}

function readSessionId(session: SessionLike, override?: string): string | undefined {
  if (typeof override === 'string' && override.trim().length > 0) return override.trim()
  if (isRecord(session.header) && typeof session.header.id === 'string' && session.header.id.trim().length > 0) {
    return session.header.id.trim()
  }
  if (typeof session.id === 'string' && session.id.trim().length > 0) return session.id.trim()
  return undefined
}

function joinTextBlocks(blocks: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of blocks) {
    if (block.type === 'text') parts.push(block.text)
  }
  return parts.join('\n')
}

function containsRefHandle(blocks: readonly ContentBlock[]): boolean {
  for (const block of blocks) {
    if (block.type === 'text' && block.text.includes('ref://')) return true
  }
  return false
}

function readToolName(event: SessionEventLike, message: ToolResultMessageLike | undefined): string | undefined {
  const data = isRecord(event.data) ? event.data : undefined
  if (typeof data?.['name'] === 'string' && data['name'].length > 0) return data['name']
  const src = isRecord(message?.source) ? message.source as Record<string, unknown> : undefined
  if (typeof src?.['toolName'] === 'string' && src['toolName'].length > 0) return src['toolName']
  return undefined
}

function readCallId(event: SessionEventLike, message: ToolResultMessageLike | undefined): string {
  const fromEvent = readEventMessage(event)?.source?.callId
  const fromMessage = message?.source?.callId
  const raw = fromEvent ?? fromMessage
  if (typeof raw === 'string') return raw
  if (raw === undefined || raw === null) return ''
  return String(raw)
}


/**
 * Deterministic, model-free tool-result pruning. The differences from the official service are
 * a provider check before any read and structural token-meter lookup, so hosts without a
 * meter still prune.
 */
export class ToolResultPruner extends Service {
  /**
   * A meter prices every shadowed node. Declared as an injection so a real host supplies it, but
   * read structurally so a directly constructed instance (tests, host-built) still works.
   */
  static inject = ['tokenMeter']

  static Config: z<ToolResultPruneConfig> = z.object({
    thresholdChars: z.number().step(1).min(1).default(DEFAULTS.thresholdChars),
    headChars: z.number().step(1).min(0).default(DEFAULTS.headChars),
    tailChars: z.number().step(1).min(0).default(DEFAULTS.tailChars),
  })

  readonly config: ResolvedConfig

  readonly skipProviders: ReadonlySet<string>

  // Default skip sets cover V4.1 Flash and the main open-weight families to protect prefix caches.
  readonly skipDeepSeekV41Flash: boolean

  readonly skipOpenModels: boolean

  constructor(ctx: Context, config: ToolResultPruneConfig = {}) {
    super(ctx, PRUNER_SERVICE_NAME)
    this.config = resolveConfig(config)
    this.skipProviders = resolveSkipProviders(config.skipProviders)
    this.skipDeepSeekV41Flash = config.skipProviders === undefined
    this.skipOpenModels = config.skipProviders === undefined
  }

  measureContent(blocks: readonly ContentBlock[]): number {
    let chars = 0
    for (const block of blocks) {
      if (block.type === 'text') chars += codePointLength(block.text)
    }
    return chars
  }

  /**
   * Replace an over-budget text middle with the marker while preserving rich block order. Slices
   * count Unicode code points, so surrogate pairs stay intact even when graphemes split.
   * `limits` replaces the configured budgets for this call only and is validated like plugin config.
   */
  pruneContent(
    blocks: readonly ContentBlock[],
    limits?: { thresholdChars: number; headChars: number; tailChars: number },
  ): ContentBlock[] | null {
    const config = limits === undefined ? this.config : resolveConfig(limits)
    return this.pruneContentWithCounts(blocks, config)?.content ?? null
  }

  /**
   * Lossless variant of `pruneContent`: replaces the middle with a marker carrying a `ref://`
   * handle so the model can page back any omitted slice via `cache_warmup_result`.
   */
  pruneContentWithRef(blocks: readonly ContentBlock[], refId: string): ContentBlock[] | null {
    return this.pruneContentWithCounts(blocks, this.config, refId)?.content ?? null
  }

  private pruneContentWithCounts(
    blocks: readonly ContentBlock[],
    config: ResolvedConfig = this.config,
    refId?: string,
  ): { content: ContentBlock[]; charsBefore: number; charsAfter: number } | null {
    const blockLengths = new Array<number>(blocks.length)
    let totalChars = 0
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!
      const len = b.type === 'text' ? codePointLength(b.text) : 0
      blockLengths[i] = len
      totalChars += len
    }
    if (totalChars <= config.thresholdChars) return null

    let effectiveHead = config.headChars
    let effectiveTail = config.tailChars
    let activeMarker = PRUNE_MARKER
    let markerLen = codePointLength(activeMarker)
    if (refId !== undefined) {
      const estimatedOmitted = Math.max(1, totalChars - effectiveHead - effectiveTail)
      activeMarker = formatLosslessPruneMarker(refId, estimatedOmitted, totalChars)
      markerLen = codePointLength(activeMarker)
      // Converge in at most 2 passes so digit-length growth (e.g. 999 -> 1005)
      // when shrinking head/tail can never push the result over thresholdChars.
      for (let pass = 0; pass < 2; pass++) {
        const overflow = effectiveHead + markerLen + effectiveTail - config.thresholdChars
        if (overflow <= 0) break
        const shrinkTail = Math.min(effectiveTail, Math.ceil(overflow / 2))
        effectiveTail -= shrinkTail
        const remaining = overflow - shrinkTail
        effectiveHead = Math.max(0, effectiveHead - remaining)
        const recalculatedOmitted = Math.max(1, totalChars - effectiveHead - effectiveTail)
        activeMarker = formatLosslessPruneMarker(refId, recalculatedOmitted, totalChars)
        markerLen = codePointLength(activeMarker)
      }
      if (effectiveHead + markerLen + effectiveTail > config.thresholdChars || effectiveHead + markerLen + effectiveTail >= totalChars) {
        // Extremely tiny custom threshold: fall back to the compact official marker.
        effectiveHead = config.headChars
        effectiveTail = config.tailChars
        activeMarker = PRUNE_MARKER
        markerLen = codePointLength(activeMarker)
      }
    }

    const removedStart = effectiveHead
    const removedEnd = totalChars - effectiveTail
    const pruned: ContentBlock[] = []
    let consumed = 0
    let charsAfter = 0
    let markerInserted = false

    for (let i = 0; i < blocks.length; i++) {
      const block = blocks[i]!
      if (block.type !== 'text') {
        pruned.push(block)
        continue
      }

      const cpLen = blockLengths[i]!
      const blockStart = consumed
      const blockEnd = blockStart + cpLen
      const headEnd = Math.min(cpLen, Math.max(0, removedStart - blockStart))
      const tailStart = Math.min(cpLen, Math.max(0, removedEnd - blockStart))
      const intersectsRemoved = blockStart < removedEnd && blockEnd > removedStart
      const marker = intersectsRemoved && !markerInserted ? activeMarker : ''
      if (marker.length > 0) markerInserted = true
      const headText = headEnd === 0 ? '' : headEnd === cpLen ? block.text : block.text.slice(0, utf16OffsetForCodePoint(block.text, headEnd))
      const tailText = tailStart >= cpLen ? '' : tailStart === 0 ? block.text : block.text.slice(utf16OffsetForCodePoint(block.text, tailStart))
      const text = headText + marker + tailText
      if (text.length > 0) {
        pruned.push({ ...block, text })
        charsAfter += headEnd + (marker.length > 0 ? markerLen : 0) + (cpLen - tailStart)
      }
      consumed = blockEnd
    }

    if (!markerInserted) throw new Error('tool-result prune: failed to locate the removed text span')
    if (charsAfter > config.thresholdChars || charsAfter >= totalChars) {
      throw new Error('tool-result prune: replacement must be smaller and within threshold')
    }
    return { content: pruned, charsBefore: totalChars, charsAfter }
  }

  /**
   * Prune every over-budget tool result from the stable surface. Provider skip runs first, so a
   * cache-prefix session never has an event read or appended; each replacement keeps all event
   * data except content and shadows the original node for replay.
   */
  pruneSession(session: SessionLike): PruneResult {
    if (shouldSkipPruningForSession(session, this.skipProviders, this.skipDeepSeekV41Flash, this.skipOpenModels)) {
      return { pruned: [], charsRemoved: 0 }
    }

    const candidates: Array<{ seq: number; event: SessionEventLike }> = []
    for (const seq of [...(session.surface?.nodes ?? [])]) {
      const event = session.eventAt(seq)
      if (event?.type === 'tool/result') candidates.push({ seq, event })
    }

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event } of candidates) {
      const original = session.deriveEventMessage(event) as ToolResultMessageLike
      const result = this.pruneContentWithCounts(original.content ?? [], this.config)
      if (result === null) continue
      const { content, charsBefore, charsAfter } = result
      const message: ToolResultMessageLike = Object.freeze({
        ...original,
        content: Object.freeze([...content]),
      })
      const data = isRecord(event.data) ? event.data : {}
      // Price and replacement events are appended adjacently, so a pure consumer can subtract in log order.
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: this.estimateMessageTokens(original),
      })
      const replacement = session.append('tool/result', {
        ...data,
        message,
      }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: readCallId(event, original),
        charsBefore,
        charsAfter,
      })
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  /**
   * Lossless session pruner: when a `refStore` and valid session id are available, persists each
   * oversized tool output to `ref://<session>/<sha256>` before replacing the middle with a
   * recoverable handle preview. Falls back to standard deterministic pruning if storage fails.
   */
  async pruneSessionLossless(
    session: SessionLike,
    options: LosslessPruneOptions = {},
  ): Promise<PruneResult> {
    if (
      options.bypassProviderSkip !== true
      && shouldSkipPruningForSession(session, this.skipProviders, this.skipDeepSeekV41Flash, this.skipOpenModels)
    ) {
      return { pruned: [], charsRemoved: 0 }
    }

    const sessionId = readSessionId(session, options.sessionId)
    const candidates: Array<{ seq: number; event: SessionEventLike }> = []
    for (const seq of [...(session.surface?.nodes ?? [])]) {
      const event = session.eventAt(seq)
      if (event?.type !== 'tool/result') continue
      if (options.includeSeq !== undefined && !options.includeSeq(seq, event)) continue
      candidates.push({ seq, event })
    }

    const pruned: PrunedEntry[] = []
    let charsRemoved = 0
    for (const { seq, event } of candidates) {
      const original = session.deriveEventMessage(event) as ToolResultMessageLike
      const blocks = original.content ?? []
      if (containsRefHandle(blocks)) continue
      if (this.measureContent(blocks) <= this.config.thresholdChars) continue

      let storedRefId: string | undefined
      if (options.refStore !== undefined && sessionId !== undefined) {
        const rawText = joinTextBlocks(blocks)
        if (rawText.length > 0) {
          try {
            const toolName = readToolName(event, original)
            const stored = await options.refStore.put({
              sessionId,
              content: rawText,
              ...(toolName === undefined ? {} : { toolName }),
            })
            if (typeof stored.refId === 'string' && stored.refId.length > 0) {
              storedRefId = stored.refId
            }
          } catch {
            // Storage failure degrades to deterministic middle pruning rather than dropping the pass.
            storedRefId = undefined
          }
        }
      }

      const result = this.pruneContentWithCounts(blocks, this.config, storedRefId)
      if (result === null) continue
      const { content, charsBefore, charsAfter } = result
      const message: ToolResultMessageLike = Object.freeze({
        ...original,
        content: Object.freeze([...content]),
      })
      const data = isRecord(event.data) ? event.data : {}
      session.append('compaction/prune', {
        shadowedRange: { start: seq, end: seq },
        shadowedSeqs: [seq],
        shadowedTokenCount: this.estimateMessageTokens(original),
      })
      const replacement = session.append('tool/result', {
        ...data,
        message,
      }, {
        surfaceOp: { op: 'replace', startSeq: seq, endSeq: seq },
        sourceEventSeqs: [seq],
      })
      pruned.push({
        originalSeq: seq,
        replacementSeq: replacement.seq,
        callId: readCallId(event, original),
        charsBefore,
        charsAfter,
        ...(storedRefId === undefined ? {} : { refId: storedRefId }),
      })
      charsRemoved += charsBefore - charsAfter
    }
    return { pruned, charsRemoved }
  }

  /** Estimate a message's price with the host meter; a missing or different-shaped meter counts as 0. */
  private estimateMessageTokens(message: unknown): number {
    try {
      const meter = (this.ctx as unknown as {
        tokenMeter?: { estimateMessage?: (subject: unknown) => number }
      }).tokenMeter
      const estimate = meter?.estimateMessage?.(message)
      if (typeof estimate === 'number' && Number.isFinite(estimate)) return estimate
    } catch {
      // No meter, or a generation with a different shape: count 0 and keep pruning.
    }
    return 0
  }
}

export default ToolResultPruner
