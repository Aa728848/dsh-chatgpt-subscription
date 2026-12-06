import { describe, expect, it } from 'vitest'
import { CodexAccountPool } from '../../src/host/providers/codex-chatgpt/codex-account-pool.ts'
import { createPlatformTokenStore } from '../../src/host/infra/storage/platform-token-store.ts'
import { LINE_DEFINITIONS, createLineRegistry, type LineAccountSource } from '../../src/host/runtime/widget-board/line-registry.ts'
import type { LineCardData } from '../../src/host/runtime/widget-board/line-contracts.ts'

const ENABLED = process.env.LINE_CARD_PROBE === '1'
const ORIGIN = process.env.LINE_CARD_ORIGIN ?? 'http://127.0.0.1:3080'

function probePools(): Readonly<Record<string, LineAccountSource | undefined>> {
  try {
    return { codex: new CodexAccountPool({ store: createPlatformTokenStore() }) }
  } catch {
    return {}
  }
}

function row(card: LineCardData): string {
  const windows = card.quota === null
    ? 'quota=null'
    : card.quota.windows.length === 0
      ? 'quota.windows=[]'
      : card.quota.windows
        .map((window) => window.label + ' ' + window.usedPercent.toFixed(1) + '%/' + (window.windowMinutes ?? '?') + 'm')
        .join(', ')
  const credits = card.quota?.credits === null || card.quota?.credits === undefined
    ? '-'
    : (card.quota.credits.unlimited ? 'unlimited' : card.quota.credits.balance ?? 'null')
  const accountWindows = card.accounts
    .map((account) => ('windows' in account ? String((account.windows ?? []).length) : '-'))
    .join('/')
  return [
    card.line.padEnd(16),
    'signedIn=' + String(card.signedIn).padEnd(5),
    'plan=' + String(card.planLabel ?? '-').padEnd(18),
    'acct=' + String(card.accountLabel ?? '-').padEnd(22),
    'pool=' + String(card.accounts.length) + '/' + String(card.activeAccountId ?? '-').padEnd(18),
    'acctWindows=' + accountWindows.padEnd(5),
    'credits=' + String(credits).padEnd(10),
    windows,
    card.error === null ? '' : 'ERROR ' + card.error,
  ].join(' ')
}

describe.skipIf(!ENABLED)('line card probe (live host)', () => {
  it('reads every line through the registry', async () => {
    const registry = createLineRegistry({ origin: () => ORIGIN, pools: probePools() })
    const cards: LineCardData[] = []
    for (const definition of LINE_DEFINITIONS) {
      cards.push(await registry.read(definition.id))
    }
    const rows = cards.map(row)
    // Printed as one block so the run output can be pasted into a report.
    console.log('\n' + ['line             | the rest', ...rows].join('\n'))
    expect(cards).toHaveLength(LINE_DEFINITIONS.length)
    for (const card of cards) {
      expect(card.line.length).toBeGreaterThan(0)
      expect(card.label.length).toBeGreaterThan(0)
      // A card always carries a decision, never a throw: an error is allowed,
      // a missing strategy or a non-array account list is not.
      expect(['sequential', 'round-robin', 'sticky']).toContain(card.strategy)
      expect(Array.isArray(card.accounts)).toBe(true)
      if (card.quota !== null) expect(Array.isArray(card.quota.windows)).toBe(true)
      // A row that states a window list states an ARRAY — never a placeholder.
      for (const account of card.accounts) {
        if (!('windows' in account)) continue
        expect(Array.isArray(account.windows)).toBe(true)
      }
    }
  })
})
