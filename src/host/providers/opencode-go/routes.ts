import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { normalizeRotationStrategy } from '../../common/account-pool.ts'
import type { ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { isRecord } from '../../common/json-utils.ts'
import { isOpenCodeGoReasoningEffort, OPENCODE_GO_PROTOCOLS, OPENCODE_GO_PROVIDER_ID, OPENCODE_GO_ROUTE_PREFIX, type OpenCodeGoProtocol, type OpenCodeGoSettingsUpdateDto, type OpenCodeGoWebStatus } from '../../../shared/opencode-go-contracts.ts'
import { isAccountProtocolMode, isProtocolMode, type AccountProtocolMode } from '../../../shared/protocol-preference.ts'
import type { OpenCodeGoAccountPool } from './account-pool.ts'
import type { OpenCodeGoCatalogManager } from './model-catalog.ts'
import { openCodeGoModelOptions } from './model-catalog.ts'
import type { OpenCodeGoSettingsStore } from './token-store.ts'
import { fetchOpenCodeGoModels, fetchOpenCodeGoUsage, testOpenCodeGoConnection } from './client.ts'
import { parseCommonSettingsPatch, sendJson, sendMethodNotAllowed as methodNotAllowed, rejectCrossOrigin as crossOrigin, readRequestJson as readJson, readRouteOption as readOption } from '../../common/route-http.ts'

let lastQuotaError: string | null = null
let lastConnection: OpenCodeGoWebStatus['connection'] = null
export interface OpenCodeGoRouteOptions {
  fetchFn?: typeof fetch
  serving?: boolean | (() => boolean)
  conflict?: string | null | (() => string | null)
}

export async function getOpenCodeGoWebStatus(pool: OpenCodeGoAccountPool, settingsStore: OpenCodeGoSettingsStore, catalog: OpenCodeGoCatalogManager, options: OpenCodeGoRouteOptions = {}): Promise<OpenCodeGoWebStatus> {
  const [data, settings] = await Promise.all([pool.read(), settingsStore.read()])
  const activeAccountId = settings.selectedAccountId ?? data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
  if (activeAccountId !== undefined) await catalog.restore(activeAccountId)
  const snapshot = catalog.snapshot()
  const accountProtocols: OpenCodeGoWebStatus['accountProtocols'] = {}
  for (const account of data.accounts) {
    const mode = settings.accountProtocols[account.id]
    if (mode !== undefined && mode !== 'inherit') accountProtocols[account.id] = mode
  }
  return {
    enabled: settings.enabled, providerId: OPENCODE_GO_PROVIDER_ID,
    serving: readOption(options.serving, true), conflict: readOption(options.conflict, null),
    authenticated: data.accounts.length > 0,
    accounts: pool.summariesOf(data), activeAccountId, rotationStrategy: data.rotationStrategy,
    selectedAccountId: settings.selectedAccountId, protocol: settings.protocol, accountProtocols,
    models: openCodeGoModelOptions(snapshot.entries, settings),
    contextWindowOverrides: settings.contextWindowOverrides, defaultReasoningEffort: settings.defaultReasoningEffort,
    catalogSynced: snapshot.fetchedAt > 0, catalogCount: snapshot.entries.length,
    quotaError: lastQuotaError, connection: lastConnection,
  }
}

function parseProtocolSettingsPatch(body: Record<string, unknown>, knownAccountIds: ReadonlySet<string>): Pick<OpenCodeGoSettingsUpdateDto, 'protocol' | 'accountProtocols'> {
  const patch: Pick<OpenCodeGoSettingsUpdateDto, 'protocol' | 'accountProtocols'> = {}
  if (body.protocol !== undefined) {
    if (!isProtocolMode(body.protocol, OPENCODE_GO_PROTOCOLS)) throw new Error('protocol must be auto, chat-completions, responses, messages, or generate-content')
    patch.protocol = body.protocol
  }
  if (body.accountProtocols !== undefined) {
    if (!isRecord(body.accountProtocols)) throw new Error('accountProtocols must be an object')
    const overrides: Record<string, AccountProtocolMode<OpenCodeGoProtocol>> = {}
    for (const [accountId, mode] of Object.entries(body.accountProtocols)) {
      if (!knownAccountIds.has(accountId)) throw new Error('accountProtocols contains an account that is not in the pool')
      if (!isAccountProtocolMode(mode, OPENCODE_GO_PROTOCOLS)) throw new Error('accountProtocols values must be inherit, auto, chat-completions, responses, messages, or generate-content')
      overrides[accountId] = mode
    }
    patch.accountProtocols = overrides
  }
  return patch
}

function parseSettingsPatch(body: Record<string, unknown>, knownIds: Set<string>, knownAccountIds: ReadonlySet<string>): OpenCodeGoSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch } {
  const patch = parseCommonSettingsPatch(body, {
    knownModelIds: () => knownIds,
    skipUnknownWhenEmpty: true,
    isReasoningEffort: isOpenCodeGoReasoningEffort,
  }) as OpenCodeGoSettingsUpdateDto & { contextWindowOverrides?: ContextWindowOverridePatch }
  if (body.selectedAccountId !== undefined) {
    if (body.selectedAccountId !== null && typeof body.selectedAccountId !== 'string') throw new Error('selectedAccountId must be a string or null')
    patch.selectedAccountId = body.selectedAccountId
  }
  return { ...patch, ...parseProtocolSettingsPatch(body, knownAccountIds) }
}

export function registerOpenCodeGoRoutes(ctx: Context, pool: OpenCodeGoAccountPool, settingsStore: OpenCodeGoSettingsStore, catalog: OpenCodeGoCatalogManager, options: OpenCodeGoRouteOptions = {}): () => void {
  const status = () => getOpenCodeGoWebStatus(pool, settingsStore, catalog, options)
  const targetFor = async () => {
    const [settings, data] = await Promise.all([settingsStore.read(), pool.read()])
    const accountId = settings.selectedAccountId ?? data.activeAccountId ?? data.accounts.find(account => account.isPrimary)?.id ?? data.accounts[0]?.id
    const account = data.accounts.find(entry => entry.id === accountId)
    if (account === undefined) throw new Error('OpenCode Go is not configured')
    // Cooldown is routing state, not a reason to block status probes; known-invalid credentials still follow the shared refusal contract.
    const credentials = await pool.getFreshCredential(account.id, options.fetchFn ?? fetch)
    return { account, credentials }
  }
  return ctx.webServer.register({
    kind: 'prefix', path: OPENCODE_GO_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const pathname = new URL(request.url || '/', 'http://dsh.local').pathname
      const path = pathname === OPENCODE_GO_ROUTE_PREFIX ? '' : pathname.slice(OPENCODE_GO_ROUTE_PREFIX.length).replace(/^\//, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status' || (path === 'settings' && method === 'GET') || (path === 'models' && method === 'GET')) {
          if (method !== 'GET') return methodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'accounts' && method === 'POST') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const apiKey = typeof body.apiKey === 'string' ? body.apiKey.trim() : ''
          if (apiKey === '' || apiKey.length > 4096) throw new Error('A valid OpenCode Go API key is required')
          const credentials = { apiKey, authenticatedAt: Date.now() }
          await fetchOpenCodeGoModels(credentials, options.fetchFn ?? fetch)
          if (typeof body.accountId === 'string' && body.accountId !== '') await pool.replaceApiKey(body.accountId, apiKey)
          else await pool.addAccount(credentials, typeof body.alias === 'string' && body.alias.trim() !== '' ? body.alias.trim() : undefined)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'accounts/action' && method === 'POST') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const body = await readJson(request)
          const action = body.action
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          if (action === 'strategy') {
            await pool.setStrategy(normalizeRotationStrategy(body.strategy))
          } else {
            if (accountId === '') throw new Error('accountId is required')
            if (action === 'set-primary') await pool.setPrimary(accountId)
            else if (action === 'set-alias') {
              const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
              if (alias === '' || alias.length > 120) throw new Error('A short account alias is required')
              await pool.setAlias(accountId, alias)
            } else if (action === 'delete') {
              await pool.deleteAccount(accountId)
              if ((await settingsStore.read()).accountProtocols[accountId] !== undefined) {
                await settingsStore.update({ accountProtocols: { [accountId]: 'inherit' } }).catch(() => undefined)
              }
            } else if (action === 'clear-cooldown') await pool.clearCooldown(accountId)
            else throw new Error('Unknown account action')
          }
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'settings' && (method === 'POST' || method === 'PATCH')) {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const data = await pool.read()
          const patch = parseSettingsPatch(await readJson(request), new Set(catalog.snapshot().entries.map(entry => entry.id)), new Set(data.accounts.map(account => account.id)))
          if (patch.selectedAccountId !== undefined && patch.selectedAccountId !== null && !data.accounts.some(account => account.id === patch.selectedAccountId)) {
            throw new Error('selectedAccountId does not exist in the account pool')
          }
          await settingsStore.update(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined || patch.defaultReasoningEffort !== undefined || patch.selectedAccountId !== undefined || patch.protocol !== undefined || patch.accountProtocols !== undefined) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'models/refresh' && method === 'POST') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const before = catalog.fingerprint()
          const target = await targetFor()
          await catalog.refresh(target, options.fetchFn ?? fetch)
          if (catalog.fingerprint() !== before) ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (path === 'quota/refresh' && method === 'POST') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          try {
            const target = await targetFor()
            const snapshot = await fetchOpenCodeGoUsage(target.account.id, target.credentials, options.fetchFn ?? fetch)
            await pool.recordQuota(target.account.id, snapshot)
            lastQuotaError = null
          } catch (error) { lastQuotaError = error instanceof Error ? error.message : String(error) }
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if ((path === 'connection' || path === 'connection/test') && method === 'POST') {
          if (!isSameOriginMutation(request)) return crossOrigin(response)
          const target = await targetFor()
          lastConnection = await testOpenCodeGoConnection(target.account.id, target.credentials, options.fetchFn ?? fetch)
          return sendJson(response, 200, { ok: true, value: lastConnection })
        }
        return sendJson(response, 404, { ok: false, error: 'Not Found' })
      } catch (error) {
        return sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}
