import { describe, expect, it } from 'vitest'
import { CONTROLLED_ROUTE_PROVIDERS } from '../../src/host/common/model-request-control.ts'
import {
  compactionTargetFor,
  LOCAL_COMPACTION_PROVIDERS,
  compactionRoutesImages,
  compactionSkipReason,
} from '../../src/shared/compaction-route.ts'
import {
  installCompactionRoute,
  payloadNeeds,
  withoutOutputCap,
  type CompactionChunk,
  type CompactionModelInfo,
  type CompactionRouteContext,
  type CompactionStreamListener,
  type CompactionStreamOptions,
} from '../../src/host/runtime/compaction-route/index.ts'

const TARGET = { provider: 'other-line', model: 'cheap-model' }
const SESSION = { provider: 'kimi-code', model: 'k3.1-pro' }

const OK_FINISH: CompactionChunk = { type: 'finish', reason: { kind: 'stop' } }
const TEXT_CHUNK: CompactionChunk = { type: 'text-delta' }

async function* chunks(...items: CompactionChunk[]): AsyncIterable<CompactionChunk> {
  for (const item of items) yield item
}

interface Harness {
  readonly ctx: CompactionRouteContext
  readonly warnings: string[]
  listener(): CompactionStreamListener
}

function harness(): Harness {
  let listener: CompactionStreamListener | undefined
  const warnings: string[] = []
  const ctx: CompactionRouteContext = {
    on: (_event, registered) => {
      listener = registered
      return () => { listener = undefined }
    },
    logger: { warn: (message) => warnings.push(message) },
  }
  return {
    ctx,
    warnings,
    listener: () => {
      if (listener === undefined) throw new Error('the router registered no llm/stream listener')
      return listener
    },
  }
}

function compactionOptions(overrides: Partial<CompactionStreamOptions> = {}): CompactionStreamOptions {
  return {
    provider: SESSION.provider,
    model: SESSION.model,
    purpose: 'compaction',
    maxTokens: 65_536,
    sessionId: 'session-1',
    messages: [{ content: [{ type: 'text' }] }],
    ...overrides,
  }
}

async function collect(stream: AsyncIterable<CompactionChunk>): Promise<CompactionChunk[]> {
  const out: CompactionChunk[] = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

function install(options: {
  target?: { provider: string; model: string } | null
  models?: readonly CompactionModelInfo[]
  attempt?: () => AsyncIterable<CompactionChunk>
  readTarget?: (provider: string) => typeof TARGET | null
}) {
  const probe = harness()
  const issued: CompactionStreamOptions[] = []
  const handle = installCompactionRoute(probe.ctx, {
    stream: (request) => {
      issued.push(request)
      return options.attempt === undefined
        ? chunks(TEXT_CHUNK, OK_FINISH)
        : options.attempt()
    },
    listModels: async () => options.models ?? [],
    readTarget: options.readTarget ?? (source => source === SESSION.provider ? options.target ?? null : null),
  })
  return { probe, handle, issued }
}

describe('compaction capability rules', () => {
  it('treats an undisclosed modality list as unknown rather than negative', () => {
    expect(compactionSkipReason({}, { image: true, video: true })).toBeUndefined()
  })

  it('refuses video on a target that discloses no video support', () => {
    expect(compactionSkipReason({ modalities: ['text', 'image'] }, { image: false, video: true }))
      .toBe('target-accepts-no-video')
  })

  it('accepts video on a target that declares it', () => {
    expect(compactionSkipReason({ modalities: ['text', 'image', 'video'] }, { image: false, video: true }))
      .toBeUndefined()
  })

  it('keeps an image-only payload admissible: the harness projects images for text models', () => {
    expect(compactionSkipReason({ modalities: ['text'] }, { image: true, video: false })).toBeUndefined()
    expect(compactionRoutesImages({ modalities: ['text'] })).toBe(false)
    expect(compactionRoutesImages({ modalities: undefined })).toBe(true)
  })

  it('reads the blocks the payload actually carries', () => {
    expect(payloadNeeds({ messages: [{ content: [{ type: 'text' }] }] })).toEqual({ image: false, video: false })
    expect(payloadNeeds({ messages: [{ content: [{ type: 'image' }] }] })).toEqual({ image: true, video: false })
    expect(payloadNeeds({ messages: [{ content: [{ type: 'video' }] }] })).toEqual({ image: false, video: true })
    expect(payloadNeeds({})).toEqual({ image: false, video: false })
  })

  it('drops the host output cap and source reasoningEffort while keeping everything else', () => {
    const options = compactionOptions({ reasoningEffort: 'xhigh' })
    const routed = withoutOutputCap(options, TARGET)
    expect(routed).not.toHaveProperty('maxTokens')
    expect(routed).not.toHaveProperty('reasoningEffort')
    expect(routed.provider).toBe(TARGET.provider)
    expect(routed.model).toBe(TARGET.model)
    expect(routed.messages).toEqual(options.messages)
  })
})

describe('compaction routing listener', () => {
  const native = ['codex-chatgpt', 'chatgpt-api', 'claude-api', 'relayone', 'sub2api']
  it('covers all registered local sources and excludes every native compaction line', () => {
    expect([...LOCAL_COMPACTION_PROVIDERS].sort()).toEqual(CONTROLLED_ROUTE_PROVIDERS.filter(id => !native.includes(id)).sort())
    expect([...LOCAL_COMPACTION_PROVIDERS]).toContain('doubao-work')
  })
  it.each([...native, 'unknown', ''])('does not read any setting or send a second request for %s', async provider => {
    const reads: string[] = []
    const { probe, issued } = install({ readTarget: id => { reads.push(id); return TARGET } })
    await collect(probe.listener()!(compactionOptions({ provider }), () => chunks(OK_FINISH)))
    expect(reads).toEqual([])
    expect(issued).toEqual([])
  })
  it.each(LOCAL_COMPACTION_PROVIDERS)('resolves only the selected local source %s', async provider => {
    const prefs = { compactionRoute: SESSION, compactionRoutes: { [provider]: TARGET } }
    const { probe, issued } = install({ readTarget: id => compactionTargetFor(prefs, id) })
    await collect(probe.listener()!(compactionOptions({ provider, model: 'origin' }), () => chunks(OK_FINISH)))
    expect(issued.map(({ provider, model }) => ({ provider, model }))).toEqual([provider === SESSION.provider ? SESSION : TARGET])
  })
  it('does not follow a reverse mapping when an inner stream is cloned', async () => {
    const probe = harness()
    const calls: string[] = []
    const handle = installCompactionRoute(probe.ctx, {
      readTarget: id => id === 'kimi-code' ? { provider: 'minimax-code', model: 'secondary' } : SESSION,
      stream: req => {
        calls.push(req.provider!)
        if (calls.length > 1) throw new Error('reroute loop')
        return probe.listener()!({ ...req }, () => chunks(TEXT_CHUNK, OK_FINISH))
      },
    })
    const seen = await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(calls).toEqual(['minimax-code'])
    expect(seen).toEqual([TEXT_CHUNK, OK_FINISH])
    handle?.dispose()
  })

  it('leaves a conversation turn alone', async () => {
    const { probe, issued } = install({ target: TARGET })
    const seen = await collect(probe.listener()!(compactionOptions({ purpose: undefined }), () => chunks(OK_FINISH)))
    expect(seen).toEqual([OK_FINISH])
    expect(issued).toHaveLength(0)
  })

  it('leaves a compaction alone until a target is configured', async () => {
    const { probe, issued, handle } = install({ target: null })
    await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(issued).toHaveLength(0)
    expect(handle?.status()).toBeNull()
  })

  it('leaves a compaction alone when the target is the conversation model', async () => {
    const { probe, issued } = install({ target: SESSION })
    await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(issued).toHaveLength(0)
  })

  it('re-routes the summary to the configured target without the output cap or source reasoningEffort', async () => {
    const { probe, issued, handle } = install({ target: TARGET })
    const seen = await collect(probe.listener()!(
      compactionOptions({ reasoningEffort: 'xhigh' }),
      () => chunks({ type: 'finish', reason: { kind: 'error' } }),
    ))
    expect(issued).toHaveLength(1)
    expect(issued[0]).toMatchObject({ provider: TARGET.provider, model: TARGET.model })
    expect(issued[0]).not.toHaveProperty('maxTokens')
    expect(issued[0]).not.toHaveProperty('reasoningEffort')
    expect(seen).toEqual([TEXT_CHUNK, OK_FINISH])
    expect(handle?.status()).toMatchObject({ kind: 'routed', provider: TARGET.provider, model: TARGET.model })
  })

  it('keeps the source reasoningEffort when warm cache skips rerouting or rerouting falls back', async () => {
    const warmProbe = harness()
    const warmPassed: CompactionStreamOptions[] = []
    const warmHandle = installCompactionRoute(warmProbe.ctx, {
      readTarget: source => source === SESSION.provider ? TARGET : null,
      stream: () => chunks(TEXT_CHUNK, OK_FINISH),
      skipWhenOriginCacheWarm: () => true,
      isOriginCacheWarm: () => true,
    })!
    await collect(warmProbe.listener()!(
      compactionOptions({ reasoningEffort: 'high' }),
      () => {
        warmPassed.push(compactionOptions({ reasoningEffort: 'high' }))
        return chunks(OK_FINISH)
      },
    ))
    expect(warmHandle.status()).toMatchObject({ kind: 'skipped', reason: 'origin-cache-warm' })
    expect(warmPassed[0]?.reasoningEffort).toBe('high')
    warmHandle.dispose()

    const fallbackProbe = harness()
    const fallbackIssued: CompactionStreamOptions[] = []
    const fallbackOptions = compactionOptions({ reasoningEffort: 'high' })
    let seenByNext: CompactionStreamOptions | undefined
    const fallbackHandle = installCompactionRoute(fallbackProbe.ctx, {
      readTarget: source => source === SESSION.provider ? TARGET : null,
      stream: (request) => {
        fallbackIssued.push(request)
        return chunks({ type: 'finish', reason: { kind: 'error' } })
      },
    })!
    await collect(fallbackProbe.listener()!(
      fallbackOptions,
      () => {
        seenByNext = fallbackOptions
        return chunks(OK_FINISH)
      },
    ))
    expect(fallbackIssued[0]).not.toHaveProperty('reasoningEffort')
    expect(seenByNext?.reasoningEffort).toBe('high')
    expect(fallbackHandle.status()).toMatchObject({ kind: 'fell-back', provider: SESSION.provider })
    fallbackHandle.dispose()
  })

  it('falls back to the conversation model when the target finishes with an error', async () => {
    const { probe, handle } = install({
      target: TARGET,
      attempt: () => chunks({ type: 'finish', reason: { kind: 'error' } }),
    })
    const seen = await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(seen).toEqual([OK_FINISH])
    expect(handle?.status()).toMatchObject({ kind: 'fell-back', reason: 'error', provider: SESSION.provider })
  })

  it('discards a partial summary and falls back', async () => {
    const { probe, handle } = install({
      target: TARGET,
      attempt: () => chunks(TEXT_CHUNK, { type: 'finish', reason: { kind: 'error' } }),
    })
    const seen = await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(seen).toEqual([OK_FINISH])
    expect(handle?.status()).toMatchObject({ kind: 'fell-back' })
  })

  it('falls back when the target throws before streaming', async () => {
    const { probe, handle } = install({
      target: TARGET,
      attempt: () => { throw new Error('quota exhausted') },
    })
    const seen = await collect(probe.listener()!(compactionOptions(), () => chunks(OK_FINISH)))
    expect(seen).toEqual([OK_FINISH])
    expect(handle?.status()).toMatchObject({ kind: 'fell-back', reason: 'quota exhausted' })
  })

  it('leaves a compaction on another line alone even when a target is configured', async () => {
    const { probe, issued, handle } = install({ target: TARGET })
    const seen = await collect(probe.listener()!(
      compactionOptions({ provider: 'minimax-code', model: 'other-model' }),
      () => chunks(OK_FINISH),
    ))
    expect(seen).toEqual([OK_FINISH])
    expect(issued).toHaveLength(0)
    expect(handle?.status()).toBeNull()
  })

  it('refuses to send a video payload to a target that discloses no video support', async () => {
    const { probe, issued, handle } = install({
      target: TARGET,
      models: [{ provider: TARGET.provider, id: TARGET.model, inputModalities: ['text', 'image'] }],
    })
    const seen = await collect(probe.listener()!(
      compactionOptions({ messages: [{ content: [{ type: 'video' }] }] }),
      () => chunks(OK_FINISH),
    ))
    expect(seen).toEqual([OK_FINISH])
    expect(issued).toHaveLength(0)
    expect(handle?.status()).toMatchObject({ kind: 'skipped', reason: 'target-accepts-no-video' })
  })

  it('reports image projection when the target cannot take images inline', async () => {
    const { probe, handle } = install({
      target: TARGET,
      models: [{ provider: TARGET.provider, id: TARGET.model, inputModalities: ['text'] }],
    })
    await collect(probe.listener()!(
      compactionOptions({ messages: [{ content: [{ type: 'image' }] }] }),
      () => chunks(OK_FINISH),
    ))
    expect(handle?.status()).toMatchObject({ kind: 'routed', imagesProjected: true })
  })

  it('records direct routes via noteDirectRoute and skips duplicate rerouting when already targeting that route', async () => {
    const target = { provider: 'minimax-code', model: 'MiniMax-M4' }
    const probe = harness()
    const issued: CompactionStreamOptions[] = []
    let now = 12_345
    const handle = installCompactionRoute(probe.ctx, {
      now: () => now,
      readTarget: source => source === target.provider ? target : null,
      stream: (request) => {
        issued.push(request)
        return chunks(TEXT_CHUNK, OK_FINISH)
      },
    })!

    handle.noteDirectRoute(target, true)
    expect(handle.status()).toEqual({
      kind: 'routed',
      provider: target.provider,
      model: target.model,
      at: 12_345,
      imagesProjected: true,
    })

    // Already redirected by CompactionPolicyGuard -> summarizeWithLlm: must not reroute again.
    now = 23_456
    const seen = await collect(probe.listener()!(
      compactionOptions({ provider: target.provider, model: target.model }),
      () => chunks(OK_FINISH),
    ))
    expect(seen).toEqual([OK_FINISH])
    expect(issued).toHaveLength(0)
    expect(handle.status()).toEqual({
      kind: 'routed',
      provider: target.provider,
      model: target.model,
      at: 12_345,
      imagesProjected: true,
    })

    // Defaults imagesProjected to false and ignores invalid targets.
    handle.noteDirectRoute({ provider: ' ', model: 'x' }, true)
    expect(handle.status()?.at).toBe(12_345)
    handle.noteDirectRoute(target)
    expect(handle.status()).toEqual({
      kind: 'routed',
      provider: target.provider,
      model: target.model,
      at: 23_456,
      imagesProjected: false,
    })
    handle.dispose()
  })
})
