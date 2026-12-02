import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { dshHomeDir } from '../../common/home.ts'

const MAX_ENTRIES = 500

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function chatGptApiAffinityPath(): string {
  return path.join(dshHomeDir(), 'storages', 'chatgpt-api-affinity.json')
}

/**
 * Session -> account affinity survives a host restart. The file contains only
 * opaque session ids and pool account ids, never credentials.
 */
export class ChatGptApiAffinityStore {
  private readonly entries = new Map<string, string>()
  private loaded: Promise<void> | null = null
  private writeChain: Promise<void> = Promise.resolve()

  constructor(private readonly filePath: string = chatGptApiAffinityPath()) {}

  private ensureLoaded(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const parsed: unknown = JSON.parse(await fs.readFile(this.filePath, 'utf8'))
        if (!isRecord(parsed) || !isRecord(parsed.entries)) return
        for (const [sessionId, accountId] of Object.entries(parsed.entries)) {
          if (typeof accountId === 'string' && accountId !== '') this.entries.set(sessionId, accountId)
        }
      } catch { /* missing or unreadable affinity is not an error */ }
    })()
    return this.loaded
  }

  private key(sessionId: string): string {
    return createHash('sha256').update(sessionId).digest('hex')
  }

  async get(sessionId: string): Promise<string | undefined> {
    await this.ensureLoaded()
    return this.entries.get(this.key(sessionId))
  }

  /** Set and queue a durable write; the caller never waits on the disk. */
  set(sessionId: string, accountId: string): void {
    void this.ensureLoaded().then(() => {
      const key = this.key(sessionId)
      this.entries.delete(key)
      this.entries.set(key, accountId)
      while (this.entries.size > MAX_ENTRIES) {
        const oldest = this.entries.keys().next().value
        if (oldest === undefined) break
        this.entries.delete(oldest)
      }
      this.queueWrite()
    })
  }

  private queueWrite(): void {
    this.writeChain = this.writeChain.then(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true })
      const temporary = this.filePath + '.tmp.' + process.pid + '.' + Date.now()
      try {
        await fs.writeFile(temporary, JSON.stringify({ version: 1, entries: Object.fromEntries(this.entries) }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
        await fs.rename(temporary, this.filePath)
      } finally {
        await fs.unlink(temporary).catch(() => undefined)
      }
    }).catch(() => undefined)
  }

  /** Deterministic seam for tests; production never awaits it. */
  async flush(): Promise<void> {
    await this.ensureLoaded()
    await this.writeChain
  }
}
