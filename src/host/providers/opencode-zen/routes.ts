import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  OPENCODE_ZEN_PROVIDER_ID,
  OPENCODE_ZEN_ROUTE_PREFIX,
  isOpenCodeZenReasoningEffort,
  type OpenCodeZenStatusDto,
} from '../../../shared/opencode-zen-contracts.ts'
import { openCodeZenModelOptions, type OpenCodeZenCatalogManager } from './model-catalog.ts'
import { OpenCodeZenCredentialStore, OpenCodeZenSettingsStore, type OpenCodeZenSettingsPatch } from './token-store.ts'
import { readOpenCodeZenCacheStats, resetOpenCodeZenCacheStats } from './cache-stats.ts'
import { readOpenCodeZenCacheHint } from './adapter.ts'
import { testOpenCodeZenConnection } from './client.ts'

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

export interface OpenCodeZenRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  catalog?: OpenCodeZenCatalogManager
}

export async function getOpenCodeZenWebStatus(
  store: OpenCodeZenCredentialStore,
  settingsStore: OpenCodeZenSettingsStore,
  options: OpenCodeZenRouteOptions = {},
): Promise<OpenCodeZenStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const entries = options.catalog?.entriesNow()
  const models = entries === undefined ? [] : openCodeZenModelOptions(entries, settings)
  const cacheStats = readOpenCodeZenCacheStats()
  const cacheHint = readOpenCodeZenCacheHint(undefined)
  return {
    providerId: OPENCODE_ZEN_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: true,
    hasCredentials: credentials?.apiKey != null,
    keyless: true,
    storagePath: store.path(),
    models,
    freeModelCount: models.filter(model => model.free).length,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>): OpenCodeZenSettingsPatch {
  const patch: OpenCodeZenSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) throw new Error('enabledModelIds must be a string array')
    patch.enabledModelIds = [...new Set(body.enabledModelIds as string[])]
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (value === null) { overrides[id] = null; continue }
      if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) throw new Error('contextWindowOverrides values must be positive integers or null')
      overrides[id] = value
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort === null) patch.defaultReasoningEffort = null
    else if (isOpenCodeZenReasoningEffort(body.defaultReasoningEffort)) patch.defaultReasoningEffort = body.defaultReasoningEffort
    else throw new Error('defaultReasoningEffort is not a known effort')
  }
  return patch
}

/**
 * The card is how a keyless install first uses the line, so this route is registered
 * unconditionally; only the mutations carry the same-origin check.
 */
/**
 * The card is how a keyless install first uses the line, so this route is registered
 * unconditionally; only the mutations carry the same-origin check.
 */
export function registerOpenCodeZenRoutes(
  ctx: Context,
  store: OpenCodeZenCredentialStore = new OpenCodeZenCredentialStore(),
  settingsStore: OpenCodeZenSettingsStore = new OpenCodeZenSettingsStore(),
  options: OpenCodeZenRouteOptions = {},
): () => void {
  const status = () => getOpenCodeZenWebStatus(store, settingsStore, options)
  return ctx.webServer.register({
    kind: 'prefix', path: OPENCODE_ZEN_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === OPENCODE_ZEN_ROUTE_PREFIX ? '' : pathname.slice(OPENCODE_ZEN_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'settings') {
          if (method !== 'POST' && method !== 'PATCH') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = parseSettingsPatch(await readJson(request))
          await settingsStore.updateSettings(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'credentials') {
          if (method === 'DELETE') {
            if (!isSameOriginMutation(request)) return crossOrigin(response)
            await store.delete()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'PUT' && method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '') throw new Error('apiKey is required')
          await store.write({ apiKey, authenticatedAt: Date.now() })
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'connection' || path === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const credentials = await store.read().catch(() => null)
          const model = typeof body.model === 'string' && body.model !== '' ? body.model : 'big-pickle'
          return sendJson(response, 200, { ok: true, value: await testOpenCodeZenConnection(credentials, model, options.fetchFn ?? fetch) })
        }
        if (path === 'models/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const credentials = await store.read().catch(() => null)
          if (options.catalog !== undefined) await options.catalog.refresh(credentials, options.fetchFn ?? fetch)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'cache/reset') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          resetOpenCodeZenCacheStats()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}