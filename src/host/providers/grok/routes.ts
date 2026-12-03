import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { t } from '../../common/i18n/index.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { GROK_PROVIDER_ID, GROK_ROUTE_PREFIX, isGrokReasoningEffort, type GrokCatalogDto, type GrokLoginDto, type GrokStatusDto } from '../../../shared/grok-contracts.ts'
import { GROK_MODEL_CATALOG, grokModelOptions, type GrokCatalogManager } from './model-catalog.ts'
import { GrokCredentialStore, GrokSettingsStore, parseGrokCredentials, readGrokBuildCredentials, type GrokSettingsPatch } from './token-store.ts'
import { readGrokCacheStats, resetGrokCacheStats } from './cache-stats.ts'
import { readGrokCacheHint } from './adapter.ts'
import { testGrokConnection } from './client.ts'
import { GrokLoginManager } from './oauth.ts'
import { clearGrokQuota, readGrokQuota, refreshGrokQuota } from './quota.ts'
import { GrokAccountPool } from './pool.ts'

const MAX_BODY_BYTES = 64 * 1024
function sendJson(response: ServerResponse, status: number, body: unknown): void { response.writeHead(status, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(body)) }
function methodNotAllowed(response: ServerResponse): void { sendJson(response, 405, { ok: false, error: 'Method Not Allowed' }) }
function crossOrigin(response: ServerResponse): void { sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' }) }
async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let total = 0
    request.on('data', (chunk: Buffer) => { total += chunk.length; if (total > MAX_BODY_BYTES) { reject(new Error('Request body too large')); request.destroy(); return } chunks.push(chunk) })
    request.on('end', () => { const raw = Buffer.concat(chunks).toString('utf8'); try { resolve(raw === '' ? {} : JSON.parse(raw) as Record<string, unknown>) } catch { reject(new Error('Malformed JSON request')) } })
    request.on('error', reject)
  })
}
function readOption<T>(value: T | (() => T) | undefined, fallback: T): T { return typeof value === 'function' ? (value as () => T)() : value ?? fallback }
function knownModelIds(catalog: GrokCatalogManager): Set<string> {
  const ids = new Set<string>(GROK_MODEL_CATALOG.map(item => item.id))
  for (const item of catalog.snapshot().entries) ids.add(item.id)
  return ids
}
export interface GrokRouteOptions { fetchFn?: typeof fetch; serving?: boolean | (() => boolean); conflict?: string | null | (() => string | null) }
function catalogDto(catalog: GrokCatalogManager): GrokCatalogDto {
  const snapshot = catalog.snapshot()
  return { source: snapshot.source, fetchedAt: snapshot.fetchedAt === 0 ? null : snapshot.fetchedAt, count: snapshot.entries.length }
}

export async function getGrokWebStatus(settingsStore: GrokSettingsStore, catalog: GrokCatalogManager, login: GrokLoginManager, pool: GrokAccountPool, options: GrokRouteOptions = {}): Promise<GrokStatusDto> {
  const [poolData, settings, poolStorage] = await Promise.all([pool.read(), settingsStore.read(), pool.poolStorage().catch(() => undefined)])
  const accounts = pool.summariesOf(poolData)
  const primary = poolData.accounts.find(account => account.isPrimary) ?? poolData.accounts[0]
  const credentials = primary?.credentials ?? null
  await catalog.restore()
  const snapshot = catalog.snapshot()
  const cacheStats = readGrokCacheStats()
  const cacheHint = readGrokCacheHint(undefined)
  const quota = readGrokQuota(credentials)
  return {
    providerId: GROK_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: accounts.length > 0,
    hasCredentials: accounts.length > 0,
    authMode: credentials?.mode ?? null,
    accountLabel: credentials?.accountLabel ?? null,
    expiresAt: credentials?.expiresAt ?? null,
    storagePath: pool.path(),
    accounts,
    ...(poolData.activeAccountId === undefined ? {} : { activeAccountId: poolData.activeAccountId }),
    rotationStrategy: poolData.rotationStrategy,
    ...(poolStorage === undefined ? {} : { poolStorage }),
    hasWebCookie: credentials?.webCookie !== null && credentials?.webCookie !== undefined,
    login: login.status(),
    models: grokModelOptions(snapshot.entries, settings, snapshot.source),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    catalog: catalogDto(catalog),
    quotaSupported: credentials?.mode === 'subscription',
    ...(quota === undefined ? {} : { quota }),
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: GrokCatalogManager): GrokSettingsPatch {
  const patch: GrokSettingsPatch = {}
  if (body.enabled !== undefined) { if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean'); patch.enabled = body.enabled }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) throw new Error('enabledModelIds must be a string array')
    const known = knownModelIds(catalog)
    const ids = body.enabledModelIds as string[]
    if (ids.some(id => !known.has(id))) throw new Error('enabledModelIds contains an unknown model')
    patch.enabledModelIds = [...new Set(ids)]
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const known = knownModelIds(catalog)
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (!known.has(id)) throw new Error('contextWindowOverrides contains an unknown model')
      if (value === null) overrides[id] = null
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000) overrides[id] = value
      else throw new Error('context window override must be null or a positive safe integer')
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort !== null && !isGrokReasoningEffort(body.defaultReasoningEffort)) throw new Error('defaultReasoningEffort must be low, medium, high, xhigh or null')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  return patch
}

/** Route table mirrored by src/client/providers/grok/api.ts. */
export function registerGrokRoutes(ctx: Context, store: GrokCredentialStore, settingsStore: GrokSettingsStore, catalog: GrokCatalogManager, login: GrokLoginManager, pool: GrokAccountPool, options: GrokRouteOptions = {}): () => void {
  const status = () => getGrokWebStatus(settingsStore, catalog, login, pool, options)
  return ctx.webServer.register({
    kind: 'prefix', path: GROK_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === GROK_ROUTE_PREFIX ? '' : pathname.slice(GROK_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') { if (method !== 'GET') return methodNotAllowed(response); return sendJson(response, 200, { ok: true, value: await status() }) }
        if (path === 'credentials') {
          if (method === 'DELETE') {
            if (!isSameOriginMutation(request)) return crossOrigin(response)
            const data = await pool.read()
            for (const account of data.accounts) await pool.deleteAccount(account.id).catch(() => undefined)
            await store.delete()
            resetGrokCacheStats()
            clearGrokQuota()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'PUT' && method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(t('sc.apiKeyEmpty', { provider: 'Grok' }))
          const credentials = parseGrokCredentials({ mode: 'api-key', apiKey, accountLabel: typeof body.alias === 'string' && body.alias.trim() !== '' ? body.alias.trim() : 'xAI API', authenticatedAt: Date.now() })
          const account = await pool.addAccount(credentials)
          resetGrokCacheStats()
          clearGrokQuota()
          void catalog.warm(account.credentials, options.fetchFn ?? fetch).catch(() => undefined)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'accounts') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          if (action === 'delete' && accountId !== undefined) await pool.deleteAccount(accountId)
          else if (action === 'set-primary' && accountId !== undefined) await pool.setPrimary(accountId)
          else if (action === 'clear-cooldown' && accountId !== undefined) await pool.clearCooldown(accountId)
          else if (action === 'strategy') await pool.setStrategy(body.strategy === 'round-robin' || body.strategy === 'sticky' ? body.strategy : 'sequential')
          else throw new Error('Unsupported account action.')
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'login/start') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await login.start() })
        }
        if (path === 'login/poll') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const before = login.status().state
          const next = await login.poll()
          if (next.state === 'complete' && before !== 'complete') {
            resetGrokCacheStats()
            const credentials = await pool.getFreshCredential(undefined, options.fetchFn ?? fetch).catch(() => null)
            if (credentials !== null) {
              void catalog.warm(credentials, options.fetchFn ?? fetch).catch(() => undefined)
              void refreshGrokQuota(credentials, options.fetchFn ?? fetch).catch(() => undefined)
            }
            ctx.emit?.('llm/adapters-updated')
          }
          return sendJson(response, 200, { ok: true, value: next })
        }
        if (path === 'login/import') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const credentials = await readGrokBuildCredentials()
          const account = await pool.addAccount(credentials)
          resetGrokCacheStats()
          clearGrokQuota()
          void catalog.warm(account.credentials, options.fetchFn ?? fetch).catch(() => undefined)
          void refreshGrokQuota(account.credentials, options.fetchFn ?? fetch).catch(() => undefined)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'settings') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (method !== 'POST' && method !== 'PATCH') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = parseSettingsPatch(await readJson(request), catalog)
          await settingsStore.updateSettings(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'catalog/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const credentials = await pool.getFreshCredential(undefined, options.fetchFn ?? fetch)
          const before = catalog.fingerprint()
          await catalog.refresh(credentials, options.fetchFn ?? fetch)
          const changed = before !== catalog.fingerprint()
          if (changed) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: { catalog: catalogDto(catalog), changed } })
        }
        if (path === 'connection' || path === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await testGrokConnection(store, settingsStore, catalog, options.fetchFn ?? fetch) })
        }
        if (path === 'cookie') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          if (method === 'DELETE') {
            const data = await pool.read()
            const primary = data.accounts.find(account => account.isPrimary) ?? data.accounts[0]
            if (primary !== undefined) await pool.updateAccountCredentials(primary.id, { ...primary.credentials, webCookie: null })
            clearGrokQuota()
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'POST' && method !== 'PUT') return methodNotAllowed(response)
          const body = await readJson(request)
          const cookie = typeof body.cookie === 'string' ? body.cookie.trim() : ''
          if (cookie === '' || cookie.length > 32 * 1024) throw new Error('Cookie header is empty or too large.')
          const data = await pool.read()
          const primary = data.accounts.find(account => account.isPrimary) ?? data.accounts[0]
          if (primary === undefined) throw new Error(t('sc.apiKeyEmpty', { provider: 'Grok' }))
          const credentials = parseGrokCredentials({ ...primary.credentials, webCookie: cookie })
          await pool.updateAccountCredentials(primary.id, credentials)
          clearGrokQuota()
          void refreshGrokQuota(credentials, options.fetchFn ?? fetch).catch(() => undefined)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'quota') {
          if (method !== 'GET') return methodNotAllowed(response)
          const credentials = await pool.getFreshCredential(undefined, options.fetchFn ?? fetch).catch(() => null)
          if (credentials === null || credentials.mode !== 'subscription') return sendJson(response, 200, { ok: true, value: null })
          try { return sendJson(response, 200, { ok: true, value: await refreshGrokQuota(credentials, options.fetchFn ?? fetch) }) }
          catch (error) { return sendJson(response, 200, { ok: true, value: null, warning: error instanceof Error ? error.message : String(error) }) }
        }
        if (path === 'cache/reset') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          resetGrokCacheStats()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
export type { GrokLoginDto }
