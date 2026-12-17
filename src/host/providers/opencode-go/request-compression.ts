import { GzipRequestCompressor, fetchWithEncodedRequestCompression, type RequestCompressorOptions } from '../../common/zstd-request-compression.ts'

export const OPENCODE_GO_REQUEST_COMPRESSION_ENV = 'DSH_OPENCODE_GO_REQUEST_COMPRESSION'
export type OpenCodeGoRequestCompressorOptions = RequestCompressorOptions
export class OpenCodeGoRequestCompressor extends GzipRequestCompressor {
  constructor(options: OpenCodeGoRequestCompressorOptions = {}) { super(OPENCODE_GO_REQUEST_COMPRESSION_ENV, options) }
}

/** OpenCode's official changelog reports gzip-compressed request bodies accepted by its hosted endpoints. */
export function isOpenCodeGoCompressionEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/\/+$/u, '')
    if (parsed.origin !== 'https://opencode.ai') return false
    return path === '/inference/go/openai/v1/chat/completions'
      || path === '/inference/go/openai/v1/responses'
      || path === '/inference/go/anthropic/v1/messages'
      || /^\/inference\/go\/google\/v1beta\/models\/[^/]+:streamGenerateContent$/u.test(path)
  } catch { return false }
}

export function fetchWithOpenCodeGoRequestCompression(fetchFn: typeof fetch, compressor: OpenCodeGoRequestCompressor): typeof fetch {
  return fetchWithEncodedRequestCompression(fetchFn, compressor, { isTarget: url => isOpenCodeGoCompressionEndpoint(url) })
}
