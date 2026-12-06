import { describe, expect, it } from 'vitest'
import { accountPoolEn, accountPoolZh, type AccountPoolLabels } from '../../src/client/common/account-pool-labels.ts'
import { en as chatgptEn, zh as chatgptZh } from '../../src/client/providers/codex-chatgpt/locales.ts'
import { en as claudeEn, zh as claudeZh } from '../../src/client/providers/claude/locales.ts'
import { en as commandCodeEn, zh as commandCodeZh } from '../../src/client/providers/command-code/locales.ts'
import { en as kimiEn, zh as kimiZh } from '../../src/client/providers/kimi-code/locales.ts'
import { en as minimaxEn, zh as minimaxZh } from '../../src/client/providers/minimax-code/locales.ts'
import { en as ollamaEn, zh as ollamaZh } from '../../src/client/providers/ollama/locales.ts'

/**
 * Shared quota labels must keep the card's markup order and placeholders.
 * A tab may reword them through its locale spread, but a same-named key on its
 * own page can shadow the shared label and leave `{percent}` uninterpolated.
 */
const SHARED_QUOTA_KEYS = [
  'accountQuota',
  'quotaNone',
  'quotaSnapshot',
  'quotaResets',
  'quotaExhausted',
  'quotaWindow',
  'quotaUsed',
  'quotaFactsScope',
] as const satisfies readonly (keyof AccountPoolLabels)[]

/** Cooldown labels follow the same spread-and-override rule as quota labels. */
const SHARED_COOLDOWN_KEYS = [
  'cooldownLeft',
  'cooldownRemaining',
  'cooldownRemainingSeconds',
] as const satisfies readonly (keyof AccountPoolLabels)[]

const SHARED_KEYS = [...SHARED_QUOTA_KEYS, ...SHARED_COOLDOWN_KEYS]

/**
 * Tabs that spread the shared locale set; others keep labels module-private so
 * their entries cannot shadow a shared label.
 */
const TABS: Record<string, { zh: Record<string, string>; en: Record<string, string> }> = {
  chatgpt: { zh: chatgptZh, en: chatgptEn },
  claude: { zh: claudeZh, en: claudeEn },
  'command-code': { zh: commandCodeZh, en: commandCodeEn },
  'kimi-code': { zh: kimiZh, en: kimiEn },
  'minimax-code': { zh: minimaxZh, en: minimaxEn },
  ollama: { zh: ollamaZh, en: ollamaEn },
}

describe('shared account-pool labels', () => {
  it('are present in every tab, in both locales', () => {
    for (const [tab, dicts] of Object.entries(TABS)) {
      for (const [locale, dict] of Object.entries(dicts)) {
        for (const key of SHARED_KEYS) {
          expect(dict[key], `${tab}/${locale} is missing the shared label "${key}"`).toBeTruthy()
        }
      }
    }
  })

  it('are never shadowed by a tab-local key of the same name', () => {
    for (const [tab, dicts] of Object.entries(TABS)) {
      for (const [locale, dict] of Object.entries(dicts)) {
        const shared = locale === 'zh' ? accountPoolZh : accountPoolEn
        for (const key of SHARED_KEYS) {
          expect(
            dict[key],
            `${tab}/${locale} redefines the shared label "${key}"; the shared card would render its wording`,
          ).toBe(shared[key])
        }
      }
    }
  })
})
