import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { t } from '../../common/i18n/index.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  LONGCAT_PROVIDER_ID,
  LONGCAT_ROUTE_PREFIX,
  isLongcatImageDetail,
  isLongcatReasoningEffort,
  type LongcatCatalogDto,
  type LongcatStatusDto,
} from '../../../shared/longcat-contracts.ts'
import { LONGCAT_MODEL_CATALOG, longcatModelOptions, type LongcatCatalogManager } from './model-catalog.ts'
import { LongcatCredentialStore, LongcatSettingsStore, parseLongcatCredentials, type LongcatSettingsPatch } from './token-store.ts'
import { readLongcatCacheStats, resetLongcatCacheStats } from './cache-stats.ts'
import { readLongcatCacheHint } from './adapter.ts'
import { testLongcatConnection } from './client.ts'

const MAX_BODY_BYTES = 64 * 1024
function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}
function methodNotAllowed(response: ServerResponse): void { sendJson(response, 405, { ok: false, error: 'Method Not Allowed' }) }
function crossOrigin(response: ServerResponse): void { sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' }) }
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
function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}
/** The model ids a settings patch may name: the live catalog plus the bundled table. */
function knownModelIds(catalog: LongcatCatalogManager): Set<string> {
  const ids = new Set<string>(LONGCAT_MODEL_CATALOG.map(item => item.id))
  for (const item of catalog.snapshot().entries) ids.add(item.id)
  return ids
}

export interface LongcatRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
}

function catalogDto(catalog: LongcatCatalogManager): LongcatCatalogDto {
  const snapshot = catalog.snapshot()
  return { source: snapshot.source, fetchedAt: snapshot.fetchedAt === 0 ? null : snapshot.fetchedAt, count: snapshot.entries.length }
}

export async function getLongcatWebStatus(
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  options: LongcatRouteOptions = {},
): Promise<LongcatStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  await catalog.restore()
  const snapshot = catalog.snapshot()
  const cacheStats = readLongcatCacheStats()
  const cacheHint = readLongcatCacheHint(undefined)
  return {
    providerId: LONGCAT_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    models: longcatModelOptions(snapshot.entries, settings, snapshot.source),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    catalog: catalogDto(catalog),
    quotaSupported: false,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: LongcatCatalogManager): LongcatSettingsPatch {
  const patch: LongcatSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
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
    if (body.defaultReasoningEffort !== null && !isLongcatReasoningEffort(body.defaultReasoningEffort)) throw new Error('defaultReasoningEffort must be none, high or null')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  if (body.imageDetail !== undefined) {
    if (!isLongcatImageDetail(body.imageDetail)) throw new Error('invalid image detail')
    patch.imageDetail = body.imageDetail
  }
  return patch
}

/** Route table mirrored by src/client/providers/longcat/api.ts. */
export function registerLongcatRoutes(
  ctx: Context,
  store: LongcatCredentialStore,
  settingsStore: LongcatSettingsStore,
  catalog: LongcatCatalogManager,
  options: LongcatRouteOptions = {},
): () => void {
  const status = () => getLongcatWebStatus(store, settingsStore, catalog, options)
  return ctx.webServer.register({
    kind: 'prefix', path: LONGCAT_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === LONGCAT_ROUTE_PREFIX ? '' : pathname.slice(LONGCAT_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'credentials') {
          if (method === 'DELETE') {
            if (!isSameOriginMutation(request)) return crossOrigin(response)
            await store.delete()
            resetLongcatCacheStats()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'PUT' && method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(t('sc.apiKeyEmpty', { provider: 'LongCat' }))
          await store.write(parseLongcatCredentials({ apiKey, authenticatedAt: Date.now() }))
          resetLongcatCacheStats()
          // A new key may be on another plan; the next listing is fetched, not awaited.
          void catalog.warm(apiKey, options.fetchFn ?? fetch).catch(() => undefined)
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
          const credentials = await store.read()
          if (credentials === null) throw new Error(t('sc.apiKeyEmpty', { provider: 'LongCat' }))
          const before = catalog.fingerprint()
          await catalog.refresh(credentials.apiKey, options.fetchFn ?? fetch)
          const changed = before !== catalog.fingerprint()
          // Only an actual id change rebuilds the picker; a 60s poll that re-reads the
          // same listing must not (see the catalog announce rule).
          if (changed) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: { catalog: catalogDto(catalog), changed } })
        }
        if (path === 'connection' || path === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await testLongcatConnection(store, settingsStore, catalog, options.fetchFn ?? fetch) })
        }
        if (path === 'cache/reset') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          resetLongcatCacheStats()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

