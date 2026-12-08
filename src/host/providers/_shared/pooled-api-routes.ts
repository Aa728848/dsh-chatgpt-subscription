/**
 * Shared HTTP route handler for pooled API-key lines with endpoint-scoped live catalogs
 * (`chatgpt-api` and `claude-api`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'

const MAX_BODY_BYTES = 64 * 1024

export function sendRouteJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}

function methodNotAllowed(response: ServerResponse): void {
  sendRouteJson(response, 405, { ok: false, error: 'Method Not Allowed' })
}

function crossOrigin(response: ServerResponse): void {
  sendRouteJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => {
      total += chunk.length
      if (total > MAX_BODY_BYTES) { reject(new Error('Request body too large')); request.destroy(); return }
      chunks.push(chunk)
    })
    request.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      try { resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>) }
      catch { reject(new Error('Malformed JSON request')) }
    })
    request.on('error', reject)
  })
}

export function readRouteOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

export interface PooledApiBasePatch {
  enabled?: boolean
  baseUrl?: string | null
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: string | null
}

export type BaseUrlNormalizer = (value: unknown) => { ok: true; value: string } | { ok: false; reason: string }

export function parseCommonPooledSettingsPatch(
  body: Record<string, unknown>,
  catalogIds: ReadonlySet<string>,
  normalizeBaseUrl: BaseUrlNormalizer,
  isReasoningEffort: (value: unknown) => boolean,
): PooledApiBasePatch {
  const patch: PooledApiBasePatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.baseUrl !== undefined) {
    if (body.baseUrl === null) patch.baseUrl = null
    else {
      const normalized = normalizeBaseUrl(body.baseUrl)
      if (!normalized.ok) throw new Error('Invalid baseUrl (' + normalized.reason + ').')
      patch.baseUrl = normalized.value
    }
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) {
      throw new Error('enabledModelIds must be a string array')
    }
    const selected = [...new Set(body.enabledModelIds as string[])]
    if (selected.some(id => !catalogIds.has(id))) {
      throw new Error('enabledModelIds contains a model outside the current catalog')
    }
    patch.enabledModelIds = selected
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) {
      throw new Error('contextWindowOverrides must be an object')
    }
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (!catalogIds.has(id)) throw new Error('contextWindowOverrides contains an unknown model')
      if (value === null) overrides[id] = null
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000) overrides[id] = value
      else throw new Error('context window override must be null or a positive safe integer')
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort !== null && !isReasoningEffort(body.defaultReasoningEffort)) {
      throw new Error('invalid reasoning effort')
    }
    patch.defaultReasoningEffort = body.defaultReasoningEffort as string | null
  }
  return patch
}

export function requireBooleanField(body: Record<string, unknown>, key: string): boolean | undefined {
  if (body[key] === undefined) return undefined
  if (typeof body[key] !== 'boolean') throw new Error(`${key} must be boolean`)
  return body[key]
}

interface AccountLike<TCreds extends { baseUrl: string; apiKey: string }> {
  readonly id: string
  readonly credentials: TCreds
}

export interface PooledApiPoolLike<TCreds extends { baseUrl: string; apiKey: string }> {
  stableAccount(): Promise<AccountLike<TCreds> | null>
  saveAccount(input: { accountId?: string; alias?: string; baseUrl: string; apiKey?: string }): Promise<unknown>
  setStrategy(strategy: 'sequential' | 'round-robin' | 'sticky'): Promise<unknown>
  setPrimary(accountId: string): Promise<unknown>
  deleteAccount(accountId: string): Promise<unknown>
  clearCooldown(accountId: string): Promise<unknown>
  clearAuthFailed(accountId: string): Promise<unknown>
  accountForTest(accountId?: string): Promise<AccountLike<TCreds> | null>
}

export interface PooledApiCatalogLike {
  warm(): Promise<unknown>
  reset(): void
  startRefresh(force?: boolean): void
  refresh(force?: boolean): Promise<boolean>
}

export interface RegisterPooledApiRoutesConfig<
  TCreds extends { baseUrl: string; apiKey: string },
  TPatch extends PooledApiBasePatch,
  TStatus,
  TConnection,
> {
  readonly ctx: Context
  readonly routePrefix: string
  readonly defaultBaseUrl: string
  readonly brandLabel: string
  readonly pool: PooledApiPoolLike<TCreds>
  readonly settingsStore: {
    read(): Promise<{ baseUrl: string }>
    update(patch: TPatch): Promise<{ baseUrl: string }>
  }
  readonly catalog: PooledApiCatalogLike
  readonly normalizeBaseUrl: BaseUrlNormalizer
  readonly parseSettingsPatch: (body: Record<string, unknown>) => TPatch
  readonly status: () => Promise<TStatus>
  readonly primaryChanged: (before: AccountLike<TCreds> | null, after: AccountLike<TCreds> | null) => boolean
  readonly testConnection: (credentials: TCreds) => Promise<TConnection>
  readonly enableLegacyKeyRoute?: boolean
}

export function registerPooledApiRoutes<
  TCreds extends { baseUrl: string; apiKey: string },
  TPatch extends PooledApiBasePatch,
  TStatus,
  TConnection,
>(config: RegisterPooledApiRoutesConfig<TCreds, TPatch, TStatus, TConnection>): () => void {
  const { ctx, routePrefix, defaultBaseUrl, brandLabel, pool, settingsStore, catalog, status } = config
  const changed = async (catalogChanged = true) => {
    if (catalogChanged) {
      catalog.reset()
      ctx.emit?.('llm/adapters-updated')
      catalog.startRefresh(true)
    }
    return status()
  }
  return ctx.webServer.register({
    kind: 'prefix',
    path: routePrefix,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const route = pathname === routePrefix ? '' : pathname.slice(routePrefix.length).replace(/^[/]/, '')
      const method = request.method ?? 'GET'
      try {
        if (route === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendRouteJson(response, 200, { ok: true, value: await status() })
        }
        if (route === 'settings') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = config.parseSettingsPatch(await readJson(request))
          const before = await settingsStore.read()
          const primary = await pool.stableAccount()
          const beforeBaseUrl = primary?.credentials.baseUrl ?? before.baseUrl
          if (patch.baseUrl !== undefined && primary !== null) {
            await pool.saveAccount({
              accountId: primary.id,
              baseUrl: patch.baseUrl === null ? defaultBaseUrl : patch.baseUrl,
            })
          }
          const settingsPatch = patch.baseUrl !== undefined && primary !== null
            ? { ...patch, baseUrl: undefined } as TPatch
            : patch
          const next = await settingsStore.update(settingsPatch)
          const afterPrimary = await pool.stableAccount()
          const afterBaseUrl = afterPrimary?.credentials.baseUrl ?? next.baseUrl
          const baseUrlChanged = afterBaseUrl !== beforeBaseUrl
          if (baseUrlChanged) {
            catalog.reset()
            catalog.startRefresh(true)
          }
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined
            || patch.contextWindowOverrides !== undefined || patch.defaultReasoningEffort !== undefined
            || baseUrlChanged) {
            ctx.emit?.('llm/adapters-updated')
          }
          return sendRouteJson(response, 200, { ok: true, value: await status() })
        }
        if (route === 'accounts') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const action = typeof body.action === 'string' ? body.action : 'save'
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          const beforePrimary = await pool.stableAccount()
          if (action === 'save') {
            const baseUrl = config.normalizeBaseUrl(body.baseUrl)
            if (!baseUrl.ok) throw new Error('Invalid baseUrl (' + baseUrl.reason + ').')
            await pool.saveAccount({
              ...(accountId === undefined ? {} : { accountId }),
              ...(typeof body.alias === 'string' ? { alias: body.alias } : {}),
              baseUrl: baseUrl.value,
              ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
            })
          } else if (action === 'strategy') {
            const strategy = body.strategy
            if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
              throw new Error('Unsupported rotation strategy.')
            }
            await pool.setStrategy(strategy)
          } else {
            if (accountId === undefined || accountId === '') throw new Error('An account id is required.')
            if (action === 'set-primary') await pool.setPrimary(accountId)
            else if (action === 'delete') await pool.deleteAccount(accountId)
            else if (action === 'clear-cooldown') await pool.clearCooldown(accountId)
            else if (action === 'clear-auth') await pool.clearAuthFailed(accountId)
            else throw new Error('Unsupported account action.')
          }
          const afterPrimary = await pool.stableAccount()
          return sendRouteJson(response, 200, { ok: true, value: await changed(config.primaryChanged(beforePrimary, afterPrimary)) })
        }
        if (config.enableLegacyKeyRoute && route === 'key') {
          if (method === 'DELETE') {
            if (!isSameOriginMutation(request)) return crossOrigin(response)
            const primary = await pool.stableAccount()
            if (primary !== null) await pool.deleteAccount(primary.id)
            return sendRouteJson(response, 200, { ok: true, value: await changed() })
          }
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(`A valid ${brandLabel} key is required.`)
          const primary = await pool.stableAccount()
          await pool.saveAccount({
            ...(primary === null ? {} : { accountId: primary.id }),
            baseUrl: primary?.credentials.baseUrl ?? (await settingsStore.read()).baseUrl,
            apiKey,
          })
          return sendRouteJson(response, 200, { ok: true, value: await changed() })
        }
        if (route === 'test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const accountId = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined
          const account = await pool.accountForTest(accountId)
          if (account === null) {
            return sendRouteJson(response, 200, {
              ok: true,
              value: {
                connected: false, latencyMs: 0, checkedAt: Date.now(), modelCount: 0,
                error: `${brandLabel} has no configured account.`,
              },
            })
          }
          return sendRouteJson(response, 200, { ok: true, value: await config.testConnection(account.credentials) })
        }
        if (route === 'catalog/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          await catalog.refresh(true)
          return sendRouteJson(response, 200, { ok: true, value: await status() })
        }
        return sendRouteJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendRouteJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

export async function warmPooledApiCatalogOnStartup(catalog: PooledApiCatalogLike): Promise<void> {
  await catalog.warm()
  catalog.startRefresh(false)
}
