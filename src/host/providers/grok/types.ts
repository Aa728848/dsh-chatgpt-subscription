/** Host-only constants for the Grok line, sourced in docs/grok-line-plan.md. */
import { GROK_PROVIDER_ID, GROK_PROVIDER_NAME } from '../../../shared/grok-contracts.ts'

export const PROVIDER_ID = GROK_PROVIDER_ID
export const PROVIDER_NAME = GROK_PROVIDER_NAME

export const GROK_OAUTH_ISSUER = 'https://auth.x.ai'
export const GROK_OAUTH_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
export const GROK_OAUTH_REFERRER = 'grok-build'
export const GROK_OAUTH_SCOPES: readonly string[] = [
  'openid',
  'profile',
  'email',
  'offline_access',
  'grok-cli:access',
  'api:access',
  'conversations:read',
  'conversations:write',
  'workspaces:read',
  'workspaces:write',
]

/** Official Grok Build proxy and public xAI API bases (xai-org/grok-build xai-grok-env). */
export const GROK_BUILD_BASE = 'https://cli-chat-proxy.grok.com/v1'
export const GROK_PUBLIC_API_BASE = 'https://api.x.ai/v1'
/** Pinned against the Grok Build release that documents these headers; sent only to the subscription proxy. */
/** xai-org/grok-build xai-grok-version/Cargo.toml, lockstepped CLI version 1.0.45. */
export const GROK_BUILD_CLIENT_VERSION = '1.0.45'
export const GROK_BUILD_TOKEN_AUTH = 'xai-grok-cli'
export const GROK_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function grokChatCompletionsUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/chat/completions'
}
export function grokModelsUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/models'
}
export function grokResponsesUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/responses'
}
export function grokImagesUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/images/generations'
}
export function grokImageEditsUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/images/edits'
}
export function grokVideosUrl(subscription: boolean): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/videos/generations'
}
export function grokVideoUrl(subscription: boolean, requestId: string): string {
  return (subscription ? GROK_BUILD_BASE : GROK_PUBLIC_API_BASE) + '/videos/' + encodeURIComponent(requestId)
}

export interface GrokAuthHeadersInput {
  subscription: boolean
  token: string
  conversationId?: string
  model?: string
}

export function grokHeaders(input: GrokAuthHeadersInput): Record<string, string> {
  const headers: Record<string, string> = {
    authorization: 'Bearer ' + input.token,
    'content-type': 'application/json',
    'user-agent': GROK_USER_AGENT,
  }
  if (input.subscription) {
    headers['x-xai-token-auth'] = GROK_BUILD_TOKEN_AUTH
    headers['x-grok-client-version'] = GROK_BUILD_CLIENT_VERSION
    headers['x-grok-client-identifier'] = 'dsh-chatgpt-subscription'
    headers['x-grok-agent-id'] = 'dsh-chatgpt-subscription'
    if (input.model !== undefined && input.model !== '') headers['x-grok-model-override'] = input.model
  }
  // xAI recommends a stable conversation id for server affinity; the body equivalent is
  // `prompt_cache_key` on the Responses API. Chat Completions uses this header.
  if (input.conversationId !== undefined && input.conversationId !== '') {
    headers['x-grok-conv-id'] = input.conversationId
    headers['x-grok-session-id'] = input.conversationId
  }
  return headers
}

export const GROK_DOCS_URL = 'https://docs.x.ai/developers'
export const GROK_BUILD_URL = 'https://x.ai/cli'
export const GROK_CONSOLE_URL = 'https://console.x.ai'
