import type { AcpClient } from './acp-client.ts'

interface Idle {
  client: AcpClient
  key: string
  sessions: number
  timer: ReturnType<typeof setTimeout>
}

/** Connections are never handed to another workspace, executable or account generation. */
export class AcpProcessPool {
  private readonly idle: Idle[] = []
  private readonly limit: number
  private readonly ttl: number
  private readonly maxSessions: number
  private stopped = false

  constructor(limit: number, ttl: number, maxSessions: number) {
    this.limit = limit
    this.ttl = ttl
    this.maxSessions = maxSessions
  }

  take(key: string): Idle | undefined {
    for (;;) {
      const index = this.idle.findIndex(entry => entry.key === key)
      if (index < 0) return undefined
      const entry = this.idle.splice(index, 1)[0]!
      clearTimeout(entry.timer)
      if (entry.client.alive) return entry
      void entry.client.dispose().catch(() => undefined)
    }
  }

  async release(key: string, client: AcpClient, sessions: number): Promise<void> {
    if (this.stopped || this.limit <= 0 || !client.alive || sessions >= this.maxSessions) {
      await client.dispose().catch(() => undefined)
      return
    }
    client.rebind({})
    const timer = setTimeout(() => {
      const index = this.idle.findIndex(entry => entry.timer === timer)
      if (index < 0) return
      this.idle.splice(index, 1)
      void client.dispose().catch(() => undefined)
    }, this.ttl)
    timer.unref?.()
    this.idle.push({ key, client, sessions, timer })
    if (this.idle.length > this.limit) {
      const oldest = this.idle.shift()!
      clearTimeout(oldest.timer)
      await oldest.client.dispose().catch(() => undefined)
    }
  }

  async drain(stop = false): Promise<void> {
    this.stopped ||= stop
    await Promise.all(this.idle.splice(0).map(entry => {
      clearTimeout(entry.timer)
      return entry.client.dispose().catch(() => undefined)
    }))
  }
}
