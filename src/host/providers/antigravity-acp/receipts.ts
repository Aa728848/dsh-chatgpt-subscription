import type { ServerResponse } from 'node:http'
import { asRecord } from '../../common/json-utils.ts'
import type { ToolCallOutcome } from './mcp-bridge.ts'

export const WAIT_TOOL = 'dsh_wait_result'
export const WAIT_DESCRIPTION = 'For DSH_PENDING, call dsh_wait_result with the returned receipt. Repeat only the lookup until completion. Do not repeat the original action.'
export const WAIT_SCHEMA = {
  type: 'object', properties: { receipt: { type: 'string' } }, required: ['receipt'], additionalProperties: false,
}

interface Entry {
  outcome?: ToolCallOutcome
  wake?: (() => void) | undefined
}

interface Cached {
  scope: string
  result: ToolCallOutcome
  timer: NodeJS.Timeout
  bytes: number
}

/** Only the original adapter, session, tool catalogue, route and login generation can recover a lost delivery. */
export class ReceiptHistory {
  private readonly entries = new Map<string, Cached>()
  private bytes = 0

  private remove(id: string) {
    const row = this.entries.get(id)
    if (!row) return
    clearTimeout(row.timer)
    this.bytes -= row.bytes
    this.entries.delete(id)
  }

  clear() {
    for (const id of this.entries.keys()) this.remove(id)
  }

  remember(scope: string, id: string, result: ToolCallOutcome) {
    const bytes = Buffer.byteLength(result.text) + (result.images ?? []).reduce((n, image) => n + image.data.length, 0)
    const budget = 16 * 1024 * 1024
    if (bytes > budget) return
    this.remove(id)
    while (this.entries.size >= 64 || this.bytes + bytes > budget) this.remove(this.entries.keys().next().value!)
    const timer = setTimeout(() => this.remove(id), 15 * 60_000)
    timer.unref()
    this.entries.set(id, { scope, result, bytes, timer })
    this.bytes += bytes
  }

  find(scope: string, id: string) {
    const row = this.entries.get(id)
    return row?.scope === scope ? row.result : undefined
  }
}

const failure = (text: string): ToolCallOutcome => ({ text, isError: true })

/** A pending response releases the HTTP request, never the underlying tool execution. */
export class ToolReceipts {
  private readonly active = new Map<string, Entry>()
  private readonly scope: string
  private readonly history: ReceiptHistory

  constructor(scope: string, history: ReceiptHistory) {
    this.scope = scope
    this.history = history
  }

  get outstanding() { return this.active.size > 0 }

  cancel() {
    for (const entry of this.active.values()) entry.wake?.()
    this.active.clear()
  }

  pending(id: string): ToolCallOutcome {
    return { text: 'DSH_PENDING receipt=' + id + '. ' + WAIT_DESCRIPTION, isError: false }
  }

  blocked(): ToolCallOutcome {
    return failure('No new action started. ' + this.pending(this.active.keys().next().value!).text)
  }

  park(id: string): (result: ToolCallOutcome) => void {
    const row: Entry = {}
    this.active.set(id, row)
    return result => {
      if (this.active.get(id) !== row) return
      row.outcome = result
      this.history.remember(this.scope, id, result)
      row.wake?.()
    }
  }

  async poll(args: unknown, response: ServerResponse): Promise<ToolCallOutcome> {
    const input = asRecord(args)
    const id = input?.receipt
    const invalid = failure('Unknown or expired receipt. Inspect the original action before continuing.')
    if (!input || Object.keys(input).length !== 1 || typeof id !== 'string') return invalid
    const row = this.active.get(id)
    if (!row) return this.history.find(this.scope, id) ?? invalid
    if (row.wake) return failure('A lookup for this receipt is already pending.')
    if (!row.outcome) await new Promise<void>(resolve => {
      function finish() {
        clearTimeout(timer)
        response.off('close', finish)
        row!.wake = undefined
        resolve()
      }
      const timer = setTimeout(finish, 75_000)
      timer.unref()
      row.wake = finish
      response.once('close', finish)
      if (response.destroyed || response.closed) finish()
    })
    if (this.active.get(id) !== row) return invalid
    if (!row.outcome) return this.pending(id)
    response.once('finish', () => {
      if (this.active.get(id) === row) this.active.delete(id)
    })
    return row.outcome
  }
}
