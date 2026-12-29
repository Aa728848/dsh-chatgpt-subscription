/**
 * The harness carries no locale, so localized names depend on the client mirror:
 * the browser publishes its locale and this lookup reads it. Unmirrored Hosts
 * use the adapter's neutral English fallback.
 */
import type { HostLocaleKey } from './zh.ts'
import { t } from './t.ts'

const NAME_KEYS: ReadonlyMap<string, HostLocaleKey> = new Map<string, HostLocaleKey>([
  ['codex-chatgpt', 'provider.codex-chatgpt'],
  ['claude-subscription', 'provider.claude'],
  ['workbuddy-subscription', 'provider.workbuddy'],
  ['glm-coding-plan', 'provider.glm-coding-plan'],
  ['minimax-code', 'provider.minimax-code'],
  ['qoder', 'provider.qoder'],
  ['step-code', 'provider.step-code'],
  ['antigravity-acp', 'provider.antigravity-acp'],
  ['aws-quick', 'provider.aws-quick'],
  ['doubao-work', 'provider.doubao-work'],
])

/** Localized provider name, or `fallback` when the id has no translation. */
export function localizedProviderName(providerId: string, fallback: string): string {
  const key = NAME_KEYS.get(providerId)
  return key === undefined ? fallback : t(key)
}
