import {
  EncodedRequestCompressor,
  GzipRequestCompressor,
  ZSTD_REQUEST_DISABLE_MS,
  ZSTD_REQUEST_MIN_BYTES,
  ZstdRequestCompressor,
  fetchWithEncodedRequestCompression,
  isRequestEncodingRejection,
  type ZstdRequestCompressorOptions,
  type ZstdWireBody,
} from '../../common/zstd-request-compression.ts'

export const CLAUDE_API_COMPRESSION_MIN_BYTES = ZSTD_REQUEST_MIN_BYTES
export const CLAUDE_API_COMPRESSION_DISABLE_MS = ZSTD_REQUEST_DISABLE_MS
export type ClaudeApiWireBody = ZstdWireBody
export type ClaudeApiRequestCompressorOptions = ZstdRequestCompressorOptions

export class ClaudeApiRequestCompressor extends ZstdRequestCompressor {
  constructor(options: ClaudeApiRequestCompressorOptions = {}) {
    super('DSH_CLAUDE_API_REQUEST_COMPRESSION', options)
  }
}

export class ClaudeApiGzipRequestCompressor extends GzipRequestCompressor {
  constructor(options: ClaudeApiRequestCompressorOptions = {}) {
    super('DSH_CLAUDE_API_REQUEST_COMPRESSION', options)
  }
}

export const isClaudeApiCompressionRejection = isRequestEncodingRejection

/** Anthropic's first-party endpoint accepts gzip but rejects zstd. */
export function isOfficialClaudeApiHost(baseUrl: string): boolean {
  try {
    return new URL(baseUrl).hostname === 'api.anthropic.com'
  } catch {
    return false
  }
}

function isMessagesEndpoint(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/u, '').endsWith('/v1/messages')
  } catch {
    return false
  }
}

/** Compress only signed Messages POST bodies; official Anthropic uses gzip, custom gateways use zstd. */
export function fetchWithClaudeApiRequestCompression(
  fetchFn: typeof fetch,
  compressor: EncodedRequestCompressor,
): typeof fetch {
  return fetchWithEncodedRequestCompression(fetchFn, compressor, { isTarget: url => isMessagesEndpoint(url) })
}
