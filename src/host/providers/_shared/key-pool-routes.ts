/**
 * Shared HTTP helpers, status/model projection builders, and common settings/pool/login/model
 * routes for key-and-OAuth lines (`cline-pass` and `opendesign`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { BaseCatalogModel, BaseModelSettings } from './key-token-store.ts'

const MAX_BODY_BYTES = 65_536

/** Base route table shared by both `cline-pass` and `opendesign`. */
export const COMMON_KEY_POOL_ROUTES = {
  status: 'GET',
  settings: 'POST',
  accounts: 'GET|POST',
  'login/start': 'POST',
  'login/status': 'GET',
  'login/cancel': 'POST',
  models: 'GET|POST',
  'models/visibility': 'POST',
  'models/visibility-all': 'POST',
  'models/context-window': 'POST',
  'catalog/refresh': 'POST',
  usage: 'GET|POST',
} as const

export function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8' })
  response.end(JSON.stringify(body))
}

export function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method not allowed.' })
}

export function rejectCrossOrigin(response: ServerResponse): void {
  sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
}

/** Guard a POST mutation route by method and same-origin check; writes the rejection response on failure. */
export function requirePostSameOrigin(request: IncomingMessage, response: ServerResponse): boolean {
  if ((request.method ?? 'GET') !== 'POST') {
    sendMethodNotAllowed(response)
    return false
  }
  if (!isSameOriginMutation(request)) {
    rejectCrossOrigin(response)
    return false
  }
  return true
}

/** Reads a UTF-8 JSON object body via async iteration (empty stream resolves to `{}`). */
export async function readRequestJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('Request body is too large.')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return {}
  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Request body must be a JSON object.')
  }
  return parsed as Record<string, unknown>
}

export async function readOptionalJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  return await readRequestJson(request).catch((): Record<string, unknown> => ({}))
}

export function firstLine(value: unknown, max = 200): string {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max)
}

export function isAccountUsable(account: { cooldownUntil?: number; authStatus?: string }, now: number): boolean {
  if (account.authStatus !== undefined && account.authStatus !== 'ok') return false
  if (typeof account.cooldownUntil === 'number' && account.cooldownUntil > now) return false
  return true
}

export function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value)
}

export type VisibilityAllMode = 'all' | 'none' | 'invert'

export function computeVisibilityAllHidden(
  known: readonly string[],
  currentHidden: readonly string[],
  mode: VisibilityAllMode,
): string[] {
  return known.filter((id) => (mode === 'all' ? false : mode === 'none' ? true : !currentHidden.includes(id)))
}

/** Copy defined published catalog fields without inserting explicit `undefined` keys. */
export function pickPublishedModelFields(published: {
  name?: string
  contextWindow?: number
  maxTokens?: number
  reasoning?: boolean
  input?: string[]
  inputModalities?: string[]
  efforts?: string[]
}): Omit<BaseCatalogModel, 'id'> {
  const input = published.input ?? published.inputModalities
  return {
    ...(published.name === undefined ? {} : { name: published.name }),
    ...(published.contextWindow === undefined ? {} : { contextWindow: published.contextWindow }),
    ...(published.maxTokens === undefined ? {} : { maxTokens: published.maxTokens }),
    ...(published.reasoning === undefined ? {} : { reasoning: published.reasoning }),
    ...(input === undefined ? {} : { input }),
    ...(published.efforts === undefined ? {} : { efforts: published.efforts }),
  }
}

export interface ResolvableModelInfo {
  displayName: string
  contextWindow: number
  maxTokens: number
  reasoning: boolean
  input: readonly string[]
}

/** Resolve base and overridden model info once and build the shared model-row DTO fields. */
export function resolveModelDtoBase<TInfo extends ResolvableModelInfo>(
  id: string,
  contextWindowOverrides: Readonly<Record<string, number>>,
  resolve: (override?: number) => TInfo,
) {
  const fallback = resolve()
  const override = contextWindowOverrides[id]
  const info = override === undefined ? fallback : resolve(override)
  return {
    info,
    base: {
      id,
      name: info.displayName,
      contextWindow: info.contextWindow,
      defaultContextWindow: fallback.contextWindow,
      maxTokens: info.maxTokens,
      reasoning: info.reasoning,
      input: [...info.input],
      ...(override === undefined ? {} : { contextWindowOverride: override }),
    },
  }
}

export interface KeyPoolSettingsStoreLike<TSettings> {
  status(): TSettings
  read(): Promise<TSettings>
  update(patch: Partial<TSettings>): Promise<TSettings>
  setContextWindowOverride(model: string, contextWindow: number | null): Promise<TSettings>
}

export interface KeyPoolAccountPoolLike<
  TCredentials extends { baseURL?: string },
  TAccount extends { id: string; cooldownUntil?: number; authStatus?: string },
> {
  read(): Promise<{ rotationStrategy: AccountRotationStrategy; activeAccountId?: string } | null>
  listAccounts(): Promise<TAccount[]>
  addAccount(credentials: TCredentials, alias?: string): Promise<unknown>
  getFreshCredential(accountId: string, fetchFn: typeof fetch): Promise<TCredentials>
  setPrimary(accountId: string): Promise<unknown>
  setAlias(accountId: string, alias: string): Promise<unknown>
  deleteAccount(accountId: string): Promise<unknown>
  clearCooldown(accountId: string): Promise<unknown>
  clearAuthFailed?(accountId: string): Promise<unknown>
  setStrategy(strategy: AccountRotationStrategy): Promise<unknown>
}

export interface KeyPoolLoginManagerLike<TFlow extends { verificationUri: string }> {
  begin(): Promise<TFlow>
  status(id: string): Promise<TFlow>
  cancel(id: string): boolean
}

export interface KeyPoolCustomRouteContext<TStatus> {
  path: string
  method: string
  url: URL
  request: IncomingMessage
  emitModelsUpdated: () => void
  status: () => Promise<TStatus>
  send: (status: number, body: unknown) => void
  requirePost: () => boolean
  methodNotAllowed: () => void
}

export type KeyPoolVisibilityChange =
  | { kind: 'single'; model: string; visible: boolean }
  | { kind: 'all'; mode: VisibilityAllMode; nextHidden: string[] }

/** Load settings and pool state with safe fallbacks and assemble the common status/settings fields. */
export async function buildKeyPoolStatusBase<
  TProviderId extends string,
  TSettings extends BaseModelSettings<any>,
  TAccount extends { id: string; cooldownUntil?: number; authStatus?: string },
  TLoginFlow,
>(params: {
  providerId: TProviderId
  settingsStore: Pick<KeyPoolSettingsStoreLike<TSettings>, 'read' | 'status'>
  accountPool: Pick<KeyPoolAccountPoolLike<{ baseURL?: string }, TAccount>, 'read' | 'listAccounts'>
  serving: () => boolean
  conflict: () => string | null
  login?: { current(): TLoginFlow | null }
  projectAccounts?: (accounts: TAccount[]) => TAccount[]
}) {
  const settings = await params.settingsStore.read().catch(() => params.settingsStore.status())
  const data = await params.accountPool.read().catch(() => null)
  const rawAccounts = await params.accountPool.listAccounts().catch(() => [])
  const accounts = params.projectAccounts ? params.projectAccounts(rawAccounts) : rawAccounts
  const pool = {
    accounts,
    rotationStrategy: data?.rotationStrategy ?? 'sequential' as AccountRotationStrategy,
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
  }
  const usable = accounts.some((account) => isAccountUsable(account, Date.now()))
  // The composer badge reads `authenticated`; a disabled line must not keep a badge visible.
  const authenticated = usable && settings.enabled
  return {
    settings,
    baseStatus: {
      enabled: settings.enabled,
      providerId: params.providerId,
      baseURL: settings.baseURL,
      serving: params.serving(),
      conflict: params.conflict(),
      usable,
      authenticated,
      pool,
      catalogSynced: settings.catalogModels.length > 0,
      login: params.login?.current() ?? null,
    },
    settingsSummary: {
      baseURL: settings.baseURL,
      defaultContextWindow: settings.defaultContextWindow,
      defaultMaxTokens: settings.defaultMaxTokens,
      maxConcurrentRequests: settings.maxConcurrentRequests,
      streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    },
  }
}

/**
 * Register shared settings, account-pool, device-login, and model-management endpoints under
 * `routePrefix`. Registered unconditionally so users can still configure a contested provider id.
 */
export function registerKeyPoolRoutes<
  TSettings extends BaseModelSettings<any>,
  TCredentials extends { baseURL?: string },
  TAccount extends { id: string; cooldownUntil?: number; authStatus?: string },
  TStatus,
  TModelDto,
  TAuthResult,
  TLoginFlow extends { verificationUri: string },
>(
  ctx: Context,
  config: {
    routePrefix: string
    defaultBaseURL: string
    loginLabel: string
    settingsStore: KeyPoolSettingsStoreLike<TSettings>
    accountPool: KeyPoolAccountPoolLike<TCredentials, TAccount>
    fetchFn: typeof fetch
    bearerFor: (credentials: TCredentials) => string
    login?: KeyPoolLoginManagerLike<TLoginFlow>
    openBrowser?: (url: string) => void
    status: () => Promise<TStatus>
    onStatusRequest?: (method: string) => void
    positiveIntSettingKeys: readonly (keyof TSettings & string)[]
    extendSettingsPatch?: (body: Record<string, unknown>, patch: Partial<TSettings>) => void
    onSettingsUpdated?: (patch: Partial<TSettings>) => void
    validateAccountBaseUrl?: boolean
    buildApiKeyCredential: (input: { apiKey: string; addedAt: number; alias?: string; baseURL?: string }) => TCredentials
    onAccountAdded?: () => void
    testAccount: (input: { key: string; baseURL?: string }) => Promise<TAuthResult>
    allowRelogin?: boolean
    onLoginStatus?: (flow: TLoginFlow) => void
    projectModels: (settings: TSettings) => TModelDto[]
    knownModelIds: (settings: TSettings) => string[]
    applyEnabledModelIds?: (ids: string[] | null) => Promise<unknown>
    visibilityPatch?: (current: TSettings, change: KeyPoolVisibilityChange) => Partial<TSettings>
    handleCustomRoute: (route: KeyPoolCustomRouteContext<TStatus>) => Promise<void>
  },
): () => void {
  const { settingsStore, accountPool, fetchFn, status } = config
  // Default to a no-op opener because the settings card opens verification URLs via window.open.
  const openBrowser = config.openBrowser ?? (() => undefined)
  const escapedPrefix = config.routePrefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const prefixPattern = new RegExp(`^${escapedPrefix}\\/?`)
  const emitModelsUpdated = (): void => { ctx.emit?.('llm/adapters-updated') }

  const requireLogin = (response: ServerResponse): KeyPoolLoginManagerLike<TLoginFlow> | null => {
    if (config.login !== undefined) return config.login
    sendJson(response, 503, { ok: false, error: `${config.loginLabel} sign-in is unavailable in this composition.` })
    return null
  }

  return ctx.webServer.register({
    kind: 'prefix',
    path: config.routePrefix,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = url.pathname.replace(prefixPattern, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          config.onStatusRequest?.(method)
          return sendJson(response, 200, { ok: true, value: await status() })
        }

        if (path === 'settings') {
          if (!requirePostSameOrigin(request, response)) return
          const body = await readOptionalJsonBody(request)
          const patch: Partial<TSettings> = {}
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
          if (typeof body.baseURL === 'string') {
            const baseURL = body.baseURL.trim()
            if (baseURL !== '' && !isHttpUrl(baseURL)) {
              return sendJson(response, 400, { ok: false, error: 'baseURL must be an http(s) URL.' })
            }
            patch.baseURL = baseURL === '' ? config.defaultBaseURL : baseURL
          }
          for (const key of config.positiveIntSettingKeys) {
            const value = body[key]
            if (value === undefined) continue
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
              return sendJson(response, 400, { ok: false, error: `${key} must be a positive integer.` })
            }
            ;(patch as Record<string, unknown>)[key] = value
          }
          if (body.maxConcurrentRequests !== undefined) {
            const value = body.maxConcurrentRequests
            if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
              return sendJson(response, 400, { ok: false, error: 'maxConcurrentRequests must be a non-negative integer.' })
            }
            patch.maxConcurrentRequests = value
          }
          config.extendSettingsPatch?.(body, patch)
          if (Object.keys(patch).length > 0) {
            await settingsStore.update(patch)
            config.onSettingsUpdated?.(patch)
            emitModelsUpdated()
          }
          return sendJson(response, 200, { ok: true, value: await settingsStore.read() })
        }

        if (path === 'accounts') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (!requirePostSameOrigin(request, response)) return
          const body = await readOptionalJsonBody(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          try {
            if (action === 'add') {
              const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
              if (apiKey === '') return sendJson(response, 400, { ok: false, error: 'API key is required.' })
              const alias = typeof body.alias === 'string' && body.alias.trim() !== '' ? body.alias.trim() : undefined
              const baseURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? body.baseURL.trim() : undefined
              if (config.validateAccountBaseUrl && baseURL !== undefined && !isHttpUrl(baseURL)) {
                return sendJson(response, 400, { ok: false, error: 'baseURL must be an http(s) URL.' })
              }
              await accountPool.addAccount(config.buildApiKeyCredential({
                apiKey,
                addedAt: Date.now(),
                ...(alias === undefined ? {} : { alias }),
                ...(baseURL === undefined ? {} : { baseURL }),
              }), alias)
              config.onAccountAdded?.()
            } else if (action === 'test') {
              let key = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
              let baseURL = typeof body.baseURL === 'string' && body.baseURL.trim() !== '' ? body.baseURL.trim() : undefined
              if (key === '' && accountId !== undefined) {
                const credentials = await accountPool.getFreshCredential(accountId, fetchFn)
                key = config.bearerFor(credentials)
                baseURL = credentials.baseURL ?? baseURL
              }
              if (key === '') return sendJson(response, 400, { ok: false, error: 'Provide an API key or a stored account to test.' })
              const value = await config.testAccount({ key, ...(baseURL === undefined ? {} : { baseURL }) })
              return sendJson(response, 200, { ok: true, value })
            } else if (accountId === undefined) {
              return sendJson(response, 400, { ok: false, error: 'accountId is required.' })
            } else if (action === 'set-primary') {
              await accountPool.setPrimary(accountId)
            } else if (action === 'set-alias' && typeof body.alias === 'string') {
              await accountPool.setAlias(accountId, body.alias)
            } else if (action === 'delete') {
              await accountPool.deleteAccount(accountId)
            } else if (action === 'clear-cooldown') {
              await accountPool.clearCooldown(accountId)
            } else if (action === 'relogin' && config.allowRelogin && accountPool.clearAuthFailed !== undefined) {
              await accountPool.clearAuthFailed(accountId)
            } else if (action === 'strategy'
              && (body.strategy === 'sequential' || body.strategy === 'round-robin' || body.strategy === 'sticky')) {
              await accountPool.setStrategy(body.strategy)
            } else {
              return sendJson(response, 400, { ok: false, error: 'Unsupported account action.' })
            }
          } catch (error) {
            return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
          }
          return sendJson(response, 200, { ok: true, value: await status() })
        }

        if (path === 'login/start') {
          if (!requirePostSameOrigin(request, response)) return
          const login = requireLogin(response)
          if (login === null) return
          try {
            const flow = await login.begin()
            if (flow.verificationUri !== '') openBrowser(flow.verificationUri)
            return sendJson(response, 200, { ok: true, value: flow })
          } catch (error) {
            return sendJson(response, 502, { ok: false, error: firstLine(error instanceof Error ? error.message : error, 300) })
          }
        }

        if (path === 'login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          const login = requireLogin(response)
          if (login === null) return
          const id = url.searchParams.get('id') ?? ''
          if (id === '') return sendJson(response, 400, { ok: false, error: 'login id is required.' })
          try {
            const flow = await login.status(id)
            config.onLoginStatus?.(flow)
            return sendJson(response, 200, { ok: true, value: flow })
          } catch (error) {
            return sendJson(response, 404, { ok: false, error: firstLine(error instanceof Error ? error.message : error, 300) })
          }
        }

        if (path === 'login/cancel') {
          if (!requirePostSameOrigin(request, response)) return
          const login = requireLogin(response)
          if (login === null) return
          const body = await readOptionalJsonBody(request)
          const id = typeof body.id === 'string' ? body.id : ''
          if (id === '') return sendJson(response, 400, { ok: false, error: 'login id is required.' })
          return sendJson(response, 200, { ok: true, value: { cancelled: login.cancel(id) } })
        }

        if (path === 'models') {
          if (method === 'GET') {
            const current = await settingsStore.read()
            return sendJson(response, 200, { ok: true, value: { models: config.projectModels(current), enabledModelIds: current.enabledModelIds } })
          }
          if (!requirePostSameOrigin(request, response)) return
          const body = await readOptionalJsonBody(request)
          let touched = false
          if (body.enabledModelIds === null || Array.isArray(body.enabledModelIds)) {
            const ids = body.enabledModelIds === null ? null : body.enabledModelIds.filter((id): id is string => typeof id === 'string')
            if (config.applyEnabledModelIds !== undefined) await config.applyEnabledModelIds(ids)
            else await settingsStore.update({ enabledModelIds: ids } as Partial<TSettings>)
            touched = true
          }
          if (typeof body.enabled === 'boolean') {
            await settingsStore.update({ enabled: body.enabled } as Partial<TSettings>)
            touched = true
          }
          if (touched) emitModelsUpdated()
          return sendJson(response, 200, { ok: true, value: await status() })
        }

        if (path === 'models/visibility' || path === 'models/visibility-all') {
          if (!requirePostSameOrigin(request, response)) return
          const body = await readOptionalJsonBody(request)
          const current = await settingsStore.read()
          const known = config.knownModelIds(current)
          let change: KeyPoolVisibilityChange
          if (path === 'models/visibility') {
            const model = typeof body.model === 'string' ? body.model.trim() : ''
            if (!known.includes(model)) {
              return sendJson(response, 400, { ok: false, error: `${JSON.stringify(model)} is not one of this route's models` })
            }
            change = { kind: 'single', model, visible: body.visible !== false }
          } else {
            const mode = body.mode
            if (mode !== 'all' && mode !== 'none' && mode !== 'invert') {
              return sendJson(response, 400, { ok: false, error: 'mode must be one of "all", "none" or "invert"' })
            }
            change = { kind: 'all', mode, nextHidden: computeVisibilityAllHidden(known, current.hiddenModels, mode) }
          }
          const hidden = new Set(current.hiddenModels)
          if (change.kind === 'single') {
            if (!change.visible) hidden.add(change.model)
            else hidden.delete(change.model)
          }
          const patch = config.visibilityPatch !== undefined
            ? config.visibilityPatch(current, change)
            : ({ hiddenModels: change.kind === 'all' ? change.nextHidden : [...hidden] } as Partial<TSettings>)
          await settingsStore.update(patch)
          emitModelsUpdated()
          return sendJson(response, 200, { ok: true, value: await status() })
        }

        if (path === 'models/context-window') {
          if (!requirePostSameOrigin(request, response)) return
          const body = await readOptionalJsonBody(request)
          const model = typeof body.model === 'string' ? body.model.trim() : ''
          if (model === '') return sendJson(response, 400, { ok: false, error: 'this action needs a model id' })
          const value = body.contextWindow
          if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)) {
            return sendJson(response, 400, { ok: false, error: 'contextWindow must be a positive integer, or null to restore the default.' })
          }
          await settingsStore.setContextWindowOverride(model, value)
          emitModelsUpdated()
          return sendJson(response, 200, { ok: true, value: await status() })
        }

        let responded = false
        const send = (statusCode: number, body: unknown): void => {
          responded = true
          sendJson(response, statusCode, body)
        }
        await config.handleCustomRoute({
          path,
          method,
          url,
          request,
          emitModelsUpdated,
          status,
          send,
          requirePost: () => {
            if (requirePostSameOrigin(request, response)) return true
            responded = true
            return false
          },
          methodNotAllowed: () => {
            responded = true
            sendMethodNotAllowed(response)
          },
        })
        if (!responded) sendJson(response, 404, { ok: false, error: 'not-found' })
      } catch (error) {
        return sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
