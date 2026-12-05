import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import {
  CODEARTS_PROVIDER_ID, CODEARTS_ROUTE_PREFIX, isCodeartsReasoningEffort,
  type CodeartsStatusDto,
} from '../../../shared/codearts-contracts.ts'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import { catalogModelOptions, type CodeartsCatalogManager } from './catalog.ts'
import { getCachedCodeartsQuota, readCodeartsCredits } from './credits.ts'
import { CodeartsAccountPool, codeartsPoolStatus } from './account-pool.ts'
import type { CodeartsLoginManager } from './login.ts'
import { CodeartsSettingsStore, type CodeartsSettingsPatch } from './token-store.ts'
import { testCodeartsConnection } from './client.ts'
import { PROVIDER_ID } from './types.ts'

const MAX_BODY_BYTES = 64 * 1024
function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json' })
  response.end(JSON.stringify(body))
}
function methodNotAllowed(response: ServerResponse): void { sendJson(response, 405, { ok: false, error: 'Method Not Allowed' }) }
function crossOrigin(response: ServerResponse): void { sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' }) }
function messageOf(error: unknown): string { return error instanceof Error ? error.message : String(error) }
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

export interface CodeartsRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
}
function readOption<T>(value: T | (() => T) | undefined, fallback: T): T {
  return typeof value === 'function' ? (value as () => T)() : value ?? fallback
}

export interface CodeartsRouteDeps {
  pool: CodeartsAccountPool
  settings: CodeartsSettingsStore
  catalog: CodeartsCatalogManager
  login: CodeartsLoginManager
  options?: CodeartsRouteOptions
}

export async function getCodeartsWebStatus(deps: Omit<CodeartsRouteDeps, 'login'> & { login: Pick<CodeartsLoginManager, 'status'> }, extra: { catalogError?: string; quotaError?: string } = {}): Promise<CodeartsStatusDto> {
  const { pool, settings, catalog, login } = deps
  const [current, poolStatus] = await Promise.all([settings.read(), codeartsPoolStatus(pool)])
  await catalog.warm()
  const activeAccount = poolStatus.accounts.find(account => account.id === poolStatus.activeAccountId)
    ?? poolStatus.accounts.find(account => account.isPrimary) ?? poolStatus.accounts[0]
  const quota = activeAccount?.quota ?? getCachedCodeartsQuota(activeAccount?.id ?? '')
  return {
    providerId: CODEARTS_PROVIDER_ID,
    enabled: current.enabled,
    authenticated: poolStatus.accounts.length > 0,
    poolInstalled: true,
    storagePath: pool.path(),
    models: catalogModelOptions(catalog.current(), current, catalog.isLive()),
    enabledModelIds: current.enabledModelIds,
    contextWindowOverrides: current.contextWindowOverrides,
    defaultReasoningEffort: current.defaultReasoningEffort,
    login: login.status(),
    accounts: poolStatus.accounts,
    ...(poolStatus.activeAccountId === undefined ? {} : { activeAccountId: poolStatus.activeAccountId }),
    rotationStrategy: poolStatus.rotationStrategy,
    ...(quota === undefined ? {} : { quota }),
    ...(extra.quotaError === undefined ? {} : { quotaError: extra.quotaError }),
    ...(extra.catalogError === undefined ? {} : { catalogError: extra.catalogError }),
    catalogRefreshing: catalog.isRefreshing(),
    serving: readOption(deps.options?.serving, true),
    conflict: readOption(deps.options?.conflict, null),
  }
}

function parseSettingsPatch(body: Record<string, unknown>, modelIds: ReadonlySet<string>): CodeartsSettingsPatch {
  const patch: CodeartsSettingsPatch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled must be boolean')
    patch.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (body.enabledModelIds !== null && (!Array.isArray(body.enabledModelIds) || body.enabledModelIds.some(id => typeof id !== 'string'))) {
      throw new Error('enabledModelIds must be a string array or null')
    }
    if (body.enabledModelIds !== null) {
      const ids = [...new Set(body.enabledModelIds as string[])]
      if (ids.some(id => !modelIds.has(id))) throw new Error('enabledModelIds contains an unknown model')
      patch.enabledModelIds = ids
    } else patch.enabledModelIds = null
  }
  if (body.contextWindowOverrides !== undefined) {
    if (typeof body.contextWindowOverrides !== 'object' || body.contextWindowOverrides === null || Array.isArray(body.contextWindowOverrides)) {
      throw new Error('contextWindowOverrides must be an object')
    }
    const overrides: ContextWindowOverridePatch = {}
    for (const [id, value] of Object.entries(body.contextWindowOverrides)) {
      if (!modelIds.has(id)) throw new Error('contextWindowOverrides contains an unknown model')
      if (value === null) overrides[id] = null
      else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 10_000_000) overrides[id] = value
      else throw new Error('context window override must be null or a positive safe integer')
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort !== null && !isCodeartsReasoningEffort(body.defaultReasoningEffort)) throw new Error('invalid reasoning effort')
    patch.defaultReasoningEffort = body.defaultReasoningEffort
  }
  return patch
}

export function registerCodeartsRoutes(ctx: Context, deps: CodeartsRouteDeps): () => void {
  const { pool, settings, catalog, login } = deps
  const fetchFn = deps.options?.fetchFn ?? fetch
  let catalogError: string | undefined
  let quotaError: string | undefined
  let catalogTask: Promise<void> | undefined
  let quotaTask: Promise<void> | undefined

  const refreshCatalog = async (force: boolean): Promise<void> => {
    if (catalogTask !== undefined) return catalogTask
    catalogTask = (async () => {
      const data = await pool.read()
      const account = data.accounts.find(entry => entry.id === data.activeAccountId)
        ?? data.accounts.find(entry => entry.isPrimary) ?? data.accounts[0]
      if (account === undefined) return
      const credentials = await pool.getFreshCredential(account.id, fetchFn)
      const before = catalog.fingerprint()
      await catalog.refresh(credentials, { force })
      catalogError = undefined
      if (catalog.fingerprint() !== before) ctx.emit?.('llm/adapters-updated')
    })().catch(error => { catalogError = messageOf(error) }).finally(() => { catalogTask = undefined })
    return catalogTask
  }

  const refreshQuota = async (force: boolean): Promise<void> => {
    if (quotaTask !== undefined) return quotaTask
    quotaTask = (async () => {
      const target = await pool.getQuotaReadTarget(fetchFn)
      await readCodeartsCredits(target.accountId, target.credentials, { fetchFn, force })
      quotaError = undefined
    })().catch(error => { quotaError = messageOf(error) }).finally(() => { quotaTask = undefined })
    return quotaTask
  }

  const status = (): Promise<CodeartsStatusDto> => getCodeartsWebStatus(
    { pool, settings, catalog, login, options: deps.options },
    { ...(catalogError === undefined ? {} : { catalogError }), ...(quotaError === undefined ? {} : { quotaError }) },
  )

  return ctx.webServer.register({
    kind: 'prefix', path: CODEARTS_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === CODEARTS_ROUTE_PREFIX ? '' : pathname.slice(CODEARTS_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return methodNotAllowed(response)
          await catalog.warm()
          const data = await pool.read().catch(() => null)
          if (data !== null && data.accounts.length > 0) {
            void refreshCatalog(false)
            void refreshQuota(false)
          }
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'login/start') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await login.start() })
        }
        if (path === 'login/status') {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: login.status() })
        }
        if (path === 'login/cancel') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          login.cancel()
          return sendJson(response, 200, { ok: true, value: login.status() })
        }
        if (path === 'login/callback') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const callbackUrl = typeof body.callbackUrl === 'string' ? body.callbackUrl : ''
          const result = login.submitCallbackUrl(callbackUrl)
          if (!result.ok) return sendJson(response, 400, { ok: false, error: result.error })
          return sendJson(response, 200, { ok: true, value: login.status() })
        }
        if (path === 'settings') {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const known = new Set(catalog.current().map(model => model.id))
          const patch = parseSettingsPatch(await readJson(request), known)
          await settings.updateSettings(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined || patch.contextWindowOverrides !== undefined) {
            ctx.emit?.('llm/adapters-updated')
          }
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'accounts') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const action = typeof body.action === 'string' ? body.action : ''
          if (action === 'strategy') {
            const strategy = body.strategy
            if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
              return sendJson(response, 400, { ok: false, error: 'Unknown rotation strategy.' })
            }
            await pool.setStrategy(strategy as AccountRotationStrategy)
            return sendJson(response, 200, { ok: true, value: await status() })
          }
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (accountId === '') return sendJson(response, 400, { ok: false, error: 'accountId is required.' })
          if (action === 'set-primary') await pool.setPrimary(accountId)
          else if (action === 'clear-cooldown') await pool.clearCooldown(accountId)
          else if (action === 'delete') await pool.deleteAccount(accountId)
          else if (action === 'relogin') {
            await pool.clearAuthFailed(accountId)
            await pool.clearCooldown(accountId)
          } else return sendJson(response, 400, { ok: false, error: 'Unknown account action.' })
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'catalog/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          await refreshCatalog(true)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'quota/refresh') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          await refreshQuota(true)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'connection/test') {
          if (method !== 'POST') return methodNotAllowed(response)
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          return sendJson(response, 200, { ok: true, value: await testCodeartsConnection(pool, fetchFn) })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: messageOf(error) })
      }
    },
  })
}

export { PROVIDER_ID, CODEARTS_ROUTE_PREFIX }

