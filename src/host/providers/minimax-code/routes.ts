
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import {
  MINIMAX_CODE_PROVIDER_ID,
  MINIMAX_CODE_ROUTE_PREFIX,
  type MinimaxCodeQuota,
  type MinimaxCodeReasoningEffort,
  type MinimaxCodeRegion,
  type MinimaxCodeWebLogin,
  type MinimaxCodeWebStatus,
} from '../../../shared/minimax-code-contracts.ts'
import { PROVIDER_ID, isMinimaxCodeReasoningEffort, isRegion } from './types.ts'
import { MIN_CONTEXT_WINDOW, buildMinimaxCodeModelOptions } from './model-catalog.ts'
import {
  createMinimaxCodeAccountsHandler,
  minimaxCodePoolStatus,
  type MinimaxCodeAccountPool,
} from './account-pool.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  MinimaxCodeCredentialStore,
  MinimaxCodeModelSettingsStore,
  type MinimaxCodeCredentials,
  type MinimaxCodeModelSettings,
  type MinimaxCodePreferenceStore,
  type MinimaxCodeSettingsPatch,
} from './token-store.ts'
import {
  accountFromCredentials,
  beginWebLogin,
  cancelWebLogin,
  ensureAccessToken,
  getWebLogin,
  pollWebLogin,
  revokeToken,
  MinimaxCodeAccessDeniedError,
  MinimaxCodeUnauthorizedError,
} from './oauth.ts'
import {
  clearCachedQuota,
  fetchTokenPlanQuota,
  getCachedQuota,
  getQuotaUnavailable,
  testConnection,
} from './client.ts'
import type { MinimaxCodeCheckinService } from './checkin.ts'
import {
  MinimaxCodeResetCardError,
  fetchResetCards,
  resetCardHttpStatus,
  useResetCard,
} from './reset-card.ts'
import { minimaxVideoHistory, type MinimaxVideoHistoryPort } from './video-history.ts'
import type { MinimaxCodeResetResultDto } from '../../../shared/minimax-code-contracts.ts'
import { QuotaRefresh } from '../../common/quota-refresh.ts'

/** Path the sibling lines register (\`/kimi-code/api\`, \`/claude/api\`). */
const MAX_BODY_BYTES = 64 * 1024

/** The last sign-in this process started, so /status can render it. */
let latestLogin: MinimaxCodeWebLogin | null = null

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

function sendCrossOrigin(response: ServerResponse): void {
  sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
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

/** The sub-path one request addresses, whichever prefix it arrived under. */
export function subPathOf(requestUrl: string): string {
  const pathname = new URL(requestUrl || '/', 'http://dsh.local').pathname
  const prefix = MINIMAX_CODE_ROUTE_PREFIX
  if (pathname === prefix) return ''
  if (pathname.startsWith(prefix + '/')) return pathname.slice(prefix.length + 1)
  return pathname.replace(/^\/+/, '')
}

/**
 * The stored model selection, however this deployment persists it; the patch type stays the store own.
 */
export interface MinimaxCodeSettingsSource {
  /** Current selection: a value on the register seam, a read on the file store. */
  status(): Promise<MinimaxCodeModelSettings> | MinimaxCodeModelSettings
  update(patch: MinimaxCodeSettingsPatch): Promise<MinimaxCodeModelSettings>
}

/**
 * Default JSON-file settings source, normalized to the one promise-shaped call the routes use.
 */
function fileSettingsSource(store: MinimaxCodeModelSettingsStore): MinimaxCodeSettingsSource {
  return {
    status: () => store.read(),
    update: (patch) => store.updateSettings(patch),
  }
}

/** The registered store, if this deployment has one. */
function registeredSettingsSource(preferences: MinimaxCodePreferenceStore): MinimaxCodeSettingsSource {
  return {
    status: () => preferences.status(),
    update: (patch) => preferences.update(patch),
  }
}

export interface MinimaxCodeStatusOptions {
  fetchFn?: typeof fetch
  /** Whether this plugin currently owns the provider route; re-read on every status. */
  serving?: boolean | (() => boolean)
  /** Diagnostic when another plugin owns the provider route; re-read on every status. */
  conflict?: string | null | (() => string | null)
  /**
   * Where the model selection lives; omitted reads the default settings file.
   */
  settings?: MinimaxCodeSettingsSource
  /**
   * Optional account pool; without it the route keeps single-credential behavior and reports poolInstalled false.
   */
  accountPool?: MinimaxCodeAccountPool
  /** Daily check-in scheduler; absent leaves the card's check-in row empty. */
  checkin?: Pick<MinimaxCodeCheckinService, 'tick' | 'summary'>
}

/** Read one status option, which the caller may supply as a live predicate. */
function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

/** Everything the settings card renders. */
export async function getMinimaxCodeWebStatus(
  store: MinimaxCodeCredentialStore,
  options: MinimaxCodeStatusOptions = {},
  settingsSource?: MinimaxCodeSettingsSource,
): Promise<MinimaxCodeWebStatus> {
  const settings = await (settingsSource ?? options.settings
    ?? fileSettingsSource(new MinimaxCodeModelSettingsStore())).status()
  // One pass over the credential files, not three: this route is polled by the
  // settings card, and the targeted accessors would each re-read and re-parse the
  // native document (one file read plus one JSON parse per probed region).
  const { credentials, source, path } = await store.readWithProvenance()
  const region: MinimaxCodeRegion = credentials?.region ?? 'cn'
  // The provider route is contended exactly like the sibling lines', so the same
  // two facts every other card renders are reported here too: whether this plugin
  // owns the id, and why not when another adapter family does.
  const serving = readOption(options.serving, true)
  const conflict = readOption(options.conflict, null)
  // The card renders the whole shipped catalog and greys out what is disabled,
  // so `models` carries every entry with its own `enabled` flag rather than the
  // enabled subset: a filtered list could not show a model to re-enable it.
  const enabled = settings.enabled !== false
  // The pool slice is read through its own helper so a missing or unreadable pool
  // degrades to an empty list instead of failing the whole card: the connection
  // section is still worth rendering.
  const pool = await minimaxCodePoolStatus(options.accountPool)
  // Read once: the value is used for both the presence test and the payload, and
  // calling it twice could straddle a background refresh and disagree with itself.
  const quota = getCachedQuota()
  // Only meaningful while no snapshot exists: once one does, the card renders it.
  const quotaUnavailable = quota === null ? getQuotaUnavailable() : null
  // The summary is local state only, but a broken state file must not take the
  // whole status payload down with it.
  const checkin = options.checkin === undefined
    ? null
    : await options.checkin.summary().catch(() => null)
  return {
    ...pool,
    serving,
    conflict,
    enabled,
    authenticated: credentials !== null,
    providerId: PROVIDER_ID,
    region,
    // The kind reports which file the credential in force came from, so a user can
    // see whether the plugin is riding the desktop app's session or its own.
    storage: { kind: source, path },
    ...(credentials === null ? {} : { account: accountFromCredentials(credentials) }),
    ...(latestLogin === null ? {} : { login: latestLogin }),
    // The hardcoded directory, rendered through the current selection. Nothing
    // here calls /v1/models, which is unavailable on this endpoint (503
    // direct_route_not_configured).
    models: buildMinimaxCodeModelOptions(
      settings.enabledModelIds,
      settings.contextWindowOverrides,
      enabled,
    ),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    // Only a plugin-owned file may be signed out and deleted; native auth.json belongs to the desktop app.
    ownedByPlugin: credentials !== null && source === 'file',
    // Read the cached quota without network I/O; the registered route refreshes in the background.
    ...(quota === null ? {} : { quota }),
    ...(quotaUnavailable === null ? {} : { quotaUnavailable }),
    checkin,
  }
}

export function registerMinimaxCodeRoutes(
  ctx: Context,
  store: MinimaxCodeCredentialStore = new MinimaxCodeCredentialStore(),
  options: MinimaxCodeStatusOptions = {},
  modelSettings: MinimaxCodeModelSettingsStore = new MinimaxCodeModelSettingsStore(),
  preferences?: MinimaxCodePreferenceStore,
): () => void {
  const fetchFn = options.fetchFn ?? fetch
  // Use the same settings source for rendering and POST writes.
  const settings: MinimaxCodeSettingsSource = options.settings
    ?? (preferences === undefined ? fileSettingsSource(modelSettings) : registeredSettingsSource(preferences))
  // The account half, as one handler the parent dispatches to. It shares this
  // file's status reader, so a POST answers with the same payload a GET would,
  // and the card re-renders in one round trip.
  const accountsHandler = createMinimaxCodeAccountsHandler(options.accountPool, {
    readStatus: () => getMinimaxCodeWebStatus(store, options, settings),
  })
  // Resolved per request, not captured: the video tool may install its own store
  // (or a test may swap one in) after this registration ran, and a captured
  // instance would keep answering from the one that existed at startup.
  const minimaxVideoHistoryInstance = (): MinimaxVideoHistoryPort => minimaxVideoHistory()

  /**
   * Refresh the usage snapshot; only a composition with fetchFn may touch the network.
   */
  const refreshQuota = async (force: boolean): Promise<MinimaxCodeQuota | null> => {
    // Take the credential from the pool so usage reads join its single rotation authority;
    // remember the snapshot against the account it was read for.
    const target = await (options.accountPool === undefined
      ? ensureAccessToken(store, { fetchFn }).then((credentials) => ({ accountId: undefined, credentials })).catch(() => null)
      : options.accountPool.getQuotaReadTarget(fetchFn).catch(() => null))
    if (target === null) return null
    const credentials = target.credentials
    // Record the refresh token used, so a late 401 from an old token is not reported as expiry.
    const readToken = credentials.refreshToken
    const isCredentialStale = async (): Promise<boolean> => {
      const live = await store.readFresh().catch(() => null)
      return live !== null && live.refreshToken !== readToken
    }
    return await fetchTokenPlanQuota(credentials, {
      fetchFn,
      force,
      isCredentialStale,
      ...(target.accountId === undefined ? {} : { accountId: target.accountId }),
      // On 401/403 renew the same account; another account fresh token would answer the wrong refusal.
      renewCredential: async () => await (options.accountPool === undefined
        ? ensureAccessToken(store, { fetchFn, force: true })
        : options.accountPool.renewCredential(target.accountId, fetchFn)).catch(() => null),
    }).catch(() => null)
  }

  /**
   * Track the in-flight usage read so the card can show a refresh and schedule a follow-up poll.
   */
  const quotaRefresh = new QuotaRefresh()

  /**
   * Read reset-card credentials through the pool for the same single-rotation reason as quota reads.
   */
  const readResetCardCredential = async (): Promise<MinimaxCodeCredentials | null> => {
    if (options.accountPool !== undefined) {
      const target = await options.accountPool.getQuotaReadTarget(fetchFn).catch(() => null)
      return target?.credentials ?? null
    }
    // No pool: ensureAccessToken hands back the credential ITSELF (the pool hands
    // back a wrapper carrying the account id as well), so it is used directly
    // rather than unwrapped.
    return await ensureAccessToken(store, { fetchFn }).catch(() => null)
  }

  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const path = subPathOf(request.url ?? '/')
    const method = request.method ?? 'GET'

    try {
      if (path === 'accounts') return accountsHandler(request, response)

      // Video history is read-only: rows are written by the video tool after the file exists.
      // A missing ledger returns an empty list rather than an error.
      if (path === 'video-history') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        const history = minimaxVideoHistoryInstance()
        const entries = await history.list()
        return sendJson(response, 200, {
          ok: true,
          value: {
            entries,
            // The card says where the ledger lives, so a user looking for the file
            // is not left guessing at a path the plugin never names.
            storagePath: history.path(),
            encryptedAtRest: history.encryptedAtRest(),
          },
        })
      }

      if (path === '' || path === 'status') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        // Refresh quota in the background once a snapshot exists; await only the first read so the card is not empty.
        if (options.fetchFn !== undefined) {
          if (getCachedQuota() === null) await quotaRefresh.run(() => refreshQuota(false))
          else quotaRefresh.start(() => refreshQuota(false))
        }
        const value = await getMinimaxCodeWebStatus(store, options, settings)
        return sendJson(response, 200, {
          ok: true,
          value: { ...value, quotaRefreshing: quotaRefresh.refreshing },
        })
      }

      if (path === 'quota') {
        if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
        if (method === 'POST' && !isSameOriginMutation(request)) return sendCrossOrigin(response)
        // A failed quota read degrades the optional quota, never the request; record thrown failures.
        await quotaRefresh.run(() => refreshQuota(method === 'POST'))
        const value = await getMinimaxCodeWebStatus(store, options, settings)
        return sendJson(response, 200, {
          ok: true,
          value: { ...value, quotaRefreshing: quotaRefresh.refreshing },
        })
      }

      if (path === 'models' || path === 'settings') {
        if (method === 'GET') {
          const value = await getMinimaxCodeWebStatus(store, options, settings)
          return sendJson(response, 200, { ok: true, value })
        }
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const patch: MinimaxCodeSettingsPatch = {}
        if (typeof body.enabled === 'boolean') {
          patch.enabled = body.enabled
        }
        if (Array.isArray(body.enabledModelIds)) {
          patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
        }
        if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
          const overrides: ContextWindowOverridePatch = {}
          for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
            // Preserve null as the restore-default value and drop invalid numbers rather than guessing a window.
            if (raw === null) overrides[key] = null
            else if (typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_CONTEXT_WINDOW) {
              overrides[key] = Math.floor(raw)
            }
          }
          patch.contextWindowOverrides = overrides
        }
        if (body.defaultReasoningEffort !== undefined) {
          const effort = body.defaultReasoningEffort
          if (effort === null || isMinimaxCodeReasoningEffort(effort)) {
            patch.defaultReasoningEffort = effort
          }
        }
        if (typeof body.checkin === 'object' && body.checkin !== null) {
          const raw = body.checkin as Record<string, unknown>
          if (typeof raw.enabled === 'boolean') patch.checkin = { enabled: raw.enabled }
        }
        await settings.update(patch)
        // Emit the picker event only for fields that change which models exist.
        if (patch.enabled !== undefined || patch.enabledModelIds !== undefined) {
          ctx.emit?.('llm/adapters-updated')
        }
        const value = await getMinimaxCodeWebStatus(store, options, settings)
        return sendJson(response, 200, { ok: true, value })
      }

      // Reset cards: GET the panel, POST only a cardId; the host looks up the idempotency key itself.
      if (path === 'reset-cards') {
        if (method !== 'GET') return sendMethodNotAllowed(response)
        const credentials = await readResetCardCredential()
        if (credentials === null) return sendJson(response, 401, { ok: false, error: 'Not signed in.' })
        const value = await fetchResetCards(credentials, { fetchFn })
        return sendJson(response, 200, { ok: true, value })
      }

      if (path === 'reset-cards/use') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const cardId = typeof body.cardId === 'string' ? body.cardId : ''
        if (cardId === '') return sendJson(response, 400, { ok: false, error: 'cardId is required.' })
        const credentials = await readResetCardCredential()
        if (credentials === null) return sendJson(response, 401, { ok: false, error: 'Not signed in.' })
        // Read the panel first: it is where the card's own source_type and
        // out_biz_no come from, and it is also the panel the answer carries, so
        // the two can never describe different moments.
        const before = await fetchResetCards(credentials, { fetchFn })
        const card = before.cards.find((entry) => entry.cardId === cardId)
        if (card === undefined) {
          return sendJson(response, 404, { ok: false, error: 'No reset card with that id is currently available.' })
        }
        const outcome = await useResetCard(credentials, { sourceType: card.sourceType, outBizNo: card.outBizNo }, { fetchFn })
        // Re-read the panel after spending; a refresh failure must not turn a successful spend into an error.
        const after = await fetchResetCards(credentials, { fetchFn }).catch(() => before)
        const value: MinimaxCodeResetResultDto = { outcome, cards: after }
        return sendJson(response, 200, { ok: true, value, ...value })
      }

      if (path === 'checkin/now') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const service = options.checkin
        if (service === undefined) return sendJson(response, 400, { ok: false, error: 'Check-in is not installed.' })
        // The manual pass ignores the toggle and the retry cap, but still
        // respects an account already signed in today.
        await service.tick(true)
        const value = await getMinimaxCodeWebStatus(store, options, settings)
        return sendJson(response, 200, { ok: true, value })
      }

      if (path === 'login/start') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const requested = isRegion(body.region) ? body.region : undefined
        const login = await beginWebLogin({
          fetchFn,
          ...(requested === undefined ? {} : { region: requested }),
        })
        latestLogin = login
        return sendJson(response, 200, { ok: true, value: login, login })
      }

      if (path === 'login/poll') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const loginId = typeof body.loginId === 'string' ? body.loginId : ''
        if (loginId === '') {
          return sendJson(response, 400, { ok: false, error: 'loginId is required.' })
        }
        // A sign-in started from the card joins the pool as its own account.
        const accountPool = options.accountPool
        const outcome = await pollWebLogin(store, loginId, {
          fetchFn,
          ...(accountPool === undefined
            ? {}
            : { onSave: async (credentials: MinimaxCodeCredentials) => { await accountPool.addAccount(credentials) } }),
        })
        if (outcome.status !== 'pending') latestLogin = null
        // A completed sign-in is a new credential, and the usage snapshot is
        // cached against the OLD one: a remembered "this credential cannot read
        // usage" must not outlive the credential it was about.
        if (outcome.status === 'authenticated') clearCachedQuota()
        return sendJson(response, 200, {
          ok: true,
          status: outcome.status,
          ...(outcome.account === undefined ? {} : { account: outcome.account }),
          value: outcome,
        })
      }

      if (path === 'login/cancel') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const body = await readRequestJson(request)
        const loginId = typeof body.loginId === 'string' ? body.loginId : ''
        if (loginId === '') {
          return sendJson(response, 400, { ok: false, error: 'loginId is required.' })
        }
        cancelWebLogin(loginId)
        if (latestLogin?.loginId === loginId) latestLogin = null
        return sendJson(response, 200, { ok: true, value: { ok: true } })
      }

      if (path === 'logout') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        // Sign-out only what this plugin owns; a native auth.json remains in force.
        const source = await store.activeSource().catch(() => 'file' as const)
        if (source === 'minimax-native') {
          latestLogin = null
          return sendJson(response, 200, {
            ok: true,
            value: {
              ok: false,
              native: true,
              error: 'This sign-in belongs to MiniMax Code itself; sign out in the MiniMax Code app to end it.',
            },
          })
        }
        // Revoke at the service first, so the session really ends there too; the
        // local delete is best effort and never blocks the sign-out.
        const credentials = await store.read().catch(() => null)
        if (credentials !== null) {
          await revokeToken(credentials.refreshToken, { fetchFn, region: credentials.region })
        }
        await store.delete()
        latestLogin = null
        return sendJson(response, 200, { ok: true, value: { ok: true, native: false } })
      }

      if (path === 'test') {
        if (method !== 'POST') return sendMethodNotAllowed(response)
        if (!isSameOriginMutation(request)) return sendCrossOrigin(response)
        const probe = await testConnection(store, { fetchFn })
        // HTTP 200 either way: the verdict is the payload, not the status line, so a
        // failed probe is not mistaken for a broken route by the card.
        return sendJson(response, 200, {
          ok: probe.ok,
          ...(probe.model === undefined ? {} : { model: probe.model }),
          ...(probe.error === undefined ? {} : { error: probe.error }),
          latencyMs: probe.latencyMs,
          ...(probe.usage === undefined ? {} : { usage: probe.usage }),
          value: probe,
        })
      }

      return sendJson(response, 404, { ok: false, error: 'Route not found.' })
    } catch (error) {
      if (error instanceof MinimaxCodeUnauthorizedError) {
        return sendJson(response, 401, { ok: false, error: error.message })
      }
      if (error instanceof MinimaxCodeAccessDeniedError) {
        return sendJson(response, 403, { ok: false, error: error.message })
      }
      // A reset-card refusal arrives over HTTP 200 and is classified by the
      // module that made the call: a rate limit is 429 and a refused credential
      // is 401, because those two ask the user for opposite things.
      if (error instanceof MinimaxCodeResetCardError) {
        return sendJson(response, resetCardHttpStatus(error), { ok: false, error: error.message })
      }
      return sendJson(response, 500, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const dispose = ctx.webServer.register({ kind: 'prefix', path: MINIMAX_CODE_ROUTE_PREFIX, handler })
  return () => {
    dispose()
  }
}

/** Test seam: forget which sign-in the status route reports. */
export function resetLatestLogin(): void {
  latestLogin = null
}

export { MINIMAX_CODE_PROVIDER_ID, getWebLogin, ensureAccessToken }
