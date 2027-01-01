import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'
import {
  REASONING_SEED_EXCHANGES,
  REASONING_SEED_ID_PREFIX,
  REASONING_SEED_INITIAL_EXCHANGES,
  buildReasoningSeedMessages,
  insertReasoningSeed,
  installDeepSeekV41FlashReasoningSeed,
  reasoningSeedCarriage,
  resolveReasoningSeedSelection,
  shouldSeedRequest,
  shouldSeedLocalRequest,
  type ReasoningSeedChunk,
  type ReasoningSeedSelection,
  type ReasoningSeedStreamListener,
  type ReasoningSeedStreamOptions,
  type SeedMessage,
} from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { buildArkChatRequest } from '../../src/host/providers/volcengine-ark/mapper.ts'
import { buildQianwenChatRequest } from '../../src/host/providers/qianwen-token-plan/mapper.ts'
import { buildOpenCodeZenChatRequest } from '../../src/host/providers/opencode-zen/mapper.ts'
import { buildOpenCodeGoChatRequest } from '../../src/host/providers/opencode-go/mapper.ts'
import { buildRelayOneChatRequest } from '../../src/host/providers/relayone/mapper-openai.ts'
import { mergeRelayOneCatalog } from '../../src/host/providers/relayone/model-catalog.ts'
import { defaultRelayOneSettings } from '../../src/host/providers/relayone/token-store.ts'
import { buildOpenAIRequest as buildCommandCodeChatRequest } from '../../src/host/providers/command-code/mapper.ts'
import { buildQoderChatRequest, DEFAULT_QODER_WIRE_REQUEST_OPTIONS } from '../../src/host/providers/qoder/mapper.ts'
import { buildMinimaxRequest } from '../../src/host/providers/minimax-code/mapper.ts'
import { buildCodeartsChatRequest } from '../../src/host/providers/codearts/mapper.ts'
import { buildChatRequest as buildWorkBuddyChatRequest } from '../../src/host/providers/workbuddy/mapper.ts'
import type { OpenCodeZenModelEntry } from '../../src/host/providers/opencode-zen/model-catalog.ts'
import { reasoningSeedReplayText } from '../../src/host/common/reasoning-seed-replay.ts'
import { DEFAULT_REASONING_SEED_TARGETS, REASONING_SEED_MODEL_IDS } from '../../src/shared/reasoning-seed-models.ts'

const TOOLS = [{ name: 'code_run', description: 'run', parameters: { type: 'object' } }]

function conversation(): SeedMessage[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
  ]
}

function request(overrides: Partial<ReasoningSeedStreamOptions> = {}): ReasoningSeedStreamOptions {
  return { provider: 'deepseek-account', model: 'deepseek-flash', tools: TOOLS, messages: conversation(), reasoningEffort: 'max', ...overrides }
}

async function* once(): AsyncIterable<ReasoningSeedChunk> {
  yield { type: 'finish' }
}

function harness(
  selection: () => ReasoningSeedSelection = () => ({ models: REASONING_SEED_MODEL_IDS }),
  services: Record<string, unknown> = {},
): () => ReasoningSeedStreamListener {
  let listener: ReasoningSeedStreamListener | undefined
  installDeepSeekV41FlashReasoningSeed({
    on: (_event: string, registered: ReasoningSeedStreamListener) => {
      listener = registered
      return () => { listener = undefined }
    },
    get: (name: string) => services[name],
  }, { selection })
  return () => {
    if (listener === undefined) throw new Error('no llm/stream listener was registered')
    return listener
  }
}

async function drain(listener: ReasoningSeedStreamListener, options: ReasoningSeedStreamOptions): Promise<void> {
  for await (const _chunk of listener(options, once)) {  }
}

describe('reasoning seed gating', () => {
  it('resolves exact provider routes, including a live volatile list', () => {
    const route = { provider: 'qoder', model: 'MiniMax-M4' }
    expect(resolveReasoningSeedSelection()).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })
    expect(resolveReasoningSeedSelection({ reasoningSeedTargets: [route] })).toEqual({ targets: [route] })
    expect(resolveReasoningSeedSelection({ reasoningSeedTargets: [] })).toEqual({ targets: [] })
    expect(resolveReasoningSeedSelection({ reasoningSeedTargets: [route, route, { provider: ' ', model: 'x' }] }))
      .toEqual({ targets: [route] })
    let live: readonly { provider: string; model: string }[] | undefined
    const config = { reasoningSeedTargets: { get: () => live } }
    expect(resolveReasoningSeedSelection(config)).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })
    live = [route]
    expect(resolveReasoningSeedSelection(config)).toEqual({ targets: [route] })
  })

  it('migrates the two legacy switches only while the route list is absent', () => {
    expect(resolveReasoningSeedSelection({ deepseekV41FlashReasoningSeed: true })).toEqual({ models: ['deepseek-v41-flash'] })
    expect(resolveReasoningSeedSelection({ minimaxM4ReasoningSeed: true })).toEqual({ models: ['minimax-m4'] })
    expect(resolveReasoningSeedSelection({ deepseekV41FlashReasoningSeed: true, minimaxM4ReasoningSeed: true }))
      .toEqual({ models: ['deepseek-v41-flash', 'minimax-m4'] })
    expect(resolveReasoningSeedSelection({
      reasoningSeedTargets: [],
      deepseekV41FlashReasoningSeed: true,
      minimaxM4ReasoningSeed: true,
    })).toEqual({ targets: [] })
    expect(resolveReasoningSeedSelection({
      reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }],
      deepseekV41FlashReasoningSeed: true,
    })).toEqual({ targets: [{ provider: 'qoder', model: 'MiniMax-M4' }] })
  })

  it('accepts supported Chat and MiniMax DeepSeek routes and rejects unsupported routes or models', () => {
    const minimaxDeepSeek = { provider: 'minimax-code', model: 'DeepSeek-Flash' }
    expect(shouldSeedRequest(request(minimaxDeepSeek), undefined, { targets: [minimaxDeepSeek] })).toBe(true)
    expect(shouldSeedRequest(request({ provider: 'qoder', model: 'GLM-5.4' }), undefined, {
      targets: [{ provider: 'qoder', model: 'GLM-5.4' }],
    })).toBe(true)
    // M3.1 的早期否定结论来自 Messages/Code 线路；具备 Chat 思考承载的线路可以显式选择。
    for (const [provider, model] of [
      ['tencent-tokenhub', 'minimax-m3.1-flash'],
      ['command-code', 'minimax/minimax-m3.1-flash'],
      ['qoder', 'MiniMax-M3.1-Flash'],
    ] as const) {
      expect(shouldSeedRequest(request({ provider, model }), undefined, {
        targets: [{ provider, model }],
      }), `${provider}/${model}`).toBe(true)
    }
    expect(shouldSeedRequest(request({ provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' }), undefined, {
      targets: [{ provider: 'minimax-code', model: 'MiniMax-M3.1-Flash' }],
    })).toBe(false)
    expect(shouldSeedRequest(request({ provider: 'tencent-tokenhub', model: 'MiniMax-M4' }), undefined, {
      targets: [{ provider: 'tencent-tokenhub', model: 'MiniMax-M4' }],
    })).toBe(true)
    expect(shouldSeedRequest(request({ provider: 'minimax-code', model: 'MiniMax-M3' }), undefined, {
      targets: [{ provider: 'minimax-code', model: 'MiniMax-M3' }],
    })).toBe(false)
    for (const [provider, model] of [
      ['qoder', 'Qwen4-Max'], ['qoder', 'Step-5'], ['qoder', 'Kimi-K3.1-Pro'],
      ['deepseek-account', 'deepseek-v4-pro'],
      ['qoder', 'Claude-Opus-4.5'], ['qoder', 'gpt-5.2'], ['qoder', 'gemini-2.5-pro'],
    ]) {
      expect(shouldSeedRequest(request({ provider, model }), undefined, {
        targets: [{ provider, model }],
      }), `${provider}/${model}`).toBe(false)
    }
    for (const model of ['minimax-m4', 'glm-5.4', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'deepseek-v4-pro', 'minimax-m3.1-flash', 'hy4std']) {
      expect(shouldSeedRequest(request({ provider: 'workbuddy-subscription', model }), undefined, {
        targets: [{ provider: 'workbuddy-subscription', model }],
      }), `workbuddy/${model}`).toBe(true)
    }
    for (const model of [
      'kimi-k3.1-pro', 'step-5', 'qwen4-max', 'default-model', 'kling-video-v3',
      'gpt-6-astra', 'claude-sonnet-5', 'gemini-3.8-flash', 'grok-4.7',
    ]) {
      expect(shouldSeedRequest(request({ provider: 'workbuddy-subscription', model }), undefined, {
        targets: [{ provider: 'workbuddy-subscription', model }],
      }), `workbuddy/${model}`).toBe(false)
    }
  })

  it('gates an exact route and still rejects models or lines without seed support', () => {
    expect(shouldSeedRequest(request(), undefined, {
      targets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    })).toBe(true)
    expect(shouldSeedRequest(request(), undefined, {
      targets: [{ provider: 'deepseek-official', model: 'deepseek-flash' }],
    })).toBe(false)
    expect(shouldSeedRequest(request(), undefined, {
      targets: [{ provider: 'deepseek-account', model: 'deepseek-v4.1-flash' }],
    })).toBe(false)

    for (const [provider, model] of [['qoder', 'MiniMax-M4'], ['minimax-code', 'MiniMax-M4'], ['minimax-code', 'minimax/minimax-m4']]) {
      expect(shouldSeedRequest(request({ provider, model }), undefined, { models: [] }), `${provider}/${model} off`).toBe(false)
      expect(shouldSeedRequest(request({ provider, model }), undefined, { models: ['deepseek-v41-flash'] }), `${provider}/${model} other model`).toBe(false)
      expect(shouldSeedRequest(request({ provider, model }), undefined, { models: ['minimax-m4'] }), `${provider}/${model} on`).toBe(provider === 'qoder')
      expect(shouldSeedRequest(request({ provider, model }), undefined, {
        targets: [{ provider, model }],
      }), `${provider}/${model} exact`).toBe(provider === 'qoder')
    }
    for (const provider of ['opendesign', 'tencent-tokenhub', 'qianfan-token-plan']) {
      expect(shouldSeedRequest(request({ provider, model: 'minimax-m4' }), undefined, { models: ['minimax-m4'] }), provider).toBe(true)
    }
    for (const model of ['MiniMax-M3', 'minimax-m3.1-flash', 'minimax-m4-highspeed', 'mmodel_latest']) {
      expect(shouldSeedRequest(request({ provider: 'qoder', model }), undefined, { models: ['minimax-m4'] }), model).toBe(false)
    }
    expect(shouldSeedRequest(request(), undefined, { models: ['minimax-m4'] })).toBe(false)
    expect(reasoningSeedCarriage('minimax-code')).toBeUndefined()
    expect(reasoningSeedCarriage('minimax-code', 'DeepSeek-Flash')).toBe('unsigned-thinking')
    expect(reasoningSeedCarriage('minimax-code', 'MiniMax-M4')).toBeUndefined()
    expect(reasoningSeedCarriage('codearts')).toBe('marker')
  })

  it('covers V4.1 Flash on every line that can carry the seed reasoning at any non-disabled effort', () => {
    const routes: readonly (readonly [string, string])[] = [
      ['deepseek-account', 'deepseek-flash'],
      ['deepseek-official', 'deepseek-v4.1-flash'],
      ['deepseek-official', 'deepseek-v4.1-flash-1214'],
      ['relayone', 'deepseek-v4.1-flash-1214'],
      ['opencode-zen', 'deepseek/deepseek-v4.1-flash-1214'],
      ['cline-pass', 'cline-pass/deepseek-v4.1-flash-1017'],
      ['opendesign', 'deepseek-v4.1-flash-eco'],
      ['volcengine-ark', 'deepseek-v4.1-flash'],
      ['tencent-tokenhub', 'deepseek-v4.1-flash-1017'],
      ['qianfan-token-plan', 'deepseek-v4.1-flash'],
      ['alibaba-token-plan', 'deepseek-v4.1-flash'],
      ['qianwen-token-plan', 'deepseek-v4.1-flash'],
      ['opencode-zen', 'deepseek-v4.1-flash-free'],
      ['opencode-go', 'deepseek-v4.1-flash'],
      ['relayone', 'deepseek-v4.1-flash-1017'],
      ['command-code', 'deepseek/deepseek-v4.1-flash'],
      ['minimax-code', 'DeepSeek-Flash'],
      ['qoder', 'DeepSeek-Flash'],
      ['codearts', 'deepseek-v4.1-flash'],
      ['workbuddy-subscription', 'deepseek-v4.1-flash'],
      ['workbuddy-subscription', 'deepseek-v4.1-flash-sg'],
    ]
    for (const [provider, model] of routes) {
      for (const effort of ['max', 'MAX', ' max ', 'high', 'low', undefined, '', 'maximum']) {
        expect(shouldSeedRequest(request({ provider, model, reasoningEffort: effort })), `${provider}/${model} ${String(effort)}`).toBe(true)
      }
      for (const effort of ['off', ' OFF ', 'none', 'disabled']) {
        expect(shouldSeedRequest(request({ provider, model, reasoningEffort: effort })), `${provider}/${model} ${effort}`).toBe(false)
      }
    }
    const selections: ReasoningSeedSelection[] = [
      { models: ['deepseek-v41-flash'] },
      { targets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }] },
    ]
    for (const selection of selections) {
      expect(shouldSeedRequest(request(), undefined, selection)).toBe(true)
      expect(shouldSeedRequest(request({ reasoningEffort: 'high' }), undefined, selection)).toBe(true)
    }
  })

  it('skips lines measured or expected to drop historical reasoning', () => {
    for (const provider of ['some-pi-ai-route']) {
      expect(reasoningSeedCarriage(provider)).toBeUndefined()
      expect(shouldSeedRequest(request({ provider, model: 'deepseek-v4.1-flash' }))).toBe(false)
    }
    expect(reasoningSeedCarriage('workbuddy-subscription')).toBeUndefined()
    expect(reasoningSeedCarriage('workbuddy-subscription', 'minimax-m4')).toBe('chat-reasoning')
    expect(reasoningSeedCarriage('workbuddy-subscription', 'deepseek-v4.1-flash')).toBe('chat-reasoning')
    expect(reasoningSeedCarriage('workbuddy-subscription', 'deepseek-v4.1-flash-sg')).toBe('chat-reasoning')
    expect(reasoningSeedCarriage('workbuddy-subscription', 'deepseek-v4-pro')).toBe('chat-reasoning')
    expect(reasoningSeedCarriage('workbuddy-subscription', 'kimi-k3.1-pro')).toBeUndefined()
    expect(reasoningSeedCarriage('workbuddy-subscription', 'gpt-6-astra')).toBeUndefined()
    expect(reasoningSeedCarriage('workbuddy-subscription', 'gemini-3.8-flash')).toBeUndefined()
  })

  it('lets the host veto a line at request time', () => {
    const zdrOff = (provider: string) => provider !== 'command-code'
    expect(shouldSeedRequest(request({ provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' }), zdrOff)).toBe(false)
    expect(shouldSeedRequest(request({ provider: 'opencode-zen', model: 'deepseek-v4.1-flash' }), zdrOff)).toBe(true)
  })

  it('defers adapter-seeded routes to the protocol-aware local gate', () => {
    const route = { provider: 'sub2api', model: 'deepseek-v4.1-flash' }
    const selection = { targets: [route] }
    expect(reasoningSeedCarriage('sub2api', route.model)).toBe('marker')
    expect(shouldSeedRequest(request(route), undefined, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request(route), undefined, selection)).toBe(true)
    expect(shouldSeedLocalRequest(request({ ...route, provider: 'qoder' }), undefined, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request({ ...route, purpose: 'title' }), undefined, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request({ ...route, tools: [] }), undefined, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request({ ...route, reasoningEffort: 'off' }), undefined, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request({ ...route, reasoningEffort: 'high' }), undefined, selection)).toBe(true)
    expect(shouldSeedLocalRequest(request(route), () => false, selection)).toBe(false)
    expect(shouldSeedLocalRequest(request(route), undefined, { targets: [{ provider: 'sub2api', model: 'deepseek-v4-pro' }] })).toBe(false)
  })

  it('skips other models, auxiliary calls, tool-less requests and disabled thinking', () => {
    expect(shouldSeedRequest(request({ model: 'deepseek-v4-pro' }))).toBe(false)
    expect(shouldSeedRequest(request({ provider: 'kimi-code', model: 'k3.1-pro' }))).toBe(false)
    expect(shouldSeedRequest(request({ purpose: 'compaction' }))).toBe(false)
    expect(shouldSeedRequest(request({ tools: [] }))).toBe(false)
    expect(shouldSeedRequest(request({ reasoningEffort: 'off' }))).toBe(false)
    expect(shouldSeedRequest(request({ reasoningEffort: 'none' }))).toBe(false)
    expect(shouldSeedRequest(request({ reasoningEffort: 'high' }))).toBe(true)
    expect(shouldSeedRequest(request({ reasoningEffort: 'low' }))).toBe(true)
    expect(shouldSeedRequest(request({ reasoningEffort: 'max' }))).toBe(true)
    for (const [provider, model] of [['qoder', 'MiniMax-M4'], ['qoder', 'GLM-5.4']] as const) {
      for (const reasoningEffort of ['high', 'low', 'max', undefined]) {
        expect(shouldSeedRequest(request({ provider, model, reasoningEffort })), `${provider}/${model} ${String(reasoningEffort)}`).toBe(true)
      }
    }
  })
})

describe('reasoning seed placement', () => {
  it('front-loads enough examples after the system message and before the first user turn', () => {
    const seeded = insertReasoningSeed(conversation(), 'deepseek-account', 'deepseek-flash')
    const seedCount = REASONING_SEED_INITIAL_EXCHANGES * 2
    expect(seeded).toHaveLength(2 + seedCount + 1)
    expect(seeded[0]?.role).toBe('system')
    expect(seeded.slice(1, 1 + seedCount).map(message => message.role)).toEqual(
      REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).flatMap(() => ['user', 'assistant']),
    )
    expect(seeded.at(-1)?.content).toEqual([{ type: 'text', text: 'fix the failing test' }])
  })

  it('keeps short live requests ahead of supplemental seeds and host reminders out of the stride', () => {
    const reminder = (kind: string): SeedMessage => ({
      role: 'user', source: { kind }, content: [{ type: 'text', text: '<system-reminder>host context</system-reminder>' }],
    })
    const short = (text: string): SeedMessage => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
    const history: SeedMessage[] = [conversation()[0]!, short('你好'), ...['agent-instructions', 'runtime-context', 'skill-catalog', 'progress-updates-language'].map(reminder)]
    const seeded = insertReasoningSeed(history, 'deepseek-account', 'deepseek-flash')
    expect(seeded.filter(message => /-(?:user|assistant)-/.test(message.id ?? ''))).toHaveLength(REASONING_SEED_INITIAL_EXCHANGES * 2)
    expect(seeded.filter(message => message.role !== 'system' && !message.id?.startsWith(REASONING_SEED_ID_PREFIX))).toEqual(history.slice(1))
    expect(seeded.at(-1)).toBe(history.at(-1))
    expect(JSON.stringify(seeded[seeded.indexOf(history[1]!) - 1]?.content)).toContain('not this session\'s history')
    expect(REASONING_SEED_EXCHANGES[0]!.user).toContain('Practice round 1')

    const followUp = short('继续')
    const followed = [...history, { role: 'assistant', content: [{ type: 'text', text: '你好' }] }, followUp, ...history.slice(2)] as SeedMessage[]
    const next = insertReasoningSeed(followed, 'deepseek-account', 'deepseek-flash')
    const current = next.indexOf(followUp)
    expect(next[current - 1]?.id?.startsWith(REASONING_SEED_ID_PREFIX)).toBe(true)
    expect(next.at(-1)).toBe(followed.at(-1))
    const orphaned = [conversation()[0]!, short('继续'), ...history.slice(2)]
    expect(insertReasoningSeed(orphaned, 'deepseek-account', 'deepseek-flash')).toBe(orphaned)
  })

  it('re-seeds a continuation after a compaction checkpoint and after a leading developer update', () => {
    const checkpoint: SeedMessage = {
      role: 'user', source: { kind: 'compact-checkpoint' },
      content: [{ type: 'text', text: 'compacted history' }],
    }
    const continuation: SeedMessage = {
      role: 'user', source: { kind: 'user' },
      content: [{ type: 'text', text: '继续' }],
    }
    const history: SeedMessage[] = [
      conversation()[0]!,
      checkpoint,
      { role: 'assistant', content: [{ type: 'text', text: 'compacted answer' }] },
      continuation,
    ]
    const seeded = insertReasoningSeed(history, 'deepseek-account', 'deepseek-flash')
    expect(seeded.filter(message => message.id?.startsWith(REASONING_SEED_ID_PREFIX))).not.toHaveLength(0)

    const minimal: SeedMessage[] = [conversation()[0]!, checkpoint, continuation]
    const minimalSeeded = insertReasoningSeed(minimal, 'deepseek-account', 'deepseek-flash')
    expect(minimalSeeded[minimalSeeded.indexOf(continuation) - 1]?.id?.startsWith(REASONING_SEED_ID_PREFIX)).toBe(true)
    expect(insertReasoningSeed(minimalSeeded, 'deepseek-account', 'deepseek-flash')).toBe(minimalSeeded)

    const developerFirst: SeedMessage[] = [conversation()[0]!, { role: 'developer', content: [] }, conversation()[1]!]
    const withDeveloper = insertReasoningSeed(developerFirst, 'deepseek-account', 'deepseek-flash')
    expect(withDeveloper.filter(message => message.id?.startsWith(REASONING_SEED_ID_PREFIX))).not.toHaveLength(0)
  })

  it('keeps earlier seeded prefixes stable as history grows and never splits tool calls from results', () => {
    const history: SeedMessage[] = [conversation()[0]!]
    for (let index = 0; index < 8; index += 1) {
      history.push(
        { role: 'user', content: [{ type: 'text', text: `request ${index}` }] },
        { role: 'assistant', content: [{ type: 'tool-call', id: `call-${index}`, name: 'code_run', arguments: '{}' }] },
        { role: 'tool', content: [{ type: 'text', text: 'ok' }] },
        { role: 'assistant', content: [{ type: 'text', text: `answer ${index}` }] },
      )
    }
    const longest = insertReasoningSeed(history, 'deepseek-account', 'deepseek-flash')
    for (let length = 2; length < history.length; length += 1) {
      const shorter = insertReasoningSeed(history.slice(0, length), 'deepseek-account', 'deepseek-flash')
      expect(longest.slice(0, shorter.length)).toEqual(shorter)
    }
    for (let index = 1; index < longest.length; index += 1) {
      if (longest[index]?.role !== 'tool') continue
      expect(longest[index - 1]?.role).toBe('assistant')
      expect(longest[index - 1]?.id?.startsWith(REASONING_SEED_ID_PREFIX)).not.toBe(true)
    }
  })

  it('is inserted once and leaves a leading non-conversation shape alone', () => {
    const seeded = insertReasoningSeed(conversation(), 'deepseek-account', 'deepseek-flash')
    expect(insertReasoningSeed(seeded, 'deepseek-account', 'deepseek-flash')).toBe(seeded)
    const assistantFirst: SeedMessage[] = [conversation()[0]!, { role: 'assistant', content: [] }, conversation()[1]!]
    expect(insertReasoningSeed(assistantFirst, 'deepseek-account', 'deepseek-flash')).toBe(assistantFirst)
  })

  it('carries telegraphic reasoning as a reasoning block, not as visible text', () => {
    for (const message of buildReasoningSeedMessages('deepseek-account', 'deepseek-flash')) {
      expect(message.id?.startsWith(REASONING_SEED_ID_PREFIX)).toBe(true)
      if (message.role !== 'assistant') continue
      const blocks = message.content as { type: string, text: string }[]
      expect(blocks.map(block => block.type)).toEqual(['reasoning'])
      expect(blocks[0]!.text.length).toBeGreaterThan(80)
    }
  })

  it('omits the replay envelope on official lines and adds a matching one elsewhere', () => {
    const official = buildReasoningSeedMessages('deepseek-account', 'deepseek-flash').find(message => message.role === 'assistant')
    expect(official?.source).toEqual({ kind: 'model', provider: 'deepseek-account', model: 'deepseek-flash' })
    const ark = buildReasoningSeedMessages('volcengine-ark', 'deepseek-v4.1-flash').find(message => message.role === 'assistant')
    const state = (ark?.source as { replayState: { response: Record<string, unknown>, blocks: unknown[] } }).replayState
    expect(state.response).toMatchObject({ provider: 'volcengine-ark', model: 'deepseek-v4.1-flash', form: 'full' })
    expect(state.blocks).toHaveLength((ark?.content ?? []).length)
  })

  it('marks chat-wire seed turns without a line or blocks that signed replay readers would pick up', () => {
    for (const provider of ['opencode-zen', 'opencode-go', 'relayone', 'command-code', 'codearts', 'sub2api']) {
      const seed = buildReasoningSeedMessages(provider, 'deepseek-v4.1-flash').find(message => message.role === 'assistant')
      expect((seed?.source as { replayState: unknown }).replayState).toEqual({ response: { kind: 'reasoning-seed' } })
      expect(reasoningSeedReplayText(seed)).toBe(REASONING_SEED_EXCHANGES[0]!.reasoning)
    }
    expect(reasoningSeedReplayText({ role: 'assistant', content: [{ type: 'reasoning', text: 'own' }], source: { kind: 'model' } })).toBeNull()
  })
})

describe('reasoning seed on real line serializers', () => {
  function seededOptions(provider: string, model: string): GenerateOptions {
    const messages = insertReasoningSeed(conversation(), provider, model)
    return { provider, model, tools: TOOLS, messages: messages as unknown as Message[] } as unknown as GenerateOptions
  }

  it('reaches Ark as reasoning_content on the seed assistant turns', () => {
    const body = buildArkChatRequest(seededOptions('volcengine-ark', 'deepseek-v4.1-flash')).body
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content)).toEqual(REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map(exchange => exchange.reasoning))
    expect(JSON.stringify(assistants.map(message => message.content))).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
  })

  function seedReasoningOf(messages: unknown): unknown[] {
    return (messages as Record<string, unknown>[]).filter(message => message.role === 'assistant').map(message => message.reasoning_content)
  }
  const SEED_REASONING = REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map(exchange => exchange.reasoning)

  it('writes GLM-5.4 seed turns as reasoning_content on Qoder', () => {
    const body = buildQoderChatRequest(
      seededOptions('qoder', 'GLM-5.4'),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { modelKey: 'gmodel_latest', cosyVersion: '1.1.74' } as never,
    )
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content ?? message.reasoning)).toEqual(SEED_REASONING)
  })

  it('reaches Qoder through its DeepSeek-Flash V4.1 alias', () => {
    const body = buildQoderChatRequest(
      seededOptions('qoder', 'DeepSeek-Flash'),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { modelKey: 'dfmodel', cosyVersion: '1.1.74' } as never,
    )
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content ?? message.reasoning)).toEqual(SEED_REASONING)
  })

  it('reaches Qoder for MiniMax-M4 through the requested visible id', () => {
    const body = buildQoderChatRequest(
      seededOptions('qoder', 'MiniMax-M4'),
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { modelKey: 'mmodel_latest', cosyVersion: '1.1.74' } as never,
    )
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content ?? message.reasoning)).toEqual(SEED_REASONING)
  })

  it('still reaches Qoder MiniMax-M4 after a compact checkpoint and a continuation', () => {
    const messages = insertReasoningSeed([
      { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
      { role: 'user', source: { kind: 'compact-checkpoint' }, content: [{ type: 'text', text: 'compacted history' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'previous answer' }] },
      { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '继续' }] },
    ] as SeedMessage[], 'qoder', 'MiniMax-M4')
    const body = buildQoderChatRequest(
      { provider: 'qoder', model: 'MiniMax-M4', tools: TOOLS, messages } as unknown as GenerateOptions,
      undefined as never,
      DEFAULT_QODER_WIRE_REQUEST_OPTIONS,
      { modelKey: 'mmodel_latest', cosyVersion: '1.1.74' } as never,
    )
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    const reasoning = assistants.map(message => message.reasoning_content ?? message.reasoning).filter(Boolean)
    expect(reasoning).toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
  })

  it('leaves MiniMax-M4 on minimax-code unseeded on both scoped and unscoped requests', () => {
    const seeded = seededOptions('minimax-code', 'MiniMax-M4')
    const scoped = buildMinimaxRequest(seeded, undefined, { authOwner: 'owner-hash', route: 'minimax-code' })
    const unscoped = buildMinimaxRequest(seeded)
    for (const body of [scoped, unscoped]) {
      expect(body.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'fix the failing test' }] },
      ])
      expect(JSON.stringify(body)).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
    }
  })

  it('reaches OpenCode Zen chat as reasoning_content', () => {
    const entry = {
      id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', description: null, canonicalId: null, contextWindow: 1_000_000,
      maxOutputTokens: 384_000, reasoningEfforts: [], supportsTools: true, supportsImages: false, free: false, protocol: 'chat',
    } as unknown as OpenCodeZenModelEntry
    const settings = { enabled: true, enabledModelIds: null, selectionVersion: 2, contextWindowOverrides: {}, defaultReasoningEffort: null }
    const body = buildOpenCodeZenChatRequest(seededOptions('opencode-zen', 'deepseek-v4.1-flash'), new Map() as never, entry, settings as never)
    expect(seedReasoningOf(body.messages)).toEqual(SEED_REASONING)
  })

  it('reaches OpenCode Go chat as reasoning_content', () => {
    const entry = { id: 'deepseek-v4.1-flash', supportsTools: true, supportsImages: false, reasoningEfforts: [] } as never
    const settings = { defaultReasoningEffort: null } as never
    const body = buildOpenCodeGoChatRequest(seededOptions('opencode-go', 'deepseek-v4.1-flash'), new Map() as never, entry, settings)
    expect(seedReasoningOf(body.messages)).toEqual(SEED_REASONING)
  })

  it('reaches RelayOne chat as reasoning_content', () => {
    const entry = mergeRelayOneCatalog({ data: [{ id: 'deepseek-v4.1-flash-1017', supported_endpoint_types: ['openai'] }] })[0]!
    const body = buildRelayOneChatRequest(seededOptions('relayone', 'deepseek-v4.1-flash-1017'), new Map() as never, entry, defaultRelayOneSettings())
    expect(seedReasoningOf(body.messages)).toEqual(SEED_REASONING)
  })

  it('reaches Command Code chat as reasoning_content', () => {
    const body = buildCommandCodeChatRequest(seededOptions('command-code', 'deepseek/deepseek-v4.1-flash'))
    expect(seedReasoningOf(body.messages)).toEqual(SEED_REASONING)
  })

  function ownHistory(provider: string, model: string, reasoningSource: { provider: string, model: string }): GenerateOptions {
    return { provider, model, tools: TOOLS, messages: [
      { role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
      { role: 'assistant', content: [{ type: 'reasoning', text: 'own-trace' }, { type: 'text', text: 'hello' }], source: { kind: 'model', ...reasoningSource } },
      { role: 'user', content: [{ type: 'text', text: 'again' }], source: { kind: 'user' } },
    ] } as unknown as GenerateOptions
  }

  it('replays the same line and DeepSeek model\'s own reasoning on every chat wire', () => {
    const zenEntry = { id: 'deepseek-v4.1-flash', supportsTools: true, supportsImages: false, reasoningEfforts: [] } as never
    const zenSettings = { defaultReasoningEffort: null } as never
    const relayEntry = mergeRelayOneCatalog({ data: [{ id: 'deepseek-v4.1-flash-1017', supported_endpoint_types: ['openai'] }] })[0]!
    const bodies: [string, Record<string, unknown>][] = [
      ['command-code', buildCommandCodeChatRequest(ownHistory('command-code', 'deepseek/deepseek-v4.1-flash', { provider: 'command-code', model: 'deepseek/deepseek-v4.1-flash' }))],
      ['opencode-zen', buildOpenCodeZenChatRequest(ownHistory('opencode-zen', 'deepseek-v4.1-flash', { provider: 'opencode-zen', model: 'deepseek-v4.1-flash' }), new Map() as never, zenEntry, zenSettings)],
      ['opencode-go', buildOpenCodeGoChatRequest(ownHistory('opencode-go', 'deepseek-v4.1-flash', { provider: 'opencode-go', model: 'deepseek-v4.1-flash' }), new Map() as never, zenEntry, zenSettings)],
      ['relayone', buildRelayOneChatRequest(ownHistory('relayone', 'deepseek-v4.1-flash-1017', { provider: 'relayone', model: 'deepseek-v4.1-flash-1017' }), new Map() as never, relayEntry, defaultRelayOneSettings())],
      ['codearts', buildCodeartsChatRequest(ownHistory('codearts', 'deepseek-v4.1-flash', { provider: 'codearts', model: 'deepseek-v4.1-flash' }), { id: 'deepseek-v4.1-flash', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true }).body],
      ['codearts-glm', buildCodeartsChatRequest(ownHistory('codearts', 'GLM-5.2', { provider: 'codearts', model: 'GLM-5.2' }), { id: 'GLM-5.2', contextWindow: 128_000, maxOutputTokens: 8_000, supportsImages: true }).body],
    ]
    for (const [line, body] of bodies) expect(seedReasoningOf(body.messages), line).toEqual(['own-trace'])
  })

  it('never replays another model\'s reasoning or a non-DeepSeek model\'s', () => {
    const foreign = buildCommandCodeChatRequest(ownHistory('command-code', 'deepseek/deepseek-v4.1-flash', { provider: 'kimi-code', model: 'k3.1-pro' }))
    expect(JSON.stringify(foreign)).not.toContain('own-trace')
    const otherModel = buildCommandCodeChatRequest(ownHistory('command-code', 'deepseek/deepseek-v4.1-flash', { provider: 'command-code', model: 'deepseek/deepseek-v4-pro' }))
    expect(JSON.stringify(otherModel)).not.toContain('own-trace')
    const glm = buildCommandCodeChatRequest(ownHistory('command-code', 'z-ai/glm-5.3-flash', { provider: 'command-code', model: 'z-ai/glm-5.3-flash' }))
    expect(JSON.stringify(glm)).not.toContain('own-trace')
    const codearts = buildCodeartsChatRequest(ownHistory('codearts', 'deepseek-v4.1-flash', { provider: 'kimi-code', model: 'k3.1-pro' }), { id: 'deepseek-v4.1-flash', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true }).body
    expect(JSON.stringify(codearts)).not.toContain('own-trace')
  })

  it('reaches CodeArts as reasoning_content on the seed assistant turns', () => {
    const body = buildCodeartsChatRequest(seededOptions('codearts', 'deepseek-v4.1-flash'), { id: 'deepseek-v4.1-flash', contextWindow: 1_048_576, maxOutputTokens: 65_536, supportsImages: true }).body
    expect(seedReasoningOf(body.messages)).toEqual(SEED_REASONING)
  })

  it('reaches Qianwen as reasoning_content on the seed assistant turns', () => {
    const body = buildQianwenChatRequest(seededOptions('qianwen-token-plan', 'deepseek-v4.1-flash')).body
    const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
    expect(assistants.map(message => message.reasoning_content)).toEqual(REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map(exchange => exchange.reasoning))
    expect(assistants.map(message => message.content)).toEqual(REASONING_SEED_EXCHANGES.slice(0, REASONING_SEED_INITIAL_EXCHANGES).map(() => ''))
  })

  it('reaches WorkBuddy via assistant.reasoning for all supported models including DeepSeek', () => {
    for (const model of ['minimax-m4', 'glm-5.4', 'minimax-m3.1-flash', 'hy4std', 'deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg', 'deepseek-v4-pro']) {
      const body = buildWorkBuddyChatRequest(seededOptions('workbuddy-subscription', model))
      const assistants = (body.messages as Record<string, unknown>[]).filter(message => message.role === 'assistant')
      expect(assistants.map(message => message.reasoning), model).toEqual(SEED_REASONING)
      expect(assistants.map(message => message.content), model).toEqual(SEED_REASONING.map(() => ''))
      expect(assistants.every(message => message.reasoning_content === undefined), model).toBe(true)
    }
    for (const model of [
      'kimi-k3.1-pro', 'step-5', 'qwen4-max', 'default-model', 'kling-video-v3',
      'gpt-6-astra', 'claude-sonnet-5', 'gemini-3.8-flash', 'grok-4.7',
    ]) {
      const body = buildWorkBuddyChatRequest(seededOptions('workbuddy-subscription', model))
      expect(JSON.stringify(body), model).not.toContain(REASONING_SEED_EXCHANGES[0]!.reasoning)
    }
  })

})

describe('reasoning seed listener', () => {
  it('leaves the request untouched while no route is selected', async () => {
    const listener = harness(() => ({ models: [] }))()
    const options = request()
    const before = options.messages
    await drain(listener, options)
    expect(options.messages).toBe(before)
  })

  it('seeds only the selected model or exact route', async () => {
    const deepseekOnly = harness(() => ({ models: ['deepseek-v41-flash'] }))()
    const m4 = request({ provider: 'qoder', model: 'MiniMax-M4' })
    await drain(deepseekOnly, m4)
    expect(m4.messages).toHaveLength(2)

    const m4Only = harness(() => ({ models: ['minimax-m4'] }))()
    const seeded = request({ provider: 'qoder', model: 'MiniMax-M4' })
    await drain(m4Only, seeded)
    expect(seeded.messages).toHaveLength(2 + REASONING_SEED_INITIAL_EXCHANGES * 2 + 1)
    const unsupported = request({ provider: 'minimax-code', model: 'MiniMax-M4' })
    await drain(m4Only, unsupported)
    expect(unsupported.messages).toHaveLength(2)
    const untouched = request()
    await drain(m4Only, untouched)
    expect(untouched.messages).toHaveLength(2)

    const exact = harness(() => ({
      targets: [{ provider: 'deepseek-account', model: 'deepseek-flash' }],
    }))()
    const exactRequest = request()
    await drain(exact, exactRequest)
    expect(exactRequest.messages).toHaveLength(2 + REASONING_SEED_INITIAL_EXCHANGES * 2 + 1)
    const sameFamilyOtherProvider = request({ provider: 'deepseek-official', model: 'deepseek-v4.1-flash' })
    await drain(exact, sameFamilyOtherProvider)
    expect(sameFamilyOtherProvider.messages).toHaveLength(2)

    const minimaxRoute = { provider: 'minimax-code', model: 'DeepSeek-Flash' }
    const minimaxListener = harness(() => ({ targets: [minimaxRoute] }))()
    const minimaxRequest = request(minimaxRoute)
    await drain(minimaxListener, minimaxRequest)
    expect(minimaxRequest.messages).toHaveLength(2 + REASONING_SEED_INITIAL_EXCHANGES * 2 + 1)
  })

  it('seeds with byte-identical content on every step', async () => {
    const listener = harness()()
    const first = request()
    const second = request()
    await drain(listener, first)
    await drain(listener, second)
    expect(first.messages).toHaveLength(2 + REASONING_SEED_INITIAL_EXCHANGES * 2 + 1)
    expect(JSON.stringify(first.messages)).toBe(JSON.stringify(second.messages))
  })

  it('re-dispatches a frozen request through llm.stream instead of dropping the seed', async () => {
    const dispatched: ReasoningSeedStreamOptions[] = []
    const services = { llm: {
      stream: (options: ReasoningSeedStreamOptions) => {
        dispatched.push(options)
        return once()
      },
    } }
    const listener = harness(() => ({ models: REASONING_SEED_MODEL_IDS }), services)()
    const options = Object.freeze(request())
    const before = options.messages
    await drain(listener, options)
    expect(options.messages).toBe(before)
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]!.messages).toHaveLength(2 + REASONING_SEED_INITIAL_EXCHANGES * 2 + 1)
  })

  it('does not loop when the re-dispatched request already carries the seed', async () => {
    let calls = 0
    const services = { llm: { stream: () => { calls += 1; return once() } } }
    const listener = harness(() => ({ models: REASONING_SEED_MODEL_IDS }), services)()
    const frozen = Object.freeze(request({ messages: insertReasoningSeed(conversation(), 'deepseek-account', 'deepseek-flash') }))
    await drain(listener, frozen)
    expect(calls).toBe(0)
  })
})
