import { createHash } from 'node:crypto'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { isRecord } from '../../common/json-utils.ts'
import { CommonSessionCacheStateStore } from '../../common/session-cache-state.ts'

const MAX_BINDINGS = 512
const MAX_KEYS = 32
const FAST_TPS = 65
const MAX_TPS = 400
const validKey = (key: unknown): key is string => typeof key === 'string' && /^dsh-[a-zA-Z0-9._:-]{1,128}$/.test(key)
const digest = (parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

interface SampleWindow {
  key: string
  at: number
  rates: number[]
}

interface ScopeState {
  updatedAt: number
  windows: SampleWindow[]
  bindings: Array<[string, string]>
}

function normalize(value: unknown): ScopeState | undefined {
  if (!isRecord(value) || typeof value.updatedAt !== 'number' || !Number.isSafeInteger(value.updatedAt)
    || !Array.isArray(value.windows) || !Array.isArray(value.bindings)) return undefined
  const windows: SampleWindow[] = []
  for (const item of value.windows.slice(-MAX_KEYS)) {
    if (!isRecord(item) || !validKey(item.key) || typeof item.at !== 'number' || !Number.isSafeInteger(item.at) || item.at < 0
      || !Array.isArray(item.rates) || item.rates.length > 3
      || !item.rates.every(n => typeof n === 'number' && n > 0 && n <= MAX_TPS)) continue
    windows.push({ key: item.key, at: item.at, rates: item.rates })
  }
  const bindings: ScopeState['bindings'] = []
  for (const pair of value.bindings.slice(-MAX_BINDINGS)) {
    if (Array.isArray(pair) && typeof pair[0] === 'string' && /^[a-f0-9]{64}$/.test(pair[0]) && validKey(pair[1])) {
      bindings.push([pair[0], pair[1]])
    }
  }
  return { updatedAt: value.updatedAt, windows, bindings }
}

// Idle time says nothing about speed. Only new samples can lower the rolling median.
function bestKey(windows: SampleWindow[], now: number): string | undefined {
  let best: string | undefined
  let threshold = FAST_TPS
  for (const { rates, at, key } of windows) {
    if (rates.length !== 3 || at > now) continue
    const median = [...rates].sort((a, b) => a - b)[1]!
    if (median >= threshold) {
      best = key
      threshold = median
    }
  }
  return best
}

export interface SpeedRoute {
  key: string
  record?: (tokens: number, durationMs: number) => void
}

interface Selection {
  accountId: string | undefined
  region: string
  endpoint: string
  model: string
  original: string | undefined
  auxiliary: boolean
  fresh: boolean
}

/** Only the upstream cache hint is shared. Local history, accounting and account selection stay per session. */
export class KimiSpeedAffinity {
  private readonly enabled: () => boolean
  private readonly store: CommonSessionCacheStateStore<ScopeState>

  constructor(enabled: () => boolean, filePath?: string) {
    this.enabled = enabled
    this.store = new CommonSessionCacheStateStore({
      filePath: filePath ?? path.join(dshHomeDir(), 'storages', 'kimi-code-speed-affinity.json'),
      allowWrite: filePath !== undefined || (process.env.VITEST !== 'true' && process.env.NODE_ENV !== 'test'),
      maxEntries: 32,
      normalizeRecord: normalize,
    })
  }

  isEnabled(): boolean {
    try { return this.enabled() === true } catch { return false }
  }

  select(input: Selection): SpeedRoute | undefined {
    const { accountId, region, endpoint, model, original, auxiliary, fresh } = input
    if (model !== 'k3.1-pro' || !accountId || !validKey(original) || !this.isEnabled()) return undefined
    const scope = digest([accountId, region, endpoint, model])
    const session = digest([original])
    const state = this.store.read(scope)
    const pinned = state?.bindings.find(([id]) => id === session)?.[1]
    if (auxiliary) return pinned ? { key: pinned } : undefined

    // Decide synchronously before the first send so retries and concurrent builds see the same hint.
    const now = Date.now()
    const key = pinned ?? (fresh && state ? bestKey(state.windows, now) : undefined) ?? original
    if (!pinned && fresh) {
      const bindings = (state?.bindings ?? []).slice(1 - MAX_BINDINGS)
      bindings.push([session, key])
      this.store.write(scope, { updatedAt: now, windows: state?.windows ?? [], bindings })
    }
    return { key, record: (tokens, ms) => this.record(scope, key, tokens, ms) }
  }

  private record(scope: string, key: string, tokens: number, ms: number): void {
    // Coalesced short replies can look thousands of times faster than actual generation.
    if (!Number.isSafeInteger(tokens) || tokens < 256 || !Number.isFinite(ms) || ms < 1000 || !this.isEnabled()) return
    const rate = tokens * 1000 / ms
    if (rate > MAX_TPS) return
    const now = Date.now()
    const state = this.store.read(scope)
    const windows = (state?.windows ?? []).filter(item => item.at <= now)
    const rates = windows.find(item => item.key === key)?.rates.slice(-2) ?? []
    rates.push(rate)
    const next = windows.filter(item => item.key !== key).slice(1 - MAX_KEYS)
    next.push({ key, rates, at: now })
    this.store.write(scope, { updatedAt: now, windows: next, bindings: state?.bindings ?? [] })
  }

  flush(): void { this.store.flush() }
}
