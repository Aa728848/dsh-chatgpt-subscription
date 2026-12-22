import { LlmError } from '../../common/llm-compat.ts'
import { isRecord } from '../../common/json-utils.ts'

export interface ComposioArenaCredentials {
  orgSlug: string
  cookie: string
}

const DASHBOARD_ORIGIN = 'https://dashboard.composio.dev'
const MAX_INPUT_LENGTH = 128 * 1024
const MAX_COOKIE_LENGTH = 16 * 1024
const MAX_ORG_SLUG_LENGTH = 200
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/
const INVALID_ORG_SLUG = /[\s/?#\\]/

function fail(message: string): never {
  throw new LlmError(message, 'INVALID_CREDENTIAL')
}

function normalizeOrgSlug(raw: string): string {
  const orgSlug = raw.trim()
  if (orgSlug.length === 0 || orgSlug.length > MAX_ORG_SLUG_LENGTH
    || CONTROL_CHARACTER.test(orgSlug) || INVALID_ORG_SLUG.test(orgSlug)) {
    fail('Composio Arena organization slug is invalid.')
  }
  return orgSlug
}

function normalizeCookie(raw: string, allowLegacyBare = false): string {
  if (raw.length > MAX_INPUT_LENGTH * 2) fail('Composio Arena session cookie is invalid.')
  const trimmed = raw.trim()
  const labelledHeader = /^cookie\s*:\s*/i.test(trimmed)
  let input = trimmed.replace(/^cookie\s*:\s*/i, '')
  if (input.length === 0 || CONTROL_CHARACTER.test(input)) fail('Composio Arena session cookie is invalid.')
  let session: string | undefined
  for (const part of input.split(';')) {
    const separator = part.indexOf('=')
    if (separator < 0) continue
    if (part.slice(0, separator).trim() === 'wos-session') {
      session = part.slice(separator + 1).trim()
    }
  }
  if (session === undefined) {
    // Legacy JSON stored the whole cookie value, including base64 padding that ends in "=".
    // A labelled Cookie header must still name wos-session; never forward its other cookies.
    const bareValue = allowLegacyBare ? !labelledHeader : !input.includes('=')
    if (bareValue && !input.includes(';')) session = input
    else fail('Composio Arena session cookie is invalid.')
  }
  if (session.length === 0 || session.length > MAX_COOKIE_LENGTH || CONTROL_CHARACTER.test(session)) {
    fail('Composio Arena session cookie is invalid.')
  }
  return 'wos-session=' + session
}

function orgSlugFromReferer(referer: string): string {
  let url: URL
  try { url = new URL(referer) } catch { fail('Composio Arena organization slug is invalid.') }
  if (url.protocol !== 'https:' || url.hostname !== 'dashboard.composio.dev') {
    fail('Composio Arena organization slug is invalid.')
  }
  const encoded = url.pathname.split('/').find(segment => segment !== '')
  if (encoded === undefined) fail('Composio Arena organization slug is invalid.')
  try { return normalizeOrgSlug(decodeURIComponent(encoded)) }
  catch { fail('Composio Arena organization slug is invalid.') }
}

function credentialsFromJson(raw: string): ComposioArenaCredentials | undefined {
  let value: unknown
  try { value = JSON.parse(raw) } catch { return undefined }
  if (!isRecord(value)) return undefined
  const orgSlug = value.orgSlug ?? value.organizationSlug
  const cookie = value.cookie ?? value.cookieHeader
  if (typeof orgSlug !== 'string' || typeof cookie !== 'string') {
    fail('Composio Arena credentials are missing. Include the organization slug and wos-session cookie.')
  }
  return { orgSlug: normalizeOrgSlug(orgSlug), cookie: normalizeCookie(cookie, true) }
}

function credentialsFromRequest(raw: string): ComposioArenaCredentials {
  const headers = new Map<string, string>()
  const lines = raw.split(/\r?\n/)
  let body = ''
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (line.trim() === '') {
      body = lines.slice(index + 1).join('\n').trim()
      break
    }
    if (index === 0 && /^[A-Z]+\s+\S+\s+HTTP\/\S+/.test(line)) continue
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    const value = line.slice(colon + 1).trim()
    const existing = headers.get(name)
    headers.set(name, existing === undefined ? value : existing + '; ' + value)
  }

  const cookieHeader = headers.get('cookie')
  if (cookieHeader === undefined) fail('Composio Arena request headers are missing the wos-session cookie.')
  const cookie = normalizeCookie(cookieHeader)

  const orgHeader = headers.get('x-org-slug')
  const referer = headers.get('referer')
  let orgSlug = orgHeader === undefined ? undefined : normalizeOrgSlug(orgHeader)
  if (referer !== undefined) {
    const refererSlug = orgSlugFromReferer(referer)
    if (orgSlug !== undefined && orgSlug !== refererSlug) {
      fail('Composio Arena request headers name different organizations.')
    }
    orgSlug = refererSlug
  }
  if (orgSlug === undefined && body !== '') {
    try {
      const parsed: unknown = JSON.parse(body)
      if (isRecord(parsed) && typeof parsed.orgSlug === 'string') orgSlug = normalizeOrgSlug(parsed.orgSlug)
    } catch {
      // A non-JSON body cannot name the organization; the missing-header diagnostic below is clearer.
    }
  }
  if (orgSlug === undefined) fail('Composio Arena request headers are missing the organization slug.')
  return { orgSlug, cookie }
}

/** Parse the stored JSON, bare cookie format, or a copied /api/arena HTTP request. Never log the input. */
export function parseComposioArenaCredentials(raw: string): ComposioArenaCredentials {
  const input = raw.trim()
  if (input === '') fail('Composio Arena credentials are missing. Save the Dashboard session and organization slug.')
  if (input.length > MAX_INPUT_LENGTH) fail('Composio Arena credentials are too large.')
  if (input.startsWith('{') || input.startsWith('"')) {
    const parsed = credentialsFromJson(input)
    if (parsed !== undefined) return parsed
  }
  return credentialsFromRequest(input)
}

export function canonicalComposioCredential(raw: string): string {
  return JSON.stringify(parseComposioArenaCredentials(raw))
}

export interface ComposioCredentialImport {
  credentials: ComposioArenaCredentials
  alias?: string
}

const MAX_BATCH_INPUT_LENGTH = 512 * 1024
const MAX_BATCH_ENTRIES = 100

function aliasFromRecord(record: Record<string, unknown>): string | undefined {
  const raw = record.alias ?? record.name
  if (typeof raw !== 'string') return undefined
  const alias = raw.trim()
  return alias === '' ? undefined : alias.slice(0, 120)
}

function credentialFromRecord(record: Record<string, unknown>): ComposioArenaCredentials {
  const orgSlug = record.orgSlug ?? record.organizationSlug
  const cookie = record.cookie ?? record.cookieHeader
  if (typeof orgSlug === 'string' && typeof cookie === 'string') {
    return { orgSlug: normalizeOrgSlug(orgSlug), cookie: normalizeCookie(cookie, true) }
  }
  if (typeof record.cookie === 'string' && typeof record.referer === 'string') {
    return { orgSlug: orgSlugFromReferer(record.referer), cookie: normalizeCookie(record.cookie, true) }
  }
  for (const key of ['apiKey', 'request', 'raw'] as const) {
    if (typeof record[key] === 'string') return parseComposioArenaCredentials(record[key])
  }
  fail('a batch entry needs orgSlug and cookie, or a copied request.')
}

function importEntry(value: unknown, index: number): ComposioCredentialImport {
  try {
    if (typeof value === 'string') return { credentials: parseComposioArenaCredentials(value) }
    if (!isRecord(value)) fail('each batch entry must be an account object or request string.')
    const alias = aliasFromRecord(value)
    return { credentials: credentialFromRecord(value), ...(alias === undefined ? {} : { alias }) }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'invalid credentials'
    throw new LlmError('Composio account batch entry ' + (index + 1) + ' is invalid: ' + detail, 'INVALID_CREDENTIAL')
  }
}

/** Accept a JSON array (or {accounts: [...]}) plus single objects, request strings, and raw headers. */
export function parseComposioCredentialBatch(raw: string): ComposioCredentialImport[] {
  const input = raw.trim()
  if (input === '') fail('Composio account batch is empty.')
  if (input.length > MAX_BATCH_INPUT_LENGTH) fail('Composio account batch is too large.')
  if (input.startsWith('{') || input.startsWith('[') || input.startsWith('"')) {
    let parsed: unknown
    try { parsed = JSON.parse(input) } catch { fail('Composio account batch JSON is invalid.') }
    let entries: unknown[]
    if (Array.isArray(parsed)) {
      entries = parsed
    } else if (isRecord(parsed)) {
      const wrapped = [parsed.accounts, parsed.credentials, parsed.items].find(value => Array.isArray(value))
      entries = Array.isArray(wrapped) ? wrapped : [parsed]
    } else if (typeof parsed === 'string') {
      entries = [parsed]
    } else {
      fail('Composio account batch JSON must be an array or account object.')
    }
    if (entries.length === 0) fail('Composio account batch is empty.')
    if (entries.length > MAX_BATCH_ENTRIES) fail('Composio account batch has too many entries.')
    return entries.map((entry, index) => importEntry(entry, index))
  }
  return [{ credentials: parseComposioArenaCredentials(input) }]
}

export { DASHBOARD_ORIGIN as COMPOSIO_ARENA_ORIGIN }
