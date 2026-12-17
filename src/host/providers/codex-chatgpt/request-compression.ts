import { ZstdRequestCompressor, fetchWithZstdRequestCompression, type ZstdRequestCompressorOptions } from '../../common/zstd-request-compression.ts'

export const CODEX_REQUEST_COMPRESSION_ENV = 'DSH_CODEX_REQUEST_COMPRESSION'
export type CodexRequestCompressorOptions = ZstdRequestCompressorOptions

export class CodexRequestCompressor extends ZstdRequestCompressor {
  constructor(options: CodexRequestCompressorOptions = {}) {
    super(CODEX_REQUEST_COMPRESSION_ENV, { minBytes: 4_096, maxBytes: 128 * 1024 * 1024, maxRatio: 100, ...options })
  }
}

/** Codex CLI compresses streaming HTTP requests to the Codex backend with zstd. */
export function isCodexCompressionEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.hostname === 'chatgpt.com' && parsed.pathname.replace(/\/+$/u, '') === '/backend-api/codex/responses'
  } catch {
    return false
  }
}

export function fetchWithCodexRequestCompression(
  fetchFn: typeof fetch,
  compressor: CodexRequestCompressor,
): typeof fetch {
  return fetchWithZstdRequestCompression(fetchFn, compressor, { isTarget: url => isCodexCompressionEndpoint(url) })
}
