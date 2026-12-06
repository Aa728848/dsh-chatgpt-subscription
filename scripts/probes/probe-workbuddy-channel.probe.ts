/**
 * Whether the international gateway requires the conversation header group, and what `11128`
 * means on this account. Compares identity-only, conversation-header, and user-first-history
 * requests, printing which path answers 400 `conversation id missing` or 200. Reads a live
 * credential and sends one-token requests; never runs in CI. Run: npx vitest run --config
 * vitest.probe.config.ts scripts/probes/probe-workbuddy-channel.probe.ts
 */
import { test } from 'vitest'
import { ProxyManager } from '../../src/host/infra/network/proxy-manager.ts'
import { scanCredentials } from '../../src/host/providers/workbuddy/token-store.ts'
import { workBuddyHeaders } from '../../src/host/providers/workbuddy/client.ts'
import { CHAT_PATH, isIntlDomain } from '../../src/host/providers/workbuddy/types.ts'

const proxy = new ProxyManager({ getPreferences: () => ({ proxyMode: 'auto', customProxyUrl: null }) })
const fetchFn = proxy.createFetch()


const CONVERSATION_HEADERS = [
  'x-conversation-id',
  'x-conversation-request-id',
  'x-conversation-message-id',
  'x-request-id',
  'acp-connection-id',
] as const

const SYSTEM_FIRST = [
  { role: 'system', content: 'You are a helpful assistant.' },
  { role: 'user', content: 'ping' },
]
const USER_FIRST = [{ role: 'user', content: 'ping' }]

test('report the live channel verdict for the conversation header group', async () => {
  const credentials = (await scanCredentials()).find((entry) => isIntlDomain(entry.domain))
  if (credentials === undefined) {
    console.log('no international credential in the auth directory; probe skipped')
    proxy.dispose()
    return
  }

  const post = async (label: string, messages: unknown[], headers: Record<string, string>): Promise<string> => {
    const response = await fetchFn(`${credentials.backend}${CHAT_PATH}`, {
      method: 'POST',
      headers: { ...headers, accept: 'text/event-stream' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages, stream: true, max_tokens: 1 }),
      signal: AbortSignal.timeout(60_000),
    })
    const text = await response.text().catch(() => '')
    const code = /"code"\s*:\s*(\d+)/.exec(text)?.[1] ?? '-'
    const msg = /"msg"\s*:\s*"([^"]*)"/.exec(text)?.[1] ?? '-'
    const verdict = `status=${response.status} code=${code} msg=${msg}`
    console.log(`${label.padEnd(34)} ${verdict}`)
    return verdict
  }

  // The baseline header set is reconstructed by deleting the group off the current
  // builder, so the two differ in exactly the five headers under test.
  const withGroup = workBuddyHeaders(credentials, {}, { sessionId: 'probe-1', product: 'workbuddy', turnKey: 'turn-1' })
  const withoutGroup: Record<string, string> = { ...withGroup }
  for (const name of CONVERSATION_HEADERS) delete withoutGroup[name]

  console.log(`\n===== ${credentials.backend}${CHAT_PATH} =====`)
  const baseline = await post('system-first, pre-fix headers', SYSTEM_FIRST, withoutGroup)
  const fixed = await post('system-first, conversation group', SYSTEM_FIRST, withGroup)
  await post('user-first, pre-fix headers', USER_FIRST, withoutGroup)

  // A second turn of the same session: the scoped ids must repeat, matching the official client.
  const secondTurn = workBuddyHeaders(credentials, {}, { sessionId: 'probe-1', product: 'workbuddy', turnKey: 'turn-2' })
  await post('same session, second turn', SYSTEM_FIRST, secondTurn)
  console.log(`conversation id stable across turns: ${withGroup['x-conversation-id'] === secondTurn['x-conversation-id']}`)
  console.log(`per-request id fresh across turns:   ${withGroup['x-request-id'] !== secondTurn['x-request-id']}`)
  console.log(
    baseline.startsWith('400') && fixed.startsWith('200')
      ? 'VERDICT: the gate is applied to this account — report #56 reproduced.'
      : 'VERDICT: the gate is NOT applied to this account — #56 did not reproduce; the group is alignment only.',
  )

  proxy.dispose()
})
