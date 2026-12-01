import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { t } from '../../common/i18n/index.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  VOLCENGINE_ARK_PROVIDER_ID,
  VOLCENGINE_ARK_ROUTE_PREFIX,
  isArkImageDetail,
  isArkPlanId,
  isArkReasoningEffort,
  type ArkQuotaDto,
  type ArkStatusDto,
} from '../../../shared/volcengine-ark-contracts.ts'
import { ARK_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import { ArkCredentialStore, ArkSettingsStore, parseArkCredentials, type ArkSettingsPatch } from './token-store.ts'
import { readArkCacheStats, resetArkCacheStats } from './cache-stats.ts'
import { readArkCacheHint } from './adapter.ts'
import { testArkConnection } from './client.ts'
import { fetchArkPlanQuota, hasAccessKey, type ArkQuotaFetchOptions } from './quota.ts'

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

export interface ArkRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  /** Injected clock and region, for tests and for a deployment outside cn-beijing. */
  quota?: Omit<ArkQuotaFetchOptions, 'fetchFn'>
}

export async function getVolcengineArkWebStatus(
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): Promise<ArkStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readArkCacheStats()
  const cacheHint = readArkCacheHint(undefined)
  return {
    providerId: VOLCENGINE_ARK_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    accessKeyConfigured: hasAccessKey(credentials),
    storagePath: store.path(),
    plan: settings.plan,
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}

/**
 * The plan's windows, or null when the account holds no AccessKey pair. Null is the
 * placeholder: a card that says why it is empty, never a bar at 0%.
 */
export async function readVolcengineArkQuota(
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): Promise<ArkQuotaDto | null> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  if (credentials === null || !hasAccessKey(credentials)) return null
  return fetchArkPlanQuota(credentials, settings.plan, {
    ...options.quota,
    ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
  })
}

function parseSettingsPatch(body: Record<string, unknown>): ArkSettingsPatch {
  const patch: ArkSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) throw new Error('enabledModelIds must be a string array')
    const known = new Set(ARK_MODEL_CATALOG.map(model => model.id))
    const ids = body.enabledModelIds as string[]
    if (ids.some(id => !known.has(id))) throw new Error('enabledModelIds contains an unknown model')
    patch.enabledModelIds = [...new Set(ids)]
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const known = new Set(ARK_MODEL_CATALOG.map(model => model.id))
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
    if (body.defaultReasoningEffort !== null && !isArkReasoningEffort(body.defaultReasoningEffort)) throw new Error('defaultReasoningEffort must be none, high or null')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  if (body.imageDetail !== undefined) {
    if (!isArkImageDetail(body.imageDetail)) throw new Error('invalid image detail')
    patch.imageDetail = body.imageDetail
  }
  if (body.plan !== undefined) {
    if (!isArkPlanId(body.plan)) throw new Error('plan must be coding or agent')
    patch.plan = body.plan
  }
  return patch
}

/** Route table mirrored by src/client/volcengine-ark/api.ts. */
export function registerVolcengineArkRoutes(
  ctx: Context,
  store: ArkCredentialStore,
  settingsStore: ArkSettingsStore,
  options: ArkRouteOptions = {},
): () => void {
  const status = () => getVolcengineArkWebStatus(store, settingsStore, options)
  return ctx.webServer.register({
    kind: 'prefix', path: VOLCENGINE_ARK_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === VOLCENGINE_ARK_ROUTE_PREFIX ? '' : pathname.slice(VOLCENGINE_ARK_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'quota') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await readVolcengineArkQuota(store, settingsStore, options) })
        }
        if (path === 'credentials') {
          if (method === 'DELETE') {
            if (!isSameOriginMutation(request)) return crossOrigin(response)
            await store.delete()
            resetArkCacheStats()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'PUT' && method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(t('sc.apiKeyEmpty', { provider: 'Volcengine Ark' }))
          const accessKeyId = typeof body.accessKeyId === 'string' ? body.accessKeyId.trim() : ''
          const secretAccessKey = typeof body.secretAccessKey === 'string' ? body.secretAccessKey.trim() : ''
          if ((accessKeyId === '') !== (secretAccessKey === '')) {
            throw new Error('AccessKey ID 与 Secret 必须成对提供，或都不提供。')
          }
          const credentials = parseArkCredentials({
            apiKey,
            accessKeyId: accessKeyId === '' ? null : accessKeyId,
            secretAccessKey: secretAccessKey === '' ? null : secretAccessKey,
            authenticatedAt: Date.now(),
          })
          await store.write(credentials)
          resetArkCacheStats()
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'access-key') {
          // The inference key never leaves the host, so the pair is patched onto the
          // stored credential instead of making the browser re-send the key.
          if (method !== 'PUT' && method !== 'POST' && method !== 'DELETE') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const current = await store.read()
          if (current === null) throw new Error('先保存套餐 API Key，再单独保存 AccessKey。')
          if (method === 'DELETE') {
            await store.write({ ...current, accessKeyId: null, secretAccessKey: null })
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          const body = await readJson(request)
          const accessKeyId = typeof body.accessKeyId === 'string' ? body.accessKeyId.trim() : ''
          const secretAccessKey = typeof body.secretAccessKey === 'string' ? body.secretAccessKey.trim() : ''
          if (accessKeyId === '' || secretAccessKey === '') throw new Error('AccessKey ID 与 Secret 必须成对填写。')
          await store.write({ ...current, accessKeyId, secretAccessKey })
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'settings') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (method !== 'POST' && method !== 'PATCH') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = parseSettingsPatch(await readJson(request))
          await settingsStore.updateSettings(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'connection' || path === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await testArkConnection(store, settingsStore, options.fetchFn ?? fetch) })
        }
        if (path === 'cache/reset') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          resetArkCacheStats()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
