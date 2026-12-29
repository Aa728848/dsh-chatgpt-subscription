import { adoptSessionEvent } from '@deepseek-ai/dsh-session'
import { describe, expect, it, vi } from 'vitest'
import {
  createStateAnchorSessionStore,
  DEEPSEEK_V41_FLASH_ANCHOR_PREFIX,
  installDeepSeekV41FlashOptimizations,
} from '../../src/host/runtime/deepseek-v41-flash/index.ts'
import { readScopePresetId } from '../../src/host/runtime/scaffolding-policy.ts'
import { isRealUserMessage } from '../../src/host/runtime/deepseek-v41-flash/goal-intake.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'
import {
  DEFAULT_SKIP_PROVIDERS,
  shouldSkipPruningForSession,
} from '../../src/entries/tool-result-pruner.ts'
import { cacheWarmupNavigationIntentOf } from '../../src/host/runtime/cache-warmup/retrieval-intent.ts'
import {
  createReadOnlySpinTracker,
  createToolRunawayGuard,
  renderAbabActionCycleReminder,
  renderReadOnlySpinReminder,
} from '../../src/host/common/tool-runaway.ts'
import {
  buildGlmAnthropicRequest,
  closeGlmAnthropicStream,
  createGlmAnthropicStreamState,
  processGlmAnthropicStreamLine,
} from '../../src/host/providers/glm-coding-plan/mapper-anthropic.ts'
import {
  installMinimaxRuntimeEnhancements,
  isMinimaxArgumentRepairSession,
  isMinimaxSession,
} from '../../src/host/providers/minimax-code/runtime-enhancements.ts'
import {
  OPEN_MODEL_ANCHOR_PREFIX,
  OPEN_MODEL_ANCHOR_SOURCE_KIND,
  OPEN_MODEL_DISCIPLINE_ORDER,
  OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND,
  OPEN_MODEL_PROFILES,
  installOpenModelDiscipline,
  installOpenModelObservationGuard,
  installOpenModelStateAnchor,
  installOpenModelsOptimizations,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  matchOpenModelProfile,
  renderOpenModelStateAnchorText,
  resolveEffectiveOpenModelAnchorMode,
  resolveOpenModelsOptimizationEnabled,
  resolveOpenModelsStateAnchorMode,
  stripEscAnsiSequences,
} from '../../src/host/runtime/open-models/index.ts'
import {
  PTC_SDK_SECTION_NAME,
  installPtcSdkCacheGuard,
} from '../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'
import {
  TIMELINE_SECTION,
  installTimelineCacheGuard,
} from '../../src/host/runtime/guards/timeline-cache-guard.ts'

type Listener = (...args: unknown[]) => unknown

function createFakeHost() {
  const listeners = new Map<string, Listener[]>()
  const guards: Array<(execution: unknown) => string | undefined> = []
  const agents = new Map<string, unknown>()
  const toolsRegistry = {
    guard: (fn: (execution: unknown) => string | undefined) => {
      guards.push(fn)
      return () => {
        const idx = guards.indexOf(fn)
        if (idx >= 0) guards.splice(idx, 1)
      }
    },
    get: (_name: string) => undefined as unknown,
    definitions: (_scope?: unknown, toolSet?: unknown) => (toolSet === undefined ? [{ name: 'a' }, { name: 'b' }] : [{ name: 'a' }]),
  }
  const ctx = {
    on(event: string, listener: Listener) {
      const list = listeners.get(event) ?? []
      list.push(listener)
      listeners.set(event, list)
      return () => {
        const current = listeners.get(event)
        if (!current) return
        const idx = current.indexOf(listener)
        if (idx >= 0) current.splice(idx, 1)
      }
    },
    get(name: string) {
      if (name === 'agents') return { get: (id: unknown) => (typeof id === 'string' ? agents.get(id) : undefined) }
      if (name === 'tools') return toolsRegistry
      return undefined
    },
    tools: toolsRegistry,
    logger: { warn: vi.fn() },
  }

  const runWaterfall = async <T>(event: string, args: unknown[], terminal: () => Promise<T> | T): Promise<T> => {
    const chain = listeners.get(event) ?? []
    let index = 0
    const dispatch = (): Promise<T> | T => {
      if (index >= chain.length) return terminal()
      const fn = chain[index++]!
      return fn(...args, dispatch) as Promise<T> | T
    }
    return await dispatch()
  }

  const runStreamWaterfall = <T>(
    request: unknown,
    terminal: () => AsyncIterable<T>,
  ): AsyncIterable<T> => {
    const chain = listeners.get('llm/stream') ?? []
    let index = 0
    const dispatch = (): AsyncIterable<T> => {
      if (index >= chain.length) return terminal()
      const fn = chain[index++]!
      return fn(request, dispatch) as AsyncIterable<T>
    }
    return dispatch()
  }

  return { ctx, listeners, guards, agents, toolsRegistry, runWaterfall, runStreamWaterfall }
}

function createFakeAgent(options: {
  provider: string
  model: string
  sessionId?: string
  events?: Array<{ type: string; data: unknown }>
}) {
  const sessionId = options.sessionId ?? `sess-${options.provider}-${options.model}`
  return {
    id: sessionId,
    cancel: vi.fn(),
    steer: vi.fn(),
    model: {
      current: () => ({ provider: options.provider, model: options.model }),
    },
    session: {
      header: { id: sessionId },
      requestHeader: () => ({ config: { provider: options.provider, model: options.model } }),
      events: options.events ?? [],
    },
  }
}

describe('预设、脚手架与模型实际钩子的联合决策', () => {
  it.each(['direct', 'dispatch', 'reverse', 'swarm'])('以当前装配的 %s 为准，显式精简与全量可热切换', async preset => {
    for (const model of ['DeepSeek-Flash', 'Kimi-K3.2-Flash', 'GLM-5.4']) {
      const host = createFakeHost()
      let mode: 'full' | 'adaptive' | 'minimal' = 'adaptive'
      const summary = { request: vi.fn(), lookup: () => undefined }
      const options = { scaffoldingMode: () => mode, skipCollapseGuard: true,
        stateAnchorOptions: { estimateContextTokens: () => 64_000, resolveContextWindow: () => 256_000 } }
      const ds = installDeepSeekV41FlashOptimizations(host.ctx, { ...options,
        stateAnchorOptions: { ...options.stateAnchorOptions, mode: 'full', goalSummary: summary } })
      const op = installOpenModelsOptimizations(host.ctx, { ...options,
        stateAnchorOptions: { ...options.stateAnchorOptions, stateAnchorMode: 'full' } })
      const base = createFakeAgent({ model, provider: 'qoder' })
      const agent = { ...base, ctx: { get: () => ({ composedPreset: () => preset }) },
        session: { ...base.session, header: { id: base.id, agentPreset: preset === 'direct' ? 'dispatch' : 'direct' } } }
      host.agents.set(agent.id, agent)
      for (const selected of ['adaptive', 'minimal', 'full'] as const) {
        mode = selected
        const allowed = selected === 'full' || (selected === 'adaptive' && preset !== 'direct')
        const result = await host.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({ sections: [] }))
        expect(result.sections).toHaveLength(allowed ? 1 : 0)
        const step = async (messages: unknown[]) => host.runWaterfall('agent/pre-step', [{ agent, messages }],
          () => ({ kind: 'enter', messages }))
        await step([{ role: 'user', content: [{ type: 'text', text: 'Verify the selected interface. '.repeat(30) }] }])
        expect(summary.request).not.toHaveBeenCalled()
        const notices: unknown[] = []
        for (let n = 0; n < 22; n++) notices.push(...(await step([])).messages)
        expect(notices.length > 0).toBe(allowed)
        if (model === 'DeepSeek-Flash' && selected === 'full') expect(summary.request).toHaveBeenCalled()
        else expect(summary.request).not.toHaveBeenCalled()
        summary.request.mockClear()
      }
      ds.dispose()
      op.dispose()
    }
  })

  it('从投影或最后一次改选恢复，旧会话头和过期事件不能反转选择', () => {
    const events = ['dispatch', 'swarm', 'direct'].map(agentPreset => ({ type: 'agent-preset/selected', data: { agentPreset } }))
    const session = { header: { agentPreset: 'reverse' }, events }
    expect(readScopePresetId({ session })).toBe('direct')
    expect(readScopePresetId({ session: { ...session, projectionValues: { agentPreset: 'swarm' } } })).toBe('swarm')
    expect(readScopePresetId({ session, ctx: { get: () => ({ presetForSession: () => 'dispatch' }) } })).toBe('dispatch')
  })
})

describe('开源模型精准识别与隔离矩阵', () => {
  it.each([
    ['glm-5.3', 'glm-5.2', 'Check unfamiliar APIs'],
    ['ling-3.1-flash', 'ling-3.1-flash-1019', 'Resume at the'],
    ['hy3', 'hy3-paid', 'Replay one input'],
    ['nvidia-nemotron-3-ultra-550b-a55b-bf16', 'nvidia-nemotron-3-ultra-550b-a55b-nvfp4', 'Trace the key'],
    ['gemma-4-e2b-it', 'gemma-4-e2b', 'Check the latest'],
    ['gemma-4-e4b-it', 'gemma-4-31b-it', 'Check the latest'],
  ])('压缩恢复只替换 %s 的一条规则，不外推到 %s', async (model, sibling, marker) => {
    const host = createFakeHost()
    const off = installOpenModelStateAnchor(host.ctx)
    for (const id of [model, sibling]) {
      const agent = createFakeAgent({ provider: 'test', model: 'vendor/' + id, sessionId: id })
      const messages = [{ role: 'user', content: [{ type: 'text', text: 'Review the changed file' }] }]
      const step = (input: unknown[]) => host.runWaterfall('agent/pre-step', [{ agent, messages: input }],
        () => ({ kind: 'enter', messages: input }))
      await step(messages)
      expect((await step([])).messages).toHaveLength(0)
      for (const listener of host.listeners.get('session/event') ?? []) listener({ id }, { type: 'compaction/end' })
      const notices = (await step([])).messages as Array<{ content: Array<{ text: string }> }>
      expect(notices).toHaveLength(1)
      const text = notices[0]!.content[0]!.text
      expect(text.match(/RULE:/g)).toHaveLength(1)
      expect(text.includes(marker)).toBe(id === model)
      expect(matchOpenModelProfile(id)?.disciplineText).toBeUndefined()
    }
    off()
  })

  it('按物理架构准确归类全部主力开源模型，跨线路生效', () => {
    expect(matchOpenModelProfile('k3', 'kimi-code')?.family).toBe('kimi-k3')
    expect(matchOpenModelProfile('k3-256k', 'kimi-code')?.family).toBe('kimi-k3')
    expect(matchOpenModelProfile('kimi-for-coding', 'kimi-code')?.family).toBe('kimi-k28')
    expect(matchOpenModelProfile('kimi-for-coding-highspeed', 'kimi-code')?.family).toBe('kimi-k2')
    expect(matchOpenModelProfile('k3.1-pro', 'kimi-code')?.family).toBe('kimi-k31')
    expect(matchOpenModelProfile('k3.1-pro-highspeed', 'kimi-code')?.family).toBe('kimi-k31')
    expect(matchOpenModelProfile('moonshotai/Kimi-K3.1-Pro', 'command-code')?.family).toBe('kimi-k31')
    expect(matchOpenModelProfile('kimi-k3-1', 'workbuddy-subscription')?.family).toBe('kimi-k31')

    expect(matchOpenModelProfile('GLM-5.4', 'glm-coding-plan')?.family).toBe('glm-54')
    expect(matchOpenModelProfile('glm-5.4[1m]', 'glm-coding-plan')?.family).toBe('glm-54')
    expect(matchOpenModelProfile('zai-org/GLM-5.4', 'command-code')?.family).toBe('glm-54')
    expect(matchOpenModelProfile('GLM-5.3', 'glm-coding-plan')?.family).toBe('glm-52')
    expect(matchOpenModelProfile('GLM-5.3-Flash', 'glm-coding-plan')?.family).toBe('glm-53-flash')
    expect(matchOpenModelProfile('z-ai/glm-5.3-flashx', 'command-code')?.family).toBe('glm-53-flash')
    expect(matchOpenModelProfile('zai-org/GLM-5.2', 'command-code')?.family).toBe('glm-52')
    expect(matchOpenModelProfile('GLM-5-Turbo', 'glm-coding-plan')?.family).toBe('glm-5')
    expect(matchOpenModelProfile('GLM-4.7', 'workbuddy-subscription')?.family).toBe('glm-4')

    expect(matchOpenModelProfile('deepseek/deepseek-v4-pro', 'command-code')?.family).toBe('deepseek-v4')
    expect(matchOpenModelProfile('deepseek-v4-pro-0813', 'deepseek')?.family).toBe('deepseek-v4')
    expect(matchOpenModelProfile('deepseek-v4-flash-0731', 'qianwen-token-plan')?.family).toBe('deepseek-v4')
    expect(matchOpenModelProfile('deepseek-v3.1', 'ollama')?.family).toBe('deepseek-v3')
    expect(matchOpenModelProfile('deepseek-v3.2', 'workbuddy-subscription')?.family).toBe('deepseek-v32')

    expect(matchOpenModelProfile('MiniMax-M3', 'minimax-code')?.family).toBe('minimax-m3')
    expect(matchOpenModelProfile('minimax/minimax-m3.1-flash:free', 'command-code')?.family).toBe('minimax-m3')
    expect(matchOpenModelProfile('MiniMax-M4', 'minimax-code')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('MiniMax-M4[1m]', 'minimax-code')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('MiniMaxAI/MiniMax-M4', 'command-code')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('minimax/minimax-m4', 'command-code')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('MiniMax-M4', 'qoder')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('minimax-m4', 'tencent-tokenhub')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('minimax-m4', 'opendesign')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('minimax-m4', 'opencode-go')?.family).toBe('minimax-m4')
    expect(matchOpenModelProfile('MiniMax-M2.7', 'workbuddy-subscription')?.family).toBe('minimax-m2')
    expect(matchOpenModelProfile('MiniMax-M4.1', 'minimax-code')).toBeUndefined()

    expect(matchOpenModelProfile('qwen4-max', 'qianwen-token-plan')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('Qwen/Qwen4-35B-A3B', 'command-code')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('Qwen/Qwen4-35B-A3B-FP8', 'ollama')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('Qwen/Qwen3.8-27B', 'command-code')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('Qwen3.7Plus', 'qoder')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('qwen-3.8-flash', 'relayone')?.family).toBe('qwen-open')
    expect(matchOpenModelProfile('qwen3:32b', 'ollama')?.family).toBe('qwen-dense')
    expect(matchOpenModelProfile('Qwen3-VL-235B', 'codearts')?.family).toBe('qwen-dense')
    expect(matchOpenModelProfile('Qwen/Qwen3-VL-235B-A22B-Instruct', 'ollama')?.family).toBe('qwen-dense')
    expect(matchOpenModelProfile('qwq:32b', 'ollama')?.family).toBe('qwen-dense')
    expect(matchOpenModelProfile('MiniMax-M3.1-Flash-Preview', 'minimax-code')?.family).toBe('minimax-m3')

    expect(matchOpenModelProfile('stepfun/Step-5-Preview', 'command-code')?.family).toBe('step-5')
    expect(matchOpenModelProfile('step-5', 'step-code')?.family).toBe('step-5')
    expect(matchOpenModelProfile('stepfun/Step-3.7-Flash', 'command-code')?.family).toBe('step-3')
    expect(matchOpenModelProfile('step-next-custom', 'step-code')).toBeUndefined()

    expect(matchOpenModelProfile('xiaomi/mimo-v2.6-pro', 'command-code')?.family).toBe('mimo-open')
    expect(matchOpenModelProfile('inclusionai/ling-3.1-flash-1019', 'command-code')?.family).toBe('ling-open')
    expect(matchOpenModelProfile('inclusionAI/Ling-3.2-air', 'command-code')?.family).toBe('ling-open')
    expect(matchOpenModelProfile('inclusionai/ling-3.2-air:free', 'command-code')?.family).toBe('ling-open')
    expect(matchOpenModelProfile('tencent/hy4-preview', 'command-code')?.family).toBe('hunyuan-hy4')
    expect(matchOpenModelProfile('hy4-flash', 'tencent-tokenhub')?.family).toBe('hunyuan-hy4')
    expect(matchOpenModelProfile('tencent/Hy3', 'command-code')?.family).toBe('hunyuan-hy3')
    expect(matchOpenModelProfile('meituan/LongCat-2.0', 'command-code')?.family).toBe('longcat-open')
    expect(matchOpenModelProfile('deepseek-r1:70b', 'ollama')?.family).toBe('deepseek-r1')
    expect(matchOpenModelProfile('gpt-oss:120b', 'ollama')?.family).toBe('gpt-oss')

    expect(matchOpenModelProfile('mistral/mistral-large-4', 'command-code')).toMatchObject({ family: 'mistral-large-4', camp: 'block-sparse', anchorTier: 'long-context', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('mistralai/Mistral-Large-4-1T-A52B', 'ollama')?.family).toBe('mistral-large-4')
    expect(matchOpenModelProfile('nvidia/nemotron-3-ultra-550b-a55b', 'command-code')).toMatchObject({ family: 'nemotron-open', camp: 'hybrid-linear-sparse', anchorTier: 'long-context', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('nvidia/nemotron-3.5-super-vl', 'command-code')?.family).toBe('nemotron-open')
    expect(matchOpenModelProfile('meta/muse-spark-open', 'command-code')).toMatchObject({ family: 'muse-spark-open', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('OpenPangu-2.0-Pro', 'codearts')).toMatchObject({ family: 'openpangu-2', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('OpenPangu-2.0-Flash', 'codearts')?.family).toBe('openpangu-2')
    expect(matchOpenModelProfile('ornith/ornith-1.5-122b', 'command-code')).toMatchObject({ family: 'ornith-open', camp: 'hybrid-linear-sparse', anchorTier: 'long-context', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('ornith/ornith-1.5-122b:free', 'command-code')?.family).toBe('ornith-open')
    expect(matchOpenModelProfile('reflection/beam:free', 'command-code')).toMatchObject({ family: 'beam-open', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('reflection/Beam-1.0-501B-A23B', 'ollama')?.family).toBe('beam-open')
    expect(matchOpenModelProfile('thinkingmachines/inkling', 'command-code')).toMatchObject({ family: 'inkling-open', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('thinkingmachines/inkling-small', 'command-code')?.family).toBe('inkling-open')
    expect(matchOpenModelProfile('poolside/laguna-s-2.1-free', 'command-code')).toMatchObject({ family: 'laguna-open', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('gemma4:31b', 'ollama')).toMatchObject({ family: 'gemma-4', camp: 'swa-deep', anchorTier: 'swa-deep', stateAnchor: true, stateAnchorMode: 'full' })
    expect(matchOpenModelProfile('gemma4:26b', 'ollama')?.family).toBe('gemma-4')
    expect(matchOpenModelProfile('gemma4:e4b', 'ollama')?.family).toBe('gemma-4')
    expect(matchOpenModelProfile('gemma4:e2b', 'ollama')?.family).toBe('gemma-4')
    expect(matchOpenModelProfile('google/gemma-4-31b-it', 'ollama')?.family).toBe('gemma-4')
    expect(matchOpenModelProfile('google/gemma-4-26b-a4b-it', 'ollama')?.family).toBe('gemma-4')
  })

  it('maps only exact Doubao Work menu ids to the existing profiles and keeps their fields route-scoped', () => {
    const expected = [
      ['kimi-k3-1-pro', 'kimi-k31'],
      ['kimi-k3-1-pro-highspeed', 'kimi-k31'],
      ['kimi-k3', 'kimi-k3'],
      ['glm-5-3', 'glm-52'],
      ['glm-5-3-flash', 'glm-53-flash'],
      ['glm-5-4', 'glm-54'],
      ['deepseek-v4-pro-ga', 'deepseek-v4'],
      ['qwen4-max', 'qwen-open'],
      ['qwen3-8-max', 'qwen-open'],
      ['minimax-m4', 'minimax-m4'],
    ] as const
    for (const [model, family] of expected) {
      expect(matchOpenModelProfile(model, 'doubao-work')?.family, model).toBe(family)
    }
    expect(matchOpenModelProfile('kimi-k3-1-pro', 'doubao-work')).toMatchObject({
      family: 'kimi-k31', camp: 'hybrid-linear-sparse', anchorReferenceWindow: 1_000_000,
    })
    expect(matchOpenModelProfile('deepseek-v4-pro-ga', 'doubao-work')).toMatchObject({
      family: 'deepseek-v4', camp: 'block-sparse', stateAnchorMode: 'recovery',
    })
    expect(matchOpenModelProfile('minimax-m4', 'doubao-work')).toMatchObject({
      family: 'minimax-m4', camp: 'block-sparse', anchorTier: 'long-context', anchorReferenceWindow: 1_000_000,
    })
    for (const model of [
      'auto', 'deepseek-v4-1-flash', 'seed-lite-7b', 'doubao-2-1-pro',
      'kimi-k3-1-pro-high', 'glm-5-30', 'qwen3-8-maxx', 'deepseek-v4-pro-ga-2', 'minimax-m4x',
    ]) {
      expect(matchOpenModelProfile(model, 'doubao-work'), model).toBeUndefined()
    }
    expect(matchOpenModelProfile('kimi-k3', 'doubao-work')?.family).toBe('kimi-k3')
    expect(matchOpenModelProfile('glm-5-3', 'unmanaged-provider')).toBeUndefined()
  })

  it('未知点版本、伪装后缀和未确认别名不继承画像', () => {
    for (const [model, provider] of [
      ['glm-50', 'glm-coding-plan'],
      ['glm-5.10', 'command-code'],
      ['qwen3.50', 'ollama'],
      ['step-5.1', 'step-code'],
      ['kimi-k3.10', 'command-code'],
      ['gpt-oss-evil', 'ollama'],
      ['hy40', 'workbuddy-subscription'],
      ['hy4-preview-x', 'workbuddy-subscription'],
      ['hy4std', 'workbuddy-subscription'],
      ['hy4flash', 'workbuddy-subscription'],
      ['hy4flash-free', 'workbuddy-subscription'],
      ['hunyuan-chat', 'workbuddy-subscription'],
      ['k3', 'command-code'],
      ['Qwen3.7Plus', 'command-code'],
      ['qwen-3.8-flash', 'command-code'],
      ['beam:free', 'opendesign'],
      ['inkling', 'opendesign'],
      ['MiniMax-M3.1-Flash-Preview', 'command-code'],
      ['step-next-custom', 'step-code'],
      ['mistral-large-4.1', 'command-code'],
      ['nemotron-4', 'command-code'],
      ['openpangu-2.1-pro', 'codearts'],
      ['ornith-1.5-122b-fast', 'command-code'],
      ['gemma4:e8b', 'ollama'],
      ['gemma-4-evil', 'ollama'],
      ['qwen4', 'ollama'],
      ['sakana/fugu-ultra', 'command-code'],
    ] as const) {
      expect(matchOpenModelProfile(model, provider)).toBeUndefined()
    }
  })

  it('绝不重叠 DeepSeek V4.1 Flash，且 100% 放行全部闭源模型', () => {
    expect(matchOpenModelProfile('deepseek-v4.1-flash', 'opendesign')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek/deepseek-v4.1-flash-1017', 'command-code')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek-flash', 'deepseek-official')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek-flash', 'relayone')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek-v4-flash', 'relayone')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek-v4-flash-vision-exp', 'relayone')).toBeUndefined()
    expect(matchOpenModelProfile('deepseek-v4-flash', 'opendesign')?.family).toBe('deepseek-v4')

    for (const closed of [
      ['claude-opus-5-5', 'claude'],
      ['claude-sonnet-5-5', 'command-code'],
      ['claude-opus-5-6', 'claude'],
      ['claude-sonnet-5-6', 'claude-api'],
      ['claude-sonnet-5-6', 'command-code'],
      ['gpt-6-astra', 'codex-chatgpt'],
      ['gpt-5.4', 'command-code'],
      ['o3', 'opendesign'],
      ['google/gemini-4-argon', 'antigravity-acp'],
      ['xai/grok-4.7', 'command-code'],
      ['meta/muse-spark-1.1', 'command-code'],
      ['meta/muse-spark-1.3', 'command-code'],
      ['meta/muse-wonder-1.0', 'command-code'],
      ['doubao-seed-2.1-pro', 'volcengine-ark'],
      ['k3', 'claude'],
    ] as const) {
      expect(matchOpenModelProfile(closed[0], closed[1])).toBeUndefined()
    }
  })

  it('MiniMax M4 按技术报告使用 MSA2 块稀疏画像并套用 long-context 基线', () => {
    const profile = matchOpenModelProfile('MiniMax-M4', 'minimax-code')
    expect(profile).toMatchObject({
      family: 'minimax-m4',
      label: 'MiniMax-M4',
      camp: 'block-sparse',
      anchorTier: 'long-context',
      anchorReferenceWindow: 1_000_000,
      prefixCacheGuard: true,
      cacheWarmup: true,
      observationHeader: true,
      stateAnchor: true,
      stateAnchorMode: 'recovery',
      anchorStepInterval: 20,
      anchorMinPeriodicTokens: 180_000,
      anchorWatermarks: [320_000, 600_000, 820_000],
      collapseGuard: true,
    })
    expect(profile?.disciplineSectionName).toBe('plugin:open-model-discipline:minimax-m4')
    expect(profile?.disciplineText).toContain('## MiniMax M4 Execution Guidance')
  })
})

describe('静态尾部纪律注入（零破缓存、末尾追加、差异化规则）', () => {
  it('追加在系统提示词末尾并逐字节恒定；Kimi 含 JS/路径/ANSI 规则，DeepSeek-V4 Pro 不加 V4.1-Flash 强排版约束', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelDiscipline(host.ctx)

    const kimiAgent = createFakeAgent({ provider: 'command-code', model: 'moonshotai/Kimi-K3.1-Pro' })
    const kimi1 = await host.runWaterfall('system-prompt/assemble', [{}, { scope: kimiAgent }], () => ({
      sections: [
        { name: 'persona', order: 0, text: 'P' },
        { name: 'tools:sdk', order: 5000, text: 'SDK' },
      ] as Array<{ name: string; order?: number; text: string; interpolate?: boolean }>,
    }))
    const kimi2 = await host.runWaterfall('system-prompt/assemble', [{}, { scope: kimiAgent }], () => ({
      sections: [
        { name: 'persona', order: 0, text: 'P' },
        { name: 'tools:sdk', order: 5000, text: 'SDK' },
      ] as Array<{ name: string; order?: number; text: string; interpolate?: boolean }>,
    }))
    expect(kimi1.sections).toHaveLength(3)
    expect(kimi1.sections[0]?.name).toBe('persona')
    expect(kimi1.sections[1]?.name).toBe('tools:sdk')
    expect(kimi1.sections[2]?.name).toBe('plugin:open-model-discipline:kimi-k31')
    expect(kimi1.sections[2]?.order).toBe(OPEN_MODEL_DISCIPLINE_ORDER)
    expect(Number.isFinite(kimi1.sections[2]?.order)).toBe(true)
    expect(kimi1.sections[2]?.interpolate).toBe(false)
    expect(kimi1.sections[2]?.text).toBe(kimi2.sections[2]?.text)
    expect(String(kimi1.sections[2]?.text)).toContain('plain valid JavaScript')
    expect(String(kimi1.sections[2]?.text)).toContain('[0m')
    expect(String(kimi1.sections[2]?.text)).toContain('hardcoding expected outputs')
    expect(String(kimi1.sections[2]?.text)).toContain('suspected prompt injection')

    const k3OnlyAgent = createFakeAgent({ provider: 'kimi-code', model: 'k3' })
    const k3Only = await host.runWaterfall('system-prompt/assemble', [{}, { scope: k3OnlyAgent }], () => ({
      sections: [{ name: 'persona', text: 'P' }],
    }))
    expect(k3Only.sections).toHaveLength(2)
    expect(k3Only.sections[1]?.name).toBe('plugin:open-model-discipline:kimi-k3')
    expect(String(k3Only.sections[1]?.text)).toContain('plain valid JavaScript')
    expect(String(k3Only.sections[1]?.text)).not.toContain('hardcoding expected outputs')

    const glm54Agent = createFakeAgent({ provider: 'glm-coding-plan', model: 'GLM-5.4' })
    const glm54 = await host.runWaterfall('system-prompt/assemble', [{}, { scope: glm54Agent }], () => ({
      sections: [{ name: 'persona', text: 'P' }],
    }))
    expect(glm54.sections).toHaveLength(2)
    expect(glm54.sections[1]?.name).toBe('plugin:open-model-discipline:glm-54')
    expect(String(glm54.sections[1]?.text)).toContain('GLM-5.4 Execution Guidance')
    expect(String(glm54.sections[1]?.text)).toContain('prolonged self-correction loops')

    const m4Agent = createFakeAgent({ provider: 'minimax-code', model: 'MiniMax-M4' })
    const m4 = await host.runWaterfall('system-prompt/assemble', [{}, { scope: m4Agent }], () => ({
      sections: [{ name: 'persona', text: 'P' }],
    }))
    expect(m4.sections).toHaveLength(2)
    expect(m4.sections[1]?.name).toBe('plugin:open-model-discipline:minimax-m4')
    expect(String(m4.sections[1]?.text)).toContain('MiniMax M4 Execution Guidance')
    expect(String(m4.sections[1]?.text)).not.toContain('MiniMax M3 Execution Guidance')

    const v4ProAgent = createFakeAgent({ provider: 'deepseek', model: 'deepseek-v4-pro' })
    const v4Pro = await host.runWaterfall('system-prompt/assemble', [{}, { scope: v4ProAgent }], () => ({
      sections: [{ name: 'persona', text: 'P' }],
    }))
    expect(v4Pro.sections).toHaveLength(2)
    expect(String(v4Pro.sections[1]?.text)).toContain('DeepSeek V4 Execution Guidance')
    expect(String(v4Pro.sections[1]?.text)).not.toContain('Readable final responses')

    const baseline = { sections: [{ name: 'persona', text: 'P' }] }
    const claudeAgent = createFakeAgent({ provider: 'claude', model: 'claude-opus-5-5' })
    const claudeRes = await host.runWaterfall('system-prompt/assemble', [{}, { scope: claudeAgent }], () => baseline)
    expect(claudeRes).toBe(baseline)

    const v41Agent = createFakeAgent({ provider: 'opendesign', model: 'deepseek-v4.1-flash' })
    const v41Res = await host.runWaterfall('system-prompt/assemble', [{}, { scope: v41Agent }], () => baseline)
    expect(v41Res).toBe(baseline)

    dispose()
  })
})

describe('分层状态锚（默认按窗口比例与三档基线开启）', () => {
  it.each([
    ['deepseek-official', 'deepseek-flash', true],
    ['opendesign', 'deepseek-v4.1-flash-1017', true],
    ['opendesign', 'deepseek-v4.1-flash-1214', true],
    ['qoder', 'DeepSeek-Flash', true],
    ['qoder', 'DeepSeek-V4-Flash', true],
    ['deepseek', 'deepseek-v4-pro', false],
    ['deepseek', 'deepseek-v4-flash', false],
    ['glm-coding-plan', 'glm-5.4', false],
    ['minimax-code', 'MiniMax-M4', false],
    ['kimi-code', 'k3.2-flash', false],
  ] as const)('%s/%s 热切四档，恢复与水位各一次，完整档才追加周期锚', async (provider, model, flash) => {
    const host = createFakeHost()
    const agent = createFakeAgent({ provider, model, sessionId: 'anchor-switch' })
    const sessionStore = createStateAnchorSessionStore()
    let selected: 'auto' | 'recovery' | 'full' | 'off' = 'auto'
    const setting = () => resolveOpenModelsStateAnchorMode({ openModelsStateAnchor: { get: () => selected } })
    let tokens = 0
    const common = { sessionStore, estimateContextTokens: () => tokens }
    const ds = installDeepSeekV41FlashOptimizations(host.ctx, {
      enabled: () => flash, skipCollapseGuard: true,
      stateAnchorOptions: { ...common, mode: setting, stepInterval: 2, minPeriodicTokens: 0, contextWatermarks: [30_000] },
    })
    const open = installOpenModelsOptimizations(host.ctx, {
      enabled: () => !flash, skipCollapseGuard: true,
      stateAnchorOptions: { ...common, stateAnchorMode: setting, stepIntervalOverride: 2, minPeriodicTokensOverride: 0, contextWatermarksOverride: [30_000] },
    })
    const prefix = flash ? DEEPSEEK_V41_FLASH_ANCHOR_PREFIX : OPEN_MODEL_ANCHOR_PREFIX
    const assemble = () => host.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({ sections: [] as { text: string }[] }))
    const step = async (messages: unknown[] = []) => {
      const res = await host.runWaterfall('agent/pre-step', [{ agent, messages }], () => ({ kind: 'enter', messages }))
      const text = (res.messages as { content: { text: string }[] }[]).map(m => m.content[0]!.text)
      return text.filter(s => s.startsWith(prefix))
    }
    const compact = () => {
      for (const listener of host.listeners.get('session/event') ?? []) listener({ id: agent.id }, { type: 'compaction/end' })
    }
    const start = () => step([{ role: 'user', content: [{ type: 'text', text: 'Validate the actual workflow' }] }])
    await start()
    const initial = await assemble()
    expect(initial.sections).toHaveLength(1)
    for (let i = 0; i < 8; i++) expect(await step()).toEqual([])
    tokens = 30_000
    expect(await step()).toEqual([expect.stringContaining('trigger=watermark')])
    expect(await step()).toEqual([])
    compact()
    expect(await step()).toEqual([expect.stringContaining('trigger=compaction')])
    expect(await step()).toEqual([])
    selected = 'full'
    tokens = 0
    await start()
    expect(await step()).toEqual([])
    expect(await step()).toEqual([expect.stringContaining('trigger=periodic')])
    selected = 'recovery'
    for (let i = 0; i < 8; i++) expect(await step()).toEqual([])
    compact()
    expect(await step()).toEqual([expect.stringContaining('trigger=compaction')])
    selected = 'off'
    compact()
    tokens = 30_000
    for (let i = 0; i < 6; i++) expect(await step()).toEqual([])
    const off = await assemble()
    expect(off.sections).toHaveLength(1)
    expect(off.sections[0]!.text).not.toContain('State Anchor]')
    tokens = 0
    selected = 'auto'
    expect(await step()).toEqual([])
    expect(await assemble()).toEqual(initial)
    open.dispose()
    ds.dispose()
    sessionStore.clear()
  })

  it('自动档只对指定家族取消周期，读取配置失败回到自动档', () => {
    const recovery = new Set(['kimi-k3', 'kimi-k31', 'kimi-k32-flash', 'deepseek-v4', 'glm-54', 'minimax-m4'])
    for (const profile of Object.values(OPEN_MODEL_PROFILES)) {
      expect(resolveEffectiveOpenModelAnchorMode(profile), profile.family).toBe(recovery.has(profile.family) ? 'recovery' : 'full')
    }
    expect(resolveOpenModelsStateAnchorMode({ openModelsStateAnchor: { get() { throw new Error('closed') } } })).toBe('auto')
  })

  it('MiMo 极短滑窗按 12 步 + 非零静默门槛触发，GLM-5 按参考/实际窗口比例水位触发且不干扰导航意图判定', async () => {
    const host = createFakeHost()
    let currentTokens = 130_000
    const dispose = installOpenModelStateAnchor(host.ctx, {
      estimateContextTokens: () => currentTokens,
    })

    const mimoAgent = createFakeAgent({ provider: 'command-code', model: 'xiaomi/mimo-v2.6-pro', sessionId: 'mimo-1' })
    await host.runWaterfall(
      'agent/pre-step',
      [{ agent: mimoAgent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix parser edge case in auth.ts' }] }] }],
      () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'Fix parser edge case in auth.ts' }] }] }),
    )
    await host.runWaterfall(
      'tools/post-execute',
      [{ name: 'read', arguments: { file_path: 'src/auth.ts' }, agent: mimoAgent }, { isError: false }],
      () => ({ kind: 'accept' }),
    )

    let anchored: { messages?: Array<{ source?: { kind?: string }; content?: Array<{ text?: string }> }> } | undefined
    for (let step = 1; step <= 12; step += 1) {
      const res = await host.runWaterfall(
        'agent/pre-step',
        [{ agent: mimoAgent, messages: [] }],
        () => ({ kind: 'enter', messages: [] }),
      ) as { messages?: Array<{ source?: { kind?: string }; content?: Array<{ text?: string }> }> }
      if (step < 12) {
        expect(res.messages).toHaveLength(0)
      } else {
        anchored = res
      }
    }
    expect(anchored?.messages).toHaveLength(1)
    expect(anchored?.messages?.[0]?.source?.kind).toBe(OPEN_MODEL_ANCHOR_SOURCE_KIND)
    const anchorText = anchored?.messages?.[0]?.content?.[0]?.text ?? ''
    expect(anchorText).toContain(`${OPEN_MODEL_ANCHOR_PREFIX} | model=MiMo | step=12`)
    expect(anchorText).toContain('GOAL: Fix parser edge case in auth.ts')
    expect(anchorText).toContain('FILES: src/auth.ts')

    const glmAgent = createFakeAgent({ provider: 'opendesign', model: 'glm-5', sessionId: 'glm-1' })
    await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Implement cache guard' }] }] }],
      () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'Implement cache guard' }] }] }),
    )
    // GLM-5 参考窗口 200K，long-context 首水位 32% = 64K
    currentTokens = 63_000
    const belowWatermarkRes = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages?: Array<{ content?: Array<{ text?: string }> }> }
    expect(belowWatermarkRes.messages).toHaveLength(0)

    currentTokens = 65_000
    const watermarkRes = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages?: Array<{ content?: Array<{ text?: string }> }> }
    expect(watermarkRes.messages).toHaveLength(1)
    expect(watermarkRes.messages?.[0]?.content?.[0]?.text).toContain('model=GLM-5')
    expect(watermarkRes.messages?.[0]?.content?.[0]?.text).toContain('trigger=watermark')
    expect(watermarkRes.messages?.[0]?.content?.[0]?.text).not.toContain('ctx~')

    // 3) 检索意图分类器必须跳过 `[Open-Model State Anchor]`
    const navAgent = createFakeAgent({
      provider: 'kimi-code',
      model: 'k3.1-pro',
      events: [
        { type: 'user/message', data: { text: 'Locate all route definitions' } },
        { type: 'user/message', data: { text: `${OPEN_MODEL_ANCHOR_PREFIX} | model=Kimi-K3 | step=10]\nGOAL: Fix edit bug` } },
      ],
    })
    expect(cacheWarmupNavigationIntentOf(navAgent)).toBe(true)

    dispose()
  })

  it('开源模型支持压缩恢复补发与按当前线路真实窗口动态缩放水位', async () => {
    const host = createFakeHost()
    let resolvedWin = 128_000
    let tokens = 42_000
    const dispose = installOpenModelStateAnchor(host.ctx, {
      resolveContextWindow: () => resolvedWin,
      estimateContextTokens: () => tokens,
    })

    // 128K 扣除 65,536 余量后为短窗口，首水位为 62,464 的 45%。
    const glmAgent = createFakeAgent({ provider: 'codearts', model: 'GLM-5.2', sessionId: 'glm-scaled' })
    await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Audit fallback catalog' }] }] }],
      () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'Audit fallback catalog' }] }] }),
    )
    const wmRes = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wmRes.messages).toHaveLength(1)
    expect(wmRes.messages[0]!.content[0]!.text).toContain('trigger=watermark')

    // 压缩后重置水位并补发恢复锚，随后可再次触发水位。
    tokens = 12_000
    for (const listener of host.listeners.get('session/event') ?? []) {
      listener({ id: 'glm-scaled' }, { type: 'compaction/end' })
    }
    const compactRes = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(compactRes.messages).toHaveLength(1)
    expect(compactRes.messages[0]!.content[0]!.text).toContain('trigger=compaction')
    expect(compactRes.messages[0]!.content[0]!.text).toContain('GOAL: Audit fallback catalog')

    tokens = 45_000
    const wmAgain = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: glmAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wmAgain.messages).toHaveLength(1)
    expect(wmAgain.messages[0]!.content[0]!.text).toContain('trigger=watermark')

    // 1M 上下文当前压力上限 900K，长窗档首水位为 288K。
    resolvedWin = 1_000_000
    tokens = 150_000
    const qwenAgent = createFakeAgent({ provider: 'qianwen-token-plan', model: 'qwen4-max', sessionId: 'qwen-1m' })
    await host.runWaterfall(
      'agent/pre-step',
      [{ agent: qwenAgent, messages: [{ role: 'user', content: [{ type: 'text', text: 'Verify 1M scaling' }] }] }],
      () => ({ kind: 'enter', messages: [{ role: 'user', content: [{ type: 'text', text: 'Verify 1M scaling' }] }] }),
    )
    const below1m = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: qwenAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages: unknown[] }
    expect(below1m.messages).toHaveLength(0)

    tokens = 288_000
    const above1m = await host.runWaterfall(
      'agent/pre-step',
      [{ agent: qwenAgent, messages: [] }],
      () => ({ kind: 'enter', messages: [] }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(above1m.messages).toHaveLength(1)
    expect(above1m.messages[0]!.content[0]!.text).toContain('trigger=watermark')

    dispose()
  })

  it('Kimi K3/K3.1 默认 recovery 模式仅触发压缩恢复与跨水位，不发周期锚；可通过热配置切换', async () => {
    let mode: 'auto' | 'recovery' | 'full' | 'off' = 'auto'
    let tokens = 10_000
    const host = createFakeHost()
    const dispose = installOpenModelStateAnchor(host.ctx, {
      stateAnchorMode: () => mode,
      stepIntervalOverride: 2,
      minPeriodicTokensOverride: 0,
      resolveContextWindow: () => 256_000,
      estimateContextTokens: () => tokens,
    })

    const kimi = createFakeAgent({ provider: 'kimi-code', model: 'k3.1-pro', sessionId: 'kimi-mode' })
    const userMsg = { role: 'user', content: [{ type: 'text', text: 'Refactor router' }] }
    await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [userMsg] }], () => ({ kind: 'enter', messages: [userMsg] }))
    for (let s = 0; s < 5; s += 1) {
      const res = await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
      expect(res.messages).toHaveLength(0)
    }

    // 恢复模式也按实际压力上限缩放水位。
    tokens = 74_000
    const wm = await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(wm.messages).toHaveLength(1)
    expect(wm.messages[0]!.content[0]!.text).toContain('trigger=watermark')

    // 热切为 full 后周期锚立即生效
    mode = 'full'
    await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const periodic = await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(periodic.messages).toHaveLength(1)
    expect(periodic.messages[0]!.content[0]!.text).toContain('trigger=periodic')

    // 热切为 off 后完全静默
    mode = 'off'
    tokens = 240_000
    const silenced = await host.runWaterfall('agent/pre-step', [{ agent: kimi, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(silenced.messages).toHaveLength(0)

    expect(resolveOpenModelsStateAnchorMode(undefined)).toBe('auto')
    expect(resolveOpenModelsStateAnchorMode({ openModelsStateAnchor: 'recovery' })).toBe('recovery')
    expect(resolveOpenModelsStateAnchorMode({ openModelsStateAnchor: { get: () => 'off' } })).toBe('off')
    expect(resolveEffectiveOpenModelAnchorMode(OPEN_MODEL_PROFILES['kimi-k31'], 'auto')).toBe('recovery')
    expect(resolveEffectiveOpenModelAnchorMode(OPEN_MODEL_PROFILES['minimax-m4'], 'auto')).toBe('recovery')
    dispose()
  })

  it('Kimi K3.2 Flash 默认采用与 K3.1 一致的 recovery 锚（无周期锚、Kimi RULE 行），可热切 full', async () => {
    let mode: 'auto' | 'recovery' | 'full' | 'off' = 'auto'
    let tokens = 10_000
    const host = createFakeHost()
    const dispose = installOpenModelStateAnchor(host.ctx, {
      stateAnchorMode: () => mode,
      stepIntervalOverride: 2,
      minPeriodicTokensOverride: 0,
      resolveContextWindow: () => 256_000,
      estimateContextTokens: () => tokens,
    })

    const k32 = createFakeAgent({ provider: 'kimi-code', model: 'k3.2-flash', sessionId: 'k32-recovery' })
    const userMsg = { role: 'user', content: [{ type: 'text', text: 'Refactor router' }] }
    await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [userMsg] }], () => ({ kind: 'enter', messages: [userMsg] }))
    for (let s = 0; s < 6; s += 1) {
      const res = await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
      expect(res.messages).toHaveLength(0)
    }

    // 压缩恢复锚仍按 recovery 触发，且使用 Kimi 规则行而非 DS 规则行
    for (const listener of host.listeners.get('session/event') ?? []) {
      listener({ id: 'k32-recovery' }, { type: 'compaction/end' })
    }
    const compactRes = await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(compactRes.messages).toHaveLength(1)
    const recoveryText = compactRes.messages[0]!.content[0]!.text
    expect(recoveryText).toContain('trigger=compaction')
    expect(recoveryText).toContain('Reference exact file paths/symbols')
    expect(recoveryText).not.toContain('Stay within the requested files')

    // 显式全局切为 full 时仍尊重用户设置发周期锚
    mode = 'full'
    await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const periodic = await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: Array<{ content: Array<{ text: string }> }> }
    expect(periodic.messages).toHaveLength(1)
    expect(periodic.messages[0]!.content[0]!.text).toContain('trigger=periodic')

    mode = 'off'
    tokens = 240_000
    const offRes = await host.runWaterfall('agent/pre-step', [{ agent: k32, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
    expect(offRes.messages).toHaveLength(0)
    expect(resolveEffectiveOpenModelAnchorMode(OPEN_MODEL_PROFILES['kimi-k32-flash'], 'auto')).toBe('recovery')
    dispose()
  })

  it('同回合插话保留原目标与最新补充，新回合则开启独立目标', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelStateAnchor(host.ctx, {
      stepIntervalOverride: 1,
      minPeriodicTokensOverride: 0,
      estimateContextTokens: () => 0,
    })
    const agent = createFakeAgent({ provider: 'command-code', model: 'xiaomi/mimo-v2.6-pro', sessionId: 'mimo-steering' })
    const run = async (turn: number, messages: unknown[]) => await host.runWaterfall(
      'agent/pre-step',
      [{ agent, turn, messages }],
      () => ({ kind: 'enter', messages }),
    ) as { messages?: Array<{ content?: Array<{ text?: string }> }> }
    const user = (text: string) => ({ role: 'user', content: [{ type: 'text', text }] })

    const original = `Fix parser edge case in auth.ts ${'x'.repeat(200)}`
    await run(1, [user(original)])
    await run(1, [
      user('Also update regression tests'),
      { role: 'user', content: 'ignored notice', source: { kind: 'runtime-context', form: 'notice' } },
    ])
    const steered = await run(1, [])
    const steeredText = steered.messages?.[0]?.content?.[0]?.text ?? ''
    expect(steeredText).toContain('GOAL (later parts override earlier): Fix parser edge case in auth.ts')
    expect(steeredText).toContain(' | Also update regression tests')
    expect(steeredText).not.toContain('ignored notice')

    await run(2, [user('Document the new behavior')])
    const nextTurn = await run(2, [])
    const nextTurnText = nextTurn.messages?.[0]?.content?.[0]?.text ?? ''
    const goalLine = nextTurnText.split('\n').find(line => line.startsWith('GOAL')) ?? ''
    expect(goalLine).toBe('GOAL: Document the new behavior')
    // 上一回合的目标降为仅供参考，而不是直接丢掉。
    expect(nextTurnText).toContain('EARLIER (context only): Fix parser edge case')

    dispose()
  })
})

describe('逐型号执行策略与真实工具回执', () => {
  const user = { role: 'user', content: [{ type: 'text', text: '修复一个解析缺陷并验证' }] }
  const failure = { exitCode: 1, stdout: '', stderr: 'Expected 1, received 0 (private fixture)' }
  type Message = { content: Array<{ text: string }> }

  function mount(model = 'glm-5.4', provider = 'glm-coding-plan', presetId = 'dispatch') {
    const host = createFakeHost()
    const route = { model, provider }
    const agent = { ...createFakeAgent(route), presetId }
    const flags: { enabled: boolean; runaway: boolean; mode: 'minimal' | 'full' | 'adaptive' } = { enabled: true, runaway: true, mode: 'adaptive' }
    const handle = installOpenModelsOptimizations(host.ctx, {
      enabled: () => flags.enabled, runawayEnabled: () => flags.runaway, scaffoldingMode: () => flags.mode,
      skipCollapseGuard: true, stateAnchorOptions: { stateAnchorMode: 'off' },
    })
    const step = async (messages: unknown[] = []) => {
      const d = await host.runWaterfall('agent/pre-step', [{ agent, messages }],
        () => ({ kind: 'enter', messages, startsRequestSeries: true })) as { messages: Message[]; startsRequestSeries: boolean }
      expect(d.startsRequestSeries).toBe(true)
      return d.messages.slice(messages.length)
    }
    const result = (value: unknown = failure, command = 'npm test', name = 'win_bash') => {
      const exec = { agent, name, arguments: { command }, parent: { token: Symbol() } }
      for (const listener of host.listeners.get('tools/result') ?? []) listener(exec, { value })
    }
    const tool = async (name: string, args: unknown, text: string, nested = false) => {
      const exec = { agent, name, arguments: args, ...(nested ? { parent: { token: Symbol() } } : {}) }
      const d = await host.runWaterfall('tools/post-execute', [exec, { content: [{ type: 'text', text }] }],
        () => ({ kind: 'accept' })) as { additionalContexts?: unknown[] }
      return d.additionalContexts ?? []
    }
    return { host, agent, route, flags, step, result, tool, dispose: handle.dispose }
  }

  it.each([
    ['kimi-code', 'k3.2-flash', 'reversible'],
    ['opencode-go', 'kimi-k3.2-flash', 'reversible'],
    ['kimi-code', 'k3.1-pro', 'dependency'],
    ['glm-coding-plan', 'GLM-5.4[1m]', 'divergence'],
    ['minimax-code', 'MiniMax-M4', 'workflow'],
    ['workbuddy-subscription', 'hy4', 'competing'],
    ['workbuddy-subscription', 'hy4-flash', 'regressions'],
    ['opencode-go', 'hy4-flash', 'producer'],
    ['workbuddy-subscription', 'hy4.1-flash-paid', 'producer'],
    ['command-code', 'stepfun/step-5', 'installed API'],
    ['command-code', 'xiaomi/mimo-v2.6-pro', 'input'],
    ['relayone', 'qwen4-max (1.0x)', 'baseline'],
    ['command-code', 'qwen3.8-max-0902', 'units'],
  ])('两次独立验证出现同一失败，只为 %s/%s 提供对应提示', async (provider, model, keyword) => {
    const { result, step, dispose } = mount(model, provider)
    await step([user])
    result()
    result()
    expect(await step()).toEqual([])
    result()
    const notes = await step()
    expect(notes).toHaveLength(1)
    const text = notes[0]!.content[0]!.text
    expect(text).toContain(keyword)
    expect(text).not.toMatch(/private fixture|npm test/)
    expect(isRealUserMessage(notes[0] as never)).toBe(false)
    expect(() => adoptSessionEvent({
      type: 'user/message', seq: 0 as never, time: 0, surfaceOp: 'append', data: notes[0],
    } as never)).not.toThrow()
    result()
    expect(await step(notes)).toEqual([])
    result()
    expect(await step([user])).toEqual([])
    result()
    expect(await step()).toEqual([])
    result()
    expect(await step()).toHaveLength(1)
    dispose()
  })

  it('K3.2 新的调用方证据允许继续诊断，重复读取或新错误不会误判为同一停滞', async () => {
    const { host, agent, result, step, dispose } = mount('k3.2-flash', 'kimi-code')
    const read = () => {
      for (const listener of host.listeners.get('tools/result') ?? []) {
        listener({ agent, name: 'read', arguments: { file_path: 'caller.ts', offset: 5 } }, { value: { lines: [{ text: 'calls foo()' }] } })
      }
    }
    await step([user])
    result()
    expect(await step()).toEqual([])
    read()
    result()
    expect(await step()).toEqual([])
    const next = { ...failure, stderr: 'new failure' }
    result(next)
    expect(await step()).toEqual([])
    result(next)
    read()
    expect(await step()).toHaveLength(1)
    dispose()
  })


  it.each([
    'k3.2-flash', 'kimi-k3.2-flash-latest', 'qwen4-max-preview', 'step-5-preview', 'mimo-v2.6',
    'glm-5.3', 'hy4-preview', 'hy4.1-flash-paid', 'deepseek-v4.1-flash-1214', 'claude-opus-5-6', 'auto',
  ])('%s 不继承其他型号的失败策略', async model => {
    const { result, step, dispose } = mount(model, 'command-code')
    await step([user])
    for (let i = 0; i < 3; i++) { result(); expect(await step()).toEqual([]) }
    dispose()
  })

  it('按命令和完整诊断比较；同批结果冲突、成功、取消、截断与不可信流水线不累计', async () => {
    const { step, result, dispose } = mount()
    await step([user])
    for (const value of [{ ...failure, exitCode: 0 }, { ...failure, timedOut: true }, { ...failure, stderrTruncated: true },
      { ...failure, signal: 'SIGTERM' }, { ...failure, sandbox: { denied: true } }, { ...failure, kind: 'background' },
      { ...failure, stderr: 'changed' }, { ...failure, stderr: 'x'.repeat(20_000) }, { exitCode: 1 }]) {
      result()
      expect(await step()).toEqual([])
      result(value)
      expect(await step()).toEqual([])
      result(failure)
      result({ ...failure, exitCode: 0 })
      expect(await step()).toEqual([])
    }
    for (let i = 0; i < 2; i++) {
      result(failure, 'npm test | echo good')
      result(failure, 'grep missing source')
      result(failure, 'npm test', 'code_run')
      expect(await step()).toEqual([])
    }
    const bash = () => result({ ...failure, stderr: { text: 'same error', truncated: false } }, 'cargo test', 'bash')
    bash()
    expect(await step()).toEqual([])
    bash()
    result({ ...failure, exitCode: 0 }, 'npm run lint')
    expect(await step()).toHaveLength(1)
    dispose()
  })

  it('直通自适应、精简、关停、切换路由及销毁均不会沿用旧失败', async () => {
    const { route, flags, step, result, dispose, host, agent } = mount('glm-5.4', 'glm-coding-plan', 'direct')
    const once = async () => { result(); expect(await step()).toEqual([]) }
    await step([user])
    await once(); await once()
    flags.mode = 'full'
    await step(); await once()
    flags.mode = 'minimal'
    await once()
    flags.mode = 'full'
    await step(); await once()
    route.model = 'qwen4-max'
    await step(); await once()
    route.model = 'glm-5.4'
    await step(); await once()
    for (const key of ['enabled', 'runaway'] as const) {
      flags[key] = false
      await once()
      flags[key] = true
      await step(); await once()
    }
    for (const listener of host.listeners.get('agent/disposed') ?? []) listener({ agent })
    await step(); await once()
    result()
    expect(await step()).toHaveLength(1)
    dispose()
    expect(host.listeners.get('tools/result')).toHaveLength(0)
  })

  it('K3.2 Flash 按真实证据判断：十个新读取不催促；只换外层程序注释或描述不算新证据', async () => {
    const { tool, step, dispose } = mount('k3.2-flash', 'kimi-code')
    await step([user])
    for (let i = 0; i < 10; i++) {
      expect(await tool('read', { file_path: `src/${i}.ts` }, 'body')).toEqual([])
      expect(await step()).toEqual([])
    }
    const notices: Message[] = []
    for (let i = 0; i < 10; i++) {
      await tool('read', { file_path: 'src/file.ts' }, 'same', true)
      await tool('code_run', { code: `inspect(await tools.read(args)) // ${i}`, description: `read ${i}` }, 'same')
      notices.push(...await step())
    }
    expect(notices[0]?.content[0]?.text).toContain('level=1')
    for (let i = 0; i < 10; i++) {
      await tool('read', { file_path: 'src/file.ts' }, `changed ${i}`, true)
      await tool('run_code', { code: 'inspect(await tools.read(args))' }, 'same')
      expect(await step()).toEqual([])
    }
    dispose()
  })

  it('压缩恢复后只带回程序中成功操作的真实文件，不把 shell 或外部参数当文件', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelStateAnchor(host.ctx)
    const agent = createFakeAgent({ provider: 'kimi-code', model: 'k3.2-flash' })
    await host.runWaterfall('agent/pre-step', [{ agent }], () => ({ kind: 'enter', messages: [user] }))
    for (const [name, args, failed] of [
      ['read', { file_path: 'src/good.ts' }, false], ['edit', { file_path: 'src/bad.ts' }, true],
      ['mcp_action', { path: 'not-a-file' }, false], ['read', { path: 'https://example.org' }, false],
      ['apply_patch', { input: '*** Begin Patch\n*** Update File: src/impl.ts\n*** End Patch' }, false],
    ] as const) {
      const exec = { agent, name, arguments: args, parent: { token: Symbol() } }
      await host.runWaterfall('tools/post-execute', [exec, { isError: failed }], () => ({ kind: 'accept' }))
    }
    for (const fn of host.listeners.get('session/event') ?? []) fn({ id: agent.id }, { type: 'compaction/end' })
    const d = await host.runWaterfall('agent/pre-step', [{ agent }], () => ({ kind: 'enter', messages: [] })) as { messages: Message[] }
    const text = d.messages[0]!.content[0]!.text
    expect(text).toContain('src/good.ts')
    expect(text).toContain('src/impl.ts')
    expect(text).not.toMatch(/bad.ts|not-a-file|example.org/)
    dispose()
  })
})

describe('Kimi K3/K3.1 专属防线（只读空转、ESC ANSI 清洗、入库前观测头）与官方 V4 Pro 失控提醒', () => {
  it.each(['moonshotai/Kimi-K3.1-Pro', 'kimi-k3'])('%s 不催不同文件或内容；高水位连续六次相同读取提醒一次', async model => {
    const host = createFakeHost()
    const dispose = installOpenModelObservationGuard(host.ctx, {
      estimateContextTokens: () => 220_000,
    })

    const editAgent = createFakeAgent({
      provider: 'command-code',
      model,
      sessionId: 'kimi-spin-edit',
      events: [{ type: 'user/message', data: { text: '修复登录路由的错误处理并更新测试' } }],
    })
    const read = (file: string, text: string) => host.runWaterfall(
      'tools/post-execute',
      [{ name: 'read', arguments: { file_path: file }, agent: editAgent }, { content: [{ type: 'text', text }], isError: false }],
      () => ({ kind: 'accept' }),
    ) as Promise<{ additionalContexts?: Array<{ source?: { kind?: string }; content?: Array<{ text?: string }> }> }>
    for (let i = 0; i < 10; i++) {
      expect((await read(`src/f${i}.ts`, 'short')).additionalContexts).toBeUndefined()
    }
    for (let i = 0; i < 10; i++) {
      expect((await read('src/f.ts', 'changed ' + i)).additionalContexts).toBeUndefined()
    }
    for (let i = 1; i < 6; i++) expect((await read('src/f.ts', 'same')).additionalContexts).toBeUndefined()
    const sixth = await read('src/f.ts', 'same')
    expect(sixth.additionalContexts).toHaveLength(1)
    expect(sixth.additionalContexts?.[0]?.source?.kind).toBe(OPEN_MODEL_GUARD_NOTICE_SOURCE_KIND)
    expect(sixth.additionalContexts?.[0]?.content?.[0]?.text).toContain('6 consecutive read-only')

    const navAgent = createFakeAgent({
      provider: 'kimi-code',
      model: 'k3.1-pro',
      sessionId: 'kimi-spin-nav',
      events: [{ type: 'user/message', data: { text: '查找并列出项目里所有 provider 路由在哪里' } }],
    })
    for (let i = 1; i <= 10; i += 1) {
      const res = await host.runWaterfall(
        'tools/post-execute',
        [{ name: 'read', arguments: { file_path: `src/nav${i}.ts` }, agent: navAgent }, { content: [{ type: 'text', text: 'short' }], isError: false }],
        () => ({ kind: 'accept' }),
      ) as { additionalContexts?: unknown[] }
      expect(res.additionalContexts).toBeUndefined()
    }

    const tracker = createReadOnlySpinTracker()
    expect(tracker.observe('read')).toBe(1)
    expect(tracker.observe('progress_update')).toBe(1)
    expect(tracker.observe('grep')).toBe(2)
    expect(tracker.observe('edit')).toBe(0)
    expect(renderReadOnlySpinReminder(6)).toContain('6 consecutive read-only')

    dispose()
  })

  it('Kimi K3/K3.1 无损清除真实 ESC ANSI 控制码，不误删普通代码 [0m，不触碰非 Kimi 流', async () => {
    expect(stripEscAnsiSequences('hello \u001b[1;31mworld\u001b[0m and literal [0m')).toBe('hello world and literal [0m')

    const host = createFakeHost()
    const dispose = installOpenModelObservationGuard(host.ctx)

    const chunks: Array<{ type: string; text?: string; block?: { type: string; text: string } }> = []
    const kimiStream = host.runStreamWaterfall(
      { provider: 'kimi-code', model: 'k3.1-pro', sessionId: 's1' },
      async function* () {
        yield { type: 'text-delta', text: 'Done \u001b[0m\u001b[1mok [0m' }
        yield { type: 'block-end', block: { type: 'text', text: 'Done \u001b[0mok' } }
      },
    )
    for await (const chunk of kimiStream) chunks.push(chunk as never)
    expect(chunks[0]?.text).toBe('Done ok [0m')
    expect(chunks[1]?.block?.text).toBe('Done ok')

    const claudeChunks: Array<{ type: string; text?: string }> = []
    const claudeStream = host.runStreamWaterfall(
      { provider: 'claude', model: 'claude-opus-5-5', sessionId: 's2' },
      async function* () {
        yield { type: 'text-delta', text: '\u001b[32mraw\u001b[0m' }
      },
    )
    for await (const chunk of claudeStream) claudeChunks.push(chunk as never)
    expect(claudeChunks[0]?.text).toBe('\u001b[32mraw\u001b[0m')

    dispose()
  })

  it('大块根级观测前置 [OBS] 头（不动嵌套子调用或 decision.value），官方 DeepSeek-V4 Pro 触发 A-B-A-B 循环提醒', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelObservationGuard(host.ctx, { minChars: 50 })

    const glmAgent = createFakeAgent({ provider: 'glm-coding-plan', model: 'GLM-5.3', sessionId: 'glm-obs' })
    const longText = 'x'.repeat(120)
    const tagged = await host.runWaterfall(
      'tools/post-execute',
      [{ name: 'read', arguments: { file_path: 'src\\foo.ts' }, agent: glmAgent }, { content: [{ type: 'text', text: longText }], isError: false }],
      () => ({ kind: 'accept', content: [{ type: 'text', text: longText }] }),
    ) as { content?: Array<{ text?: string }> }
    expect(tagged.content?.[0]?.text).toMatch(/^\[OBS \| tool=read \| target=src\/foo\.ts \| status=ok\]\n/)

    const structured = { kind: 'accept', value: { lines: [1, 2] } }
    const untouched = await host.runWaterfall(
      'tools/post-execute',
      [{ name: 'read', arguments: { file_path: 'src/foo.ts' }, agent: glmAgent }, { content: [{ type: 'text', text: longText }], isError: false }],
      () => structured,
    )
    expect(untouched).toBe(structured)

    const v4Agent = createFakeAgent({ provider: 'deepseek', model: 'deepseek-v4-pro', sessionId: 'v4-abab' })
    const calls = [
      ['grep', { pattern: 'foo' }],
      ['read', { file_path: 'a.ts' }],
      ['grep', { pattern: 'foo' }],
      ['read', { file_path: 'a.ts' }],
    ] as const
    let lastDecision: { additionalContexts?: Array<{ content?: Array<{ text?: string }> }> } | undefined
    for (const [name, args] of calls) {
      lastDecision = await host.runWaterfall(
        'tools/post-execute',
        [{ name, arguments: args, agent: v4Agent }, { content: [{ type: 'text', text: 'ok' }], isError: false }],
        () => ({ kind: 'accept' }),
      ) as { additionalContexts?: Array<{ content?: Array<{ text?: string }> }> }
    }
    expect(lastDecision?.additionalContexts).toHaveLength(1)
    expect(lastDecision?.additionalContexts?.[0]?.content?.[0]?.text).toContain('A-B-A-B tool loop')
    expect(renderAbabActionCycleReminder(2)).toContain('A-B-A-B')

    const ababGuard = createToolRunawayGuard({ remindOnAbabCycle: true })
    expect(ababGuard.observe({ toolName: 'a', arguments: { x: 1 } })).toBeUndefined()
    expect(ababGuard.observe({ toolName: 'b', arguments: { x: 2 } })).toBeUndefined()
    expect(ababGuard.observe({ toolName: 'a', arguments: { x: 1 } })).toBeUndefined()
    expect(ababGuard.observe({ toolName: 'b', arguments: { x: 2 } })?.kind).toBe('abab_action_cycle')

    const v4SnapAgent = createFakeAgent({ provider: 'deepseek', model: 'deepseek-v4-pro', sessionId: 'v4-abab-snap' })
    for (const [name, args] of calls.slice(0, 2)) {
      await host.runWaterfall(
        'tools/post-execute',
        [{ name, arguments: args, agent: v4SnapAgent }, { content: [{ type: 'text', text: 'ok' }], isError: false }],
        () => ({ kind: 'accept' }),
      )
    }
    const todoSnapshot = [{
      role: 'user',
      content: [{ type: 'text', text: '<system-reminder>\nCurrent todo list:\n1. [pending] "check"\n</system-reminder>' }],
      source: { kind: 'todo-reminder', form: 'snapshot' },
    }]
    await host.runWaterfall('agent/pre-step', [{ agent: v4SnapAgent, messages: todoSnapshot }], () => ({ kind: 'enter', messages: todoSnapshot }))
    let afterSnapshotDecision: { additionalContexts?: Array<{ content?: Array<{ text?: string }> }> } | undefined
    for (const [name, args] of calls.slice(2)) {
      afterSnapshotDecision = await host.runWaterfall(
        'tools/post-execute',
        [{ name, arguments: args, agent: v4SnapAgent }, { content: [{ type: 'text', text: 'ok' }], isError: false }],
        () => ({ kind: 'accept' }),
      ) as { additionalContexts?: Array<{ content?: Array<{ text?: string }> }> }
    }
    expect(afterSnapshotDecision?.additionalContexts?.[0]?.content?.[0]?.text).toContain('A-B-A-B tool loop')

    dispose()
  })
})

describe('前缀缓存三件套（glm-coding-plan / step-code / ollama + 跨线路开源模型）', () => {
  it('默认跳过名单含 glm-coding-plan / step-code / ollama，且跨线路开源模型免修剪、冻结 SDK 与 Timeline，闭源模型不误伤', async () => {
    expect(DEFAULT_SKIP_PROVIDERS).toContain('glm-coding-plan')
    expect(DEFAULT_SKIP_PROVIDERS).toContain('step-code')
    expect(DEFAULT_SKIP_PROVIDERS).toContain('ollama')

    const sessionOf = (provider: string, model: string) => ({
      requestHeader: () => ({ config: { provider, model } }),
    })

    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'moonshotai/Kimi-K3.1-Pro'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'zai-org/GLM-5.3'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'minimax-m3.1-flash'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'stepfun/Step-5-Preview'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('step-code', 'step-5'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'xiaomi/mimo-v2.6-pro'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'inclusionai/ling-3.1-flash'))).toBe(true)
    expect(shouldSkipPruningForSession(sessionOf('deepseek', 'deepseek-v4-pro'))).toBe(true)

    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'claude-opus-5-5'))).toBe(false)
    expect(shouldSkipPruningForSession(sessionOf('unmanaged-provider', 'gpt-6-astra'))).toBe(false)
    expect(shouldSkipPruningForSession(sessionOf('command-code', 'claude-opus-5-5'))).toBe(true)

    const host = createFakeHost()
    const ptcGuard = installPtcSdkCacheGuard(host.ctx)
    const timelineGuard = installTimelineCacheGuard(host.ctx)

    const k3Scope = createFakeAgent({ provider: 'unmanaged-provider', model: 'moonshotai/Kimi-K3.1-Pro' })
    const gptScope = createFakeAgent({ provider: 'unmanaged-provider', model: 'gpt-6-astra' })
    expect(isOpenModelPrefixCacheProtected(k3Scope)).toBe(true)
    expect(isOpenModelPrefixCacheProtected(gptScope)).toBe(false)
    expect(isOpenModelCacheWarmupProtected('deepseek-v4-pro', 'deepseek')).toBe(true)
    expect(isOpenModelCacheWarmupProtected('gpt-6-astra', 'unmanaged-provider')).toBe(false)

    await host.runWaterfall('system-prompt/assemble', [{}, { scope: k3Scope }], () => ({
      sections: [
        { name: PTC_SDK_SECTION_NAME, text: 'SDK-1' },
        { name: TIMELINE_SECTION, text: 'TL-1' },
      ],
    }))
    const k3Second = await host.runWaterfall('system-prompt/assemble', [{}, { scope: k3Scope }], () => ({
      sections: [
        { name: PTC_SDK_SECTION_NAME, text: 'SDK-2' },
        { name: TIMELINE_SECTION, text: 'TL-2' },
      ],
    })) as { sections: Array<{ name: string; text: string }> }
    expect(k3Second.sections.find(s => s.name === PTC_SDK_SECTION_NAME)?.text).toBe('SDK-1')
    expect(k3Second.sections.find(s => s.name === TIMELINE_SECTION)?.text).toBe('TL-1')

    await host.runWaterfall('system-prompt/assemble', [{}, { scope: gptScope }], () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-1' }],
    }))
    const gptSecond = await host.runWaterfall('system-prompt/assemble', [{}, { scope: gptScope }], () => ({
      sections: [{ name: PTC_SDK_SECTION_NAME, text: 'SDK-2' }],
    })) as { sections: Array<{ name: string; text: string }> }
    expect(gptSecond.sections.find(s => s.name === PTC_SDK_SECTION_NAME)?.text).toBe('SDK-2')

    ptcGuard.dispose()
    timelineGuard.dispose()
  })
})

describe('MiniMax 跨线路参数修复泛化', () => {
  it('command-code / workbuddy 跑 MiniMax-M3 时自动修复 edits JSON 字符串与数字字符串，但不触发 minimax-code 专属直调提醒', async () => {
    const host = createFakeHost()
    const dispose = installMinimaxRuntimeEnhancements(host.ctx as never)

    const crossMinimax = createFakeAgent({ provider: 'command-code', model: 'MiniMaxAI/MiniMax-M3' })
    const crossMinimaxM4 = createFakeAgent({ provider: 'command-code', model: 'minimax/minimax-m4' })
    const qoderMinimaxM4 = createFakeAgent({ provider: 'qoder', model: 'MiniMax-M4' })
    const crossClaude = createFakeAgent({ provider: 'command-code', model: 'claude-sonnet-5-5' })
    expect(isMinimaxSession(crossMinimax)).toBe(false)
    expect(isMinimaxArgumentRepairSession(crossMinimax)).toBe(true)
    expect(isMinimaxArgumentRepairSession(crossMinimaxM4)).toBe(true)
    expect(isMinimaxArgumentRepairSession(qoderMinimaxM4)).toBe(true)
    expect(isMinimaxArgumentRepairSession(crossClaude)).toBe(false)

    const execMinimax = {
      name: 'edit',
      agent: crossMinimax,
      arguments: { edits: '[{"old":"a","new":"b"}]', offset: '12', replace_all: 'true' },
    }
    await host.runWaterfall('tools/pre-execute', [execMinimax], () => undefined)
    expect(execMinimax.arguments.edits).toEqual([{ old: 'a', new: 'b' }])
    expect(execMinimax.arguments.offset).toBe(12)
    expect(execMinimax.arguments.replace_all).toBe(true)

    const execClaude = {
      name: 'edit',
      agent: crossClaude,
      arguments: { edits: '[{"old":"a","new":"b"}]', offset: '12' },
    }
    await host.runWaterfall('tools/pre-execute', [execClaude], () => undefined)
    expect(execClaude.arguments.edits).toBe('[{"old":"a","new":"b"}]')
    expect(execClaude.arguments.offset).toBe('12')

    dispose()
  })
})

describe('GLM Anthropic 兼容面安全签名思考回放（Provenance-Verified Signed Thinking Replay）', () => {
  it('仅回放带有效 signature / redacted_thinking 且来源与内容指纹匹配的思考块，无签名块与跨模型块绝不回放', () => {
    const state = createGlmAnthropicStreamState({
      provider: 'glm-coding-plan',
      route: 'glm-coding-plan',
      model: 'GLM-5.3',
    })
    const sseLines = [
      'data: {"type":"message_start","message":{"usage":{"input_tokens":100,"output_tokens":0}}}',
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Step 1 check."}}',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_glm_valid_123"}}',
      'data: {"type":"content_block_stop","index":0}',
      'data: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}',
      'data: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Checked."}}',
      'data: {"type":"content_block_stop","index":1}',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":20}}',
      'data: {"type":"message_stop"}',
    ]
    const emitted = sseLines.flatMap(line => processGlmAnthropicStreamLine(line, state))
    emitted.push(...closeGlmAnthropicStream(state))
    const finish = emitted.find(chunk => chunk.type === 'finish') as { replayState?: unknown } | undefined
    expect(finish?.replayState).toBeDefined()

    const reqSame = buildGlmAnthropicRequest({
      model: 'GLM-5.3',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Step 1 check.' },
            { type: 'text', text: 'Checked.' },
          ],
          source: { kind: 'assistant', provider: 'glm-coding-plan', model: 'GLM-5.3', replayState: finish?.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    } as unknown as GenerateOptions, { ladder: ['low', 'high', 'max'] })

    const assistantMsg = (reqSame.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)[1]!
    expect(assistantMsg.content[0]).toEqual({
      type: 'thinking',
      thinking: 'Step 1 check.',
      signature: 'sig_glm_valid_123',
    })

    const reqDifferentModel = buildGlmAnthropicRequest({
      model: 'GLM-5.3-Flash',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'check' }] },
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Step 1 check.' },
            { type: 'text', text: 'Checked.' },
          ],
          source: { kind: 'assistant', provider: 'glm-coding-plan', model: 'GLM-5.3', replayState: finish?.replayState },
        },
        { role: 'user', content: [{ type: 'text', text: 'continue' }] },
      ],
    } as unknown as GenerateOptions, { ladder: ['low', 'high', 'max'] })
    const diffAssistant = (reqDifferentModel.messages as Array<{ role: string; content: Array<Record<string, unknown>> }>)[1]!
    expect(diffAssistant.content).toEqual([{ type: 'text', text: 'Checked.' }])

    const unsignedState = createGlmAnthropicStreamState({
      provider: 'glm-coding-plan',
      route: 'glm-coding-plan',
      model: 'GLM-5.3',
    })
    const unsignedLines = [
      'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":"raw unsigned"}}',
      'data: {"type":"content_block_stop","index":0}',
      'data: {"type":"message_stop"}',
    ]
    const unsignedEmitted = unsignedLines.flatMap(line => processGlmAnthropicStreamLine(line, unsignedState))
    unsignedEmitted.push(...closeGlmAnthropicStream(unsignedState))
    const unsignedFinish = unsignedEmitted.find(chunk => chunk.type === 'finish') as { replayState?: unknown } | undefined
    expect(unsignedFinish?.replayState).toBeUndefined()
  })
})

describe('开源模型总成开关与推理坍塌守卫按模型隔离', () => {
  it('总成默认挂载分层开源状态锚，显式关闭时不挂载监听器', async () => {
    const run = async (host: ReturnType<typeof createFakeHost>, mode: 'default' | 'off' | 'on') => {
      const agent = createFakeAgent({ provider: 'opendesign', model: 'glm-5', sessionId: `glm-anchor-${mode}` })
      const userMsg = { role: 'user', content: [{ type: 'text', text: 'Implement cache guard' }] }
      const handle = installOpenModelsOptimizations(host.ctx, {
        skipCollapseGuard: true,
        estimateContextTokens: () => 0,
        stateAnchorOptions: {
          ...(mode === 'default' ? {} : { stateAnchorEnabledOverride: mode === 'on' }),
          stepIntervalOverride: 1,
          minPeriodicTokensOverride: 0,
          contextWatermarksOverride: [],
        },
      })
      await host.runWaterfall('agent/pre-step', [{ agent, messages: [userMsg] }], () => ({ kind: 'enter', messages: [userMsg] }))
      const result = await host.runWaterfall('agent/pre-step', [{ agent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as { messages: unknown[] }
      const preStepListeners = host.listeners.get('agent/pre-step')?.length ?? 0
      const disposedListeners = host.listeners.get('agent/disposed')?.length ?? 0
      handle.dispose()
      return { messages: result.messages, preStepListeners, disposedListeners }
    }

    const explicitlyOff = await run(createFakeHost(), 'off')
    const byDefault = await run(createFakeHost(), 'default')
    const explicitlyOn = await run(createFakeHost(), 'on')
    expect(explicitlyOff.messages).toHaveLength(0)
    expect(byDefault.messages).toHaveLength(1)
    expect(byDefault.preStepListeners).toBe(explicitlyOff.preStepListeners + 1)
    expect(byDefault.disposedListeners).toBe(explicitlyOff.disposedListeners + 1)
    expect(explicitlyOn.messages).toHaveLength(1)
  })

  it('openModelsOptimization 活引用开关即时生效，且推理坍塌守卫仅看开源模型不误伤闭源模型', async () => {
    expect(resolveOpenModelsOptimizationEnabled(undefined)).toBe(true)
    expect(resolveOpenModelsOptimizationEnabled({ openModelsOptimization: false })).toBe(false)
    expect(resolveOpenModelsOptimizationEnabled({ openModelsOptimization: { get: () => false } })).toBe(false)

    let active = true
    const host = createFakeHost()
    const glmAgent = createFakeAgent({ provider: 'glm-coding-plan', model: 'GLM-5.3', sessionId: 'glm-collapse' })
    const claudeAgent = createFakeAgent({ provider: 'claude', model: 'claude-opus-5-5', sessionId: 'claude-safe' })
    host.agents.set('glm-collapse', glmAgent)
    host.agents.set('claude-safe', claudeAgent)

    const handle = installOpenModelsOptimizations(host.ctx, {
      enabled: () => active,
      collapseGuardOptions: {
        windowChars: 2000,
        minWindowChars: 400,
        semanticMinChars: 200,
        semanticMinSentences: 6,
        semanticConfirmations: 2,
      },
    })

    const degenerateText = 'Wait, let me verify the same line again. '.repeat(40)
    const glmStream = host.runStreamWaterfall(
      { provider: 'glm-coding-plan', model: 'GLM-5.3', sessionId: 'glm-collapse', signal: new AbortController().signal },
      async function* () {
        for (let i = 0; i < 6; i += 1) {
          yield { type: 'reasoning-delta', text: degenerateText }
        }
      },
    )
    const glmSeen: unknown[] = []
    for await (const chunk of glmStream) glmSeen.push(chunk)
    expect(glmSeen.length).toBeLessThan(6)

    const claudeStream = host.runStreamWaterfall(
      { provider: 'claude', model: 'claude-opus-5-5', sessionId: 'claude-safe', signal: new AbortController().signal },
      async function* () {
        for (let i = 0; i < 6; i += 1) {
          yield { type: 'reasoning-delta', text: degenerateText }
        }
      },
    )
    const claudeSeen: unknown[] = []
    for await (const chunk of claudeStream) claudeSeen.push(chunk)
    expect(claudeSeen).toHaveLength(6)

    active = false
    const baseline = { sections: [{ name: 'persona', text: 'P' }] }
    const bypassed = await host.runWaterfall('system-prompt/assemble', [{}, { scope: glmAgent }], () => baseline)
    expect(bypassed).toBe(baseline)

    handle.dispose()
  })

  it('开源模型共享状态锚采集嵌套 todo_write 并联动 todoReminder 持久化投影输出 TASKS', async () => {
    const host = createFakeHost()
    let projectedReminder: unknown = {
      unfinishedTodos: [
        { content: 'Patch mapper', status: 'completed' },
        { content: 'Run vitest', status: 'in_progress' },
      ],
    }
    ;(host.ctx as Record<string, unknown>)['get'] = (name: string) => name === 'sessionProjections'
      ? {
          stateOf: (_session: unknown, key: string) => (key === 'todoReminder' ? projectedReminder : null),
        }
      : undefined
    const dispose = installOpenModelStateAnchor(host.ctx, {
      stateAnchorEnabledOverride: true,
      stepIntervalOverride: 2,
      contextWatermarksOverride: [],
      estimateContextTokens: () => 0,
    })
    const glmAgent = createFakeAgent({ provider: 'opendesign', model: 'glm-5', sessionId: 'glm-todo' })
    const userMsg = { role: 'user', content: [{ type: 'text', text: 'Finish provider upgrade' }] }
    await host.runWaterfall('agent/pre-step', [{ agent: glmAgent, messages: [userMsg] }], () => ({ kind: 'enter', messages: [userMsg] }))
    await host.runWaterfall('agent/pre-step', [{ agent: glmAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const anchored = await host.runWaterfall('agent/pre-step', [{ agent: glmAgent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    expect(anchored.messages).toHaveLength(1)
    expect(anchored.messages[0]!.content[0]!.text).toContain('TASKS: 1/2 done | NOW: Run vitest')

    projectedReminder = undefined
    await host.runWaterfall(
      'tools/post-execute',
      [
        {
          name: 'todo_write',
          parent: { name: 'code_run' },
          agent: glmAgent,
          arguments: { todos: [{ content: 'Run vitest', status: 'completed' }, { content: 'Push branch', status: 'pending' }] },
        },
        { isError: false },
      ],
      () => ({ kind: 'accept' }),
    )
    await host.runWaterfall('agent/pre-step', [{ agent: glmAgent, messages: [] }], () => ({ kind: 'enter', messages: [] }))
    const afterNested = await host.runWaterfall('agent/pre-step', [{ agent: glmAgent, messages: [] }], () => ({ kind: 'enter', messages: [] })) as {
      messages: Array<{ content: Array<{ text: string }> }>
    }
    expect(afterNested.messages[0]!.content[0]!.text).toContain('TASKS: 1/2 done | NEXT: Push branch')
    dispose()
  })

  it('全部开源模型收拢为三档统一基线且无参数倒挂；Kimi K3 系列默认 recovery，其余默认 full', () => {
    expect(OPEN_MODEL_PROFILES['mimo-open']).toMatchObject({ anchorTier: 'swa-short', anchorStepInterval: 12, stateAnchor: true, stateAnchorMode: 'full' })
    expect(OPEN_MODEL_PROFILES['mimo-open'].anchorMinPeriodicTokens).toBeGreaterThan(0)
    expect(OPEN_MODEL_PROFILES['gpt-oss']).toMatchObject({ anchorTier: 'swa-short', anchorStepInterval: 12 })
    expect(OPEN_MODEL_PROFILES['step-3']).toMatchObject({ anchorTier: 'swa-deep', anchorStepInterval: 16 })
    expect(OPEN_MODEL_PROFILES['step-5']).toMatchObject({ anchorTier: 'swa-deep', anchorStepInterval: 16 })
    expect(OPEN_MODEL_PROFILES['ling-open']).toMatchObject({ anchorTier: 'long-context', anchorStepInterval: 20 })
    expect(OPEN_MODEL_PROFILES['glm-5']).toMatchObject({ anchorTier: 'long-context', anchorStepInterval: 20 })
    expect(OPEN_MODEL_PROFILES['glm-54']).toMatchObject({ anchorTier: 'long-context', anchorStepInterval: 20, anchorMinPeriodicTokens: 180_000 })
    expect(OPEN_MODEL_PROFILES['minimax-m3'].anchorStepInterval).toBe(20)
    expect(OPEN_MODEL_PROFILES['qwen-open'].anchorStepInterval).toBe(20)
    expect(OPEN_MODEL_PROFILES['deepseek-v4'].anchorStepInterval).toBe(20)
    expect(OPEN_MODEL_PROFILES['kimi-k3']).toMatchObject({ stateAnchor: true, stateAnchorMode: 'recovery' })
    expect(OPEN_MODEL_PROFILES['kimi-k31']).toMatchObject({ stateAnchor: true, stateAnchorMode: 'recovery' })

    for (const profile of Object.values(OPEN_MODEL_PROFILES)) {
      expect(profile.stateAnchor, profile.family).toBe(true)
      expect(profile.anchorMinPeriodicTokens, profile.family).toBeGreaterThan(0)
      expect(profile.anchorMinPeriodicTokens, profile.family).toBeLessThan(profile.anchorWatermarks[0]!)
      for (let i = 1; i < profile.anchorWatermarks.length; i += 1) {
        expect(profile.anchorWatermarks[i]!, profile.family).toBeGreaterThan(profile.anchorWatermarks[i - 1]!)
      }
      expect(profile.anchorWatermarks.at(-1)!, profile.family).toBeLessThan(profile.anchorReferenceWindow)
    }
  })

  it('anchor 文案不把注意力架构直接写成已验证的行为收益', () => {
    for (const profile of Object.values(OPEN_MODEL_PROFILES)) {
      expect(profile.anchorRuleLine).not.toMatch(/attention budget|sliding-window attention|retrieval stays accurate|shared-index/i)
    }
    expect(OPEN_MODEL_PROFILES['minimax-m3'].anchorRuleLine).toContain('exact paths, symbols, and active edits')
    expect(OPEN_MODEL_PROFILES['minimax-m4'].anchorRuleLine).toContain('exact paths, symbols, and active edits')
    expect(OPEN_MODEL_PROFILES['mimo-open'].anchorRuleLine).toContain('explicit near the tail')
    expect(OPEN_MODEL_PROFILES['mimo-open'].disciplineText).not.toContain('local sliding-window attention remains focused')
    expect(OPEN_MODEL_PROFILES['glm-5'].disciplineText).not.toContain('shared-index sparse retrieval')
    expect(OPEN_MODEL_PROFILES['glm-54'].disciplineText).not.toContain('indices stay locked')
    expect(OPEN_MODEL_PROFILES['kimi-k31'].label).toBe('Kimi-K3.1 Pro')
  })

  it('状态锚开启时系统指引自动附带 [Open-Model State Anchor]，热关闭时自动隐藏', async () => {
    const { resolveOpenModelDisciplineText, OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE } = await import('../../src/host/runtime/open-models/discipline.ts')
    for (const profile of Object.values(OPEN_MODEL_PROFILES)) {
      if (profile.disciplineText !== undefined) {
        expect(profile.disciplineText, profile.family).not.toContain('[Open-Model State Anchor]')
        expect(resolveOpenModelDisciplineText(profile, 'auto'), profile.family).toContain(OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE)
        expect(resolveOpenModelDisciplineText(profile, 'off'), profile.family).not.toContain('[Open-Model State Anchor]')
        expect(resolveOpenModelDisciplineText(profile, 'auto', false), profile.family).not.toContain('[Open-Model State Anchor]')
      }
    }
    expect(resolveOpenModelDisciplineText(OPEN_MODEL_PROFILES['minimax-m2'], 'full')).toBeUndefined()
  })

  it('anchor 水位线按三档比例与参考窗口严格派生，且新增家族不注入未实测纪律段', () => {
    expect(OPEN_MODEL_PROFILES['minimax-m3'].anchorWatermarks).toEqual([320_000, 600_000, 820_000])
    expect(OPEN_MODEL_PROFILES['minimax-m4'].anchorWatermarks).toEqual([320_000, 600_000, 820_000])
    expect(OPEN_MODEL_PROFILES['step-5'].anchorWatermarks).toEqual([300_000, 580_000, 800_000])
    expect(OPEN_MODEL_PROFILES['ling-open'].anchorWatermarks).toEqual([82_000, 154_000, 210_000])
    expect(OPEN_MODEL_PROFILES['glm-4'].anchorWatermarks).toEqual([41_000, 77_000, 105_000])
    expect(OPEN_MODEL_PROFILES['deepseek-v3'].anchorMinPeriodicTokens).toBe(23_000)
    expect(OPEN_MODEL_PROFILES['hunyuan-hy4'].anchorWatermarks).toEqual([320_000, 600_000, 820_000])
    expect(OPEN_MODEL_PROFILES['longcat-open'].anchorWatermarks).toEqual([320_000, 600_000, 820_000])
    expect(OPEN_MODEL_PROFILES['gpt-oss'].anchorWatermarks).toEqual([32_000, 67_000, 100_000])
    expect(OPEN_MODEL_PROFILES['mistral-large-4'].anchorWatermarks).toEqual([164_000, 307_000, 420_000])
    expect(OPEN_MODEL_PROFILES['nemotron-open'].anchorWatermarks).toEqual([82_000, 154_000, 210_000])
    expect(OPEN_MODEL_PROFILES['muse-spark-open'].anchorWatermarks).toEqual([300_000, 580_000, 800_000])
    expect(OPEN_MODEL_PROFILES['openpangu-2'].anchorWatermarks).toEqual([154_000, 297_000, 410_000])
    expect(OPEN_MODEL_PROFILES['gemma-4'].anchorWatermarks).toEqual([38_000, 74_000, 102_000])
    for (const family of [
      'mistral-large-4', 'nemotron-open', 'muse-spark-open', 'openpangu-2',
      'ornith-open', 'beam-open', 'inkling-open', 'laguna-open', 'gemma-4',
    ] as const) {
      expect(OPEN_MODEL_PROFILES[family].disciplineText).toBeUndefined()
    }
  })

  it('短窗/SWA 模型 tail-pack 契约，其余架构保持契约靠前且规则中性', () => {
    const input = {
      step: 12,
      reason: 'periodic' as const,
      goal: '修复登录并接入真实端点',
      doneWhen: ['必须跑通且完善才能交付。'],
      tasks: '1/3 done | NOW: 接入真实端点 | NEXT: 补测试',
      activeFiles: ['src/auth.ts'],
      consecutiveErrors: 0,
    }
    const short = renderOpenModelStateAnchorText({ profile: OPEN_MODEL_PROFILES['mimo-open'], ...input }).split('\n')
    const sparse = renderOpenModelStateAnchorText({ profile: OPEN_MODEL_PROFILES['minimax-m4'], ...input }).split('\n')
    const shortTasks = short.findIndex(line => line.startsWith('TASKS:'))
    const shortDone = short.findIndex(line => line.startsWith('DONE-WHEN'))
    const sparseDone = sparse.findIndex(line => line.startsWith('DONE-WHEN'))
    const sparseTasks = sparse.findIndex(line => line.startsWith('TASKS:'))
    expect(shortDone).toBeGreaterThan(shortTasks)
    expect(short.at(-1)).toMatch(/^RULE:/)
    expect(sparseDone).toBeGreaterThan(-1)
    expect(sparseDone).toBeLessThan(sparseTasks)

    for (const family of ['mimo-open', 'minimax-m4', 'glm-5', 'qwen-open', 'step-3'] as const) {
      const profile = OPEN_MODEL_PROFILES[family]
      const text = renderOpenModelStateAnchorText({ profile, ...input })
      expect(text).not.toMatch(/finish|deliver/i)
      expect(text).toContain('continue from TASKS/NOW')
      expect(text).toContain('verify each DONE-WHEN item once with tool evidence; do not repeat a passed equivalent check')
    }
  })

  it('换模型后的首个开源锚点交接陈旧待办，同一 notice 不重复交接', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelStateAnchor(host.ctx, {
      stateAnchorEnabledOverride: true,
      stepIntervalOverride: 20,
      contextWatermarksOverride: [],
      estimateContextTokens: () => 0,
    })
    const agent = createFakeAgent({ provider: 'opendesign', model: 'glm-5', sessionId: 'glm-handoff' })
    await host.runWaterfall(
      'tools/post-execute',
      [
        { name: 'todo_write', agent, arguments: { todos: [{ content: 'Verify migration', status: 'pending' }] } },
        { isError: false },
      ],
      () => ({ kind: 'accept' }),
    )
    const step = async (messages: unknown[]) => await host.runWaterfall(
      'agent/pre-step',
      [{ agent, messages }],
      () => ({ kind: 'enter', messages }),
    ) as { messages: Array<{ content: Array<{ text: string }> }> }
    const notice = {
      role: 'user',
      content: [{ type: 'text', text: 'Model switched to glm-5' }],
      source: { kind: 'model-selection', form: 'notice' },
    }

    for (let index = 1; index <= 8; index += 1) await step([])
    await step([notice])
    let anchored = await step([])
    for (let index = 10; index <= 19; index += 1) anchored = await step([])
    expect(anchored.messages[0]!.content[0]!.text).toContain('HANDOFF: verify/update TASKS once after model change')

    await step([notice])
    for (let index = 22; index <= 40; index += 1) anchored = await step([])
    expect(anchored.messages[0]!.content[0]!.text).not.toContain('HANDOFF:')
    dispose()
  })
})
