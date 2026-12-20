import type { IdleWarmupReason, IdleWarmupSuccess } from '../../../shared/kimi-code-idle.ts'
import type { CacheWaitSession, CacheWaitTimer, CacheWaitWorkReader, CacheWaitAgents } from './cache-wait.ts'
import { cacheWaitDecisionMs } from './cache-wait.ts'

export interface IdleWarmupPolicy {
  enabled: boolean
  maxCount: number
  maxMinutes: number
  minTokens: number
  ttlMs?: number
}

export interface IdlePrefix {
  sharedSpeedKey?: boolean
  model: string
  accountId: string
  body: string
  endpoint: string
  cached: number
}

interface Revision {
  abort: AbortController
  prefix?: IdlePrefix
  timer?: unknown
  started: number
  last: number
  count: number
}

interface IdleOptions {
  policy(): IdleWarmupPolicy
  report(id: string, reason: IdleWarmupReason, nextAt?: number): void
  onWarmed(id: string, accountId: string, success: IdleWarmupSuccess): void
  timer: CacheWaitTimer
  now?: () => number
  agents?: CacheWaitAgents
  work?: CacheWaitWorkReader
  send(prefix: IdlePrefix, signal: AbortSignal, valid: () => boolean): Promise<'warmed' | 'account' | 'failed'>
}

// Keep only bounded, in-process wire snapshots. A replaced revision can never send or rearm.
export class KimiIdleWarmup {
  private readonly options: IdleOptions
  private readonly now: () => number
  private readonly revisions = new Map<string, Revision>()
  private disposed = false

  constructor(options: IdleOptions) {
    this.options = options
    this.now = options.now ?? (() => Date.now())
  }

  begin(id: string): ((prefix?: IdlePrefix) => void) | undefined {
    this.cancel(id, 'changed')
    if (this.disposed || !id.trim() || !this.options.policy().enabled) return undefined
    if (this.revisions.size >= 8) this.cancel(this.revisions.keys().next().value!, 'limit')
    const rev: Revision = { abort: new AbortController(), started: this.now(), last: this.now(), count: 0 }
    this.revisions.set(id, rev)
    return prefix => {
      if (this.revisions.get(id) !== rev) return
      if (!prefix) return this.cancel(id, 'failed')
      if (prefix.body.length > 4 * 1024 * 1024) return this.cancel(id, 'limit')
      rev.prefix = prefix
      rev.started = rev.last = this.now()
    }
  }

  cancel(id: string, reason: IdleWarmupReason): void {
    const rev = this.revisions.get(id)
    if (!rev) return
    this.revisions.delete(id)
    if (rev.timer !== undefined) this.options.timer.clear(rev.timer)
    rev.abort.abort()
    this.options.report(id, reason)
  }

  dispose(): void {
    this.disposed = true
    for (const id of this.revisions.keys()) this.cancel(id, 'changed')
  }

  end(session: CacheWaitSession, busy: boolean): void {
    const rev = this.revisions.get(session.id)
    if (!rev?.prefix || rev.timer !== undefined || rev.count !== 0) return
    if (busy || session.header?.parentSession) return this.cancel(session.id, 'work')
    this.schedule(session, rev)
  }

  private check(session: CacheWaitSession, rev: Revision): IdleWarmupReason | undefined {
    const config = session.requestHeader?.()?.config
    const policy = this.options.policy()
    if (!policy.enabled) return 'disabled'
    if (config?.provider !== 'kimi-code' || config.model !== rev.prefix?.model) return 'changed'
    const ttl = policy.ttlMs
    if (!ttl || !Number.isSafeInteger(ttl) || !cacheWaitDecisionMs(ttl)) return 'unsupported'
    if (![policy.maxMinutes, policy.maxCount, policy.minTokens].every(n => Number.isSafeInteger(n) && n > 0)
      || policy.maxMinutes > 240 || policy.maxCount > 6) return 'limit'
    if (!rev.prefix || !Number.isSafeInteger(rev.prefix.cached) || rev.prefix.cached < policy.minTokens) return 'small'
    const now = this.now()
    if (now < rev.last || now - rev.last >= ttl) return 'expired'
    if (rev.count >= policy.maxCount || now - rev.started >= policy.maxMinutes * 60_000) return 'limit'
    return undefined
  }

  private schedule(session: CacheWaitSession, rev: Revision): void {
    const id = session.id
    const reason = this.check(session, rev)
    if (reason) return this.cancel(id, reason)
    const policy = this.options.policy()
    const at = rev.last + cacheWaitDecisionMs(policy.ttlMs!)!
    if (at >= rev.started + policy.maxMinutes * 60_000) return this.cancel(id, 'limit')
    rev.timer = this.options.timer.set(() => {
      void this.fire(session, rev).catch(() => {
        if (this.revisions.get(id) === rev) this.cancel(id, 'failed')
      })
    }, Math.max(0, at - this.now()))
    this.options.report(id, rev.count ? 'warmed' : 'scheduled', at)
  }

  private async fire(session: CacheWaitSession, rev: Revision): Promise<void> {
    const id = session.id
    const valid = () => {
      if (this.revisions.get(id) !== rev) return false
      const reason = this.check(session, rev) ?? (this.options.agents?.get(id)?.status === 'idle' ? undefined : 'work')
      if (reason) this.cancel(id, reason)
      return !reason
    }
    if (!valid()) return
    const work = await this.options.work?.(id)
    if (!valid()) return
    const children = work?.children
    if (!children?.complete || children.active.length || children.unknown.length || work?.jobs?.length !== 0) {
      return this.cancel(id, 'work')
    }
    const prefix = rev.prefix!
    const result = await this.options.send(prefix, rev.abort.signal, valid)
    if (this.revisions.get(id) !== rev) return
    if (result !== 'warmed') return this.cancel(id, result)
    if (!valid()) return
    rev.count++
    rev.last = this.now()
    this.options.onWarmed(id, prefix.accountId, { at: rev.last, count: rev.count })
    if (rev.count >= this.options.policy().maxCount) return this.cancel(id, 'warmed')
    this.schedule(session, rev)
  }
}
