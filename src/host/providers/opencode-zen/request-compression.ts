import { GzipRequestCompressor, fetchWithEncodedRequestCompression, type RequestCompressorOptions } from '../../common/zstd-request-compression.ts'

export const OPENCODE_ZEN_REQUEST_COMPRESSION_ENV = 'DSH_OPENCODE_ZEN_REQUEST_COMPRESSION'
export type OpenCodeZenRequestCompressorOptions = RequestCompressorOptions
export class OpenCodeZenRequestCompressor extends GzipRequestCompressor {
  constructor(options: OpenCodeZenRequestCompressorOptions = {}) { super(OPENCODE_ZEN_REQUEST_COMPRESSION_ENV, options) }
}

/** OpenCode's official changelog reports gzip-compressed request bodies accepted by its hosted endpoints. */
export function isOpenCodeZenCompressionEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/\/+$/u, '')
    return parsed.origin === 'https://opencode.ai' && (
      path === '/zen/v1/chat/completions' || path === '/zen/v1/responses' || path === '/zen/messages'
    )
  } catch { return false }
}

export function fetchWithOpenCodeZenRequestCompression(fetchFn: typeof fetch, compressor: OpenCodeZenRequestCompressor): typeof fetch {
  return fetchWithEncodedRequestCompression(fetchFn, compressor, { isTarget: url => isOpenCodeZenCompressionEndpoint(url) })
}
