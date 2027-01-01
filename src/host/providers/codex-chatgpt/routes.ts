import { isRecord } from '../../common/json-utils.ts'
import { parseOrchestration } from '../../../shared/orchestration.ts'
import type { IncomingMessage, ServerResponse } from 'node:http'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { ROUTE_PREFIX } from '../../../compat.ts'
import type {
  ApiEnvelope,
  CodexCredentialImportResultDto,
  FetchConfigurationDto,
  LoginEventDto,
  PluginStatusDto,
  PublicErrorDto,
  SubagentRouteAuditDto,
  SubscriptionPreferencesUpdateDto,
} from '../../../shared/contracts.ts'
import { contextWindowLimitForModel, isCodexModelId } from '../../../shared/model-catalog.ts'
import { LINE_PROXY_PROVIDER_IDS } from '../../../shared/contracts.ts'
import { isCompactionRoutesPatch } from '../../../shared/compaction-route.ts'
import { isCodexImageByteBudget } from '../../../shared/codex-image-budget.ts'
import {
  isCodexReasoningSummary,
  isCompactionRouteTarget,
  mergeSubagentAllowParentForkByMainModel,
  mergeSubagentModelsByMainModel,
  mergeSubagentRoleModels,
  normalizeNoProxyList,
  mergeLineProxies,
  normalizeSubagentModelRoutes,
  maskProxyUrlCredentials,
  redactLineProxies,
  redactPreferencesForDto,
} from '../../../shared/preferences.ts'
import type { CompactionCandidatesDto } from '../../../shared/contracts.ts'
import { isValidSwarmMaxActiveMembers, isValidSwarmMaxDepth } from '../../../shared/swarm-config.ts'
import type { CodexAccountPool } from './codex-account-pool.ts'
import { AccountPoolCapacityError } from '../../common/account-pool.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { currentLocale, hostLocaleRuntime } from '../../common/i18n/index.ts'
import { OAuthService, publicError } from './oauth-service.ts'
import { PreferenceError, type SubscriptionPreferenceStore } from './preferences.ts'
import type { PoolStorageSettings } from '../../common/pool-storage-settings.ts'
import type { ProxyManager } from '../../infra/network/proxy-manager.ts'
import type { SearchProviderSwitcher } from '../../infra/network/search-provider-switcher.ts'
import { UsageService, UsageServiceError } from './usage-service.ts'
import { CODEX_CLI_CREDENTIAL_SOURCE, codexCliCredentialPaths, codexCliCredentialPresence, readCodexCliCredentials } from './codex-adopt.ts'
import { CodexCredentialImportError, MAX_CREDENTIAL_IMPORT_BYTES, parseCodexCredentialFile } from './codex-file-import.ts'
import type { CodexClientVersionResolver } from './client-version.ts'

const MAX_BODY_BYTES = 64 * 1024

/** Read-only audit provider the optional route serves. */
export type RouteAuditReader = (sessionId: string) => Promise<SubagentRouteAuditDto>

/** Test seam for the adopt routes: the paths the Codex reader consults. Present for the same
 * reason the Claude line carries 'adoptPaths': the reader resolves its own path from
 * CODEX_HOME, and a test must point it at a fixture rather than at the machine it is running
 * on. Production callers take the default. */
export interface RouteAdoptOptions {
  adoptPaths?: readonly string[]
  /** Where the account-storage choice is persisted, when this host has a place. Absent means the
   * route is not served at all: a host that did not wire the setting answers 404 for `POST
   * /storage` — it answers that in the handler itself, because a bare `Error` thrown from there
   * is mapped to `internal` and would report a 500 for a route that simply does not exist here. */
  storage?: PoolStorageSettings
  /** Shared Codex CLI client-version selection shown by the settings card. */
  version?: CodexClientVersionResolver
}

export function registerRoutes(
  ctx: Context,
  oauth: OAuthService,
  usage: UsageService,
  preferences: SubscriptionPreferenceStore,
  proxyManager?: ProxyManager,
  searchSwitcher?: SearchProviderSwitcher,
  routeAudit?: RouteAuditReader,
  accountPool?: CodexAccountPool,
  fetchConfiguration?: FetchConfigurationDto,
  adopt?: RouteAdoptOptions,
): () => void {
  // Resolved once per registration rather than per request, so every request of
  // this table looks at exactly the same candidates.
  const adoptPaths = adopt?.adoptPaths
  const handler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url ?? '/', 'http://dsh.local')
    if (request.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/status`) {
      const oauthStatus = await oauth.status()
      // The card answers from an existing snapshot and refreshes behind it, so
      // opening a tab never waits on the upstream quota request;
      // `quotaRefreshing` is what tells the client to ask again when that
      // refresh lands.
      const quota = await usage.status(oauthStatus.authenticated, false, { backgroundRefresh: true })
      // A stat, never a read. The card has to offer the import BEFORE the user
      // agrees to it, and a status request that opened the credential file "just
      // in case" would make that agreement decorative — see 'codex-adopt.ts'
      // Rule 2. A failure to establish existence answers false rather than taking
      // the whole status call down over a missing file.
      const codexCliPaths = adoptPaths ?? codexCliCredentialPaths()
      const codexCliSignInAvailable = await codexCliCredentialPresence(codexCliPaths)
        .catch(() => false)
      // The file the flag above is about. One candidate, so the first entry IS
      // the whole candidate list; it travels so a client can answer "nothing was
      // found — where did you look?" without a second request. A location, never
      // a credential: the presence check is a stat and this prints that same path.
      const codexCliSignInPath = codexCliPaths[0]
      json(response, { ok: true, value: {
        ...oauthStatus,
        quota,
        quotaRefreshing: usage.refreshing,
        preferences: redactPreferencesForDto(preferences.status()),
        codexCliSignInAvailable,
        codexCliSignInPath,
        ...(adopt?.version === undefined ? {} : { clientVersion: adopt.version.current() }),
        detectedProxy: maskProxyUrl(proxyManager?.getSystemProxy() ?? null),
        activeProxy: maskProxyUrl(proxyManager?.resolveActiveProxyUrl() ?? null),
        activeProxies: proxyManager === undefined
          ? undefined
          : Object.fromEntries(LINE_PROXY_PROVIDER_IDS.map((line) => [line, maskProxyUrl(proxyManager.resolveActiveProxyUrl(line))])),
        switcher: searchSwitcher?.status() ?? null,
        fetchConfiguration,
      } })
      return
    }
    if (request.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/compaction/routes`) {
      const { compactionRoute, compactionRoutes, writable } = preferences.status()
      json(response, { ok: true, value: { compactionRoute, compactionRoutes, writable } })
      return
    }
    // The proxy card every provider page renders asks for this instead of the
    // full status: it needs three fields, and twelve cards polling the status
    // route would drag OAuth, quota and the account pool along with them.
    if (request.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/proxy`) {
      const prefs = preferences.status()
      const detectedProxy = proxyManager === undefined ? null : await proxyManager.getSystemProxyAsync()
      json(response, { ok: true, value: {
        lineProxies: redactLineProxies(prefs.lineProxies ?? {}),
        noProxy: prefs.noProxy ?? null,
        detectedProxy: maskProxyUrl(detectedProxy),
        activeProxies: proxyManager === undefined
          ? {}
          : Object.fromEntries(LINE_PROXY_PROVIDER_IDS.map((line) => [line, maskProxyUrl(proxyManager.resolveActiveProxyUrl(line))])),
      } })
      return
    }
    if (request.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/subagent-route-audit`) {
      const sessionId = url.searchParams.get('sessionId')
      if (sessionId === null || sessionId.length === 0) {
        jsonError(response, 400, { code: 'bad-request', message: 'A sessionId query parameter is required.' })
        return
      }
      if (routeAudit === undefined) {
        jsonError(response, 404, { code: 'route-audit-failed', message: 'Subagent route audit is not installed.' })
        return
      }
      try {
        json(response, { ok: true, value: await routeAudit(sessionId) })
      } catch (error) {
        jsonError(response, 500, publicError(
          error instanceof Error ? error : new Error('The route audit failed.'),
          'route-audit-failed',
        ))
      }
      return
    }
    if (request.method === 'GET' && url.pathname === `${ROUTE_PREFIX}/mermaid.min.js`) {
      try {
        const requireFn = createRequire(import.meta.url)
        const mermaidPath = requireFn.resolve('mermaid/dist/mermaid.min.js')
        response.writeHead(200, {
          'Content-Type': 'application/javascript; charset=utf-8',
          'Cache-Control': 'public, max-age=86400',
        })
        fs.createReadStream(mermaidPath).pipe(response)
      } catch {
        response.writeHead(404, { 'Content-Type': 'text/plain' })
        response.end('Not found')
      }
      return
    }
    if (request.method !== 'POST') {
      jsonError(response, 405, { code: 'bad-request', message: 'Method not allowed.' })
      return
    }
    if (!isSameOriginMutation(request)) {
      jsonError(response, 403, { code: 'csrf-rejected', message: 'Cross-origin request rejected.' })
      return
    }
    // The same refreshed status the /accounts action answers with, so a card
    // that adopts an account and then re-renders does not need a second request
    // to learn the result. Declared once and shared by every mutating case that
    // returns a status rather than a bare acknowledgement.
    const refreshedStatus = async (): Promise<PluginStatusDto> => {
      const afterAction = await oauth.status()
      return {
        ...afterAction,
        quota: await usage.status(afterAction.authenticated),
        preferences: redactPreferencesForDto(preferences.status()),
      }
    }
    if (url.pathname === `${ROUTE_PREFIX}/accounts/import`) {
      const contentType = request.headers['content-type']
      if (contentType?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/octet-stream') {
        jsonError(response, 415, { code: 'bad-request', message: 'The credential file must be sent as an octet stream.' })
        return
      }
      if (accountPool === undefined) {
        jsonError(response, 400, { code: 'bad-request', message: 'The ChatGPT account pool is not installed.' })
        return
      }
      try {
        const data = await readBinary(request, MAX_CREDENTIAL_IMPORT_BYTES)
        if (data === null) {
          response.setHeader('connection', 'close')
          jsonError(response, 413, { code: 'bad-request', message: 'The import file exceeds the 16 MB limit.' })
          return
        }
        const parsed = parseCodexCredentialFile(data)
        if (parsed.credentials.length === 0) {
          jsonError(response, 400, { code: 'bad-request', message: 'The file contains no usable ChatGPT OAuth accounts.' })
          return
        }
        await accountPool.importAccounts(parsed.credentials)
        const value: CodexCredentialImportResultDto = {
          status: await refreshedStatus(),
          format: parsed.format,
          imported: parsed.credentials.length,
          skipped: parsed.skipped,
        }
        json(response, { ok: true, value })
      } catch (error) {
        if (error instanceof CodexCredentialImportError) {
          jsonError(response, 400, { code: 'bad-request', message: error.message })
        } else if (error instanceof AccountPoolCapacityError) {
          jsonError(response, 409, { code: 'bad-request', message: error.message })
        } else {
          const mapped = publicError(error, 'internal')
          jsonError(response, statusFor(mapped), mapped)
        }
      }
      return
    }
    const contentType = request.headers['content-type']
    if (typeof contentType !== 'string' || !contentType.toLowerCase().startsWith('application/json')) {
      jsonError(response, 415, { code: 'bad-request', message: 'A JSON request body is required.' })
      return
    }
    const body = await readJson(request)
    if (body === null) {
      jsonError(response, 400, { code: 'bad-request', message: 'Malformed JSON request.' })
      return
    }
    try {
      switch (url.pathname) {
        case `${ROUTE_PREFIX}/i18n/locale`: {
          // The browser's resolved language, mirrored so the Host can answer in it.
          // The Host has no locale service of its own, and this is the seam that
          // closes the gap: any tag is accepted, an unsupported one collapses to
          // the default, and a hinted language is never worth a 4xx.
          const runtime = hostLocaleRuntime()
          const tag = field(body, 'locale')
          const locale = runtime === undefined ? currentLocale() : runtime.set(tag ?? undefined)
          json(response, { ok: true, value: { locale } })
          return
        }
        case `${ROUTE_PREFIX}/login/start`:
          json(response, { ok: true, value: await oauth.startLogin() })
          return
        case `${ROUTE_PREFIX}/login/device/start`:
          // The same service, the same event stream and the same cancel route as
          // the browser flow: only how the authorization code is obtained
          // differs, and that difference never leaves the host.
          json(response, { ok: true, value: await oauth.startDeviceLogin() })
          return
        case `${ROUTE_PREFIX}/login/cancel`: {
          const loginId = field(body, 'loginId')
          if (loginId === null) throw new Error('missing loginId')
          oauth.cancelLogin(loginId)
          json(response, { ok: true, value: { cancelled: true } })
          return
        }
        case `${ROUTE_PREFIX}/storage`: {
          const storage = adopt?.storage
          if (storage === undefined) {
            // 404, not 500: this host does not serve the setting at all, which is
            // what the route map already answers for an unknown path — a host that
            // cannot remember a choice must not look like one that broke.
            jsonError(response, 404, {
              code: 'bad-request',
              message: 'The account storage setting is not available on this host.',
            })
            return
          }
          const mode = field(body, 'mode')
          if (mode !== 'keyring' && mode !== 'credentials') {
            throw new PreferenceError('mode must be "keyring" or "credentials".')
          }
          // Persisted first, then announced: the pools resolve their backend on
          // the next read, so the refreshed status below already names the new
          // store — and a failure here leaves the previous choice in place.
          await storage.update(mode)
          json(response, { ok: true, value: await refreshedStatus() })
          return
        }
        case `${ROUTE_PREFIX}/accounts`: {
          if (accountPool === undefined) throw new Error('The ChatGPT account pool is not installed.')
          const action = field(body, 'action')
          const accountId = field(body, 'accountId')
          const alias = field(body, 'alias')
          if (action === 'set-primary' && accountId !== null) {
            await accountPool.setPrimary(accountId)
          } else if (action === 'set-alias' && accountId !== null && alias !== null) {
            await accountPool.setAlias(accountId, alias)
          } else if (action === 'delete' && accountId !== null) {
            await accountPool.deleteAccount(accountId)
          } else if (action === 'clear-cooldown' && accountId !== null) {
            await accountPool.clearCooldown(accountId)
          } else if (action === 'strategy'
            && (body.strategy === 'sequential' || body.strategy === 'round-robin' || body.strategy === 'sticky')) {
            await accountPool.setStrategy(body.strategy)
          } else if (action === 'relogin' && accountId !== null) {
            // Nothing is deleted: the account keeps its alias and position, and
            // signing into it again clears the failure marker.
            await accountPool.clearAuthFailed(accountId)
          }
          json(response, { ok: true, value: await refreshedStatus() })
          return
        }
        case `${ROUTE_PREFIX}/adopt`: {
          // The ONLY route that opens the local Codex CLI credential file; the
          // status route asks whether one exists and never reads it. Keep it that
          // way — see 'codex-adopt.ts' Rule 2.
          if (accountPool === undefined) {
            // Refused rather than written into the single-credential store, and the reason is a real
            // limitation rather than caution: that store's own record has no adopted marker, so the
            // line would treat a borrowed credential as its own and REFRESH it. That refresh is the
            // cross-process race the whole adoption design exists to avoid, and it would leave the
            // user signed out of the Codex CLI.
            jsonError(response, 400, {
              code: 'bad-request',
              message: 'Importing a local Codex CLI sign-in needs the account pool, which is not installed.',
            })
            return
          }
          // The body names the source so one URL can serve every provider this
          // line can import. An unknown one is a 400 with a sentence that points
          // the user at the provider that DOES own it, rather than a silent no-op.
          const adoptSource = field(body, 'source')
          if (adoptSource !== 'codex') {
            jsonError(response, 400, {
              code: 'bad-request',
              message: 'That local sign-in is not imported here. Claude Code and MiniMax Code are imported from their own provider settings.',
            })
            return
          }
          const adopted = await readCodexCliCredentials(adoptPaths ?? codexCliCredentialPaths())
          if (adopted === undefined) {
            // A value, never an exception: an absent file, an unreadable one, a
            // half-written one and a document of an unrecognised shape all land
            // here, and the card says so in the user's own terms.
            jsonError(response, 400, {
              code: 'bad-request',
              message: 'No usable local Codex CLI sign-in was found (unrecognised local sign-in format).',
            })
            return
          }
          // The markers go onto the CREDENTIAL, because the pool's hooks receive
          // the credential and never the account row. The pool then refuses to
          // refresh it, refuses to delete it as though it owned it, and never
          // mirrors it into the single-credential store this plugin keeps for its
          // own sign-ins.
          await accountPool.addAccount({
            ...adopted.credentials,
            adopted: true,
            source: CODEX_CLI_CREDENTIAL_SOURCE,
            sourcePath: adopted.sourcePath,
          })
          json(response, { ok: true, value: await refreshedStatus() })
          return
        }
        case `${ROUTE_PREFIX}/adopt/disable`: {
          if (accountPool === undefined) {
            jsonError(response, 400, { code: 'bad-request', message: 'The ChatGPT account pool is not installed.' })
            return
          }
          // Only rows this plugin borrowed are selected, so a managed sign-in can
          // never be removed by the 'stop importing' action — it is a different
          // account and it is the user's own.
          const pooled = await accountPool.read().catch(() => null)
          const imported = (pooled?.accounts ?? []).filter((account) => account.adopted === true)
          for (const account of imported) await accountPool.removeImportedAccount(account.id)
          // The Codex CLI's own file is NOT touched — not deleted, not rewritten,
          // not moved. This only forgets the snapshot this plugin copied.
          json(response, { ok: true, value: await refreshedStatus() })
          return
        }
        case `${ROUTE_PREFIX}/logout`:
          // An explicit accountId removes that pooled account; without one the
          // account that would serve the next request goes, and the pool
          // promotes another, which is what the single button means to a user.
          await oauth.logout(field(body, 'accountId') ?? undefined)
          usage.clear()
          json(response, { ok: true, value: { authenticated: false } })
          return
        case `${ROUTE_PREFIX}/token/refresh`: {
          const oauthStatus = await oauth.refresh()
          json(response, { ok: true, value: {
            ...oauthStatus,
            quota: await usage.status(oauthStatus.authenticated),
            preferences: redactPreferencesForDto(preferences.status()),
          } })
          return
        }
        case `${ROUTE_PREFIX}/quota/refresh`: {
          const oauthStatus = await oauth.status()
          if (!oauthStatus.authenticated) throw new Error('not authenticated')
          json(response, { ok: true, value: await usage.status(true, true) })
          return
        }
        case `${ROUTE_PREFIX}/quota/reset-credit/use`: {
          const oauthStatus = await oauth.status()
          if (!oauthStatus.authenticated) throw new Error('not authenticated')
          json(response, { ok: true, value: await usage.consumeResetCredit() })
          return
        }
        case `${ROUTE_PREFIX}/connection/test`:
          json(response, { ok: true, value: await usage.testConnection() })
          return
        case `${ROUTE_PREFIX}/compaction/candidates`:
          // Read per request rather than cached: a route that was signed out
          // when the card loaded but is signed in now must still be offered.
          json(response, { ok: true, value: await compactionCandidates(ctx) })
          return
        case `${ROUTE_PREFIX}/preferences/update`: {
          const patch = readPreferencesUpdate(body, preferences.status())
          const value = await preferences.update(patch)
          // A context window is part of the resolved model info the harness
          // caches, so changing one has to invalidate the adapter directory too.
          if (patch.visibleModelIds !== undefined || patch.enabled !== undefined || patch.contextWindowOverrides !== undefined) {
            ctx.emit?.('llm/adapters-updated')
          }
          json(response, { ok: true, value: redactPreferencesForDto(value) })
          return
        }
        default:
          jsonError(response, 404, { code: 'bad-request', message: 'Route not found.' })
      }
    } catch (error) {
      const mapped = error instanceof UsageServiceError
        ? error.publicError
        : error instanceof PreferenceError
          ? { code: 'bad-request' as const, message: error.message }
        : publicError(error, error instanceof Error && error.message === 'missing loginId'
          ? 'bad-request'
          : error instanceof Error && error.message === 'not authenticated'
            ? 'not-authenticated'
            : 'internal')
      jsonError(response, statusFor(mapped), mapped)
    }
  }

  const events = (request: IncomingMessage, response: ServerResponse): void => {
    if (request.method !== 'GET') {
      response.writeHead(405)
      response.end()
      return
    }
    const url = new URL(request.url ?? '/', 'http://dsh.local')
    const loginId = url.searchParams.get('loginId')
    if (loginId === null || loginId === '') {
      jsonError(response, 400, { code: 'bad-request', message: 'loginId is required.' })
      return
    }
    response.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      connection: 'keep-alive',
      'x-content-type-options': 'nosniff',
    })
    response.write('retry: 1000\n\n')
    let terminal = false
    let heartbeat: NodeJS.Timeout | undefined
    let unsubscribe: (() => void) | null = null
    const cleanup = (): void => {
      if (heartbeat !== undefined) clearInterval(heartbeat)
      unsubscribe?.()
      unsubscribe = null
    }
    const send = (event: LoginEventDto): void => {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      if (event.type !== 'pending') {
        terminal = true
        queueMicrotask(() => {
          cleanup()
          response.end()
        })
      }
    }
    unsubscribe = oauth.subscribe(loginId, send)
    if (unsubscribe === null) {
      response.end('event: failed\ndata: {"type":"failed","error":{"code":"bad-request","message":"Unknown loginId."}}\n\n')
      return
    }
    if (terminal) {
      unsubscribe()
      response.end()
      return
    }
    heartbeat = setInterval(() => response.write(': ping\n\n'), 15_000)
    request.once('close', cleanup)
  }

  const disposers = [
    ctx.webServer.register({ kind: 'prefix', path: ROUTE_PREFIX, handler }),
    ctx.webServer.register({ kind: 'exact', path: `${ROUTE_PREFIX}/login/events`, handler: events }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
  }
}

async function readBinary(request: IncomingMessage, limit: number): Promise<Buffer | null> {
  const chunks: Buffer[] = []
  let total = 0
  // Let an oversized upload receive the HTTP error before its connection closes.
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array)
    total += buffer.length
    if (total > limit) return null
    chunks.push(buffer)
  }
  return Buffer.concat(chunks, total)
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown> | null> {
  const data = await readBinary(request, MAX_BODY_BYTES)
  if (data === null) return null
  try {
    const value = JSON.parse(data.toString('utf8')) as unknown
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

function field(value: Record<string, unknown>, name: string): string | null {
  const candidate = value[name]
  return typeof candidate === 'string' && candidate !== '' ? candidate : null
}

async function compactionCandidates(ctx: Context): Promise<CompactionCandidatesDto> {
  const llm = (ctx as unknown as { llm?: CompactionDirectory }).llm
  if (llm === undefined || typeof llm.listProviders !== 'function') return { providers: [] }
  const providers = await Promise.all(llm.listProviders().map(async (provider) => {
    // One line being signed out (or slow) must not blank the whole list: an
    // empty model list is dropped below, and the other routes still show.
    const models = await llm.listModels(provider.id).catch(() => [])
    return {
      id: provider.id,
      name: provider.name,
      models: models.map((model) => ({
        id: model.id,
        name: model.name,
        modalities: [...(model.inputModalities ?? [])],
      })),
    }
  }))
  return { providers: providers.filter((provider) => provider.models.length > 0) }
}

interface CompactionDirectory {
  listProviders(): Array<{ id: string; name: string }>
  listModels(provider: string): Promise<Array<{
    id: string
    name: string
    inputModalities?: readonly string[]
  }>>
}

/** A proxy URL with any credential half removed. The status route reports which proxy a line
 * uses, and a custom proxy may carry `user:pass@`. The card only needs to say WHICH proxy
 * answered, so the user half never travels: a settings page is not a place to re-display a
 * secret that was typed once. */
function maskProxyUrl(value: string | null): string | null {
  return maskProxyUrlCredentials(value)
}

function readPreferencesUpdate(value: Record<string, unknown>, current: ReturnType<SubscriptionPreferenceStore['status']>): SubscriptionPreferencesUpdateDto {
  const patch: SubscriptionPreferencesUpdateDto = {}
  if ('enabled' in value) {
    if (typeof value.enabled !== 'boolean') throw new PreferenceError('enabled must be a boolean.')
    patch.enabled = value.enabled
  }
  if ('imageTools' in value) {
    if (typeof value.imageTools !== 'boolean') throw new PreferenceError('imageTools must be a boolean.')
    patch.imageTools = value.imageTools
  }
  if ('videoRead' in value) {
    if (typeof value.videoRead !== 'boolean') throw new PreferenceError('videoRead must be a boolean.')
    patch.videoRead = value.videoRead
  }
  if ('maxImageBytes' in value) {
    if (value.maxImageBytes !== null && !isCodexImageByteBudget(value.maxImageBytes)) {
      throw new PreferenceError('maxImageBytes must be a positive integer, or null to restore the default.')
    }
    patch.maxImageBytes = value.maxImageBytes
  }
  if ('responsesWebSocket' in value) {
    if (typeof value.responsesWebSocket !== 'boolean') throw new PreferenceError('responsesWebSocket must be a boolean.')
    patch.responsesWebSocket = value.responsesWebSocket
  }
  if ('visibleModelIds' in value) {
    if (!Array.isArray(value.visibleModelIds) || !value.visibleModelIds.every(isCodexModelId)) throw new PreferenceError('visibleModelIds must be an array of supported Codex models.')
    patch.visibleModelIds = [...new Set(value.visibleModelIds)]
  }
  if ('quickQuotaVisible' in value) {
    if (typeof value.quickQuotaVisible !== 'boolean') throw new PreferenceError('quickQuotaVisible must be a boolean.')
    patch.quickQuotaVisible = value.quickQuotaVisible
  }
  if ('dotsEnabled' in value) {
    if (typeof value.dotsEnabled !== 'boolean') throw new PreferenceError('dotsEnabled must be a boolean.')
    patch.dotsEnabled = value.dotsEnabled
  }
  if ('fastMode' in value) {
    if (typeof value.fastMode !== 'boolean') throw new PreferenceError('fastMode must be a boolean.')
    patch.fastMode = value.fastMode
  }
  if ('outputVerbosity' in value) {
    if (value.outputVerbosity !== null && value.outputVerbosity !== 'low' && value.outputVerbosity !== 'medium' && value.outputVerbosity !== 'high') throw new PreferenceError('outputVerbosity must be null, low, medium, or high.')
    patch.outputVerbosity = value.outputVerbosity
  }
  if ('reasoningSummary' in value) {
    if (value.reasoningSummary !== null && !isCodexReasoningSummary(value.reasoningSummary)) throw new PreferenceError('reasoningSummary must be null, auto, concise, detailed, or none.')
    patch.reasoningSummary = value.reasoningSummary
  }
  if ('searchProvider' in value) {
    if (value.searchProvider !== 'dsh' && value.searchProvider !== 'codex') throw new PreferenceError('searchProvider must be dsh or codex.')
    patch.searchProvider = value.searchProvider
  }
  if ('compactionRoute' in value) {
    if (value.compactionRoute !== null && !isCompactionRouteTarget(value.compactionRoute)) {
      throw new PreferenceError('compactionRoute must be null or an object with provider and model.')
    }
    patch.compactionRoute = value.compactionRoute === null
      ? null
      : { provider: value.compactionRoute.provider.trim(), model: value.compactionRoute.model.trim() }
  }
  if ('compactionRoutes' in value) {
    if (!isCompactionRoutesPatch(value.compactionRoutes)) throw new PreferenceError('Unsupported compaction routes.')
    patch.compactionRoutes = value.compactionRoutes
  }
  if ('subagentDefaultModels' in value) {
    const routes = normalizeSubagentModelRoutes(value.subagentDefaultModels)
    if (routes === null) {
      throw new PreferenceError('subagentDefaultModels must be an array of { provider, model } routes.')
    }
    patch.subagentDefaultModels = routes
  }
  if ('subagentModelsByMainModel' in value) {
    // Validated here for a 400 with a precise message, but forwarded as the raw
    // patch: the store merges it against the LIVE document, and merging twice
    // would resurrect a key this body asked to clear.
    if (mergeSubagentModelsByMainModel(current.subagentModelsByMainModel, value.subagentModelsByMainModel) === null) {
      throw new PreferenceError('subagentModelsByMainModel must map "provider/model" keys to arrays of { provider, model } routes, or null to clear one.')
    }
    patch.subagentModelsByMainModel = value.subagentModelsByMainModel as SubscriptionPreferencesUpdateDto['subagentModelsByMainModel']
  }
  if ('subagentRoleModels' in value) {
    // Forward the patch so the live store applies each role's set/clear exactly once.
    if (mergeSubagentRoleModels(current.subagentRoleModels, value.subagentRoleModels) === null) {
      throw new PreferenceError('subagentRoleModels must map executor, optimizer, or reviewer to { provider, model }, or null to clear one.')
    }
    patch.subagentRoleModels = value.subagentRoleModels as SubscriptionPreferencesUpdateDto['subagentRoleModels']
  }
  if ('subagentDefaultAllowParentFork' in value) {
    if (typeof value.subagentDefaultAllowParentFork !== 'boolean') {
      throw new PreferenceError('subagentDefaultAllowParentFork must be a boolean.')
    }
    patch.subagentDefaultAllowParentFork = value.subagentDefaultAllowParentFork
  }
  if ('subagentAllowParentForkByMainModel' in value) {
    if (mergeSubagentAllowParentForkByMainModel(current.subagentAllowParentForkByMainModel, value.subagentAllowParentForkByMainModel) === null) {
      throw new PreferenceError('subagentAllowParentForkByMainModel must map "provider/model" keys to booleans, or null to clear one.')
    }
    patch.subagentAllowParentForkByMainModel = value.subagentAllowParentForkByMainModel as SubscriptionPreferencesUpdateDto['subagentAllowParentForkByMainModel']
  }
  if ('orchestration' in value) {
    const settings = parseOrchestration(value.orchestration)
    if (!settings) throw new PreferenceError('Invalid orchestration settings.')
    patch.orchestration = settings
  }
  if ('swarmMaxActiveMembers' in value) {
    if (!isValidSwarmMaxActiveMembers(value.swarmMaxActiveMembers)) {
      throw new PreferenceError('swarmMaxActiveMembers must be an integer from 1 to 32.')
    }
    patch.swarmMaxActiveMembers = value.swarmMaxActiveMembers
  }
  if ('swarmMaxDepth' in value) {
    if (!isValidSwarmMaxDepth(value.swarmMaxDepth)) {
      throw new PreferenceError('swarmMaxDepth must be an integer from 1 to 4.')
    }
    patch.swarmMaxDepth = value.swarmMaxDepth
  }
  if ('contextWindowOverrides' in value) {
    if (!isRecord(value.contextWindowOverrides)) throw new PreferenceError('contextWindowOverrides must be an object.')
    const overrides: NonNullable<SubscriptionPreferencesUpdateDto['contextWindowOverrides']> = {}
    for (const [model, contextWindow] of Object.entries(value.contextWindowOverrides)) {
      if (!isCodexModelId(model)) throw new PreferenceError('Unknown Codex model for a context window override.')
      if (contextWindow === null) {
        overrides[model] = null
        continue
      }
      if (!Number.isSafeInteger(contextWindow) || (contextWindow as number) < 1 || (contextWindow as number) > contextWindowLimitForModel(model)) {
        throw new PreferenceError(`contextWindowOverrides.${model} must be a positive integer no greater than the provider limit, or null to restore the default.`)
      }
      overrides[model] = contextWindow as number
    }
    patch.contextWindowOverrides = overrides
  }
  if ('proxyMode' in value) {
    if (value.proxyMode !== 'auto' && value.proxyMode !== 'custom' && value.proxyMode !== 'direct') {
      throw new PreferenceError('proxyMode must be auto, custom, or direct.')
    }
    patch.proxyMode = value.proxyMode
  }
  if ('lineProxies' in value) {
    // Validated against the LIVE document for a precise 400, but forwarded as
    // the raw patch: the store merges against the live map, and merging twice
    // would resurrect a line this body asked to clear.
    if (mergeLineProxies(current.lineProxies, value.lineProxies) === null) {
      throw new PreferenceError('lineProxies must map known provider ids to { mode, customProxyUrl }, or null to clear one.')
    }
    patch.lineProxies = value.lineProxies as SubscriptionPreferencesUpdateDto['lineProxies']
  }
  if ('noProxy' in value) {
    if (value.noProxy !== null && typeof value.noProxy !== 'string') {
      throw new PreferenceError('noProxy must be a string or null.')
    }
    // Store the canonical form, not the raw body: the card and the matcher
    // must read the same list, and a body of only separators clears it.
    patch.noProxy = value.noProxy === null ? null : normalizeNoProxyList(value.noProxy)
    if (patch.noProxy === '') patch.noProxy = null
  }
  if ('customProxyUrl' in value) {
    if (value.customProxyUrl !== null && typeof value.customProxyUrl !== 'string') {
      throw new PreferenceError('customProxyUrl must be a string or null.')
    }
    patch.customProxyUrl = value.customProxyUrl
  }
  return patch
}

function json<T>(response: ServerResponse, envelope: ApiEnvelope<T>, status = 200): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(envelope))
}

function jsonError(response: ServerResponse, status: number, error: PublicErrorDto): void {
  json(response, { ok: false, error }, status)
}

function statusFor(error: PublicErrorDto): number {
  if (error.code === 'csrf-rejected') return 403
  if (error.code === 'not-authenticated') return 401
  if (error.code === 'rate-limited') return 429
  if (error.code === 'login-active') return 409
  if (error.code === 'bad-request') return 400
  return 502
}
