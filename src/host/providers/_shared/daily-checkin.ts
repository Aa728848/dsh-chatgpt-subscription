import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'

/** Scheduler cadence; idle ticks cost no requests because day state short-circuits them. */
export const CHECKIN_TICK_MS = 10 * 60 * 1000
/** Daily retry ceiling for one account after a failed automatic attempt. */
export const CHECKIN_ATTEMPT_CAP = 3
/** Recheck cadence for an inactive/not-yet-claimable day, which may open on its own schedule. */
export const CHECKIN_INACTIVE_RECHECK_MS = 60 * 60 * 1000

/** State document path beside the other plugin stores. */
export function dailyCheckinStatePath(filename: string): string {
  return path.join(dshHomeDir(), 'storages', filename)
}

/** Local calendar day an instant belongs to; state entries are keyed by it. */
export function localDateString(nowMs: number): string {
  const date = new Date(nowMs)
  const month = `${date.getMonth() + 1}`.padStart(2, '0')
  const day = `${date.getDate()}`.padStart(2, '0')
  return `${date.getFullYear()}-${month}-${day}`
}

export function asFiniteCount(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface DailyCheckinLogger {
  info(message: string): void
  warn(message: string): void
}

/** One account's check-in bookkeeping for one local calendar day. */
export interface DailyCheckinAccountState {
  date: string
  done: boolean
  attempts: number
  inactive?: boolean
  inactiveAt?: number
  /** Refused today for auth or security reasons; skipped by automatic ticks until tomorrow. */
  stopped?: boolean
  lastError?: string
  streakDays?: number
}

export interface DailyCheckinBaseOptions {
  fetchFn?: typeof fetch
  /** State document path; tests redirect it, production uses the provider's default store path. */
  statePath?: string
  /** Live preference, re-read on every tick so toggle changes apply immediately. */
  settings: () => { enabled: boolean }
  /**
   * Resolves after stored preferences finish loading so startup passes cannot act on shipped
   * defaults before persisted choices overwrite them.
   */
  ready?: () => Promise<void>
  /** Clock injection for tests. */
  now?: () => number
  logger?: DailyCheckinLogger
}

export interface DailyCheckinBaseSummary {
  enabled: boolean
  totalAccounts: number
  doneToday: number
  skippedToday: number
  failedToday: number
  lastRunAt: number | null
}

export interface DailyCheckinSchedulerConfig {
  logPrefix: string
  defaultStatePath: string
  stateVersion: number
}

function parseDailyCheckinEntry<TEntry extends DailyCheckinAccountState>(
  value: unknown,
  parseExtra: (raw: Record<string, unknown>, entry: TEntry) => void,
): TEntry | null {
  if (!isRecord(value) || typeof value.date !== 'string') return null
  const entry = {
    date: value.date,
    done: value.done === true,
    attempts: asFiniteCount(value.attempts) ?? 0,
  } as TEntry
  if (value.inactive === true) entry.inactive = true
  if (value.stopped === true) entry.stopped = true
  const inactiveAt = asFiniteCount(value.inactiveAt)
  if (inactiveAt !== undefined) entry.inactiveAt = inactiveAt
  if (typeof value.lastError === 'string') entry.lastError = value.lastError
  const streakDays = asFiniteCount(value.streakDays)
  if (streakDays !== undefined) entry.streakDays = streakDays
  parseExtra(value, entry)
  return entry
}

/**
 * Shared in-process daily check-in scheduler handling pass queuing, preference warmup,
 * per-day deduplication, inactive recheck throttling, summary aggregation, and atomic JSON persistence.
 */
export abstract class DailyCheckinScheduler<
  TAccount,
  TEntry extends DailyCheckinAccountState,
  TSummary extends DailyCheckinBaseSummary = DailyCheckinBaseSummary,
> {
  protected readonly fetchFn: typeof fetch
  protected readonly logger: DailyCheckinLogger | undefined
  protected readonly logPrefix: string
  private readonly statePath: string
  private readonly stateVersion: number
  private readonly now: () => number
  private readonly settings: () => { enabled: boolean }
  private readonly readyHook: (() => Promise<void>) | undefined
  private readonly state: Record<string, TEntry> = {}
  private loaded = false
  /** Passes waiting to run in order; `true` marks a manual pass. */
  private readonly queue: boolean[] = []
  private draining: Promise<void> | null = null
  private lastRunAt: number | null = null
  /** Memoized preference warmup so it is awaited once across all passes. */
  private readyWait: Promise<void> | null = null

  constructor(options: DailyCheckinBaseOptions, config: DailyCheckinSchedulerConfig) {
    this.fetchFn = options.fetchFn ?? fetch
    this.statePath = options.statePath ?? config.defaultStatePath
    this.stateVersion = config.stateVersion
    this.now = options.now ?? (() => Date.now())
    this.settings = options.settings
    this.readyHook = options.ready
    this.logger = options.logger
    this.logPrefix = config.logPrefix
  }

  /**
   * Run one scheduler pass. Automatic ticks coalesce into in-flight or queued work; manual passes
   * bypass the toggle, retry cap, and inactive throttle and queue behind an active run rather than
   * being absorbed.
   */
  async tick(manual = false): Promise<void> {
    if (!manual && (this.queue.length > 0 || this.draining !== null)) {
      return this.draining ?? Promise.resolve()
    }
    this.queue.push(manual)
    return this.drain()
  }

  /** Local-only aggregate for the settings card; never performs network requests. */
  async summary(): Promise<TSummary> {
    await this.ready()
    await this.load()
    const settings = this.settings()
    const accounts = await this.listAccounts().catch(() => [] as TAccount[])
    const today = localDateString(this.now())
    let doneToday = 0
    let skippedToday = 0
    let failedToday = 0
    const doneEntries: TEntry[] = []
    for (const account of accounts) {
      const entry = this.state[this.accountId(account)]
      if (entry?.date !== today) continue
      // A completed entry wins over stale inactive bookkeeping from an earlier pass.
      if (entry.done) {
        doneToday += 1
        doneEntries.push(entry)
      } else if (entry.inactive === true || entry.stopped === true) {
        skippedToday += 1
      } else if (entry.attempts >= CHECKIN_ATTEMPT_CAP) {
        failedToday += 1
      }
    }
    return this.buildSummary({
      enabled: settings.enabled,
      totalAccounts: accounts.length,
      doneToday,
      skippedToday,
      failedToday,
      lastRunAt: this.lastRunAt,
    }, doneEntries)
  }

  protected markDone(entry: TEntry): void {
    entry.done = true
    delete entry.stopped
    entry.inactive = false
    delete entry.inactiveAt
    delete entry.lastError
  }

  protected markInactive(entry: TEntry, nowMs: number): void {
    entry.inactive = true
    entry.inactiveAt = nowMs
    delete entry.lastError
  }

  protected clearInactive(entry: TEntry): void {
    entry.inactive = false
    delete entry.inactiveAt
  }

  /**
   * Park an account for the rest of today after a 401/403 or security refusal without calling it
   * signed in. Automatic ticks skip it all day; an explicit manual pass still gets one attempt.
   */
  protected markStoppedForDay(entry: TEntry, reason: string): void {
    entry.done = false
    entry.stopped = true
    entry.inactive = false
    delete entry.inactiveAt
    entry.lastError = reason
    this.logger?.warn(`[${this.logPrefix}] account held for today: ${reason}`)
  }

  protected recordFailure(entry: TEntry, accountId: string, reason: string, clearInactive = false): void {
    entry.attempts += 1
    entry.lastError = reason
    if (clearInactive) this.clearInactive(entry)
    this.logger?.warn(`[${this.logPrefix}] ${accountId} attempt ${entry.attempts}/${CHECKIN_ATTEMPT_CAP} failed: ${entry.lastError}`)
  }

  protected abstract listAccounts(): Promise<TAccount[]>
  protected abstract accountId(account: TAccount): string
  protected abstract checkinAccount(account: TAccount, id: string, entry: TEntry, nowMs: number): Promise<void>

  protected async beforeNextAccount(): Promise<void> {}
  /** Reset per-pass, non-persisted summary facts after a pass is admitted to run. */
  protected beginPass(_manual: boolean): void {}
  /** Only check-in services re-query a locally completed account on an explicit pass. */
  protected recheckDoneOnManual(): boolean { return false }
  protected parseExtraEntry(_raw: Record<string, unknown>, _entry: TEntry): void {}
  protected loadExtraDocument(_parsed: Record<string, unknown>): void {}
  protected extraDocumentFields(): Record<string, unknown> {
    return {}
  }

  protected buildSummary(base: DailyCheckinBaseSummary, _doneEntries: readonly TEntry[]): TSummary {
    return base as TSummary
  }

  private drain(): Promise<void> {
    if (this.draining !== null) return this.draining
    if (this.queue.length === 0) return Promise.resolve()
    const loop = this.runQueue()
    this.draining = loop
    return loop
  }

  private async runQueue(): Promise<void> {
    for (;;) {
      const manual = this.queue.shift()
      if (manual === undefined) {
        // Clear synchronously with observing the empty queue so a concurrent tick cannot join a finished loop.
        this.draining = null
        return
      }
      // Keep the drain loop alive so one failing pass does not strand queued passes behind it.
      try {
        await this.run(manual)
      } catch (error) {
        this.logger?.warn(`[${this.logPrefix}] pass failed: ${errorMessage(error)}`)
      }
    }
  }

  private async run(manual: boolean): Promise<void> {
    await this.ready()
    if (!manual && !this.settings().enabled) return
    await this.load()
    const nowMs = this.now()
    const today = localDateString(nowMs)
    this.beginPass(manual)
    let accounts: TAccount[]
    try {
      accounts = await this.listAccounts()
    } catch (error) {
      this.logger?.warn(`[${this.logPrefix}] account scan failed: ${errorMessage(error)}`)
      return
    }
    let ranOne = false
    for (const account of accounts) {
      const id = this.accountId(account)
      const existing = this.state[id]
      const sameDay = existing?.date === today
      // Automatic ticks trust a confirmed day; opted-in check-ins revalidate it manually.
      const recheckingDone = sameDay && existing.done
      if (recheckingDone && (!manual || !this.recheckDoneOnManual())) continue
      if (!manual && sameDay && existing.attempts >= CHECKIN_ATTEMPT_CAP) continue
      if (!manual && sameDay && existing.inactive === true
        && nowMs - (existing.inactiveAt ?? 0) < CHECKIN_INACTIVE_RECHECK_MS) continue
      if (!manual && sameDay && existing.stopped === true) continue
      if (ranOne) await this.beforeNextAccount()
      const current = this.state[id]
      const entry: TEntry = current?.date === today
        ? current
        : ({ date: today, done: false, attempts: 0 } as TEntry)
      if (recheckingDone) entry.done = false
      if (manual) entry.stopped = false
      this.state[id] = entry
      await this.checkinAccount(account, id, entry, nowMs)
      ranOne = true
    }
    if (!ranOne) return
    // Skipped ticks performed no check and must not make the card look freshly verified.
    this.lastRunAt = nowMs
    await this.save()
  }

  private async ready(): Promise<void> {
    if (this.readyWait === null) {
      this.readyWait = Promise.resolve(this.readyHook?.()).catch(() => undefined)
    }
    await this.readyWait
  }

  private async load(): Promise<void> {
    if (this.loaded) return
    this.loaded = true
    try {
      const parsed = JSON.parse(await fs.readFile(this.statePath, 'utf8')) as unknown
      if (isRecord(parsed)) {
        const lastRunAt = asFiniteCount(parsed.lastRunAt)
        if (lastRunAt !== undefined) this.lastRunAt = lastRunAt
        if (isRecord(parsed.accounts)) {
          for (const [id, value] of Object.entries(parsed.accounts)) {
            const entry = parseDailyCheckinEntry<TEntry>(value, (raw, next) => {
              this.parseExtraEntry(raw, next)
            })
            if (entry !== null) this.state[id] = entry
          }
        }
        this.loadExtraDocument(parsed)
      }
    } catch {
      // A missing or unreadable state file starts empty; upstream idempotency prevents double sign-in.
    }
  }

  private async save(): Promise<void> {
    try {
      await fs.mkdir(path.dirname(this.statePath), { recursive: true })
      const tmp = `${this.statePath}.tmp.${process.pid}`
      const document = {
        version: this.stateVersion,
        lastRunAt: this.lastRunAt,
        accounts: this.state,
        ...this.extraDocumentFields(),
      }
      await fs.writeFile(tmp, JSON.stringify(document, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, this.statePath)
    } catch {
      // The state file is a dedup optimization; a failed write must not fail a completed check-in.
    }
  }
}
