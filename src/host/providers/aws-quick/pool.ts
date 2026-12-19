import type { AwsQuickAccountStatusDto } from '../../../shared/aws-quick-contracts.ts'
import type { AwsQuickAccountStore, AwsQuickExternalAccount } from './accounts.ts'
import { AwsQuickOutpost } from './outpost.ts'
import type { AwsQuickSettingsStore } from './settings.ts'

export interface QuickPoolLane { id: string; name: string; outpost: AwsQuickOutpost; kind: 'desktop' | 'external' }
interface LaneState { failures: number; cooldownUntil: number; active: number; lastError?: string; lastCheckedAt?: number; authenticated?: boolean; accountName?: string }
const DESKTOP = 'desktop'

/** Round-robin lanes with lazy cooldown, optional active probes and per-lane turn limits. */
export class AwsQuickPool {
  private readonly external = new Map<string, { account: AwsQuickExternalAccount; outpost: AwsQuickOutpost }>()
  private readonly state = new Map<string, LaneState>()
  private cursor = 0
  constructor(private readonly settings: AwsQuickSettingsStore, private readonly primary: AwsQuickOutpost, private readonly accounts: AwsQuickAccountStore, private readonly options: { cooldownMs?: number; now?: () => number } = {}) {}
  private now(): number { return (this.options.now ?? Date.now)() }
  private laneState(id: string): LaneState { let state = this.state.get(id); if (!state) { state = { failures: 0, cooldownUntil: 0, active: 0 }; this.state.set(id, state) } return state }
  private async maxTurns(): Promise<number> { try { return (await this.settings.read()).maxConcurrentTurns ?? 4 } catch { return 4 } }
  async refresh(): Promise<void> {
    const accounts = await this.accounts.read()
    for (const [id, lane] of this.external) {
      const next = accounts.find((account) => account.id === id)
      if (!next || next.outpostUrl !== lane.account.outpostUrl || next.outpostToken !== lane.account.outpostToken) {
        this.external.delete(id); this.state.delete(id); await lane.outpost.dispose()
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
  /** Reserve the next healthy lane below its turn limit; undefined means fail fast rather than queue. */
  async acquire(allowExternal: boolean): Promise<QuickPoolLane | undefined> {
    const lanes = (await this.lanes()).filter((lane) => allowExternal || lane.kind === 'desktop'); const now = this.now(); const max = await this.maxTurns()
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
  reportSuccess(id: string): void { const state = this.laneState(id); state.failures = 0; state.cooldownUntil = 0; delete state.lastError }
  reportFailure(id: string, error: unknown): void {
    const value = error as { status?: unknown; code?: unknown; cause?: { status?: unknown } }
    const status = typeof value.status === 'number' ? value.status : typeof value.cause?.status === 'number' ? value.cause.status : 0
    if (!(status === 401 || status === 403 || status >= 500 || value.code === 'SERVER')) return
    const current = this.laneState(id); const failures = current.failures + 1; const base = this.options.cooldownMs ?? 60_000
    const cooldown = Math.min(base * 2 ** Math.min(failures - 1, 4), 15 * 60_000)
    this.state.set(id, { ...current, failures, cooldownUntil: this.now() + cooldown, lastError: error instanceof Error ? error.message.slice(0, 240) : 'Quick lane failed.' })
  }
  /** Active session probe: validates auth and identity without sending a model turn. */
  async probe(): Promise<void> {
    for (const lane of await this.lanes()) {
      const current = this.laneState(lane.id)
      try { const auth = await lane.outpost.auth(true); if (!auth.authenticated) throw Object.assign(new Error(auth.error ?? 'Quick session is not authenticated.'), { status: 401 }); this.state.set(lane.id, { ...current, failures: 0, cooldownUntil: 0, lastError: undefined, lastCheckedAt: this.now(), authenticated: true, ...(auth.accountName ? { accountName: auth.accountName } : {}) }) }
      catch (error) { const status = typeof (error as { status?: unknown }).status === 'number' ? (error as { status: number }).status : 503; this.state.set(lane.id, { ...current, lastCheckedAt: this.now(), authenticated: false }); this.reportFailure(lane.id, Object.assign(error instanceof Error ? error : new Error('Quick session probe failed.'), { status })) }
    }
  }
  async statuses(): Promise<AwsQuickAccountStatusDto[]> {
    const lanes = await this.lanes(); const now = this.now(); const max = await this.maxTurns()
    return lanes.map((lane) => { const state = this.laneState(lane.id); const cooling = state.cooldownUntil > now; return { id: lane.id, name: lane.name, kind: lane.kind, state: cooling ? 'cooldown' : 'ready', activeTurns: state.active, maxConcurrentTurns: max, ...(cooling ? { cooldownUntil: state.cooldownUntil } : {}), ...(state.lastError ? { lastError: state.lastError } : {}), ...(state.lastCheckedAt === undefined ? {} : { lastCheckedAt: state.lastCheckedAt, authenticated: state.authenticated === true }), ...(state.accountName ? { accountName: state.accountName } : {}) } })
  }
  async dispose(): Promise<void> { await Promise.allSettled([...this.external.values()].map(({ outpost }) => outpost.dispose())); this.external.clear(); this.state.clear() }
}
