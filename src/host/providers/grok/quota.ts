import type { GrokQuotaDto } from '../../../shared/grok-contracts.ts'
import type { GrokCredentials } from './token-store.ts'
import { GROK_BUILD_BASE, grokHeaders } from './types.ts'

function isRecord(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value) }
const number = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) ? value : undefined
const string = (value: unknown): string | undefined => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
function date(value: unknown): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

/** CLI-proxy credits shape; every field is optional and a missing percent stays unknown. */
export function parseGrokQuota(value: unknown, now = Date.now()): GrokQuotaDto | null {
  if (!isRecord(value)) return null
  const config = isRecord(value.config) ? value.config : value
  const currentPeriod = isRecord(config.currentPeriod) ? config.currentPeriod : undefined
  const usedPercent = number(config.creditUsagePercent) ?? number(config.credit_usage_percent)
  if (usedPercent === undefined) return null
  const resetsAt = date(currentPeriod?.end) ?? date(config.billingPeriodEnd) ?? date(config.billing_period_end)
  const plan = string(config.subscriptionTier) ?? string(value.subscriptionTier) ?? null
  return { usedPercent: Math.min(100, Math.max(0, usedPercent)), resetsAt, plan, fetchedAt: now }
}

interface ProtoField { number: number; varint?: number; fixed32?: number; message?: Uint8Array }
function readVarint(bytes: Uint8Array, start: number): { value: number; next: number } | null {
  let value = 0, shift = 0, index = start
  while (index < bytes.length && shift < 64) {
    const byte = bytes[index++]!
    value += (byte & 0x7f) * 2 ** shift
    if ((byte & 0x80) === 0) return { value, next: index }
    shift += 7
  }
  return null
}
function readFields(bytes: Uint8Array): ProtoField[] | null {
  const fields: ProtoField[] = []
  let index = 0
  while (index < bytes.length) {
    const key = readVarint(bytes, index)
    if (key === null) return null
    index = key.next
    const numberValue = Math.floor(key.value / 8), wire = key.value % 8
    if (numberValue <= 0) return null
    if (wire === 0) { const value = readVarint(bytes, index); if (value === null) return null; fields.push({ number: numberValue, varint: value.value }); index = value.next }
    else if (wire === 1) { if (index + 8 > bytes.length) return null; index += 8 }
    else if (wire === 2) { const length = readVarint(bytes, index); if (length === null || length.value > bytes.length - length.next) return null; fields.push({ number: numberValue, message: bytes.slice(length.next, length.next + length.value) }); index = length.next + length.value }
    else if (wire === 5) { if (index + 4 > bytes.length) return null; fields.push({ number: numberValue, fixed32: new DataView(bytes.buffer, bytes.byteOffset + index, 4).getFloat32(0, true) }); index += 4 }
    else return null
  }
  return fields
}
interface Scan { fixed: { path: number[]; value: number }[]; varints: { path: number[]; value: number }[] }
const KNOWN_MESSAGES = new Set(['1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '1.12', '1.6.1', '1.6.2', '1.6.3', '1.8.2', '1.8.3', '1.6.3.2', '1.6.3.3'])
function scan(bytes: Uint8Array, path: number[] = [], depth = 0): Scan {
  const result: Scan = { fixed: [], varints: [] }
  const fields = readFields(bytes)
  if (fields === null) return result
  for (const field of fields) {
    const fieldPath = [...path, field.number]
    if (field.varint !== undefined) result.varints.push({ path: fieldPath, value: field.varint })
    else if (field.fixed32 !== undefined) result.fixed.push({ path: fieldPath, value: field.fixed32 })
    else if (field.message !== undefined && depth < 4 && KNOWN_MESSAGES.has(fieldPath.join('.'))) {
      const nested = scan(field.message, fieldPath, depth + 1)
      result.fixed.push(...nested.fixed)
      result.varints.push(...nested.varints)
    }
  }
  return result
}
function gRPCFrames(data: Uint8Array): Uint8Array[] {
  const frames: Uint8Array[] = []
  let index = 0
  while (index + 5 <= data.length) {
    const flags = data[index]!
    const length = (data[index + 1]! << 24) | (data[index + 2]! << 16) | (data[index + 3]! << 8) | data[index + 4]!
    const start = index + 5, end = start + length
    if (end > data.length) return []
    if ((flags & 0x80) === 0) frames.push(data.slice(start, end))
    index = end
  }
  return frames
}

export function parseGrokWebQuotaPayload(data: Uint8Array, now = Date.now()): GrokQuotaDto | null {
  const frames = gRPCFrames(data)
  const payloads = frames.length > 0 ? frames : [data]
  const merged: Scan = { fixed: [], varints: [] }
  for (const payload of payloads) { const next = scan(payload); merged.fixed.push(...next.fixed); merged.varints.push(...next.varints) }
  const percentField = merged.fixed.filter(field => field.path.at(-1) === 1 && Number.isFinite(field.value) && field.value >= 0 && field.value <= 100).sort((a, b) => a.path.length - b.path.length)[0]
  if (percentField === undefined) return null
  const resets = merged.varints.filter(field => field.value >= 1_700_000_000 && field.value <= 2_100_000_000).map(field => ({ path: field.path, at: field.value * 1000 })).filter(field => field.at > now)
  const reset = resets.find(field => field.path.join('.') === '1.5.1') ?? resets.sort((a, b) => a.at - b.at)[0]
  return { usedPercent: Math.min(100, Math.max(0, percentField.value)), resetsAt: reset?.at ?? null, plan: null, fetchedAt: now }
}

async function fetchWebQuota(credentials: GrokCredentials, fetchFn: typeof fetch): Promise<GrokQuotaDto | null> {
  const token = credentials.accessToken
  const cookie = credentials.webCookie?.replace(/^Cookie:\s*/i, '').trim()
  if (token === null && (cookie === undefined || cookie === '')) return null
  const headers: Record<string, string> = {
    'content-type': 'application/grpc-web+proto', accept: '*/*', 'x-grpc-web': '1',
    'x-user-agent': 'connect-es/2.1.1', origin: 'https://grok.com', referer: 'https://grok.com/?_s=usage',
    'user-agent': 'dsh-chatgpt-subscription',
  }
  if (token !== null) headers.authorization = 'Bearer ' + token
  if (cookie !== undefined && cookie !== '') headers.cookie = cookie
  const response = await fetchFn('https://grok.com/grok_api_v2.GrokBuildBilling/GetGrokCreditsConfig', {
    method: 'POST', headers, body: new Uint8Array([0, 0, 0, 0, 2, 8, 0]),
  })
  if (!response.ok) throw new Error('Grok web billing returned HTTP ' + response.status)
  const grpcStatus = response.headers.get('grpc-status')
  if (grpcStatus !== null && grpcStatus !== '0') {
    const message = decodeURIComponent(response.headers.get('grpc-message') ?? '')
    if (grpcStatus === '9' && /no personal team/i.test(message)) return null
    throw new Error('Grok web billing RPC failed: ' + message)
  }
  return parseGrokWebQuotaPayload(new Uint8Array(await response.arrayBuffer()))
}

let cached: { key: string; quota: GrokQuotaDto } | null = null
function cacheKey(credentials: GrokCredentials): string { return (credentials.accountLabel ?? 'unknown') + '|' + String(credentials.expiresAt ?? 0) }
export function readGrokQuota(credentials: GrokCredentials | null): GrokQuotaDto | undefined {
  if (credentials === null || credentials.mode !== 'subscription') return undefined
  return cached?.key === cacheKey(credentials) ? { ...cached.quota } : undefined
}
export function clearGrokQuota(): void { cached = null }

export async function refreshGrokQuota(credentials: GrokCredentials, fetchFn: typeof fetch = fetch): Promise<GrokQuotaDto | null> {
  if (credentials.mode !== 'subscription' || credentials.accessToken === null) return null
  let parsed: GrokQuotaDto | null = null
  try {
    const response = await fetchFn(GROK_BUILD_BASE + '/billing?format=credits', { headers: grokHeaders({ subscription: true, token: credentials.accessToken }) })
    if (response.ok) parsed = parseGrokQuota(await response.json().catch(() => null) as unknown)
  } catch { /* the web fallback below is allowed to answer */ }
  if (parsed === null) parsed = await fetchWebQuota(credentials, fetchFn).catch(() => null)
  if (parsed === null && credentials.webCookie !== null) parsed = await fetchWebQuota({ ...credentials, accessToken: null }, fetchFn).catch(() => null)
  if (parsed === null) return null
  cached = { key: cacheKey(credentials), quota: parsed }
  return { ...parsed }
}
