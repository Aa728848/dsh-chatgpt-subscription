/**
 * A short, durable cooldown after an upstream account/rate refusal.
 *
 * The point is not to retry sooner or smarter; it is to stop a user (or an
 * automated client) from putting the same account in front of the same wall
 * repeatedly. The marker is local, opaque, and contains no credentials.
 *
 * @module dsh-chatgpt-subscription/host/antigravity-acp/cooldown
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'

/** How long an upstream refusal suppresses new prompts. */
export const UPSTREAM_COOLDOWN_MS = 60_000

/** The adapter's view of the cooldown. */
export interface AcpUpstreamCooldownStore {
  /** Milliseconds left before a new prompt may be attempted. */
  remaining(): Promise<number>
  /** Start a fresh cooldown. */
  block(): Promise<void>
}

/** Where the cooldown marker lives. */
export function antigravityAcpCooldownPath(): string {
  return path.join(dshHomeDir(), 'storages', 'antigravity-acp-upstream-cooldown.json')
}

/** File-backed cooldown shared by host restarts. */
export class AntigravityAcpUpstreamCooldownStore implements AcpUpstreamCooldownStore {
  private blockedUntil: number | undefined
  private loading: Promise<number | undefined> | null = null
  private writes: Promise<void> = Promise.resolve()

  constructor(
    private readonly filePath = antigravityAcpCooldownPath(),
    private readonly now: () => number = Date.now,
  ) {}

  async remaining(): Promise<number> {
    const until = await this.read()
    return until === undefined ? 0 : Math.max(0, until - this.now())
  }

  async block(): Promise<void> {
    const until = this.now() + UPSTREAM_COOLDOWN_MS
    this.blockedUntil = until
    await this.enqueue(async () => {
      await fs.mkdir(path.dirname(this.filePath), { recursive: true })
      const temp = `${this.filePath}.tmp.${process.pid}.${this.now()}`
      await fs.writeFile(temp, JSON.stringify({ version: 1, blockedUntil: until }), 'utf8')
      await fs.rename(temp, this.filePath)
    })
  }

  private async read(): Promise<number | undefined> {
    if (this.blockedUntil !== undefined) return this.blockedUntil
    if (this.loading !== null) return this.loading
    this.loading = this.load().finally(() => {
      this.loading = null
    })
    return this.loading
  }

  private async load(): Promise<number | undefined> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
      const value = (parsed as Record<string, unknown>).blockedUntil
      if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
      this.blockedUntil = value
      return value
    } catch {
      return undefined
    }
  }

  private async enqueue(work: () => Promise<void>): Promise<void> {
    const next = this.writes.then(work, work)
    this.writes = next.catch(() => undefined)
    return next
  }
}
