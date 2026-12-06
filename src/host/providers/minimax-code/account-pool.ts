
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isDeepStrictEqual } from 'node:util'
import { dshHomeDir } from '../../common/home.ts'
import {
  AccountPoolCore,
  normalizeRotationStrategy,
  type AccountPoolHooks,
  type PoolAccountShape,
  type PoolData,
} from '../../common/account-pool.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { CredentialStore } from '../../infra/storage/token-store.ts'
import {
  MinimaxCodeCredentialStore,
  credentialIsFresh,
  credentialNeedsRefresh,
  minimaxCodeCredentialAdvancedPast,
  minimaxCodeSameCredentialSession,
  parseMinimaxCodeCredentials,
  rotateMinimaxCodeCredential,
  type MinimaxCodeCredentialSource,
  type MinimaxCodeCredentials,
} from './token-store.ts'
import {
  MinimaxCodeUnauthorizedError,
  isRefreshTokenRejected,
  refreshAccessToken,
} from './oauth.ts'
import { getCachedQuotaFor } from './client.ts'
import { poolQuota, quotaWindow } from '../../common/account-quota.ts'
import { PROVIDER_ID, isRegion } from './types.ts'
import type { MinimaxCodeRegion, MinimaxCodeQuota, MinimaxCodeQuotaWindow } from '../../../shared/minimax-code-contracts.ts'
import type {
  AccountAuthStatus,
  AccountRotationStrategy,
  PoolAccountQuotaDto,
  PoolAccountQuotaWindowDto,
  PoolAccountSummaryDto,
} from '../../../shared/account-pool-contracts.ts'

/**
 * One pooled account; the credential travels whole so the pool can persist it.
 */
export interface MinimaxCodePoolAccount extends PoolAccountShape<MinimaxCodeCredentials> {
  /** Region the credential was issued in; decides every host this account uses. */
  region: MinimaxCodeRegion
  /**
   * Credential owner: the desktop app auth.json (adopted, never deletable) or this plugin own file.
   */
  source: MinimaxCodeCredentialSource
  email?: string
  planName?: string
}

export interface MinimaxCodeAccountSummaryDto extends PoolAccountSummaryDto {
  region?: MinimaxCodeRegion
  source?: MinimaxCodeCredentialSource
  /** Credential generation; diagnostics for two-sided refresh contention with the app. */
  generation?: number
}

/**
 * Encrypted pool file separate from the native auth.json, which holds one app-owned session per region.
 */
export function minimaxCodePoolPath(): string {
  return path.join(dshHomeDir(), 'storages', 'minimax-code-pool.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function optionalString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw new Error('MiniMax Code pool account field is invalid')
  return value
}

/**
 * Read allowlisted display claims from the JWT opportunistically; malformed tokens yield nothing.
 * The token itself never leaves this function or reaches the pool file.
 */
function claimDisplayFacts(accessToken: string): { email?: string; planName?: string } {
  const segments = accessToken.split('.')
  if (segments.length !== 3) return {}
  const payload = segments[1]
  if (payload === undefined || payload === '') return {}
  let claims: unknown
  try {
    claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown
  } catch {
    return {}
  }
  if (!isRecord(claims)) return {}
  const str = (value: unknown): string | undefined => (
    typeof value === 'string' && value !== '' ? value : undefined
  )
  return {
    // Accept `preferred_username` only when email-shaped; the card labels this field as email.
    email: str(claims.email)
      ?? (str(claims.preferred_username)?.includes('@') === true ? str(claims.preferred_username) : undefined),
    planName: str(claims.plan) ?? str(claims.plan_name) ?? str(claims.planName) ?? str(claims.tier),
  }
}

function displayFacts(credentials: MinimaxCodeCredentials): { email?: string; planName?: string } {
  return claimDisplayFacts(credentials.accessToken)
}

/**
 * Project one credential into a pooled account, shared by fresh sign-ins and the legacy account path.
 */
function projectAccount(input: {
  id: string
  alias: string
  credentials: MinimaxCodeCredentials
  addedAt: number
  isPrimary: boolean
  display?: { email?: string; planName?: string }
}): MinimaxCodePoolAccount {
  const facts = input.display ?? displayFacts(input.credentials)
  return {
    id: input.id,
    alias: input.alias,
    credentials: input.credentials,
    addedAt: input.addedAt,
    isPrimary: input.isPrimary,
    // Read region from the credential; a row disagreeing with it would target the wrong hosts.
    region: input.credentials.region,
    source: input.credentials.source,
    ...(facts.email === undefined ? {} : { email: facts.email }),
    ...(facts.planName === undefined ? {} : { planName: facts.planName }),
  }
}

/**
 * Whether a row carries an auth failure the card would render.
 */
function isMarkedFailed(account: { authStatus?: AccountAuthStatus }): boolean {
  return account.authStatus !== undefined && account.authStatus !== 'ok'
}

function defaultAliasFor(credentials: MinimaxCodeCredentials, position: number): string {
  const email = displayFacts(credentials).email
  if (email !== undefined) return email
  const suffix = credentials.source === 'minimax-native' ? '桌面端' : '账号 ' + position
  return 'MiniMax Code · ' + credentials.region + ' · ' + suffix
}

/**
 * Stable account identity: native record key, or the sign-in epoch for plugin credentials;
 * tokens rotate and cannot identify an account. No identity means a new account.
 */
export function minimaxCodePoolIdentity(credentials: MinimaxCodeCredentials): string | undefined {
  if (credentials.recordKey !== null && credentials.recordKey !== '') {
    return 'native:' + credentials.region + ':' + credentials.recordKey
  }
  if (credentials.loginEpoch !== '') {
    return 'signin:' + credentials.region + ':' + credentials.loginEpoch
  }
  return undefined
}

/**
 * Validate one pool document through the store validator, restoring source, record key and build environment
 * so a native account is never relabelled as plugin-owned.
 */
export function parseMinimaxCodePoolData(value: unknown): PoolData<MinimaxCodePoolAccount> {
  if (!isRecord(value)) throw new Error('MiniMax Code pool payload is invalid')
  const record = value
  const accounts: MinimaxCodePoolAccount[] = []
  for (const item of Array.isArray(record.accounts) ? record.accounts : []) {
    if (!isRecord(item)) continue
    if (typeof item.id !== 'string') continue
    const rawCredentials = isRecord(item.credentials) ? item.credentials : {}
    const region = isRegion(item.region)
      ? item.region
      : (isRegion(rawCredentials.region) ? rawCredentials.region : 'cn')
    let credentials: MinimaxCodeCredentials
    try {
      credentials = parseMinimaxCodeCredentials(item.credentials, {
        region,
        buildEnv: typeof rawCredentials.buildEnv === 'string' ? rawCredentials.buildEnv : undefined,
        recordKey: typeof rawCredentials.recordKey === 'string' ? rawCredentials.recordKey : null,
        source: item.source === 'minimax-native' || rawCredentials.source === 'minimax-native'
          ? 'minimax-native'
          : 'file',
      })
    } catch {
      // Drop an unreadable row rather than failing the whole pool; that account can be adopted or signed in again.
      continue
    }
    const account = projectAccount({
      id: item.id,
      alias: typeof item.alias === 'string' ? item.alias : defaultAliasFor(credentials, accounts.length + 1),
      credentials,
      addedAt: typeof item.addedAt === 'number' ? item.addedAt : Date.now(),
      isPrimary: item.isPrimary === true,
    })
    // Stored display facts win over facts re-derived from the token.
    const email = optionalString(item, 'email') ?? account.email
    const planName = optionalString(item, 'planName') ?? account.planName
    if (email !== undefined) account.email = email
    if (planName !== undefined) account.planName = planName
    if (typeof item.lastUsedAt === 'number') account.lastUsedAt = item.lastUsedAt
    if (typeof item.cooldownUntil === 'number') account.cooldownUntil = item.cooldownUntil
    if (typeof item.cooldownReason === 'string') account.cooldownReason = item.cooldownReason
    if (item.authStatus === 'expired' || item.authStatus === 'invalid') account.authStatus = item.authStatus
    if (typeof item.authFailedReason === 'string') account.authFailedReason = item.authFailedReason
    accounts.push(account)
  }
  const result: PoolData<MinimaxCodePoolAccount> = {
    version: 1,
    rotationStrategy: normalizeRotationStrategy(record.rotationStrategy),
    accounts,
  }
  if (typeof record.activeAccountId === 'string') result.activeAccountId = record.activeAccountId
  return result
}

export interface MinimaxCodeAccountPoolOptions {
  /**
   * Credential store the pool reads the native sign-in through and mirrors its primary account into.
   */
  store?: MinimaxCodeCredentialStore
  backend?: CredentialStore<PoolData<MinimaxCodePoolAccount>>
  maxAccounts?: number
}

/**
 * Nominal 5-hour and weekly window labels, so the shared card can name an unlabeled window by length.
 */
const WINDOW_MINUTES: Record<MinimaxCodeQuotaWindow['key'], number> = {
  interval: 300,
  weekly: 10_080,
}

/**
 * Map cached quota into the card shape by window length; unmeasured or unlimited windows are dropped
 * rather than drawn as an empty or 0% bar.
 */
export function minimaxCodePoolQuota(quota: MinimaxCodeQuota | null | undefined): PoolAccountQuotaDto | undefined {
  if (quota === null || quota === undefined) return undefined
  const windows: Array<PoolAccountQuotaWindowDto | null> = quota.windows === undefined || quota.windows.length === 0
    // A single-figure snapshot cannot claim a window length, so it stays unlabeled.
    ? [quotaWindow('', quota.usedPercent, { resetsAt: quota.resetsAtMs })]
    : quota.windows.map((window) => quotaWindow('', window.usedPercent, {
      windowDurationMins: WINDOW_MINUTES[window.key],
      resetsAt: window.resetsAtMs,
    }))
  return poolQuota(quota.fetchedAtMs, windows)
}

/**
 * Account pool for this line; adopted native credentials are never owned or deleted.
 */
export class MinimaxCodeAccountPool extends AccountPoolCore<
  MinimaxCodeCredentials,
  MinimaxCodePoolAccount,
  MinimaxCodeAccountSummaryDto
> {
  // Explicit fields because Node type-stripping rejects constructor parameter properties.
  private readonly store: MinimaxCodeCredentialStore

  constructor(options: MinimaxCodeAccountPoolOptions = {}) {
    const store = options.store ?? new MinimaxCodeCredentialStore()
    const hooks: AccountPoolHooks<
      MinimaxCodeCredentials,
      MinimaxCodePoolAccount,
      MinimaxCodeAccountSummaryDto
    > = {
      providerId: PROVIDER_ID,
      displayName: 'MiniMax Code',
      poolFile: minimaxCodePoolPath(),
      keychainService: 'dsh-minimax-code-pool',
      parsePoolData: parseMinimaxCodePoolData,
      // Identity, never a token: both tokens rotate.
      dedupeKey: minimaxCodePoolIdentity,
      defaultAlias: defaultAliasFor,
      createAccount: ({ id, alias, credentials, addedAt, isPrimary }) => projectAccount({
        id,
        alias,
        credentials,
        addedAt,
        isPrimary,
      }),
      expiresAt: (credentials) => credentials.expiresAtMs,
      // Renew before the service can refuse, avoiding the last-minute window that races concurrent rotations.
      needsRefresh: (credentials, now) => credentialNeedsRefresh(credentials, now),
      refresh: async (credentials, fetchFn) => {
        // All rotations of one session join the store registry; the refresh token is single-use.
        const rotation = await rotateMinimaxCodeCredential(store, credentials, async () => {
          // Refresh against this account own region; the other region would refuse or return another account.
          const token = await refreshAccessToken(credentials.refreshToken, {
            fetchFn,
            region: credentials.region,
          })
          const next: MinimaxCodeCredentials = {
            ...credentials,
            accessToken: token.accessToken,
            // An omitted refresh token means the service kept the old one; storing empty would strand the next rotation.
            refreshToken: token.refreshToken === '' ? credentials.refreshToken : token.refreshToken,
            tokenType: token.tokenType,
            expiresAtMs: token.expiresAtMs,
            // Advance the app own generation counter with the new credential.
            generation: credentials.generation + 1,
            seenAt: Date.now(),
          }
          // Write native rotations back atomically so the desktop app never holds a spent token;
          // plugin-owned credentials are left to the pool and mirror.
          if (next.source === 'minimax-native' && next.recordKey !== null) {
            await store.write(next).catch(() => undefined)
          }
          return next
        })
        // A successful rotation clears the false auth failure that kept the account out of rotation.
        return rotation.credentials
      },
      // A final refresh failure marks the account expired; transient failures leave it untouched.
      refreshFailureStatus: (error) => (error instanceof MinimaxCodeUnauthorizedError ? 'expired' : undefined),
      // Routing stops for a rejected token; the token layer records the verdict.
      authRejectedReason: (credentials) => (isRefreshTokenRejected(credentials.refreshToken)
        ? 'MiniMax Code 已拒绝该账号的刷新令牌，需要重新登录。'
        : undefined),
      // Project the pre-pool credential when the pool is empty, so an existing sign-in is visible.
      legacyAccount: async () => {
        const stored = await store.read()
        if (stored === null) return null
        return projectAccount({
          id: 'acc_primary',
          alias: defaultAliasFor(stored, 1),
          credentials: stored,
          addedAt: Date.now(),
          isPrimary: true,
        })
      },
      // Mirror deletion removes only the plugin file; the desktop app auth.json stays outside its reach.
      mirrorPrimary: async (credentials) => {
        if (credentials === null) {
          await store.delete()
          return
        }
        await store.write(credentials)
      },
      extendSummary: (account, base) => {
        const source = account.source ?? account.credentials.source
        const email = account.email ?? displayFacts(account.credentials).email
        const planName = account.planName ?? displayFacts(account.credentials).planName
        // Keep the core-derived account state; rebuilding it would drop expired markers and cooldowns.
        return {
          ...base,
          region: account.region ?? account.credentials.region,
          source,
          generation: account.credentials.generation,
          // Only plugin-signed-in accounts are removable; deleting an adopted account would delete the app session.
          removable: source === 'file',
          ...(email === undefined ? {} : { email }),
          ...(planName === undefined ? {} : { planName, planLabel: planName }),
          // Use this account own newest quota snapshot; building the card never triggers a network read.
          ...(() => {
            const quota = minimaxCodePoolQuota(getCachedQuotaFor(account.id))
            return quota === undefined ? {} : { quota }
          })(),
        }
      },
      // Adopt the desktop app newer session copy instead of spending a token it already rotated.
      liveCredentialsFor: (account) => this.nativeAuthority(account),
      emptyMessage: 'Not signed in to MiniMax Code. Sign in with the MiniMax Code app, or add an account from Settings > MiniMax Code.',
      ...(options.backend === undefined ? {} : { backend: options.backend }),
      ...(options.maxAccounts === undefined ? {} : { maxAccounts: options.maxAccounts }),
    }
    super(hooks)
    this.store = store
  }

  /**
   * Account summaries with stale auth failures healed against the credential currently in force.
   */
  override async listAccounts(): Promise<MinimaxCodeAccountSummaryDto[]> {
    const summaries = await super.listAccounts()
    if (!summaries.some(isMarkedFailed)) return summaries
    await this.healStaleAuthFailures().catch(() => undefined)
    return await super.listAccounts()
  }

  /**
   * Select an account and heal a stale auth failure first, so the next request routes normally.
   * The same marker otherwise makes a healthy single-account pool look signed out.
   */
  override async getEffectiveAccount(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ account: MinimaxCodePoolAccount; credentials: MinimaxCodeCredentials }> {
    const data = await this.read()
    if (data.accounts.some(isMarkedFailed)) {
      await this.healStaleAuthFailures(data).catch(() => undefined)
    }
    return await super.getEffectiveAccount(excludeIds, fetchFn)
  }

  /**
   * Clear an expired marker only when the stored credential has moved past the refused generation;
   * a row still holding the refused token keeps its marker.
   */
  private async healStaleAuthFailures(current?: PoolData<MinimaxCodePoolAccount>): Promise<boolean> {
    const data = current ?? await this.read()
    const failedAccounts = data.accounts.filter(isMarkedFailed)
    if (failedAccounts.length === 0) return false
    const targets = new Map(
      failedAccounts.map((account) => [
        account.id,
        { credentials: account.credentials, authStatus: account.authStatus },
      ]),
    )
    const live = await this.store.read().catch(() => null)
    if (live === null) return false
    return await this.updatePool((draft) => {
      let changed = false
      for (const account of draft.accounts) {
        const expected = targets.get(account.id)
        if (!expected) continue
        if (account.authStatus !== expected.authStatus) continue
        if (!isDeepStrictEqual(account.credentials, expected.credentials)) continue
        if (!minimaxCodeSameCredentialSession(live, account.credentials)) continue
        if (!minimaxCodeCredentialAdvancedPast(live, account.credentials)) continue

        account.authStatus = undefined
        account.authFailedReason = undefined
        account.credentials = live
        changed = true
      }
      return changed
    })
  }

  /**
   * Select the account and credential for a usage read without an upstream request;
   * rotation and refresh still come from the pool core.
   */
  async getQuotaReadTarget(fetchFn: typeof fetch = fetch): Promise<{ accountId: string; credentials: MinimaxCodeCredentials }> {
    const data = await this.read()
    const target = data.accounts.find((account) => account.id === data.activeAccountId)
      ?? data.accounts.find((account) => account.isPrimary)
      ?? data.accounts[0]
    if (target === undefined) {
      // Empty pool: ask the core for the credential so callers get the usual error.
      await this.getFreshCredential(undefined, fetchFn)
      throw new Error('MiniMax Code 号池中没有账号。')
    }
    return { accountId: target.id, credentials: await this.getFreshCredential(target.id, fetchFn) }
  }

  /**
   * Pick the credential for the next request; callers must use its region and record key.
   * getEffectiveAccount below performs the early refresh and write-back.
   */
  async getEffectiveCredential(
    excludeIds?: ReadonlySet<string>,
    fetchFn: typeof fetch = fetch,
  ): Promise<{ account: MinimaxCodePoolAccount; credentials: MinimaxCodeCredentials }> {
    const effective = await this.getEffectiveAccount(excludeIds, fetchFn)
    const live = await this.liveNativeCredential(effective.account)
    if (live === null) return effective
    if (live.accessToken !== effective.credentials.accessToken) {
      // Remember the desktop app current token so the pool copy does not go stale between requests.
      const updated = await this.updateAccountCredentials(
        effective.account.id,
        live,
        effective.credentials,
      ).catch(() => undefined)
      if (updated) {
        return { account: updated, credentials: updated.credentials }
      }
    }
    return { account: effective.account, credentials: live }
  }

  /**
   * Read the desktop app current copy only when it is the same record slot and has advanced past the row.
   */
  private async liveNativeCredential(
    account: MinimaxCodePoolAccount,
  ): Promise<MinimaxCodeCredentials | null> {
    const found = await this.nativeAuthority(account)
    return found === null || !found.advanced ? null : found.credentials
  }

  /**
   * Return the app current copy when it advanced; an expired file is not newer authority.
   */
  private async nativeAuthority(
    account: MinimaxCodePoolAccount,
  ): Promise<{ credentials: MinimaxCodeCredentials; advanced: boolean } | null> {
    if (account.source !== 'minimax-native') return null
    const recordKey = account.credentials.recordKey
    if (recordKey === null || recordKey === '') return null
    const stored = await this.store.read().catch(() => null)
    if (stored === null || stored.source !== 'minimax-native') return null
    if (stored.recordKey !== recordKey || stored.region !== account.credentials.region) return null
    if (!credentialIsFresh(stored)) return null
    return { credentials: stored, advanced: stored.refreshToken !== account.credentials.refreshToken }
  }

  /**
   * Adopt the current desktop app sign-in as its own pooled account; adopting twice updates the same row.
   */
  async adoptNativeAccount(alias?: string): Promise<MinimaxCodePoolAccount> {
    const { credentials, source } = await this.store.readWithProvenance()
    if (credentials === null || source !== 'minimax-native') {
      throw new Error('MiniMax Code 桌面端当前没有可导入的登录态。')
    }
    return this.addAccount(credentials, alias)
  }

  /**
   * Refuse to delete an adopted native account; removing it would sign the user out of MiniMax Code.
   */
  protected override deleteAccountFromPool(data: PoolData<MinimaxCodePoolAccount>, accountId: string): void {
    const target = data.accounts.find((account) => account.id === accountId)
    if (target?.source === 'minimax-native') {
      throw new Error('该账号来自 MiniMax Code 桌面端（~/.minimax/auth），本插件只能读取和续期，不能删除。请在 MiniMax Code 应用中退出登录。')
    }
    super.deleteAccountFromPool(data, accountId)
  }

  mirrorStore(): MinimaxCodeCredentialStore {
    return this.store
  }
}

export interface MinimaxCodePoolStatus {
  accounts: MinimaxCodeAccountSummaryDto[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
  poolInstalled: boolean
}

/**
 * Read the pool slice of the status DTO; an unreadable pool degrades to an empty account list.
 */
export async function minimaxCodePoolStatus(
  pool: MinimaxCodeAccountPool | undefined,
): Promise<MinimaxCodePoolStatus> {
  if (pool === undefined) {
    return { accounts: [], rotationStrategy: 'sequential', poolInstalled: false }
  }
  const data = await pool.read().catch(() => null)
  const accounts = await pool.listAccounts().catch(() => [])
  return {
    accounts,
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    poolInstalled: true,
  }
}



const MAX_BODY_BYTES = 64 * 1024

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'))
        request.destroy()
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try {
        resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>)
      } catch (error) {
        reject(error instanceof Error ? error : new Error('Malformed JSON request'))
      }
    })
    request.on('error', reject)
  })
}

function isStrategy(value: unknown): value is AccountRotationStrategy {
  return value === 'sequential' || value === 'round-robin' || value === 'sticky'
}

export interface MinimaxCodeAccountsRouteOptions {
  /**
   * Account mutation status reader; defaults to the pool slice.
   */
  readStatus?: () => Promise<unknown>
  /**
   * Drop per-account caches after a mutation that can change the serving account.
   */
  onAccountsChanged?: () => void
}

/**
 * Self-contained `/accounts` handler; the parent route owns the API prefix and dispatches here.
 * Every POST checks same-origin and no response carries a credential.
 */
export function createMinimaxCodeAccountsHandler(
  pool: MinimaxCodeAccountPool | undefined,
  options: MinimaxCodeAccountsRouteOptions = {},
): (request: IncomingMessage, response: ServerResponse) => Promise<void> {
  const readStatus = options.readStatus ?? (() => minimaxCodePoolStatus(pool))

  return async (request, response) => {
    const method = request.method ?? 'GET'
    try {
      if (method === 'GET') {
        // Answer reads with one shape whether or not a pool exists; poolInstalled distinguishes them.
        return sendJson(response, 200, { ok: true, value: await readStatus() })
      }
      if (method !== 'POST') {
        return sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
      }
      if (!isSameOriginMutation(request)) {
        return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
      }
      if (pool === undefined) {
        return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
      }

      const body = await readRequestJson(request)
      const action = typeof body.action === 'string' ? body.action : ''
      const accountId = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined

      if (action === 'set-primary' && accountId !== undefined) {
        await pool.setPrimary(accountId)
      } else if (action === 'set-alias' && accountId !== undefined && typeof body.alias === 'string') {
        await pool.setAlias(accountId, body.alias)
      } else if (action === 'delete' && accountId !== undefined) {
        await pool.deleteAccount(accountId)
      } else if (action === 'clear-cooldown' && accountId !== undefined) {
        await pool.clearCooldown(accountId)
      } else if (action === 'strategy' && isStrategy(body.strategy)) {
        await pool.setStrategy(body.strategy)
      } else if (action === 'relogin' && accountId !== undefined) {
        // Re-signing in clears the rejected-token marker without deleting anything.
        await pool.clearAuthFailed(accountId)
      } else if (action === 'adopt') {
        // Adopt the desktop app current sign-in; the app file is only read.
        await pool.adoptNativeAccount(typeof body.alias === 'string' ? body.alias : undefined)
      } else {
        return sendJson(response, 400, { ok: false, error: 'Unknown account action: ' + action })
      }

      options.onAccountsChanged?.()
      return sendJson(response, 200, { ok: true, value: await readStatus() })
    } catch (error) {
      return sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}
