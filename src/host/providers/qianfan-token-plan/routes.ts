import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { t } from '../../common/i18n/index.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  QIANFAN_TOKEN_PLAN_PROVIDER_ID,
  QIANFAN_TOKEN_PLAN_ROUTE_PREFIX,
  isQianfanImageDetail,
  isQianfanDeploymentId,
  isQianfanReasoningEffort,
  type QianfanStatusDto,
} from '../../../shared/qianfan-token-plan-contracts.ts'
import { QIANFAN_MODEL_CATALOG, catalogModelOptions } from './model-catalog.ts'
import { QianfanCredentialStore, QianfanSettingsStore, parseQianfanCredentials, type QianfanSettingsPatch } from './token-store.ts'
import { readQianfanCacheStats, resetQianfanCacheStats } from './cache-stats.ts'
import { readQianfanCacheHint } from './adapter.ts'
import { testQianfanConnection } from './client.ts'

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

export interface QianfanRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
}

export async function getQianfanTokenPlanWebStatus(
  store: QianfanCredentialStore,
  settingsStore: QianfanSettingsStore,
  options: QianfanRouteOptions = {},
): Promise<QianfanStatusDto> {
  const [credentials, settings] = await Promise.all([store.read(), settingsStore.read()])
  const cacheStats = readQianfanCacheStats()
  const cacheHint = readQianfanCacheHint(undefined)
  return {
    providerId: QIANFAN_TOKEN_PLAN_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: credentials !== null,
    hasCredentials: credentials !== null,
    storagePath: store.path(),
    deployment: settings.deployment,
    models: catalogModelOptions(settings),
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    imageDetail: settings.imageDetail,
    quotaSupported: false,
    ...(cacheStats === undefined ? {} : { cacheStats }),
    ...(cacheHint === null ? {} : { cacheHint }),
    serving: readOption(options.serving, true),
    conflict: readOption(options.conflict, null),
  }
}


function parseSettingsPatch(body: Record<string, unknown>): QianfanSettingsPatch {
  const patch: QianfanSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) throw new Error('enabledModelIds must be a string array')
    const known = new Set(QIANFAN_MODEL_CATALOG.map(model => model.id))
    const ids = body.enabledModelIds as string[]
    if (ids.some(id => !known.has(id))) throw new Error('enabledModelIds contains an unknown model')
    patch.enabledModelIds = [...new Set(ids)]
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const known = new Set(QIANFAN_MODEL_CATALOG.map(model => model.id))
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
    if (body.defaultReasoningEffort !== null && !isQianfanReasoningEffort(body.defaultReasoningEffort)) throw new Error('defaultReasoningEffort must be none, low, medium, high, max or null')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  if (body.imageDetail !== undefined) {
    if (!isQianfanImageDetail(body.imageDetail)) throw new Error('invalid image detail')
    patch.imageDetail = body.imageDetail
  }
  if (body.deployment !== undefined) {
    if (!isQianfanDeploymentId(body.deployment)) throw new Error('deployment must be personal or team')
    patch.deployment = body.deployment
  }
  return patch
}

/** Route table mirrored by src/client/qianfan-token-plan/api.ts. */
export function registerQianfanTokenPlanRoutes(
  ctx: Context,
  store: QianfanCredentialStore,
  settingsStore: QianfanSettingsStore,
  options: QianfanRouteOptions = {},
): () => void {
  const status = () => getQianfanTokenPlanWebStatus(store, settingsStore, options)
  return ctx.webServer.register({
    kind: 'prefix', path: QIANFAN_TOKEN_PLAN_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === QIANFAN_TOKEN_PLAN_ROUTE_PREFIX ? '' : pathname.slice(QIANFAN_TOKEN_PLAN_ROUTE_PREFIX.length).replace(/^\//, '')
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
            resetQianfanCacheStats()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          if (method !== 'PUT' && method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(t('sc.apiKeyEmpty', { provider: 'Baidu Qianfan Token Plan' }))
                    const credentials = parseQianfanCredentials({
            apiKey,
            authenticatedAt: Date.now(),
          })
          await store.write(credentials)
          resetQianfanCacheStats()
          ctx.emit?.('llm/adapters-updated')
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
          return sendJson(response, 200, { ok: true, value: await testQianfanConnection(store, settingsStore, options.fetchFn ?? fetch) })
        }
        if (path === 'cache/reset') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          resetQianfanCacheStats()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
