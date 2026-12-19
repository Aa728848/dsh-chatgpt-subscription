import {
  SUB2API_DEFAULT_BASE_URL,
  SUB2API_PROVIDER_ID,
  SUB2API_PROVIDER_NAME,
} from '../../../shared/sub2api-contracts.ts'

export const PROVIDER_ID = SUB2API_PROVIDER_ID
export const PROVIDER_NAME = SUB2API_PROVIDER_NAME
export const SUB2API_DEFAULT_ORIGIN = SUB2API_DEFAULT_BASE_URL

/** Paths documented by the Sub2API gateway; `/v1` is part of each path, not the account URL. */
export const SUB2API_MODELS_PATH = '/v1/models'
export const SUB2API_CHAT_PATH = '/v1/chat/completions'
export const SUB2API_IMAGES_PATH = '/v1/images/generations'
export const SUB2API_IMAGE_EDITS_PATH = '/v1/images/edits'

export const SUB2API_USER_AGENT = 'dsh-sub2api/1.0.0'
export const SUB2API_CATALOG_TTL_MS = 5 * 60_000
export const SUB2API_COOLDOWN_MS = 60_000
export const SUB2API_MAX_REQUEST_IMAGE_BYTES = 32 * 1024 * 1024
/** Whole-request budget for serialized inline audio; oldest recordings are omitted first. */
export const SUB2API_MAX_REQUEST_AUDIO_BYTES = 256 * 1024 * 1024

/** Remove a credential echoed by an upstream error before it reaches a DTO or a log. */
export function sub2ApiSafeDetail(value: unknown, apiKey?: string, limit = 1000): string {
  const text = value instanceof Error ? value.message : String(value)
  return (apiKey !== undefined && apiKey !== '' ? text.replaceAll(apiKey, '[REDACTED]') : text).slice(0, limit)
}

export function sub2ApiHeaders(apiKey: string, json = true): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    accept: 'application/json',
    ...(json ? { 'content-type': 'application/json' } : {}),
    'user-agent': SUB2API_USER_AGENT,
  }
}
