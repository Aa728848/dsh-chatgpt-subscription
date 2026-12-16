import { describe, expect, it } from 'vitest'
import {
  REASONING_SEED_EXCHANGES,
  REASONING_SEED_TASK_FOCUS_EXCHANGES,
  buildReasoningSeedMessages,
  insertReasoningSeed,
  reasoningSeedVariant,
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

const TASK_FOCUS: ReasoningSeedSelection = { targets: [...DEFAULT_REASONING_SEED_TARGETS], taskFocus: true }

describe('task execution reasoning seed', () => {
  it('is an opt-in selection that preserves the existing default', () => {
    expect(resolveReasoningSeedSelection()).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })
    expect(resolveReasoningSeedSelection({ reasoningSeedTaskFocus: true })).toEqual({
      targets: [...DEFAULT_REASONING_SEED_TARGETS], taskFocus: true,
    })
    expect(resolveReasoningSeedSelection({ reasoningSeedTargets: [], reasoningSeedTaskFocus: true }))
      .toEqual({ targets: [], taskFocus: true })
    let live = false
    expect(resolveReasoningSeedSelection({ reasoningSeedTaskFocus: { get: () => live } })).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })
    live = true
    expect(resolveReasoningSeedSelection({ reasoningSeedTaskFocus: { get: () => live } })).toEqual({
      targets: [...DEFAULT_REASONING_SEED_TARGETS], taskFocus: true,
    })
  })

  it('automatically covers only registered model families with a working carriage', () => {
    for (const [provider, model, reasoningEffort] of [
      ['deepseek-account', 'deepseek-flash', 'max'],
      ['qoder', 'MiniMax-M4', undefined],
      ['qoder', 'GLM-5.4', undefined],
    ] as const) {
      expect(shouldSeedRequest(request({ provider, model, reasoningEffort }), undefined, TASK_FOCUS), `${provider}/${model}`).toBe(true)
    }
    expect(shouldSeedRequest(request({ model: 'deepseek-v4-pro' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ provider: 'some-unknown-route', model: 'deepseek-v4.1-flash' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ reasoningEffort: 'high' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ purpose: 'title' }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request({ tools: [] }), undefined, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request(), () => false, TASK_FOCUS)).toBe(false)
    expect(shouldSeedRequest(request(), undefined, { targets: [] })).toBe(false)
    expect(shouldSeedLocalRequest(request({ provider: 'sub2api', model: 'deepseek-v4.1-flash' }), undefined, TASK_FOCUS)).toBe(true)
  })

  it('builds the task-focused exemplars instead of the concise ones and uses them only for supported families', () => {
    const task = buildReasoningSeedMessages('deepseek-account', 'deepseek-flash', 'task-focus')
    expect(task).toHaveLength(REASONING_SEED_TASK_FOCUS_EXCHANGES.length * 2)
    const taskJson = JSON.stringify(task)
    expect(taskJson).toContain(JSON.stringify(REASONING_SEED_TASK_FOCUS_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(taskJson).not.toContain(JSON.stringify(REASONING_SEED_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-flash', TASK_FOCUS)).toBe('task-focus')
    expect(reasoningSeedVariant('qoder', 'GLM-5.4', TASK_FOCUS)).toBe('task-focus')
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-v4-pro', TASK_FOCUS)).toBe('concise')
    expect(reasoningSeedVariant('deepseek-account', 'deepseek-flash', { targets: [] })).toBe('concise')
  })

  it('inserts only one stable task-focused seed set and leaves the original conversation untouched', () => {
    const messages = conversation()
    const seeded = insertReasoningSeed(messages, 'deepseek-account', 'deepseek-flash', 'task-focus')
    expect(seeded).not.toBe(messages)
    expect(messages).toHaveLength(2)
    expect(seeded.length).toBe(2 + REASONING_SEED_TASK_FOCUS_EXCHANGES.length * 2 + 1)
    const seededJson = JSON.stringify(seeded)
    expect(seededJson).toContain(JSON.stringify(REASONING_SEED_TASK_FOCUS_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(seededJson).not.toContain(JSON.stringify(REASONING_SEED_EXCHANGES[0]!.reasoning).slice(1, -1))
    expect(insertReasoningSeed(seeded, 'deepseek-account', 'deepseek-flash', 'task-focus')).toBe(seeded)
  })
})