/**
 * Host routes for the Antigravity (ACP) line: `/antigravity-acp/api/*`. The card needs exactly four things and no more: what
 * executable is running, whether the account is signed in, which models exist, and what the user chose. Everything else - quota
 * percentages, account lists, token expiry - is deliberately absent, because the official ACP server publishes none of it and a card
 * that invents a number is worse than a card with one fewer row. Every state-changing path is a same-origin JSON POST. Reads are
 * GET. No response ever carries a credential: the plugin does not hold one to leak.
 */

import type { Context } from '@deepseek-ai/cordis'
import { MAX_TIMER_DELAY_MS } from '@deepseek-ai/dsh-timeout'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { ANTIGRAVITY_ACP_ROUTE_PREFIX } from '../../../shared/antigravity-acp-contracts.ts'
import type {
  AntigravityAcpLoginStartDto,
  AntigravityAcpLoginStartRequestDto,
  AntigravityAcpLoginStatusDto,
  AntigravityAcpModelDto,
  AntigravityAcpPermissionPolicy,
  AntigravityAcpSettingsUpdateDto,
  AntigravityAcpStatusDto,
} from '../../../shared/antigravity-acp-contracts.ts'
import type { AcpCatalog } from './catalog.ts'
import type { AcpLoginSessionSnapshot, LoginCodeSubmitResult, LoginStartResult } from './login.ts'
import type { AntigravityAcpSettings, AntigravityAcpSettingsStore } from './settings.ts'
import type { ResolvedAcpBinary } from './binary.ts'
import type { AntigravityAcpUsageDto } from '../../../shared/antigravity-acp-contracts.ts'
import { missingBinaryMessage } from './types.ts'
import { readRequestJsonObject as readRequestJson } from '../../common/route-http.ts'

/** Largest settings body the card may submit. */
/**
 * How old a persisted catalogue may be before the card calls it stale.
 *
 * A restart rehydrates the snapshot before any live read; that file is the last
 * successful listing and is as good as its age. A day is short enough that a
 * model retired upstream does not linger indefinitely, and long enough that a
 * host restarted twice in an afternoon still shows a current list.
 */
const CATALOG_FRESHNESS_MS = 24 * 60 * 60 * 1_000

/** What the routes read from the rest of the line. */
export interface AntigravityAcpRouteOptions {
  settings: AntigravityAcpSettingsStore
  catalog: AcpCatalog
  /**
   * Resolve the executable on demand, so the card always shows the current one.
   *
   * `fresh` means the user asked (a refresh click, a settings change): only then may
   * the resolver download a release. A passive render must never start an install,
   * which is why this is a request and not a getter.
   */
  resolveBinary(options?: { fresh?: boolean }): Promise<{ binary?: ResolvedAcpBinary; error?: string; deferred?: boolean }>
  /** Forget the cached resolution, e.g. after `binaryPath` changed. */
  invalidateBinary?(): void
  /** Drop old conversations when the executable or enabled state changes. */
  resetSessions?(): Promise<void>
  /** Start the official sign-in. */
  login(options?: AntigravityAcpLoginStartRequestDto): Promise<LoginStartResult>
  /** Snapshot of the active or most recent sign-in session, when managed. */
  loginSession?(): AcpLoginSessionSnapshot | undefined
  /** Forward a pasted authorization code or callback URL to the active terminal-login process. */
  submitLoginCode?(code: string): Promise<LoginCodeSubmitResult>
  /** Terminate any active sign-in process and clear its state. */
  cancelLogin?(): Promise<void> | void
  /** End the official sign-in over ACP, when the server advertises it. */
  logout(): Promise<{ ok: boolean; error?: string }>
  /** Read the auth state; `force` bypasses any cache the line keeps around it. */
  auth(options?: { force?: boolean }): Promise<AntigravityAcpStatusDto['auth']>
  /** Last completed turn's token counts. */
  usage(): AntigravityAcpUsageDto | undefined
  /** Context occupancy of the live turn, when the server reported one. */
  occupancy?(): { used: number; size: number; at: number } | undefined
  /** Latest durable-session recovery decision, when this process made one. */
  recovery?(): AntigravityAcpStatusDto['recovery']
  toolActivity?(): AntigravityAcpStatusDto['toolActivity']
  /** Current route conflict, when another adapter owns the id. */
  conflict(): string | null
  /** Run the line's self-check; absent in builds that do not wire it. */
  runDoctor?(): Promise<{ ok: boolean; steps: { id: string; ok: boolean; detail: string }[] }>
}

/**
 * Build the status payload the card renders.
 */
export async function readStatus(
  options: AntigravityAcpRouteOptions,
  read: { fresh?: boolean } = {},
): Promise<AntigravityAcpStatusDto> {
  const fresh = read.fresh === true
  const settings = await options.settings.read()
  // A line the user switched off answers from the settings document alone. The
  // hub overview polls this route for every card on the settings page, and the
  // composer badge polls it every minute; resolving the executable and probing the
  // sign-in costs a whole `agy` process each time, which meant "switched off"
  // still launched the official CLI behind the user's back.
  if (!settings.enabled) return disabledStatus(settings)
  const resolved: { binary?: ResolvedAcpBinary; error?: string; deferred?: boolean } = await options.resolveBinary({ fresh })
    .catch((): { binary?: ResolvedAcpBinary; error?: string; deferred?: boolean } => ({
      error: 'The executable could not be resolved.',
    }))
  const catalog = await options.catalog.rehydrate()
  const auth = resolved.binary === undefined
    ? { authenticated: false }
    : await options.auth({ force: fresh }).catch(() => ({ authenticated: false }))
  const models = catalog?.models ?? []
  const conflict = options.conflict()
  const toolActivity = options.toolActivity?.()
  return {
    enabled: settings.enabled,
    binary: resolved.binary === undefined
      ? {
          kind: 'missing',
          // A passive read that ended before installing is not a failed
          // download: prefixing it with "could not be downloaded" would report an
          // attempt that never happened and contradict the rest of the sentence.
          ...(resolved.error === undefined
            ? {}
            : { error: resolved.deferred === true ? resolved.error : missingBinaryMessage(resolved.error) }),
        }
      : {
          kind: resolved.binary.kind,
          path: resolved.binary.path,
          ...(resolved.binary.version === undefined ? {} : { version: resolved.binary.version }),
        },
    auth,
    // The FULL catalogue, not the user's selection. The card needs every row to
    // render its checklist: filtering here made "nothing selected" look exactly
    // like "nothing synced", and hid the very control that could undo it.
    models,
    enabledModelIds: settings.enabledModelIds,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    permissionPolicy: settings.permissionPolicy,
    nativeToolPolicy: settings.nativeToolPolicy,
    autoMode: settings.autoMode,
    ...(toolActivity === undefined ? {} : { toolActivity }),
    streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    // A snapshot written moments ago is current data, not a stale placeholder.
    // "synced" describes whether the numbers may be trusted, and a fresh file is
    // exactly as trustworthy as the live read that wrote it.
    catalogSynced: !options.catalog.refreshFailed && !!catalog?.models.length && (catalog.fromSnapshot === false || Date.now() - catalog.fetchedAt < CATALOG_FRESHNESS_MS),
    ...(options.usage() === undefined ? {} : { usage: options.usage() }),
    ...(options.occupancy?.() === undefined ? {} : { occupancy: options.occupancy() }),
    ...(options.recovery?.() === undefined ? {} : { recovery: options.recovery() }),
    ...(conflict === null ? {} : { routeConflict: conflict }),
  }
}

/**
 * The whole status payload for a line the user switched off. Deliberately answered without touching
 * the agent: the executable is not resolved, the sign-in is not probed and the catalogue snapshot is
 * not read, so a disabled line costs nothing but one file read. The model rows are kept as an empty
 * list rather than the cached catalogue on purpose - a card that still lists models while the line is
 * off reads as "available but hidden", which is exactly the claim the switch is meant to make false.
 */
function disabledStatus(settings: AntigravityAcpSettings): AntigravityAcpStatusDto {
  return {
    enabled: false,
    binary: { kind: 'missing' },
    auth: { authenticated: false },
    models: [],
    enabledModelIds: settings.enabledModelIds,
    defaultReasoningEffort: settings.defaultReasoningEffort,
    permissionPolicy: settings.permissionPolicy,
    nativeToolPolicy: settings.nativeToolPolicy,
    autoMode: settings.autoMode,
    streamIdleTimeoutMs: settings.streamIdleTimeoutMs,
    catalogSynced: false,
  }
}

/**
 * Mount every route of this line.
 */
export function registerAntigravityAcpRoutes(ctx: Context, options: AntigravityAcpRouteOptions): () => void {
  return ctx.webServer.register({
    kind: 'prefix',
    path: ANTIGRAVITY_ACP_ROUTE_PREFIX,
    handler: async (request: IncomingMessage, response: ServerResponse) => {
      const url = new URL(request.url || '/', 'http://dsh.local')
      const path = url.pathname.replace(/^\/antigravity-acp\/api\/?/, '')
      const method = request.method ?? 'GET'
      try {
        if (path === '' || path === 'status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          return sendJson(response, 200, { ok: true, value: await readStatus(options) })
        }

        if (path === 'settings' || path === 'models') {
          if (method === 'GET') {
            return sendJson(response, 200, { ok: true, value: await readStatus(options) })
          }
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
          const update = readSettingsUpdate(body)
          if (update === undefined) {
            return sendJson(response, 400, { ok: false, error: 'Unsupported settings value.' })
          }
          const before = await options.settings.read()
          const wrote = await options.settings.update(update)
          // Only a real change rebuilds the picker; a body that changed nothing
          // must not make the model list flicker under the user.
          if (!sameSettings(before, wrote)) ctx.emit?.('llm/adapters-updated')
          const changedBinary = before.binaryPath !== wrote.binaryPath
          if (changedBinary || (before.enabled && !wrote.enabled)) await options.resetSessions?.()
          if (changedBinary) {
            options.catalog.invalidate()
            options.invalidateBinary?.()
            if (wrote.enabled) await options.catalog.read({ force: true }).catch(() => undefined)
          }
          // A settings change is a user action, so this answer may resolve the
          // executable for real (and download it when the user just pointed at
          // "automatic" on a machine that has none yet).
          return sendJson(response, 200, { ok: true, value: await readStatus(options, { fresh: true }) })
        }

        if (path === 'login/start') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
          const startOptions = readLoginStartRequest(body)
          if (startOptions === undefined) {
            return sendJson(response, 400, { ok: false, error: 'Unsupported sign-in options.' })
          }
          const started = await options.login(startOptions)
          if (!started.started) {
            return sendJson(response, 400, { ok: false, error: started.error ?? 'Sign-in could not be started.' })
          }
          const payload: AntigravityAcpLoginStartDto = {
            started: true,
            ...(started.authUrl === undefined ? {} : { authUrl: started.authUrl }),
            ...(started.needsCode === true ? { needsCode: true } : {}),
            ...(started.mode === undefined ? {} : { mode: started.mode }),
            ...(started.alreadyAuthenticated === true ? { alreadyAuthenticated: true } : {}),
          }
          return sendJson(response, 200, { ok: true, value: payload })
        }

        if (path === 'login/code') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          if (options.submitLoginCode === undefined) {
            return sendJson(response, 501, { ok: false, error: 'This build has no authorization-code sign-in wired.' })
          }
          const body = await readRequestJson(request).catch(() => ({} as Record<string, unknown>))
          if (typeof body.code !== 'string' || body.code.trim() === '') {
            return sendJson(response, 400, { ok: false, error: 'Please paste the authorization code or callback URL.' })
          }
          const submitted = await options.submitLoginCode(body.code)
          if (!submitted.ok) {
            return sendJson(response, 400, { ok: false, error: submitted.error ?? 'Sign-in could not be completed.' })
          }
          return sendJson(response, 200, { ok: true, value: await readStatus(options, { fresh: true }) })
        }

        if (path === 'login/cancel') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          await options.cancelLogin?.()
          return sendJson(response, 200, { ok: true, value: { cancelled: true } })
        }

        if (path === 'login/status') {
          if (method !== 'GET') return sendMethodNotAllowed(response)
          const session = options.loginSession?.()
          // While an official sign-in process is still open waiting for a browser
          // callback or pasted code, avoid spawning a fresh `agy` probe on every poll.
          if (session?.pending === true) {
            const pendingPayload: AntigravityAcpLoginStatusDto = {
              authenticated: false,
              pending: true,
              ...(session.mode === undefined ? {} : { mode: session.mode }),
              ...(session.authUrl === undefined ? {} : { authUrl: session.authUrl }),
              ...(session.needsCode === true ? { needsCode: true } : {}),
            }
            return sendJson(response, 200, { ok: true, value: pendingPayload })
          }
          if (session?.error !== undefined) {
            const failedPayload: AntigravityAcpLoginStatusDto = {
              authenticated: false,
              pending: false,
              error: session.error,
              ...(session.mode === undefined ? {} : { mode: session.mode }),
            }
            return sendJson(response, 200, { ok: true, value: failedPayload })
          }
          // Asked after a sign-in attempt, where the cached answer is the one thing
          // that must not be returned.
          const auth = await options.auth({ force: true })
          const payload: AntigravityAcpLoginStatusDto = {
            ...auth,
            ...(session?.alreadyAuthenticated === true ? { alreadyAuthenticated: true } : {}),
          }
          return sendJson(response, 200, { ok: true, value: payload })
        }

        if (path === 'logout') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          await options.cancelLogin?.()
          const result = await options.logout()
          if (!result.ok) {
            return sendJson(response, 400, { ok: false, error: result.error ?? 'Sign-out could not be completed.' })
          }
          options.catalog.invalidate()
          return sendJson(response, 200, { ok: true, value: await readStatus(options, { fresh: true }) })
        }

        if (path === 'usage') {
          if (method !== 'GET' && method !== 'POST') return sendMethodNotAllowed(response)
          if (method === 'POST' && !isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          return sendJson(response, 200, { ok: true, value: options.usage() ?? null })
        }

        if (path === 'doctor') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          if (options.runDoctor === undefined) {
            return sendJson(response, 501, { ok: false, error: 'This build has no self-check wired.' })
          }
          const report = await options.runDoctor()
          return sendJson(response, 200, { ok: true, value: report })
        }

        if (path === 'refresh') {
          if (method !== 'POST') return sendMethodNotAllowed(response)
          if (!isSameOriginMutation(request)) {
            return sendJson(response, 403, { ok: false, error: 'Cross-origin request rejected.' })
          }
          // The refresh click is the user saying "ask again": the cached catalogue,
          // the cached sign-in answer and the cached executable resolution are all
          // re-read, and this is one of the few paths allowed to download.
          options.invalidateBinary?.()
          const refreshed = await options.catalog.read({ force: true }).catch(() => undefined)
          await options.auth({ force: true }).catch(() => undefined)
          if (refreshed === undefined) {
            // A silent 200 over an empty catalogue is what made "sync models"
            // look like it did nothing: the click has to report the failure.
            return sendJson(response, 502, {
              ok: false,
              error: 'The Antigravity agent returned no model list. Run the self-check above, or check that the CLI is signed in.',
            })
          }
          return sendJson(response, 200, { ok: true, value: await readStatus(options, { fresh: true }) })
        }

        return sendJson(response, 404, { ok: false, error: 'Not found.' })
      } catch (error) {
        // A rejected handler would otherwise answer an empty body, which the card

        return sendJson(response, 500, {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
  })
}

/** Models the user chose to expose; `null` means every model. */
export function visibleModels(models: readonly AntigravityAcpModelDto[], settings: AntigravityAcpSettings): AntigravityAcpModelDto[] {
  const enabled = settings.enabledModelIds
  if (enabled === null) return [...models]
  const allowed = new Set(enabled)
  return models.filter((model) => allowed.has(model.id))
}

/**
 * Read one settings body. A field of the wrong type refuses the whole body: half-applying a patch is
 * how a card ends up showing a state the user never chose.
 */
export function readSettingsUpdate(body: Record<string, unknown>): AntigravityAcpSettingsUpdateDto | undefined {
  const update: AntigravityAcpSettingsUpdateDto = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') return undefined
    update.enabled = body.enabled
  }
  if (body.enabledModelIds !== undefined) {
    if (body.enabledModelIds === null) {
      update.enabledModelIds = null
    } else if (Array.isArray(body.enabledModelIds)) {
      const ids = body.enabledModelIds.filter((id): id is string => typeof id === 'string')
      if (ids.length !== body.enabledModelIds.length) return undefined
      update.enabledModelIds = ids
    } else {
      return undefined
    }
  }
  if (body.defaultReasoningEffort !== undefined) {
    if (body.defaultReasoningEffort === null) {
      update.defaultReasoningEffort = null
    } else if (typeof body.defaultReasoningEffort === 'string') {
      update.defaultReasoningEffort = body.defaultReasoningEffort
    } else {
      return undefined
    }
  }
  if (body.permissionPolicy !== undefined) {
    const policy = body.permissionPolicy
    if (policy !== 'reject' && policy !== 'allow') return undefined
    update.permissionPolicy = policy as AntigravityAcpPermissionPolicy
  }
  if (body.nativeToolPolicy !== undefined) {
    const policy = body.nativeToolPolicy
    if (policy !== 'allow' && policy !== 'cancel') return undefined
    update.nativeToolPolicy = policy
  }
  if (body.autoMode !== undefined) {
    if (typeof body.autoMode !== 'boolean') return undefined
    update.autoMode = body.autoMode
  }
  if (body.streamIdleTimeoutMs !== undefined) {
    if (typeof body.streamIdleTimeoutMs !== 'number' || !Number.isSafeInteger(body.streamIdleTimeoutMs)
      || body.streamIdleTimeoutMs <= 0 || body.streamIdleTimeoutMs > MAX_TIMER_DELAY_MS) return undefined
    update.streamIdleTimeoutMs = body.streamIdleTimeoutMs
  }
  if (body.binaryPath !== undefined) {
    if (body.binaryPath === null) {
      update.binaryPath = null
    } else if (typeof body.binaryPath === 'string') {
      update.binaryPath = body.binaryPath
    } else {
      return undefined
    }
  }
  return update
}

function readLoginStartRequest(body: Record<string, unknown>): AntigravityAcpLoginStartRequestDto | undefined {
  const options: AntigravityAcpLoginStartRequestDto = {}
  if (body.mode !== undefined) {
    if (body.mode !== 'auto' && body.mode !== 'terminal') return undefined
    options.mode = body.mode
  }
  if (body.relogin !== undefined) {
    if (typeof body.relogin !== 'boolean') return undefined
    options.relogin = body.relogin
  }
  return options
}

function sameSettings(left: AntigravityAcpSettings, right: AntigravityAcpSettings): boolean {
  return left.enabled === right.enabled
    && left.defaultReasoningEffort === right.defaultReasoningEffort
    && left.permissionPolicy === right.permissionPolicy
    && left.nativeToolPolicy === right.nativeToolPolicy
    && left.autoMode === right.autoMode
    && left.streamIdleTimeoutMs === right.streamIdleTimeoutMs
    && left.binaryPath === right.binaryPath
    && JSON.stringify(left.enabledModelIds) === JSON.stringify(right.enabledModelIds)
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body)
  response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(payload)
}

function sendMethodNotAllowed(response: ServerResponse): void {
  sendJson(response, 405, { ok: false, error: 'Method not allowed.' })
}
