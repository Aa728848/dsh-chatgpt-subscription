import {
  ZstdRequestCompressor,
  fetchWithZstdRequestCompression,
  type ZstdRequestCompressorOptions,
} from '../../common/zstd-request-compression.ts'

export const SUB2API_REQUEST_COMPRESSION_ENV = 'DSH_SUB2API_REQUEST_COMPRESSION'
export type Sub2ApiRequestCompressorOptions = ZstdRequestCompressorOptions

/** Sub2API rejects compressed bodies that decompress beyond 64 MiB; larger originals stay identity. */
export const SUB2API_REQUEST_COMPRESSION_MAX_ORIGINAL_BYTES = 64 * 1024 * 1024

export function sub2ApiCompressionEndpointKey(url: string): string {
  try {
    const parsed = new URL(url)
    const path = parsed.pathname.replace(/\/+$/u, '')
    const gemini = path.indexOf('/v1beta/models/')
    return parsed.origin + (gemini >= 0 ? path.slice(0, gemini) + '/v1beta/models' : path)
  } catch {
    return url
  }
}

export class Sub2ApiRequestCompressor extends ZstdRequestCompressor {
  constructor(options: Sub2ApiRequestCompressorOptions = {}) {
    super(SUB2API_REQUEST_COMPRESSION_ENV, {
      ...options,
      maxBytes: options.maxBytes ?? SUB2API_REQUEST_COMPRESSION_MAX_ORIGINAL_BYTES,
      endpointKey: options.endpointKey ?? sub2ApiCompressionEndpointKey,
    })
  }
}

/** Model-generation routes whose JSON bodies Sub2API can decompress before routing. */
export function isSub2ApiLlmEndpoint(url: string): boolean {
  try {
    const path = new URL(url).pathname.replace(/\/+$/u, '')
    return path.endsWith('/v1/responses')
      || path.endsWith('/v1/messages')
      || path.endsWith('/v1/chat/completions')
      || /\/v1beta\/models\/[^/]+:streamGenerateContent$/u.test(path)
  } catch {
    return false
  }
}

/** Compress large Sub2API model POST bodies; model lists, media edits and multipart stay untouched. */
export function fetchWithSub2ApiRequestCompression(
  fetchFn: typeof fetch,
  compressor: Sub2ApiRequestCompressor,
): typeof fetch {
  return fetchWithZstdRequestCompression(fetchFn, compressor, { isTarget: url => isSub2ApiLlmEndpoint(url) })
}
