import type { ServerResponse } from 'node:http'
import { asRecord } from '../../common/json-utils.ts'
import type { ToolCallOutcome } from './mcp-bridge.ts'

export const WAIT_TOOL = 'dsh_wait_result'
export const WAIT_DESCRIPTION = 'For DSH_PENDING, call dsh_wait_result with the returned receipt. Repeat only the lookup until completion. Do not repeat the original action.'
export const WAIT_GATEWAY_DESCRIPTION = 'For DSH_PENDING, call dsh_call with tool="dsh_wait_result" and arguments={"receipt":"ID"}. Repeat only the lookup until completion. Do not repeat the original action.'
export const WAIT_SCHEMA = {
  type: 'object', properties: { receipt: { type: 'string' } }, required: ['receipt'], additionalProperties: false,
}

const CACHE_TTL_MS = 15 * 60_000
const MAX_ENTRIES = 64
const MAX_BYTES = 16 * 1024 * 1024
const MAX_TOMBSTONES = 256
const POLL_WAIT_MS = 75_000

interface ActiveEntry {
  readonly done: Promise<void>
  readonly finish: () => void
}

interface Cached {
  scope: string
  result: ToolCallOutcome
  timer: NodeJS.Timeout
  bytes: number
}

const failure = (text: string): ToolCallOutcome => ({ text, isError: true })

function resultBytes(result: ToolCallOutcome): number {
  let total = Buffer.byteLength(result.text, 'utf8')
  for (const image of result.images ?? []) {
    total += Buffer.byteLength(image.mediaType, 'utf8') + Buffer.byteLength(image.data, 'base64')
  }
  return total
}

/** Bounded, expiring store for completed outcomes plus tiny tombstones for results that left the cache. */
export class ReceiptHistory {
  private readonly entries = new Map<string, Cached>()
  private readonly tombstones = new Map<string, number>()
  private bytes = 0
  private readonly now: () => number

  constructor(now: () => number = () => Date.now()) {
    this.now = now
  }

  private remove(id: string): void {
    const row = this.entries.get(id)
    if (!row) return
    clearTimeout(row.timer)
    this.bytes = Math.max(0, this.bytes - row.bytes)
    this.entries.delete(id)
  }

  private markTombstone(id: string): void {
    this.tombstones.delete(id)
    this.tombstones.set(id, this.now() + CACHE_TTL_MS)
    while (this.tombstones.size > MAX_TOMBSTONES) {
      const oldest = this.tombstones.keys().next().value
      if (oldest === undefined) break
      this.tombstones.delete(oldest)
    }
  }

  clear(): void {
    for (const id of [...this.entries.keys()]) this.remove(id)
    this.tombstones.clear()
  }

  /** A result left history without being delivered; never let a later lookup execute the tool again. */
  markUnavailable(id: string): void {
    this.markTombstone(id)
  }

  remember(scope: string, id: string, result: ToolCallOutcome): void {
    this.remove(id)
    const bytes = resultBytes(result)
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > MAX_BYTES) {
      this.markTombstone(id)
      return
    }
    while (this.entries.size >= MAX_ENTRIES || this.bytes + bytes > MAX_BYTES) {
      const oldest = this.entries.keys().next().value
      if (oldest === undefined) break
      this.remove(oldest)
      this.markTombstone(oldest)
    }
    const timer = setTimeout(() => {
      const current = this.entries.get(id)
      if (!current || current.timer !== timer) return
      this.remove(id)
      this.markTombstone(id)
    }, CACHE_TTL_MS)
    timer.unref()
    this.entries.set(id, { scope, result, bytes, timer })
    this.bytes += bytes
    this.tombstones.delete(id)
  }

  find(scope: string, id: string): ToolCallOutcome | undefined {
    const row = this.entries.get(id)
    return row?.scope === scope ? row.result : undefined
  }

  lookup(scope: string, id: string): ToolCallOutcome {
    const found = this.find(scope, id)
    if (found !== undefined) return found
    const expiresAt = this.tombstones.get(id)
    if (expiresAt !== undefined && this.now() < expiresAt) {
      return failure('Tool execution already completed, but its receipt result is no longer cached (expired, evicted, or over the cache budget). Inspect the original result; do not repeat the action.')
    }
    return failure('Unknown, cancelled, or expired receipt. Inspect the original action before continuing; do not repeat it.')
  }
}

/** A pending response releases the HTTP request, never the underlying tool execution. */
export class ToolReceipts {
  /** Only still-running executions live here; completed bodies belong solely to ReceiptHistory. */
  private readonly active = new Map<string, ActiveEntry>()
  private readonly scope: string
  private readonly history: ReceiptHistory

  constructor(scope: string, history: ReceiptHistory) {
    this.scope = scope
    this.history = history
  }

  get outstanding(): boolean { return this.active.size > 0 }

  cancel(): void {
    const entries = [...this.active.values()]
    this.active.clear()
    for (const entry of entries) {
      try { entry.finish() } catch { /* continue waking remaining waiters */ }
    }
  }

  pending(id: string, gateway = false): ToolCallOutcome {
    const instruction = gateway
      ? `For DSH_PENDING, call dsh_call with tool="${WAIT_TOOL}" and arguments={"receipt":${JSON.stringify(id)}}. Repeat only the lookup until completion. Do not repeat the original action.`
      : WAIT_DESCRIPTION
    return { text: 'DSH_PENDING receipt=' + id + '. ' + instruction, isError: false }
  }

  blocked(gateway = false): ToolCallOutcome {
    return failure('No new action started. ' + this.pending(this.active.keys().next().value!, gateway).text)
  }

  park(id: string): (result: ToolCallOutcome) => void {
    const gate = Promise.withResolvers<void>()
    const entry: ActiveEntry = { done: gate.promise, finish: gate.resolve }
    this.active.set(id, entry)
    return (result) => {
      if (this.active.get(id) !== entry) return
      this.active.delete(id)
      this.history.remember(this.scope, id, result)
      entry.finish()
    }
  }

  async poll(args: unknown, response: ServerResponse, gateway = false): Promise<ToolCallOutcome> {
    const input = asRecord(args)
    const id = input?.receipt
    const invalid = failure('Unknown or expired receipt. Inspect the original action before continuing; do not repeat it.')
    if (!input || Object.keys(input).length !== 1 || typeof id !== 'string' || id.length === 0) return invalid
    const entry = this.active.get(id)
    if (entry !== undefined && !response.destroyed && !response.closed) {
      await new Promise<void>((resolve) => {
        let settled = false
        const finish = () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          response.off('close', finish)
          resolve()
        }
        const timer = setTimeout(finish, POLL_WAIT_MS)
        timer.unref()
        response.once('close', finish)
        void entry.done.then(finish)
        if (response.destroyed || response.closed) finish()
      })
    }
    if (entry !== undefined && this.active.get(id) === entry) return this.pending(id, gateway)
    return this.history.lookup(this.scope, id)
  }
}
