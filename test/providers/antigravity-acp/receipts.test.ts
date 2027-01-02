import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { ReceiptHistory, ToolReceipts } from '../../../src/host/providers/antigravity-acp/receipts.ts'

const response = () => new EventEmitter() as ServerResponse
const outcome = { text: 'completed', isError: false }

describe('ACP result receipts', () => {
  afterEach(() => { vi.useRealTimers() })

  it('keeps waiting across timeout and disconnect, then releases active immediately on completion', async () => {
    vi.useFakeTimers()
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const args = { receipt: 'ticket' }
    const finish = receipts.park(args.receipt)
    const first = receipts.poll(args, response())
    expect(receipts.outstanding).toBe(true)
    await vi.advanceTimersByTimeAsync(75_000)
    expect(await first).toEqual(receipts.pending(args.receipt))
    const lost = response()
    const second = receipts.poll(args, lost)
    lost.emit('close')
    await second
    const current = response()
    const last = receipts.poll(args, current)
    // Concurrent lookups share the same execution instead of rejecting one another.
    const concurrent = receipts.poll(args, response())
    finish(outcome)
    expect(await last).toEqual(outcome)
    // Never completed HTTP finish, yet completed result is retrievable and no longer blocks new actions.
    expect(receipts.outstanding).toBe(false)
    expect(await concurrent).toEqual(outcome)
    expect(await receipts.poll(args, response())).toEqual(outcome)
    expect(history.find('other', args.receipt)).toBeUndefined()
    await vi.advanceTimersByTimeAsync(900_000)
    const expired = await receipts.poll(args, response())
    expect(expired.isError).toBe(true)
    expect(expired.text).toContain('do not repeat the action')
  })

  it('stores bodies only in bounded history and reports oversized or evicted completions without replay', async () => {
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const huge = 'x'.repeat(16 * 1024 * 1024 + 1)
    receipts.park('huge')({ text: huge, isError: false })
    expect(receipts.outstanding).toBe(false)
    const hugePoll = await receipts.poll({ receipt: 'huge' }, response())
    expect(hugePoll.isError).toBe(true)
    expect(hugePoll.text).toContain('do not repeat the action')
    expect(hugePoll.text.length).toBeLessThan(500)

    // Fill more than 64 small results: oldest is evicted from history and cannot leak from active.
    for (let i = 0; i < 70; i++) receipts.park('r' + i)({ text: 'ok-' + i, isError: false })
    expect(receipts.outstanding).toBe(false)
    const evicted = await receipts.poll({ receipt: 'r0' }, response())
    expect(evicted.isError).toBe(true)
    expect(evicted.text).toContain('no longer cached')
    expect(await receipts.poll({ receipt: 'r69' }, response())).toEqual({ text: 'ok-69', isError: false })
  })

  it('does not cache an answer after cancellation and releases waiters', async () => {
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const finish = receipts.park('test')
    const lookup = receipts.poll({ receipt: 'test' }, response())
    receipts.cancel()
    finish(outcome)
    expect((await lookup).isError).toBe(true)
    expect(history.find('one', 'test')).toBeUndefined()
    expect(receipts.outstanding).toBe(false)
  })

  it('formats gateway receipt instructions with dsh_call while preserving direct instructions for non-gateway', async () => {
    vi.useFakeTimers()
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const id = 'acp-6e0bc2bb98c3c5e8'
    const finish = receipts.park(id)
    try {
      const directPending = receipts.pending(id)
      expect(directPending.text).toContain('call dsh_wait_result with the returned receipt')
      expect(directPending.text).not.toContain('call dsh_call')

      const gatewayPending = receipts.pending(id, true)
      expect(gatewayPending.text).toContain('DSH_PENDING receipt=acp-6e0bc2bb98c3c5e8.')
      expect(gatewayPending.text).toContain('call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"acp-6e0bc2bb98c3c5e8"}')
      expect(gatewayPending.text).not.toContain('call dsh_wait_result')

      const gatewayBlocked = receipts.blocked(true)
      expect(gatewayBlocked.isError).toBe(true)
      expect(gatewayBlocked.text).toContain('call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"acp-6e0bc2bb98c3c5e8"}')
      expect(gatewayBlocked.text).not.toContain('call dsh_wait_result')

      const polled = receipts.poll({ receipt: id }, response(), true)
      await vi.advanceTimersByTimeAsync(75_000)
      expect(await polled).toEqual(gatewayPending)
    } finally {
      finish(outcome)
      history.clear()
    }
  })
})
