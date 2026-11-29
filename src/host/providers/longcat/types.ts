/** Host-only constants for the LongCat line. */
import { LONGCAT_PROVIDER_ID, LONGCAT_PROVIDER_NAME } from '../../../shared/longcat-contracts.ts'

export const PROVIDER_ID = LONGCAT_PROVIDER_ID
export const PROVIDER_NAME = LONGCAT_PROVIDER_NAME

/**
 * LongCat's endpoints (magpie internal/provider/presets.go, `longcat` preset, pinned by
 * internal/provider/longcat_test.go: chat completions and Responses share
 * /openai/v1, Anthropic messages live at /anthropic). The versioned path is used as
 * written: no /v1 is appended twice.
 */
export const LONGCAT_OPENAI_BASE = 'https://api.longcat.chat/openai/v1'
export const LONGCAT_ANTHROPIC_BASE = 'https://api.longcat.chat/anthropic'
export function longcatChatCompletionsUrl(): string {
  return LONGCAT_OPENAI_BASE + '/chat/completions'
}
/** The live listing the line keeps a snapshot of (magpie longcat_test.go answers it). */
export function longcatModelsUrl(): string {
  return LONGCAT_OPENAI_BASE + '/models'
}
export const LONGCAT_KEYS_URL = 'https://longcat.chat/platform/api_keys'
export const LONGCAT_DOCS_URL = 'https://longcat.chat/platform/docs/zh/api-docs'

export const LONGCAT_USER_AGENT = 'dsh-chatgpt-subscription (+https://github.com/Aa728848/dsh-chatgpt-subscription)'

export function longcatHeaders(apiKey: string): Record<string, string> {
  return {
    authorization: 'Bearer ' + apiKey,
    'content-type': 'application/json',
    'user-agent': LONGCAT_USER_AGENT,
  }
}

