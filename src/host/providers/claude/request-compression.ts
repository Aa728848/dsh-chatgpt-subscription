import {
  GzipRequestCompressor,
  fetchWithEncodedRequestCompression,
  type RequestCompressorOptions,
} from '../../common/zstd-request-compression.ts'

export const CLAUDE_REQUEST_COMPRESSION_ENV = 'DSH_CLAUDE_REQUEST_COMPRESSION'
export type ClaudeRequestCompressorOptions = RequestCompressorOptions

export class ClaudeRequestCompressor extends GzipRequestCompressor {
  constructor(options: ClaudeRequestCompressorOptions = {}) {
    super(CLAUDE_REQUEST_COMPRESSION_ENV, options)
  }
}

function isMessagesEndpoint(url: string): boolean {
  try {
    return new URL(url).pathname.replace(/\/+$/u, '').endsWith('/v1/messages')
  } catch {
    return false
  }
}

/** Official Anthropic accepts gzip request bodies but rejects zstd. Compress only Messages POST JSON. */
export function fetchWithClaudeRequestCompression(
  fetchFn: typeof fetch,
  compressor: ClaudeRequestCompressor,
): typeof fetch {
  return fetchWithEncodedRequestCompression(fetchFn, compressor, { isTarget: url => isMessagesEndpoint(url) })
}
