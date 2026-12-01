/**
 * Does WorkBuddy's chat endpoint feed historical `reasoning_content` to DeepSeek V4.1 Flash?
 *
 * Oracle: `usage.prompt_tokens`. The same tool-loop history is sent three times —
 * without reasoning, with a ~3 KB `reasoning_content` on the assistant turn, and with
 * the same text appended to that turn's `content` as a control. If the field reaches
 * the model, its delta matches the control's; a dropped field adds zero.
 *
 * Safeguards: dry run unless `PROBE_REASONING_REPLAY=1`; one account per region, three
 * requests per region, each capped at PROBE_MAX_TOKENS; no token/uid/path is printed.
 *
 * Run:
 *   PROBE_REASONING_REPLAY=1 npx vitest run --config scripts/vitest.probe.config.ts scripts/probes/probe-workbuddy-reasoning-replay.probe.ts
 */
import { randomUUID } from 'node:crypto'
import { test } from 'vitest'
import { ProxyManager } from '../../src/host/infra/network/proxy-manager.ts'
import { WorkBuddyAccountPool } from '../../src/host/providers/workbuddy/account-pool.ts'
import { workBuddyHeaders } from '../../src/host/providers/workbuddy/client.ts'
import { CHAT_PATH } from '../../src/host/providers/workbuddy/types.ts'
import type { WorkBuddyCredentials } from '../../src/host/providers/workbuddy/token-store.ts'

const PROBE_MODEL = 'deepseek-v4.1-flash'
const PROBE_MAX_TOKENS = 16
const REQUEST_TIMEOUT_MS = 90_000

/** ~3 KB of plain reasoning text; distinctive so no cache or dedup can stand in for it. */
const REASONING = Array.from({ length: 40 }, (_, index) =>
  `Step ${index + 1}: check add tool contract, operands two and two, verify result field sum, note probe marker ${index * 7919 % 1000}.`,
).join(' ')

interface Outcome {
  status: number
  promptTokens: number | null
  cachedTokens: number | null
  error: string | null
}

async function send(fetchFn: typeof fetch, credentials: WorkBuddyCredentials, body: Record<string, unknown>): Promise<Outcome> {
  const response = await fetchFn(`${credentials.backend}${CHAT_PATH}`, {
    method: 'POST',
    headers: workBuddyHeaders(credentials, { accept: 'text/event-stream' }, { sessionId: `probe-${randomUUID()}` }),
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  const raw = await response.text()
  let promptTokens: number | null = null
  let cachedTokens: number | null = null
  let error: string | null = response.ok ? null : raw.slice(0, 160)
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) continue
    const payload = trimmed.slice(5).trim()
    if (payload === '' || payload === '[DONE]') continue
    try {
      const chunk = JSON.parse(payload) as Record<string, unknown>
      if (typeof chunk.error === 'object' && chunk.error !== null) error = JSON.stringify(chunk.error).slice(0, 160)
      const usage = chunk.usage as Record<string, unknown> | undefined
      if (usage !== undefined && usage !== null && typeof usage.prompt_tokens === 'number') {
        promptTokens = usage.prompt_tokens
        const details = usage.prompt_tokens_details as Record<string, unknown> | undefined
        cachedTokens = typeof details?.cached_tokens === 'number' ? details.cached_tokens : cachedTokens
      }
    } catch {
      // A non-JSON data line carries no usage.
    }
  }
  return { status: response.status, promptTokens, cachedTokens, error }
}

const TOOLS = [{
  type: 'function',
  function: {
    name: 'add',
    description: 'Add two numbers.',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  },
}]

type Variant = 'none' | 'reasoning_content' | 'reasoning' | 'content'

function history(variant: Variant): Record<string, unknown>[] {
  const assistant: Record<string, unknown> = {
    role: 'assistant',
    content: variant === 'content' ? REASONING : '',
    tool_calls: [{ id: 'call_probe_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":2}' } }],
  }
  if (variant === 'reasoning_content') assistant.reasoning_content = REASONING
  // vLLM renamed the request field; some gateways only accept the new name.
  if (variant === 'reasoning') assistant.reasoning = REASONING
  return [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: `What is 2 plus 2? Use the add tool. (${randomUUID()})` },
    assistant,
    { role: 'tool', tool_call_id: 'call_probe_1', content: '{"sum":4}' },
    { role: 'user', content: 'Answer with the number only.' },
  ]
}

function line(label: string, outcome: Outcome, base: number | null): string {
  const delta = outcome.promptTokens !== null && base !== null ? outcome.promptTokens - base : null
  return `  ${label.padEnd(20)} status=${outcome.status} prompt_tokens=${outcome.promptTokens ?? '-'}`
    + ` cached=${outcome.cachedTokens ?? '-'} delta=${delta ?? '-'}` + (outcome.error === null ? '' : ` error=${outcome.error}`)
}

test('measure whether WorkBuddy forwards historical reasoning_content for V4.1 Flash', async () => {
  const live = process.env.PROBE_REASONING_REPLAY === '1'
  const proxy = new ProxyManager({ getPreferences: () => ({ proxyMode: 'auto', customProxyUrl: null }) })
  try {
    const pool = new WorkBuddyAccountPool()
    const data = await pool.read()
    console.log('===== workbuddy reasoning replay probe =====')
    console.log(`model: ${PROBE_MODEL}  max_tokens: ${PROBE_MAX_TOKENS}  reasoning chars: ${REASONING.length}`)
    if (!live) {
      console.log('DRY RUN — set PROBE_REASONING_REPLAY=1 to send three short requests per region.')
      return
    }
    const fetchFn = proxy.createFetch()
    for (const region of ['intl', 'cn'] as const) {
      const accounts = data.accounts.filter((entry) => entry.credentials.region === region)
      if (accounts.length === 0) { console.log(`[${region}] no account stored; skipped`); continue }
      const base = { model: PROBE_MODEL, stream: true, stream_options: { include_usage: true }, max_tokens: PROBE_MAX_TOKENS, tools: TOOLS }
      // Credits are per account: walk the region's accounts until one answers the baseline.
      let credentials: WorkBuddyCredentials | undefined
      let none: Outcome | undefined
      for (const account of accounts) {
        const candidate = await pool.getFreshCredential(account.id, fetchFn)
        const outcome = await send(fetchFn, candidate, { ...base, messages: history('none') })
        if (outcome.status === 200 && outcome.promptTokens !== null) { credentials = candidate; none = outcome; break }
      }
      if (credentials === undefined || none === undefined) { console.log(`[${region}] no account answered (${accounts.length} tried)`); continue }
      const field = await send(fetchFn, credentials, { ...base, messages: history('reasoning_content') })
      const renamed = await send(fetchFn, credentials, { ...base, messages: history('reasoning') })
      const control = await send(fetchFn, credentials, { ...base, messages: history('content') })
      console.log(`[${region}]`)
      console.log(line('no reasoning', none, none.promptTokens))
      console.log(line('reasoning_content', field, none.promptTokens))
      console.log(line('reasoning (vLLM)', renamed, none.promptTokens))
      console.log(line('same text in content', control, none.promptTokens))
      const fieldDelta = field.promptTokens !== null && none.promptTokens !== null ? field.promptTokens - none.promptTokens : null
      const controlDelta = control.promptTokens !== null && none.promptTokens !== null ? control.promptTokens - none.promptTokens : null
      console.log(fieldDelta === null || controlDelta === null
        ? '  VERDICT: inconclusive (missing usage)'
        : fieldDelta >= controlDelta * 0.6
          ? '  VERDICT: forwarded — reasoning_content reaches the model input'
          : fieldDelta <= controlDelta * 0.1
            ? '  VERDICT: dropped — reasoning_content adds (almost) nothing'
            : '  VERDICT: partial — see deltas')
    }
  } finally {
    proxy.dispose()
  }
})
