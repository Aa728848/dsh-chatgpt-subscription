import {
  COMPOSIO_HELPER_DEFAULT_MODEL,
  COMPOSIO_PROVIDER_ID,
  COMPOSIO_PROVIDER_NAME,
  COMPOSIO_SESSION_USER_ID,
} from '../../../shared/composio-contracts.ts'

export const PROVIDER_ID = COMPOSIO_PROVIDER_ID
export const PROVIDER_NAME = COMPOSIO_PROVIDER_NAME
export const COMPOSIO_API_BASE = 'https://backend.composio.dev/api/v3.1'
export const COMPOSIO_REMOTE_WORKBENCH_SLUG = 'COMPOSIO_REMOTE_WORKBENCH'
export const COMPOSIO_HELPER_MODEL = COMPOSIO_HELPER_DEFAULT_MODEL
export const COMPOSIO_USER_ID = COMPOSIO_SESSION_USER_ID
export const COMPOSIO_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function composioSessionUrl(sessionId?: string): string {
  const base = COMPOSIO_API_BASE + '/tool_router/session'
  return sessionId === undefined ? base : base + '/' + encodeURIComponent(sessionId)
}

export function composioExecuteMetaUrl(sessionId: string): string {
  return composioSessionUrl(sessionId) + '/execute_meta'
}

export function composioHeaders(apiKey: string): Record<string, string> {
  return {
    'x-api-key': apiKey,
    'content-type': 'application/json',
    'user-agent': COMPOSIO_USER_AGENT,
  }
}

export function composioSessionBody(): Record<string, unknown> {
  return { user_id: COMPOSIO_USER_ID, workbench: { enable: true } }
}
