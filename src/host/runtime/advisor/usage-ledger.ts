import { randomUUID } from 'node:crypto'
import fs from 'node:fs/promises'
import { serializePathOperation, writeAtomicPrivateFile } from '../../infra/storage/platform-token-store.ts'
import type { AdvisorUsage } from '../../../shared/advisor-contracts.ts'

export interface AdvisorUsageLedgerEntry {
  id: string
  /** Lineage root whose conversation budget receives this charge. */
  sessionId: string
  usage: AdvisorUsage
  createdAt: number
}

const MAX_ENTRIES = 10_000
const activeEntries = new Set<string>()

function numberOf(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function usageOf(value: unknown): AdvisorUsage | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const input = value as Record<string, unknown>
  const inputTokens = numberOf(input['inputTokens'])
  const outputTokens = numberOf(input['outputTokens'])
  const cacheReadTokens = numberOf(input['cacheReadTokens'])
  const cacheWriteTokens = numberOf(input['cacheWriteTokens'])
  const calls = numberOf(input['calls'])
  if (inputTokens === undefined || outputTokens === undefined || cacheReadTokens === undefined
    || cacheWriteTokens === undefined || calls === undefined) return undefined
  return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, calls }
}

function entryOf(value: unknown): AdvisorUsageLedgerEntry | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const input = value as Record<string, unknown>
  const id = input['id']
  const sessionId = input['sessionId']
  const usage = usageOf(input['usage'])
  const createdAt = numberOf(input['createdAt'])
  if (typeof id !== 'string' || id === '' || typeof sessionId !== 'string' || sessionId === ''
    || usage === undefined || createdAt === undefined) return undefined
  return { id, sessionId, usage, createdAt }
}

function missing(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT'
}

/**
 * Durable in-flight spend ledger. A consultation is recorded before the model call and
 * removed only after its charge is durable, so a reload cannot reopen a stale budget.
 */
export class AdvisorUsageLedger {
  private readonly filePath: string

  constructor(filePath: string) {
    this.filePath = filePath
  }

  entries(): Promise<AdvisorUsageLedgerEntry[]> {
    return serializePathOperation(this.filePath, () => this.read())
  }

  /** Serialize replay, budget check, and reservation across service instances in this process. */
  runExclusive<T>(operation: () => Promise<T>): Promise<T> {
    return serializePathOperation(`${this.filePath}.gate`, operation)
  }

  isActive(id: string): boolean {
    return activeEntries.has(id)
  }

  /** The owning consultation ended; a remaining entry is now replayable debt. */
  release(id: string): void {
    activeEntries.delete(id)
  }

  begin(sessionId: string, usage: AdvisorUsage): Promise<string> {
    return serializePathOperation(this.filePath, async () => {
      const entries = await this.read()
      const entry: AdvisorUsageLedgerEntry = { id: randomUUID(), sessionId, usage, createdAt: Date.now() }
      await this.write([...entries, entry])
      activeEntries.add(entry.id)
      return entry.id
    })
  }

  replace(id: string, usage: AdvisorUsage): Promise<void> {
    return serializePathOperation(this.filePath, async () => {
      const entries = await this.read()
      const index = entries.findIndex((entry) => entry.id === id)
      if (index < 0) throw new Error('Advisor usage ledger entry is missing')
      const next = [...entries]
      next[index] = { ...entries[index]!, usage }
      await this.write(next)
    })
  }

  remove(id: string): Promise<void> {
    return serializePathOperation(this.filePath, async () => {
      const entries = await this.read()
      const next = entries.filter((entry) => entry.id !== id)
      activeEntries.delete(id)
      if (next.length !== entries.length) await this.write(next)
    })
  }

  private async read(): Promise<AdvisorUsageLedgerEntry[]> {
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
    } catch (error) {
      if (missing(error)) return []
      throw error
    }
    if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { entries?: unknown }).entries)) {
      throw new Error('Advisor usage ledger is invalid')
    }
    const values = (parsed as { entries: unknown[] }).entries
    if (values.length > MAX_ENTRIES) throw new Error('Advisor usage ledger is invalid')
    const entries: AdvisorUsageLedgerEntry[] = []
    const ids = new Set<string>()
    for (const value of values) {
      const entry = entryOf(value)
      if (entry === undefined || ids.has(entry.id)) throw new Error('Advisor usage ledger is invalid')
      ids.add(entry.id)
      entries.push(entry)
    }
    return entries
  }

  private write(entries: readonly AdvisorUsageLedgerEntry[]): Promise<void> {
    return writeAtomicPrivateFile(this.filePath, `${JSON.stringify({ entries }, null, 2)}\n`)
  }
}
