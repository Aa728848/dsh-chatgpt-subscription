import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ServerResponse } from 'node:http'
import { EventEmitter } from 'node:events'
import { ReceiptHistory, ToolReceipts } from '../../../src/host/providers/antigravity-acp/receipts.ts'

const response = () => new EventEmitter() as ServerResponse
const outcome = { text: 'completed', isError: false }

describe('ACP result receipts', () => {
  afterEach(() => { vi.useRealTimers() })

  it('keeps waiting on the same execution across timeout and disconnect, and scopes replay', async () => {
    vi.useFakeTimers()
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const args = { receipt: 'ticket' }
    const finish = receipts.park(args.receipt)
    const first = receipts.poll(args, response())
    expect((await receipts.poll(args, response())).isError).toBe(true)
    await vi.advanceTimersByTimeAsync(75_000)
    expect(await first).toEqual(receipts.pending(args.receipt))
    const lost = response()
    const second = receipts.poll(args, lost)
    lost.emit('close')
    await second
    const current = response()
    const last = receipts.poll(args, current)
    finish(outcome)
    expect(await last).toEqual(outcome)
    expect(receipts.outstanding).toBe(true)
    current.emit('finish')
    expect(receipts.outstanding).toBe(false)
    expect(history.find('other', args.receipt)).toBeUndefined()
    expect(await receipts.poll(args, response())).toEqual(outcome)
    await vi.advanceTimersByTimeAsync(900_000)
    expect((await receipts.poll(args, response())).isError).toBe(true)
  })

  it('does not cache an answer after cancellation', async () => {
    const history = new ReceiptHistory()
    const receipts = new ToolReceipts('one', history)
    const finish = receipts.park('test')
    const lookup = receipts.poll({ receipt: 'test' }, response())
    receipts.cancel()
    finish(outcome)
    expect((await lookup).isError).toBe(true)
    expect(history.find('one', 'test')).toBeUndefined()
  })
})
