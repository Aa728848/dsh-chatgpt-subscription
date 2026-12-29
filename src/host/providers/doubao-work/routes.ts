/** HTTP control routes for Doubao Work (status, settings, Cookie pool and actions). */
import type { Context } from '@deepseek-ai/cordis'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isRecord } from '../../common/json-utils.ts'
import {
  parseCommonSettingsPatch,
  readRequestJson,
  requireSameOrigin,
  routeSubpath,
  sendBadRequest,
  sendJson,
  sendMethodNotAllowed,
  sendNotFound,
} from '../../common/route-http.ts'
import {
  DOUBAO_WORK_ROUTE_PREFIX,
  DOUBAO_WORK_ROUTES,
  DOUBAO_WORK_BROWSER_COOKIE_ROUTES,
  isDoubaoWorkReasoningEffort,
  type DoubaoWorkReasoningEffort,
  type DoubaoWorkSettingsDto,
  type DoubaoWorkSettingsUpdateDto,
  type DoubaoWorkStatusDto,
} from '../../../shared/doubao-work-contracts.ts'
import {
  DOUBAO_WORK_MAX_IMPORT_BYTES,
  normalizeDoubaoWorkCredentialInput,
  parseDoubaoWorkCredentialBatch,
  type DoubaoWorkCredentialInput,
  type DoubaoWorkCredentialStore,
} from './token-store.ts'
import type { DoubaoWorkAccountPool } from './account-pool.ts'
import { clearDoubaoWorkQuotaCache } from './quota.ts'
import { doubaoWorkText } from './messages.ts'
import {
  createDoubaoWorkBrowserCookieImporter,
  type DoubaoWorkBrowserCookieImporter,
} from './local-browser-cookies.ts'

export const DOUBAO_WORK_CONTROL_ROUTES = DOUBAO_WORK_ROUTES

export interface DoubaoWorkSettingsStoreLike {
  read(): Promise<DoubaoWorkSettingsDto>
  update(patch: DoubaoWorkSettingsUpdateDto): Promise<unknown>
}

export interface DoubaoWorkRouteOptions {
  readonly store: DoubaoWorkCredentialStore
  readonly pool: DoubaoWorkAccountPool
  readonly settings: DoubaoWorkSettingsStoreLike
  /** Full status assembly stays with the integration owner (catalog snapshots, refresh flags). */
  readonly getStatus: () => Promise<DoubaoWorkStatusDto>
  /** Known line-local ids for settings validation; empty means the catalog is not warm yet. */
  readonly knownModelIds?: () => Promise<ReadonlySet<string>> | ReadonlySet<string>
  readonly quotaRefresh?: () => Promise<unknown>
  readonly checkinRun?: () => Promise<unknown>
  readonly catalogRefresh?: () => Promise<unknown>
  readonly connectionTest?: () => Promise<unknown>
  /** Host-only browser scanner; tests may inject one. HTTP never supplies filesystem paths. */
  readonly browserCookies?: DoubaoWorkBrowserCookieImporter
  readonly onAccountsChanged?: () => Promise<void> | void
}

function emitAdaptersUpdated(ctx: Context): void {
  try { ctx.emit?.('llm/adapters-updated') } catch { /* observer failures must not fail a committed write */ }
}

function wrapped(body: Record<string, unknown>): Record<string, unknown> {
  if (!isRecord(body)) throw new Error(doubaoWorkText('routes.invalidJsonBody'))
  return body
}

/** Accept a pasted Cookie/header block, JSON document or explicit account array. */
export function parseDoubaoWorkImportBody(body: Record<string, unknown>): DoubaoWorkCredentialInput[] {
  const topAlias = typeof body.alias === 'string' ? body.alias : undefined
  const rawValues = [body.input, body.raw, body.cookies, body.cookie, body.text]
  for (const value of rawValues) {
    if (typeof value !== 'string') continue
    if (value.trim() === '') throw new Error(doubaoWorkText('routes.noCookie'))
    const inputs = parseDoubaoWorkCredentialBatch(value)
    if (inputs.length === 0) throw new Error(doubaoWorkText('routes.noCookie'))
    if (inputs.length === 1) {
      const extras: Partial<DoubaoWorkCredentialInput> = {}
      if (topAlias !== undefined) extras.alias = topAlias
      if (typeof body.deviceId === 'string') extras.deviceId = body.deviceId
      if (typeof body.webId === 'string') extras.webId = body.webId
      if (typeof body.uid === 'string' || body.uid === null) extras.uid = body.uid as string | null
      if (typeof body.nickname === 'string' || body.nickname === null) extras.nickname = body.nickname as string | null
      if (Object.keys(extras).length > 0) return [normalizeDoubaoWorkCredentialInput({ ...inputs[0], ...extras })]
    }
    return inputs
  }
  if (Array.isArray(body.accounts)) {
    if (body.accounts.length === 0) throw new Error(doubaoWorkText('routes.noCookie'))
    return body.accounts.map((item) => {
      if (typeof item === 'string') return normalizeDoubaoWorkCredentialInput({ cookie: item })
      return normalizeDoubaoWorkCredentialInput(item)
    })
  }
  if (typeof body.accounts === 'string') {
    if (body.accounts.trim() === '') throw new Error(doubaoWorkText('routes.noCookie'))
    const inputs = parseDoubaoWorkCredentialBatch(body.accounts)
    if (inputs.length === 0) throw new Error(doubaoWorkText('routes.noCookie'))
    return inputs
  }
  if (isRecord(body.accounts)) return parseDoubaoWorkCredentialBatch(JSON.stringify(body.accounts))
  if (isRecord(body.account)) return [normalizeDoubaoWorkCredentialInput(body.account)]
  throw new Error(doubaoWorkText('routes.noCookie'))
}

export function parseDoubaoWorkSettingsUpdate(
  body: Record<string, unknown>,
  knownModelIds: ReadonlySet<string> = new Set(),
): DoubaoWorkSettingsUpdateDto {
  const patch = parseCommonSettingsPatch<DoubaoWorkReasoningEffort>(wrapped(body), {
    knownModelIds: () => knownModelIds,
    skipUnknownWhenEmpty: true,
    allowNullModelIds: true,
    unknownModelError: doubaoWorkText('routes.unknownEnabledModel'),
    unknownOverrideError: doubaoWorkText('routes.unknownOverride'),
    invalidReasoningError: doubaoWorkText('routes.invalidReasoning'),
    isReasoningEffort: isDoubaoWorkReasoningEffort,
  })
  const update: DoubaoWorkSettingsUpdateDto = {}
  if (patch.enabled !== undefined) update.enabled = patch.enabled
  if (patch.enabledModelIds !== undefined) update.enabledModelIds = patch.enabledModelIds
  if (patch.contextWindowOverrides !== undefined) update.contextWindowOverrides = patch.contextWindowOverrides
  if (patch.defaultReasoningEffort !== undefined) update.defaultReasoningEffort = patch.defaultReasoningEffort
  if (body.checkin !== undefined) {
    if (!isRecord(body.checkin) || typeof body.checkin.enabled !== 'boolean') {
      throw new Error(doubaoWorkText('routes.checkinBoolean'))
    }
    update.checkin = { enabled: body.checkin.enabled }
  }
  return update
}

function accountIdFrom(body: Record<string, unknown>): string {
  const id = typeof body.accountId === 'string' ? body.accountId.trim()
    : typeof body.id === 'string' ? body.id.trim() : ''
  if (id === '') throw new Error(doubaoWorkText('routes.accountIdRequired'))
  return id
}

function actionFrom(body: Record<string, unknown>): string {
  return typeof body.action === 'string' ? body.action.trim().toLowerCase() : ''
}

/** Register the complete frozen route table under `/doubao-work/api`. */
export function registerDoubaoWorkRoutes(ctx: Context, options: DoubaoWorkRouteOptions): () => void {
  const { store, pool, settings } = options
  const browserCookies = options.browserCookies ?? createDoubaoWorkBrowserCookieImporter()
  const status = () => options.getStatus()
  const knownIds = async (): Promise<ReadonlySet<string>> => {
    if (options.knownModelIds === undefined) return new Set()
    return options.knownModelIds()
  }
  const accountsChanged = async (): Promise<void> => {
    try { await options.onAccountsChanged?.() } catch { /* auxiliary notification only */ }
  }
  return ctx.webServer.register({
    kind: 'prefix',
    path: DOUBAO_WORK_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const subpath = routeSubpath(request, DOUBAO_WORK_ROUTE_PREFIX)
      const method = request.method ?? 'GET'
      try {
        if (subpath === '' || subpath === DOUBAO_WORK_ROUTES.status) {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.settings) {
          if (method === 'GET') return sendJson(response, 200, { ok: true, value: await status() })
          if (method !== 'POST' && method !== 'PATCH') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const body = wrapped(await readRequestJson(request))
          const patch = parseDoubaoWorkSettingsUpdate(body, await knownIds())
          await settings.update(patch)
          if (patch.enabled !== undefined || patch.enabledModelIds !== undefined
            || patch.defaultReasoningEffort !== undefined || patch.contextWindowOverrides !== undefined) {
            emitAdaptersUpdated(ctx)
          }
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.accounts) {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.accountsImport) {
          if (method !== 'POST' && method !== 'PUT') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const body = wrapped(await readRequestJson(request, { maxBytes: DOUBAO_WORK_MAX_IMPORT_BYTES + 64 * 1024 }))
          const inputs = parseDoubaoWorkImportBody(body)
          await store.addMany(inputs)
          await pool.ensureSynced()
          emitAdaptersUpdated(ctx)
          await accountsChanged()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_BROWSER_COOKIE_ROUTES.candidates) {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await browserCookies.candidates() })
        }
        if (subpath === DOUBAO_WORK_BROWSER_COOKIE_ROUTES.import) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const body = wrapped(await readRequestJson(request, { maxBytes: 16 * 1024 }))
          if (typeof body.candidateId !== 'string' || body.candidateId.trim() === '') {
            throw new Error(doubaoWorkText('browser.candidateIdRequired'))
          }
          const input = await browserCookies.readCredential(body.candidateId.trim())
          await store.addMany([input])
          // Persistence is the commit point. A later synchronization or status
          // failure must not turn an already-saved credential into a false import
          // failure; the settings card can reload and refresh the catalog separately.
          try {
            await pool.ensureSynced()
            emitAdaptersUpdated(ctx)
            await accountsChanged()
          } catch { /* durable credential remains; status refresh is best effort */ }
          let currentStatus: Awaited<ReturnType<typeof status>> | null = null
          try { currentStatus = await status() } catch { /* imported result stays successful */ }
          return sendJson(response, 200, { ok: true, value: { imported: true, status: currentStatus } })
        }
        if (subpath === DOUBAO_WORK_ROUTES.accountsAction) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          const body = wrapped(await readRequestJson(request))
          const action = actionFrom(body)
          if (action === 'clear') {
            await store.clear()
            await pool.ensureSynced()
          } else if (action === 'remove' || action === 'delete') {
            await pool.removeAccount(accountIdFrom(body))
          } else if (action === 'rename' || action === 'alias') {
            const alias = typeof body.alias === 'string' ? body.alias.trim() : ''
            if (alias === '' || alias.length > 80) throw new Error(doubaoWorkText('routes.aliasInvalid'))
            await store.update(accountIdFrom(body), { alias })
            await pool.ensureSynced()
          } else if (action === 'clear-cooldown') {
            await pool.clearCooldown(accountIdFrom(body))
          } else if (action === 'replace-cookie' || action === 'replacecookie') {
            const id = accountIdFrom(body)
            const replacements = parseDoubaoWorkImportBody(body)
            if (replacements.length !== 1) throw new Error(doubaoWorkText('routes.replaceSingle'))
            await store.update(id, { cookie: replacements[0]!.cookie })
            clearDoubaoWorkQuotaCache(id)
            await pool.ensureSynced()
            await pool.clearAuthFailed(id)
            await pool.clearCooldown(id)
          } else if (action === 'set-primary' || action === 'setprimary' || action === 'primary') {
            const id = accountIdFrom(body)
            if (!(await store.list()).some(account => account.id === id)) throw new Error(doubaoWorkText('routes.accountNotFound'))
            await pool.ensureSynced()
            await pool.setPrimary(id)
          } else if (action === 'strategy') {
            const strategy = body.strategy
            if (strategy !== 'sequential' && strategy !== 'round-robin' && strategy !== 'sticky') {
              throw new Error(doubaoWorkText('routes.strategyInvalid'))
            }
            await pool.ensureSynced()
            await pool.setStrategy(strategy)
          } else {
            throw new Error(doubaoWorkText('routes.unknownAction'))
          }
          emitAdaptersUpdated(ctx)
          await accountsChanged()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.quotaRefresh) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          if (options.quotaRefresh === undefined) throw new Error(doubaoWorkText('routes.quotaUnavailable'))
          await options.quotaRefresh()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.checkinRun) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          if (options.checkinRun === undefined) throw new Error(doubaoWorkText('routes.checkinUnavailable'))
          await options.checkinRun()
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.catalogRefresh) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          if (options.catalogRefresh === undefined) throw new Error(doubaoWorkText('routes.catalogUnavailable'))
          await options.catalogRefresh()
          emitAdaptersUpdated(ctx)
          return sendJson(response, 200, { ok: true, value: await status() })
        }
        if (subpath === DOUBAO_WORK_ROUTES.connectionTest) {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!requireSameOrigin(request, response)) return
          if (options.connectionTest === undefined) throw new Error(doubaoWorkText('routes.connectionUnavailable'))
          return sendJson(response, 200, { ok: true, value: await options.connectionTest() })
        }
        return sendNotFound(response)
      } catch (error) {
        return sendBadRequest(response, error)
      }
    },
  })
}
