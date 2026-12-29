import { describe, expect, it, vi } from 'vitest'
import { CHECKPOINT_GUIDANCE } from '../../src/host/common/progress-guidance.ts'
import { progressSectionText } from '../../src/host/runtime/progress-updates/prompt.ts'
import {
  OPEN_MODEL_PROGRESS_PREFIX,
  OPEN_MODEL_PROFILES,
  installOpenModelDiscipline,
  installOpenModelsOptimizations,
  isKimiK31OpenModel,
  isKimiOpenModel,
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  matchOpenModelProfile,
  resolveEffectiveOpenModelAnchorMode,
} from '../../src/host/runtime/open-models/index.ts'
import { OPEN_MODEL_DISCIPLINE_ORDER, OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE } from '../../src/host/runtime/open-models/discipline.ts'
import { isDeepSeekV41Flash } from '../../src/host/runtime/deepseek-v41-flash/match.ts'

type Listener = (...args: unknown[]) => unknown
type Chunk = { type: string; text?: string }
type Msg = { role?: string; content?: Array<{ type?: string; text?: string }>; source?: { kind?: string; form?: string } }
type Decision = { kind: string; messages: Msg[] }

function createFakeHost() {
  const listeners = new Map<string, Listener[]>()
  const agents = new Map<string, unknown>()
  const warnings: string[] = []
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
      return undefined
    },
    logger: { warn: (msg: string) => { warnings.push(String(msg)) } },
  }
  const runWaterfall = async <T>(event: string, args: unknown[], terminal: () => T | Promise<T>): Promise<T> => {
    const chain = [...(listeners.get(event) ?? [])]
    let index = 0
    const dispatch = (): unknown => {
      if (index >= chain.length) return terminal()
      return chain[index++]!(...args, dispatch)
    }
    return await (dispatch() as Promise<T>)
  }
  const runStream = async (request: Record<string, unknown>, chunks: Chunk[]): Promise<Chunk[]> => {
    const chain = [...(listeners.get('llm/stream') ?? [])]
    let index = 0
    const dispatch = (): AsyncIterable<Chunk> => {
      if (index >= chain.length) {
        return (async function* () { for (const chunk of chunks) yield chunk })()
      }
      return chain[index++]!(request, dispatch) as AsyncIterable<Chunk>
    }
    const out: Chunk[] = []
    for await (const chunk of dispatch()) out.push(chunk)
    return out
  }
  return { ctx, listeners, agents, warnings, runWaterfall, runStream }
}

function makeAgent(provider: string, model: string, sessionId: string, reasoningEffort?: string) {
  return {
    id: sessionId,
    cancel: vi.fn(),
    steer: vi.fn(),
    model: { current: () => ({ provider, model }) },
    session: {
      header: { id: sessionId },
      requestHeader: () => ({ config: { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) } }),
      events: [],
    },
    ...(reasoningEffort ? { options: { provider, model, reasoningEffort } } : {}),
  }
}

type Agent = ReturnType<typeof makeAgent>

const user = (text: string): Msg => ({ role: 'user', content: [{ type: 'text', text }] })
const reasoning = (chars: number, size = 1_000): Chunk[] =>
  Array.from({ length: Math.ceil(chars / size) }, () => ({ type: 'reasoning-delta', text: 'x'.repeat(size) }))

type StepDecision = Decision & { readonly added: Msg[] }

function driver(host: ReturnType<typeof createFakeHost>, agent: Agent) {
  const step = async (messages: Msg[] = []): Promise<StepDecision> => {
    const d = await host.runWaterfall<Decision>(
      'agent/pre-step',
      [{ agent, messages }],
      () => ({ kind: 'enter', messages }),
    )
    return { ...d, added: d.messages.slice(messages.length) }
  }
  const tool = async (name: string, args: unknown, text = 'same output', isError = false): Promise<void> => {
    await host.runWaterfall(
      'tools/post-execute',
      [{ name, arguments: args, agent }, { isError, content: [{ type: 'text', text }] }],
      () => ({ kind: 'accept' }),
    )
  }
  const progressMsgs = (decision: StepDecision): Msg[] => decision.added
    .filter(message => (message.content?.[0]?.text ?? '').startsWith(OPEN_MODEL_PROGRESS_PREFIX))
  const progressNotices = (decision: StepDecision): string[] => progressMsgs(decision)
    .map(message => message.content?.[0]?.text ?? '')
  return { step, tool, progressMsgs, progressNotices }
}

describe('Kimi K3.2 Flash runtime profile registration', () => {
  it('registers a dedicated standard-tier family profile for each supported line exact id', () => {
    const profile = matchOpenModelProfile('k3.2-flash', 'kimi-code')
    expect(profile).toBe(OPEN_MODEL_PROFILES['kimi-k32-flash'])
    expect(profile).toMatchObject({
      family: 'kimi-k32-flash',
      camp: 'unknown',
      stateAnchor: true,
      stateAnchorMode: 'recovery',
      collapseGuard: true,
      progressGovernor: true,
      observationHeader: true,
      readOnlySpinGuard: true,
      readOnlySpinThreshold: 8,
      readOnlySpinHighContextThreshold: 6,
      sanitizeEscAnsi: false,
      unmanagedRunawayGuard: false,
      prefixCacheGuard: true,
      cacheWarmup: true,
    })
    expect(profile!.anchorRuleLine).toBe(OPEN_MODEL_PROFILES['kimi-k31']!.anchorRuleLine)
    expect(profile!.anchorRuleLine).not.toContain('Stay within the requested files')
    expect(resolveEffectiveOpenModelAnchorMode(profile!, 'auto')).toBe('recovery')
    expect(resolveEffectiveOpenModelAnchorMode(profile!, 'full')).toBe('full')
    expect(resolveEffectiveOpenModelAnchorMode(profile!, 'off')).toBe('off')
    expect(isKimiOpenModel('k3.2-flash', 'kimi-code')).toBe(true)
    expect(isKimiK31OpenModel('k3.2-flash', 'kimi-code')).toBe(false)
    expect(isDeepSeekV41Flash('k3.2-flash', 'kimi-code')).toBe(false)

    // Route- and exact-id scoping: no bare-name leak, cross-line leak, or suffix inheritance.
    expect(matchOpenModelProfile('k3.2-flash')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash', 'workbuddy-subscription')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash', 'opendesign')).toBeUndefined()
    expect(matchOpenModelProfile('kimi-k3.2-flash', 'opendesign')).toBe(profile)
    expect(matchOpenModelProfile('kimi-k3.2-flash')).toBeUndefined()
    for (const provider of ['workbuddy-subscription', 'qoder', 'opencode-go', 'relayone'] as const) {
      expect(matchOpenModelProfile('kimi-k3.2-flash', provider), provider).toBe(profile)
    }
    expect(matchOpenModelProfile('kimi-k3.2-flash-paid', 'workbuddy-subscription')).toBe(profile)
    expect(matchOpenModelProfile('kimi-k3.2-flash-paid', 'qoder')).toBeUndefined()
    expect(matchOpenModelProfile('Kimi-K3.2-Flash', 'qoder')).toBe(profile)
    expect(matchOpenModelProfile('kimi-k3.2-flash (0.12x)', 'relayone')).toBe(profile)
    expect(isKimiOpenModel('Kimi-K3.2-Flash', 'qoder')).toBe(true)
    expect(matchOpenModelProfile('kimi-k3.2-flash', 'opencode-zen')).toBeUndefined()
    expect(matchOpenModelProfile('kimi-k3.2-flash-highspeed', 'workbuddy-subscription')).toBeUndefined()
    expect(matchOpenModelProfile('kimi-k3.2-flash-highspeed', 'opendesign')).toBeUndefined()
    for (const variant of ['k3.2', 'k3.2-flash-highspeed', 'k3.2-flash:free', 'k3.2-flash-20261221']) {
      expect(matchOpenModelProfile(variant, 'kimi-code'), variant).toBeUndefined()
    }

    // Existing profiles and the ds1214 dedicated track keep their prior strategy.
    expect(OPEN_MODEL_PROFILES['kimi-k3'].progressGovernor).toBe(false)
    expect(OPEN_MODEL_PROFILES['kimi-k31'].progressGovernor).toBe(false)
    expect(OPEN_MODEL_PROFILES['kimi-k28'].progressGovernor).toBe(false)
    expect(matchOpenModelProfile('deepseek-v4.1-flash-1214', 'opendesign')).toBeUndefined()
    expect(isDeepSeekV41Flash('deepseek-v4.1-flash-1214', 'opendesign')).toBe(true)
  })

  it('activates profile cache protections only for registered K3.2 Flash routes', () => {
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'cache-1')
    expect(isOpenModelPrefixCacheProtected(agent)).toBe(true)
    expect(isOpenModelCacheWarmupProtected('k3.2-flash', 'kimi-code')).toBe(true)
    expect(isOpenModelCacheWarmupProtected('k3.2-flash', 'workbuddy-subscription')).toBe(false)
    expect(isOpenModelCacheWarmupProtected('kimi-k3.2-flash', 'opendesign')).toBe(true)
    for (const provider of ['workbuddy-subscription', 'qoder', 'opencode-go', 'relayone'] as const) {
      expect(isOpenModelCacheWarmupProtected('kimi-k3.2-flash', provider), provider).toBe(true)
    }
    expect(isOpenModelCacheWarmupProtected('kimi-k3.2-flash (0.12x)', 'relayone')).toBe(true)
    expect(isOpenModelPrefixCacheProtected(makeAgent('kimi-code', 'k3.2-flash:free', 'cache-2'))).toBe(false)
  })
})

describe('Kimi K3.2 Flash static discipline tail section', () => {
  it('keeps one checkpoint owner when the host or the plugin already supplies guidance', async () => {
    const host = createFakeHost()
    const off = installOpenModelDiscipline(host.ctx)
    const scope = makeAgent('kimi-code', 'k3.2-flash', 'existing-progress')
    for (const text of [CHECKPOINT_GUIDANCE, progressSectionText()()]) {
      const section = { name: 'behavior:progress-updates', text }
      const run = () => host.runWaterfall('system-prompt/assemble', [{}, { scope }], () => ({ sections: [section] }))
      const result = await run()
      expect(result.sections).toHaveLength(2)
      expect(result.sections[0]).toBe(section)
      expect(result.sections[1]?.text).not.toContain(CHECKPOINT_GUIDANCE)
      expect(result.sections[1]?.text).toContain('sandbox')
      expect((await run()).sections).toEqual(result.sections)
    }
    off()
  })

  it('appends a byte-constant tail section covering the three official limitations and hides anchor line when off', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelDiscipline(host.ctx)
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'disc-1')
    const base = [{ name: 'persona', order: 0, text: 'P' }]
    const assemble = () => host.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({
      sections: base.map(section => ({ ...section })) as Array<{ name: string; order?: number; text: string; interpolate?: boolean }>,
    }))
    const first = await assemble()
    const second = await assemble()
    expect(first.sections).toHaveLength(2)
    expect(first.sections[1]!.name).toBe('plugin:open-model-discipline:kimi-k32-flash')
    expect(first.sections[1]!.order).toBe(OPEN_MODEL_DISCIPLINE_ORDER)
    expect(first.sections[1]!.interpolate).toBe(false)
    expect(first.sections[1]!.text).toBe(second.sections[1]!.text)
    expect(first.sections[1]!.text).toContain('unrelated paths')
    expect(first.sections[1]!.text).toContain('sandbox')
    expect(first.sections[1]!.text).toContain('max effort')
    expect(first.sections[1]!.text).toContain('length and format')
    // Contract: visible process updates use the host's short checkpoint guidance, independent of progress_update.
    expect(first.sections[1]!.text).toContain('Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along.')
    expect(first.sections[1]!.text).toContain('Say what you just found or finished, and what you\'re doing next.')
    expect(first.sections[1]!.text).not.toContain('progress_update')
    expect(first.sections[1]!.text).not.toContain('stay silent through the tool calls')
    expect(first.sections[1]!.text).not.toContain('three to five complete prose sentences')
    expect(first.sections[1]!.text).toContain(OPEN_MODEL_STATE_ANCHOR_DISCIPLINE_LINE)
    dispose()

    const offHost = createFakeHost()
    const disposeOff = installOpenModelDiscipline(offHost.ctx, { stateAnchorMode: 'off' })
    const off = await offHost.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({ sections: [...base] as Array<{ name: string; text: string }> }))
    expect(String(off.sections[1]?.text)).toBe(OPEN_MODEL_PROFILES['kimi-k32-flash'].disciplineText)
    expect(String(off.sections[1]?.text)).not.toContain('[Open-Model State Anchor]')
    disposeOff()
  })

  it('leaves disabled installs and non-profiled routes byte-identical', async () => {
    const host = createFakeHost()
    const dispose = installOpenModelDiscipline(host.ctx, { enabled: () => false })
    for (const [provider, model] of [['kimi-code', 'k3.2-flash'], ['workbuddy-subscription', 'k3.2-flash'], ['opendesign', 'deepseek-v4.1-flash-1214'], ['kimi-code', 'unknown-model']] as const) {
      const agent = makeAgent(provider, model, `disc-${provider}-${model}`)
      const res = await host.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({ sections: [{ name: 'persona', text: 'P' }] }))
      expect(res.sections).toHaveLength(1)
    }
    dispose()

    // Enabled install still never touches ds1214 (owned by the DS bundle), other lines, or suffix variants.
    const liveHost = createFakeHost()
    const disposeLive = installOpenModelDiscipline(liveHost.ctx)
    for (const [provider, model] of [['workbuddy-subscription', 'k3.2-flash'], ['opendesign', 'deepseek-v4.1-flash-1214'], ['kimi-code', 'k3.2-flash:free']] as const) {
      const agent = makeAgent(provider, model, `disc-live-${provider}-${model}`)
      const res = await liveHost.runWaterfall('system-prompt/assemble', [{}, { scope: agent }], () => ({ sections: [{ name: 'persona', text: 'P' }] }))
      expect(res.sections).toHaveLength(1)
    }
    disposeLive()
  })
})

describe('Kimi K3.2 Flash advisory-only progress governor and bundle isolation', () => {
  function mountBundle(host: ReturnType<typeof createFakeHost>, enabled?: () => boolean) {
    return installOpenModelsOptimizations(host.ctx, {
      ...(enabled ? { enabled } : {}),
      skipCollapseGuard: true,
      stateAnchorOptions: { stateAnchorMode: 'off' },
    })
  }

  it('stays silent during productive work and resets counters on novel evidence or real user input', async () => {
    const host = createFakeHost()
    const handle = mountBundle(host)
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'healthy', 'max')
    host.agents.set('healthy', agent)
    const { step, tool, progressNotices } = driver(host, agent)
    await step([user('Implement parser changes')])
    for (let i = 0; i < 20; i += 1) {
      await tool('read', { file_path: `src/f${i}.ts` }, `unique content ${i}`)
      expect(progressNotices(await step())).toEqual([])
    }

    for (let i = 0; i < 5; i += 1) await step()
    await tool('read', { file_path: 'src/fresh.ts' }, 'brand new evidence')
    expect(progressNotices(await step())).toEqual([])

    const req = { provider: 'kimi-code', model: 'k3.2-flash', sessionId: 'healthy' }
    await host.runStream(req, reasoning(25_000))
    const level1 = progressNotices(await step())
    expect(level1).toHaveLength(1)
    expect(level1[0]).toContain('level=1')
    await step([user('Actually focus on src/b.ts only')])
    expect(progressNotices(await step())).toEqual([])
    handle.dispose()
  })

  it('limits a single long Max step plus a failed read to advisory verification', async () => {
    const host = createFakeHost()
    const handle = mountBundle(host)
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'one-max', 'max')
    host.agents.set('one-max', agent)
    const { step, tool, progressNotices } = driver(host, agent)
    await step([user('Repair the failing build')])
    const req = { provider: 'kimi-code', model: 'k3.2-flash', sessionId: 'one-max' }
    await host.runStream(req, reasoning(90_000))
    await tool('read', { file_path: 'a' }, 'missing', true)
    expect(progressNotices(await step())).toEqual([expect.stringContaining('level=1 | steps=1')])
    await host.runStream(req, reasoning(90_000))
    await tool('read', { file_path: 'b' }, 'new result')
    expect(progressNotices(await step())).toEqual([])
    expect(agent.cancel).not.toHaveBeenCalled()
    handle.dispose()
  })

  it('escalates soft notices on max-effort stalls without ever cutting streams, cancelling, or steering', async () => {
    const host = createFakeHost()
    const handle = mountBundle(host)
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'stalled-max', 'max')
    host.agents.set('stalled-max', agent)
    const { step, progressMsgs, progressNotices } = driver(host, agent)
    const req = { provider: 'kimi-code', model: 'k3.2-flash', sessionId: 'stalled-max', reasoningEffort: 'max' }
    await step([user('Find the root cause')])

    let level1Msg: Msg | undefined
    for (let i = 0; i < 6; i += 1) {
      const d = await step()
      if (progressMsgs(d).length > 0) level1Msg = progressMsgs(d)[0]
    }
    expect(level1Msg).toBeDefined()
    expect(String(level1Msg!.content?.[0]?.text)).toContain(OPEN_MODEL_PROGRESS_PREFIX)
    expect(String(level1Msg!.content?.[0]?.text)).toContain('level=1 | steps=6')
    expect(String(level1Msg!.content?.[0]?.text)).not.toContain('V4.1-Flash')
    expect(level1Msg!.source?.form).toBe('notice')

    // Feeding the plugin notice back is not a real user turn: counter advances 7, 8, 9, 10 and fires level 2 at step 10.
    const afterFeedback = await step(level1Msg ? [level1Msg] : [])
    expect(progressNotices(afterFeedback)).toEqual([])
    await step()
    await step()
    const atTen = progressNotices(await step())
    expect(atTen).toHaveLength(1)
    expect(atTen[0]).toContain('level=2')
    expect(atTen[0]).toContain('steps=10')

    // Past level 1 (where ds1214 would cut at 32k chars), a 120k-char Max reasoning stream still passes whole.
    const big = reasoning(120_000, 1_000)
    const out = await host.runStream(req, big)
    expect(out).toHaveLength(big.length)
    expect(out.reduce((sum, chunk) => sum + (chunk.text?.length ?? 0), 0)).toBe(120_000)
    expect(agent.cancel).not.toHaveBeenCalled()
    expect(agent.steer).not.toHaveBeenCalled()
    expect(host.warnings.some(w => w.includes('stopped no-progress reasoning'))).toBe(false)
    handle.dispose()
    handle.dispose()
  })

  it('never touches sibling Kimi models, ds1214, cross-line same-id routes, or suffix variants in the open-models bundle', async () => {
    const host = createFakeHost()
    const handle = mountBundle(host)
    const cases = [
      ['kimi-code', 'k3.1-pro'],
      ['kimi-code', 'k3'],
      ['kimi-code', 'k3.2-flash-highspeed'],
      ['kimi-code', 'k3.2-flash:free'],
      ['workbuddy-subscription', 'k3.2-flash'],
      ['opendesign', 'deepseek-v4.1-flash-1214'],
    ] as const
    for (const [provider, model] of cases) {
      const id = `other-${provider}-${model}`
      const agent = makeAgent(provider, model, id)
      host.agents.set(id, agent)
      const { step, tool, progressNotices } = driver(host, agent)
      await step([user('Investigate')])
      for (let i = 0; i < 18; i += 1) {
        await tool('bash', { command: 'npm test' }, 'same failure', true)
        expect(progressNotices(await step())).toEqual([])
      }
      const out = await host.runStream({ provider, model, sessionId: id }, reasoning(100_000))
      expect(out.reduce((sum, chunk) => sum + (chunk.text?.length ?? 0), 0)).toBe(100_000)
      expect(agent.cancel).not.toHaveBeenCalled()
      expect(agent.steer).not.toHaveBeenCalled()
    }
    handle.dispose()
  })

  it('respects hot disable and skipProgressGovernor without leaving listeners behind', async () => {
    let enabled = true
    const host = createFakeHost()
    const handle = mountBundle(host, () => enabled)
    const agent = makeAgent('kimi-code', 'k3.2-flash', 'toggle')
    host.agents.set('toggle', agent)
    const { step, progressNotices } = driver(host, agent)
    await step([user('Start')])
    for (let i = 0; i < 6; i += 1) await step()
    enabled = false
    for (let i = 0; i < 10; i += 1) expect(progressNotices(await step())).toEqual([])
    handle.dispose()
    for (const list of host.listeners.values()) expect(list).toHaveLength(0)

    const skipped = createFakeHost()
    const skipHandle = installOpenModelsOptimizations(skipped.ctx, {
      skipCollapseGuard: true,
      skipProgressGovernor: true,
      stateAnchorOptions: { stateAnchorMode: 'off' },
    })
    const skipAgent = makeAgent('kimi-code', 'k3.2-flash', 'skip')
    skipped.agents.set('skip', skipAgent)
    const sd = driver(skipped, skipAgent)
    await sd.step([user('Start')])
    for (let i = 0; i < 16; i += 1) expect(sd.progressNotices(await sd.step())).toEqual([])
    skipHandle.dispose()
  })
})
