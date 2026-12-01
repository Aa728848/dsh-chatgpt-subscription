import { createHash, randomUUID } from 'node:crypto'
import { OPENCODE_ZEN_PROVIDER_ID, OPENCODE_ZEN_PROVIDER_NAME } from '../../../shared/opencode-zen-contracts.ts'

export const PROVIDER_ID = OPENCODE_ZEN_PROVIDER_ID
export const PROVIDER_NAME = OPENCODE_ZEN_PROVIDER_NAME

// Zen serves the OpenAI-shaped protocols on one host and the Anthropic shape on the
// same host without the /v1 suffix. A catalog-supplied base URL is never trusted:
// only these documented origins receive the user's key.
export const OPENCODE_ZEN_BASE_URL = 'https://opencode.ai/zen/v1'
export const OPENCODE_ZEN_ANTHROPIC_BASE_URL = 'https://opencode.ai/zen'
export const OPENCODE_ZEN_CHAT_URL = OPENCODE_ZEN_BASE_URL + '/chat/completions'
export const OPENCODE_ZEN_RESPONSES_URL = OPENCODE_ZEN_BASE_URL + '/responses'
export const OPENCODE_ZEN_MESSAGES_URL = OPENCODE_ZEN_ANTHROPIC_BASE_URL + '/messages'
export const OPENCODE_ZEN_MODELS_URL = OPENCODE_ZEN_BASE_URL + '/models'
export const OPENCODE_ZEN_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'
export const OPENCODE_ZEN_MAX_REQUEST_IMAGE_BYTES = 12 * 1024 * 1024

export interface OpenCodeZenCredentials {
  /** Absent is a real state: the free models answer without any credential. */
  apiKey: string | null
  authenticatedAt: number
}

/**
 * Without a key the Authorization header is omitted rather than sent empty: an empty
 * bearer is a different request from an anonymous one, and Zen charges them differently.
 */
export function openCodeZenHeaders(credentials: OpenCodeZenCredentials | null, sessionId?: string): Record<string, string> {
  const key = credentials?.apiKey ?? null
  return {
    ...(key === null ? {} : { authorization: 'Bearer ' + key }),
    'content-type': 'application/json',
    'user-agent': OPENCODE_ZEN_USER_AGENT,
    ...(sessionId === undefined ? {} : { 'x-opencode-session': sessionId }),
  }
}

/** Stable per conversation, so a warm prefix keeps its session affinity on both tiers. */
export function openCodeZenSessionId(sessionId: string | undefined): string {
  const source = sessionId === undefined || sessionId.trim() === '' ? randomUUID() : sessionId
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 32)
  return 'ses_dsh_' + digest
}
