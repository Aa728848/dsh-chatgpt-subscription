/**
 * Shared HTTP route helpers and dispatcher for device-code OAuth + API-key
 * subscription lines (`command-code` and `kimi-code`).
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AccountRotationStrategy } from '../../../shared/account-pool-contracts.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import type { QuotaRefresh } from '../../common/quota-refresh.ts'
import {
  readRequestJsonRawError,
  requireSameOrigin,
  sendJson,
  sendMethodNotAllowed,
} from '../../common/route-http.ts'

export interface DevicePoolAccountEntry {
  id: string
  isPrimary?: boolean
}

export interface DevicePoolDataLike<TAccount extends DevicePoolAccountEntry> {
  accounts: TAccount[]
  activeAccountId?: string
  rotationStrategy: AccountRotationStrategy
}

export interface DeviceAccountPoolLike<
  TAccount extends DevicePoolAccountEntry,
  TSummary,
> {
  read(): Promise<DevicePoolDataLike<TAccount>>
  listAccounts(): Promise<TSummary[]>
  setPrimary(accountId: string): Promise<unknown>
  setAlias(accountId: string, alias: string): Promise<unknown>
  deleteAccount(accountId: string): Promise<unknown>
  clearCooldown(accountId: string): Promise<unknown>
  setStrategy(strategy: AccountRotationStrategy): Promise<unknown>
  clearAuthFailed(accountId: string): Promise<unknown>
}

export interface DeviceSettingsPatchBase<TEffort extends string> {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: TEffort | null
}

/** Reject non-POST or cross-origin mutations before reading bodies or changing state. */
export function requireSameOriginPost(request: IncomingMessage, response: ServerResponse): boolean {
  if ((request.method ?? 'GET') !== 'POST') {
    sendMethodNotAllowed(response)
    return false
  }
  return requireSameOrigin(request, response)
}

/** Pick active -> primary -> first entry for card display and fallback selection. */
export function pickActiveEntry<T extends DevicePoolAccountEntry>(
  entries: readonly T[],
  activeAccountId: string | undefined,
): T | undefined {
  return entries.find((entry) => entry.id === activeAccountId)
    ?? entries.find((entry) => entry.isPrimary)
    ?? entries[0]
}

/** Pick the explicitly active entry when `activeAccountId` is set, else primary -> first. */
export function pickStrictActiveEntry<T extends DevicePoolAccountEntry>(
  entries: readonly T[],
  activeAccountId: string | undefined,
): T | undefined {
  return activeAccountId === undefined
    ? (entries.find((entry) => entry.isPrimary) ?? entries[0])
    : entries.find((entry) => entry.id === activeAccountId)
}

export function resolveActiveAccountId<T extends DevicePoolAccountEntry>(
  data: DevicePoolDataLike<T> | null | undefined,
): string | undefined {
  return data?.activeAccountId
    ?? data?.accounts.find((account) => account.isPrimary)?.id
    ?? data?.accounts[0]?.id
}

export function fallbackCatalogOf<T extends { id: string; name?: string; contextWindow?: number }>(
  models: readonly T[],
): Array<{ id: string; name?: string; contextWindow?: number }> {
  return models.map((model) => ({
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
  }))
}

export function parseDeviceSettingsPatch<TEffort extends string>(
  body: Record<string, unknown>,
  efforts: readonly TEffort[],
): DeviceSettingsPatchBase<TEffort> {
  const patch: DeviceSettingsPatchBase<TEffort> = {}
  if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
  if (Array.isArray(body.enabledModelIds)) {
    patch.enabledModelIds = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
  }
  if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
    const overrides: ContextWindowOverridePatch = {}
    for (const [key, raw] of Object.entries(body.contextWindowOverrides as Record<string, unknown>)) {
      // Preserve explicit `null` so the store removes that override ("restore catalog default").
      if (raw === null) overrides[key] = null
      else if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) overrides[key] = Math.floor(raw)
    }
    patch.contextWindowOverrides = overrides
  }
  if (body.defaultReasoningEffort !== undefined) {
    const effort = body.defaultReasoningEffort
    if (effort === null || (typeof effort === 'string' && (efforts as readonly string[]).includes(effort))) {
      patch.defaultReasoningEffort = effort as TEffort | null
    }
  }
  return patch
}

/** Await initial missing quota so the card has data; refresh aged snapshots behind the status reply. */
export async function triggerCachedQuotaRefresh(
  quotaRefresh: QuotaRefresh,
  cachedFetchedAt: number | null | undefined,
  ttlMs: number,
  refresh: () => Promise<unknown>,
): Promise<void> {
  if (cachedFetchedAt === null || cachedFetchedAt === undefined) {
    await quotaRefresh.run(refresh)
  } else if (Date.now() - (cachedFetchedAt || 0) > ttlMs) {
    quotaRefresh.start(refresh)
  }
}

function stripPrefix(pathname: string, prefix: string): string {
  if (pathname === prefix) return ''
  if (pathname.startsWith(prefix + '/')) return pathname.slice(prefix.length + 1)
  return pathname
}

export function registerDeviceOAuthRoutes<
  TAccount extends DevicePoolAccountEntry,
  TSummary,
  TPatch extends { enabled?: boolean; enabledModelIds?: string[] },
  TStatus,
>(config: {
  readonly ctx: Context
  readonly routePrefix: string
  readonly store: { delete(): Promise<void> }
  readonly modelSettings: { updateSettings(patch: TPatch): Promise<unknown> }
  readonly preferences?: { update(patch: TPatch): Promise<unknown> }
  readonly accountPool: DeviceAccountPoolLike<TAccount, TSummary> | undefined
  readonly readStatus: () => Promise<TStatus>
  readonly clearCachedQuota: () => void
  readonly clearCachedCatalog: () => void
  readonly parseSettingsPatch: (body: Record<string, unknown>) => TPatch
  readonly onStatus: (url: URL, response: ServerResponse) => Promise<void>
  readonly onLogin: (request: IncomingMessage, response: ServerResponse) => Promise<void>
  readonly getLoginStatus: () => unknown
  readonly onCancelLogin?: () => unknown
  readonly onConnectionTest: (response: ServerResponse) => Promise<void>
  readonly onQuota: (method: string, request: IncomingMessage, response: ServerResponse) => Promise<void>
  readonly onCatalogRefresh: () => Promise<void>
  readonly beforeLogout?: () => void
  readonly onCustomRoute?: (
    path: string,
    method: string,
    request: IncomingMessage,
    response: ServerResponse,
  ) => Promise<boolean>
}): () => void {
  const { ctx, routePrefix, store, accountPool, readStatus, clearCachedQuota, clearCachedCatalog } = config

  return ctx.webServer.register({
    kind: 'prefix',
    path: routePrefix,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = stripPrefix(url.pathname, routePrefix)
      const method = request.method ?? 'GET'

      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return await config.onStatus(url, response)
        }

        if (path === 'login') {
          if (!requireSameOriginPost(request, response)) return
          return await config.onLogin(request, response)
        }

        if (path === 'login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: config.getLoginStatus() })
        }

        if (path === 'login/cancel' && config.onCancelLogin !== undefined) {
          if (!requireSameOriginPost(request, response)) return
          return sendJson(response, 200, { ok: true, value: config.onCancelLogin() })
        }

        if (path === 'connection/test') {
          if (!requireSameOriginPost(request, response)) return
          return await config.onConnectionTest(response)
        }

        if (path === 'quota') {
          if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
          return await config.onQuota(method, request, response)
        }

        if (path === 'models' || path === 'settings') {
          if (method === 'GET') {
            return sendJson(response, 200, { ok: true, value: await readStatus() })
          }
          if (!requireSameOriginPost(request, response)) return
          const patch = config.parseSettingsPatch(await readRequestJsonRawError(request))
          if (config.preferences) await config.preferences.update(patch)
          else await config.modelSettings.updateSettings(patch)
          if (patch.enabledModelIds !== undefined || patch.enabled !== undefined) {
            ctx.emit?.('llm/adapters-updated')
          }
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }

        if (path === 'catalog/refresh') {
          if (!requireSameOriginPost(request, response)) return
          clearCachedCatalog()
          await config.onCatalogRefresh()
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }

        if (path === 'accounts') {
          if (method === 'GET') {
            const data = accountPool === undefined ? null : await accountPool.read().catch(() => null)
            const accounts = accountPool === undefined ? [] : await accountPool.listAccounts().catch(() => [])
            return sendJson(response, 200, {
              ok: true,
              value: {
                accounts,
                ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
                rotationStrategy: data?.rotationStrategy ?? 'sequential',
              },
            })
          }
          if (!requireSameOriginPost(request, response)) return
          if (accountPool === undefined) {
            return sendJson(response, 400, { ok: false, error: 'Account pool is not installed.' })
          }
          const body = await readRequestJsonRawError(request)
          const action = typeof body.action === 'string' ? body.action : ''
          const accountId = typeof body.accountId === 'string' ? body.accountId : undefined
          if (action === 'set-primary' && accountId !== undefined) {
            await accountPool.setPrimary(accountId)
          } else if (action === 'set-alias' && accountId !== undefined && typeof body.alias === 'string') {
            await accountPool.setAlias(accountId, body.alias)
          } else if (action === 'delete' && accountId !== undefined) {
            await accountPool.deleteAccount(accountId)
          } else if (action === 'clear-cooldown' && accountId !== undefined) {
            await accountPool.clearCooldown(accountId)
          } else if (action === 'strategy'
            && (body.strategy === 'sequential' || body.strategy === 'round-robin' || body.strategy === 'sticky')) {
            await accountPool.setStrategy(body.strategy)
          } else if (action === 'relogin' && accountId !== undefined) {
            // Keep the account's alias and rotation slot; clearing the failure marker lets re-sign-in restore it.
            await accountPool.clearAuthFailed(accountId)
          }
          clearCachedQuota()
          clearCachedCatalog()
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }

        if (path === 'logout') {
          if (!requireSameOriginPost(request, response)) return
          config.beforeLogout?.()
          if (accountPool === undefined) {
            await store.delete()
          } else {
            // Without an explicit account, remove the active one so the pool promotes another.
            const body = await readRequestJsonRawError(request).catch(() => ({} as Record<string, unknown>))
            const data = await accountPool.read().catch(() => null)
            const target = typeof body.accountId === 'string' ? body.accountId : resolveActiveAccountId(data)
            if (target === undefined) await store.delete()
            else await accountPool.deleteAccount(target)
          }
          clearCachedQuota()
          clearCachedCatalog()
          return sendJson(response, 200, { ok: true, value: await readStatus() })
        }

        if (config.onCustomRoute !== undefined && await config.onCustomRoute(path, method, request, response)) {
          return
        }

        return sendJson(response, 404, { ok: false, error: 'not-found' })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return sendJson(response, 500, { ok: false, error: message })
      }
    },
  })
}
