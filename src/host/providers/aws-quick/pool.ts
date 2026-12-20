import type { AwsQuickAccountStatusDto, AwsQuickQuotaDto } from '../../../shared/aws-quick-contracts.ts'
import type { AwsQuickAccountStore, AwsQuickExternalAccount } from './accounts.ts'
import { AwsQuickOutpost, type QuickQuotaBucket, type QuickQuotaSnapshot } from './outpost.ts'
import type { AwsQuickSettingsStore } from './settings.ts'

export interface QuickPoolLane { id: string; name: string; outpost: AwsQuickOutpost; kind: 'desktop' | 'external' }
interface LaneState { failures: number; cooldownUntil: number; active: number; lastError?: string; lastCheckedAt?: number; authenticated?: boolean; accountName?: string; quota?: QuickQuotaSnapshot; quotaCheckedAt?: number }
const DESKTOP = 'desktop'
const MAX_QUOTA_COOLDOWN_MS = 35 * 86_400_000
function quotaUntil(quota: QuickQuotaSnapshot, now: number): number {
  let until = 0
  for (const bucket of [quota.session, quota.monthly]) {
    if (!bucket || bucket.used < bucket.limit) continue
    const reset = bucket.resetsAt === undefined ? 0 : (bucket.resetsAt < 1_000_000_000_000 ? bucket.resetsAt * 1000 : bucket.resetsAt)
    const fallback = bucket.resumeInMinutes ? now + bucket.resumeInMinutes * 60_000 : now + 60_000
    const candidate = reset > now ? reset : fallback
    until = Math.max(until, candidate)
  }
  return until > now ? Math.min(until, now + MAX_QUOTA_COOLDOWN_MS) : 0
}
function percent(bucket: QuickQuotaBucket): number { return Math.round(Math.max(0, Math.min(100, 100 * (1 - bucket.used / bucket.limit))) * 10) / 10 }
function quotaView(quota: QuickQuotaSnapshot): AwsQuickQuotaDto {
  const view = (bucket: QuickQuotaBucket | undefined) => bucket ? { ...bucket, remainingPercent: percent(bucket) } : undefined
  const session = view(quota.session), monthly = view(quota.monthly)
  return { ...(session ? { session } : {}), ...(monthly ? { monthly } : {}) }
}

/** Round-robin lanes with quota-aware cooldown, active probes and per-lane turn limits. */
export class AwsQuickPool {
  private readonly external = new Map<string, { account: AwsQuickExternalAccount; outpost: AwsQuickOutpost }>()
  private readonly state = new Map<string, LaneState>()
  private readonly quotaChecks = new Map<string, Promise<void>>()
  private cursor = 0
  constructor(private readonly settings: AwsQuickSettingsStore, private readonly primary: AwsQuickOutpost, private readonly accounts: AwsQuickAccountStore, private readonly options: { cooldownMs?: number; now?: () => number; quotaTtlMs?: number; quotaAware?: boolean; onLaneRemoved?: (outpost: AwsQuickOutpost) => Promise<void> } = {}) {}
  private now(): number { return (this.options.now ?? Date.now)() }
  private laneState(id: string): LaneState { let state = this.state.get(id); if (!state) { state = { failures: 0, cooldownUntil: 0, active: 0 }; this.state.set(id, state) } return state }
  private async maxTurns(): Promise<number> { try { return (await this.settings.read()).maxConcurrentTurns ?? 4 } catch { return 4 } }
  async refresh(): Promise<void> {
    const accounts = await this.accounts.read()
    for (const [id, lane] of this.external) {
      const next = accounts.find((account) => account.id === id)
      if (!next || next.outpostUrl !== lane.account.outpostUrl || next.outpostToken !== lane.account.outpostToken) {
        this.external.delete(id); this.state.delete(id); this.quotaChecks.delete(id); await this.options.onLaneRemoved?.(lane.outpost); await lane.outpost.dispose()
        if (next) this.external.set(id, { account: next, outpost: new AwsQuickOutpost(this.settings, { outpostUrl: next.outpostUrl, outpostToken: next.outpostToken }) })
      } else lane.account = next
    }
    for (const account of accounts) if (!this.external.has(account.id)) this.external.set(account.id, { account, outpost: new AwsQuickOutpost(this.settings, { outpostUrl: account.outpostUrl, outpostToken: account.outpostToken }) })
  }
  async lanes(): Promise<QuickPoolLane[]> {
    await this.refresh()
    return [{ id: DESKTOP, name: 'Quick Desktop', outpost: this.primary, kind: 'desktop' }, ...[...this.external.values()].map(({ account, outpost }) => ({ id: account.id, name: account.name, outpost, kind: 'external' as const }))]
  }
  async get(id: string): Promise<QuickPoolLane | undefined> { return (await this.lanes()).find((lane) => lane.id === id) }
  /** Refresh one lane's real usage report with a short cache; failures never invent a quota value. */
  private async refreshQuota(lane: QuickPoolLane, force = false): Promise<void> {
    const read = (lane.outpost as { profileUsage?: () => Promise<QuickQuotaSnapshot> }).profileUsage
    if (typeof read !== 'function') return
    const current = this.laneState(lane.id); const now = this.now()
    if (!force && current.quotaCheckedAt !== undefined && now - current.quotaCheckedAt < (this.options.quotaTtlMs ?? 60_000)) return
    const existing = this.quotaChecks.get(lane.id); if (existing) return existing
    const check = (async () => {
      try {
        const quota = await read.call(lane.outpost)
        const latest = this.laneState(lane.id); const until = quotaUntil(quota, this.now())
        this.state.set(lane.id, { ...latest, quota, quotaCheckedAt: this.now(), ...(until > this.now() ? { cooldownUntil: Math.max(latest.cooldownUntil, until), lastError: 'Quick usage allowance exhausted; waiting for the quota reset.' } : {}) })
      } catch (error) {
        // A usage endpoint outage must not park an otherwise healthy lane; normal turn failures drive its cooldown.
        const latest = this.laneState(lane.id); this.state.set(lane.id, { ...latest, quotaCheckedAt: this.now() })
      }
    })().finally(() => { this.quotaChecks.delete(lane.id) })
    this.quotaChecks.set(lane.id, check); return check
  }
  /** Reserve the next healthy lane below its turn limit; undefined means fail fast rather than queue. */
  async acquire(allowExternal: boolean): Promise<QuickPoolLane | undefined> {
    const lanes = (await this.lanes()).filter((lane) => allowExternal || lane.kind === 'desktop')
    if (this.options.quotaAware !== false) await Promise.all(lanes.map((lane) => this.refreshQuota(lane)))
    const now = this.now(); const max = await this.maxTurns()
    const eligible = lanes.filter((lane) => this.laneState(lane.id).cooldownUntil <= now && this.laneState(lane.id).active < max)
    if (eligible.length === 0) return undefined
    const lane = eligible[this.cursor % eligible.length]!; this.cursor = (this.cursor + 1) % 1_000_000; this.laneState(lane.id).active += 1; return lane
  }
  /** Reserve a specific lane, used when continuing a live tool call or dormant thread. */
  async reserve(id: string): Promise<QuickPoolLane | undefined> {
    const lane = await this.get(id); if (!lane) return undefined; const state = this.laneState(id); const max = await this.maxTurns()
    if (state.active >= max || state.cooldownUntil > this.now()) return undefined; state.active += 1; return lane
  }
  release(id: string): void { const state = this.laneState(id); state.active = Math.max(0, state.active - 1) }
  reportSuccess(id: string): void { const state = this.laneState(id); state.failures = 0; state.cooldownUntil = 0; state.quotaCheckedAt = 0; delete state.lastError }
  reportFailure(id: string, error: unknown): void {
    const value = error as { status?: unknown; code?: unknown; cause?: { status?: unknown; code?: unknown } }
    const status = typeof value.status === 'number' ? value.status : typeof value.cause?.status === 'number' ? value.cause.status : 0
    const rateLimited = status === 429 || value.code === 'RATE_LIMIT' || value.cause?.code === 'RATE_LIMIT'
    if (!(status === 401 || status === 403 || rateLimited || status >= 500 || value.code === 'SERVER')) return
    const current = this.laneState(id); const failures = current.failures + 1; const base = this.options.cooldownMs ?? 60_000
    const cooldown = Math.min(base * 2 ** Math.min(failures - 1, 4), 15 * 60_000)
    this.state.set(id, { ...current, failures, cooldownUntil: this.now() + cooldown, lastError: error instanceof Error ? error.message.slice(0, 240) : 'Quick lane failed.' })
  }
  /** Active session probe: validates auth and identity and reads real usage without sending a model turn. */
  async probe(): Promise<void> {
    for (const lane of await this.lanes()) {
      const current = this.laneState(lane.id)
      try { const auth = await lane.outpost.auth(true); if (!auth.authenticated) throw Object.assign(new Error(auth.error ?? 'Quick session is not authenticated.'), { status: 401 }); this.state.set(lane.id, { ...current, failures: 0, cooldownUntil: 0, lastError: undefined, lastCheckedAt: this.now(), authenticated: true, ...(auth.accountName ? { accountName: auth.accountName } : {}) }); await this.refreshQuota(lane, true) }
      catch (error) { const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 503; this.state.set(lane.id, { ...current, lastCheckedAt: this.now(), authenticated: false, lastError: error instanceof Error ? error.message.slice(0, 240) : undefined }); this.reportFailure(lane.id, Object.assign(error instanceof Error ? error : new Error('Quick session probe failed.'), { status })) }
    }
  }
  async statuses(): Promise<AwsQuickAccountStatusDto[]> {
    const lanes = await this.lanes(); const now = this.now(); const max = await this.maxTurns()
    return lanes.map((lane) => { const state = this.laneState(lane.id); const cooling = state.cooldownUntil > now; return { id: lane.id, name: lane.name, kind: lane.kind, state: cooling ? 'cooldown' : 'ready', activeTurns: state.active, maxConcurrentTurns: max, ...(cooling ? { cooldownUntil: state.cooldownUntil } : {}), ...(state.lastError ? { lastError: state.lastError } : {}), ...(state.lastCheckedAt === undefined ? {} : { lastCheckedAt: state.lastCheckedAt, authenticated: state.authenticated === true }), ...(state.accountName ? { accountName: state.accountName } : {}), ...(state.quota ? { quota: quotaView(state.quota) } : {}), ...(state.quotaCheckedAt ? { quotaCheckedAt: state.quotaCheckedAt } : {}) } })
  }
  async dispose(): Promise<void> { await Promise.allSettled([...this.quotaChecks.values()]); await Promise.allSettled([...this.external.values()].map(({ outpost }) => outpost.dispose())); this.external.clear(); this.state.clear(); this.quotaChecks.clear() }
}
