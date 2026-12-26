/**
 * Route a local summary once, using only the originating line’s own selection.
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import {
  compactionRoutesImages,
  compactionSkipReason,
  isCompactionRouteTarget,
  isLocalCompactionProvider,
  type LocalCompactionProvider,
  type CompactionPayloadNeeds,
  type CompactionRouteTarget,
  type CompactionSkipReason,
  type CompactionTargetFacts,
} from '../../../shared/compaction-route.ts'

export interface CompactionStreamOptions {
  readonly provider?: string | undefined
  readonly model?: string | undefined
  readonly purpose?: string | undefined
  readonly maxTokens?: number | undefined
  readonly reasoningEffort?: string | undefined
  readonly messages?: readonly CompactionMessage[] | undefined
  readonly tools?: readonly unknown[] | undefined
  readonly sessionId?: string | undefined
  readonly signal?: AbortSignal | undefined
}

export interface CompactionMessage {
  readonly content?: readonly CompactionBlock[] | undefined
}

export interface CompactionBlock {
  readonly type?: string | undefined
}

export interface CompactionChunk {
  readonly type: string
  readonly reason?: { readonly kind?: string | undefined } | undefined
}

export type CompactionStreamListener = (
  options: CompactionStreamOptions,
  next: () => AsyncIterable<CompactionChunk>,
) => AsyncIterable<CompactionChunk>

export interface CompactionModelInfo {
  readonly provider: string
  readonly id: string
  readonly inputModalities?: readonly string[] | undefined
}

/** What the last compaction attempt did, for the settings surface. */
export type CompactionRouteOutcome =
  | {
    readonly kind: 'routed'
    readonly provider: string
    readonly model: string
    readonly at: number
    /** Images the target cannot take inline. */
    readonly imagesProjected: boolean
  }
  | {
    readonly kind: 'fell-back'
    readonly provider: string
    readonly model: string
    readonly at: number
    readonly reason: string
  }
  | {
    readonly kind: 'skipped'
    readonly at: number
    readonly reason: CompactionSkipReason
  }

export interface CompactionRouteDeps {
  readonly stream: (options: CompactionStreamOptions) => AsyncIterable<CompactionChunk>
  readonly readTarget: (provider: LocalCompactionProvider) => CompactionRouteTarget | null
  readonly listModels?: ((provider: string) => Promise<readonly CompactionModelInfo[]>) | undefined
  /** Optional warm-cache probe for the origin session; when warm, rerouting pays a cold cache write. */
  readonly isOriginCacheWarm?: ((options: CompactionStreamOptions) => boolean) | undefined
  /** Dynamic toggle controlling whether warm origin sessions stay on their own model. */
  readonly skipWhenOriginCacheWarm?: (() => boolean) | undefined
  /** Injectable clock for deterministic testing. */
  readonly now?: (() => number) | undefined
}

export interface CompactionRouteContext {
  on?(
    event: 'llm/stream',
    listener: CompactionStreamListener,
    options?: { readonly global?: boolean },
  ): unknown
  logger?: { warn(message: string): void } | undefined
}

export interface CompactionRouteHandle {
  status(): CompactionRouteOutcome | null
  noteDirectRoute(target: CompactionRouteTarget, imagesProjected?: boolean): void
  dispose(): void
}

const MODEL_CACHE_MS = 60_000

/**
 * Install the `llm/stream` listener; undefined when the host exposes no event bus, so
 * installation can be skipped instead of failing the plugin load.
 */
export function installCompactionRoute(
  ctx: CompactionRouteContext,
  deps: CompactionRouteDeps,
): CompactionRouteHandle | undefined {
  const on = ctx.on
  if (typeof on !== 'function') return undefined
  let outcome: CompactionRouteOutcome | null = null
  // Frozen requests can be cloned by another listener. A → B must never chain into B → C or B → A.
  const rerouted = new AsyncLocalStorage<boolean>()
  const directory = new Map<string, { at: number; models: readonly CompactionModelInfo[] }>()

  const clock = deps.now ?? Date.now

  const factsFor = async (target: CompactionRouteTarget): Promise<CompactionTargetFacts> => {
    if (deps.listModels === undefined) return {}
    const now = clock()
    const cached = directory.get(target.provider)
    const models = cached !== undefined && now - cached.at < MODEL_CACHE_MS
      ? cached.models
      : await deps.listModels(target.provider).catch(() => [])
    if (cached === undefined || now - cached.at >= MODEL_CACHE_MS) {
      directory.set(target.provider, { at: now, models })
    }
    const entry = models.find(model => model.id === target.model)
    return entry === undefined ? {} : { modalities: entry.inputModalities }
  }

  const listener: CompactionStreamListener = async function* routeByStream(options, next) {
    if (options.purpose !== 'compaction' || rerouted.getStore() || !isLocalCompactionProvider(options.provider)) return yield* next()
    const target = deps.readTarget(options.provider)
    if (target === null) return yield* next()
    if (target.provider === options.provider && target.model === options.model) return yield* next()
    // When the origin session's prefix cache is still warm, keeping compaction on the
    // origin model reads the cached prefix at discounted rates instead of cold-writing
    // the entire transcript to a different model.
    if (deps.skipWhenOriginCacheWarm?.() === true && deps.isOriginCacheWarm?.(options) === true) {
      outcome = { kind: 'skipped', at: clock(), reason: 'origin-cache-warm' }
      ctx.logger?.warn(
        `[dsh-chatgpt-subscription] compaction kept on ${String(options.provider)}/${String(options.model)}: `
        + `origin-cache-warm (skipped cold reroute to ${target.provider}/${target.model})`,
      )
      return yield* next()
    }
    const facts = await factsFor(target)
    const needs = payloadNeeds(options)
    const skip = compactionSkipReason(facts, needs)
    if (skip !== undefined) {
      outcome = { kind: 'skipped', at: clock(), reason: skip }
      ctx.logger?.warn(
        `[dsh-chatgpt-subscription] compaction kept on ${String(options.provider)}/${String(options.model)}: `
        + `${target.provider}/${target.model} ${skip}`,
      )
      return yield* next()
    }
    const reroutedOptions = withoutOutputCap(options, target)
    const attempt = await rerouted.run(true, () => collect(() => deps.stream(reroutedOptions)))
    if (attempt.ok) {
      outcome = {
        kind: 'routed',
        provider: target.provider,
        model: target.model,
        at: clock(),
        imagesProjected: needs.image && !compactionRoutesImages(facts),
      }
      for (const chunk of attempt.chunks) yield chunk
      return
    }
    outcome = {
      kind: 'fell-back',
      provider: options.provider ?? '',
      model: options.model ?? '',
      at: clock(),
      reason: attempt.reason,
    }
    ctx.logger?.warn(
      `[dsh-chatgpt-subscription] compaction fell back to ${String(options.provider)}/${String(options.model)}: `
      + `${target.provider}/${target.model} failed with ${attempt.reason}`,
    )
    return yield* next()
  }

  const dispose = on('llm/stream', listener, { global: true })
  return {
    status: () => outcome,
    noteDirectRoute: (target, imagesProjected = false) => {
      if (!isCompactionRouteTarget(target)) return
      outcome = {
        kind: 'routed',
        provider: target.provider,
        model: target.model,
        at: clock(),
        imagesProjected,
      }
    },
    dispose: () => {
      rerouted.disable()
      if (typeof dispose === 'function') dispose()
    },
  }
}

/** Read whether the payload carries an image or video block. */
export function payloadNeeds(options: CompactionStreamOptions): CompactionPayloadNeeds {
  let image = false
  let video = false
  for (const message of options.messages ?? []) {
    for (const block of message.content ?? []) {
      if (block.type === 'image') image = true
      else if (block.type === 'video') video = true
    }
  }
  return { image, video }
}

/** Build a detached request for the target: same conversation, no source output cap or reasoning effort. */
export function withoutOutputCap(
  options: CompactionStreamOptions,
  target: CompactionRouteTarget,
): CompactionStreamOptions {
  const { maxTokens: _dropped, reasoningEffort: _droppedEffort, ...rest } = options
  return { ...rest, provider: target.provider, model: target.model }
}

type CollectResult =
  | { readonly ok: true; readonly chunks: readonly CompactionChunk[] }
  | { readonly ok: false; readonly reason: string }

/**
 * Run one attempt to completion and keep its chunks only on a clean finish. The
 * stream opens inside the try, because an adapter can reject before yielding
 * (exhausted quota, rejected credential) and that refusal must release the router.
 */
async function collect(open: () => AsyncIterable<CompactionChunk>): Promise<CollectResult> {
  const chunks: CompactionChunk[] = []
  let finishKind: string | undefined
  try {
    for await (const chunk of open()) {
      chunks.push(chunk)
      if (chunk.type === 'finish') finishKind = chunk.reason?.kind
    }
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) }
  }
  if (finishKind === undefined) return { ok: false, reason: 'the stream ended without a finish chunk' }
  if (finishKind === 'error' || finishKind === 'aborted') return { ok: false, reason: finishKind }
  return { ok: true, chunks }
}
