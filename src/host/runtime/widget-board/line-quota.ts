// One normalizer per line, folding its status payload into shape C's quota half; absent measurements stay null rather than being invented.
import type {
  LineCardCredits,
  LineCardQuota,
  LineCardResetCredits,
  LineCardWindow,
} from './line-contracts.ts'

export interface LineQuotaFacts {
  quota: LineCardQuota | null
  planLabel: string | null
  accountLabel: string | null
  signedIn: boolean | null
  error: string | null
}

type JsonRecord = Record<string, unknown>

const SANE_TIMESTAMP_CEILING_MS = 4_102_444_800_000

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : null
}

function asRecords(value: unknown): JsonRecord[] {
  if (!Array.isArray(value)) return []
  const records: JsonRecord[] = []
  for (const entry of value) {
    const record = asRecord(entry)
    if (record !== null) records.push(record)
  }
  return records
}

function asText(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function asMs(value: unknown): number | null {
  const number = asNumber(value)
  if (number === null || number <= 0) return null
  return Math.round(number)
}

function asSecondsToMs(value: unknown): number | null {
  const number = asNumber(value)
  if (number === null || number <= 0) return null
  return Math.round(number * 1000)
}

function asIsoToMs(value: unknown): number | null {
  const text = asText(value)
  if (text === null) return null
  const parsed = Date.parse(text)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null
}

function asResetAt(value: number | null): number | null {
  if (value === null || value <= 0) return null
  return value > SANE_TIMESTAMP_CEILING_MS ? null : value
}

function asPercent(value: unknown): number | null {
  const number = asNumber(value)
  if (number === null) return null
  return Math.min(100, Math.max(0, number))
}

function asFractionPercent(value: unknown): number | null {
  const number = asNumber(value)
  if (number === null) return null
  return Math.min(100, Math.max(0, number * 100))
}

function remainingPercentToUsed(value: unknown): number | null {
  const remaining = asPercent(value)
  return remaining === null ? null : 100 - remaining
}

function remainingFractionToUsed(value: unknown): number | null {
  const remaining = asFractionPercent(value)
  return remaining === null ? null : 100 - remaining
}

function standardWindowLabel(minutes: number | null): string | null {
  switch (minutes) {
    case 300: return '5 小时'
    case 1_440: return '每日'
    case 10_080: return '每周'
    case 43_200: return '每月'
    default: return null
  }
}

const NAMED_WINDOW_MINUTES: Readonly<Record<string, number>> = {
  '5h': 300,
  five_hour: 300,
  'five-hour': 300,
  interval: 300,
  daily: 1_440,
  monthly: 43_200,
  week: 10_080,
  weekly: 10_080,
  seven_day: 10_080,
  '7d': 10_080,
}

function namedWindowMinutes(key: unknown): number | null {
  const text = asText(key)
  if (text === null) return null
  return NAMED_WINDOW_MINUTES[text.toLowerCase()] ?? null
}

interface WindowSeed {
  label?: string | null
  usedPercent?: number | null
  windowMinutes?: number | null
  resetsAt?: number | null
}

function windowOf(seed: WindowSeed): LineCardWindow | null {
  const usedPercent = seed.usedPercent === null || seed.usedPercent === undefined
    ? null
    : Math.min(100, Math.max(0, seed.usedPercent))
  if (usedPercent === null) return null
  const windowMinutes = seed.windowMinutes === null || seed.windowMinutes === undefined
    ? null
    : seed.windowMinutes
  return {
    label: asText(seed.label) ?? standardWindowLabel(windowMinutes) ?? '',
    usedPercent,
    windowMinutes,
    resetsAt: asResetAt(seed.resetsAt ?? null),
  }
}

function windowsFrom(seeds: readonly WindowSeed[]): LineCardWindow[] {
  const windows: LineCardWindow[] = []
  for (const seed of seeds) {
    const window = windowOf(seed)
    if (window !== null) windows.push(window)
  }
  return windows
}

function byWindowLength(left: LineCardWindow, right: LineCardWindow): number {
  if (left.windowMinutes === right.windowMinutes) return 0
  if (left.windowMinutes === null) return 1
  if (right.windowMinutes === null) return -1
  return left.windowMinutes - right.windowMinutes
}

interface QuotaSeed {
  windows?: readonly LineCardWindow[]
  credits?: LineCardCredits | null
  resetCredits?: LineCardResetCredits | null
  fetchedAt?: number | null
  refreshing?: boolean
  error?: string | null
}

function quotaOf(seed: QuotaSeed): LineCardQuota | null {
  const windows = [...(seed.windows ?? [])].sort(byWindowLength)
  const credits = seed.credits ?? null
  const resetCredits = seed.resetCredits ?? null
  const fetchedAt = asMs(seed.fetchedAt ?? null)
  if (windows.length === 0 && credits === null && resetCredits === null && fetchedAt === null) return null
  return {
    windows,
    credits,
    resetCredits,
    fetchedAt,
    refreshing: seed.refreshing === true,
    error: asText(seed.error),
  }
}

interface FactsSeed extends QuotaSeed {
  planLabel?: unknown
  accountLabel?: unknown
  signedIn?: unknown
}

function factsOf(seed: FactsSeed): LineQuotaFacts {
  const error = asText(seed.error)
  const quota = quotaOf(seed)
  return {
    quota: quota === null ? null : { ...quota, error },
    planLabel: asText(seed.planLabel),
    accountLabel: asText(seed.accountLabel),
    signedIn: asBoolean(seed.signedIn),
    error: quota === null ? error : null,
  }
}

function unavailableFacts(error: string | null): LineQuotaFacts {
  return { quota: null, planLabel: null, accountLabel: null, signedIn: null, error }
}

function firstText(values: readonly unknown[]): string | null {
  for (const value of values) {
    const text = asText(value)
    if (text !== null) return text
  }
  return null
}

function balanceOf(balance: unknown, unit?: string | null): string | null {
  const number = asNumber(balance)
  const suffix = unit === null || unit === undefined ? '' : ' ' + unit
  if (number === null) {
    const text = asText(balance)
    return text === null ? null : text + suffix
  }
  return String(number) + suffix
}

function bucketLabel(kind: unknown): string | null {
  switch (asText(kind)) {
    case 'personal': return '个人额度'
    case 'add-on': return '加购额度'
    case 'org': return '组织额度'
    default: return null
  }
}

export function normalizeCodexQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const account = asRecord(root.account)
  const buckets = asRecords(quotaBody?.buckets)
  const seeds: WindowSeed[] = []
  for (const bucket of buckets) {
    const stated = asRecords(bucket.windows)
    const source = stated.length > 0
      ? stated
      : [asRecord(bucket.primary), asRecord(bucket.secondary)]
    for (const window of source) {
      if (window === null) continue
      seeds.push({
        label: asText(window.label),
        usedPercent: asPercent(window.usedPercent),
        windowMinutes: asNumber(window.windowDurationMins),
        resetsAt: asSecondsToMs(window.resetsAt),
      })
    }
  }
  const creditsBody = asRecord(quotaBody?.credits)
  const credits: LineCardCredits | null = creditsBody === null
    ? null
    : { unlimited: creditsBody.unlimited === true, balance: asText(creditsBody.balance) }
  const resetBody = asRecord(quotaBody?.resetCredits)
  const resetCredits: LineCardResetCredits | null = resetBody === null
    ? null
    : {
      available: Math.max(0, Math.trunc(asNumber(resetBody.availableCount) ?? 0)),
      expiresAt: asResetAt(asSecondsToMs(resetBody.expiresAt)),
    }
  const planLabel = firstText([
    ...buckets.map((bucket) => bucket.planType),
    account?.planType,
  ])
  const state = asText(quotaBody?.state)
  return factsOf({
    windows: windowsFrom(seeds),
    credits,
    resetCredits,
    fetchedAt: asSecondsToMs(quotaBody?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([asRecord(quotaBody?.error)?.message]),
    planLabel,
    accountLabel: account?.email,
    // A quota answer is only "signed out" when the payload says there was no
    // credential to read; every other state means this line did have one.
    signedIn: asBoolean(root.authenticated) ?? (state === null ? null : state !== 'signed-out'),
  })
}

export function normalizeKimiCodeQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const account = asRecord(root.account)
  const extra = asRecord(quotaBody?.extraUsage)
  const balanceCents = asNumber(extra?.balanceCents)
  const currency = asText(extra?.currency)
  const credits: LineCardCredits | null = balanceCents === null
    ? null
    : { unlimited: false, balance: (balanceCents / 100).toFixed(2) + (currency === null ? '' : ' ' + currency) }
  return factsOf({
    windows: windowsFrom(asRecords(quotaBody?.windows).map((window) => ({
      label: asText(window.label),
      usedPercent: asPercent(window.usedPercent),
      windowMinutes: asNumber(window.windowDurationMins),
      resetsAt: asMs(window.resetsAt),
    }))),
    credits,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    // The line reports a failed read beside the snapshot it still holds; the
    // snapshot is worth showing, so the message annotates it.
    error: firstText([root.quotaError]),
    planLabel: firstText([quotaBody?.planName, account?.planName]),
    accountLabel: firstText([account?.email, account?.nickname]),
    signedIn: root.authenticated,
  })
}

export function normalizeMinimaxCodeQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const seeds: WindowSeed[] = asRecords(quotaBody?.windows).map((window) => ({
    // No label: the key is a machine token, and the given length names it.
    label: null,
    usedPercent: asPercent(window.usedPercent) ?? remainingPercentToUsed(window.remainingPercent),
    windowMinutes: namedWindowMinutes(window.key),
    resetsAt: asMs(window.resetsAtMs),
  }))
  // A payload that states only one headline number still has a window worth
  // drawing; that line's headline is the rolling 5-hour one.
  if (seeds.length === 0) {
    const headline = asPercent(quotaBody?.usedPercent)
    if (headline !== null) {
      seeds.push({ label: null, usedPercent: headline, windowMinutes: 300, resetsAt: asMs(quotaBody?.resetsAtMs) })
    }
  }
  const accounts = asRecords(root.accounts)
  const activeId = asText(root.activeAccountId)
  const active = accounts.find((account) => asText(account.id) === activeId)
    ?? accounts.find((account) => asText(account.email) !== null)
  return factsOf({
    windows: windowsFrom(seeds),
    credits: null,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAtMs),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: firstText([quotaBody?.label]),
    accountLabel: firstText([active?.email]),
    signedIn: root.authenticated,
  })
}

export function normalizeCommandCodeQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const windows = windowsFrom(asRecords(quotaBody?.windows).map((window) => ({
    label: asText(window.label),
    usedPercent: asPercent(window.usedPercent),
    windowMinutes: asNumber(window.windowDurationMins),
    resetsAt: asMs(window.resetsAt),
  })))
  if (windows.length === 0) {
    for (const meter of asRecords(quotaBody?.meters)) {
      windows.push(...windowsFrom([{
        label: asText(meter.label),
        usedPercent: asFractionPercent(meter.usedFraction),
        windowMinutes: null,
        resetsAt: asMs(meter.resetsAt),
      }]))
    }
  }
  const account = asRecord(root.account) ?? asRecord(quotaBody?.account)
  const credits: LineCardCredits | null = quotaBody === null
    ? null
    : { unlimited: quotaBody.unlimited === true, balance: asText(quotaBody.creditBalance) }
  return factsOf({
    windows,
    credits,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt) ?? asMs(root.lastFetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: firstText([quotaBody?.planName, account?.planLabel]),
    accountLabel: firstText([account?.email]),
    signedIn: root.authenticated,
  })
}

export function normalizeClaudeQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const account = asRecord(root.account)
  return factsOf({
    windows: windowsFrom(asRecords(quotaBody?.windows).map((window) => {
      const minutes = asNumber(window.windowMinutes) ?? namedWindowMinutes(window.id)
      return {
        label: asText(window.label) ?? standardWindowLabel(minutes),
        usedPercent: asPercent(window.usedPercent) ?? asFractionPercent(window.usedFraction),
        windowMinutes: minutes,
        resetsAt: asIsoToMs(window.resetsAt),
      }
    })),
    credits: null,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt) ?? asMs(quotaBody?.observedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: firstText([account?.subscriptionType]),
    accountLabel: firstText([account?.email]),
    signedIn: root.authenticated,
  })
}

export function normalizeGlmCodingPlanQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  return factsOf({
    windows: windowsFrom(asRecords(quotaBody?.windows).map((window) => {
      const minutes = namedWindowMinutes(window.key)
      return {
        label: standardWindowLabel(minutes),
        usedPercent: asPercent(window.usedPercent),
        windowMinutes: minutes,
        resetsAt: asMs(window.resetsAt),
      }
    })),
    credits: null,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: firstText([quotaBody?.planName, quotaBody?.planLevel]),
    signedIn: root.authenticated,
  })
}

export function normalizeStepCodeQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  let remaining = 0
  let hasRemaining = false
  for (const bucket of asRecords(quotaBody?.creditBuckets)) {
    const amount = asNumber(bucket.remaining)
    if (amount === null) continue
    remaining += amount
    hasRemaining = true
  }
  const credits: LineCardCredits | null = hasRemaining
    ? { unlimited: false, balance: String(Math.round(remaining * 100) / 100) }
    : null
  const account = asRecord(root.account) ?? asRecord(asRecord(root.quotaCredential)?.account)
  return factsOf({
    windows: windowsFrom(asRecords(quotaBody?.windows).map((window) => {
      const minutes = window.key === 'credit' ? null : namedWindowMinutes(window.key)
      return {
        label: standardWindowLabel(minutes) ?? (window.key === 'credit' ? 'Credits' : null),
        usedPercent: asPercent(window.usedPercent),
        windowMinutes: minutes,
        resetsAt: asMs(window.resetsAt),
      }
    })),
    credits,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: firstText([quotaBody?.planName]),
    accountLabel: firstText([account?.email]),
    signedIn: root.authenticated,
  })
}

export function normalizeQoderQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const quotaBody = asRecord(root.quota)
  const expiresAt = asResetAt(asMs(quotaBody?.expiresAt))
  const seeds: WindowSeed[] = []
  let credits: LineCardCredits | null = null
  for (const bucket of asRecords(quotaBody?.buckets)) {
    const total = asNumber(bucket.total)
    const remaining = asNumber(bucket.remaining)
    const used = asNumber(bucket.used) ?? (total !== null && remaining !== null ? total - remaining : null)
    // The two statements are independent: a bucket can state a bounded
    // allowance (a real share) AND a remaining amount worth naming, and a
    // bucket with no total at all still states what is left.
    if (total !== null && total > 0 && used !== null) {
      seeds.push({
        label: bucketLabel(bucket.kind),
        usedPercent: (used / total) * 100,
        windowMinutes: null,
        resetsAt: expiresAt,
      })
    }
    if (credits === null && remaining !== null) {
      credits = { unlimited: false, balance: balanceOf(remaining, asText(bucket.unit)) }
    }
  }
  const account = asRecord(root.account)
  return factsOf({
    windows: windowsFrom(seeds),
    credits,
    resetCredits: null,
    fetchedAt: asMs(quotaBody?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError]),
    planLabel: null,
    accountLabel: firstText([account?.email]),
    signedIn: root.authenticated,
  })
}

export function normalizeClinePassQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const usage = asRecord(root.usage)
  const readings = asRecords(usage?.accounts)
  const activeId = asText(asRecord(root.pool)?.activeAccountId)
  const reading = readings.find((entry) => asText(entry.accountId) === activeId)
    ?? readings.find((entry) => asRecords(entry.windows).length > 0)
    ?? readings[0]
  return factsOf({
    windows: windowsFrom(asRecords(reading?.windows).map((window) => {
      const minutes = namedWindowMinutes(window.type)
      return {
        label: asText(window.label) ?? standardWindowLabel(minutes),
        usedPercent: asPercent(window.percentUsed),
        windowMinutes: minutes,
        resetsAt: asIsoToMs(window.resetsAt),
      }
    })),
    credits: null,
    resetCredits: null,
    fetchedAt: asMs(reading?.fetchedAt) ?? asMs(usage?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    error: firstText([root.quotaError, reading?.error]),
    planLabel: null,
    accountLabel: null,
    signedIn: root.authenticated,
  })
}

function asCreditAmount(value: unknown): number | null {
  const text = asText(value)
  if (text === null || !/^\d+$/.test(text)) return null
  const amount = Number(text)
  return Number.isFinite(amount) ? amount : null
}

function usedSharePercent(limit: number, remaining: number): number {
  const share = ((limit - remaining) / limit) * 100
  return Math.min(100, Math.max(0, Math.round(share * 10) / 10))
}

function codingPlanWindows(codingPlan: JsonRecord | null): LineCardWindow[] {
  const windows: LineCardWindow[] = []
  for (const window of asRecords(codingPlan?.windows)) {
    const limit = asCreditAmount(window.limitCredits)
    const remaining = asCreditAmount(window.remainingCredits)
    if (limit === null || limit <= 0 || remaining === null) continue
    const seconds = asNumber(window.durationSeconds)
    windows.push({
      label: '',
      usedPercent: usedSharePercent(limit, remaining),
      windowMinutes: seconds === null || seconds <= 0 ? null : Math.round(seconds / 60),
      resetsAt: asIsoToMs(window.resetsAt),
    })
  }
  return windows.sort(byWindowLength)
}

export function normalizeOpenDesignQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const usage = asRecord(root.usage)
  const readings = asRecords(usage?.accounts)
  const activeId = asText(asRecord(root.pool)?.activeAccountId)
  const reading = readings.find((entry) => asText(entry.accountId) === activeId)
    ?? readings.find((entry) => asText(entry.balanceUsd) !== null)
    ?? readings[0]
  const balance = asText(reading?.balanceUsd)
  const credits: LineCardCredits | null = balance === null
    ? null
    : { unlimited: false, balance: balance + ' USD' }
  const codingPlan = asRecord(reading?.codingPlan)
  return factsOf({
    windows: codingPlanWindows(codingPlan),
    credits,
    resetCredits: null,
    fetchedAt: asMs(reading?.fetchedAt) ?? asMs(usage?.fetchedAt),
    refreshing: root.quotaRefreshing === true,
    // The coding-plan refusal is the answer to "why is there no bar", so it
    // belongs in the chain: a wallet that read fine still leaves the windows
    // unexplained otherwise. An empty string (a successful read) contributes
    // nothing, exactly like an absent field.
    error: firstText([root.quotaError, reading?.error, codingPlan?.error]),
    // Billing names the tier; the coding plan states the same fact on its own
    // surface, so it is the fallback when the summary could not be read.
    planLabel: firstText([asRecord(reading?.billing)?.plan, codingPlan?.tier]),
    accountLabel: null,
    signedIn: root.authenticated,
  })
}

export interface LineAccountQuotaReading {
  usedPercent: number | null
  resetsAt: number | null
  windows: LineCardWindow[]
}

export function qoderAccountQuotaReading(snapshot: unknown): LineAccountQuotaReading | null {
  const root = asRecord(snapshot)
  if (root === null) return null
  const resetsAt = asResetAt(asMs(root.expiresAt))
  for (const bucket of asRecords(root.buckets)) {
    const total = asNumber(bucket.total)
    const remaining = asNumber(bucket.remaining)
    const used = asNumber(bucket.used) ?? (total !== null && remaining !== null ? total - remaining : null)
    if (total === null || total <= 0 || used === null) continue
    return { usedPercent: asPercent((used / total) * 100), resetsAt, windows: [] }
  }
  return null
}

export function minimaxAccountQuotaReading(quota: unknown): LineAccountQuotaReading | null {
  const root = asRecord(quota)
  if (root === null) return null
  const stated = asRecords(root.windows)
  const fiveHour = stated.find((window) => asText(window.key) === 'interval')
    ?? stated.find((window) => namedWindowMinutes(window.key) === 300)
  const fromWindow = fiveHour === undefined
    ? null
    : asPercent(fiveHour.usedPercent) ?? remainingPercentToUsed(fiveHour.remainingPercent)
  // A snapshot with no window detail states its one headline number, which this
  // line's own normalizer already treats as the 5-hour window's.
  const usedPercent = fromWindow ?? asPercent(root.usedPercent)
  if (usedPercent === null) return null
  const resetsAtMs = fiveHour === undefined ? asMs(root.resetsAtMs) : asMs(fiveHour.resetsAtMs)
  return {
    usedPercent,
    resetsAt: asResetAt(resetsAtMs),
    windows: minimaxWindowList(stated, usedPercent, resetsAtMs),
  }
}

function minimaxWindowList(
  stated: readonly JsonRecord[],
  headlineUsedPercent: number,
  headlineResetsAtMs: number | null,
): LineCardWindow[] {
  const windows = windowsFrom(stated.map((window) => ({
    // No label of its own, exactly like the line-level normalizer: the key is a
    // machine token, and the given length is what names the window.
    label: null,
    usedPercent: asPercent(window.usedPercent) ?? remainingPercentToUsed(window.remainingPercent),
    windowMinutes: namedWindowMinutes(window.key),
    resetsAt: asMs(window.resetsAtMs),
  }))).sort(byWindowLength)
  if (windows.length > 0) return windows
  // A payload that stated only the headline number still describes ONE window —
  // the same rolling 5-hour one the line-level normalizer derives from it — so
  // the row's bar and the list behind it cannot contradict each other.
  return windowsFrom([{
    label: null,
    usedPercent: headlineUsedPercent,
    windowMinutes: 300,
    resetsAt: headlineResetsAtMs,
  }])
}

export function normalizeAntigravityAcpQuota(status: unknown): LineQuotaFacts {
  const root = asRecord(status)
  if (root === null) return unavailableFacts(null)
  const auth = asRecord(root.auth)
  const tier = asRecord(auth?.tier)
  return {
    quota: null,
    planLabel: asText(tier?.name),
    accountLabel: null,
    signedIn: asBoolean(auth?.authenticated),
    error: firstText([root.notice, asRecord(root.binary)?.error]),
  }
}

export const LINE_QUOTA_NORMALIZERS: Readonly<Record<string, (status: unknown) => LineQuotaFacts>> = {
  codex: normalizeCodexQuota,
  claude: normalizeClaudeQuota,
  'glm-coding-plan': normalizeGlmCodingPlanQuota,
  'step-code': normalizeStepCodeQuota,
  qoder: normalizeQoderQuota,
  'cline-pass': normalizeClinePassQuota,
  opendesign: normalizeOpenDesignQuota,
  'kimi-code': normalizeKimiCodeQuota,
  'minimax-code': normalizeMinimaxCodeQuota,
  'command-code': normalizeCommandCodeQuota,
  'antigravity-acp': normalizeAntigravityAcpQuota,
}
