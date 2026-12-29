import { afterEach, expect, it, vi } from 'vitest'
import { createTrialToolMeter, installModelExperiment, modelExperimentTarget } from '../../src/host/runtime/model-experiment.ts'

afterEach(() => { vi.unstubAllEnvs() })

it('does not install any service in ordinary sessions or infer profiles from a vendor prefix', () => {
  vi.stubEnv('DSH_SUBSCRIPTION_EXPERIMENT', undefined)
  const provide = vi.fn()
  expect(installModelExperiment({ provide } as never, import.meta.url, settings)).toBeUndefined()
  expect(provide).not.toHaveBeenCalled()
  expect(modelExperimentTarget('kimi-code', 'k3.2-flash')).toBe('kimi-k32-flash')
  expect(modelExperimentTarget('other', 'k3.2-flash')).toBeUndefined()
  expect(modelExperimentTarget('deepseek-official', 'deepseek-flash')).toBe('deepseek-v41-flash')
  expect(modelExperimentTarget('test', 'auto')).toBeUndefined()
})

const settings = { mode: 'adaptive' as const, anchor: 'auto', runaway: true, openCache: true, flashCache: true }

it.each(['baseline', 'optimized'])('records actual profile and scaffolding eligibility for %s', arm => {
  vi.stubEnv('DSH_SUBSCRIPTION_EXPERIMENT', arm)
  const provide = vi.fn()
  expect(installModelExperiment({ provide } as never, import.meta.url, settings)).toBe(arm)
  const service = provide.mock.calls[0]![1]
  expect(service.snapshot('kimi-code', 'k3.2-flash', 'standard')).toMatchObject({
    ...settings, arm, advisorEnabled: false, execution: arm === 'optimized', recoveryEligible: arm === 'optimized',
    build: expect.stringMatching(/^[a-f0-9]{64}$/), family: 'kimi-k32-flash',
  })
  expect(service.snapshot('kimi-code', 'k3.2-flash', 'direct').recoveryEligible).toBe(false)
  expect(service.snapshot('test', 'glm-5.3', 'standard').recoveryEligible).toBe(false)
  expect(() => service.snapshot('other', 'auto', 'standard')).toThrow()
})

it('counts actual children and explicit exit status, not wrapper success or text', () => {
  let time = 0
  const meter = createTrialToolMeter(() => time)
  const read = { name: 'read', parent: {}, arguments: { file_path: 'a.ts' } }
  const check = { name: 'win_bash', parent: {}, arguments: { command: 'npm test' } }
  meter.observe({ name: 'code_run' }, {})
  meter.observe(read, {}); meter.observe(read, {})
  time = 50
  meter.observe({ name: 'edit' }, { isError: true })
  meter.observe({ name: 'apply_patch' }, {})
  meter.observe(read, {})
  for (const value of [{ exitCode: 1 }, { exitCode: 1, timedOut: true }, { exitCode: 0 }]) meter.observe(check, { value })
  expect(meter.totals()).toMatchObject({ rootCalls: 3, childCalls: 6, toolErrors: 1, reads: 3, repeatedReads: 1,
    edits: 1, firstEditMs: 50, checks: 2, checkFailures: 1, recoveredChecks: 1 })
})

it('separates first exit, repeated diagnostic and repair from capped or incomplete messages', () => {
  const meter = createTrialToolMeter()
  const check = { name: 'win_bash', arguments: { command: 'npm test' } }
  for (const stderr of ['first', 'changed', 'changed', '']) {
    meter.observe(check, { value: { exitCode: stderr ? 1 : 0, stderr } })
  }
  const message = (finish: string, text = '') => meter.observeMessage({
    message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text }] },
    stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: finish } } }],
  })
  message('max-tokens')
  message('max-tokens', 'partial')
  message('stop')
  message('stop', '```ts\n// truncated due to token limit')
  message('stop', 'success')
  expect(meter.totals()).toMatchObject({ firstCheckPassed: false, repeatedFailures: 1, recoveredChecks: 1,
    outputLimits: 2, emptyLimits: 1, emptyStops: 1, truncatedClaims: 1 })
  expect(JSON.stringify(meter.totals())).not.toMatch(/private|npm test|changed/)
})
