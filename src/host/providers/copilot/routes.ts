/**
 * The GitHub Copilot settings API, under `/copilot/api`.
 *
 * Mounted unconditionally: the card is how a user signs in the first time, so
 * gating the registration on winning the route claim would leave a contested
 * provider id with no way to configure it at all.
 *
 * The host NEVER opens the verification page: the settings card does
 * `window.open` itself, and `openBrowser` defaults to a no-op — two entry
 * points would show two identical GitHub tabs for one sign-in.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { CopilotAccountPool } from './account-pool.ts'
import { CopilotLoginManager, idleFlow } from './oauth.ts'
import { readCopilotAccountFacts } from './session-token.ts'
import { CopilotSettingsStore } from './token-store.ts'
import { convergeCopilotSelection, type CopilotCatalogSource, type CopilotModelRecord } from './model-catalog.ts'
import type { CopilotAccountAction, CopilotAuthResult, CopilotWebStatus } from '../../../shared/copilot-contracts.ts'
import { PROVIDER_ID, PROVIDER_NAME, ROUTE_PREFIX } from './types.ts'

/** The routes this line serves; mirrors the client's route table by hand. */
export const COPILOT_ROUTES = ['status', 'login/start', 'login/cancel', 'settings', 'accounts'] as const

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.statusCode = status
  response.setHeader('Content-Type', 'application/json; charset=utf-8')
  response.setHeader('Cache-Control', 'no-store')
  response.end(payload)
}

function sendMethodNotAllowed(response: ServerResponse): void {
  response.statusCode = 405
  response.setHeader('Allow', 'GET, POST, DELETE')
  response.end(JSON.stringify({ ok: false, error: 'Method not allowed.' }))
}

async function readJsonBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))
    total += buffer.byteLength
    if (total > 1_000_000) throw new Error('Request body is too large.')
    chunks.push(buffer)
  }
  if (total === 0) return {}
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
  } catch {
    throw new Error('Request body is not valid JSON.')
  }
}

export interface CopilotRouteOptions {
  settings: CopilotSettingsStore
  accountPool: CopilotAccountPool
  /** Test seam: the fetch the sign-in and catalog read use. */
  fetchFn?: typeof fetch
  /** Test seam: replaces the login manager entirely. */
  login?: CopilotLoginManager
  /** Test seam: the catalog the status route reports. */
  catalog?: () => { models: readonly CopilotModelRecord[]; source: CopilotCatalogSource }
  /** Defaults to a no-op; the card opens the verification page. */
  openBrowser?: (url: string) => void
  /** Wins the route claim; false means another line serves the same id. */
  serving?: () => boolean
  conflict?: () => string | null
}

export function registerCopilotRoutes(ctx: Context, options: CopilotRouteOptions): () => void {
  const { settings, accountPool } = options
  const fetchFn = options.fetchFn ?? fetch
  const login = options.login ?? new CopilotLoginManager({
    fetchFn,
    onComplete: async (token, facts) => {
      await accountPool.addAccount({
        githubToken: token,
        login: facts.login,
        plan: facts.plan,
        accessTypeSku: facts.accessTypeSku,
        planLabel: facts.planLabel,
        host: 'github.com',
        authenticatedAt: Date.now(),
      })
    },
  })

  const statusOf = async (): Promise<CopilotWebStatus> => {
    const [settledSettings, data] = await Promise.all([settings.read(), accountPool.read().catch(() => null)])
    const accounts = await accountPool.listAccounts().catch(() => [])
    const catalog = options.catalog?.() ?? { models: [], source: 'fallback' as CopilotCatalogSource }
    const models = convergeCopilotSelection(catalog.models, settledSettings.enabledModelIds, catalog.source)
    return {
      enabled: settledSettings.enabled,
      providerId: PROVIDER_ID,
      serving: options.serving?.() ?? true,
      conflict: options.conflict?.() ?? null,
      authenticated: accounts.some(account => account.authStatus !== 'expired' && account.authStatus !== 'invalid'),
      accounts,
      ...(data?.activeAccountId === undefined ? {} : { activeAccountId: data.activeAccountId }),
      rotationStrategy: data?.rotationStrategy ?? 'sequential',
      selectedAccountId: settledSettings.selectedAccountId,
      models: models.map(model => ({
        id: model.id,
        name: model.name,
        hint: model.vendor ?? '',
        enabled: true,
        defaultContextWindow: model.contextWindow,
        contextWindow: settledSettings.contextWindowOverrides[model.id] ?? model.contextWindow,
        defaultMaxTokens: model.maxOutputTokens,
        reasoningEfforts: model.reasoningEfforts,
        supportsTools: model.supportsTools,
        supportsImages: model.supportsImages,
        source: catalog.source,
      })),
      contextWindowOverrides: settledSettings.contextWindowOverrides,
      defaultReasoningEffort: settledSettings.defaultReasoningEffort,
      catalogCount: models.length,
      catalogSource: catalog.source,
      login: login.status(),
      quotaError: null,
    }
  }

  const accountAction = async (action: CopilotAccountAction, accountId: string): Promise<void> => {
    switch (action) {
      case 'set-primary': return await accountPool.setPrimary(accountId)
      case 'delete': return await accountPool.deleteAccount(accountId)
      case 'clear-cooldown': return await accountPool.clearCooldown(accountId)
      case 'relogin': {
        // A rejected GitHub token can only be replaced by a new sign-in: the pool
        // keeps the row so the user does not lose the alias or the ordering.
        await accountPool.clearAuthFailed(accountId)
        return
      }
      default: return
    }
  }

  return ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url ?? '/', 'http://dsh.local')
      const path = url.pathname.replace(/^\/copilot\/api\/?/, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          return sendJson(response, 200, { ok: true, value: await statusOf() })
        }
        if (path === 'login/start') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const flow = await login.start()
          // Deliberately no openBrowser call: the card opens the page itself.
          return sendJson(response, 200, { ok: true, value: flow })
        }
        if (path === 'login/poll') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          return sendJson(response, 200, { ok: true, value: await login.step() })
        }
        if (path === 'login/cancel') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          login.cancel()
          return sendJson(response, 200, { ok: true, value: login.status() })
        }
        if (path === 'settings') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readJsonBody(request).catch((): Record<string, unknown> => ({}))
          const patch: Record<string, unknown> = {}
          if (typeof body.enabled === 'boolean') patch.enabled = body.enabled
          if (Array.isArray(body.enabledModelIds)) patch.enabledModelIds = body.enabledModelIds
          else if (body.enabledModelIds === null) patch.enabledModelIds = null
          if (typeof body.defaultReasoningEffort === 'string' || body.defaultReasoningEffort === null) {
            patch.defaultReasoningEffort = body.defaultReasoningEffort
          }
          if (typeof body.selectedAccountId === 'string' || body.selectedAccountId === null) {
            patch.selectedAccountId = body.selectedAccountId
          }
          if (typeof body.contextWindowOverrides === 'object' && body.contextWindowOverrides !== null) {
            patch.contextWindowOverrides = body.contextWindowOverrides
          }
          const next = await settings.update(patch)
          ctx.emit?.('llm/adapters-updated')
          return sendJson(response, 200, { ok: true, value: next })
        }
        if (path === 'accounts') {
          if (method !== 'POST' && method !== 'DELETE') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const body = await readJsonBody(request).catch((): Record<string, unknown> => ({}))
          const accountId = typeof body.accountId === 'string' ? body.accountId : ''
          const action = typeof body.action === 'string' ? body.action : ''
          if (accountId === '') return sendJson(response, 400, { ok: false, error: 'accountId is required.' })
          const allowed: CopilotAccountAction[] = ['set-primary', 'delete', 'relogin', 'clear-cooldown']
          if (!allowed.includes(action as CopilotAccountAction)) {
            return sendJson(response, 400, { ok: false, error: 'Unknown account action.' })
          }
          await accountAction(action as CopilotAccountAction, accountId)
          const result: CopilotAuthResult = { ok: true }
          return sendJson(response, 200, { ok: true, value: result })
        }
        if (path === 'accounts/refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          const data = await accountPool.read().catch(() => null)
          for (const account of data?.accounts ?? []) {
            const facts = await readCopilotAccountFacts(account.credentials.githubToken, fetchFn).catch(() => null)
            if (facts === null) continue
            await accountPool.recordFacts(account.id, facts.planLabel, facts.quota)
          }
          return sendJson(response, 200, { ok: true, value: await statusOf() })
        }
        return sendJson(response, 404, { ok: false, error: 'Not found: ' + PROVIDER_NAME + ' ' + path })
      } catch (error) {
        return sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    },
  })
}

export { idleFlow }
