
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import z from '@deepseek-ai/schemastery'
import { dshHomeDir } from '../../common/home.ts'
import {
  CREDENTIAL_ROTATION_WAIT_MS,
  MINIMAX_CODE_BUILD_ENV,
  MINIMAX_CODE_CLIENT_ID,
  PRE_EXPIRY_REFRESH_MS,
  REFRESH_MARGIN_MS,
} from './types.ts'
import { hasRegister, resolveSettingsNamespace, type SettingsScope } from '../../common/settings-compat.ts'
import { mergeContextWindowOverrides, type ContextWindowOverridePatch } from '../../common/context-window-overrides.ts'
import { MINIMAX_CODE_REASONING_EFFORTS } from '../../../shared/minimax-code-contracts.ts'
import type { MinimaxCodeReasoningEffort, MinimaxCodeRegion } from '../../../shared/minimax-code-contracts.ts'
import { minimaxCodeModelIds } from './model-catalog.ts'

/** Where the credential and the token came from. */
export type MinimaxCodeCredentialSource = 'minimax-native' | 'file'

/**
 * One credential; field names follow `auth.json` exactly so a round trip preserves them.
 */
export interface MinimaxCodeCredentials {
  /** Bearer access token for the agent API. Host-only; never sent to a browser. */
  accessToken: string
  /** Rotating refresh token. Host-only. */
  refreshToken: string
  /** Always "Bearer" in the measured file; kept verbatim. */
  tokenType: string
  /** Public client the record belongs to. */
  clientId: string
  /** Scopes the token was issued for. */
  scopes: string[]
  /** Audience the token was issued for. */
  audience: string
  /** Unix milliseconds the access token stops being valid. */
  expiresAtMs: number
  /** Rotations the credential has been through; incremented on every refresh. */
  generation: number
  /** Identity of the sign-in that produced the credential. */
  loginEpoch: string
  /** Build environment segment of the path the credential lives under. */
  buildEnv: string
  /** Region the credential was issued in. */
  region: MinimaxCodeRegion
  /** Record key inside `auth.json`, preserved verbatim so a write lands in place. */
  recordKey: string | null
  /** Whether this credential is the desktop app's file or the plugin's own. */
  source: MinimaxCodeCredentialSource
  /** Unix milliseconds this plugin read or wrote the credential. */
  seenAt?: number
}

/** The MiniMax home directory: the desktop app's data root. */
export function minimaxHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = (env.MINIMAX_HOME || '').trim()
  if (override !== '') return override
  return path.join(os.homedir(), '.minimax')
}

/** Directory holding one region's auth files. */
export function authDirFor(region: MinimaxCodeRegion, buildEnv: string = MINIMAX_CODE_BUILD_ENV): string {
  return path.join(minimaxHomeDir(), 'auth', buildEnv, region, MINIMAX_CODE_CLIENT_ID)
}

/** Path of the desktop app's credential file for one region. */
export function authJsonPath(region: MinimaxCodeRegion, buildEnv: string = MINIMAX_CODE_BUILD_ENV): string {
  return path.join(authDirFor(region, buildEnv), 'auth.json')
}

/** Path of the desktop app's non-secret state file for one region. */
export function authStateJsonPath(region: MinimaxCodeRegion, buildEnv: string = MINIMAX_CODE_BUILD_ENV): string {
  return path.join(authDirFor(region, buildEnv), 'auth-state.json')
}

/** Path of the plugin's own credential file, used when no native file exists. */
export function pluginCredentialPath(): string {
  return path.join(dshHomeDir(), 'storages', 'minimax-code-credentials.json')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((entry): entry is string => typeof entry === 'string')
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/**
 * Reject a credential missing a token or expiry instead of inventing one;
 * the refresh path depends on expiry being real.
 */
export function parseMinimaxCodeCredentials(
  value: unknown,
  fallback: {
    region: MinimaxCodeRegion
    buildEnv?: string
    recordKey?: string | null
    source?: MinimaxCodeCredentialSource
  },
): MinimaxCodeCredentials {
  if (!isRecord(value)) throw new Error('MiniMax Code credential payload is invalid')
  const accessToken = asString(value.accessToken)
  if (accessToken === undefined) throw new Error('MiniMax Code credential is missing its access token')
  const refreshToken = asString(value.refreshToken)
  if (refreshToken === undefined) throw new Error('MiniMax Code credential is missing its refresh token')
  const expiresAtMs = asFiniteNumber(value.expiresAtMs)
  if (expiresAtMs === undefined) throw new Error('MiniMax Code credential expiry is invalid')
  return {
    accessToken,
    refreshToken,
    tokenType: asString(value.tokenType) ?? 'Bearer',
    clientId: asString(value.clientId) ?? MINIMAX_CODE_CLIENT_ID,
    scopes: asStringArray(value.scopes),
    audience: asString(value.audience) ?? '',
    expiresAtMs,
    generation: asFiniteNumber(value.generation) ?? 0,
    loginEpoch: asString(value.loginEpoch) ?? '',
    buildEnv: fallback.buildEnv ?? MINIMAX_CODE_BUILD_ENV,
    // The stored region wins over the caller default, because it decides every host this account uses.
    region: isRegion(value.region) ? value.region : fallback.region,
    recordKey: fallback.recordKey ?? null,
    source: fallback.source ?? 'file',
  }
}

/** Whether one value is a region this line understands. */
function isRegion(value: unknown): value is MinimaxCodeRegion {
  return value === 'cn' || value === 'global'
}

/** Whether a credential is valid for long enough to use as-is. */
export function credentialIsFresh(
  credentials: MinimaxCodeCredentials,
  now: number = Date.now(),
): boolean {
  return credentials.expiresAtMs - now > REFRESH_MARGIN_MS
}

/**
 * Renew shortly before expiry, not inside the last minute: the late window races concurrent callers
 * and can already be refused. The desktop app remains the first authority for its own file.
 */
export function credentialNeedsRefresh(
  credentials: MinimaxCodeCredentials,
  now: number = Date.now(),
): boolean {
  return credentials.expiresAtMs - now <= PRE_EXPIRY_REFRESH_MS
}

/**
 * Write through a same-directory temporary file and rename, so the old credential survives a failed write.
 */
async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  const temporary = filePath + '.dsh-tmp-' + process.pid + '-' + Date.now()
  try {
    await fs.writeFile(temporary, contents, { encoding: 'utf8', mode: 0o600 })
    // Keep no sidecar copy: the destination may belong to MiniMax Code, and atomic rename already preserves the old file.
    await fs.rename(temporary, filePath)
  } catch (error) {
    await fs.rm(temporary, { force: true }).catch(() => undefined)
    throw new Error(
      'MiniMax Code credential write failed; the previous file was left untouched ('
      + (error instanceof Error ? error.message : String(error)) + ')',
    )
  }
}

// Reads, writes and refreshes of one file share an ordering, so a refresh that
// lands while a status read is in flight cannot interleave a stale value back in.
const fileOperations = new Map<string, Promise<void>>()

function serialize<T>(key: string, operation: () => Promise<T>): Promise<T> {
  const resolved = path.resolve(key)
  const result = (fileOperations.get(resolved) || Promise.resolve()).then(operation)
  const settled = result.then(() => undefined, () => undefined)
  fileOperations.set(resolved, settled)
  void settled.then(() => {
    if (fileOperations.get(resolved) === settled) fileOperations.delete(resolved)
  })
  return result
}


/**
 * In-process rotation registry keyed by credential identity, not file path, so stores sharing a file cannot race.
 * Desktop-app rotations are observed by re-reading the file; this registry never touches the app lock.
 */
interface RotationRecord {
  /** Refresh token being spent. A credential carrying a different one wins. */
  token: string
  /** Expiry the rotation seeks to beat; a materially later one ends the wait. */
  expiresAtMs: number
  /** The in-process rotation, when THIS process started one. */
  promise: Promise<MinimaxCodeCredentials> | null
}

const rotations = new Map<string, RotationRecord>()

/**
 * Short-lived read cache avoids repeated DPAPI reads; writes land before callers see the credential,
 * and the 1.5 s window keeps a desktop-app rotation from staying hidden.
 */
const RECENT_READ_WINDOW_MS = 1_500
let recentRead: { at: number; path: string; credentials: MinimaxCodeCredentials | null } | null = null

function rememberCredentialRead(filePath: string, credentials: MinimaxCodeCredentials | null): void {
  recentRead = { at: Date.now(), path: path.resolve(filePath), credentials }
}

/**
 * Cached read for this exact file path, or null when the snapshot belongs to another store.
 */
function recentCredentialRead(filePath: string): MinimaxCodeCredentials | null {
  if (recentRead === null) return null
  if (recentRead.path !== path.resolve(filePath) || Date.now() - recentRead.at > RECENT_READ_WINDOW_MS) {
    recentRead = null
    return null
  }
  return recentRead.credentials
}

/** Test seam: forget the snapshot, so one case cannot observe another's read. */
export function resetMinimaxCodeCredentialReads(): void {
  recentRead = null
  rotations.clear()
}

/**
 * Rotation identity: native record slot or sign-in identity, plus region.
 */
function rotationKey(credentials: MinimaxCodeCredentials): string {
  if (credentials.recordKey !== null && credentials.recordKey !== '') {
    return 'native:' + credentials.region + ':' + credentials.recordKey
  }
  if (credentials.loginEpoch !== '') return 'signin:' + credentials.region + ':' + credentials.loginEpoch
  return 'token:' + credentials.refreshToken
}

/**
 * Whether two credentials are generations of one session, so a mirrored token from another account is never adopted.
 */
export function minimaxCodeSameCredentialSession(
  a: MinimaxCodeCredentials | null,
  b: MinimaxCodeCredentials | null,
): boolean {
  if (a === null || b === null) return false
  if (a.source !== b.source || a.region !== b.region) return false
  if (a.recordKey !== b.recordKey) return false
  if (a.recordKey === null || a.recordKey === '') return a.loginEpoch === b.loginEpoch
  return true
}

/**
 * Whether the candidate is a later generation or expiry of the baseline, preventing a stale copy from rolling it back.
 */
export function minimaxCodeCredentialAdvancedPast(
  candidate: MinimaxCodeCredentials | null,
  baseline: MinimaxCodeCredentials,
): boolean {
  if (candidate === null) return false
  if (candidate.refreshToken !== baseline.refreshToken) {
    return candidate.generation > baseline.generation || candidate.expiresAtMs > baseline.expiresAtMs
  }
  // With the same refresh token, only a materially later expiry counts as progress.
  return candidate.expiresAtMs > baseline.expiresAtMs + SAME_TOKEN_ADVANCE_TOLERANCE_MS
}

/**
 * How much later an expiry must be, with an unchanged refresh token, to count as a
 * renewal rather than the same credential read twice.
 */
const SAME_TOKEN_ADVANCE_TOLERANCE_MS = 60_000

/** Sleep, honouring an abort signal. */
function rotationSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve()
      return
    }
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    // The listener is removed on every path: a rotation can poll for the whole wait
    // window, and a listener per poll on one long-lived signal would accumulate.
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Rotate one credential, or adopt the rotation another holder already performed.
 */
export async function rotateMinimaxCodeCredential(
  store: MinimaxCodeCredentialStore,
  credentials: MinimaxCodeCredentials,
  perform: () => Promise<MinimaxCodeCredentials>,
  options: { signal?: AbortSignal } = {},
): Promise<{ credentials: MinimaxCodeCredentials; adopted: boolean }> {
  const key = rotationKey(credentials)
  const seen = credentials.refreshToken
  const deadline = Date.now() + CREDENTIAL_ROTATION_WAIT_MS

  // Another holder of this very token is rotating it right now. Join or wait:
  // spending it again is what turns a successful refresh into a false expiration.
  while (true) {
    const active = rotations.get(key)
    if (active === undefined) break
    if (active.promise !== null) {
      if (active.token === seen) {
        // This process is rotating the very token this caller was about to spend:
        // join it rather than racing it.
        return { credentials: await active.promise, adopted: true }
      }
      // A rotation of a LATER credential of this same session is running, so the
      // token in hand is already spent. Waiting for that rotation and adopting its
      // result is the only correct move.
      await active.promise.catch(() => undefined)
      break
    }
    // The desktop app rotates independently; re-read its file instead of spending the same token.
    const current = await store.readFresh().catch(() => null)
    if (minimaxCodeSameCredentialSession(current, credentials)
      && minimaxCodeCredentialAdvancedPast(current, credentials)) {
      return { credentials: current as MinimaxCodeCredentials, adopted: true }
    }
    if (Date.now() >= deadline) break
    await rotationSleep(200, options.signal)
  }

  // Without a registry entry, adopt a newer credential only when it belongs to the same session.
  const latest = await store.readFresh().catch(() => null)
  if (minimaxCodeSameCredentialSession(latest, credentials)
    && minimaxCodeCredentialAdvancedPast(latest, credentials)) {
    return { credentials: latest as MinimaxCodeCredentials, adopted: true }
  }

  const record: RotationRecord = {
    token: seen,
    expiresAtMs: credentials.expiresAtMs,
    promise: null,
  }
  const pending = (async (): Promise<MinimaxCodeCredentials> => {
    // Claim the registry slot before the network call so another caller cannot spend the same refresh token.
    rotations.set(key, record)
    try {
      const next = await perform()
      // Before trusting a final verdict, re-read storage: the desktop app may already have rotated the token.
      const settled = await store.readFresh().catch(() => null)
      if (minimaxCodeSameCredentialSession(settled, credentials)
        && minimaxCodeCredentialAdvancedPast(settled, credentials)) {
        return settled as MinimaxCodeCredentials
      }
      // Repair missing provenance from the credential that started the rotation, so the write has a target.
      const rotated: MinimaxCodeCredentials =
        next.source === credentials.source && next.recordKey === credentials.recordKey
          ? next
          : { ...next, source: credentials.source, recordKey: credentials.recordKey, buildEnv: credentials.buildEnv }
      await store.write(rotated)
      // Keep the slot until the write is durable; a newer on-disk credential is the winner the caller must use.
      const verified = await store.readFresh().catch(() => null)
      if (minimaxCodeSameCredentialSession(verified, rotated)
        && minimaxCodeCredentialAdvancedPast(verified, rotated)) {
        return verified as MinimaxCodeCredentials
      }
      return rotated
    } catch (error) {
      // The rotation failed. If storage has moved on from the credential this call
      // presented, the failure was about a spent token rather than about the
      // account, and the cure is the credential that is already there.
      if (error instanceof Error && error.name === 'MinimaxCodeUnauthorizedError') {
        const settled = await store.readFresh().catch(() => null)
        if (minimaxCodeSameCredentialSession(settled, credentials)
          && minimaxCodeCredentialAdvancedPast(settled, credentials)) {
          return settled as MinimaxCodeCredentials
        }
      }
      throw error
    } finally {
      // The slot is released only after the write landed, so a caller arriving in
      // between observes the rotation rather than a token that is already spent.
      if (rotations.get(key) === record) rotations.delete(key)
    }
  })()
  // A rotation that fails must not surface as an unhandled rejection merely
  // because a waiting caller attached its handler a tick later.
  void pending.catch(() => undefined)
  record.promise = pending
  rotations.set(key, record)
  return { credentials: await pending, adopted: false }
}

/** Test seam: forget every rotation, so one test cannot leak into the next. */
export function resetMinimaxCodeRotations(): void {
  rotations.clear()
}

/** The desktop app's auth document, kept whole so a write preserves its shape. */
interface NativeAuthDocument {
  root: Record<string, unknown>
  records: Record<string, unknown>
  recordKey: string
  record: Record<string, unknown>
}

/**
 * Find the native record by clientId, not by recomputing the app path hash, so writes land where the app reads.
 */
async function readNativeDocument(region: MinimaxCodeRegion): Promise<NativeAuthDocument | null> {
  const filePath = authJsonPath(region)
  let raw: string
  try {
    raw = await fs.readFile(filePath, 'utf8')
  } catch {
    return null
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw) as unknown
  } catch {
    return null
  }
  if (!isRecord(parsed) || !isRecord(parsed.records)) return null
  const records = parsed.records as Record<string, unknown>
  for (const [recordKey, entry] of Object.entries(records)) {
    if (!isRecord(entry)) continue
    if (asString(entry.clientId) !== MINIMAX_CODE_CLIENT_ID) continue
    if (asString(entry.accessToken) === undefined) continue
    return { root: parsed, records, recordKey, record: entry }
  }
  return null
}

/**
 * Update the app non-secret auth state after a rotation, touching only fields this plugin knows.
 */
async function syncAuthState(
  region: MinimaxCodeRegion,
  options: { generation: number; expiresAtMs: number },
): Promise<void> {
  const filePath = authStateJsonPath(region)
  let parsed: unknown
  try {
    parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown
  } catch {
    // No state file (or an unreadable one) is not an error: the credential is
    // what authenticates, and the app recreates its own state on next start.
    return
  }
  if (!isRecord(parsed)) return
  const next: Record<string, unknown> = {
    ...parsed,
    generation: options.generation,
    expiresAtMs: options.expiresAtMs,
  }
  await writeFileAtomic(filePath, JSON.stringify(next, null, 2) + '\n').catch(() => undefined)
}

/**
 * Credential store preferring the desktop app file and falling back to the plugin file; writes return to the source.
 */
export class MinimaxCodeCredentialStore {
  // Explicit fields because Node type-stripping rejects constructor parameter properties.
  private readonly region: MinimaxCodeRegion

  constructor(region: MinimaxCodeRegion = 'cn') {
    this.region = region
  }

  /** Path of the file the next read or write targets. */
  path(): string {
    return authJsonPath(this.region)
  }

  private async readNative(): Promise<MinimaxCodeCredentials | null> {
    // Probe both regions, configured one first: a sign-in in the other property must stay visible.
    const order: MinimaxCodeRegion[] = this.region === 'cn' ? ['cn', 'global'] : ['global', 'cn']
    for (const region of order) {
      const document = await readNativeDocument(region)
      if (document === null) continue
      try {
        // The region the record was found under is carried on the returned
        // credential, which is what every later host and write-back is keyed on;
        // no separate field is needed to remember it.
        return parseMinimaxCodeCredentials(document.record, {
          region,
          buildEnv: asString(document.record.buildEnv) ?? MINIMAX_CODE_BUILD_ENV,
          recordKey: document.recordKey,
          source: 'minimax-native',
        })
      } catch {
        // A present-but-unusable native record falls through to the next region
        // and then to the plugin store rather than being reported as "signed in".
      }
    }
    return null
  }

  private async readPluginFile(): Promise<MinimaxCodeCredentials | null> {
    let raw: string
    try {
      raw = await fs.readFile(pluginCredentialPath(), 'utf8')
    } catch {
      return null
    }
    try {
      return parseMinimaxCodeCredentials(JSON.parse(raw) as unknown, {
        region: this.region,
        source: 'file',
      })
    } catch {
      return null
    }
  }

  async read(): Promise<MinimaxCodeCredentials | null> {
    // Drain queued writes before answering from the snapshot, so a mirror write cannot be read back stale.
    await this.drain()
    // The in-process snapshot is then safe: a read that ran inside this turn is
    // more current than the file, because the rotation is written back before its
    // caller is handed the credential.
    const recent = recentCredentialRead(this.path())
    if (recent !== null) return recent
    return serialize(this.path(), async () => (await this.readNative()) ?? (await this.readPluginFile()))
  }

  /** Resolve once every operation already queued for this store's file settled. */
  private drain(): Promise<void> {
    return fileOperations.get(path.resolve(this.path())) ?? Promise.resolve()
  }

  /**
   * Read storage without the snapshot, for rotation checks and observing the desktop app write.
   */
  readFresh(): Promise<MinimaxCodeCredentials | null> {
    return serialize(this.path(), async () => {
      const stored = (await this.readNative()) ?? (await this.readPluginFile())
      rememberCredentialRead(this.path(), stored)
      return stored
    })
  }

  /**
   * Read credential and provenance once so a status poll does not parse the native document three times.
   */
  readWithProvenance(): Promise<{
    credentials: MinimaxCodeCredentials | null
    source: MinimaxCodeCredentialSource
    path: string
  }> {
    return serialize(this.path(), async () => {
      const native = await this.readNative()
      if (native !== null) {
        return { credentials: native, source: 'minimax-native' as const, path: authJsonPath(native.region) }
      }
      return { credentials: await this.readPluginFile(), source: 'file' as const, path: pluginCredentialPath() }
    })
  }

  /** Which file the credential currently in force lives in. */
  async activeSource(): Promise<MinimaxCodeCredentialSource> {
    return (await this.readNative()) === null ? 'file' : 'minimax-native'
  }

  /**
   * Persist back to the source: native record in place, or the plugin own file; always atomically.
   */
  write(credentials: MinimaxCodeCredentials): Promise<void> {
    const native = credentials.source === 'minimax-native' && credentials.recordKey !== null
    // Keyed on the credential's own region, not the constructor default: a
    // rotation must land in the file it was read from, or the desktop app keeps
    // the stale token while this plugin holds a live one.
    const target = native ? authJsonPath(credentials.region, credentials.buildEnv) : pluginCredentialPath()
    return serialize(target, async () => {
      await this.writeOnce(credentials)
      // Cache the durable credential so later reads avoid a DPAPI helper per request.
      rememberCredentialRead(target, credentials)
    })
  }

  /**
   * One write to the source file; the caller already holds the path lock.
   */
  private async writeOnce(credentials: MinimaxCodeCredentials): Promise<void> {
    const native = credentials.source === 'minimax-native' && credentials.recordKey !== null
    // The destination the caller resolved (its own region, its own build env).
    const target = native ? authJsonPath(credentials.region, credentials.buildEnv) : pluginCredentialPath()
    {
      if (!native) {
        await writeFileAtomic(pluginCredentialPath(), JSON.stringify(credentials, null, 2) + '\n')
        return
      }
      const document = await readNativeDocument(credentials.region)
      const recordKey = credentials.recordKey ?? document?.recordKey
      if (document === null || recordKey === undefined || recordKey === null) {
        // If the native document vanished, keep the credential in the plugin store rather than inventing a record key.
        await writeFileAtomic(
          pluginCredentialPath(),
          JSON.stringify({ ...credentials, source: 'file' }, null, 2) + '\n',
        )
        return
      }
      const nextRecord: Record<string, unknown> = {
        ...document.record,
        accessToken: credentials.accessToken,
        refreshToken: credentials.refreshToken,
        tokenType: credentials.tokenType,
        clientId: credentials.clientId,
        scopes: credentials.scopes,
        audience: credentials.audience,
        expiresAtMs: credentials.expiresAtMs,
        generation: credentials.generation,
        loginEpoch: credentials.loginEpoch,
      }
      const nextRoot: Record<string, unknown> = {
        ...document.root,
        // schemaVersion is the app's own format marker and is preserved verbatim;
        // this plugin must never advance or drop it.
        schemaVersion: document.root.schemaVersion ?? 1,
        records: { ...document.records, [recordKey]: nextRecord },
      }
      await writeFileAtomic(target, JSON.stringify(nextRoot, null, 2) + '\n')
      await syncAuthState(credentials.region, {
        generation: credentials.generation,
        expiresAtMs: credentials.expiresAtMs,
      })
    }
  }

  /**
   * Delete only the plugin-owned file; the desktop app auth.json is never this plugin to remove.
   */
  delete(): Promise<void> {
    return serialize(pluginCredentialPath(), async () => {
      await fs.rm(pluginCredentialPath(), { force: true })
      // The snapshot has to go with the file: a read right after a sign-out must
      // not hand the caller the credential that was just removed.
      recentRead = null
    })
  }
}


/** Namespace the model selection is registered under on a register-capable harness. */
export const MINIMAX_CODE_PREFERENCES_NAMESPACE = 'dsh-minimax-code'

/** Runtime membership test for one stored effort value. */
function isReasoningEffort(value: unknown): value is MinimaxCodeReasoningEffort {
  return typeof value === 'string' && (MINIMAX_CODE_REASONING_EFFORTS as readonly string[]).includes(value)
}

/**
 * Only user choices are persisted; the shipped model catalog stays in code so a release never serves a stale list.
 */
export interface MinimaxCodeModelSettings {
  /** Line-wide switch. Absent means enabled: this line shipped enabled. */
  enabled?: boolean
  /** Catalog ids DSH offers in the conversation model picker. */
  enabledModelIds: string[]
  /** Per-model context window, replacing the catalog's own number. */
  contextWindowOverrides: Record<string, number>
  /** Level used when a conversation picks none; null means the model's own. */
  defaultReasoningEffort: MinimaxCodeReasoningEffort | null
  /** Daily check-in scheduler switch. Absent means enabled. */
  checkin?: { enabled: boolean }
}

/**
 * Settings patch: a null context-window override deletes one key and restores the catalog default.
 */
export interface MinimaxCodeSettingsPatch {
  enabled?: boolean
  enabledModelIds?: string[]
  contextWindowOverrides?: ContextWindowOverridePatch
  defaultReasoningEffort?: MinimaxCodeReasoningEffort | null
  checkin?: { enabled: boolean }
}

/**
 * Shared preference seam; status is synchronous because model-picker and card reads are hot paths.
 */
export interface MinimaxCodePreferenceStore {
  /**
   * Await stored settings before acting at startup; register-backed stores resolve immediately.
   */
  ready(): Promise<void>
  status(): MinimaxCodeModelSettings
  update(patch: MinimaxCodeSettingsPatch): Promise<MinimaxCodeModelSettings>
}

/** Every catalog id, in catalog order: the shipped selection and the parse fallback. */
const DEFAULT_ENABLED_MODEL_IDS: string[] = minimaxCodeModelIds()

/** The settings a fresh install has: everything on, nothing overridden. */
function defaultMinimaxCodeSettings(): MinimaxCodeModelSettings {
  return {
    enabled: true,
    enabledModelIds: [...DEFAULT_ENABLED_MODEL_IDS],
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
  }
}

/** Path of the settings file used when no settings service is present. */
export function modelSettingsPath(): string {
  return path.join(dshHomeDir(), 'storages', 'minimax-code-models.json')
}

/**
 * Normalize settings without throwing; untrusted fields fall back to catalog defaults.
 */
function parseMinimaxCodeModelSettings(value: unknown): MinimaxCodeModelSettings {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return defaultMinimaxCodeSettings()
  const record = value as Record<string, unknown>
  const enabledModelIds = Array.isArray(record.enabledModelIds)
    ? record.enabledModelIds.filter((id): id is string => typeof id === 'string')
    : [...DEFAULT_ENABLED_MODEL_IDS]
  const contextWindowOverrides: Record<string, number> = {}
  if (typeof record.contextWindowOverrides === 'object' && record.contextWindowOverrides !== null) {
    for (const [modelId, raw] of Object.entries(record.contextWindowOverrides as Record<string, unknown>)) {
      // Drop invalid window overrides instead of clamping them; the route refuses such values, so this is a hand-edited file.
      if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
        contextWindowOverrides[modelId] = Math.floor(raw)
      }
    }
  }
  return {
    // Only an explicit false disables the line: an absent key is the shipped
    // state, and reading it as "off" would hide every model from a user who
    // never touched the switch.
    enabled: record.enabled !== false,
    enabledModelIds,
    contextWindowOverrides,
    defaultReasoningEffort: isReasoningEffort(record.defaultReasoningEffort) ? record.defaultReasoningEffort : null,
    checkin: parseCheckinSettings(record.checkin),
  }
}

/**
 * Check-in settings: absent means enabled, matching a fresh install; only explicit false disables it.
 */
function parseCheckinSettings(value: unknown): { enabled: boolean } {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return { enabled: true }
  const enabled = (value as Record<string, unknown>).enabled
  return { enabled: enabled !== false }
}

/**
 * One merge implementation shared by register-backed and file-backed stores.
 */
export function mergeMinimaxCodeSettings(
  current: MinimaxCodeModelSettings,
  patch: MinimaxCodeSettingsPatch,
): MinimaxCodeModelSettings {
  return {
    enabled: patch.enabled !== undefined ? patch.enabled : current.enabled !== false,
    enabledModelIds: patch.enabledModelIds ?? current.enabledModelIds,
    contextWindowOverrides: patch.contextWindowOverrides !== undefined
      ? mergeContextWindowOverrides(current.contextWindowOverrides, patch.contextWindowOverrides)
      : current.contextWindowOverrides,
    defaultReasoningEffort: patch.defaultReasoningEffort !== undefined
      ? patch.defaultReasoningEffort
      : current.defaultReasoningEffort,
    checkin: patch.checkin !== undefined
      ? { enabled: patch.checkin.enabled !== false }
      : current.checkin ?? { enabled: true },
  }
}

/**
 * File-backed settings survive harnesses without the register seam. Writes use atomic rename and read-back
 * verification so the card never shows a selection the next boot disagrees with.
 */
export class MinimaxCodeModelSettingsStore {
  // Explicit fields because Node type-stripping rejects constructor parameter properties.
  private readonly filePath: string

  constructor(filePath: string = modelSettingsPath()) {
    this.filePath = filePath
  }

  path(): string {
    return this.filePath
  }

  async read(): Promise<MinimaxCodeModelSettings> {
    try {
      return parseMinimaxCodeModelSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    } catch {
      // A missing or unreadable settings file falls back to the shipped defaults.
      return defaultMinimaxCodeSettings()
    }
  }

  async write(settings: MinimaxCodeModelSettings): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    const temporary = this.filePath + '.tmp.' + Date.now()
    // The trailing newline matches what the sibling lines' files look like on
    // disk; only the parsed value is compared below, so it never affects the
    // verification.
    await fs.writeFile(temporary, JSON.stringify(settings, null, 2) + '\n', 'utf8')
    await fs.rename(temporary, this.filePath)
    const restored = parseMinimaxCodeModelSettings(JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown)
    if (!isDeepStrictEqual(restored, settings)) {
      throw new Error('MiniMax Code model settings write failed; the stored selection does not match what was written')
    }
  }

  /**
   * Read-modify-write under the shared per-path lock, so concurrent patches cannot discard each other.
   */
  updateSettings(patch: MinimaxCodeSettingsPatch): Promise<MinimaxCodeModelSettings> {
    return serialize(this.filePath, async () => {
      const next = mergeMinimaxCodeSettings(await this.read(), patch)
      await this.write(next)
      return next
    })
  }
}

/**
 * Bind to the DSH settings document when available, otherwise to the JSON file read at boot.
 */
export function registerMinimaxCodePreferenceStore(
  settings?: unknown,
  fallbackStore: MinimaxCodeModelSettingsStore = new MinimaxCodeModelSettingsStore(),
): MinimaxCodePreferenceStore {
  if (!hasRegister(settings)) {
    // Load the fallback file asynchronously; status answers from shipped defaults until it lands.
    let snapshot: MinimaxCodeModelSettings = defaultMinimaxCodeSettings()
    // The warmup promise is kept so a startup caller can await it instead of
    // racing it; `status()` still answers immediately from the defaults.
    const warmed = fallbackStore.read().then((stored) => { snapshot = stored }).catch(() => undefined)
    return {
      ready: () => warmed,
      status: () => snapshot,
      update: async (patch) => {
        snapshot = await fallbackStore.updateSettings(patch)
        return snapshot
      },
    }
  }

  const scope = settings.register(resolveSettingsNamespace(MINIMAX_CODE_PREFERENCES_NAMESPACE), z.object({
    enabled: z.boolean().default(true),
    enabledModelIds: z.array(z.string()).default([...DEFAULT_ENABLED_MODEL_IDS]),
    contextWindowOverrides: z.dict(z.number()).default({}),
    defaultReasoningEffort: z
      .union([
        ...MINIMAX_CODE_REASONING_EFFORTS.map((effort) => z.const(effort)),
        z.const(null),
      ])
      .default(null),
    checkin: z.object({
      enabled: z.boolean().default(true),
    }).default({ enabled: true }),
  })) as SettingsScope<{
    enabled: boolean
    enabledModelIds: string[]
    contextWindowOverrides: Record<string, number>
    defaultReasoningEffort: MinimaxCodeReasoningEffort | null
    checkin: { enabled: boolean }
  }>

  return {
    // The register-backed scope reads synchronously, so there is nothing to
    // wait for; the seam exists so callers need not know which store they hold.
    ready: async () => undefined,
    status: () => {
      const value = scope.get()
      return {
        enabled: value.enabled !== false,
        enabledModelIds: value.enabledModelIds,
        contextWindowOverrides: value.contextWindowOverrides,
        // Normalize legacy values from older builds as they leave the store.
        defaultReasoningEffort: isReasoningEffort(value.defaultReasoningEffort)
          ? value.defaultReasoningEffort
          : null,
        checkin: { enabled: value.checkin?.enabled !== false },
      }
    },
    update: async (patch) => {
      // Read once: two reads of a live scope could straddle a write from another
      // subscriber, and merging against the second while persisting the first is
      // exactly the lost update this store exists to avoid.
      const value = scope.get()
      const normalized = mergeMinimaxCodeSettings({
        enabled: value.enabled !== false,
        enabledModelIds: value.enabledModelIds,
        contextWindowOverrides: value.contextWindowOverrides,
        defaultReasoningEffort: value.defaultReasoningEffort,
        checkin: { enabled: value.checkin?.enabled !== false },
      }, patch)
      await scope.update(normalized)
      // Mirror changes to the fallback file so a harness without the register seam sees the selection.
      void fallbackStore.updateSettings(patch).catch(() => undefined)
      return normalized
    },
  }
}
