import { describe, expect, it, vi } from 'vitest'
import { OPENCODE_ZEN_MODEL_CATALOG } from '../../src/host/providers/opencode-zen/model-catalog.ts'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { PostToolDecision, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import {
  ANCHOR_TASK_STALE_STEP_THRESHOLD,
  ANCHOR_TIER_SPECS,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND,
  DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
  DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
  DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT,
  DEEPSEEK_FLASH_1214_DISCIPLINE,
  resolveDeepSeekFlashGeneration,
  DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND,
  OBSERVATION_HEADER_PREFIX,
  createStateAnchorSessionStore,
  defaultEstimateContextTokens,
  deriveAnchorSchedule,
  effectivePeriodicInterval,
  installDeepSeekV41FlashDiscipline,
  installDeepSeekV41FlashObservationTagger,
  installDeepSeekV41FlashOptimizations,
  installDeepSeekV41FlashStateAnchor,
  isDeepSeekV41Flash,
  renderStateAnchorText,
  resolveDeepSeekV41FlashOptimizationEnabled,
} from '../../src/host/runtime/deepseek-v41-flash/index.ts'
import { installOpenModelStateAnchor } from '../../src/host/runtime/open-models/index.ts'
import { shouldSkipPruningForSession } from '../../src/entries/tool-result-pruner.ts'
import { installToolResultPrunerGuard } from '../../src/host/runtime/guards/tool-result-pruner-guard.ts'
import { installPtcSdkCacheGuard, PTC_SDK_SECTION_NAME } from '../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'
import { installTimelineCacheGuard, TIMELINE_SECTION } from '../../src/host/runtime/guards/timeline-cache-guard.ts'
import { installCompactionPolicyGuard } from '../../src/host/runtime/guards/compaction-policy-guard.ts'
import { cacheWarmupNavigationIntentOf } from '../../src/host/runtime/cache-warmup/retrieval-intent.ts'
import { createCacheWarmupResultTool } from '../../src/host/runtime/cache-warmup/result-tool.ts'

type Listener = (...args: unknown[]) => unknown

function createEventHost() {
  const listeners = new Map<string, Listener[]>()
  const warnings: string[] = []
  const agents = new Map<string, unknown>()
  const ctx = {
    on(event: string, fn: Listener) {
      const list = listeners.get(event) ?? []
      list.push(fn)
      listeners.set(event, list)
      return () => {
        const cur = listeners.get(event)
        if (!cur) return
        const idx = cur.indexOf(fn)
        if (idx >= 0) cur.splice(idx, 1)
      }
    },
    get(name: string) {
      if (name === 'agents') return agents
      return undefined
    },
    logger: {
      warn(message: string) {
        warnings.push(message)
      },
    },
  }
  const emitWaterfall = async <T>(event: string, args: unknown[], terminal: () => T | Promise<T>): Promise<T> => {
    const list = [...(listeners.get(event) ?? [])]
    let idx = 0
    const next = (): T | Promise<T> => {
      if (idx >= list.length) return terminal()
      const fn = list[idx++]!
      return fn(...args, next) as T | Promise<T>
    }
    return await next()
  }
  const emitStream = (request: Record<string, unknown>, chunks: Array<{ type: string; text?: string }>) => {
    const list = [...(listeners.get(eventNameStream) ?? [])]
    let idx = 0
    const next = (): AsyncIterable<{ type: string; text?: string }> => {
      if (idx >= list.length) {
        return (async function* () {
          for (const chunk of chunks) yield chunk
        })()
      }
      const fn = list[idx++]!
      return fn(request, next) as AsyncIterable<{ type: string; text?: string }>
    }
    return next()
  }
  const eventNameStream = 'llm/stream'
  return { ctx, listeners, warnings, agents, emitWaterfall, emitStream }
}

function makeAgent(provider: string, model: string, sessionId = 'sess-1', reasoningEffort?: string) {
  return {
    id: sessionId,
    session: {
      header: { id: sessionId },
      requestHeader: () => ({
        config: {
          provider,
          model,
          ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        },
      }),
    },
    model: {
      current: () => ({
        provider,
        model,
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
      }),
    },
    options: { provider, model },
  }
}

describe('DeepSeek V4.1 Flash exact model matching & isolation', () => {
  it.each([
    ['deepseek-official', 'deepseek-flash', '1214'],
    ['deepseek-account', 'deepseek-flash-1017', '1017'],
    ['deepseek', 'deepseek/deepseek-flash', '1214'],
    ['alibaba-token-plan', 'deepseek-v4.1-flash-1214', '1214'],
    ['opendesign', 'deepseek-v4.1-flash-eco-1214', '1214'],
    ['minimax-code', 'DeepSeek-Flash', '1214'],
    ['relayone', 'deepseek-v4-flash', '1214'],
    ['relayone', 'deepseek-v4.1-flash-1017', '1017'],
    ['opencode-zen', 'deepseek-v4.1-flash-fast', '1214'],
    ['opencode-zen', 'deepseek-v4.1-flash-free', '1017'],
    ['opencode-zen', 'deepseek-v4.1-flash-ultra-fast', '1017'],
    ['opencode-zen', 'deepseek-v4.1-flash', '1017'],
    ['command-code', 'deepseek-v4.1-flash-fast', 'unknown'],
    ['qoder', 'dfmodel', 'unknown'],
    ['other', 'deepseek-flash', 'unknown'],
    ['deepseek-official', 'deepseek-v4.1-flash-12140', 'unknown'],
    ['deepseek-official', 'deepseek-v4.1-flash-1214:free', 'unknown'],
    ['other', 'deepseek-v4.2-flash-1214', 'unknown'],
  ])('routes the verified snapshot %s/%s without guessing suffixes', (provider, model, expected) => {
    const generation = resolveDeepSeekFlashGeneration({ provider, model },
      id => OPENCODE_ZEN_MODEL_CATALOG.find(entry => entry.id === id)?.canonicalId)
    expect(generation).toBe(expected)
  })

  it('matches all DeepSeek V4.1 Flash variants and official deepseek-flash alias only', () => {
    const positive: Array<[string, string | undefined]> = [
      ['deepseek-v4.1-flash', undefined],
      ['deepseek-v4.1-flash-1017', 'cline-pass'],
      ['deepseek-v4.1-flash-1214', 'relayone'],
      ['deepseek-v4.1-flash-1214', 'deepseek-official'],
      ['deepseek/deepseek-v4.1-flash-1214', 'opencode-zen'],
      ['deepseek/deepseek-v4.1-flash-1214', 'tencent-tokenhub'],
      ['deepseek/deepseek-v4.1-flash-fast', 'opencode-zen'],
      ['deepseek/deepseek-v4.1-flash-ultra-fast', 'opencode-zen'],
      ['deepseek/deepseek-v4.1-flash-ultrafast', 'command-code'],
      ['cline-pass/deepseek-v4.1-flash-1017', 'cline-pass'],
      ['deepseek-v4.1-flash-eco', 'opendesign'],
      ['deepseek-v4.1-flash-eco-1214', 'opendesign'],
      ['deepseek/deepseek-v4.1-flash', 'command-code'],
      ['deepseek/deepseek-v4.1-flash-fast', 'command-code'],
      ['deepseek-ai/DeepSeek-V4.1-Flash-1017', 'ollama'],
      ['deepseek-v4p1-flash-1017', 'relayone'],
      ['public_model_deepseek_v4_1_flash', 'opendesign'],
      ['deepseek-flash', 'deepseek-official'],
      ['deepseek-flash', 'deepseek-account'],
      ['deepseek/deepseek-flash', 'deepseek'],
      ['deepseek/deepseek-flash', 'tencent-tokenhub'],
      ['deepseek-flash-1214', 'deepseek-official'],
      ['DeepSeek-Flash', 'qoder'],
      ['DeepSeek-Flash', 'minimax-code'],
      ['deepseek-flash', 'minimax-code'],
      ['DeepSeek-V4-Flash', 'qoder'],
      ['dfmodel', 'qoder'],
      ['deepseek-flash', 'relayone'],
      ['deepseek-v4-flash', 'relayone'],
      ['deepseek-v4-flash-vision-exp', 'relayone'],
    ]
    for (const [model, provider] of positive) {
      expect(isDeepSeekV41Flash(model, provider), `${provider ?? '*'}:${model}`).toBe(true)
    }

    const negative: Array<[string, string | undefined]> = [
      ['deepseek-v4-pro', 'deepseek-official'],
      ['deepseek-v4-pro', 'deepseek-account'],
      ['deepseek-v4-pro', 'relayone'],
      ['deepseek-v4-flash-0731', 'relayone'],
      ['deepseek-flash-evil', 'relayone'],
      ['deepseek-v4-flash', 'opendesign'],
      ['deepseek-v4-flash-vision-exp', 'opendesign'],
      ['deepseek-v4.1-flash-evil', 'opendesign'],
      ['deepseek-v4.1-flash-1017-evil', 'relayone'],
      ['deepseek-v4.1-flash-1214-evil', 'relayone'],
      ['deepseek-v4.1-flash-eco-1214-evil', 'opendesign'],
      ['deepseek-v4.1-flash-12140', 'relayone'],
      ['deepseek-v4.1-flash-ultrafast-evil', 'command-code'],
      ['deepseek-v4.1-flash-ultra-faster', 'opencode-zen'],
      ['deepseek-v4.10-flash', 'opendesign'],
      ['cline-pass/deepseek-v4-flash', 'cline-pass'],
      ['deepseek-flash', 'opendesign'],
      ['DeepSeek-Flash', 'opencode-go'],
      ['deepseek-flash', undefined],
      ['deepseek-chat', 'deepseek-official'],
      ['deepseek-reasoner', 'deepseek-official'],
      ['deepseek-r1', 'ollama'],
      ['gpt-6.1-sol', 'opendesign'],
      ['claude-opus-5', 'claude-api'],
      ['k3.1-pro', 'kimi-code'],
      ['MiniMax-M2.5', 'minimax-code'],
      ['gpt-5.4', 'codex-chatgpt'],
    ]
    for (const [model, provider] of negative) {
      expect(isDeepSeekV41Flash(model, provider), `${provider ?? '*'}:${model}`).toBe(false)
    }
  })

  it('resolves volatile and plain config switches with default true', () => {
    expect(resolveDeepSeekV41FlashOptimizationEnabled(undefined)).toBe(true)
    expect(resolveDeepSeekV41FlashOptimizationEnabled({})).toBe(true)
    expect(resolveDeepSeekV41FlashOptimizationEnabled({ deepseekV41FlashOptimization: false })).toBe(false)
    let live = true
    const cfg = { deepseekV41FlashOptimization: { get: () => live } }
    expect(resolveDeepSeekV41FlashOptimizationEnabled(cfg)).toBe(true)
    live = false
    expect(resolveDeepSeekV41FlashOptimizationEnabled(cfg)).toBe(false)
  })
})

describe('DeepSeek V4.1 Flash discipline section', () => {
  it('uses a shorter 1214 directive and keeps the selected route stable through a catalog refresh', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    let canonical = 'deepseek/deepseek-v4.1-flash-1214'
    const dispose = installDeepSeekV41FlashDiscipline(ctx, {
      generationOf: route => resolveDeepSeekFlashGeneration(route, () => canonical),
    })
    const first = makeAgent('opencode-zen', 'deepseek-v4.1-flash-fast')
    const assemble = async (scope: unknown) => {
      const base = { sections: [{ name: 'persona', text: 'base' }] }
      const result = await emitWaterfall('system-prompt/assemble', [base, { scope }], () => base)
      return result.sections.at(-1)?.text
    }
    expect(await assemble(first)).toBe(DEEPSEEK_FLASH_1214_DISCIPLINE)
    canonical = 'deepseek/deepseek-v4.1-flash-1017'
    expect(await assemble(first)).toBe(DEEPSEEK_FLASH_1214_DISCIPLINE)
    expect(await assemble(makeAgent('opencode-zen', 'deepseek-v4.1-flash-fast', 'new'))).toBe(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT)
    expect(await assemble(makeAgent('qoder', 'dfmodel'))).toBe(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT)
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE.length).toBeLessThan(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT.length * 0.4)
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE).toContain('Promise.allSettled')
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE).toMatch(/irreversible.*downstream.*reversible/)
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE).toMatch(/plateau.*distinct/)
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE).not.toMatch(/free or cheap|budget is ample/)
    dispose()
  })

  it('injects static constant discipline only for V4.1 Flash and leaves other models untouched by reference', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    let enabled = true
    const dispose = installDeepSeekV41FlashDiscipline(ctx, { enabled: () => enabled })

    const base = {
      sections: [
        { name: 'persona', text: 'base persona' },
        { name: 'plugin:cache-warmup', text: 'warmup guidance' },
        { name: 'tools:sdk', text: 'sdk declarations' },
      ],
    }

    const flashAgent = makeAgent('deepseek-official', 'deepseek-flash')
    const out1 = await emitWaterfall('system-prompt/assemble', [base, { scope: flashAgent }], () => base)
    const out2 = await emitWaterfall('system-prompt/assemble', [base, { scope: flashAgent }], () => base)
    expect(out1.sections.map(s => s.name)).toEqual([
      'persona',
      'plugin:cache-warmup',
      'tools:sdk',
      DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
    ])
    expect(out1.sections[3]).toEqual({
      name: DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION,
      order: DEEPSEEK_V41_FLASH_DISCIPLINE_ORDER,
      text: DEEPSEEK_FLASH_1214_DISCIPLINE,
      interpolate: false,
    })
    expect(Number.isFinite((out1.sections[3] as { order?: unknown })?.order)).toBe(true)
    expect(out2.sections[3]?.text).toBe(out1.sections[3]?.text)
    // 包含面向人类的输出可读性指导，且示范清爽排版（不使用密集加粗列表腔，避免模型格式镜像）
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT).toContain('### Readable final responses')
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT).toContain('without reducing internal reasoning depth')
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT).not.toMatch(/^- \*\*[^*]+\*\*:/m)
    const execution = DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT.split('### Readable final responses')[0]!
    expect(execution).toMatch(/absent, unused, unaffected/)
    expect(execution).toMatch(/find what depends on the target/)
    expect(execution).toMatch(/arrive only after an action/)
    expect(execution).toMatch(/one downstream effect it can trigger/)
    expect(execution).toMatch(/A rule restated from memory is not evidence/)
    expect(execution).not.toMatch(/free or cheap|budget is ample|do not (?:ration|conserve)/i)
    expect(execution).toMatch(/cost limits/)
    expect(execution).toMatch(/not rerun a passed check without a relevant change/)
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT.length).toBeLessThan(1800)
    expect(DEEPSEEK_FLASH_1214_DISCIPLINE.length).toBeLessThan(700)
    expect(execution).toContain('deliver only when all GOAL items and user-stated completion conditions are verified')
    expect(execution).toContain('green tests alone are not completion')
    expect(execution).not.toContain('deliver once acceptance criteria are verified')

    const qoderAgent = makeAgent('qoder', 'DeepSeek-Flash')
    const qoderOut = await emitWaterfall('system-prompt/assemble', [base, { scope: qoderAgent }], () => base)
    expect(qoderOut.sections.at(-1)?.name).toBe(DEEPSEEK_V41_FLASH_DISCIPLINE_SECTION)

    for (const other of [
      makeAgent('deepseek-official', 'deepseek-v4-pro'),
      makeAgent('opendesign', 'gpt-6.1-sol'),
      makeAgent('qoder', 'Qwen4-Max'),
      makeAgent('kimi-code', 'k3.1-pro'),
    ]) {
      const untouched = await emitWaterfall('system-prompt/assemble', [base, { scope: other }], () => base)
      expect(untouched).toBe(base)
    }

    enabled = false
    const disabledOut = await emitWaterfall('system-prompt/assemble', [base, { scope: flashAgent }], () => base)
    expect(disabledOut).toBe(base)

    dispose()
  })
})

describe('DeepSeek V4.1 Flash Append-Only SWA-128 state anchor & effort drift guard', () => {
  it('sizes all 1214 watermarks against the current DSH pressure ceiling while the 1017 schedule stays unchanged', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    let tokens = 0
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      resolveContextWindow: () => 1_048_576,
      resolveReservedOutputTokens: () => 256_000,
      estimateContextTokens: () => tokens,
    })
    const flash = makeAgent('deepseek-official', 'deepseek-flash')
    const legacy = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'legacy')
    const step = async (agent: typeof flash, amount: number) => {
      tokens = amount
      const result = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
      return JSON.stringify(result.messages)
    }
    expect(await step(legacy, 250_000)).not.toContain('trigger=watermark')
    expect(await step(legacy, 294_000)).toContain('trigger=watermark')
    for (const mark of [264_000, 528_000, 755_000]) {
      expect(await step(flash, mark - 1)).not.toContain('trigger=watermark')
      expect(await step(flash, mark)).toContain('trigger=watermark')
    }
    const custom = Object.assign(makeAgent('deepseek-official', 'deepseek-flash', 'custom'), {
      ctx: { get: (name: string) => name === 'compaction' ? { config: { thresholdRatio: 0.6, modelPolicies: [
        { provider: 'other', model: 'deepseek-flash', thresholdRatio: 0.4 },
        { provider: 'deepseek-official', model: 'deepseek-flash', thresholdRatio: 0.5 },
      ] } } : undefined },
    })
    expect(await step(custom, 146_999)).not.toContain('trigger=watermark')
    expect(await step(custom, 147_000)).toContain('trigger=watermark')
    dispose()
  })

  it('appends compact anchors on step interval and context watermark, but not on tool errors — never for other models', async () => {
    const { ctx, warnings, emitWaterfall } = createEventHost()
    let mockTokens = 50_000
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 3,
      minPeriodicTokens: 0,
      contextWatermarks: [180_000, 350_000],
      estimateContextTokens: () => mockTokens,
    })

    const flashAgent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-flash', 'high')
    const baseUserMsg = { role: 'user', content: [{ type: 'text', text: 'Fix the race condition in stream parser without breaking old harnesses.' }] }

    const d0 = await emitWaterfall(
      'agent/pre-step',
      [{ agent: flashAgent, messages: [baseUserMsg] }],
      () => ({ kind: 'enter', messages: [baseUserMsg] }),
    )
    expect(d0.messages).toHaveLength(1)

    await emitWaterfall(
      'tools/post-execute',
      [
        { name: 'read', arguments: { path: 'src/host/stream-parser.ts' }, agent: flashAgent },
        { isError: false, content: [] },
      ],
      () => ({ kind: 'accept' }),
    )

    const d1 = await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const d2 = await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    expect(d1.messages).toHaveLength(0)
    expect(d2.messages).toHaveLength(0)

    const d3 = await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    expect(d3.messages).toHaveLength(1)
    const anchor3 = d3.messages[0] as { content: Array<{ text: string }>; source: { kind: string; form: string } }
    expect(anchor3.source.kind).toBe(DEEPSEEK_V41_FLASH_ANCHOR_SOURCE_KIND)
    expect(anchor3.source.form).toBe('notice')
    expect(anchor3.content[0]!.text).toContain(DEEPSEEK_V41_FLASH_ANCHOR_PREFIX)
    expect(anchor3.content[0]!.text).toContain('trigger=periodic')
    expect(anchor3.content[0]!.text).toContain('Fix the race condition')
    expect(anchor3.content[0]!.text).toContain('src/host/stream-parser.ts')
    // Must stay compact so it sits cleanly inside SWA n_win = 128 tokens
    expect(anchor3.content[0]!.text.length).toBeLessThan(480)

    mockTokens = 210_000
    const d4 = await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    expect(d4.messages).toHaveLength(1)
    expect((d4.messages[0] as { content: Array<{ text: string }> }).content[0]!.text).toContain('trigger=watermark')

    // Tool errors already carry feedback; they must not trigger this anchor.
    for (let i = 0; i < 2; i++) {
      await emitWaterfall(
        'tools/post-execute',
        [
          { name: 'bash', arguments: { command: 'npm test' }, agent: flashAgent },
          { isError: true, content: [{ type: 'text', text: 'failed' }] },
        ],
        () => ({ kind: 'accept' }),
      )
    }
    const d5 = await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    expect(d5.messages).toHaveLength(0)

    // Changing reasoningEffort mid-session above 32k tokens logs diagnostic warning without blocking
    const switchedAgent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-flash', 'low')
    await emitWaterfall('agent/pre-step', [{ agent: switchedAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    expect(warnings.some(w => w.includes('reasoningEffort changed (high->low)'))).toBe(true)

    const warnCountBefore = warnings.length
    const otherAgent = makeAgent('deepseek-official', 'deepseek-v4-pro', 'sess-pro', 'high')
    await emitWaterfall('agent/pre-step', [{ agent: otherAgent, messages: [baseUserMsg] }], () => ({ kind: 'enter', messages: [baseUserMsg] }))
    for (let i = 0; i < 5; i++) {
      const decision = { kind: 'enter', messages: [] as unknown[] }
      const out = await emitWaterfall(
        'agent/pre-step',
        [{ agent: makeAgent('deepseek-official', 'deepseek-v4-pro', 'sess-pro', i === 4 ? 'low' : 'high'), messages: [] }],
        () => decision,
      )
      expect(out).toBe(decision)
    }
    expect(warnings.length).toBe(warnCountBefore)

    dispose()
  })

  it('merges same-turn steering and retains only the latest three user turns', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 1,
      minPeriodicTokens: 0,
      contextWatermarks: [],
      estimateContextTokens: () => 0,
    })
    const flashAgent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-goal-history', 'high')
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
    const run = async (turn: number, messages: unknown[]) => await emitWaterfall(
      'agent/pre-step',
      [{ agent: flashAgent, turn, messages }],
      () => ({ kind: 'enter', messages }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    const anchorText = (result: { messages: Array<{ content: Array<{ text: string }> }> }) => result.messages[0]?.content[0]?.text ?? ''

    await run(1, [user('Fix stream parser races')])
    await run(1, [user('Keep legacy adapters working')])
    await run(2, [user('Add regression coverage')])
    await run(3, [user('Update migration notes')])
    const thirdTurn = await run(3, [])
    const thirdTurnText = anchorText(thirdTurn)
    expect(thirdTurnText).toContain('GOAL: Update migration notes\n')
    expect(thirdTurnText).toContain('EARLIER (context only): Fix stream parser races | Keep legacy adapters working | Add regression coverage')
    expect(thirdTurnText).toContain('GOAL refines EARLIER; keep EARLIER objectives unless explicitly cancelled')
    expect(thirdTurnText).not.toContain('Stay locked')
    expect(thirdTurnText.length).toBeLessThan(480)

    await run(4, [
      user('Refresh compatibility matrix'),
      { role: 'user', content: 'ignored notice', source: { kind: 'runtime-context', form: 'notice' } },
    ])
    const fourthTurn = await run(4, [])
    const fourthTurnText = anchorText(fourthTurn)
    expect(fourthTurnText).toContain('GOAL: Refresh compatibility matrix\n')
    expect(fourthTurnText).toContain('EARLIER (context only): Add regression coverage | Update migration notes')
    expect(fourthTurnText).not.toContain('Fix stream parser races')
    expect(fourthTurnText).not.toContain('Keep legacy adapters working')
    expect(fourthTurnText).not.toContain('ignored notice')

    dispose()
  })

  it('lets the latest turn override a contradicting earlier one, and drops EARLIER once tasks exist', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, { mode: 'full', stepInterval: 1, minPeriodicTokens: 0, contextWatermarks: [], estimateContextTokens: () => 0 })
    const flashAgent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-override', 'high')
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })
    const run = async (turn: number, messages: unknown[]) => await emitWaterfall(
      'agent/pre-step',
      [{ agent: flashAgent, turn, messages }],
      () => ({ kind: 'enter', messages }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    await run(1, [user('Refactor the parser with approach A')])
    await run(2, [user('Do not use approach A; switch to approach B')])
    const text = (await run(2, [])).messages[0]!.content[0]!.text
    expect(text).toContain('GOAL: Do not use approach A; switch to approach B\n')
    expect(text).toContain('EARLIER (context only): Refactor the parser with approach A')
    expect(text).toContain('keep EARLIER objectives unless explicitly cancelled')

    await emitWaterfall(
      'tools/post-execute',
      [{ name: 'todo_write', agent: flashAgent, arguments: { todos: [{ content: 'Port parser to approach B', status: 'in_progress' }] } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    const withTasks = (await run(2, [])).messages[0]!.content[0]!.text
    expect(withTasks).toContain('TASKS: 0/1 done | NOW: Port parser to approach B')
    expect(withTasks).not.toContain('EARLIER')
    expect(withTasks).not.toContain('approach A\n')
    dispose()
  })

  it('re-anchors right after compaction with task progress, including nested todo_write calls', async () => {
    const { ctx, listeners, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, { stepInterval: 100, contextWatermarks: [], estimateContextTokens: () => 0 })
    const flashAgent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-tasks', 'high')
    const step = async () => await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [] }], () => ({ kind: 'enter', messages: [] as unknown[] }))
    const goal = { role: 'user', content: [{ type: 'text', text: 'Migrate settings storage' }] }
    await emitWaterfall('agent/pre-step', [{ agent: flashAgent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await emitWaterfall(
      'tools/post-execute',
      [
        { name: 'todo_write', parent: 'code_run', agent: flashAgent, arguments: { todos: [
          { content: 'Read legacy store', status: 'completed' },
          { content: 'Write migration', status: 'in_progress' },
          { content: 'Add regression tests', status: 'pending' },
        ] } },
        { isError: false, content: [] },
      ],
      () => ({ kind: 'accept' }),
    )
    expect((await step()).messages).toHaveLength(0)

    for (const listener of listeners.get('session/event') ?? []) listener({ id: 'sess-tasks' }, { type: 'compaction/end' })
    const anchored = await step()
    const text = (anchored.messages[0] as { content: Array<{ text: string }> }).content[0]!.text
    expect(text).toContain('trigger=compaction')
    expect(text).toContain('GOAL: Migrate settings storage')
    expect(text).toContain('TASKS: 1/3 done | NOW: Write migration | NEXT: Add regression tests')
    expect((await step()).messages).toHaveLength(0)
    dispose()
  })

  it('ages unchanged open tasks and clears the age when todo_write changes them', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 1,
      minPeriodicTokens: 0,
      contextWatermarks: [],
      estimateContextTokens: () => 0,
    })
    const agent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-task-aging', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Ship the migration' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    const writeTodos = async (todos: unknown[]) => await emitWaterfall(
      'tools/post-execute',
      [{ name: 'todo_write', agent, arguments: { todos } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    await writeTodos([
      { content: 'Write migration', status: 'in_progress' },
      { content: 'Add tests', status: 'pending' },
    ])
    const step = async () => await emitWaterfall(
      'agent/pre-step',
      [{ agent, messages: [] }],
      () => ({ kind: 'enter', messages: [] as unknown[] }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }

    let aged: { messages: Array<{ content: Array<{ text: string }> }> } | undefined
    for (let index = 0; index < ANCHOR_TASK_STALE_STEP_THRESHOLD; index += 1) aged = await step()
    if (aged === undefined) throw new Error('expected an aged anchor')
    const agedText = aged.messages[0]!.content[0]!.text
    expect(agedText).toContain(
      `TASKS: STALE ${ANCHOR_TASK_STALE_STEP_THRESHOLD} steps; handle/update | 0/2 done | NOW: Write migration | NEXT: Add tests`,
    )

    await writeTodos([
      { content: 'Write migration', status: 'completed' },
      { content: 'Add tests', status: 'in_progress' },
    ])
    const refreshed = await step()
    const refreshedText = refreshed.messages[0]!.content[0]!.text
    expect(refreshedText).not.toContain('STALE')
    expect(refreshedText).toContain('TASKS: 1/2 done | NOW: Add tests')
    dispose()
  })

  it('hands stale tasks to the new model once per model-selection notice', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 1,
      minPeriodicTokens: 0,
      contextWatermarks: [],
      estimateContextTokens: () => 0,
    })
    const agent = makeAgent('deepseek-official', 'deepseek-flash', 'sess-model-handoff', 'max')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Ship the migration' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await emitWaterfall(
      'tools/post-execute',
      [{ name: 'todo_write', agent, arguments: { todos: [
        { content: 'Write migration', status: 'in_progress' },
        { content: 'Add tests', status: 'pending' },
      ] } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    const notice = (from: string) => ({
      role: 'user',
      content: [{ type: 'text', text: `[model changed: assistant turns above this point were generated by ${from}; the session continues with deepseek-flash]` }],
      source: { kind: 'model-selection', form: 'notice' },
    })
    const step = async (messages: unknown[] = []) => await emitWaterfall(
      'agent/pre-step',
      [{ agent, messages }],
      () => ({ kind: 'enter', messages }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    const anchorText = (result: { messages: Array<{ content: Array<{ text: string }> }> }) => result.messages.at(-1)?.content[0]?.text ?? ''

    for (let index = 0; index < ANCHOR_TASK_STALE_STEP_THRESHOLD - 1; index += 1) await step()
    const first = anchorText(await step([notice('kimi-code/k3.1-pro')]))
    expect(first).toContain(
      `TASKS: HANDOFF: verify/update TASKS once after model change | STALE ${ANCHOR_TASK_STALE_STEP_THRESHOLD} steps; handle/update | 0/2 done`,
    )

    // 请求头落盘前宿主会重复注入同一 notice；它不能再次要求交接。
    expect(anchorText(await step([notice('kimi-code/k3.1-pro')]))).not.toContain('HANDOFF')
    expect(anchorText(await step([notice('qoder/Qwen4-Max')]))).toContain('HANDOFF: verify/update TASKS once')

    await emitWaterfall(
      'tools/post-execute',
      [{ name: 'todo_write', agent, arguments: { todos: [
        { content: 'Write migration', status: 'completed' },
        { content: 'Add tests', status: 'in_progress' },
      ] } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    const fresh = anchorText(await step([notice('command-code/ling-3.1-flash')]))
    expect(fresh).not.toContain('HANDOFF')
    expect(fresh).not.toContain('STALE')
    dispose()
  })

  it('keeps the whole anchor within budget, dropping files before tasks and never the alert or goal', () => {
    const text = renderStateAnchorText({
      step: 12,
      reason: 'consecutive-errors',
      goal: 'g'.repeat(120),
      tasks: `3/9 done | NOW: ${'n'.repeat(48)} | NEXT: ${'p'.repeat(48)}`,
      activeFiles: ['src/a/'.padEnd(36, 'a'), 'src/b/'.padEnd(36, 'b'), 'src/c/'.padEnd(36, 'c'), 'src/d/'.padEnd(36, 'd')],
      consecutiveErrors: 3,
      lastErrorTool: 'bash',
    })
    expect(text.length).toBeLessThanOrEqual(640)
    expect(text).toContain(`${DEEPSEEK_V41_FLASH_ANCHOR_PREFIX} | step=12`)
    expect(text).not.toContain('ctx~')
    expect(text).toContain(`GOAL: ${'g'.repeat(120)}`)
    expect(text).toContain('ALERT: 3 consecutive tool failures (bash)')
    expect(text).toContain('TASKS: 3/9 done')
    expect(text).toContain('RULE:')
    expect(text).toContain('continue from TASKS/NOW')
    expect(text).not.toMatch(/deliver|finish/i)
    if (text.includes('FILES:')) expect(text).toContain('src/d/')
  })

  it('keeps a completion-heavy goal, alert, and model handoff within the anchor budget', () => {
    const text = renderStateAnchorText({
      step: 12,
      reason: 'consecutive-errors',
      goal: 'g'.repeat(160),
      tasks: `3/9 done | NOW: ${'n'.repeat(48)} | NEXT: ${'p'.repeat(48)}`,
      taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD,
      taskHandoff: true,
      activeFiles: ['src/a.ts'],
      consecutiveErrors: 3,
      lastErrorTool: 'bash',
    })
    expect(text.length).toBeLessThanOrEqual(640)
    expect(text).toContain(`GOAL: ${'g'.repeat(160)}`)
    expect(text).toContain('ALERT: 3 consecutive tool failures (bash)')
    expect(text).toContain('HANDOFF: verify/update TASKS once after model change')
    expect(text).toContain('RULE:')
  })

  it('tail-packs an independent DONE-WHEN contract and keeps periodic rules delivery-neutral', () => {
    const doneWhen = ['必须跑通且完善才能交付。', '必须完全完成才能交付。', '未完成不得中途停下交付。']
    const text = renderStateAnchorText({
      step: 12,
      reason: 'periodic',
      goal: '修复登录并接入真实端点',
      doneWhen,
      tailPack: true,
      tasks: '1/3 done | NOW: 接入真实端点 | NEXT: 补测试',
      activeFiles: ['src/auth.ts'],
      consecutiveErrors: 0,
    })
    const lines = text.split('\n')
    const tasksAt = lines.findIndex(line => line.startsWith('TASKS:'))
    const doneAt = lines.findIndex(line => line.startsWith('DONE-WHEN'))
    const ruleAt = lines.findIndex(line => line.startsWith('RULE:'))
    expect(tasksAt).toBeGreaterThan(-1)
    expect(doneAt).toBeGreaterThan(tasksAt)
    expect(ruleAt).toBeGreaterThan(doneAt)
    for (const condition of doneWhen) expect(text).toContain(`- ${condition}`)
    expect(text).toContain('verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check')
    expect(text).not.toMatch(/deliver|finish/i)

    const contract = ['DONE-WHEN (task-stated):', ...doneWhen.map(condition => `- ${condition}`)].join('\n')
    expect(text.length).toBeLessThanOrEqual(640 + contract.length + 1)
  })

  it('marks overflowed DONE-WHEN conditions explicitly instead of silently truncating them', () => {
    const text = renderStateAnchorText({
      step: 12,
      reason: 'periodic',
      goal: 'Finish the migration',
      doneWhen: ['必须核对'.repeat(80), '必须验证'.repeat(80), '必须回归'.repeat(80)],
      tailPack: true,
      activeFiles: [],
      consecutiveErrors: 0,
    })
    expect(text).toContain('DONE-WHEN (task-stated):')
    expect(text).toMatch(/- \+2 more in the original task request/)
    expect(text).not.toContain('必须核对'.repeat(80) + '...')
  })

  it('marks an unchanged open task list as STALE only after the aging threshold', () => {
    const tasks = '1/3 done | NOW: Write migration | NEXT: Add regression tests'
    const fresh = renderStateAnchorText({
      step: 20,
      reason: 'periodic',
      goal: 'Finish the migration',
      tasks,
      taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD - 1,
      activeFiles: [],
      consecutiveErrors: 0,
    })
    expect(fresh).not.toContain('STALE')

    const stale = renderStateAnchorText({
      step: 21,
      reason: 'periodic',
      goal: 'Finish the migration',
      tasks,
      taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD,
      activeFiles: [],
      consecutiveErrors: 0,
    })
    expect(stale).toContain(`TASKS: STALE ${ANCHOR_TASK_STALE_STEP_THRESHOLD} steps; handle/update | ${tasks}`)
    expect(stale.length).toBeLessThanOrEqual(640)

    const complete = renderStateAnchorText({
      step: 22,
      reason: 'periodic',
      goal: 'Finish the migration',
      tasks: '3/3 done',
      taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD + 4,
      activeFiles: [],
      consecutiveErrors: 0,
    })
    expect(complete).not.toContain('STALE')
  })

  it('anchor messages are ignored by cache-warmup navigation intent classifier', () => {
    const agent = {
      session: {
        events: [
          { type: 'user/message', data: { content: '请查找所有定义 promptCachePolicy 的文件' } },
          { type: 'user/message', data: { content: `${DEEPSEEK_V41_FLASH_ANCHOR_PREFIX} | step=10 | ctx~200k]\nGOAL: find files\nRULE: fix or edit nothing` } },
        ],
      },
    }
    expect(cacheWarmupNavigationIntentOf(agent)).toBe(true)
  })
})

describe('DeepSeek V4.1 Flash pre-write observation tagger & official runaway reminder', () => {
  it('prepends [OBS] header to large root text outputs for V4.1 Flash only, preserving nested/value calls and other models', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashObservationTagger(ctx, { minChars: 50 })

    const largeBody = 'x'.repeat(120)
    const flashAgent = makeAgent('deepseek-official', 'deepseek-flash', 'sess-obs-1')
    const exec = {
      name: 'read',
      callId: 'c1',
      rootCallId: 'c1',
      arguments: { path: 'src/host/adapter.ts' },
      agent: flashAgent,
    } as unknown as ToolExecution
    const result = {
      isError: false,
      content: [{ type: 'text', text: largeBody }] as ContentBlock[],
    } as unknown as Readonly<ToolExecutionResult>

    const out = await emitWaterfall<PostToolDecision>(
      'tools/post-execute',
      [exec, result],
      () => ({ kind: 'accept' }),
    )
    expect(out.kind).toBe('accept')
    const firstText = (out as { content?: ContentBlock[] }).content?.[0]
    expect(firstText?.type === 'text' ? firstText.text : '').toBe(
      `${OBSERVATION_HEADER_PREFIX}tool=read | target=src/host/adapter.ts | status=ok]\n${largeBody}`,
    )

    // Nested PTC sub-call must stay untouched
    const nestedExec = { ...exec, parent: { id: 'ptc-parent' } } as unknown as ToolExecution
    const nestedDecision: PostToolDecision = { kind: 'accept' }
    const nestedOut = await emitWaterfall<PostToolDecision>('tools/post-execute', [nestedExec, result], () => nestedDecision)
    expect(nestedOut).toBe(nestedDecision)

    // Structured value decision must stay untouched (mutually exclusive with content)
    const valueDecision: PostToolDecision = { kind: 'accept', value: { lines: [1, 2, 3] } }
    const valueOut = await emitWaterfall<PostToolDecision>('tools/post-execute', [exec, result], () => valueDecision)
    expect(valueOut).toBe(valueDecision)

    // Non-V4.1 Flash model (same provider, different model) must stay untouched
    const proExec = { ...exec, agent: makeAgent('deepseek-official', 'deepseek-v4-pro', 'sess-pro') } as unknown as ToolExecution
    const proDecision: PostToolDecision = { kind: 'accept' }
    const proOut = await emitWaterfall<PostToolDecision>('tools/post-execute', [proExec, result], () => proDecision)
    expect(proOut).toBe(proDecision)

    let reminded = false
    for (let i = 0; i < 4; i++) {
      const r = await emitWaterfall<PostToolDecision>(
        'tools/post-execute',
        [
          { name: 'bash', callId: `b${i}`, arguments: { command: 'npm test' }, agent: flashAgent } as unknown as ToolExecution,
          { isError: false, content: [{ type: 'text', text: 'short' }] } as unknown as Readonly<ToolExecutionResult>,
        ],
        () => ({ kind: 'accept' }),
      )
      if (r.additionalContexts?.some(m => (m.source as { kind?: string } | undefined)?.kind === DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND)) {
        reminded = true
      }
    }
    expect(reminded).toBe(true)

    const opendesignFlash = makeAgent('opendesign', 'deepseek-v4.1-flash', 'sess-od-1')
    let opendesignReminded = false
    for (let i = 0; i < 5; i++) {
      const r = await emitWaterfall<PostToolDecision>(
        'tools/post-execute',
        [
          { name: 'bash', callId: `od${i}`, arguments: { command: 'npm test' }, agent: opendesignFlash } as unknown as ToolExecution,
          { isError: false, content: [{ type: 'text', text: 'short' }] } as unknown as Readonly<ToolExecutionResult>,
        ],
        () => ({ kind: 'accept' }),
      )
      if (r.additionalContexts?.some(m => (m.source as { kind?: string } | undefined)?.kind === DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND)) {
        opendesignReminded = true
      }
    }
    expect(opendesignReminded).toBe(false)

    dispose()
  })

  it('does not reset official V4.1 Flash runaway counter on todo-reminder or runtime-context snapshot messages', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashObservationTagger(ctx)
    const officialFlash = makeAgent('deepseek-official', 'deepseek-flash', 'sess-snapshot-reset')

    const callOnce = async (i: number) => await emitWaterfall<PostToolDecision>(
      'tools/post-execute',
      [
        { name: 'bash', callId: `s${i}`, arguments: { command: 'npm test' }, agent: officialFlash } as unknown as ToolExecution,
        { isError: false, content: [{ type: 'text', text: 'short' }] } as unknown as Readonly<ToolExecutionResult>,
      ],
      () => ({ kind: 'accept' }),
    )

    await callOnce(1)
    await callOnce(2)

    const snapshotMsgs = [
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nCurrent todo list:\n1. [in_progress] "fix"\n</system-reminder>' }],
        source: { kind: 'todo-reminder', form: 'snapshot' },
      },
      {
        role: 'user',
        content: [{ type: 'text', text: '<system-reminder>\nCurrent time: 2026-11-28\n</system-reminder>' }],
        source: { kind: 'runtime-context', form: 'snapshot' },
      },
    ]
    await emitWaterfall('agent/pre-step', [{ agent: officialFlash, messages: snapshotMsgs }], () => ({ kind: 'enter', messages: snapshotMsgs }))

    let reminded = false
    for (let i = 3; i <= 5; i++) {
      const r = await callOnce(i)
      if (r.additionalContexts?.some(m => (m.source as { kind?: string } | undefined)?.kind === DEEPSEEK_V41_FLASH_RUNAWAY_SOURCE_KIND)) {
        reminded = true
      }
    }
    expect(reminded).toBe(true)

    dispose()
  })
})

describe('DeepSeek V4.1 Flash scoped reasoning-collapse guard', () => {
  it('cuts runaway repetition on V4.1 Flash without ever touching non-V4.1 Flash streams', async () => {
    const { ctx, agents, emitStream } = createEventHost()
    const cancelled: string[] = []
    const steered: unknown[] = []
    const flashAgent = {
      ...makeAgent('deepseek-official', 'deepseek-flash', 'sess-collapse-flash'),
      cancel: () => cancelled.push('flash'),
      steer: (msg: unknown) => steered.push(msg),
    }
    const proAgent = {
      ...makeAgent('deepseek-official', 'deepseek-v4-pro', 'sess-collapse-pro'),
      cancel: () => cancelled.push('pro'),
      steer: (msg: unknown) => steered.push(msg),
    }
    agents.set('sess-collapse-flash', flashAgent)
    agents.set('sess-collapse-pro', proAgent)

    const handle = installDeepSeekV41FlashOptimizations(ctx, {
      collapseGuardOptions: { cooldownMs: 0 },
    })

    const degenerateSentence = 'Wait let me double check the exact same step again right now. '
    const chunks = Array.from({ length: 60 }, () => ({ type: 'reasoning-delta', text: degenerateSentence }))

    const flashReceived: unknown[] = []
    for await (const chunk of emitStream({ model: 'deepseek-flash', sessionId: 'sess-collapse-flash', signal: new AbortController().signal }, chunks)) {
      flashReceived.push(chunk)
    }
    expect(flashReceived.length).toBeLessThan(chunks.length)
    expect(cancelled).toEqual(['flash'])

    const proReceived: unknown[] = []
    for await (const chunk of emitStream({ provider: 'deepseek-official', model: 'deepseek-v4-pro', sessionId: 'sess-collapse-pro', signal: new AbortController().signal }, chunks)) {
      proReceived.push(chunk)
    }
    expect(proReceived.length).toBe(chunks.length)
    expect(cancelled).toEqual(['flash'])

    handle.dispose()
  })
})

describe('Existing prefix-cache & compaction guards isolated to DeepSeek V4.1 Flash', () => {
  it('skips post-hoc tool result pruning for V4.1 Flash without skipping sibling models on the same provider', () => {
    const mkSession = (provider: string, model: string) => ({
      requestHeader: () => ({ config: { provider, model } }),
    })
    expect(shouldSkipPruningForSession(mkSession('deepseek-official', 'deepseek-flash'))).toBe(true)
    expect(shouldSkipPruningForSession(mkSession('unmanaged-provider', 'deepseek-v4.1-flash-1017'))).toBe(true)
    expect(shouldSkipPruningForSession(mkSession('deepseek-official', 'deepseek-v4-pro'), undefined, true, false)).toBe(false)
    expect(shouldSkipPruningForSession(mkSession('deepseek-official', 'deepseek-chat'))).toBe(false)
    expect(shouldSkipPruningForSession(mkSession('unmanaged-provider', 'gpt-6.1-sol'))).toBe(false)
    expect(shouldSkipPruningForSession(mkSession('opendesign', 'gpt-6.1-sol'))).toBe(true)
    expect(shouldSkipPruningForSession(mkSession('qoder', 'DeepSeek-Flash'))).toBe(true)

    expect(shouldSkipPruningForSession(mkSession('unmanaged-provider', 'deepseek-v4.1-flash'), new Set())).toBe(false)

    let enabled = true
    const prunerCalls: unknown[] = []
    const fakePruner = {
      pruneSession(session: unknown) {
        prunerCalls.push(session)
        return { pruned: [{ originalSeq: 1 }], charsRemoved: 100 }
      },
    }
    const guard = installToolResultPrunerGuard({}, { skipDeepSeekV41Flash: () => enabled })
    expect(guard.wrapPruner(fakePruner)).toBe(true)
    expect(fakePruner.pruneSession(mkSession('unmanaged-provider', 'deepseek-v4.1-flash'))).toEqual({ pruned: [], charsRemoved: 0 })
    expect(prunerCalls).toHaveLength(0)
    expect(fakePruner.pruneSession(mkSession('unmanaged-provider', 'gpt-6.1-sol'))).toEqual({ pruned: [{ originalSeq: 1 }], charsRemoved: 100 })
    expect(prunerCalls).toHaveLength(1)
    enabled = false
    expect(fakePruner.pruneSession(mkSession('unmanaged-provider', 'deepseek-v4.1-flash'))).toEqual({ pruned: [{ originalSeq: 1 }], charsRemoved: 100 })
    guard.dispose()
  })

  it('freezes PTC tools:sdk and Timeline planning sections for V4.1 Flash while leaving sibling models untouched', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const ptcGuard = installPtcSdkCacheGuard(ctx)
    const timelineGuard = installTimelineCacheGuard(ctx)

    const flashAgent = makeAgent('unmanaged-provider', 'deepseek-v4.1-flash')
    const gptAgent = makeAgent('unmanaged-provider', 'gpt-6.1-sol')

    const sdkV1 = { sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK_V1' }] }
    const sdkV2 = { sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK_V2' }] }
    await emitWaterfall('system-prompt/assemble', [sdkV1, { scope: flashAgent }], () => sdkV1)
    const flashSdkSecond = await emitWaterfall('system-prompt/assemble', [sdkV2, { scope: flashAgent }], () => sdkV2)
    expect(flashSdkSecond.sections[0]?.text).toBe('SDK_V1')

    await emitWaterfall('system-prompt/assemble', [sdkV1, { scope: gptAgent }], () => sdkV1)
    const gptSdkSecond = await emitWaterfall('system-prompt/assemble', [sdkV2, { scope: gptAgent }], () => sdkV2)
    expect(gptSdkSecond.sections[0]?.text).toBe('SDK_V2')

    const tl1 = { sections: [{ name: TIMELINE_SECTION, text: 'TL_ZH' }] }
    const tl2 = { sections: [{ name: TIMELINE_SECTION, text: 'TL_EN' }] }
    await emitWaterfall('system-prompt/assemble', [tl1, { scope: flashAgent }], () => tl1)
    const flashTlSecond = await emitWaterfall('system-prompt/assemble', [tl2, { scope: flashAgent }], () => tl2)
    expect(flashTlSecond.sections[0]?.text).toBe('TL_ZH')

    await emitWaterfall('system-prompt/assemble', [tl1, { scope: gptAgent }], () => tl1)
    const gptTlSecond = await emitWaterfall('system-prompt/assemble', [tl2, { scope: gptAgent }], () => tl2)
    expect(gptTlSecond.sections[0]?.text).toBe('TL_EN')

    ptcGuard.dispose()
    timelineGuard.dispose()
  })

  it('leaves DeepSeek V4.1 Flash on DSH default compaction policy without injecting overrides', () => {
    const engine = {
      config: {
        modelPolicies: [] as Array<{ provider: string; model: string }>,
      },
      compactIfNeeded(_agent: unknown) {
        return null
      },
    }
    const guard = installCompactionPolicyGuard({})
    expect(guard.patchEngine(engine)).toBe(true)

    engine.compactIfNeeded(makeAgent('deepseek-official', 'deepseek-flash'))
    engine.compactIfNeeded(makeAgent('opendesign', 'deepseek-v4.1-flash-1017'))

    expect(engine.config.modelPolicies.find(
      p => p.provider === 'deepseek-official' && p.model === 'deepseek-flash',
    )).toBeUndefined()
    expect(engine.config.modelPolicies.find(
      p => p.provider === 'opendesign' && p.model === 'deepseek-v4.1-flash-1017',
    )).toBeUndefined()

    guard.dispose()
  })

  it('allows cache_warmup_result readback on official DeepSeek V4.1 Flash while rejecting official deepseek-v4-pro', async () => {
    const store = {
      put: vi.fn(),
      page: vi.fn(async () => ({ content: 'slice', complete: true, offset: 0, totalChars: 5, omitted: 0 })),
      release: vi.fn(async () => true),
    }
    const tool = createCacheWarmupResultTool({
      provider: 'kimi-code',
      allowProvider: provider => provider === 'kimi-code',
      allowRoute: route => isDeepSeekV41Flash(route.model, route.provider),
      routeOf: exec => {
        const agent = (exec as { agent: { provider: string; model: string; id: string } }).agent
        return { provider: agent.provider, model: agent.model, sessionId: agent.id }
      },
      store: () => store as never,
    })

    const flashOk = await (tool.execute as (args: unknown, exec: unknown) => Promise<{ ok: boolean; text?: string }>)({
      action: 'page',
      refId: 'ref://s1/abc',
    }, { agent: { provider: 'deepseek-official', model: 'deepseek-flash', id: 's1' } })
    expect(flashOk.ok).toBe(true)
    expect(flashOk.text).toBe('slice')

    const proDenied = await (tool.execute as (args: unknown, exec: unknown) => Promise<{ ok: boolean; error?: { code: string } }>)({
      action: 'page',
      refId: 'ref://s2/abc',
    }, { agent: { provider: 'deepseek-official', model: 'deepseek-v4-pro', id: 's2' } })
    expect(proDenied.ok).toBe(false)
    expect(proDenied.error?.code).toBe('WRONG_PROVIDER')
  })

  it('recovers unfinished todos from sessionProjections (todos -> todoReminder -> todo/write events) for V4.1 Flash state anchor', async () => {
    let projectedTodos: unknown = null
    let projectedReminder: unknown = {
      unfinishedTodos: [
        { content: 'Run full test suite', status: 'in_progress' },
        { content: 'Update changelog', status: 'pending' },
      ],
      assistantMessagesSinceAnchor: 5,
    }
    const { ctx, emitWaterfall } = createEventHost()
    ;(ctx as Record<string, unknown>)['get'] = (name: string) => name === 'sessionProjections'
      ? {
          stateOf: (_session: unknown, key: string) => {
            if (key === 'todos') return projectedTodos
            if (key === 'todoReminder') return projectedReminder
            return undefined
          },
        }
      : undefined

    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 2,
      contextWatermarks: [],
      estimateContextTokens: () => 0,
    })
    const agent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-todo-proj', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Ship release safely' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const anchored = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    expect(anchored.messages).toHaveLength(1)
    expect(anchored.messages[0]!.content[0]!.text).toContain('TASKS: 0/2 done | NOW: Run full test suite | NEXT: Update changelog')

    projectedTodos = [
      { content: 'Run full test suite', status: 'completed' },
      { content: 'Update changelog', status: 'in_progress' },
    ]
    await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const updated = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    expect(updated.messages[0]!.content[0]!.text).toContain('TASKS: 1/2 done | NOW: Update changelog')

    projectedTodos = undefined
    projectedReminder = undefined
    const eventAgent = {
      id: 'sess-todo-events',
      options: { provider: 'opendesign', model: 'deepseek-v4.1-flash', reasoningEffort: 'high' },
      session: {
        header: { id: 'sess-todo-events' },
        events: [
          { type: 'todo/write', data: { todos: [{ content: 'Verify build', status: 'pending' }] } },
        ],
      },
    }
    await emitWaterfall('agent/pre-step', [{ agent: eventAgent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await emitWaterfall('agent/pre-step', [{ agent: eventAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const fromEvents = await emitWaterfall('agent/pre-step', [{ agent: eventAgent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    expect(fromEvents.messages[0]!.content[0]!.text).toContain('TASKS: 0/1 done | NEXT: Verify build')
    dispose()
  })

  it('defers periodic anchors in low-context sessions without open tasks until 2x interval or token threshold', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    let approx = 20_000
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      mode: 'full',
      stepInterval: 3,
      minPeriodicTokens: 64_000,
      contextWatermarks: [],
      estimateContextTokens: () => approx,
    })
    const agent = makeAgent('opendesign', 'deepseek-v4.1-flash-1017', 'sess-low-ctx-quiet', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Polish docs' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    for (let step = 1; step <= 5; step += 1) {
      const res = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
      expect(res.messages).toHaveLength(0)
    }
    const fallback = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(fallback.messages).toHaveLength(1)

    approx = 70_000
    for (let step = 1; step <= 2; step += 1) {
      const res = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
      expect(res.messages).toHaveLength(0)
    }
    const highCtx = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(highCtx.messages).toHaveLength(1)
    dispose()
  })

  it('scales watermarks to the active route window, prefers real stream usage, and resets cleanly after compaction', async () => {
    const { ctx, listeners, emitWaterfall } = createEventHost()
    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      resolveContextWindow: () => 131_072,
    })
    const events: Array<{ type: string; data: unknown }> = [
      { type: 'user/message', data: { content: 'x'.repeat(200_000) } },
      { type: 'compaction/end', data: { summary: 'short summary' } },
      { type: 'user/message', data: { content: 'after compaction' } },
    ]
    const postCompactEst = defaultEstimateContextTokens({ session: { events } }, 0)
    expect(postCompactEst).toBeLessThan(100)

    const agent = makeAgent('codearts', 'deepseek-v4.1-flash', 'sess-v41-usage', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Audit route budgets' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))

    // 辅助请求（带 purpose）绝不污染主会话真实 token 计数
    const streamChain = listeners.get('llm/stream') ?? []
    const runStream = async (req: unknown, chunks: unknown[]) => {
      let idx = 0
      const dispatch = (): AsyncIterable<unknown> => idx >= streamChain.length
        ? (async function* () { for (const c of chunks) yield c })()
        : streamChain[idx++]!(req, dispatch) as AsyncIterable<unknown>
      for await (const _ of dispatch()) { /* drain */ }
    }
    await runStream({ sessionId: 'sess-v41-usage', purpose: 'goal-summary' }, [
      { type: 'usage', usage: { inputTokens: 120_000, outputTokens: 20 } },
    ])
    const afterAux = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(afterAux.messages).toHaveLength(0)

    // 131,072 * 0.28 = 37,000 首水位；主请求上报 inputTokens + cacheReadTokens = 38,000 立即触发
    await runStream({ sessionId: 'sess-v41-usage' }, [
      { type: 'usage', usage: { inputTokens: 8_000, cacheReadTokens: 30_000, outputTokens: 50 } },
    ])
    const wm = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wm.messages).toHaveLength(1)
    expect(wm.messages[0]!.content[0]!.text).toContain('trigger=watermark')

    // 压缩后重置用量与已跨水位：先补发 compaction，再涨到 39K 时重新触发 watermark
    for (const listener of listeners.get('session/event') ?? []) {
      listener({ id: 'sess-v41-usage' }, { type: 'compaction/end' })
    }
    const compacted = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(compacted.messages).toHaveLength(1)
    expect(compacted.messages[0]!.content[0]!.text).toContain('trigger=compaction')

    await runStream({ sessionId: 'sess-v41-usage' }, [
      { type: 'usage', usage: { inputTokens: 39_000, outputTokens: 10 } },
    ])
    const wmAfterCompact = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wmAfterCompact.messages).toHaveLength(1)
    expect(wmAfterCompact.messages[0]!.content[0]!.text).toContain('trigger=watermark')
    dispose()
  })

  it('shares session ledger across open-models and V4.1 Flash so mid-session switching preserves tasks, files, and HANDOFF', async () => {
    const { ctx, emitWaterfall } = createEventHost()
    const store = createStateAnchorSessionStore()
    let activeWin = 1_000_000
    let approx = 120_000
    const disposeFlash = installDeepSeekV41FlashStateAnchor(ctx, {
      sessionStore: store,
      stepInterval: 20,
      resolveContextWindow: () => activeWin,
      estimateContextTokens: () => approx,
    })
    const disposeOpen = installOpenModelStateAnchor(ctx, {
      sessionStore: store,
      stepIntervalOverride: 20,
      resolveContextWindow: () => activeWin,
      estimateContextTokens: () => approx,
    })

    const glm = makeAgent('glm-coding-plan', 'GLM-5.4', 'sess-shared-handoff', 'high')
    const flash = makeAgent('codearts', 'deepseek-v4.1-flash', 'sess-shared-handoff', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Unify state anchor ledger' }] }
    await emitWaterfall('agent/pre-step', [{ agent: glm, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await emitWaterfall(
      'tools/post-execute',
      [{ name: 'todo_write', agent: glm, arguments: { todos: [{ content: 'Finish migration', status: 'in_progress' }] } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    await emitWaterfall(
      'tools/post-execute',
      [{ name: 'read', agent: glm, arguments: { path: 'src/shared-ledger.ts' } }, { isError: false, content: [] }],
      () => ({ kind: 'accept' }),
    )
    for (let i = 0; i < ANCHOR_TASK_STALE_STEP_THRESHOLD; i += 1) {
      await emitWaterfall('agent/pre-step', [{ agent: glm, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    }

    // 从 1M 的 GLM-5.4 切到 256K 的 V4.1 Flash：当前 120K 立即跨过新窗口首水位（72K）并触发 HANDOFF
    activeWin = 256_000
    const switchNotice = {
      role: 'user',
      content: [{ type: 'text', text: 'Model switched from GLM-5.4 to deepseek-v4.1-flash' }],
      source: { kind: 'model-selection', form: 'notice' },
    }
    const switched = await emitWaterfall('agent/pre-step', [{ agent: flash, messages: [switchNotice] }], () => ({ kind: 'enter', messages: [switchNotice] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    const anchor = switched.messages.at(-1)?.content[0]?.text ?? ''
    expect(anchor).toContain(DEEPSEEK_V41_FLASH_ANCHOR_PREFIX)
    expect(anchor).toContain('trigger=watermark')
    expect(anchor).toContain('GOAL: Unify state anchor ledger')
    expect(anchor).toContain('HANDOFF: verify/update TASKS once after model change')
    expect(anchor).toContain('FILES: src/shared-ledger.ts')

    disposeOpen()
    disposeFlash()
    store.clear()
  })

  it('preserves TASKS, HANDOFF, and recent FILES when rendering a long numbered GOAL, and backs off periodic anchors over long runs', async () => {
    const longGoal = Array.from({ length: 20 }, (_, i) => `${i + 1}. Complete step ${i + 1} carefully`).join(' ')
    expect(longGoal.length).toBeGreaterThan(500)
    const rendered = renderStateAnchorText({
      step: 14,
      reason: 'periodic',
      goal: longGoal,
      tasks: '2/5 done | NOW: Update dispatcher | NEXT: Run suite',
      taskStaleSteps: ANCHOR_TASK_STALE_STEP_THRESHOLD,
      taskHandoff: true,
      activeFiles: ['src/first.ts', 'src/second.ts'],
      consecutiveErrors: 0,
    })
    expect(rendered).toContain('1. Complete step 1')
    expect(rendered).toContain('20. Complete step 20')
    expect(rendered).toContain('HANDOFF: verify/update TASKS once after model change')
    expect(rendered).toContain('FILES:')
    expect(rendered).toContain('src/second.ts')
    expect(rendered).toContain('RULE:')

    expect(deriveAnchorSchedule(131_072, ANCHOR_TIER_SPECS['v41-flash'])).toEqual({
      stepInterval: 14,
      minPeriodicTokens: 18_000,
      watermarks: [37_000, 73_000, 105_000],
    })
    expect(effectivePeriodicInterval(14, 0, false)).toBe(14)
    expect(effectivePeriodicInterval(14, 2, true)).toBe(21)
    expect(effectivePeriodicInterval(14, 3, false)).toBe(21)
    expect(effectivePeriodicInterval(14, 5, false)).toBe(28)
    expect(effectivePeriodicInterval(14, 5, true)).toBe(35)
    expect(DEEPSEEK_V41_FLASH_DISCIPLINE_TEXT).not.toContain('and repeated checks.')
  })

  it('populates context window non-blockingly from llm.resolveModelInfo and invalidates on llm/adapters-updated', async () => {
    const { ctx, listeners, emitWaterfall } = createEventHost()
    let advertised = 131_072
    const resolveModelInfo = vi.fn(async () => ({ contextWindow: advertised }))
    const baseGet = ctx.get
    ;(ctx as Record<string, unknown>)['get'] = (name: string) =>
      name === 'llm' ? { resolveModelInfo } : baseGet(name)

    const dispose = installDeepSeekV41FlashStateAnchor(ctx, {
      estimateContextTokens: () => 40_000,
    })
    const agent = makeAgent('codearts', 'deepseek-v4.1-flash', 'sess-llm-win', 'high')
    const goal = { role: 'user', content: [{ type: 'text', text: 'Check dynamic window cache' }] }
    await emitWaterfall('agent/pre-step', [{ agent, messages: [goal] }], () => ({ kind: 'enter', messages: [goal] }))
    await Promise.resolve()
    await Promise.resolve()
    expect(resolveModelInfo).toHaveBeenCalledTimes(1)

    // 131K * 0.28 = 37K < 40K → 立即触发水位
    const wm = await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wm.messages).toHaveLength(1)
    expect(wm.messages[0]!.content[0]!.text).toContain('trigger=watermark')
    expect(resolveModelInfo).toHaveBeenCalledTimes(1)

    // 目录更新后清空缓存，下次重新查询
    advertised = 1_000_000
    for (const listener of listeners.get('llm/adapters-updated') ?? []) listener()
    await emitWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    await Promise.resolve()
    expect(resolveModelInfo).toHaveBeenCalledTimes(2)
    dispose()
  })
})
