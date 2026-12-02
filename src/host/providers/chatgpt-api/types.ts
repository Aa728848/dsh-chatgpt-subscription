import {
  CHATGPT_API_PROVIDER_ID,
  CHATGPT_API_PROVIDER_NAME,
} from '../../../shared/chatgpt-api-contracts.ts'

export const PROVIDER_ID = CHATGPT_API_PROVIDER_ID
export const PROVIDER_NAME = CHATGPT_API_PROVIDER_NAME

export const CHATGPT_API_RESPONSES_PATH = '/v1/responses'
export const CHATGPT_API_MODELS_PATH = '/v1/models'
export const CHATGPT_API_CATALOG_TTL_MS = 5 * 60_000
export const CHATGPT_API_MAX_REQUEST_IMAGE_BYTES = 32 * 1024 * 1024
export const CHATGPT_API_DISCOVERY_TIMEOUT_MS = 15_000

/** Remove a credential echoed by an upstream error before truncating its public detail. */
export function chatGptApiSafeDetail(value: unknown, apiKey?: string, limit = 1000): string {
  const text = value instanceof Error ? value.message : String(value)
  return (apiKey !== undefined && apiKey !== '' ? text.replaceAll(apiKey, '[REDACTED]') : text).slice(0, limit)
}
