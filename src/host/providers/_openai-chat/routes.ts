/**
 * Shared HTTP route registration and settings-patch parsing for single-key
 * OpenAI-compatible provider lines. Enforces method checks (405) before
 * `isSameOriginMutation` checks (403) on every state-changing route.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import {
  readRequestJson,
  requireSameOrigin,
  routeSubpath,
  sendBadRequest,
  sendJson,
  sendMethodNotAllowed,
  sendNotFound,
} from '../../common/route-http.ts'
import type { BaseSingleKeySettingsPatch } from './token-store.ts'

export interface SingleKeyRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
}

export interface BaseSettingsPatchSpec<TEffort extends string, TImageDetail extends string> {
  knownModelIds: () => ReadonlySet<string>
  isReasoningEffort: (value: unknown) => value is TEffort
  invalidReasoningError: string
  isImageDetail: (value: unknown) => value is TImageDetail
}

export function parseBaseSettingsPatch<TEffort extends string, TImageDetail extends string>(
  body: Record<string, unknown>,
  spec: BaseSettingsPatchSpec<TEffort, TImageDetail>,
): BaseSingleKeySettingsPatch<TEffort, TImageDetail> {
  const patch: BaseSingleKeySettingsPatch<TEffort, TImageDetail> = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) {
      throw new Error('enabledModelIds must be a string array')
    }
    const known = spec.knownModelIds()
    const ids = body.enabledModelIds as string[]
    if (ids.some(id => !known.has(id))) throw new Error('enabledModelIds contains an unknown model')
    patch.enabledModelIds = [...new Set(ids)]
  }
  if (body.contextWindowOverrides !== undefined) {
    if (!isRecord(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const known = spec.knownModelIds()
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
    if (body.defaultReasoningEffort !== null && !spec.isReasoningEffort(body.defaultReasoningEffort)) {
      throw new Error(spec.invalidReasoningError)
    }
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  if (body.imageDetail !== undefined) {
    if (!spec.isImageDetail(body.imageDetail)) throw new Error('invalid image detail')
    patch.imageDetail = body.imageDetail
  }
  return patch
}

export interface ExtendedCachePatchFields<TTtl extends string> {
  cacheEnabled?: boolean
  cacheTtl?: TTtl
  thinkingSummary?: boolean
  maxPixels?: number | null
}

export function parseExtendedCacheSettingsPatch<TTtl extends string>(
  body: Record<string, unknown>,
  spec: { isCacheTtl: (value: unknown) => value is TTtl; minPixels: number; maxPixels: number },
): ExtendedCachePatchFields<TTtl> {
  const patch: ExtendedCachePatchFields<TTtl> = {}
  if (body.cacheEnabled !== undefined) {
    if (typeof body.cacheEnabled !== 'boolean') throw new Error('cacheEnabled must be boolean')
    patch.cacheEnabled = body.cacheEnabled
  }
  if (body.cacheTtl !== undefined) {
    if (!spec.isCacheTtl(body.cacheTtl)) throw new Error('cacheTtl must be 5m or 1h')
    patch.cacheTtl = body.cacheTtl
  }
  if (body.thinkingSummary !== undefined) {
    if (typeof body.thinkingSummary !== 'boolean') throw new Error('thinkingSummary must be boolean')
    patch.thinkingSummary = body.thinkingSummary
  }
  if (body.maxPixels !== undefined) {
    if (
      body.maxPixels !== null
      && (typeof body.maxPixels !== 'number' || !Number.isSafeInteger(body.maxPixels) || body.maxPixels < spec.minPixels || body.maxPixels > spec.maxPixels)
    ) {
      throw new Error('maxPixels is outside the documented range')
    }
    patch.maxPixels = body.maxPixels
  }
  return patch
}

export interface KeyPairRouteConfig<TCreds> {
  /** Subpath such as `'access-key'` or `'secret-key'`. */
  path: string
  idField: keyof TCreds & string
  secretField: keyof TCreds & string
  missingApiKeyError: string
  pairOptionalError: string
  pairRequiredError: string
}

export interface SingleKeyRouteStore<TCreds> {
  read(): Promise<TCreds | null>
  write(credentials: TCreds): Promise<void>
  delete(): Promise<void>
}

export interface SingleKeyRouteSettingsStore<TPatch> {
  updateSettings(patch: TPatch): Promise<unknown>
}

export interface SingleKeyRoutesConfig<
  TCreds extends { apiKey: string },
  TPatch extends BaseSingleKeySettingsPatch,
  TStatus,
> {
  prefix: string
  store: SingleKeyRouteStore<TCreds>
  settingsStore: SingleKeyRouteSettingsStore<TPatch>
  getStatus: () => Promise<TStatus>
  resetCacheStats: () => void
  invalidApiKeyError: () => string
  buildCredentials: (apiKey: string, body: Record<string, unknown>) => TCreds
  parseSettingsPatch: (body: Record<string, unknown>) => TPatch
  testConnection: () => Promise<unknown>
  readQuota?: () => Promise<unknown>
  keyPair?: KeyPairRouteConfig<TCreds>
  onCredentialsSaved?: (credentials: TCreds) => void
  /** Optional provider-specific route handler; returns `true` when it handled the response. */
  extraRoute?: (
    subpath: string,
    method: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<boolean>
}

export function buildKeyPairCredentials<TCreds extends { apiKey: string }>(
  apiKey: string,
  body: Record<string, unknown>,
  config: Pick<KeyPairRouteConfig<TCreds>, 'idField' | 'secretField' | 'pairOptionalError'>,
  parse: (value: unknown) => TCreds,
): TCreds {
  const rawId = body[config.idField]
  const rawSecret = body[config.secretField]
  const id = typeof rawId === 'string' ? rawId.trim() : ''
  const secret = typeof rawSecret === 'string' ? rawSecret.trim() : ''
  if ((id === '') !== (secret === '')) throw new Error(config.pairOptionalError)
  return parse({
    apiKey,
    [config.idField]: id === '' ? null : id,
    [config.secretField]: secret === '' ? null : secret,
    authenticatedAt: Date.now(),
  })
}

export function registerSingleKeyRoutes<
  TCreds extends { apiKey: string },
  TPatch extends BaseSingleKeySettingsPatch,
  TStatus,
>(
  ctx: Context,
  config: SingleKeyRoutesConfig<TCreds, TPatch, TStatus>,
): () => void {
  return ctx.webServer.register({
    kind: 'prefix',
    path: config.prefix,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const subpath = routeSubpath(request, config.prefix)
      const method = request.method ?? 'GET'
      try {
        if (subpath === '' || subpath === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await config.getStatus() })
        }
        if (config.readQuota !== undefined && subpath === 'quota') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await config.readQuota() })
        }
        if (subpath === 'credentials') {
          if (method === 'DELETE') {
            if (!requireSameOrigin(request, response)) return
            await config.store.delete()
            config.resetCacheStats()
            ctx.emit?.('llm/adapters-updated')
            return sendJson(response, 200, { ok: true, value: await config.getStatus() })
          }
          if (method !== 'PUT' && method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const body = await readRequestJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error(config.invalidApiKeyError())
          const credentials = config.buildCredentials(apiKey, body)
          await config.store.write(credentials)
          config.resetCacheStats()
          config.onCredentialsSaved?.(credentials)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await config.getStatus() })
        }
        if (config.keyPair !== undefined && subpath === config.keyPair.path) {
          // Inference key stays host-only; patch the quota key pair onto the stored credential.
          if (method !== 'PUT' && method !== 'POST' && method !== 'DELETE') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const current = await config.store.read()
          if (current === null) throw new Error(config.keyPair.missingApiKeyError)
          if (method === 'DELETE') {
            await config.store.write({
              ...current,
              [config.keyPair.idField]: null,
              [config.keyPair.secretField]: null,
            })
            return sendJson(response, 200, { ok: true, value: await config.getStatus() })
          }
          const body = await readRequestJson(request)
          const rawId = body[config.keyPair.idField]
          const rawSecret = body[config.keyPair.secretField]
          const id = typeof rawId === 'string' ? rawId.trim() : ''
          const secret = typeof rawSecret === 'string' ? rawSecret.trim() : ''
          if (id === '' || secret === '') throw new Error(config.keyPair.pairRequiredError)
          await config.store.write({
            ...current,
            [config.keyPair.idField]: id,
            [config.keyPair.secretField]: secret,
          })
          return sendJson(response, 200, { ok: true, value: await config.getStatus() })
        }
        if (subpath === 'settings') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await config.getStatus() })
          if (method !== 'POST' && method !== 'PATCH') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const patch = config.parseSettingsPatch(await readRequestJson(request))
          await config.settingsStore.updateSettings(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined) {
            ctx.emit?.('llm/adapters-updated')
          }
          return sendJson(response, 200, { ok: true, value: await config.getStatus() })
        }
        if (config.extraRoute !== undefined && await config.extraRoute(subpath, method, request, response)) {
          return
        }
        if (subpath === 'connection' || subpath === 'connection/test') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          return sendJson(response, 200, { ok: true, value: await config.testConnection() })
        }
        if (subpath === 'cache/reset') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          config.resetCacheStats()
          return sendJson(response, 200, { ok: true, value: await config.getStatus() })
        }
        return sendNotFound(response)
      } catch (error) {
        return sendBadRequest(response, error)
      }
    },
  })
}
