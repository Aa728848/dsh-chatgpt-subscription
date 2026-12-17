import { gzip } from 'node:zlib'
import { boundedDiagnostic } from './context-budget-fetch.ts'
import { zstdCompressLevel1, type ZstdCompressor } from './zstd-compression.ts'

export type RequestContentEncoding = 'zstd' | 'gzip'
export const REQUEST_COMPRESSION_MIN_BYTES = 4_096
export const REQUEST_COMPRESSION_DISABLE_MS = 30 * 60_000
export const ZSTD_REQUEST_MIN_BYTES = REQUEST_COMPRESSION_MIN_BYTES
export const ZSTD_REQUEST_DISABLE_MS = REQUEST_COMPRESSION_DISABLE_MS

export interface WireRequestBody {
  readonly body: string | Uint8Array
  readonly compressed: boolean
  readonly originalBytes: number
  readonly sentBytes: number
}
export type ZstdWireBody = WireRequestBody

export interface RequestCompressorOptions {
  env?: NodeJS.ProcessEnv
  now?: () => number
  compress?: ZstdCompressor
  endpointKey?: (url: string) => string
  minBytes?: number
  maxBytes?: number
  maxRatio?: number
}
export type ZstdRequestCompressorOptions = RequestCompressorOptions

export interface RequestFetchOptions {
  isTarget: (url: string, init: RequestInit) => boolean
  isRejection?: (status: number, text: string) => boolean
}
export type ZstdRequestFetchOptions = RequestFetchOptions

export function gzipCompressLevel6(input: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    gzip(input, { level: 6 }, (error, result) => error === null ? resolve(result) : reject(error))
  })
}

function defaultEndpointKey(url: string): string {
  try {
    const parsed = new URL(url)
    return parsed.origin + parsed.pathname
  } catch {
    return url
  }
}

const ENCODING_REJECTION = new RegExp([
  'content[-_ ]?encoding',
  'unsupported\\s+(?:content[\\s_-]+)?encoding',
  '(?:unsupported|unrecognized|unknown|invalid)\\s+(?:content[\\s_-]+)?(?:zstd|gzip|deflate)(?:\\s+encoding)?',
  '(?:zstd|gzip|deflate)(?:\\s+encoding)?\\s+(?:is\\s+)?(?:not supported|unsupported|not implemented)',
  'encoding\\s+(?:is\\s+)?(?:not supported|unsupported|unrecognized|unknown|invalid|not implemented)',
  '(?:does not support|does not accept)\\s+(?:the\\s+)?(?:content[\\s-]+)?(?:encoding|zstd|gzip|deflate)',
].join('|'), 'iu')

/** True only for a response that explicitly identifies the request encoding as unsupported. */
export function isRequestEncodingRejection(status: number, text: string): boolean {
  if (status === 415) return true
  if (status !== 400) return false
  return ENCODING_REJECTION.test(text)
}

/** Per-endpoint request-body compression with an environment kill switch and cooldown. */
export class EncodedRequestCompressor {
  readonly encoding: RequestContentEncoding
  private readonly envKey: string
  private readonly env: NodeJS.ProcessEnv
  private readonly now: () => number
  private readonly compress: ZstdCompressor
  private readonly endpointKey: (url: string) => string
  private readonly minBytes: number
  private readonly maxBytes: number
  private readonly maxRatio: number
  private readonly disabledUntil = new Map<string, number>()

  constructor(envKey: string, encoding: RequestContentEncoding, compress: ZstdCompressor, options: RequestCompressorOptions = {}) {
    this.envKey = envKey
    this.encoding = encoding
    this.env = options.env ?? process.env
    this.now = options.now ?? (() => Date.now())
    this.compress = options.compress ?? compress
    this.endpointKey = options.endpointKey ?? defaultEndpointKey
    this.minBytes = options.minBytes ?? REQUEST_COMPRESSION_MIN_BYTES
    this.maxBytes = options.maxBytes ?? Number.POSITIVE_INFINITY
    this.maxRatio = options.maxRatio ?? Number.POSITIVE_INFINITY
  }

  isDisabled(url: string): boolean {
    const key = this.endpointKey(url)
    const until = this.disabledUntil.get(key)
    if (until === undefined) return false
    if (this.now() < until) return true
    this.disabledUntil.delete(key)
    return false
  }

  disable(url: string): void {
    const now = this.now()
    for (const [key, until] of this.disabledUntil) {
      if (now >= until) this.disabledUntil.delete(key)
    }
    this.disabledUntil.set(this.endpointKey(url), now + REQUEST_COMPRESSION_DISABLE_MS)
  }

  async encode(encodedBody: string, url: string): Promise<WireRequestBody> {
    const originalBytes = Buffer.byteLength(encodedBody, 'utf8')
    const identity: WireRequestBody = { body: encodedBody, compressed: false, originalBytes, sentBytes: originalBytes }
    if (this.env[this.envKey] === '0'
      || originalBytes < this.minBytes
      || originalBytes > this.maxBytes
      || this.isDisabled(url)) return identity
    try {
      const compressed = await this.compress(Buffer.from(encodedBody, 'utf8'))
      if (compressed.byteLength >= originalBytes || originalBytes > compressed.byteLength * this.maxRatio) return identity
      return {
        body: new Uint8Array(compressed.buffer, compressed.byteOffset, compressed.byteLength),
        compressed: true,
        originalBytes,
        sentBytes: compressed.byteLength,
      }
    } catch {
      return identity
    }
  }
}

/** zstd level 1 for large JSON bodies; retains the original constructor surface used by existing wrappers. */
export class ZstdRequestCompressor extends EncodedRequestCompressor {
  constructor(envKey: string, options: ZstdRequestCompressorOptions = {}) {
    super(envKey, 'zstd', options.compress ?? zstdCompressLevel1, options)
  }
}

/** gzip level 6 for upstreams that accept gzip request encoding but not zstd. */
export class GzipRequestCompressor extends EncodedRequestCompressor {
  constructor(envKey: string, options: RequestCompressorOptions = {}) {
    super(envKey, 'gzip', options.compress ?? gzipCompressLevel6, options)
  }
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input
  if (input instanceof URL) return input.toString()
  return input.url
}

/** Compress only selected POST string bodies; retry identity once when the upstream refuses the encoding. */
export function fetchWithEncodedRequestCompression(
  fetchFn: typeof fetch,
  compressor: EncodedRequestCompressor,
  options: RequestFetchOptions,
): typeof fetch {
  return async (input, init) => {
    if (init?.method?.toUpperCase() !== 'POST' || typeof init.body !== 'string') return fetchFn(input, init)
    const url = requestUrl(input)
    if (!options.isTarget(url, init)) return fetchFn(input, init)
    const originalHeaders = new Headers(init.headers)
    if (originalHeaders.has('content-encoding')) return fetchFn(input, init)
    const wire = await compressor.encode(init.body, url)
    if (!wire.compressed) return fetchFn(input, init)
    // The encoded length differs from the original JSON; let fetch calculate it.
    originalHeaders.delete('content-length')
    originalHeaders.set('content-encoding', compressor.encoding)
    const response = await fetchFn(input, { ...init, headers: originalHeaders, body: wire.body })
    if (response.status !== 400 && response.status !== 415) return response
    const detail = response.status === 400 ? await boundedDiagnostic(response) : ''
    if (!(options.isRejection ?? isRequestEncodingRejection)(response.status, detail)) return response
    compressor.disable(url)
    await response.body?.cancel().catch(() => undefined)
    return fetchFn(input, init)
  }
}

export function fetchWithZstdRequestCompression(
  fetchFn: typeof fetch,
  compressor: ZstdRequestCompressor,
  options: RequestFetchOptions = { isTarget: () => true },
): typeof fetch {
  return fetchWithEncodedRequestCompression(fetchFn, compressor, options)
}
