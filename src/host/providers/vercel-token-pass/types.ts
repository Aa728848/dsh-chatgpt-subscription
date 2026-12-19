import { createHash } from 'node:crypto'
import {
  VERCEL_TOKEN_PASS_PROVIDER_ID,
  VERCEL_TOKEN_PASS_PROVIDER_NAME,
} from '../../../shared/vercel-token-pass-contracts.ts'

export const PROVIDER_ID = VERCEL_TOKEN_PASS_PROVIDER_ID
export const PROVIDER_NAME = VERCEL_TOKEN_PASS_PROVIDER_NAME
export const VERCEL_AI_GATEWAY_BASE_URL = 'https://ai-gateway.vercel.sh/v1'
export const VERCEL_AI_GATEWAY_CHAT_URL = VERCEL_AI_GATEWAY_BASE_URL + '/chat/completions'
export const VERCEL_AI_GATEWAY_MODELS_URL = VERCEL_AI_GATEWAY_BASE_URL + '/models'
export const VERCEL_TOKEN_PASS_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'
export const VERCEL_TOKEN_PASS_DEFAULT_CACHE_TTL_MS = 5 * 60_000
export const VERCEL_TOKEN_PASS_DEEPSEEK_CACHE_TTL_MS = 60 * 60_000

export function vercelTokenPassHeaders(apiKey: string, sessionId?: string): Record<string, string> {
  const affinity = sessionId === undefined || sessionId.trim() === ''
    ? undefined
    : 'dsh-' + createHash('sha256').update(PROVIDER_ID + '\0' + sessionId).digest('hex').slice(0, 32)
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': VERCEL_TOKEN_PASS_USER_AGENT,
    ...(affinity === undefined ? {} : { 'x-session-affinity': affinity }),
  }
}
