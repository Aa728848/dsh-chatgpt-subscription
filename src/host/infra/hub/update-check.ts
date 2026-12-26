/** Update routes: is a newer plugin published, and may this Host install it? */
import { randomUUID } from 'node:crypto'
import { readFile, realpath } from 'node:fs/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Context } from '@deepseek-ai/cordis'
import type { ApiEnvelope } from '../../../shared/contracts.ts'
import {
  UPDATE_CHECK_PATH, UPDATE_APPLY_PATH, UPDATE_AUTO_PATH, UPDATE_INSTALL_SPEC, UPDATE_MANUAL_COMMAND,
  UPDATE_PACKAGE_NAME, UPDATE_REGISTRY_URL, updateAddCommand,
} from '../../../shared/update-contracts.ts'
import type {
  UpdateApplyDto, UpdateAutoPatchDto, UpdateAutoStatusDto, UpdateBlockedReason, UpdateCheckDto, UpdateFailureDto,
  UpdateInstallKind, UpdateRollback,
} from '../../../shared/update-contracts.ts'
import { isSameOriginMutation } from '../../common/same-origin.ts'
import { PluginUpdateCoordinator, UpdateOperationError } from './update-coordinator.ts'
import { fiberSignalOf, tryRunFiberTask } from '../../common/fiber-lifecycle.ts'
import { readUpdateActiveSessions } from './update-activity.ts'
import type {
  OwnManifest, UpdateBundleRow, UpdateChangeResult, UpdateOperationContext, UpdatePluginManager, UpdateRuntime,
} from './update-coordinator.ts'
import type { UpdateSettingsStore } from './update-settings.ts'
import { UpdateSettingsError } from './update-settings.ts'

export { UPDATE_CHECK_PATH, UPDATE_APPLY_PATH, UPDATE_AUTO_PATH }
export type { OwnManifest, UpdateBundleRow, UpdateChangeResult, UpdatePluginManager, UpdateRuntime }

/**
 * A bundled copy sits at `lib/index.js` and a source copy under `src/host`; two
 * hops suffice. The bound stops a misplaced module from scanning to the root.
 */
const MANIFEST_WALK_DEPTH = 6

/** Registry response deadline before the check reports failure. */
const REGISTRY_TIMEOUT_MS = 8_000

export interface UpdateRouteOptions {
  /** Proxy-aware fetch: a bare fetch would fail on deployments whose network goes through a local proxy. */
  fetchFn?: typeof fetch
  readManifest?: () => Promise<OwnManifest | null>
  manager?: () => UpdatePluginManager | null
  coordinator?: PluginUpdateCoordinator
  store?: UpdateSettingsStore
  runtime?: UpdateRuntime
  now?: () => number
  scheduler?: boolean
  startupDelayMs?: number
}

/**
 * Start from this module's URL, never a fixed relative path: bundled and source
 * layouts differ. Accept only a manifest whose `name` is this package, which also
 * stops at a shared workspace root.
 */
export async function readOwnManifest(fromFile: string = fileURLToPath(import.meta.url)): Promise<OwnManifest | null> {
  let directory = dirname(fromFile)
  for (let depth = 0; depth <= MANIFEST_WALK_DEPTH; depth += 1) {
    const manifest = await readJsonObject(join(directory, 'package.json'))
    if (manifest?.name === UPDATE_PACKAGE_NAME) {
      return { version: typeof manifest.version === 'string' ? manifest.version : null, root: directory }
    }
    const parent = dirname(directory)
    if (parent === directory) return null
    directory = parent
  }
  return null
}

async function readJsonObject(path: string): Promise<Record<string, unknown> | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(path, 'utf8'))
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null
  } catch {
    return null
  }
}

/**
 * A registry package resolves under `node_modules`; a `link:`/`file:` dependency
 * resolves elsewhere. Match whole path segments so `node_modules-backup` cannot
 * pass for the real thing.
 */
export function installKindFromPath(root: string): UpdateInstallKind {
  return root.split(/[\\/]+/).includes('node_modules') ? 'registry' : 'link'
}

/**
 * `listBundles` is authoritative: its `source` is the spec pnpm would take, so a
 * local dependency stays recognizable even under `node_modules`.
 */
async function installKindFromManager(manager: UpdatePluginManager | null): Promise<UpdateInstallKind | null> {
  if (manager === null || typeof manager.listBundles !== 'function') return null
  let rows: readonly UpdateBundleRow[]
  try {
    rows = await manager.listBundles()
  } catch {
    return 'unknown'
  }
  const row = rows.find((entry) => entry.name === UPDATE_PACKAGE_NAME)
  if (row === undefined) return 'unknown'
  if (row.update !== undefined) return row.update === 'registry' ? 'registry' : 'unknown'
  const source = row.source
  if (source === undefined || source === '') return 'unknown'
  const ownPrefix = `${UPDATE_PACKAGE_NAME}@`
  if (source.startsWith(ownPrefix)) {
    const range = source.slice(ownPrefix.length)
    if (range.startsWith('link:') || range.startsWith('file:')) return range.startsWith('link:') ? 'link' : 'file'
    if (range.startsWith('npm:')) {
      const target = range.slice(4)
      return target === UPDATE_PACKAGE_NAME || target.startsWith(ownPrefix) ? 'registry' : 'unknown'
    }
    if (/^[a-z][a-z0-9+.-]*:/i.test(range)) return 'unknown'
  }
  const protocol = /^(?:[^:@/]*@)?([a-z][a-z0-9+.-]*):/i.exec(source)?.[1]?.toLowerCase()
  if (protocol === 'link' || protocol === 'file') return protocol
  if (protocol !== undefined && protocol !== 'npm') return 'unknown'
  if (protocol === 'npm') {
    const target = source.slice(source.indexOf('npm:') + 4)
    return target === UPDATE_PACKAGE_NAME || target.startsWith(ownPrefix) ? 'registry' : 'unknown'
  }
  if (/^git@/i.test(source) || /^[^@\s/]+\/[^@\s]+$/.test(source)) return 'unknown'
  return 'registry'
}

/** Prefer the manager's answer; fall back to the resolved path. */
async function resolveInstallKind(manifest: OwnManifest | null, manager: UpdatePluginManager | null): Promise<UpdateInstallKind> {
  const reported = await installKindFromManager(manager)
  if (reported !== null) return reported
  if (manager !== null) return 'unknown'
  if (manifest === null) return 'unknown'
  // Resolve symlinks first: a `link:` directory can itself be a symlink.");
  const resolved = await realpath(manifest.root).catch(() => manifest.root)
  return installKindFromPath(resolved)
}

interface ParsedVersion {
  parts: [number, number, number]
  prerelease: string | null
}

const VERSION_PATTERN = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/

function parseVersion(value: string): ParsedVersion | null {
  const match = VERSION_PATTERN.exec(value.trim())
  if (match === null) return null
  return {
    parts: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ?? null,
  }
}

/**
 * Numeric triple plus prerelease; a prerelease sorts below its release, build
 * metadata is ignored, and identifiers compare numerically or by ASCII. Returns
 * null when either side cannot be ordered.
 */
export function compareVersions(left: string, right: string): number | null {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === null || b === null) return null
  for (let index = 0; index < 3; index += 1) {
    const difference = (a.parts[index] as number) - (b.parts[index] as number)
    if (difference !== 0) return difference
  }
  if (a.prerelease === b.prerelease) return 0
  // No prerelease means the release, which outranks prereleases of the same numbers.
  if (a.prerelease === null) return 1
  if (b.prerelease === null) return -1
  const left_ids = a.prerelease.split('.')
  const right_ids = b.prerelease.split('.')
  for (let index = 0; index < Math.max(left_ids.length, right_ids.length); index += 1) {
    const one = left_ids[index]
    const other = right_ids[index]
    // A shorter identifier list sorts first when every shared identifier matches.
    if (one === undefined) return -1
    if (other === undefined) return 1
    if (one === other) continue
    const oneNumeric = /^\d+$/.test(one)
    const otherNumeric = /^\d+$/.test(other)
    if (oneNumeric && otherNumeric) return Number(one) - Number(other)
    if (oneNumeric) return -1
    if (otherNumeric) return 1
    return one < other ? -1 : 1
  }
  return 0
}

/**
 * Every failure becomes null and `registry-unreachable` on the wire; a 500 would
 * wrongly read as "this plugin is broken" on an offline machine.
 */
async function readLatestPublishedVersion(fetchFn: typeof fetch): Promise<string | null> {
  try {
    const response = await fetchFn(UPDATE_REGISTRY_URL, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(REGISTRY_TIMEOUT_MS),
    })
    if (!response.ok) return null
    const body: unknown = await response.json()
    const version = (body as { version?: unknown } | null)?.version
    return typeof version === 'string' && version !== '' ? version : null
  } catch {
    return null
  }
}

function resolveManager(ctx: Context, options: UpdateRouteOptions): UpdatePluginManager | null {
  if (options.manager !== undefined) return options.manager()
  const lookup = (ctx as { get?: (name: string) => unknown }).get
  if (typeof lookup !== 'function') return null
  return (lookup.call(ctx, 'pluginManager') as UpdatePluginManager | undefined) ?? null
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(JSON.stringify(body))
}

function sendMethodNotAllowed(response: ServerResponse, allow: string): void {
  response.writeHead(405, { allow, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  response.end(JSON.stringify({ ok: false, error: { code: 'bad-request', message: 'Method not allowed.' } }))
}

function sendFailure(
  response: ServerResponse,
  status: number,
  code: UpdateFailureDto['error']['code'],
  message: string,
  extra: Pick<UpdateFailureDto['error'], 'rollback' | 'restoredVersion'> = {},
): void {
  sendJson(response, status, { ok: false, error: { code, message, ...extra } } satisfies UpdateFailureDto)
}

/** Shared wording so a refusal reads the same from either route. */
function developmentInstallMessage(): string {
  return `This copy is installed from a local path, so replacing it would overwrite the working tree it was linked from. Run ${UPDATE_MANUAL_COMMAND} to install the published package instead.`
}

/** The blocking reason, or undefined when the offer stands. */
function blockedReasonFor(
  latest: string | null,
  installKind: UpdateInstallKind,
  hasManager: boolean,
): UpdateBlockedReason | undefined {
  // A failed check comes first: with no published version there is nothing to install.
  if (latest === null) return 'registry-unreachable'
  if (installKind === 'link' || installKind === 'file') return 'development-install'
  if (installKind === 'unknown') return 'unsupported-install'
  if (!hasManager) return 'plugin-manager-missing'
  return undefined
}

const INSTALL_FAILURE_HINTS: Readonly<Record<string, string>> = {
  'already-installed': 'This Host applies plugin changes itself and will not install over a package it already has; remove the plugin, then install it again from Settings › Plugins.',
  'not-bundle': 'The published package declares no bundle patch, so this Host would not load it.',
  'incompatible-version': 'The published package rejects the running DSH version.',
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Manager refusals normally arrive as results but may throw with the code as a
 * property; reading it keeps `already-installed` recognizable either way.
 */
function thrownCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/**
 * Do not consult `waitForInstall`: this runs in-process and settles with the result;
 * the manager has already dropped its entry, so a wait would answer null.
 */
async function installSpec(manager: UpdatePluginManager, spec: string): Promise<UpdateChangeResult> {
  try {
    // The request id groups this click's install progress and log chunks.
    return await manager.installBundle(spec, { enabled: true, requestId: randomUUID() })
  } catch (error) {
    // A rejection means the call could not run (profile lock, disposed manager);
    // report it as an outcome, not a 500.
    return { application: 'failed', error: { code: thrownCode(error) ?? 'operation-error', diagnostic: messageOf(error) } }
  }
}

/** `remove-unavailable` on an old Host; `operation-error` when the call throws. */
async function removeInstalledCopy(manager: UpdatePluginManager): Promise<UpdateChangeResult> {
  if (typeof manager.removeBundle !== 'function') {
    return { application: 'failed', error: { code: 'remove-unavailable', diagnostic: 'This Host exposes no removeBundle.' } }
  }
  try {
    return await manager.removeBundle(UPDATE_PACKAGE_NAME)
  } catch (error) {
    return { application: 'failed', error: { code: thrownCode(error) ?? 'operation-error', diagnostic: messageOf(error) } }
  }
}

function settled(result: UpdateChangeResult): boolean {
  return result.application === 'applied' || result.application === 'restart-required'
}

function appliedOutcome(result: UpdateChangeResult, removedFirst: boolean): ApplyOutcome {
  return {
    ok: true,
    installed: result.version ?? 'unknown',
    // An HMR profile reloads the replaced bundle live and answers `applied`; anything
    // else leaves loaded modules on the old version.
    restartRequired: result.application !== 'applied',
    removedFirst,
  }
}

type ApplyOutcome =
  | { ok: true; installed: string; restartRequired: boolean; removedFirst: boolean }
  | {
    ok: false
    code: UpdateFailureDto['error']['code']
    message: string
    rollback?: UpdateRollback
    restoredVersion?: string
  }

/**
 * Nothing is installed after this: with the old copy gone or unreadable, the only
 * honest outcome is a refusal naming the way out.
 */
function removalFailureMessage(result: UpdateChangeResult, currentVersion: string | null): Omit<Extract<ApplyOutcome, { ok: false }>, 'ok'> {
  const code = result.error?.code
  if (code === 'stop-profile') {
    return {
      code: 'stop-profile',
      message: `This Host will not remove a plugin its running profile has loaded, so the profile has to be stopped before it can be updated: stop the Host, run ${UPDATE_MANUAL_COMMAND}, then start it again. Settings › Plugins performs the same removal.`,
    }
  }
  if (result.changed === true) {
    const recovery = currentVersion === null ? UPDATE_MANUAL_COMMAND : updateAddCommand(`${UPDATE_PACKAGE_NAME}@${currentVersion}`)
    return {
      code: 'install-failed',
      rollback: 'failed',
      message: `Removing the installed copy changed the profile but did not complete cleanly. Inspect Plugins and restore the previous version manually with ${recovery}.`,
    }
  }
  if (code === 'remove-unavailable') {
    return {
      code: 'install-failed',
      message: `This Host refuses to install over a package it already has and offers no way to remove one, so the update cannot run here. Run ${UPDATE_MANUAL_COMMAND} by hand.`,
    }
  }
  if (settled(result) && result.changed === false) {
    return {
      code: 'install-failed',
      message: `The Host reported the removal without changing the profile, so the installed copy is still there and nothing was installed. Run ${UPDATE_MANUAL_COMMAND} by hand.`,
    }
  }
  const detail = result.error?.diagnostic ?? result.packageResult?.output?.trim()
  const reason = [ 'Removing the installed copy failed, so the new version was not installed.', detail ]
    .filter((part): part is string => part !== undefined && part !== '')
    .join(' ')
  return { code: 'install-failed', message: `${reason} Run ${UPDATE_MANUAL_COMMAND} by hand.` }
}

/**
 * The removal already happened, so nothing else can restore a working copy. The
 * version comes from this process's manifest, never the request; an unreadable
 * version skips rollback rather than guessing. Report the outcome either way.
 */
async function rollBackAfterFailedUpdate(
  manager: UpdatePluginManager,
  currentVersion: string | null,
  failed: UpdateChangeResult,
): Promise<ApplyOutcome> {
  const reason = installFailureMessage(failed)
  if (currentVersion === null) {
    return {
      ok: false,
      code: 'install-failed',
      rollback: 'skipped',
      message: `${reason} The installed copy had already been removed and this process could not read its own version, so it was not put back. Run ${UPDATE_MANUAL_COMMAND} to install the plugin again.`,
    }
  }
  const spec = `${UPDATE_PACKAGE_NAME}@${currentVersion}`
  const restored = await installSpec(manager, spec)
  if (settled(restored)) {
    const version = restored.version ?? currentVersion
    return {
      ok: false,
      code: 'install-failed',
      rollback: 'restored',
      restoredVersion: version,
      message: `${reason} ${version} was installed again, so the plugin keeps running as it did before.`,
    }
  }
  return {
    ok: false,
    code: 'install-failed',
    rollback: 'failed',
    message: `${reason} Putting ${currentVersion} back failed as well (${installFailureMessage(restored)}), so the plugin is most likely no longer installed. Reinstall it by hand with ${updateAddCommand(spec)} and restart the Host.`,
  }
}

/**
 * Run direct installation first so a Host that accepts it never loses its working
 * copy. Only an existing-installation refusal falls through to remove-then-install,
 * which is the one path that can report a rollback.
 */
async function applyPublishedUpdate(manager: UpdatePluginManager, currentVersion: string | null): Promise<ApplyOutcome> {
  const direct = await installSpec(manager, UPDATE_INSTALL_SPEC)
  if (settled(direct)) return appliedOutcome(direct, false)
  if (direct.error?.code !== 'already-installed') {
    // The existing copy is unrelated to this failure; removing it would turn a failed
    // update into an uninstalled plugin.
    return { ok: false, code: 'install-failed', message: installFailureMessage(direct) }
  }
  const removed = await removeInstalledCopy(manager)
  if (!settled(removed) || removed.changed === false) {
    return { ok: false, ...removalFailureMessage(removed, currentVersion) }
  }
  const replaced = await installSpec(manager, UPDATE_INSTALL_SPEC)
  if (settled(replaced)) return appliedOutcome(replaced, true)
  return await rollBackAfterFailedUpdate(manager, currentVersion, replaced)
}

/**
 * Carry pnpm's diagnostic through: replacing it with "failed" leaves the user
 * nothing to act on.
 */
function installFailureMessage(result: UpdateChangeResult): string {
  const code = result.error?.code
  const hint = code === undefined ? undefined : INSTALL_FAILURE_HINTS[code]
  const detail = result.error?.diagnostic ?? result.packageResult?.output?.trim()
  const parts = [hint, detail].filter((part): part is string => part !== undefined && part !== '')
  return parts.length === 0 ? 'The installation did not complete.' : parts.join(' ')
}

async function readAutoPatch(request: IncomingMessage): Promise<UpdateAutoPatchDto> {
  const contentType = request.headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/json') {
    throw new UpdateSettingsError('invalid-settings', 'Automatic update settings require an application/json body.')
  }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string)
    size += buffer.length
    if (size > 4096) throw new UpdateSettingsError('invalid-settings', 'Automatic update settings exceed the 4 KiB limit.')
    chunks.push(buffer)
  }
  let body: unknown
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new UpdateSettingsError('invalid-settings', 'Automatic update settings contain malformed JSON.')
  }
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    throw new UpdateSettingsError('invalid-settings', 'Automatic update settings must be a JSON object.')
  }
  const keys = Object.keys(body)
  if (keys.some((key) => key !== 'enabled' && key !== 'registry')) {
    throw new UpdateSettingsError('invalid-settings', 'Only enabled and registry can be changed.')
  }
  const input = body as { enabled?: unknown; registry?: unknown }
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') {
    throw new UpdateSettingsError('invalid-settings', 'enabled must be a boolean.')
  }
  if (input.registry !== undefined && input.registry !== null && typeof input.registry !== 'string') {
    throw new UpdateSettingsError('invalid-settings', 'registry must be a string or null.')
  }
  return input as UpdateAutoPatchDto
}

/** Register manual and automatic update routes over one process-wide transaction queue. */
export function registerUpdateRoutes(ctx: Context, options: UpdateRouteOptions = {}): () => void {
  const fetchFn = options.fetchFn ?? fetch
  const readManifest = options.readManifest ?? (() => readOwnManifest())

  const legacyCheck = async (context: UpdateOperationContext): Promise<UpdateCheckDto> => {
    const checkedAt = options.now?.() ?? Date.now()
    const current = context.manifest?.version ?? null
    const latest = await readLatestPublishedVersion(fetchFn)
    const comparison = current === null || latest === null ? null : compareVersions(latest, current)
    const updateAvailable = comparison !== null && comparison > 0
    const reason = blockedReasonFor(latest, context.installKind, context.manager !== null)
    return {
      current,
      latest,
      updateAvailable,
      installKind: context.installKind,
      canApply: updateAvailable && reason === undefined && context.installKind === 'registry',
      ...(reason === undefined ? {} : { reason }),
      command: UPDATE_MANUAL_COMMAND,
      checkedAt,
    }
  }

  const legacyApply = async (context: UpdateOperationContext) => {
    if (context.manager === null) {
      return { ok: false as const, code: 'plugin-manager-missing' as const, message: `This Host exposes no plugin manager. Run ${UPDATE_MANUAL_COMMAND} instead.` }
    }
    return applyPublishedUpdate(context.manager, context.manifest?.version ?? null)
  }

  const coordinator = options.coordinator ?? new PluginUpdateCoordinator({
    readManifest,
    manager: () => resolveManager(ctx, options),
    resolveInstallKind,
    legacyCheck,
    legacyApply,
    readActiveSessions: () => readUpdateActiveSessions(ctx),
    fetchFn,
    ...(options.store === undefined ? {} : { store: options.store }),
    ...(options.runtime === undefined ? {} : { runtime: options.runtime }),
    ...(options.now === undefined ? {} : { now: options.now }),
    scheduler: options.scheduler ?? false,
    signal: fiberSignalOf(ctx),
    runTask: work => tryRunFiberTask(ctx, work),
    ...(options.startupDelayMs === undefined ? {} : { startupDelayMs: options.startupDelayMs }),
  })

  const checkHandler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== 'GET') {
      sendMethodNotAllowed(response, 'GET')
      return
    }
    try {
      const value = await coordinator.check()
      sendJson(response, 200, { ok: true, value } satisfies ApiEnvelope<UpdateCheckDto>)
    } catch (error) {
      sendFailure(response, 502, 'install-failed', error instanceof Error ? error.message : String(error))
    }
  }

  const applyHandler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method !== 'POST') {
      sendMethodNotAllowed(response, 'POST')
      return
    }
    // Installing into this profile is a consequential mutation, so it needs the same
    // origin proof as every other mutation.
    if (!isSameOriginMutation(request)) {
      sendFailure(response, 403, 'csrf-rejected', 'Cross-origin request rejected.')
      return
    }
    try {
      const value = await coordinator.apply()
      sendJson(response, 200, { ok: true, value } satisfies ApiEnvelope<UpdateApplyDto>)
    } catch (error) {
      if (error instanceof UpdateOperationError) {
        sendFailure(response, error.code === 'stop-profile' || error.code === 'development-install' || error.code === 'plugin-manager-missing' || error.code === 'unsupported-install' ? 409 : 502, error.code, error.message, {
          ...(error.rollback === undefined ? {} : { rollback: error.rollback }),
          ...(error.restoredVersion === undefined ? {} : { restoredVersion: error.restoredVersion }),
        })
        return
      }
      sendFailure(response, 502, 'install-failed', error instanceof Error ? error.message : String(error))
    }
  }

  const autoHandler = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    if (request.method === 'GET') {
      try {
        const value = await coordinator.status()
        sendJson(response, 200, { ok: true, value } satisfies ApiEnvelope<UpdateAutoStatusDto>)
      } catch (error) {
        sendFailure(response, 500, 'install-failed', error instanceof Error ? error.message : String(error))
      }
      return
    }
    if (request.method !== 'POST') {
      sendMethodNotAllowed(response, 'GET, POST')
      return
    }
    if (!isSameOriginMutation(request)) {
      sendFailure(response, 403, 'csrf-rejected', 'Cross-origin request rejected.')
      return
    }
    try {
      const patch = await readAutoPatch(request)
      const value = await coordinator.updateSettings(patch)
      sendJson(response, 200, { ok: true, value } satisfies ApiEnvelope<UpdateAutoStatusDto>)
    } catch (error) {
      if (error instanceof UpdateSettingsError) {
        sendFailure(response, error.code === 'invalid-settings' ? 400 : 409, error.code, error.message)
        return
      }
      sendFailure(response, 500, 'install-failed', error instanceof Error ? error.message : String(error))
    }
  }

  const disposers = [
    ctx.webServer.register({ kind: 'exact', path: UPDATE_CHECK_PATH, handler: checkHandler }),
    ctx.webServer.register({ kind: 'exact', path: UPDATE_APPLY_PATH, handler: applyHandler }),
    ctx.webServer.register({ kind: 'exact', path: UPDATE_AUTO_PATH, handler: autoHandler }),
  ]
  return () => {
    for (const dispose of disposers) dispose()
    void coordinator.dispose()
  }
}
