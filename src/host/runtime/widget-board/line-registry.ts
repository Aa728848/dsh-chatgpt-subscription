// Registry joins pool and quota authorities; per-account reads are capped and share one stage deadline, while failures keep the last readable snapshot.
import type { AccountRotationStrategy, PoolAccountSummaryDto } from '../../../shared/account-pool-contracts.ts'
import type { LineCardAccount, LineCardData } from './line-contracts.ts'
import {
  LINE_QUOTA_NORMALIZERS,
  minimaxAccountQuotaReading,
  qoderAccountQuotaReading,
  type LineAccountQuotaReading,
  type LineQuotaFacts,
} from './line-quota.ts'

export const LINE_HTTP_TIMEOUT_MS = 5_000

export const LINE_ACCOUNT_QUOTA_TIMEOUT_MS = 5_000

export const LINE_ACCOUNT_QUOTA_CACHE_MS = 60_000

export const LINE_ACCOUNT_QUOTA_FAILURE_CACHE_MS = 15_000

// 每个 registry 最多两个按账户额度读取在飞：单卡按行串行，同线路双卡也不会突发上游请求。
export const LINE_ACCOUNT_QUOTA_CONCURRENCY = 2

export const LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS = 6_000

export const LINE_ACCOUNT_QUOTA_MAX_ACCOUNTS = 8

const ROTATION_STRATEGIES: readonly AccountRotationStrategy[] = ['sequential', 'round-robin', 'sticky']

export interface LineDefinition {
  id: string
  label: string
  statusPath: string
  refreshPath: string | null
  normalize(status: unknown): LineQuotaFacts
}

export const LINE_DEFINITIONS: readonly LineDefinition[] = [
  {
    id: 'codex',
    label: 'ChatGPT',
    statusPath: '/api/dsh-chatgpt-subscription/status',
    // The ChatGPT line refreshes through its own action route rather than
    // through a POST on the quota object, unlike every other line.
    refreshPath: '/api/dsh-chatgpt-subscription/quota/refresh',
    normalize: LINE_QUOTA_NORMALIZERS.codex,
  },
  {
    id: 'claude',
    label: 'Claude',
    statusPath: '/claude/api/status',
    refreshPath: '/claude/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS.claude,
  },
  {
    id: 'glm-coding-plan',
    label: 'GLM Coding Plan',
    statusPath: '/glm-coding-plan/api/status',
    refreshPath: '/glm-coding-plan/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS['glm-coding-plan'],
  },
  {
    id: 'step-code',
    label: 'Step Code',
    statusPath: '/step-code/api/status',
    refreshPath: '/step-code/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS['step-code'],
  },
  {
    id: 'qoder',
    label: 'Qoder',
    statusPath: '/qoder/api/status',
    refreshPath: '/qoder/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS.qoder,
  },
  // The two API-key / wallet lines refresh a per-account reading rather than a
  // quota window, and both spell that route `usage`.
  {
    id: 'cline-pass',
    label: 'Cline Pass',
    statusPath: '/cline-pass/api/status',
    refreshPath: '/cline-pass/api/usage',
    normalize: LINE_QUOTA_NORMALIZERS['cline-pass'],
  },
  {
    id: 'opendesign',
    label: 'OpenDesign',
    statusPath: '/opendesign/api/status',
    refreshPath: '/opendesign/api/usage',
    normalize: LINE_QUOTA_NORMALIZERS.opendesign,
  },
  {
    id: 'kimi-code',
    label: 'Kimi Code',
    statusPath: '/kimi-code/api/status',
    refreshPath: '/kimi-code/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS['kimi-code'],
  },
  {
    id: 'minimax-code',
    label: 'MiniMax Code',
    statusPath: '/minimax-code/api/status',
    refreshPath: '/minimax-code/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS['minimax-code'],
  },
  {
    id: 'command-code',
    label: 'Command Code',
    statusPath: '/command-code/api/status',
    refreshPath: '/command-code/api/quota',
    normalize: LINE_QUOTA_NORMALIZERS['command-code'],
  },
  // Antigravity（ACP）：追加在末尾，既有线路的位置一律不动。
  // 官方服务端不公布剩余额度，所以这张卡的 quota 半边永远是 null，只显示档位；
  // refreshPath 仍指向本线路的刷新路由，用来重读状态而不是重读一个不存在的额度。
  {
    id: 'antigravity-acp',
    label: 'Antigravity (ACP)',
    statusPath: '/antigravity-acp/api/status',
    refreshPath: '/antigravity-acp/api/refresh',
    normalize: LINE_QUOTA_NORMALIZERS['antigravity-acp'],
  },
]

export interface LineAccountQuotaContext {
  accountId: string
  fetchFn: typeof fetch
}

export type LineAccountQuotaClient = (
  credentials: unknown,
  context: { fetchFn: typeof fetch; accountId: string },
) => Promise<unknown>

export type LineAccountQuotaReader = (
  credentials: unknown,
  context: LineAccountQuotaContext,
) => Promise<LineAccountQuotaReading | null>

export type LineAccountQuotaReaderFactory = (
  client: LineAccountQuotaClient,
) => LineAccountQuotaReader

// 按 line id 查钩子；没有条目的线路保持原有行为。表内不 import 任何线路，客户端由组装层注入。
export const LINE_ACCOUNT_QUOTA_READERS: Readonly<Record<string, LineAccountQuotaReaderFactory | undefined>> = {
  qoder: (client) => async (credentials, context) => (
    qoderAccountQuotaReading(await client(credentials, context))
  ),
  'minimax-code': (client) => async (credentials, context) => (
    minimaxAccountQuotaReading(await client(credentials, context))
  ),
}

export function createAccountQuotaReaders(
  clients: Readonly<Record<string, LineAccountQuotaClient | undefined>> | undefined,
): Readonly<Record<string, LineAccountQuotaReader | undefined>> {
  const readers: Record<string, LineAccountQuotaReader | undefined> = {}
  if (clients === undefined) return readers
  for (const [line, factory] of Object.entries(LINE_ACCOUNT_QUOTA_READERS)) {
    const client = clients[line]
    if (client === undefined || factory === undefined) continue
    readers[line] = factory(client)
  }
  return readers
}

export interface LineAccountSource {
  listAccounts(): Promise<PoolAccountSummaryDto[]>
  setPrimary(accountId: string): Promise<void>
  setStrategy(strategy: AccountRotationStrategy): Promise<void>
  read?(): Promise<unknown>
  getFreshCredential?(accountId: string, fetchFn?: typeof fetch): Promise<unknown>
}

export interface LineRegistryOptions {
  origin(): string
  pools: Readonly<Record<string, LineAccountSource | undefined>>
  fetchFn?: typeof fetch
  timeoutMs?: number
  // 按账户读取客户端由组装层注入，避免 registry 依赖各线路实现及进程级缓存；未选择加入的线路行为不变。
  accountQuotaClients?: Readonly<Record<string, LineAccountQuotaClient | undefined>>
  accountQuotaCacheMs?: number
  accountQuotaFailureCacheMs?: number
  accountQuotaTimeoutMs?: number
  accountQuotaWholeBudgetMs?: number
  accountQuotaMaxAccounts?: number
  definitions?: readonly LineDefinition[]
}

export interface LineRegistry {
  readonly definitions: readonly LineDefinition[]
  ids(): string[]
  read(line: string, signal?: AbortSignal): Promise<LineCardData>
  refresh(line: string, signal?: AbortSignal): Promise<LineCardData>
  switchAccount(line: string, accountId: string, signal?: AbortSignal): Promise<LineCardData>
  changeStrategy(line: string, strategy: string, signal?: AbortSignal): Promise<LineCardData>
}

type JsonRecord = Record<string, unknown>

function asRecord(value: unknown): JsonRecord | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as JsonRecord : null
}

function nonEmpty(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed === '' ? null : trimmed
}

function normalizeStrategy(value: unknown): AccountRotationStrategy {
  return value === 'round-robin' || value === 'sticky' ? value : 'sequential'
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.min(100, Math.max(0, value))
}

function reasonOf(error: unknown, label: string, timeoutMs: number): string {
  const timedOut = error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')
  if (timedOut) return label + ' 的接口在 ' + timeoutMs + ' 毫秒内没有响应。 (Timed out.)'
  return error instanceof Error ? error.message : String(error)
}

interface Budget {
  signal: AbortSignal
  dispose(): void
}

function budgetOf(timeoutMs: number, caller?: AbortSignal): Budget {
  const controller = new AbortController()
  const timer = setTimeout(() => {
    controller.abort(new Error('timeout'))
  }, timeoutMs)
  const timerHandle = timer as unknown as { unref?: () => void }
  timerHandle.unref?.()
  const forward = (): void => {
    controller.abort(caller?.reason)
  }
  if (caller !== undefined) {
    if (caller.aborted) forward()
    else caller.addEventListener('abort', forward, { once: true })
  }
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer)
      caller?.removeEventListener('abort', forward)
    },
  }
}

function bounded<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (timeoutMs <= 0) return promise
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(label + ' 的本地读取超过 ' + timeoutMs + ' 毫秒。 (Local read timed out.)'))
    }, timeoutMs)
    const timerHandle = timer as unknown as { unref?: () => void }
    timerHandle.unref?.()
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error: unknown) => {
        clearTimeout(timer)
        reject(error instanceof Error ? error : new Error(String(error)))
      },
    )
  })
}

async function failureDetail(response: Response): Promise<string | null> {
  try {
    const body = asRecord(await response.json() as unknown)
    const detail = body?.error
    if (typeof detail === 'string' && detail.trim() !== '') return detail.trim()
    const message = body?.message
    return typeof message === 'string' && message.trim() !== '' ? message.trim() : null
  } catch {
    return null
  }
}

type StatusRead = { value: unknown } | { error: string }

async function readStatus(
  definition: LineDefinition,
  options: LineRegistryOptions,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<StatusRead> {
  const budget = budgetOf(timeoutMs, signal)
  const client = options.fetchFn ?? fetch
  try {
    const url = originOf(options) + definition.statusPath
    const response = await client(url, {
      method: 'GET',
      headers: { accept: 'application/json' },
      signal: budget.signal,
    })
    if (!response.ok) {
      const detail = await failureDetail(response)
      return {
        error: definition.label + ' 的 status 路由返回 HTTP ' + response.status
          + (detail === null ? '。' : '：' + detail + '。')
          + ' (Status route failed.)',
      }
    }
    const body = asRecord(await response.json() as unknown)
    if (body === null) {
      return { error: definition.label + ' 的 status 响应不是 JSON 对象。 (Status payload is not an object.)' }
    }
    if (body.ok !== true) {
      const detail = nonEmpty(typeof body.error === 'string' ? body.error : null)
      return { error: definition.label + ' 的 status 路由报告失败：' + (detail ?? 'ok 不是 true') + '。 (Status route reported a failure.)' }
    }
    return { value: body.value }
  } catch (error) {
    return { error: reasonOf(error, definition.label, timeoutMs) }
  } finally {
    budget.dispose()
  }
}

function originOf(options: LineRegistryOptions): string {
  const origin = options.origin()
  return origin.endsWith('/') ? origin.slice(0, -1) : origin
}

interface RefreshOutcome {
  message: string
  stillRunning: boolean
}

async function postRefresh(
  definition: LineDefinition,
  options: LineRegistryOptions,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<RefreshOutcome | null> {
  const path = definition.refreshPath
  if (path === null) return null
  const budget = budgetOf(timeoutMs, signal)
  const client = options.fetchFn ?? fetch
  let origin: string
  try {
    origin = originOf(options)
  } catch (error) {
    budget.dispose()
    return { message: reasonOf(error, definition.label, timeoutMs), stillRunning: false }
  }
  try {
    const response = await client(origin + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: '{}',
      signal: budget.signal,
    })
    if (!response.ok) {
      const detail = await failureDetail(response)
      return {
        message: definition.label + ' 的刷新路由返回 HTTP ' + response.status
          + (detail === null ? '。' : '：' + detail + '。')
          + ' (Refresh route failed.)',
        stillRunning: false,
      }
    }
    // The response body is not read: the refresh already wrote whatever it
    // learned, and the status read that follows is the authority on it.
    return null
  } catch (error) {
    // Our own deadline, rather than the caller's cancellation: the line is very
    // likely still reading upstream (several of these routes hold the POST open
    // until their quota answer lands), so the card that follows shows the
    // previous snapshot with `refreshing: true` rather than a bare timeout.
    if (budget.signal.aborted && !(signal?.aborted ?? false)) {
      return {
        message: definition.label + ' 的刷新在 ' + timeoutMs + ' 毫秒内没有返回；线路仍在刷新，卡片读到的是它上一次的快照。'
          + ' (The refresh did not answer within the budget; the line is still refreshing.)',
        stillRunning: true,
      }
    }
    return { message: reasonOf(error, definition.label, timeoutMs), stillRunning: false }
  } finally {
    budget.dispose()
  }
}

function withDeadline(fetchFn: typeof fetch, signal: AbortSignal): typeof fetch {
  type Input = Parameters<typeof fetch>[0]
  const boundedFetch = async (input: Input, init?: RequestInit): Promise<Response> =>
    await fetchFn(input, init === undefined ? { signal } : { ...init, signal: init.signal ?? signal })
  return boundedFetch as typeof fetch
}

type Gate = <T>(work: () => Promise<T>) => Promise<T>

function gateOf(limit: number): Gate {
  let active = 0
  const waiting: Array<() => void> = []
  return async function run<T>(work: () => Promise<T>): Promise<T> {
    if (active < limit) active += 1
    else await new Promise<void>((resolve) => waiting.push(resolve))
    try {
      return await work()
    } finally {
      const next = waiting.shift()
      if (next === undefined) active -= 1
      else next()
    }
  }
}

interface CachedAccountQuota {
  at: number
  reading: LineAccountQuotaReading | null
}

function lifetimeOf(entry: CachedAccountQuota, runtime: AccountQuotaRuntime): number {
  return entry.reading === null ? runtime.failureCacheMs : runtime.cacheMs
}

interface AccountQuotaRuntime {
  readonly readers: Readonly<Record<string, LineAccountQuotaReader | undefined>>
  readonly cache: Map<string, CachedAccountQuota>
  readonly pending: Map<string, Promise<LineAccountQuotaReading | null>>
  readonly gate: Gate
  readonly cacheMs: number
  readonly failureCacheMs: number
  readonly timeoutMs: number
  readonly wholeBudgetMs: number
  readonly maxAccounts: number
}

async function readOneAccountQuota(
  definition: LineDefinition,
  accountId: string,
  credentialFor: (accountId: string, fetchFn: typeof fetch) => Promise<unknown>,
  reader: LineAccountQuotaReader,
  fetchFn: typeof fetch,
  runtime: AccountQuotaRuntime,
  signal?: AbortSignal,
): Promise<LineAccountQuotaReading | null> {
  const budget = budgetOf(runtime.timeoutMs, signal)
  const client = withDeadline(fetchFn, budget.signal)
  try {
    return await bounded((async (): Promise<LineAccountQuotaReading | null> => {
      const credentials = await credentialFor(accountId, client)
      const reading = await reader(credentials, { accountId, fetchFn: client })
      // A reading that states no share is not a reading: the contract's null
      // means "nobody measured this", and a row with a reset but no bar would
      // be a half-known fact drawn as if it were whole.
      if (reading === null || reading.usedPercent === null || !Number.isFinite(reading.usedPercent)) return null
      const resetsAt = reading.resetsAt !== null && Number.isFinite(reading.resetsAt) ? reading.resetsAt : null
      return {
        usedPercent: clampPercent(reading.usedPercent),
        resetsAt,
        // Carried through rather than rebuilt from the bar: the list is the
        // line's own answer about this account, and dropping it here would be
        // the one place a read window list silently became an empty one.
        windows: Array.isArray(reading.windows) ? reading.windows : [],
      }
    })(), runtime.timeoutMs, definition.label)
  } catch {
    // The row keeps the pool's own snapshot, the card keeps its error field
    // empty, and every other row is untouched: a per-account reading is
    // decoration on a row that is already complete without it.
    return null
  } finally {
    budget.dispose()
  }
}

interface AccountQuotaFacts {
  hooked: boolean
  readings: Map<string, LineAccountQuotaReading | null>
}

function accountsForReading(
  accounts: readonly PoolAccountSummaryDto[],
  limit: number,
): PoolAccountSummaryDto[] {
  const ordered = [...accounts].sort((left, right) => {
    const primary = (right.isPrimary ? 1 : 0) - (left.isPrimary ? 1 : 0)
    if (primary !== 0) return primary
    // Newest first; an account that was never used sorts last.
    return (right.lastUsedAt ?? 0) - (left.lastUsedAt ?? 0)
  })
  return limit > 0 ? ordered.slice(0, limit) : ordered
}

const STAGE_BUDGET_SPENT = Symbol('per-account stage budget spent')

function whenSpent(signal: AbortSignal): Promise<typeof STAGE_BUDGET_SPENT> {
  return new Promise<typeof STAGE_BUDGET_SPENT>((resolve) => {
    if (signal.aborted) {
      resolve(STAGE_BUDGET_SPENT)
      return
    }
    signal.addEventListener('abort', () => resolve(STAGE_BUDGET_SPENT), { once: true })
  })
}

async function readAccountQuotas(
  definition: LineDefinition,
  pool: PoolFacts,
  source: LineAccountSource | undefined,
  runtime: AccountQuotaRuntime,
  fetchFn: typeof fetch,
  signal?: AbortSignal,
): Promise<AccountQuotaFacts> {
  const readings = new Map<string, LineAccountQuotaReading | null>()
  const reader = runtime.readers[definition.id]
  const credentialFor = source?.getFreshCredential
  const hooked = reader !== undefined && credentialFor !== undefined
  if (reader === undefined || credentialFor === undefined || pool.accounts.length === 0) return { hooked, readings }
  const now = Date.now()
  for (const [key, entry] of runtime.cache) {
    if (now - entry.at >= lifetimeOf(entry, runtime)) runtime.cache.delete(key)
  }
  // Read the cheap rows and skip the rest: a line with hundreds of accounts would
  // otherwise open one credential lookup and one upstream request per row on every
  // poll, and the rows past the first few could never be reached before the stage
  // budget closed anyway. The cap is applied to the ORDERING, not to the answer:
  // every account still gets a row, it just keeps its blank instead of queueing.
  const selected = accountsForReading(pool.accounts, runtime.maxAccounts)
  // ONE deadline for the whole stage. The per-account budget below still bounds a
  // single row; this bounds the SUM, so the card costs 6 s rather than
  // ceil(accounts / concurrency) × 5 s however many accounts the pool holds.
  const stage = runtime.wholeBudgetMs > 0 ? budgetOf(runtime.wholeBudgetMs, signal) : null
  const spent = stage === null ? null : whenSpent(stage.signal)
  // Bound to the pool it came from, once: the resolver is the kernel's method, and
  // a detached call would lose the `this` its own pool state lives on.
  const credentialed = credentialFor.bind(source)
  try {
    await Promise.all(selected.map(async (account) => {
      const key = definition.id + '\u0000' + account.id
      const cached = runtime.cache.get(key)
      if (cached !== undefined && now - cached.at < lifetimeOf(cached, runtime)) {
        readings.set(account.id, cached.reading)
        return
      }
      let flight = runtime.pending.get(key)
      if (flight === undefined) {
        // The row's own budget, but handed the STAGE's signal as its caller — so a
        // read the stage abandoned is cancelled rather than left holding a slot.
        flight = runtime.gate(async () => await readOneAccountQuota(
          definition, account.id, credentialed, reader, fetchFn, runtime, stage?.signal ?? signal,
        ))
        runtime.pending.set(key, flight)
        const settle = (): void => {
          if (runtime.pending.get(key) === flight) runtime.pending.delete(key)
        }
        void flight.then(settle, settle)
      }
      const reading = spent === null ? await flight : await Promise.race([flight, spent])
      // The stage closed under this row. It is NOT a failure and must not be
      // remembered as one: leaving the cache untouched is what makes the next read
      // (or a manual refresh) try this account again, while the row itself keeps
      // its blank — `usedPercent: null`, no window list, no card error.
      if (reading === STAGE_BUDGET_SPENT) return
      runtime.cache.set(key, { at: Date.now(), reading })
      readings.set(account.id, reading)
    }))
  } finally {
    stage?.dispose()
  }
  return { hooked, readings }
}

interface PoolFacts {
  installed: boolean
  accounts: PoolAccountSummaryDto[]
  activeAccountId: string | null
  strategy: AccountRotationStrategy
  error: string | null
}

async function readPool(
  pool: LineAccountSource | undefined,
  definition: LineDefinition,
  timeoutMs: number,
): Promise<PoolFacts> {
  if (pool === undefined) {
    return { installed: false, accounts: [], activeAccountId: null, strategy: 'sequential', error: null }
  }
  const listTask = bounded(pool.listAccounts(), timeoutMs, definition.label)
  const documentTask = pool.read === undefined
    ? Promise.resolve(undefined as unknown)
    : bounded(pool.read(), timeoutMs, definition.label)
  const [list, document] = await Promise.allSettled([listTask, documentTask])
  const accounts = list.status === 'fulfilled' ? list.value : []
  const failure = list.status === 'rejected'
    ? reasonOf(list.reason, definition.label, timeoutMs)
    : document.status === 'rejected' ? reasonOf(document.reason, definition.label, timeoutMs) : null
  const record = document.status === 'fulfilled' ? asRecord(document.value) : null
  const primary = accounts.find((account) => account.isPrimary === true)
  const statedActive = nonEmpty(typeof record?.activeAccountId === 'string' ? record.activeAccountId : null)
  return {
    installed: true,
    accounts,
    // A pool that never promoted an account (a single-credential install
    // projected as a row) still resolves to its primary row.
    activeAccountId: statedActive ?? primary?.id ?? null,
    strategy: normalizeStrategy(record?.rotationStrategy),
    error: failure,
  }
}

function accountRow(
  account: PoolAccountSummaryDto,
  reading?: LineAccountQuotaReading | null,
  hooked = false,
): LineCardAccount {
  const window = account.quota?.windows[0]
  // The hook's reading wins when it stated a share: it was made FOR this
  // account within the last minute, while the pool's snapshot describes the
  // single account that happened to be read. Its reset is preferred, but the
  // pool's is kept when the reader stated none — same account, same window, and
  // a bar with a known reset is more use than a bar with a gap beside it.
  const own = reading === null || reading === undefined ? null : reading
  const ownUsed = own === null || own.usedPercent === null ? null : clampPercent(own.usedPercent)
  return {
    id: account.id,
    // Never blank: a row without a name is unclickable in a list.
    label: nonEmpty(account.alias) ?? nonEmpty(account.email) ?? account.id,
    email: account.email ?? null,
    primary: account.isPrimary === true,
    plan: account.planLabel ?? null,
    cooldownUntil: account.cooldownUntil ?? null,
    authStatus: account.authStatus ?? null,
    // The account's own newest reading, not the line-level one: quota follows
    // the account, and a row showing another account's meter answers a
    // question nobody asked.
    usedPercent: ownUsed ?? (window === undefined ? null : clampPercent(window.usedPercent)),
    resetsAt: ownUsed === null ? window?.resetsAt ?? null : own?.resetsAt ?? window?.resetsAt ?? null,
    // Present ONLY where a per-account read is in force. `[]` there is a
    // measurement ("asked, found nothing"), while omitting the key is the honest
    // statement about a line that is never asked — and a card that drew both the
    // same way would report a read nobody made.
    ...(hooked ? { windows: own?.windows ?? [] } : {}),
  }
}

async function readCard(
  definition: LineDefinition,
  options: LineRegistryOptions,
  quota: AccountQuotaRuntime,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<LineCardData> {
  const source = options.pools[definition.id]
  const statusTask = readStatus(definition, options, timeoutMs, signal)
  // The account half first: the per-account reads need the rows to know which
  // accounts exist, and both of the other two run while it answers, so the card
  // still costs one budget rather than two.
  const pool = await readPool(source, definition, timeoutMs)
  const [status, accountQuotas] = await Promise.all([
    statusTask,
    readAccountQuotas(definition, pool, source, quota, options.fetchFn ?? fetch, signal),
  ])
  const facts: LineQuotaFacts | null = 'error' in status ? null : definition.normalize(status.value)
  const transportError = 'error' in status ? status.error : null
  const primary = pool.accounts.find((account) => account.id === pool.activeAccountId)
    ?? pool.accounts.find((account) => account.isPrimary === true)
    ?? pool.accounts[0]
  return {
    line: definition.id,
    label: definition.label,
    // Either authority saying "a credential exists" is enough. The line's own
    // verdict describes the credential that served its LAST upstream call
    // (one that just got a 401 reads as signed out), while a pool row that is
    // not marked unusable describes whether the line CAN serve at all — and a
    // line with a routable account has not signed out, it failed once.
    signedIn: facts?.signedIn === true
      || pool.accounts.some((account) => account.authStatus === undefined || account.authStatus === 'ok'),
    installed: pool.installed,
    planLabel: facts?.planLabel ?? null,
    // The line's own label first: it is the one place a masked address is
    // stated, and a card then shows exactly what the settings page shows.
    accountLabel: facts?.accountLabel ?? nonEmpty(primary?.email) ?? null,
    accounts: pool.accounts.map((account) => accountRow(
      account,
      accountQuotas.readings.get(account.id),
      accountQuotas.hooked,
    )),
    activeAccountId: pool.activeAccountId ?? primary?.id ?? null,
    strategy: pool.strategy,
    quota: facts?.quota ?? null,
    error: transportError ?? facts?.error ?? pool.error,
  }
}

export function createLineRegistry(options: LineRegistryOptions): LineRegistry {
  const definitions = options.definitions ?? LINE_DEFINITIONS
  const timeoutMs = options.timeoutMs ?? LINE_HTTP_TIMEOUT_MS
  // Built once, here: the readers, the cache and the gate belong to ONE registry
  // instance, so dropping the provider that built it drops all three.
  const accountQuota: AccountQuotaRuntime = {
    readers: createAccountQuotaReaders(options.accountQuotaClients),
    cache: new Map<string, CachedAccountQuota>(),
    pending: new Map<string, Promise<LineAccountQuotaReading | null>>(),
    gate: gateOf(LINE_ACCOUNT_QUOTA_CONCURRENCY),
    cacheMs: options.accountQuotaCacheMs ?? LINE_ACCOUNT_QUOTA_CACHE_MS,
    failureCacheMs: options.accountQuotaFailureCacheMs ?? LINE_ACCOUNT_QUOTA_FAILURE_CACHE_MS,
    timeoutMs: options.accountQuotaTimeoutMs ?? LINE_ACCOUNT_QUOTA_TIMEOUT_MS,
    wholeBudgetMs: options.accountQuotaWholeBudgetMs ?? LINE_ACCOUNT_QUOTA_WHOLE_BUDGET_MS,
    maxAccounts: options.accountQuotaMaxAccounts ?? LINE_ACCOUNT_QUOTA_MAX_ACCOUNTS,
  }
  const byId = new Map(definitions.map((definition) => [definition.id, definition]))
  const definitionOf = (line: string): LineDefinition => {
    const found = byId.get(line)
    if (found !== undefined) return found
    throw new Error(
      '未知线路「' + line + '」：这个注册表里没有它。'
      + ' (Unknown line "' + line + '"; known lines: ' + definitions.map((entry) => entry.id).join(', ') + '.)',
    )
  }
  const poolOf = (definition: LineDefinition): LineAccountSource | undefined => options.pools[definition.id]
  return {
    definitions,
    ids: () => definitions.map((definition) => definition.id),
    read: async (line, signal) => await readCard(definitionOf(line), options, accountQuota, timeoutMs, signal),
    refresh: async (line, signal) => {
      const definition = definitionOf(line)
      const outcome = await postRefresh(definition, options, timeoutMs, signal)
      const card = await readCard(definition, options, accountQuota, timeoutMs, signal)
      // A refresh that failed but left a readable snapshot keeps the snapshot:
      // what the card shows is still true, it is just not newer. Only a card
      // with nothing to draw and no other reason gets the refresh failure.
      if (outcome === null) return card
      if (outcome.stillRunning && card.quota !== null) {
        // Our budget expired, not the line's work: say so, because the snapshot
        // is the previous one and a card that claimed otherwise would be wrong.
        return { ...card, quota: { ...card.quota, refreshing: true } }
      }
      return card.quota !== null || card.error !== null ? card : { ...card, error: outcome.message }
    },
    switchAccount: async (line, accountId, signal) => {
      const definition = definitionOf(line)
      const pool = poolOf(definition)
      if (pool === undefined) {
        throw new Error('「' + definition.label + '」的账号池未安装，没有可切换的账号。 (This line has no account pool.)')
      }
      // setPrimary writes nothing for an unknown id, which would report a
      // switch that never happened; refuse here instead of silently doing
      // nothing.
      const accounts = await pool.listAccounts()
      if (!accounts.some((account) => account.id === accountId)) {
        throw new Error('未知账号「' + accountId + '」：「' + definition.label + '」的号池里没有这个 id。 (Unknown account.)')
      }
      await pool.setPrimary(accountId)
      // Quota follows the account, so the card is re-read whole rather than
      // patched: the windows now belong to a different credential.
      return await readCard(definition, options, accountQuota, timeoutMs, signal)
    },
    changeStrategy: async (line, strategy, signal) => {
      const definition = definitionOf(line)
      const pool = poolOf(definition)
      if (pool === undefined) {
        throw new Error('「' + definition.label + '」的账号池未安装，没有可调整的轮换策略。 (This line has no account pool.)')
      }
      const match = ROTATION_STRATEGIES.find((candidate) => candidate === strategy)
      if (match === undefined) {
        throw new Error(
          '轮换策略只能是 ' + ROTATION_STRATEGIES.join(' / ') + ' 之一，收到的不是其中之一。'
          + ' (The rotation strategy must be one of ' + ROTATION_STRATEGIES.join(', ') + '.)',
        )
      }
      await pool.setStrategy(match)
      return await readCard(definition, options, accountQuota, timeoutMs, signal)
    },
  }
}

export function lineOfProps(props: unknown): string {
  const record = asRecord(props)
  const line = nonEmpty(typeof record?.line === 'string' ? record.line : null)
  if (line === null) {
    throw new Error(
      '这张卡片没有 line 属性：line-card 数据源需要 props.line 指明读哪条线路。'
      + ' (This card states no "line" prop; the line-card data source needs one.)',
    )
  }
  return line
}
