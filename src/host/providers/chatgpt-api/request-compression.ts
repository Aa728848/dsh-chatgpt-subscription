import { ZstdRequestCompressor, fetchWithZstdRequestCompression, type ZstdRequestCompressorOptions } from '../../common/zstd-request-compression.ts'

export const CHATGPT_API_REQUEST_COMPRESSION_ENV = 'DSH_CHATGPT_API_REQUEST_COMPRESSION'
export type ChatGptApiRequestCompressorOptions = ZstdRequestCompressorOptions

export class ChatGptApiRequestCompressor extends ZstdRequestCompressor {
  constructor(options: ChatGptApiRequestCompressorOptions = {}) {
    super(CHATGPT_API_REQUEST_COMPRESSION_ENV, { minBytes: 4_096, maxBytes: 128 * 1024 * 1024, maxRatio: 100, ...options })
  }
}

/** OpenAI documents zstd request compression for POST /v1/responses on its official API host. */
export function isChatGptApiCompressionEndpoint(url: string): boolean {
  try {
    const parsed = new URL(url)
    return parsed.hostname === 'api.openai.com' && parsed.pathname.replace(/\/+$/u, '').endsWith('/v1/responses')
  } catch {
    return false
  }
}

export function fetchWithChatGptApiRequestCompression(
  fetchFn: typeof fetch,
  compressor: ChatGptApiRequestCompressor,
): typeof fetch {
  return fetchWithZstdRequestCompression(fetchFn, compressor, { isTarget: url => isChatGptApiCompressionEndpoint(url) })
}
