import { describe, expect, it } from 'vitest'
import {
  COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT,
  belowThreshold,
  resolveCompactThreshold,
  resolveRollingCompaction,
  taskCompleteSkipReason,
  armedTaskDecision,
} from '../../src/host/runtime/compaction-gate.ts'

const MINUTE = 60_000

it('leaves normal compaction available while the rolling option changes live', () => {
  let enabled = false
  const config = { rollingCompaction: { get: () => enabled } }
  expect(resolveRollingCompaction()).toBe(true)
  expect(resolveRollingCompaction(config)).toBe(false)
  enabled = true
  expect(resolveRollingCompaction(config)).toBe(true)
})

describe('resolveCompactThreshold', () => {
  it('reads a live volatile field and falls back to "no limit"', () => {
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 250_000 })).toBe(250_000)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => 1_000_000 } })).toBe(1_000_000)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => undefined } })).toBe(COMPACT_AFTER_TASKS_THRESHOLD_DEFAULT)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: { get: () => { throw new Error('gone') } } })).toBe(0)
    // A non-positive or fractional value is "no limit", never a zero gate.
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 0 })).toBe(0)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: -5 })).toBe(0)
    expect(resolveCompactThreshold({ compactAfterTasksThreshold: 1024.7 })).toBe(1024)
    expect(resolveCompactThreshold(undefined)).toBe(0)
  })
})

describe('taskCompleteSkipReason', () => {
  const facts = {
    enabled: true,
    threshold: 0,
    pendingWork: false,
    contextTokens: 90_000,
    writtenTtlMs: MINUTE * 60,
    keepaliveTtlMs: MINUTE * 60,
  } as const

  it('compacts when the switch is on and nothing holds it back', () => {
    expect(taskCompleteSkipReason(facts)).toBeUndefined()
  })

  it('never fires while delegated work still runs, because the keepalive still applies', () => {
    expect(taskCompleteSkipReason({ ...facts, pendingWork: true })).toBe('keepalive-pending')
  })

  it('stays inert when the line is switched off, and that check comes before the rest', () => {
    expect(taskCompleteSkipReason({ ...facts, enabled: false, pendingWork: true })).toBe('off')
  })

  it('stays inert on a cache tier the wait-time keepalive never runs on', () => {
    expect(taskCompleteSkipReason({ ...facts, writtenTtlMs: MINUTE * 5 })).toBe('other-tier')
    // A line without a keepalive tier (Kimi) has no tier gate at all.
    expect(taskCompleteSkipReason({ ...facts, keepaliveTtlMs: undefined })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, writtenTtlMs: undefined })).toBeUndefined()
  })

  it('skips a context under the threshold, and treats an unmeasured one as big enough', () => {
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000 })).toBe('below-threshold')
    expect(taskCompleteSkipReason({ ...facts, threshold: 90_000 })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000, contextTokens: undefined })).toBeUndefined()
    expect(taskCompleteSkipReason({ ...facts, threshold: 100_000, contextTokens: 0 })).toBe('below-threshold')
  })
})

describe('belowThreshold', () => {
  it('0 means no limit', () => {
    expect(belowThreshold(0, 0)).toBe(false)
    expect(belowThreshold(0, undefined)).toBe(false)
    expect(belowThreshold(1, 0)).toBe(true)
  })
})

describe('armedTaskDecision', () => {
  it('leaves the one-shot behavior alone when the line switch is off or absent', () => {
    expect(armedTaskDecision(undefined)).toBe('normal')
    expect(armedTaskDecision({ enabled: false, pendingWork: true, eligible: false })).toBe('normal')
  })

  it('holds while tasks run, then compacts only when the context is eligible', () => {
    expect(armedTaskDecision({ enabled: true, pendingWork: true, eligible: true })).toBe('hold')
    expect(armedTaskDecision({ enabled: true, pendingWork: true, eligible: false })).toBe('hold')
    expect(armedTaskDecision({ enabled: true, pendingWork: false, eligible: true })).toBe('compact')
    expect(armedTaskDecision({ enabled: true, pendingWork: false, eligible: false })).toBe('skip')
  })
})
