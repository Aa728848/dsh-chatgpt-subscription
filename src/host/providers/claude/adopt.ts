/** Opt-in adoption of an existing Claude Code sign-in; this module never writes its files. */
// Keep the named-only import: tests assert `readFile` and `stat` are the only filesystem calls here.
import { readFile, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { ClaudeCredentials } from './token-store.ts'

/**
 * Config-dir override, honoured exactly as Claude Code does: a non-blank value
 * names the directory; a blank value counts as unset.
 */
export const CLAUDE_CONFIG_DIR_ENV = 'CLAUDE_CONFIG_DIR'

export const CLAUDE_CODE_CREDENTIAL_FILE = '.credentials.json'

/** Specific top-level key of the sign-in; reading this key is the safety boundary. */
export const CLAUDE_CODE_CREDENTIAL_KEY = 'claudeAiOauth'

export const CLAUDE_CODE_CREDENTIAL_SOURCE = 'claude-code'

/**
 * Expiry for a credential with no usable timestamp. Epoch zero makes it expired;
 * Infinity would make an unknown credential immortal.
 */
export const UNKNOWN_CREDENTIAL_EXPIRY = 0

/** One message shared by the card and the pool when an imported credential ages out. */
export const ADOPTED_CREDENTIAL_EXPIRED_HINT =
  'The sign-in imported from Claude Code has expired. Sign in again in Claude '
  + 'Code, then import it again from this settings card.'

export interface ClaudeCodeAdoptedCredential {
  /** Discriminant that forbids the pool from refreshing an adopted credential. */
  readonly adopted: true
  readonly source: typeof CLAUDE_CODE_CREDENTIAL_SOURCE
  readonly sourcePath: string
  readonly credentials: ClaudeCredentials
}

export interface ClaudeCodeCredentialPresence {
  /** Whether a candidate exists. Says nothing about whether it is usable. */
  present: boolean
  path: string | null
  /** Every candidate consulted, in precedence order, so the card can show the exact search. */
  searched: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed === '' ? undefined : trimmed
}

/**
 * Claude Code config home. A non-blank environment override wins; blank values
 * are treated as unset rather than as a relative directory.
 */
export function claudeConfigDir(): string {
  const override = process.env[CLAUDE_CONFIG_DIR_ENV]?.trim()
  if (override) return override
  return path.join(os.homedir(), '.claude')
}

/**
 * Candidate paths, most authoritative first: the documented config home, then
 * legacy/profile layouts. Order matters because the first usable file wins.
 */
export function claudeCodeCredentialPaths(): string[] {
  const paths = [path.join(claudeConfigDir(), CLAUDE_CODE_CREDENTIAL_FILE)]
  const conventional = path.join(os.homedir(), '.claude', CLAUDE_CODE_CREDENTIAL_FILE)
  if (!paths.includes(conventional)) paths.push(conventional)
  return paths
}

/**
 * Whether a plain file exists. `stat`, not `lstat`, because profiles behind a
 * symlink are a legitimate layout.
 */
async function existsAsFile(candidate: string): Promise<boolean> {
  try {
    return (await stat(candidate)).isFile()
  } catch {
    return false
  }
}

/**
 * Startup-safe presence check: never opens a candidate, so a user who never opts
 * in never has the credential file read.
 */
export async function claudeCodeCredentialPresence(
  paths: readonly string[] = claudeCodeCredentialPaths(),
): Promise<ClaudeCodeCredentialPresence> {
  const searched = [...paths]
  for (const candidate of searched) {
    if (await existsAsFile(candidate)) return { present: true, path: candidate, searched }
  }
  return { present: false, path: null, searched }
}

/**
 * Normalize scopes tolerantly: an array or the RFC 6749 space-delimited string.
 * Anything else becomes empty rather than guessed.
 */
function normalizeScopes(value: unknown): string[] | undefined {
  if (typeof value === 'string') {
    return value.split(/\s+/).filter((scope) => scope !== '')
  }
  if (!Array.isArray(value)) return undefined
  const scopes: string[] = []
  for (const entry of value) {
    const scope = nonEmptyString(entry)
    if (scope !== undefined) scopes.push(scope)
  }
  return scopes
}

/**
 * Strict epoch-millisecond parse. Numeric strings are refused: coercing one could
 * turn an unknown or malformed expiry into a plausible date.
 */
function finiteEpochMs(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : UNKNOWN_CREDENTIAL_EXPIRY
}

/**
 * Map one parsed document to the store's credential shape. Pure and exported so
 * format rules can be tested without filesystem access.
 */
export function parseAdoptedClaudeCredential(
  value: unknown,
  sourcePath: string,
): ClaudeCodeAdoptedCredential | undefined {
  if (!isRecord(value)) return undefined
  const oauth = value[CLAUDE_CODE_CREDENTIAL_KEY]
  if (!isRecord(oauth)) return undefined

  const accessToken = nonEmptyString(oauth.accessToken)
  if (accessToken === undefined) return undefined
  const refreshToken = nonEmptyString(oauth.refreshToken)
  if (refreshToken === undefined) return undefined

  const credentials: ClaudeCredentials = {
    accessToken,
    refreshToken,
    expiresAt: finiteEpochMs(oauth.expiresAt),
  }
  const scopes = normalizeScopes(oauth.scopes)
  if (scopes !== undefined) credentials.scopes = scopes
  const subscriptionType = nonEmptyString(oauth.subscriptionType)
  if (subscriptionType !== undefined) credentials.subscriptionType = subscriptionType
  /**
   * `account` is deliberately not read: no verified Claude Code spelling exists, and
   * a guessed alias would create the ghost account the two-layer identity prevents.
   */

  return {
    adopted: true,
    source: CLAUDE_CODE_CREDENTIAL_SOURCE,
    sourcePath,
    credentials,
  }
}

/**
 * Read the local sign-in; the first usable candidate wins. Call only after the
 * user opts in. Never throws or rejects.
 */
export async function readClaudeCodeCredentials(
  paths: readonly string[] = claudeCodeCredentialPaths(),
): Promise<ClaudeCodeAdoptedCredential | undefined> {
  for (const candidate of paths) {
    try {
      const raw = await readFile(candidate, 'utf8')
      const adopted = parseAdoptedClaudeCredential(JSON.parse(raw) as unknown, candidate)
      if (adopted !== undefined) return adopted
    } catch {
      /** Swallow read/parse failures: the contract is a value, never an exception. */
    }
  }
  return undefined
}

/** Predicate the pool uses before allowing any refresh of a stored credential. */
export function isAdoptedClaudeCredential(value: unknown): value is ClaudeCodeAdoptedCredential {
  if (!isRecord(value)) return false
  return value.adopted === true && value.source === CLAUDE_CODE_CREDENTIAL_SOURCE && isRecord(value.credentials)
}

/** Structural expiry check matching oauth.ts's own credential test. */
export function isAdoptedCredentialExpired(
  credential: Pick<ClaudeCodeAdoptedCredential, 'credentials'>,
  now: number = Date.now(),
): boolean {
  const expiresAt = credential.credentials.expiresAt
  return !(typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now)
}
