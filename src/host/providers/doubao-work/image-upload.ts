/**
 * Opt-in Doubao Work image upload protocol.
 *
 * Credentials authenticate only the fixed-origin prepare request. ImageX and
 * TOS receive short-lived signed headers, never the workspace Cookie. Every
 * dynamic host is resolved and checked before use, redirects are refused, and
 * response bodies are bounded. Upload attempts are never retried internally:
 * an uncertain Commit may already have created the resource.
 */
import { createHash, createHmac } from 'node:crypto'
import { isIP, type LookupFunction } from 'node:net'
import { crc32 } from 'node:zlib'
import { Agent, fetch as undiciFetch } from 'undici'
import { LlmError } from '../../common/llm-compat.ts'
import { isRecord, safeJsonParse } from '../../common/json-utils.ts'
import { isPublicIpAddress, lookupHostAddresses } from '../../infra/network/fetch-address-policy.ts'
import type { DoubaoWorkClient, DoubaoWorkFetch } from './client.ts'
import type { DoubaoWorkCredentials } from './token-store.ts'
import {
  AUTH_FAILURE_HTTP_STATUSES,
  CONTROL_SYSTEM_ERROR_CODE,
  LOGIN_EXPIRED_CODE,
} from './types.ts'

const MAX_IMAGE_BYTES = 20 * 1024 * 1024
const MAX_IMAGE_DIMENSION = 16_384
const MAX_IMAGE_BASE64_CHARS = Math.ceil(MAX_IMAGE_BYTES / 3) * 4
const MAX_RESPONSE_BYTES = 256 * 1024
const IMAGE_UPLOAD_TIMEOUT_MS = 180_000
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f]/
const UPLOAD_INVALID_MESSAGE = 'Doubao Work accepts only PNG, JPEG, or WebP images up to 20 MiB and 16384 pixels per side.'
const UPLOAD_UNCONFIRMED_MESSAGE = 'Doubao Work image upload was not confirmed; do not retry automatically.'
const UPLOAD_TARGET_MESSAGE = 'Doubao Work image upload refused a non-HTTPS or non-public target.'
const UPLOAD_TRANSPORT_MESSAGE = 'Doubao Work image upload network request failed; credentials were not exposed.'
const explicitZeroRetryAfterErrors = new WeakSet<object>()

/** True when an upload 429 explicitly reported zero delay instead of omitting it. */
export function hasDoubaoWorkImageExplicitZeroRetryAfter(error: unknown): boolean {
  return typeof error === 'object' && error !== null && explicitZeroRetryAfterErrors.has(error)
}
const UPLOAD_AUTH_MESSAGE = 'Doubao Work image upload sign-in is no longer valid.'
const UPLOAD_RATE_LIMIT_MESSAGE = 'Doubao Work rate-limited the image upload.'
const UPLOAD_SERVER_MESSAGE = 'Doubao Work image upload service is temporarily unavailable.'
const UPLOAD_FAILED_MESSAGE = 'Doubao Work image upload failed without a confirmed result.'
const SAFE_UPLOAD_MESSAGES = new Set([
  UPLOAD_INVALID_MESSAGE, UPLOAD_UNCONFIRMED_MESSAGE, UPLOAD_TARGET_MESSAGE, UPLOAD_TRANSPORT_MESSAGE,
  UPLOAD_AUTH_MESSAGE, UPLOAD_RATE_LIMIT_MESSAGE, UPLOAD_SERVER_MESSAGE, UPLOAD_FAILED_MESSAGE,
  'Doubao Work rejected the image upload.',
  'Doubao Work image upload was cancelled.',
  'Doubao Work image upload timed out.',
])

export type DoubaoWorkImageMediaType = 'image/png' | 'image/jpeg' | 'image/webp'

export interface DoubaoWorkImageInput {
  readonly mediaType: DoubaoWorkImageMediaType
  readonly base64: string
  readonly name: string
}

/** Wire block accepted by a Doubao Work chat message's image content. */
export interface DoubaoWorkImageAttachment {
  readonly type: 1
  readonly identifier: string
  readonly image: {
    readonly name: string
    readonly uri: string
    readonly image_ori: {
      readonly url: ''
      readonly width: number
      readonly height: number
      readonly format: ''
      readonly url_formats: Readonly<Record<string, never>>
    }
  }
  readonly parse_state: 0
  readonly review_state: 1
  readonly upload_status: 1
  readonly progress: 100
  readonly src: ''
}

interface ImageDimensions {
  readonly width: number
  readonly height: number
}

interface DetectedImage extends ImageDimensions {
  readonly mediaType: DoubaoWorkImageMediaType
  readonly extension: '.png' | '.jpg' | '.webp'
}

interface PreparedImageUpload {
  readonly uploadOrigin: URL
  readonly serviceId: string
  readonly accessKey: string
  readonly secretKey: string
  readonly sessionToken: string
  readonly region: string
}

function invalidImage(): LlmError {
  return new LlmError(UPLOAD_INVALID_MESSAGE, 'INVALID_REQUEST')
}

function unconfirmedUpload(): LlmError {
  return new LlmError(UPLOAD_UNCONFIRMED_MESSAGE, 'PROVIDER_ERROR')
}

function invalidTarget(): LlmError {
  return new LlmError(UPLOAD_TARGET_MESSAGE, 'INVALID_REQUEST')
}

function transportFailure(): LlmError {
  return new LlmError(UPLOAD_TRANSPORT_MESSAGE, 'TRANSPORT')
}

function hasControlCharacters(value: string): boolean {
  return CONTROL_CHARACTERS.test(value)
}

function decodeBase64(value: string): Buffer {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_IMAGE_BASE64_CHARS
    || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) throw invalidImage()
  const compact = value.replace(/=+$/, '')
  if (compact.length % 4 === 1) throw invalidImage()
  const padded = compact + '='.repeat((4 - compact.length % 4) % 4)
  if (value.includes('=') && (value.length % 4 !== 0 || value !== padded)) throw invalidImage()
  const bytes = Buffer.from(padded, 'base64')
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES || bytes.toString('base64') !== padded) {
    throw invalidImage()
  }
  return bytes
}

function pngDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 24
    || bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47
    || bytes[4] !== 0x0d || bytes[5] !== 0x0a || bytes[6] !== 0x1a || bytes[7] !== 0x0a
    || Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).readUInt32BE(8) !== 13
    || bytes[12] !== 0x49 || bytes[13] !== 0x48 || bytes[14] !== 0x44 || bytes[15] !== 0x52) {
    return undefined
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { width: view.readUInt32BE(16), height: view.readUInt32BE(20) }
}

const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
])

function jpegDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return undefined
  let offset = 2
  while (offset + 1 < bytes.length) {
    if (bytes[offset] !== 0xff) return undefined
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1
    if (offset >= bytes.length) return undefined
    const marker = bytes[offset]!
    offset += 1
    if (marker === 0xd9 || marker === 0xda) return undefined
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue
    if (offset + 2 > bytes.length) return undefined
    const length = (bytes[offset]! << 8) | bytes[offset + 1]!
    if (length < 2 || offset + length > bytes.length) return undefined
    if (JPEG_SOF_MARKERS.has(marker)) {
      if (length < 7) return undefined
      return {
        height: (bytes[offset + 3]! << 8) | bytes[offset + 4]!,
        width: (bytes[offset + 5]! << 8) | bytes[offset + 6]!,
      }
    }
    offset += length
  }
  return undefined
}

function uint24le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16)
}

function webpDimensions(bytes: Uint8Array): ImageDimensions | undefined {
  if (bytes.length < 20
    || bytes[0] !== 0x52 || bytes[1] !== 0x49 || bytes[2] !== 0x46 || bytes[3] !== 0x46
    || bytes[8] !== 0x57 || bytes[9] !== 0x45 || bytes[10] !== 0x42 || bytes[11] !== 0x50) {
    return undefined
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const chunkSize = view.readUInt32LE(16)
  if (20 + chunkSize > bytes.length) return undefined
  const kind = view.toString('ascii', 12, 16)
  if (kind === 'VP8X') {
    if (chunkSize < 10) return undefined
    return { width: uint24le(bytes, 24) + 1, height: uint24le(bytes, 27) + 1 }
  }
  if (kind === 'VP8L') {
    if (chunkSize < 5 || bytes[20] !== 0x2f) return undefined
    const bits = view.readUInt32LE(21)
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 }
  }
  if (kind === 'VP8 ') {
    if (chunkSize < 10 || bytes[23] !== 0x9d || bytes[24] !== 0x01 || bytes[25] !== 0x2a) return undefined
    return {
      width: view.readUInt16LE(26) & 0x3fff,
      height: view.readUInt16LE(28) & 0x3fff,
    }
  }
  return undefined
}

function detectImage(bytes: Uint8Array): DetectedImage | undefined {
  const png = pngDimensions(bytes)
  if (png !== undefined) return { ...png, mediaType: 'image/png', extension: '.png' }
  const jpeg = jpegDimensions(bytes)
  if (jpeg !== undefined) return { ...jpeg, mediaType: 'image/jpeg', extension: '.jpg' }
  const webp = webpDimensions(bytes)
  if (webp !== undefined) return { ...webp, mediaType: 'image/webp', extension: '.webp' }
  return undefined
}

function validateImage(input: DoubaoWorkImageInput): { bytes: Buffer; image: DetectedImage; name: string } {
  if (typeof input !== 'object' || input === null
    || (input.mediaType !== 'image/png' && input.mediaType !== 'image/jpeg' && input.mediaType !== 'image/webp')
    || typeof input.name !== 'string' || input.name.length === 0 || input.name.length > 255
    || hasControlCharacters(input.name)) {
    throw invalidImage()
  }
  const bytes = decodeBase64(input.base64)
  const image = detectImage(bytes)
  if (image === undefined || image.mediaType !== input.mediaType
    || image.width < 1 || image.height < 1
    || image.width > MAX_IMAGE_DIMENSION || image.height > MAX_IMAGE_DIMENSION) {
    throw invalidImage()
  }
  return { bytes, image, name: input.name }
}

function requiredProtocolString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 8192 || hasControlCharacters(value)) {
    throw unconfirmedUpload()
  }
  return value
}

function dynamicOrigin(value: unknown): URL {
  const candidate = requiredProtocolString(value)
  let url: URL
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate) ? candidate : `https://${candidate}`)
  } catch { throw invalidTarget() }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== ''
    || url.pathname !== '/' || url.search !== '' || url.hash !== '') {
    throw invalidTarget()
  }
  return url
}

function validStoreUri(value: unknown): string {
  const uri = requiredProtocolString(value)
  if (uri.length > 2048 || uri.startsWith('/') || !/^[A-Za-z0-9/_.-]+$/.test(uri)
    || uri.split('/').some(part => part === '' || part === '.' || part === '..')) {
    throw unconfirmedUpload()
  }
  return uri
}

async function resolveDynamicTarget(url: URL): Promise<readonly string[]> {
  try {
    const addresses = await lookupHostAddresses(url.hostname)
    // This opt-in transport connects directly and pins the resolved address. The
    // generic proxy policy also accepts fake-IP/ULA answers, which would defeat
    // that guarantee, so every address must be strictly public here.
    if (addresses.length === 0 || addresses.some(address => !isPublicIpAddress(address))) throw invalidTarget()
    return [...addresses]
  } catch { throw invalidTarget() }
}

/** Build a socket lookup fixed to addresses already validated for one upload target. */
export function createPinnedUploadLookup(addresses: readonly string[]): LookupFunction {
  if (addresses.length === 0) throw new RangeError('pinned upload lookup requires at least one address')
  const pinned = addresses.map(address => {
    const family = isIP(address)
    if (family !== 4 && family !== 6) throw new RangeError('pinned upload lookup requires IP addresses')
    return { address, family }
  })
  return (_hostname, options, callback) => {
    const answers = pinned.map(answer => ({ ...answer }))
    queueMicrotask(() => {
      if (options.all === true) {
        callback(null, answers)
        return
      }
      const answer = answers[0]!
      callback(null, answer.address, answer.family)
    })
  }
}

interface PinnedUploadFetch {
  readonly fetchFn: DoubaoWorkFetch
  readonly close: () => Promise<void>
}

function createPinnedUploadFetch(origin: URL, addresses: readonly string[]): PinnedUploadFetch {
  // Direct pinned transport: an opt-in upload never falls back to the global
  // fetch pool, which would resolve the dynamic hostname a second time.
  const dispatcher = new Agent({
    allowH2: false,
    connect: { lookup: createPinnedUploadLookup(addresses) },
  })
  const fetchFn = (async (input: Parameters<DoubaoWorkFetch>[0], init?: Parameters<DoubaoWorkFetch>[1]) => {
    const value = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
    if (new URL(value).origin !== origin.origin) {
      throw new TypeError('pinned upload transport origin mismatch')
    }
    return await undiciFetch(value, { ...init, dispatcher } as Parameters<typeof undiciFetch>[1]) as unknown as Response
  }) as DoubaoWorkFetch
  return { fetchFn, close: async () => { await dispatcher.close() } }
}

async function fetchUpload(
  fetchFn: DoubaoWorkFetch,
  url: URL,
  init: RequestInit,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await fetchFn(url.toString(), { ...init, signal, redirect: 'error' })
  } catch (error) {
    if (error instanceof LlmError) throw rebuildUploadError(error)
    throw transportFailure()
  }
}

async function discardBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function readJsonResponse(response: Response, allowErrorStatus = false): Promise<Record<string, unknown>> {
  if (response.headers.has('location') || (!response.ok && !allowErrorStatus)) {
    await discardBody(response)
    throw unconfirmedUpload()
  }
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await discardBody(response)
    throw unconfirmedUpload()
  }
  const body = response.body
  if (body === null) throw unconfirmedUpload()
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => undefined)
        throw unconfirmedUpload()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  let payload: unknown
  try {
    payload = safeJsonParse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, total)))
  } catch {
    if (!response.ok && allowErrorStatus) return {}
    throw unconfirmedUpload()
  }
  if (!isRecord(payload)) {
    if (!response.ok && allowErrorStatus) return {}
    throw unconfirmedUpload()
  }
  return payload
}

function finiteCode(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

function prepareErrorCode(payload: Record<string, unknown>): number | undefined {
  const direct = finiteCode(payload.code) ?? finiteCode(payload.error_code)
  if (direct !== undefined) return direct
  const data = isRecord(payload.data) ? payload.data : undefined
  const biz = data !== undefined && isRecord(data.biz_error) ? data.biz_error : undefined
  return biz === undefined ? undefined : finiteCode(biz.code ?? biz.error_code)
}

function protocolFailed(payload: Record<string, unknown>, allowCode200 = false): boolean {
  const failedCode = (value: unknown): boolean => {
    const code = finiteCode(value)
    return code !== 0 && !(allowCode200 && code === 200)
  }
  for (const key of ['code', 'error_code'] as const) {
    const value = payload[key]
    if (value !== undefined && value !== null && failedCode(value)) return true
  }
  if (payload.success === false || (payload.error !== undefined && payload.error !== null && payload.error !== false)) return true
  const metadata = isRecord(payload.ResponseMetadata) ? payload.ResponseMetadata : undefined
  if (metadata !== undefined && metadata.Error !== undefined && metadata.Error !== null && metadata.Error !== false) return true
  const data = isRecord(payload.data) ? payload.data : undefined
  if (data !== undefined) {
    if (data.success === false) return true
    const biz = isRecord(data.biz_error) ? data.biz_error : undefined
    if (biz !== undefined) {
      const code = biz.code ?? biz.error_code
      if (code !== undefined && code !== null && failedCode(code)) return true
    }
  }
  return false
}

function payloadRetryAfterMs(payload: Record<string, unknown>): number | undefined {
  if (!isRecord(payload.error)) return undefined
  const failure = payload.error.failure
  if (!isRecord(failure)) return undefined
  const retryAfter = finiteCode(failure.providerRetryAfterMs)
  return retryAfter !== undefined && retryAfter >= 0 ? Math.round(retryAfter) : undefined
}

function retryAfterMs(headers: Headers): number | undefined {
  const raw = headers.get('retry-after')
  if (raw === null || raw.trim() === '') return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const date = Date.parse(raw)
  if (!Number.isFinite(date)) return undefined
  return Math.max(0, date - Date.now())
}

function uploadFailure(
  status: number,
  payload: Record<string, unknown>,
  headerRetryAfterMs?: number,
): LlmError {
  const code = prepareErrorCode(payload)
  const effectiveRetryAfterMs = payloadRetryAfterMs(payload) ?? headerRetryAfterMs
  const retryAfter = effectiveRetryAfterMs === undefined || effectiveRetryAfterMs <= 0
    ? {} : { providerRetryAfterMs: effectiveRetryAfterMs }
  if (AUTH_FAILURE_HTTP_STATUSES.includes(status) || code === LOGIN_EXPIRED_CODE) {
    return new LlmError(UPLOAD_AUTH_MESSAGE, 'AUTH', { status: 401 })
  }
  if (status === 429) {
    const error = new LlmError(UPLOAD_RATE_LIMIT_MESSAGE, 'RATE_LIMIT', { status: 429, ...retryAfter })
    if (effectiveRetryAfterMs === 0) explicitZeroRetryAfterErrors.add(error)
    return error
  }
  if (code === CONTROL_SYSTEM_ERROR_CODE) {
    return new LlmError(UPLOAD_SERVER_MESSAGE, 'SERVER', { status: 502 })
  }
  if (status === 400 || status === 422) return invalidImage()
  if (status >= 500) {
    return new LlmError(`Doubao Work image upload service returned HTTP ${status}.`, 'SERVER', { status })
  }
  return new LlmError('Doubao Work rejected the image upload.', 'PROVIDER_ERROR', { status: status >= 400 ? status : undefined })
}

function parsePreparedUpload(
  payload: Record<string, unknown>,
  status: number,
  headerRetryAfterMs?: number,
): PreparedImageUpload {
  if (status < 200 || status >= 300 || protocolFailed(payload)) {
    throw uploadFailure(status, payload, headerRetryAfterMs)
  }
  const data = isRecord(payload.data) ? payload.data : undefined
  if (data === undefined) throw unconfirmedUpload()
  const uploadOrigin = dynamicOrigin(data.upload_host)
  const serviceId = requiredProtocolString(data.service_id)
  const auth = isRecord(data.upload_auth_token) ? data.upload_auth_token : undefined
  if (auth === undefined) throw unconfirmedUpload()
  const accessKey = requiredProtocolString(auth.access_key)
  const secretKey = requiredProtocolString(auth.secret_key)
  const sessionToken = requiredProtocolString(auth.session_token)
  const regionValue = data.region
  const region = regionValue === undefined || regionValue === null || regionValue === ''
    ? 'cn-north-1' : requiredProtocolString(regionValue)
  if (region.length > 64 || !/^[A-Za-z0-9-]+$/.test(region)) throw unconfirmedUpload()
  return { uploadOrigin, serviceId, accessKey, secretKey, sessionToken, region }
}

function sha256Hex(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex')
}

function hmac(key: string | Buffer, value: string): Buffer {
  return createHmac('sha256', key).update(value).digest()
}

function awsEncode(value: string): string {
  const bytes = Buffer.from(value, 'utf8')
  let encoded = ''
  for (const byte of bytes) {
    const unreserved = (byte >= 48 && byte <= 57) || (byte >= 65 && byte <= 90)
      || (byte >= 97 && byte <= 122) || byte === 45 || byte === 46 || byte === 95 || byte === 126
    encoded += unreserved ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, '0')}`
  }
  return encoded
}

function formatAwsTime(clock: number): string {
  const date = new Date(clock)
  if (!Number.isFinite(date.getTime())) throw unconfirmedUpload()
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z')
}

function signImagexRequest(
  prepared: PreparedImageUpload,
  method: 'GET' | 'POST',
  host: string,
  query: Readonly<Record<string, string>>,
  body: string,
  time: string,
): { query: string; authorization: string } {
  const canonicalQuery = Object.entries(query)
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([name, value]) => `${awsEncode(name)}=${awsEncode(value)}`)
    .join('&')
  const canonicalHeaders = `host:${host}\nx-amz-date:${time}\nx-amz-security-token:${prepared.sessionToken}\n`
  const signedHeaders = 'host;x-amz-date;x-amz-security-token'
  const canonicalRequest = `${method}\n/\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${sha256Hex(body)}`
  const date = time.slice(0, 8)
  const scope = `${date}/${prepared.region}/imagex/aws4_request`
  const text = `AWS4-HMAC-SHA256\n${time}\n${scope}\n${sha256Hex(canonicalRequest)}`
  const dateKey = hmac(`AWS4${prepared.secretKey}`, date)
  const regionKey = hmac(dateKey, prepared.region)
  const serviceKey = hmac(regionKey, 'imagex')
  const signingKey = hmac(serviceKey, 'aws4_request')
  const signature = createHmac('sha256', signingKey).update(text).digest('hex')
  return {
    query: canonicalQuery,
    authorization: `AWS4-HMAC-SHA256 Credential=${prepared.accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  }
}

function uploadAddress(payload: Record<string, unknown>): {
  store: Record<string, unknown>
  uploadHost: string
  storeUri: string
  sessionKey: string
} {
  const result = isRecord(payload.Result) ? payload.Result : undefined
  const address = result !== undefined && isRecord(result.UploadAddress) ? result.UploadAddress : undefined
  if (address === undefined) throw unconfirmedUpload()
  const hosts = address.UploadHosts
  const stores = address.StoreInfos
  const uploadHost = Array.isArray(hosts) ? hosts[0] : undefined
  const store = Array.isArray(stores) && isRecord(stores[0]) ? stores[0] : undefined
  if (store === undefined) throw unconfirmedUpload()
  return {
    store,
    uploadHost: requiredProtocolString(uploadHost),
    storeUri: validStoreUri(store.StoreUri),
    sessionKey: requiredProtocolString(address.SessionKey),
  }
}

async function runImageUpload(
  client: DoubaoWorkClient,
  credentials: DoubaoWorkCredentials,
  input: DoubaoWorkImageInput,
  signal: AbortSignal,
): Promise<DoubaoWorkImageAttachment> {
  const dynamicTargets = new Map<string, PinnedUploadFetch>()
  const closeDynamicTargets: Array<() => Promise<void>> = []
  const dynamicTarget = async (url: URL): Promise<PinnedUploadFetch> => {
    const cached = dynamicTargets.get(url.origin)
    if (cached !== undefined) return cached
    const addresses = await resolveDynamicTarget(url)
    let target: PinnedUploadFetch
    if (client.dynamicFetchFn !== undefined) {
      target = { fetchFn: client.dynamicFetchFn, close: async () => undefined }
    } else {
      target = createPinnedUploadFetch(url, addresses)
      closeDynamicTargets.push(target.close)
    }
    dynamicTargets.set(url.origin, target)
    return target
  }
  try {
    const { bytes, image, name } = validateImage(input)
    const prepareResponse = await client.prepareImageUpload(credentials, signal)
    const preparePayload = await readJsonResponse(prepareResponse, true)
    const prepared = parsePreparedUpload(
      preparePayload, prepareResponse.status, retryAfterMs(prepareResponse.headers),
    )
    const imagexTarget = await dynamicTarget(prepared.uploadOrigin)

    const applyTime = formatAwsTime(client.clock())
    const applySigning = signImagexRequest(prepared, 'GET', prepared.uploadOrigin.host, {
      Action: 'ApplyImageUpload',
      Version: '2018-08-01',
      ServiceId: prepared.serviceId,
      FileSize: String(bytes.length),
      FileExtension: image.extension,
    }, '', applyTime)
    const applyUrl = new URL('/', prepared.uploadOrigin)
    applyUrl.search = applySigning.query
    const applyResponse = await fetchUpload(imagexTarget.fetchFn, applyUrl, {
      method: 'GET',
      headers: {
        'x-amz-date': applyTime,
        'x-amz-security-token': prepared.sessionToken,
        Authorization: applySigning.authorization,
      },
    }, signal)
    const applyPayload = await readJsonResponse(applyResponse, true)
    if (!applyResponse.ok || protocolFailed(applyPayload, true)) {
      throw uploadFailure(applyResponse.status, applyPayload, retryAfterMs(applyResponse.headers))
    }
    const applied = uploadAddress(applyPayload)
    const tosOrigin = dynamicOrigin(applied.uploadHost)
    const tosTarget = await dynamicTarget(tosOrigin)
    const tosUrl = new URL(`/upload/v1/${applied.storeUri}`, tosOrigin)
    const uploadAuth = requiredProtocolString(applied.store.Auth)
    const crc = (crc32(bytes) >>> 0).toString(16).padStart(8, '0')
    let tosPayload: Record<string, unknown>
    try {
      const tosResponse = await fetchUpload(tosTarget.fetchFn, tosUrl, {
        method: 'POST',
        headers: {
          Authorization: uploadAuth,
          'Content-CRC32': crc,
          'Content-Type': 'application/octet-stream',
        },
        body: bytes as unknown as RequestInit['body'],
      }, signal)
      tosPayload = await readJsonResponse(tosResponse)
    } catch {
      throw unconfirmedUpload()
    }
    if (finiteCode(tosPayload.code) !== 2000) throw unconfirmedUpload()

    const commitTime = formatAwsTime(client.clock())
    const commitBody = JSON.stringify({ SessionKey: applied.sessionKey })
    const commitSigning = signImagexRequest(prepared, 'POST', prepared.uploadOrigin.host, {
      Action: 'CommitImageUpload',
      Version: '2018-08-01',
      ServiceId: prepared.serviceId,
    }, commitBody, commitTime)
    const commitUrl = new URL('/', prepared.uploadOrigin)
    commitUrl.search = commitSigning.query
    let committed: Record<string, unknown>
    try {
      const commitResponse = await fetchUpload(imagexTarget.fetchFn, commitUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-amz-date': commitTime,
          'x-amz-security-token': prepared.sessionToken,
          Authorization: commitSigning.authorization,
        },
        body: commitBody,
      }, signal)
    committed = await readJsonResponse(commitResponse)
  } catch {
    throw unconfirmedUpload()
  }
  if (protocolFailed(committed)) throw unconfirmedUpload()
  const result = isRecord(committed.Result) ? committed.Result : undefined
    const first = result !== undefined && Array.isArray(result.Results) && isRecord(result.Results[0])
      ? result.Results[0] : undefined
    if (first === undefined || finiteCode(first.UriStatus) !== 2000) throw unconfirmedUpload()
    const uri = validStoreUri(first.Uri)
    return {
      type: 1,
      identifier: client.nextImageIdentifier(),
      image: {
        name,
        uri,
        image_ori: { url: '', width: image.width, height: image.height, format: '', url_formats: {} },
      },
      parse_state: 0,
      review_state: 1,
      upload_status: 1,
      progress: 100,
      src: '',
    }
  } finally {
    await Promise.allSettled(closeDynamicTargets.map(close => close()))
  }
}

/** Upload one image through the account-scoped client without retrying it. */
export async function uploadDoubaoWorkImage(
  client: DoubaoWorkClient,
  credentials: DoubaoWorkCredentials,
  input: DoubaoWorkImageInput,
  callerSignal?: AbortSignal,
): Promise<DoubaoWorkImageAttachment> {
  if (callerSignal?.aborted) throw new LlmError('Doubao Work image upload was cancelled.', 'ABORTED')
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => { timedOut = true; controller.abort() }, IMAGE_UPLOAD_TIMEOUT_MS)
  const signal = callerSignal === undefined ? controller.signal : AbortSignal.any([callerSignal, controller.signal])
  try {
    return await runImageUpload(client, credentials, input, signal)
  } catch (error) {
    if (callerSignal?.aborted) throw new LlmError('Doubao Work image upload was cancelled.', 'ABORTED')
    if (timedOut) throw new LlmError('Doubao Work image upload timed out.', 'TIMEOUT')
    if (error instanceof LlmError) throw rebuildUploadError(error)
    throw transportFailure()
  } finally {
    clearTimeout(timer)
  }
}

function validUploadStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value : undefined
}

function validUploadRetryAfter(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

function safeUploadMessage(error: LlmError, code: string): string {
  if (SAFE_UPLOAD_MESSAGES.has(error.message)
    || /^Doubao Work image upload service returned HTTP [1-5][0-9]{2}\.$/.test(error.message)) {
    return error.message
  }
  switch (code) {
    case 'AUTH': return UPLOAD_AUTH_MESSAGE
    case 'RATE_LIMIT': return UPLOAD_RATE_LIMIT_MESSAGE
    case 'SERVER': return UPLOAD_SERVER_MESSAGE
    case 'TRANSPORT': return UPLOAD_TRANSPORT_MESSAGE
    case 'ABORTED': return 'Doubao Work image upload was cancelled.'
    case 'TIMEOUT': return 'Doubao Work image upload timed out.'
    case 'INVALID_REQUEST': return UPLOAD_INVALID_MESSAGE
    default: return UPLOAD_FAILED_MESSAGE
  }
}

/** Rebuild at the upload boundary so no upstream transport cause or foreign field escapes. */
function rebuildUploadError(error: LlmError): LlmError {
  const rawCode = error.code
  const code = typeof rawCode === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(rawCode) ? rawCode : 'PROVIDER_ERROR'
  const candidate = error as unknown as { status?: unknown; providerRetryAfterMs?: unknown; failure?: unknown }
  const failure = isRecord(candidate.failure) ? candidate.failure : {}
  const status = validUploadStatus(candidate.status) ?? validUploadStatus(failure.status)
  const providerRetryAfterMs = validUploadRetryAfter(candidate.providerRetryAfterMs)
    ?? validUploadRetryAfter(failure.providerRetryAfterMs)
  const rebuilt = new LlmError(safeUploadMessage(error, code), code, {
    ...(status === undefined ? {} : { status }),
    ...(providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs }),
  })
  if (explicitZeroRetryAfterErrors.has(error)) explicitZeroRetryAfterErrors.add(rebuilt)
  return rebuilt
}
