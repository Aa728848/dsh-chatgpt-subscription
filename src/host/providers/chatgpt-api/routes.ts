import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  CHATGPT_API_DEFAULT_BASE_URL,
  CHATGPT_API_PROVIDER_ID,
  CHATGPT_API_ROUTE_PREFIX,
  isChatGptApiCacheTtl,
  isChatGptApiReasoningEffort,
  isChatGptApiReasoningSummary,
  isChatGptApiVerbosity,
  normalizeChatGptApiBaseUrl,
  type ChatGptApiConnectionDto,
  type ChatGptApiStatusDto,
} from '../../../shared/chatgpt-api-contracts.ts'
import type { ChatGptApiCatalogManager } from './catalog-manager.ts'
import { testChatGptApiConnection } from './client.ts'
import { chatGptApiModelOptions } from './model-catalog.ts'
import { ChatGptApiAccountPool, chatGptApiAccountKey } from './account-pool.ts'
import type { ChatGptApiSettingsPatch, ChatGptApiSettingsStore } from './token-store.ts'
import type { ChatGptApiCacheStats } from './cache-stats.ts'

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

export interface ChatGptApiRouteDeps {
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
  fetchFn?: typeof fetch
  cacheStats?: ChatGptApiCacheStats
}

function emptyCacheStats(): ChatGptApiStatusDto['cacheStats'] {
  return { requests: 0, measuredRequests: 0, inputTokens: 0, measuredInputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, lastAt: null }
}

export async function getChatGptApiWebStatus(
  pool: ChatGptApiAccountPool,
  settingsStore: ChatGptApiSettingsStore,
  catalog: ChatGptApiCatalogManager,
  deps: ChatGptApiRouteDeps,
): Promise<ChatGptApiStatusDto> {
  const [data, settings, snapshot] = await Promise.all([
    pool.read().catch(() => null),
    settingsStore.read(),
    catalog.warm().then(() => catalog.snapshot()),
  ])
  const accounts = data?.accounts ?? []
  const primary = accounts.find(account => account.isPrimary) ?? accounts[0]
  const models = chatGptApiModelOptions(snapshot.entries, settings, snapshot.live)
  if (primary !== undefined) catalog.startRefresh(false)
  return {
    providerId: CHATGPT_API_PROVIDER_ID,
    enabled: settings.enabled,
    authenticated: primary !== undefined,
    storagePath: pool.path(),
    baseUrl: primary?.credentials.baseUrl ?? settings.baseUrl,
    defaultBaseUrl: CHATGPT_API_DEFAULT_BASE_URL,
    accounts: data === null ? [] : pool.summariesOf(data),
    ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
    rotationStrategy: data?.rotationStrategy ?? 'sequential',
    models,
    contextWindowOverrides: settings.contextWindowOverrides,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    reasoningSummary: settings.reasoningSummary,
    verbosity: settings.verbosity,
    fastMode: settings.fastMode,
    serverCompaction: settings.serverCompaction,
    cacheTtl: settings.cacheTtl,
    cacheStats: deps.cacheStats?.snapshot() ?? emptyCacheStats(),
    catalog: primary === undefined ? { state: 'idle', fetchedAt: null, error: null } : catalog.dto(),
    serving: readOption(deps.serving, true),
    conflict: readOption(deps.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, catalog: ChatGptApiCatalogManager): ChatGptApiSettingsPatch {
  const ids = new Set(catalog.snapshot().entries.map(entry => entry.id))
  const patch: ChatGptApiSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.baseUrl !== undefined) {
    if (body.baseUrl === null) patch.baseUrl = null
    else {
      const normalized = normalizeChatGptApiBaseUrl(body.baseUrl)
      if (!normalized.ok) throw new Error('Invalid baseUrl (' + normalized.reason + ').')
      patch.baseUrl = normalized.value
    }
  }
  if (body.enabledModelIds !== undefined) {
    if (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string')) throw new Error('enabledModelIds must be a string array')
    const selected = [...new Set(body.enabledModelIds as string[])]
    if (selected.some(id => !ids.has(id))) throw new Error('enabledModelIds contains a model outside the current catalog')
    patch.enabledModelIds = selected
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) throw new Error('contextWindowOverrides must be an object')
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (!ids.has(id)) throw new Error('contextWindowOverrides contains an unknown model')
      if (value === null) overrides[id] = null
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000) overrides[id] = value
      else throw new Error('context window override must be null or a positive safe integer')
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort !== null && !isChatGptApiReasoningEffort(body.defaultReasoningEffort)) throw new Error('invalid reasoning effort')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  if (body.reasoningSummary !== undefined) {
    if (body.reasoningSummary !== null && !isChatGptApiReasoningSummary(body.reasoningSummary)) throw new Error('invalid reasoning summary')
    patch.reasoningSummary = body.reasoningSummary
  }
  if (body.verbosity !== undefined) {
    if (body.verbosity !== null && !isChatGptApiVerbosity(body.verbosity)) throw new Error('invalid verbosity')
    patch.verbosity = body.verbosity
  }
  if (body.fastMode !== undefined) {
    if (typeof body.fastMode !== 'boolean') throw new Error('fastMode must be boolean')
    patch.fastMode = body.fastMode
  }
  if (body.serverCompaction !== undefined) {
    if (typeof body.serverCompaction !== 'boolean') throw new Error('serverCompaction must be boolean')
    patch.serverCompaction = body.serverCompaction
  }
  if (body.cacheTtl !== undefined) {
    if (!isChatGptApiCacheTtl(body.cacheTtl)) throw new Error('invalid cacheTtl')
    patch.cacheTtl = body.cacheTtl
  }
  return patch
}

export function registerChatGptApiRoutes(
  ctx: Context,
  pool: ChatGptApiAccountPool,
  settingsStore: ChatGptApiSettingsStore,
  catalog: ChatGptApiCatalogManager,
  deps: ChatGptApiRouteDeps,
): () => void {
  const status = () => getChatGptApiWebStatus(pool, settingsStore, catalog, deps)
  const changed = async (catalogChanged = true) => {
    if (catalogChanged) {
      catalog.reset()
      ctx.emit?.('llm/adapters-updated')
      catalog.startRefresh(true)
    }
    return status()
  }
  return ctx.webServer.register({
    kind: 'prefix', path: CHATGPT_API_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === CHATGPT_API_ROUTE_PREFIX ? '' : pathname.slice(CHATGPT_API_ROUTE_PREFIX.length).replace(/^[/]/, '')
      const method = request.method ?? 'GET'
      try {
        if (path === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'settings') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const patch = parseSettingsPatch(await readJson(request), catalog)
          const before = await settingsStore.read()
          const primary = await pool.stableAccount()
          const beforeBaseUrl = primary?.credentials.baseUrl ?? before.baseUrl
          if (patch.baseUrl !== undefined && primary !== null) {
            await pool.saveAccount({
              accountId: primary.id,
              baseUrl: patch.baseUrl === null ? CHATGPT_API_DEFAULT_BASE_URL : patch.baseUrl,
            })
          }
          const settingsPatch = patch.baseUrl !== undefined && primary !== null ? { ...patch, baseUrl: undefined } : patch
          const next = await settingsStore.update(settingsPatch)
          const afterPrimary = await pool.stableAccount()
          const afterBaseUrl = afterPrimary?.credentials.baseUrl ?? next.baseUrl
          const baseUrlChanged = afterBaseUrl !== beforeBaseUrl
          if (baseUrlChanged) {
            catalog.reset()
            catalog.startRefresh(true)
          }
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.contextWindowOverrides !== undefined
            || patch.defaultReasoningEffort !== undefined || baseUrlChanged) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'accounts') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const action = typeof body.action === 'string' ? body.action : 'save'
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          const beforePrimary = await pool.stableAccount()
          if (action === 'save') {
            const baseUrl = normalizeChatGptApiBaseUrl(body.baseUrl)
            if (!baseUrl.ok) throw new Error('Invalid baseUrl (' + baseUrl.reason + ').')
            await pool.saveAccount({
              ...(accountId === undefined ? {} : { accountId }),
              ...(typeof body.alias === 'string' ? { alias: body.alias } : {}),
              baseUrl: baseUrl.value,
              ...(typeof body.apiKey === 'string' ? { apiKey: body.apiKey } : {}),
            })
          } else if (action === 'strategy') {
            const strategy = body.strategy
            if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') throw new Error('Unsupported rotation strategy.')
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
          const primaryChanged = beforePrimary?.id !== afterPrimary?.id
            || (beforePrimary !== null && afterPrimary !== null && chatGptApiAccountKey(beforePrimary.credentials) !== chatGptApiAccountKey(afterPrimary.credentials))
          return sendJson(response, 200, { ok: true, value: await changed(primaryChanged) })
        }
        if (path === 'test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const accountId = typeof body.accountId === 'string' && body.accountId !== '' ? body.accountId : undefined
          const account = await pool.accountForTest(accountId)
          if (account === null) {
            const missing: ChatGptApiConnectionDto = {
              connected: false, latencyMs: 0, checkedAt: Date.now(), modelCount: 0,
              error: 'ChatGPT API has no configured account.',
            }
            return sendJson(response, 200, { ok: true, value: missing })
          }
          const result = await testChatGptApiConnection({
            baseUrl: account.credentials.baseUrl,
            apiKey: account.credentials.apiKey,
            fetchFn: deps.fetchFn ?? fetch,
          })
          return sendJson(response, 200, { ok: true, value: result })
        }
        if (path === 'catalog/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          await catalog.refresh(true)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

/** Startup warm-up is deliberately fire-and-forget in the plugin entry. */
export async function warmChatGptApiCatalogOnStartup(catalog: ChatGptApiCatalogManager): Promise<void> {
  await catalog.warm()
  catalog.startRefresh(false)
}
