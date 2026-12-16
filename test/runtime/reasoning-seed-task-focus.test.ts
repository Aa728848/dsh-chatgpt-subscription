import { afterEach, describe, expect, it } from 'vitest'
import {
  REASONING_SEED_EXCHANGES,
  buildReasoningSeedMessages,
  insertReasoningSeed,
  reasoningSeedVariant,
  registerReasoningSeedVariant,
  resolveReasoningSeedSelection,
  shouldSeedLocalRequest,
  shouldSeedRequest,
  type ReasoningSeedSelection,
  type ReasoningSeedStreamOptions,
  type SeedMessage,
} from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { DEFAULT_REASONING_SEED_TARGETS } from '../../src/shared/reasoning-seed-models.ts'

const TOOLS = [{ name: 'code_run', description: 'run', parameters: { type: 'object' } }]

function conversation(): SeedMessage[] {
  return [
    { role: 'system', content: [{ type: 'text', text: 'You are an assistant.' }] },
    { role: 'user', content: [{ type: 'text', text: 'finish the task' }] },
  ]
}

function request(overrides: Partial<ReasoningSeedStreamOptions> = {}): ReasoningSeedStreamOptions {
  return { provider: 'deepseek-account', model: 'deepseek-flash', tools: TOOLS, messages: conversation(), reasoningEffort: 'max', ...overrides }
}

function taskFocusSelection(provider: string, model: string): ReasoningSeedSelection {
  return { targets: [], taskFocusTargets: [{ provider, model }] }
}
const TASK_FOCUS = taskFocusSelection('deepseek-account', 'deepseek-flash')
const TEST_EXCHANGES = [
  { user: 'task variant example one', reasoning: 'task variant reasoning one', reply: 'done' },
  { user: 'task variant example two', reasoning: 'task variant reasoning two', reply: 'done' },
] as const
const disposers: (() => void)[] = []
afterEach(() => { for (const dispose of disposers.splice(0)) dispose() })
function useTestVariant(): void { disposers.push(registerReasoningSeedVariant('task-focus', TEST_EXCHANGES)) }

describe('task execution reasoning seed with externally registered variant', () => {
  it('keeps concise selection unchanged and reads task routes separately', () => {
    expect(resolveReasoningSeedSelection()).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })
    expect(resolveReasoningSeedSelection({ reasoningSeedTargets: [] })).toEqual({ targets: [] })
    const taskTarget = { provider: 'qoder', model: 'GLM-5.4' }
    expect(resolveReasoningSeedSelection({ reasoningSeedTaskFocusTargets: [taskTarget] })).toEqual({
      targets: [...DEFAULT_REASONING_SEED_TARGETS], taskFocusTargets: [taskTarget],
    })
  })

  it('covers only explicitly selected registered routes with a working carriage', () => {
    for (const [provider, model, reasoningEffort] of [
      ['deepseek-account', 'deepseek-flash', 'max'],
      ['qoder', 'MiniMax-M4', undefined],
      ['qoder', 'GLM-5.4', undefined],
    ] as const) {
      expect(shouldSeedRequest(request({ provider, model, reasoningEffort }), undefined, taskFocusSelection(provider, model)), `${provider}/${model}`).toBe(true)
    }
    expect(shouldSeedRequest(request({ provider: 'qoder', model: 'GLM-5.4' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ model: 'deepseek-v4-pro' }), undefined, taskFocusSelection('deepseek-account', 'deepseek-v4-pro'))).toBe(false)
    expect(shouldSeedRequest(request({ provider: 'some-unknown-route', model: 'deepseek-v4.1-flash' }), undefined, taskFocusSelection('some-unknown-route', 'deepseek-v4.1-flash'))).toBe(false)
    expect(shouldSeedRequest(request({ reasoningEffort: 'high' }), undefined, TASK_FOCUS)).toBe(true)
    expect(shouldSeedRequest(request({ reasoningEffort: 'low' }), undefined, TASK_FOCUS)).toBe(true)
    expect(shouldSeedRequest(request({ reasoningEffort: 'off' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ purpose: 'title' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ tools: [] }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request(), () => false, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request(), undefined, { targets: [] })).toBe(false)
    expect(shouldSeedLocalRequest(request({ provider: 'sub2api', model: 'deepseek-v4.1-flash' }), undefined, taskFocusSelection('sub2api', 'deepseek-v4.1-flash'))).toBe(true)
  })

  it('reads task-focus exchanges only for selected routes and registered families', () => {
    expect(buildReasoningSeedMessages('deepseek-account', 'deepseek-flash', 'task-focus')).toEqual([])
    useTestVariant()
    const task = buildReasoningSeedMessages('deepseek-account', 'deepseek-flash', 'task-focus')
    expect(task).toHaveLength(TEST_EXCHANGES.length * 2)
    const taskJson = JSON.stringify(task)
    expect(taskJson).toContain(JSON.stringify(TEST_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(taskJson).not.toContain(JSON.stringify(REASONING_SEED_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-flash', TASK_FOCUS)).toBe('task-focus')
    expect(reasoningSeedVariant('qoder', 'GLM-5.4', taskFocusSelection('qoder', 'GLM-5.4'))).toBe('task-focus')
    expect(reasoningSeedVariant('qoder', 'GLM-5.4', TASK_FOCUS)).toBe('concise')
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-v4-pro', taskFocusSelection('deepseek-account', 'deepseek-v4-pro'))).toBe('concise')
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-flash', { targets: [] })).toBe('concise')
  })

  it('inserts only one stable task-focused seed set and leaves the original conversation untouched', () => {
    useTestVariant()
    const messages = conversation()
    const seeded = insertReasoningSeed(messages, 'deepseek-account', 'deepseek-flash', 'task-focus')
    expect(seeded).not.toBe(messages)
    expect(messages).toHaveLength(2)
    expect(seeded.length).toBe(2 + TEST_EXCHANGES.length * 2 + 1)
    const seededJson = JSON.stringify(seeded)
    expect(seededJson).toContain(JSON.stringify(TEST_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(seededJson).not.toContain(JSON.stringify(REASONING_SEED_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(insertReasoningSeed(seeded, 'deepseek-account', 'deepseek-flash', 'task-focus')).toBe(seeded)
  })

  it('unregisters an extension variant cleanly and rejects reserved ids', () => {
    const dispose = registerReasoningSeedVariant('task-focus', TEST_EXCHANGES)
    expect(buildReasoningSeedMessages('deepseek-account', 'deepseek-flash', 'task-focus')).not.toEqual([])
    dispose()
    dispose()
    expect(buildReasoningSeedMessages('deepseek-account', 'deepseek-flash', 'task-focus')).toEqual([])
    expect(() => registerReasoningSeedVariant('concise', TEST_EXCHANGES)).toThrow('invalid reasoning seed variant')
  })
})
