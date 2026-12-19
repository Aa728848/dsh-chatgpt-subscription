import { expect, it } from 'vitest'
import { ToolActivity } from '../../src/host/providers/antigravity-acp/tool-activity.ts'
import { arb, assertProperty } from './fast-pbt.ts'

it('ACP reports are idempotent, order independent and never surface arguments or identifiers', () => {
  const stream = arb.array(arb.record({
    id: arb.integer({ min: 0, max: 15 }),
    bridge: arb.boolean(), native: arb.boolean(), read: arb.boolean(), denied: arb.boolean(),
  }), { maxLength: 48 })
  assertProperty(stream, events => {
    const forward = new ToolActivity(undefined)
    const reversed = new ToolActivity(undefined)
    for (const e of events) {
      const data = { toolCallId: `secret-${e.id}`, name: e.native ? 'read_file' : '', kind: e.read ? 'read' : '', rawInput: 'private' }
      forward.observe(data, e.bridge, e.denied)
      forward.observe(data, e.bridge, e.denied)
    }
    for (const e of [...events].reverse()) {
      const toolCallId = `secret-${e.id}`
      reversed.observe({ toolCallId }, e.bridge, e.denied)
      if (e.native) reversed.observe({ toolCallId, name: 'read_file' }, false)
      if (e.read) reversed.observe({ toolCallId, kind: 'read' }, false)
    }
    const summary = forward.snapshot()
    expect(summary).toEqual(reversed.snapshot())
    expect(summary.native + summary.unknown).toBeLessThanOrEqual(new Set(events.map(e => e.id)).size)
    expect(Math.max(summary.denied, summary.reads)).toBeLessThanOrEqual(summary.native + summary.unknown)
    expect(JSON.stringify(summary)).not.toMatch(/secret|private|read_file/)
  }, { seed: 0xace221 })
})

it('bounds activity tracking and still accepts updates to already tracked calls', () => {
  const turn = new ToolActivity(undefined)
  for (let i = 0; i < 1024; i++) turn.observe({ toolCallId: String(i), kind: 'read' }, false)
  const initial = turn.snapshot()
  expect(initial.truncated).toBe(true)
  expect(initial.unknown).toBeLessThan(1024)
  turn.observe({ toolCallId: '0' }, true)
  expect(turn.snapshot().unknown).toBe(initial.unknown - 1)
})
