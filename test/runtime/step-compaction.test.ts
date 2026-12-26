import { describe, expect, it } from 'vitest'
import { StepCompaction } from '../../src/host/runtime/compaction/step-compaction.ts'
import { selectStepRange } from '../../src/host/runtime/compaction/step-range.ts'
import { pressureBudgetForStep, resolveCompactDecisionMode, resolveCompactSoftRatio, type CompactDecisionMode } from '../../src/host/runtime/compaction-gate.ts'

const route = { provider: 'deepseek-official', model: 'deepseek-flash' }
const info = { ...route, contextWindow: 200_000, defaultMaxTokens: 30_000 }

function scenario(id = 'step', shared?: StepCompaction, limits = info) {
  const settings = { compactDecisionMode: 'cooperative' as CompactDecisionMode, compactSoftRatio: 0.6, blocked: false, alert: true }
  const controller = shared ?? new StepCompaction({
    mode: () => resolveCompactDecisionMode(settings), softRatio: () => resolveCompactSoftRatio(settings),
    blocked: () => settings.blocked, allowNotice: () => settings.alert,
  })
  const log: (string | undefined)[] = []
  let tokens = 100_000
  const session = {
    id, surface: { nodes: [101, 77, 4, 5, 6, 7, 8, 9, 10, 11], replaceGeneration: 0 },
    requestHeader: () => ({ config: route }),
    eventAt: (seq: number) => ({ type: seq === 101 ? 'system/message' : 'user/message' }),
  }
  const agent = { session }
  const measure = () => ({ totalTokens: tokens, nodes: session.surface.nodes.map(seq => ({ seq, tokens: tokens / 10 })) })
  const engine = {
    ctx: { get: () => ({ measure }) },
    config: { modelPolicies: [], thresholdRatio: 0.8, retainRatio: 0.1, headroomTokens: 10_000 },
    async compactRegion() {
      await Promise.resolve()
      log.push(controller.handoffNotes(id))
      session.surface.replaceGeneration++
      tokens = 25_000
    },
  }
  const input = { agent, sessionId: id, arm: true, handoffNotes: id }
  let step = 1
  async function run({ turn = 1, modelSelection = route, reject = false, admit = true, cancel = false, messages = [] }: {
    turn?: number; modelSelection?: typeof route; reject?: boolean; admit?: boolean; cancel?: boolean; messages?: unknown[]
  } = {}) {
    const abort = new AbortController()
    const signal = abort.signal
    const result = await controller.preStep({ agent, signal, modelSelection, turn, step: ++step, messages }, async () => {
      if (admit) controller.observe(agent, signal, engine, limits, session.surface.replaceGeneration)
      if (cancel) abort.abort()
      return { kind: reject ? 'reject' : 'enter', messages }
    })
    return result as { messages: unknown[] }
  }
  return { controller, engine, input, run, session, log, settings, setTokens: (value: number) => { tokens = value } }
}

describe('exact step pressure', () => {
  it('keeps the host reservation and tail including explicit zero headroom', () => {
    expect(pressureBudgetForStep(1_048_576, 256_000, {})).toEqual({ ceiling: 727_040, retain: 126_812 })
    expect(pressureBudgetForStep(200_000, 90_000, { thresholdRatio: 0.95, headroomTokens: 0, retainTokens: 8192 }))
      .toEqual({ ceiling: 110_000, retain: 8192 })
    expect(pressureBudgetForStep(128_000, 80_000, {})).toBeUndefined()
    expect(pressureBudgetForStep(200_000, 30_000, { retainTokens: 136_000 })).toBeUndefined()
    expect(pressureBudgetForStep(200_000, Infinity, {})).toBeUndefined()
  })
  it('supports DSH 0.4.0-alpha.2 pressure ceilings without deducting reserved output', () => {
    expect(pressureBudgetForStep(1_048_576, 256_000, { deductsOutputReservation: false, retainTail: false }))
      .toEqual({ ceiling: 943_718, retain: 0 })
    expect(pressureBudgetForStep(272_000, 128_000, { deductsOutputReservation: false, retainTail: false }))
      .toEqual({ ceiling: 239_232, retain: 0 })
    expect(pressureBudgetForStep(1_048_576, 256_000, { deductsOutputReservation: false, retainTail: true }))
      .toEqual({ ceiling: 943_718, retain: 126_812 })
    expect(pressureBudgetForStep(128_000, 128_000, { deductsOutputReservation: false, retainTail: true }))
      .toBeUndefined()
  })
  it('accepts eligible requests without a fixed cache TTL and isolates simultaneous summaries', async () => {
    const a = scenario('a')
    const b = scenario('b', a.controller)
    await Promise.all([a.run(), b.run()])
    expect(a.controller.checkpoint({ ...a.input, sessionId: 'b' }).armed).toBe(false)
    expect(a.controller.checkpoint(a.input).armed).toBe(true)
    expect(b.controller.checkpoint(b.input).armed).toBe(true)
    await Promise.all([a.run(), b.run()])
    expect(a.log).toEqual(['a'])
    expect(b.log).toEqual(['b'])
    expect(a.controller.handoffNotes('a')).toBeUndefined()
  })
  it.each(['cancel', 'turn', 'user', 'route', 'replace', 'blocked', 'reject', 'old-host', 'mode', 'abort'])('drops stale or unsafe offers on %s', async cause => {
    const h = scenario()
    await h.run()
    expect(h.controller.checkpoint(h.input).armed).toBe(true)
    if (cause === 'cancel') h.controller.checkpoint({ ...h.input, arm: false })
    if (cause === 'replace') h.session.surface.replaceGeneration++
    if (cause === 'blocked') h.settings.blocked = true
    if (cause === 'mode') h.settings.compactDecisionMode = 'conservative'
    await h.run({
      turn: cause === 'turn' ? 2 : 1, modelSelection: cause === 'route' ? { ...route, model: 'other' } : route,
      messages: cause === 'user' ? [{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'change task' }] }] : [],
      reject: cause === 'reject', admit: cause !== 'old-host', cancel: cause === 'abort',
    })
    h.settings.blocked = false
    h.settings.compactDecisionMode = 'cooperative'
    await h.run()
    expect(h.log).toEqual([])
  })
  it('requires a fresh step interval and enough growth but lets hard pressure bypass that cooldown', async () => {
    const h = scenario()
    await h.run()
    h.controller.checkpoint(h.input)
    await h.run()
    h.setTokens(105_000)
    await h.run()
    expect(h.controller.checkpoint(h.input).reason).toBe('COOLDOWN')
    h.setTokens(152_000)
    await h.run()
    expect(h.log).toHaveLength(2)
  })
  it('respects hot mode changes, disabled soft gates and no-notice scopes', async () => {
    const h = scenario()
    h.setTokens(85_000)
    await h.run()
    expect(h.controller.checkpoint(h.input).reason).toBe('BELOW_SOFT_WATERMARK')
    h.settings.compactDecisionMode = 'aggressive'
    await h.run()
    expect(h.controller.checkpoint(h.input).armed).toBe(true)
    h.settings.compactSoftRatio = 0
    await h.run()
    expect(h.log).toHaveLength(0)
    h.settings.compactSoftRatio = 0.6
    h.settings.alert = false
    h.setTokens(140_000)
    expect((await h.run()).messages).toHaveLength(0)
    h.settings.alert = true
    expect((await h.run()).messages).toHaveLength(1)
    expect((await h.run()).messages).toHaveLength(0)
  })
  it('keeps hard pressure eligible at or above the ceiling and without a default output cap', async () => {
    for (const tokens of [152_000, 160_000, 180_000]) {
      const h = scenario(`hard-${tokens}`)
      h.setTokens(tokens)
      await h.run()
      expect(h.log).toEqual([''])
    }
    const omitted = scenario('omitted-default', undefined, { ...info, defaultMaxTokens: 0 })
    omitted.setTokens(152_000)
    await omitted.run()
    expect(omitted.log).toEqual([''])
  })
  it('lets hard pressure bypass pending-work and end-of-turn gates', async () => {
    const h = scenario()
    h.settings.blocked = true
    h.setTokens(152_000)
    await h.run()
    expect(h.log).toEqual([''])
  })
})

describe('step boundaries', () => {
  const calls = { type: 'assistant/message', data: { message: { content: ['a', 'b'].map(id => ({ type: 'tool-call', id })) } } }
  const answer = (toolCallId: string) => ({ type: 'tool/result', data: { message: { toolCallId } } })
  const user = { type: 'user/message' }
  function select(last: string, retain: number, totalTokens = 90_000) {
    const events = [user, user, user, calls, answer('b'), answer(last), user]
    const seqs = [99, 7, 4, 5, 6, 8, 9]
    const session = { ...scenario().session, surface: { nodes: seqs, replaceGeneration: 1 },
      eventAt: (seq: number) => events[seqs.indexOf(seq)] }
    return selectStepRange(session, { nodes: seqs.map(seq => ({ seq, tokens: 10_000 })), totalTokens }, retain, 0)
  }
  it('moves a cut before the whole parallel batch and preserves non-monotonic surface order', () => {
    expect(select('a', 20_000)).toEqual({ start: 99, end: 4 })
    expect(select('a', 10_000)).toEqual({ start: 99, end: 8 })
    expect(select('b', 10_000)).toBeUndefined()
    expect(select('x', 20_000)).toBeUndefined()
    expect(select('a', 10_000, 400_000)).toBeUndefined()
  })
})
