import type { Context } from '@deepseek-ai/cordis'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  CHAT_PATH,
  DEFAULT_CONTEXT_WINDOW,
  PROVIDER_ID,
  PROVIDER_NAME,
  QUOTA_CACHE_TTL_MS,
} from './types.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  sealedCredentialDiagnostics,
  workBuddyAccountId,
  workBuddyAccountIdAliases,
  workBuddyAccountProtocolMode,
  type WorkBuddyAtRestKeyStore,
  type WorkBuddyModelSettings,
  type WorkBuddyPreferenceStore,
} from './token-store.ts'
import { hasAtRestKey } from './atrest.ts'
import { accountOutboundProduct, normalizeOutboundSetting } from './outbound-identity.ts'
import { normalizeGuardrails } from './guardrails.ts'
import {
  accountFromCredentials,
  clearCachedCatalog,
  clearCachedQuota,
  fetchAccountQuota,
  getCachedQuota,
  getCachedQuotaFor,
  loadConfigCatalog,
  refreshCredentials,
  workBuddyHeaders,
} from './client.ts'
import {
  FALLBACK_MODELS,
  defaultContextWindowFor,
  isUntouchedModelSelection,
  maxOutputTokensFor,
  modelsForRegion,
  resolveWorkBuddyModel,
  workBuddyModelCredits,
  workBuddyModelSupportsImage,
  workBuddyReasoningEfforts,
  type WorkBuddyModelEntry,
} from './model-catalog.ts'
import type {
  WorkBuddyAccountSummaryDto,
  WorkBuddyCheckinSettings,
  WorkBuddyConnectionDto,
  WorkBuddyAutomationSummary,
  WorkBuddyAutomationTaskSnapshot,
  WorkBuddyFeatureSettings,
  WorkBuddyModelProtocol,
  WorkBuddyModelOption,
  WorkBuddyWebStatus,
} from '../../../shared/workbuddy-contracts.ts'
import type { WorkBuddyCheckinService } from './checkin.ts'
import {
  WORKBUDDY_FEATURE_KEYS,
  WORKBUDDY_PROTOCOLS,
  WORKBUDDY_REASONING_EFFORTS,
  normalizeWorkBuddyFeatures,
} from '../../../shared/workbuddy-contracts.ts'
import { isAccountProtocolMode, isProtocolMode, parseAccountProtocolOverrides, parseProtocolMode, type AccountProtocolMode } from '../../../shared/protocol-preference.ts'
import { beginWebLogin, getWebLoginStatus, resetWebLogin, type WorkBuddyLoginOptions } from './oauth.ts'
import type { WorkBuddyAccountPool } from './account-pool.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { sendJson, sendMethodNotAllowed, readRequestJsonRawError as readRequestJson, readRouteOption as readOption } from '../../common/route-http.ts'
import { isRecord } from '../../common/json-utils.ts'
import { validateWorkBuddyModelRules } from './model-rules.ts'

/** Membership test for one posted reasoning level; the set is catalog-wide. */
function isWorkBuddyReasoningEffort(value: unknown): value is (typeof WORKBUDDY_REASONING_EFFORTS)[number] {
  return typeof value === 'string' && (WORKBUDDY_REASONING_EFFORTS as readonly string[]).includes(value)
}

const ROUTE_PREFIX = '/workbuddy/api'

/**
 * The selection the card should show. An unedited stored list follows the current catalog, so a
 * first run cannot hide models this account can call. An explicit edit is returned exactly as
 * stored.
 */
export function resolveEnabledModelIds(
  stored: readonly string[],
  available: readonly string[],
  enabled = true,
): string[] {
  if (!enabled) return []
  if (isUntouchedModelSelection(stored)) return [...available]
  const known = new Set(available)
  return stored.filter((id) => known.has(id))
}

/**
 * Build the model options the settings card renders. `credits` is passed through whole, every region
 * the entry carries. Trimming it to one account's region is tempting and wrong: this DTO is also read
 * with no account in hand (the harness resolves a model list before a credential is chosen), and such
 * a caller would be told nothing rather than everything.
 */
export function buildModelOptions(
  catalog: readonly WorkBuddyModelEntry[],
  available: readonly string[],
  enabledModelIds: readonly string[],
  overrides: Record<string, number>,
): WorkBuddyModelOption[] {
  const enabled = new Set(enabledModelIds)
  return available.map((id) => {
    const entry = resolveWorkBuddyModel(id, catalog)
    const defaultWindow = defaultContextWindowFor(id, catalog)
    const override = overrides[id]
    return {
      id,
      name: entry.name,
      enabled: enabled.has(id),
      defaultContextWindow: defaultWindow,
      contextWindow: typeof override === 'number' && Number.isFinite(override) && override > 0
        ? override
        : defaultWindow,
      defaultMaxTokens: maxOutputTokensFor(id, catalog),
      reasoningEfforts: [...workBuddyReasoningEfforts(id, catalog)],
      supportsImage: workBuddyModelSupportsImage(id, catalog),
      regions: [...entry.regions],
      // Key order follows the entry. An entry that published nothing — the
      // shipped fallback for an id no catalog rates, or the synthetic entry an
      // unknown id resolves to — keeps the field OFF rather than shipping `{}`.
      // the contract defines absence as "nothing usable was published", and two
      // spellings of that one fact would leave every reader testing for both.
      ...(entry.credits === undefined || Object.keys(entry.credits).length === 0
        ? {}
        : { credits: { ...entry.credits } }),
      description: entry.description,
    }
  })
}

export interface WorkBuddyStatusOptions {
  fetchFn?: typeof fetch
  /** Whether this plugin currently owns the provider route; re-read on every status. */
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  /** Multi-account pool this line schedules through; absent keeps the single-account card. */
  accountPool?: WorkBuddyAccountPool
  /** Daily check-in scheduler; absent leaves the card's check-in row empty. */
  checkin?: Pick<WorkBuddyCheckinService, 'tick' | 'summary'>
  /** Optional reward automations; absent leaves the card's automation row empty. */
  automation?: {
    tick(manual?: boolean): Promise<void>
    summary(): Promise<WorkBuddyAutomationSummary>
    tasks?(force?: boolean): Promise<WorkBuddyAutomationTaskSnapshot>
  }
  /** Told after a settings write so tool registration follows the switches without a restart. */
  onFeaturesChanged?: (features: WorkBuddyFeatureSettings) => void
  /**
   * Storage for the `$wbEncrypted` at-rest key.
   *
   * Absent hides the whole control: without it a pasted key could not be
   * remembered, and offering the field anyway would lose it on restart.
   */
  atRestKey?: Pick<WorkBuddyAtRestKeyStore, 'adopt' | 'clear' | 'load' | 'path'>
}

/** Everything the settings card renders: account, quota, and the model catalog. */
export async function getWorkBuddyWebStatus(
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: WorkBuddyPreferenceStore,
  options: WorkBuddyStatusOptions = {},
): Promise<WorkBuddyWebStatus> {
  const settings: WorkBuddyModelSettings = preferences ? preferences.status() : await modelSettings.read()
  const credentials = await store.read({ accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds })
  const sealedDiagnostics = sealedCredentialDiagnostics()
  const enabled = settings.enabled !== false

  // The gateway's own catalog is the authority on capabilities; without a
  // credential (or when it is unreachable) the shipped table stands in, and the
  // card still renders a usable list before the first sign-in.
  const fetchFn = options.fetchFn ?? fetch
  const live = credentials === null
    ? []
    : await loadConfigCatalog(credentials, {
      fetchFn,
      product: accountOutboundProduct(credentials, settings.outboundIdentity, workBuddyAccountId(credentials)),
    }).catch(() => [])
  const catalog = live.length > 0 ? live : FALLBACK_MODELS

  // With no credential the international list stands in, since it is the
  // superset a fresh install is most likely to want.
  const region = credentials?.region ?? 'intl'
  const available = modelsForRegion(region, catalog).map((model) => model.id)
  const enabledModelIds = resolveEnabledModelIds(settings.enabledModelIds, available, enabled)
  const models = buildModelOptions(catalog, available, enabledModelIds, settings.contextWindowOverrides)
  // The page-level facts describe the selected account, so they may only be
  // rendered from that account's own snapshot: reading the newest entry here
  // would print a sibling account's credits under this one's name.
  const quota = getCachedQuotaFor(credentials === null ? null : accountFromCredentials(credentials).id)

  // The pool slice the shared account card renders. Read through the pool when
  // this line has one, so cooldowns and per-account auth state are reported; a
  // caller running without it gets an empty list and the legacy card.
  const poolData = options.accountPool === undefined
    ? null
    : await options.accountPool.read().catch(() => null)
  const poolAccounts = options.accountPool === undefined
    ? []
    : await options.accountPool.listAccounts().catch(() => [])
  const pool = options.accountPool === undefined
    ? undefined
    : await options.accountPool.poolState().catch(() => undefined)
  const storedAccountProtocols = parseAccountProtocolOverrides(settings.accountProtocols, WORKBUDDY_PROTOCOLS)
  const accountProtocols: Record<string, AccountProtocolMode<WorkBuddyModelProtocol>> = {}
  if (poolData === null) {
    Object.assign(accountProtocols, storedAccountProtocols)
  } else {
    for (const account of poolData.accounts) {
      const mode = workBuddyAccountProtocolMode(storedAccountProtocols, account.credentials, account.id)
      if (mode !== undefined) accountProtocols[account.id] = mode
    }
  }
  const hiddenIds = new Set(settings.hiddenAccountIds)
  // A hide can predate the identity fix, when the account was addressed by its
  // display name; matching only the current id would render it as restored.
  // The summary exposes the id rather than the uid, so the id is checked
  // alongside the aliases the card's own fields can enumerate.
  const isHidden = (account: WorkBuddyAccountSummaryDto): boolean =>
    hiddenIds.has(account.id)
    || workBuddyAccountIdAliases({
      region: account.region,
      ...(account.uin === undefined ? {} : { uin: account.uin }),
      ...(account.nickname === undefined ? {} : { nickname: account.nickname }),
      domain: account.domain ?? '',
    }).some((id) => hiddenIds.has(id))

  // The summary is local state only, but a broken state file must not take
  // the whole status payload down with it.
  const checkin = options.checkin === undefined
    ? null
    : await options.checkin.summary().catch(() => null)
  const automation = options.automation === undefined
    ? null
    : await options.automation.summary().catch(() => null)

  return {
    enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    authDirectory: store.directory(),
    storagePath: modelSettings.path(),
    account: quota?.account ?? (credentials === null ? null : accountFromCredentials(credentials)),
    quota: quota ?? null,
    lastFetchedAt: quota?.fetchedAt ?? null,
    models,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    selectedAccountId: settings.selectedAccountId,
    managedStoragePath: store.managedPath(),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
    accounts: poolAccounts.map((account) => ({ ...account, hidden: isHidden(account) })),
    activeAccountId: poolData?.activeAccountId,
    rotationStrategy: poolData?.rotationStrategy ?? 'sequential',
    ...(pool === undefined ? {} : { pool }),
    checkin,
    outboundIdentity: normalizeOutboundSetting(settings.outboundIdentity),
    protocol: parseProtocolMode(settings.protocol, WORKBUDDY_PROTOCOLS) ?? 'auto',
    accountProtocols,
    guardrails: normalizeGuardrails(settings.guardrails),
    features: normalizeWorkBuddyFeatures(settings.features),
    automation,
    modelRules: settings.modelRules,
    preferExpiringCredits: settings.preferExpiringCredits,
    atRestKeySet: hasAtRestKey(),
    sealedAccounts: sealedDiagnostics.sealedFiles,
    sealedAccountsError: sealedDiagnostics.missingKey
      ? 'The CodeBuddy desktop client seals its tokens; paste its at-rest key to read them.'
      : sealedDiagnostics.lastError,
  }
}

/** Register the WorkBuddy settings routes under `/workbuddy/api`. */
export function registerWorkBuddyRoutes(
  ctx: Context,
  store: FileCredentialStore,
  modelSettings: FileModelSettingsStore,
  preferences?: WorkBuddyPreferenceStore,
  options: WorkBuddyStatusOptions = {},
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  // One per registration: a background refresh belongs to the line this route
  // serves, and the flag it reports must not leak between instances.
  const quotaRefresh = new QuotaRefresh()

  const disposeRoutes = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = url.pathname.replace(/^\/workbuddy\/api\/?/, '')
      const method = request.method ?? 'GET'

      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          // A cached scan can hide a credential the user just created, so the
          // status read always re-reads the directory. The at-rest key is
          // settled first, or a sealed credential would be reported as missing.
          await options.atRestKey?.load().catch(() => null)
          const settings = preferences ? preferences.status() : await modelSettings.read()
          await store.read({ force: true, accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds }).catch(() => null)
          const credentials = await store.read({ accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds })
          const cached = getCachedQuotaFor(credentials === null ? null : accountFromCredentials(credentials).id)
          // A snapshot that belongs to another account (or none at all) must be fetched before the card renders.
          // an aged snapshot of the same account answers now and refreshes behind it. The lookup is keyed by
          // account, so a snapshot remembered for a sibling account is neither served here nor thrown away: the
          // account card draws each account's own reading.
          if (credentials !== null && (cached === undefined || Date.now() - (cached.fetchedAt || 0) > QUOTA_CACHE_TTL_MS)) {
            const refresh = (): Promise<unknown> =>
              fetchAccountQuota(
                store,
                fetchFn,
                false,
                settings.selectedAccountId,
                settings.hiddenAccountIds,
                credentials === null
                  ? undefined
                  : accountOutboundProduct(credentials, settings.outboundIdentity, workBuddyAccountId(credentials)),
              )
            if (cached === undefined) await quotaRefresh.run(refresh)
            else quotaRefresh.start(refresh)
          }
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value: { ...value, quotaRefreshing: quotaRefresh.refreshing } })
        }

        if (path === 'accounts') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const hidden = new Set(settings.hiddenAccountIds)
          const accounts = await store.list()
          return sendJson(response, 200, {
            ok: true,
            value: {
              authDirectory: store.directory(),
              managedStoragePath: store.managedPath(),
              accounts: accounts.map((credentials) => {
                const account = accountFromCredentials(credentials)
                // Matched through every key the account has been addressable
                // under, so a hide stored before the identity fix still reads
                // as hidden rather than as a restored account.
                return { ...account, hidden: workBuddyAccountIdAliases(credentials).some((id) => hidden.has(id)) }
              }),
            },
          })
        }

        if (path === 'accounts/login') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const region = body.region === 'intl' ? 'intl' : body.region === 'cn' ? 'cn' : undefined
          if (region === undefined) return sendJson(response, 400, { ok: false, error: 'A login region (cn or intl) is required.' })
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const pool = options.accountPool
          const loginOptions: WorkBuddyLoginOptions = { outboundIdentity: settings.outboundIdentity }
          if (pool !== undefined) {
            loginOptions.onSave = async (credentials) => { await store.addManaged(credentials); await pool.addAccount(credentials) }
          }
          const value = await beginWebLogin(store, region, fetchFn, loginOptions)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'accounts/login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: getWebLoginStatus() })
        }

        if (path === 'accounts/action') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (accountId === '') return sendJson(response, 400, { ok: false, error: 'An account id is required.' })
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const pool = options.accountPool

          // Pool-level actions first: they are addressed by pool account id and
          // act on scheduling state rather than on the credential itself.
          if (action === 'set-primary') {
            if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
            await pool.setPrimary(accountId)
            // The pool decides routing, but the model catalog, quota and
            // connection routes read their credential through the store's
            // pinned selection, so the two must name the same account.
            const pin = { selectedAccountId: accountId }
            if (preferences) await preferences.update(pin)
            else await modelSettings.updateSettings(pin)
            store.invalidate()
            clearCachedQuota()
            clearCachedCatalog()
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (action === 'set-alias') {
            if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
            const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
            if (alias === '') return sendJson(response, 400, { ok: false, error: 'An alias is required.' })
            await pool.setAlias(accountId, alias)
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (action === 'clear-cooldown') {
            if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
            await pool.clearCooldown(accountId)
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (action === 'clear-auth-failure') {
            if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
            await pool.clearAuthFailed(accountId)
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (action === 'relogin') {
            if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
            // A dead account is restored by signing in again, so the recorded
            // failure is cleared only once the new credential has landed: the
            // flow's own completion writes it through the pool.
            const target = (await pool.listAccounts()).find((account) => account.id === accountId)
            if (target === undefined) return sendJson(response, 404, { ok: false, error: 'The account was not found.' })
            const value = await beginWebLogin(store, target.region, fetchFn, {
              outboundIdentity: settings.outboundIdentity,
              onSave: async (credentials) => {
                // The pool is the routing table; the store stays the read path
                // the status, quota and connection routes already use.
                await store.addManaged(credentials)
                await pool.addAccount(credentials)
                await pool.clearAuthFailed(accountId).catch(() => undefined)
              },
            })
            return sendJson(response, 200, { ok: true, value })
          }

          const accounts = await store.list()
          const target = accounts.find((candidate) => accountFromCredentials(candidate).id === accountId)
          if (target === undefined) return sendJson(response, 404, { ok: false, error: 'The account was not found.' })
          let hiddenAccountIds = settings.hiddenAccountIds
          if (action === 'delete') {
            if (target.source !== 'managed') {
              return sendJson(response, 400, { ok: false, error: 'Desktop accounts cannot be deleted by this plugin; hide the account instead.' })
            }
            await store.deleteManaged(accountId)
            // The pool is the routing table; a credential removed from the store must leave it too,
            // or the next request would pick a row whose credential is gone.
            if (pool !== undefined) {
              await pool.read()
                .then((data) => data.accounts.some((account) => account.id === accountId))
                .then((present) => (present ? pool.deleteAccount(accountId) : undefined))
                .catch(() => undefined)
            }
          } else if (action === 'hide') {
            if (target.source !== 'desktop') return sendJson(response, 400, { ok: false, error: 'Managed accounts should be deleted, not hidden.' })
            hiddenAccountIds = [...new Set([...hiddenAccountIds, accountId])]
          } else if (action === 'restore') {
            hiddenAccountIds = hiddenAccountIds.filter((id) => id !== accountId)
          } else {
            return sendJson(response, 400, { ok: false, error: 'Unsupported account action.' })
          }
          const nextSelected = settings.selectedAccountId === accountId ? null : settings.selectedAccountId
          const patch: Parameters<WorkBuddyPreferenceStore['update']>[0] = {
            hiddenAccountIds,
            selectedAccountId: nextSelected,
            ...(action === 'delete' ? { accountProtocolRemovals: [accountId] } : {}),
          }
          if (preferences) await preferences.update(patch)
          else await modelSettings.updateSettings(patch)
          store.invalidate()
          clearCachedQuota()
          clearCachedCatalog()
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'quota') {
          if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
          // A POST forces an upstream allowance read and can rotate the stored
          // refresh token, so it carries the same same-origin requirement as
          // every other mutating route. A same-origin GET sends no Origin header
          // and therefore stays open, matching the other provider lines.
          if (method === 'POST' && !isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const stored = await store.read({ accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds })
          await fetchAccountQuota(
            store,
            fetchFn,
            true,
            settings.selectedAccountId,
            settings.hiddenAccountIds,
            stored === null ? undefined : accountOutboundProduct(stored, settings.outboundIdentity, workBuddyAccountId(stored)),
          )
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'connection/test') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const stored = await store.read({ force: true, accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds })
          if (stored === null) return sendJson(response, 400, { ok: false, error: 'The selected CodeBuddy account was not found.' })
          // A stored token can be past its expiry; probing with it would report
          // a false 401 for an account whose refresh token is still good.
          const credentials = await store.ensureFresh(stored, (current) => refreshCredentials(current, {
            fetchFn,
            product: accountOutboundProduct(current, settings.outboundIdentity, workBuddyAccountId(current)),
          }))
          const product = accountOutboundProduct(credentials, settings.outboundIdentity, workBuddyAccountId(credentials))

          const model = modelsForRegion(credentials.region)[0]?.id
          if (model === undefined) {
            return sendJson(response, 400, { ok: false, error: 'No model is available for this account region.' })
          }

          const startedAt = Date.now()
          const body = JSON.stringify({
            model,
            messages: [
              { role: 'system', content: 'You are a helpful assistant.' },
              { role: 'user', content: 'ping' },
            ],
            stream: true,
            max_tokens: 1,
            stream_options: { include_usage: true },
          })
          const probe = await fetchFn(`${credentials.backend}${CHAT_PATH}`, {
            method: 'POST',
            // Present the exact persona real turns use, including the conversation header group
            // the channel check requires and no overriding CLI user-agent.
            headers: workBuddyHeaders(
              credentials,
              { accept: 'text/event-stream' },
              { product },
            ),
            body,
            signal: AbortSignal.timeout(30_000),
          })
          const detail = await probe.text().catch(() => '')
          if (!probe.ok) {
            return sendJson(response, 200, {
              ok: false,
              error: `${PROVIDER_NAME} rejected the probe (${probe.status})${detail ? `: ${detail.slice(0, 300)}` : ''}`,
            })
          }

          const value: WorkBuddyConnectionDto = {
            connected: true,
            account: accountFromCredentials(credentials),
            latencyMs: Date.now() - startedAt,
            model,
            checkedAt: Date.now(),
          }
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'models' || path === 'settings') {
          if (method === 'GET') {
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readRequestJson(request)
          const patch: Parameters<WorkBuddyPreferenceStore['update']>[0] = {}
          if (typeof body.enabled === 'boolean') {
            patch.enabled = body.enabled
          }
          if (Array.isArray(body.enabledModelIds)) {
            patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
          }
          if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
            const overrides: ContextWindowOverridePatch = {}
            for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
              // `null` is the card's "restore the catalog default": it has to
              // survive normalization so the store can delete the key.
              if (raw === null) overrides[key] = null
              else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
            }
            patch.contextWindowOverrides = overrides
          }
          if (body.defaultReasoningEffort !== undefined) {
            const effort = body.defaultReasoningEffort
            if (effort === null || isWorkBuddyReasoningEffort(effort)) {
              patch.defaultReasoningEffort = effort
            }
          }
          if (typeof body.checkin === 'object' && body.checkin !== null) {
            const raw = body.checkin as Record<string, unknown>
            if (typeof raw.enabled === 'boolean') patch.checkin = { enabled: raw.enabled }
          }
          if (typeof body.guardrails === 'object' && body.guardrails !== null) {
            const raw = body.guardrails as Record<string, unknown>
            const guardrails: Record<string, number> = {}
            for (const field of ['reserveCredits', 'dailyTokens', 'modelDailyTokens', 'dailyCredits', 'quotaSkipPercent'] as const) {
              const value = raw[field]
              if (value === undefined) continue
              if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
                return sendJson(response, 400, { ok: false, error: `${field} must be a non-negative number.` })
              }
              if (field === 'quotaSkipPercent' && value > 100) {
                return sendJson(response, 400, { ok: false, error: 'quotaSkipPercent must be at most 100.' })
              }
              guardrails[field] = Math.floor(value)
            }
            patch.guardrails = guardrails
          }
          if (typeof body.features === 'object' && body.features !== null) {
            const raw = body.features as Record<string, unknown>
            const features: Partial<WorkBuddyFeatureSettings> = {}
            for (const key of WORKBUDDY_FEATURE_KEYS) {
              if (typeof raw[key] === 'boolean') features[key] = raw[key]
            }
            patch.features = features
          }
          if (body.modelRules !== undefined) {
            try {
              patch.modelRules = validateWorkBuddyModelRules(body.modelRules)
            } catch (error) {
              return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
            }
          }
          if (body.preferExpiringCredits !== undefined) {
            if (typeof body.preferExpiringCredits !== 'boolean') return sendJson(response, 400, { ok: false, error: 'preferExpiringCredits must be boolean.' })
            patch.preferExpiringCredits = body.preferExpiringCredits
          }
          if (body.outboundIdentity !== undefined) {
            const requested = normalizeOutboundSetting(body.outboundIdentity)
            if (requested !== body.outboundIdentity) {
              return sendJson(response, 400, { ok: false, error: 'Unsupported outbound identity.' })
            }
            patch.outboundIdentity = requested
          }
          if (body.protocol !== undefined) {
            if (!isProtocolMode(body.protocol, WORKBUDDY_PROTOCOLS)) {
              throw new Error('protocol must be auto, chat-completions, or anthropic-messages.')
            }
            patch.protocol = body.protocol
          }
          if (body.accountProtocols !== undefined) {
            if (!isRecord(body.accountProtocols)) throw new Error('accountProtocols must be an object.')
            const accountAliases = new Map<string, string>()
            for (const candidate of await store.list()) {
              const current = accountFromCredentials(candidate).id
              for (const alias of workBuddyAccountIdAliases(candidate)) accountAliases.set(alias, current)
              accountAliases.set(current, current)
            }
            const overrides: Record<string, AccountProtocolMode<WorkBuddyModelProtocol>> = {}
            for (const [requestedAccountId, mode] of Object.entries(body.accountProtocols)) {
              const accountId = accountAliases.get(requestedAccountId)
              if (accountId === undefined) throw new Error('accountProtocols contains an account that does not exist.')
              if (!isAccountProtocolMode(mode, WORKBUDDY_PROTOCOLS)) {
                throw new Error('accountProtocols values must be inherit, auto, chat-completions, or anthropic-messages.')
              }
              overrides[accountId] = mode
            }
            patch.accountProtocols = overrides
          }
          if (body.selectedAccountId !== undefined) {
            const selected = body.selectedAccountId
            if (selected === null || typeof selected === 'string') {
              if (selected !== null) {
                const settings = preferences ? preferences.status() : await modelSettings.read()
                const accounts = await store.list()
                if (settings.hiddenAccountIds.includes(selected)
                  || !accounts.some((candidate) => accountFromCredentials(candidate).id === selected)) {
                  return sendJson(response, 400, { ok: false, error: 'The selected CodeBuddy account was not found.' })
                }
              }
              patch.selectedAccountId = selected
              store.invalidate()
              clearCachedQuota()
              clearCachedCatalog()
            }
          }
          if (preferences) await preferences.update(patch)
          else await modelSettings.updateSettings(patch)
          if (patch.enabledModelIds !== undefined || patch.enabled !== undefined || patch.selectedAccountId !== undefined || patch.protocol !== undefined || patch.accountProtocols !== undefined) ctx.emit?.('llm/adapters-updated')
          if (patch.features !== undefined || patch.enabled !== undefined) {
            const saved = preferences ? preferences.status() : await modelSettings.read()
            options.onFeaturesChanged?.(normalizeWorkBuddyFeatures(saved.features))
          }
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'catalog/refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const settings = preferences ? preferences.status() : await modelSettings.read()
          const stored = await store.read({ force: true, accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds })
          if (stored === null) return sendJson(response, 400, { ok: false, error: 'The selected CodeBuddy account was not found.' })
          const credentials = await store.ensureFresh(stored, (current) => refreshCredentials(current, {
            fetchFn,
            product: accountOutboundProduct(current, settings.outboundIdentity, workBuddyAccountId(current)),
          }))
          const product = accountOutboundProduct(credentials, settings.outboundIdentity, workBuddyAccountId(credentials))
          clearCachedCatalog()
          await loadConfigCatalog(credentials, { fetchFn, force: true, product }).catch(() => undefined)
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'at-rest-key') {
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const keyStore = options.atRestKey
          if (keyStore === undefined) return sendJson(response, 400, { ok: false, error: 'At-rest key storage is not installed.' })
          if (method === 'DELETE') {
            await keyStore.clear()
            // Sealed accounts are unreadable with the key gone, so the caches
            // that hold credentials must not outlive it.
            store.invalidate()
            clearCachedQuota()
            clearCachedCatalog()
            const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
            return sendJson(response, 200, { ok: true, value })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          const body = await readRequestJson(request)
          const secret = typeof body.key === 'string' ? body.key : ''
          if (secret.trim() === '') return sendJson(response, 400, { ok: false, error: 'A key is required.' })
          let keyId: string
          try {
            keyId = await keyStore.adopt(secret)
          } catch (error) {
            // A rejected key is a user-facing verdict, not a server fault: the
            // keyblob check exists so a typo names itself here.
            return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          store.invalidate()
          clearCachedQuota()
          clearCachedCatalog()
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value: { ...value, atRestKeyId: keyId } })
        }

        if (path === 'accounts/strategy') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const pool = options.accountPool
          if (pool === undefined) return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
          const body = await readRequestJson(request)
          const strategy = body.strategy
          if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
            return sendJson(response, 400, { ok: false, error: 'Unsupported rotation strategy.' })
          }
          await pool.setStrategy(strategy)
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'checkin/now') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const service = options.checkin
          if (service === undefined) return sendJson(response, 400, { ok: false, error: 'Check-in is not installed.' })
          // The manual pass ignores the window, the toggle and the retry cap,
          // but still skips accounts already signed in today.
          await service.tick(true)
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'automation/now') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const service = options.automation
          if (service === undefined) return sendJson(response, 400, { ok: false, error: 'Automation is not installed.' })
          await service.tick(true)
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'automation/tasks') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          const service = options.automation
          if (service?.tasks === undefined) return sendJson(response, 400, { ok: false, error: 'Automation is not installed.' })
          const value = await service.tasks(false)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'automation/tasks/refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const service = options.automation
          if (service?.tasks === undefined) return sendJson(response, 400, { ok: false, error: 'Automation is not installed.' })
          const value = await service.tasks(true)
          return sendJson(response, 200, { ok: true, value })
        }

        if (path === 'rescan') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          store.invalidate()
          clearCachedQuota()
          clearCachedCatalog()
          const settings = preferences ? preferences.status() : await modelSettings.read()
          await store.read({ force: true, accountId: settings.selectedAccountId, hiddenAccountIds: settings.hiddenAccountIds }).catch(() => null)
          const value = await getWorkBuddyWebStatus(store, modelSettings, preferences, options)
          return sendJson(response, 200, { ok: true, value })
        }

        return sendJson(response, 404, { ok: false, error: 'not-found' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return sendJson(response, 500, { ok: false, error: message })
      }
    },
  })
  // A browser login polls the gateway for up to five minutes; it must not
  // outlive the routes and the card that reported it.
  return () => {
    resetWebLogin()
    disposeRoutes()
  }
}

export {
  PROVIDER_ID,
  PROVIDER_NAME,
  DEFAULT_CONTEXT_WINDOW,
  getCachedQuota,
  type WorkBuddyModelOption,
  type WorkBuddyWebStatus,
}
