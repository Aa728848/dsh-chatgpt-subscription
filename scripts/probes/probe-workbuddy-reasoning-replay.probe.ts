/**
 * Does WorkBuddy feed historical `reasoning_content` or `reasoning` to a Chat model?
 * `usage.prompt_tokens` is the oracle: the same tool-loop history is sent without reasoning,
 * with `reasoning_content`, with `reasoning`, and with the text in `content` as control.
 * Dry run unless `PROBE_REASONING_REPLAY=1`. Override model/region/effort via
 * `PROBE_MODEL` (default `deepseek-v4.1-flash`), `PROBE_REGION` (`cn` | `intl`), and
 * `PROBE_EFFORT` (e.g. `high`). Prints no token/uid/path.
 */
import { randomUUID } from 'node:crypto'
import { test } from 'vitest'
import { ProxyManager } from '../../src/host/infra/network/proxy-manager.ts'
import { WorkBuddyAccountPool } from '../../src/host/providers/workbuddy/account-pool.ts'
import { workBuddyHeaders } from '../../src/host/providers/workbuddy/client.ts'
import { CHAT_PATH } from '../../src/host/providers/workbuddy/types.ts'
import type { WorkBuddyCredentials } from '../../src/host/providers/workbuddy/token-store.ts'

const PROBE_MODEL = (process.env.PROBE_MODEL || 'deepseek-v4.1-flash').trim()
const PROBE_REGION = (process.env.PROBE_REGION || '').trim().toLowerCase()
const PROBE_EFFORT = (process.env.PROBE_EFFORT || '').trim()
/** `cross-turn` adds a trailing user turn (tests preserved thinking); `same-turn` ends on the tool result (tests interleaved tool-loop thinking). */
const PROBE_SHAPE = (process.env.PROBE_SHAPE || 'cross-turn').trim().toLowerCase()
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

function history(variant: Variant, shape: 'cross-turn' | 'same-turn'): Record<string, unknown>[] {
  const assistant: Record<string, unknown> = {
    role: 'assistant',
    content: variant === 'content' ? REASONING : '',
    tool_calls: [{ id: 'call_probe_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":2}' } }],
  }
  if (variant === 'reasoning_content') assistant.reasoning_content = REASONING
  // vLLM renamed the request field; some gateways only accept the new name.
  if (variant === 'reasoning') assistant.reasoning = REASONING
  const messages: Record<string, unknown>[] = [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: `What is 2 plus 2? Use the add tool, then answer with the number only. (${randomUUID()})` },
    assistant,
    { role: 'tool', tool_call_id: 'call_probe_1', content: '{"sum":4}' },
  ]
  if (shape === 'cross-turn') {
    messages.push({ role: 'user', content: 'Answer with the number only.' })
  }
  return messages
}

function line(label: string, outcome: Outcome, base: number | null): string {
  const delta = outcome.promptTokens !== null && base !== null ? outcome.promptTokens - base : null
  return `  ${label.padEnd(20)} status=${outcome.status} prompt_tokens=${outcome.promptTokens ?? '-'}`
    + ` cached=${outcome.cachedTokens ?? '-'} delta=${delta ?? '-'}` + (outcome.error === null ? '' : ` error=${outcome.error}`)
}

test('measure whether WorkBuddy forwards historical reasoning fields for PROBE_MODEL', async () => {
  const live = process.env.PROBE_REASONING_REPLAY === '1'
  const proxy = new ProxyManager({ getPreferences: () => ({ proxyMode: 'auto', customProxyUrl: null }) })
  try {
    const pool = new WorkBuddyAccountPool()
    const data = await pool.read()
    console.log('===== workbuddy reasoning replay probe =====')
    console.log(`model: ${PROBE_MODEL}  effort: ${PROBE_EFFORT || '(unset)'}  shape: ${PROBE_SHAPE}  max_tokens: ${PROBE_MAX_TOKENS}  reasoning chars: ${REASONING.length}`)
    if (!live) {
      console.log('DRY RUN — set PROBE_REASONING_REPLAY=1 (optional PROBE_MODEL=minimax-m4 PROBE_REGION=cn PROBE_EFFORT=high PROBE_SHAPE=cross-turn|same-turn|both).')
      return
    }
    const fetchFn = proxy.createFetch()
    const shapes: readonly ('cross-turn' | 'same-turn')[] = PROBE_SHAPE === 'both'
      ? ['same-turn', 'cross-turn']
      : PROBE_SHAPE === 'same-turn'
        ? ['same-turn']
        : ['cross-turn']
    const regions = PROBE_REGION === 'cn' || PROBE_REGION === 'intl'
      ? ([PROBE_REGION] as const)
      : (['intl', 'cn'] as const)
    for (const region of regions) {
      const accounts = data.accounts.filter((entry) => entry.credentials.region === region)
      if (accounts.length === 0) { console.log(`[${region}] no account stored; skipped`); continue }
      const base: Record<string, unknown> = {
        model: PROBE_MODEL,
        stream: true,
        stream_options: { include_usage: true },
        max_tokens: PROBE_MAX_TOKENS,
        tools: TOOLS,
        ...(PROBE_EFFORT === '' ? {} : { reasoning_effort: PROBE_EFFORT }),
      }
      // Credits are per account: walk the region's accounts until one answers the baseline.
      let credentials: WorkBuddyCredentials | undefined
      let firstNone: Outcome | undefined
      for (const account of accounts) {
        const candidate = await pool.getFreshCredential(account.id, fetchFn)
        const outcome = await send(fetchFn, candidate, { ...base, messages: history('none', shapes[0]!) })
        if (outcome.status === 200 && outcome.promptTokens !== null) { credentials = candidate; firstNone = outcome; break }
      }
      if (credentials === undefined || firstNone === undefined) { console.log(`[${region}] no account answered (${accounts.length} tried)`); continue }
      for (const shape of shapes) {
        const none = shape === shapes[0] ? firstNone : await send(fetchFn, credentials, { ...base, messages: history('none', shape) })
        const field = await send(fetchFn, credentials, { ...base, messages: history('reasoning_content', shape) })
        const renamed = await send(fetchFn, credentials, { ...base, messages: history('reasoning', shape) })
        const control = await send(fetchFn, credentials, { ...base, messages: history('content', shape) })
        console.log(`[${region} | ${shape}]`)
        console.log(line('no reasoning', none, none.promptTokens))
        console.log(line('reasoning_content', field, none.promptTokens))
        console.log(line('reasoning (vLLM)', renamed, none.promptTokens))
        console.log(line('same text in content', control, none.promptTokens))
        const fieldDelta = field.promptTokens !== null && none.promptTokens !== null ? field.promptTokens - none.promptTokens : null
        const renamedDelta = renamed.promptTokens !== null && none.promptTokens !== null ? renamed.promptTokens - none.promptTokens : null
        const controlDelta = control.promptTokens !== null && none.promptTokens !== null ? control.promptTokens - none.promptTokens : null
        const verdict = (label: string, delta: number | null): string =>
          delta === null || controlDelta === null
            ? `  VERDICT (${label}): inconclusive (missing usage)`
            : delta >= controlDelta * 0.6
              ? `  VERDICT (${label}): forwarded — reaches the model input`
              : delta <= controlDelta * 0.1
                ? `  VERDICT (${label}): dropped — adds (almost) nothing`
                : `  VERDICT (${label}): partial — see deltas`
        console.log(verdict('reasoning_content', fieldDelta))
        console.log(verdict('reasoning', renamedDelta))
      }
    }
  } finally {
    proxy.dispose()
  }
})
