import { randomUUID } from 'node:crypto'
import { expect, test } from 'vitest'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-compaction-basic'
import { KimiCodeAccountPool } from '../../src/host/providers/kimi-code/account-pool.ts'
import { KimiCodeAdapter } from '../../src/host/providers/kimi-code/adapter.ts'
import { sessionCacheState } from '../../src/host/providers/kimi-code/session-cache-state.ts'
import { FileCredentialStore } from '../../src/host/providers/kimi-code/token-store.ts'

// Explicit opt-in: both calls consume the selected account's allowance.
test.runIf(process.env.PROBE_KIMI_COMPACTION === '1')('compares live Kimi main and immediate summary usage', async () => {
  const store = new FileCredentialStore()
  const pool = new KimiCodeAccountPool({ store })
  const adapter = new KimiCodeAdapter(store, undefined, undefined, {}, pool)
  const sessionId = randomUUID()
  const text = (value: string) => ({ role: 'user', content: [{ type: 'text', text: value }] })
  const history = [text(sessionId + '\n' + Array.from({ length: 1600 }, (_, n) => `Record ${n}: online.`).join('\n'))]
  const main = { provider: 'kimi-code', model: process.env.PROBE_MODEL ?? 'k3.1-pro', sessionId,
    messages: [...history, text('Answer OK.')], maxTokens: 256,
    tools: [{ name: 'noop', description: 'No action', parameters: { type: 'object', properties: {} } }],
  } as unknown as GenerateOptions
  const summary = { ...main, purpose: 'compaction', maxTokens: 512,
    messages: [...main.messages, text('Summarize the records in one sentence.')],
  } as GenerateOptions
  for (const request of [main, summary]) {
    for await (const _chunk of adapter.stream(request)) { /* drain without logging content */ }
  }
  const record = sessionCacheState.read(sessionId)
  const a = record?.recentRequests?.at(-1)
  const b = record?.auxiliaryRequests?.at(-1)
  console.log({ mainHash: a?.prefix?.hash, summaryHash: b?.prefix?.hash, difference: b?.prefix?.difference,
    accountChanged: b?.accountChanged, main: a?.usage, compaction: b?.usage })
  expect(a?.accountId).toBeDefined()
  expect(b?.accountId === a?.accountId).toBe(true)
  expect(b?.prefix?.difference).toBe('stable')
  expect(b?.usage?.cacheReadTokens).toBeGreaterThan(0)
})
