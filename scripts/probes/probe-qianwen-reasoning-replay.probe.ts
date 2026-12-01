/**
 * Does Qwen Token Plan feed historical `reasoning_content` to DeepSeek V4.1 Flash?
 *
 * Oracle: `usage.prompt_tokens`. The same tool-loop history is sent without reasoning,
 * with ~3 KB of `reasoning_content` on the assistant turn (with and without
 * `preserve_thinking`), and with the same text in that turn's `content` as a control.
 * A field that reaches the model grows prompt_tokens like the control; a dropped one adds ~0.
 *
 * Safeguards: dry run unless `PROBE_REASONING_REPLAY=1`; four requests, each capped at
 * PROBE_MAX_TOKENS; the API key is never printed.
 *
 * Run:
 *   PROBE_REASONING_REPLAY=1 npx vitest run --config scripts/vitest.probe.config.ts scripts/probes/probe-qianwen-reasoning-replay.probe.ts
 */
import { randomUUID } from 'node:crypto'
import { test } from 'vitest'
import { QianwenCredentialStore } from '../../src/host/providers/qianwen-token-plan/token-store.ts'
import { QIANWEN_CHAT_COMPLETIONS_URL, qianwenHeaders } from '../../src/host/providers/qianwen-token-plan/types.ts'

const PROBE_MODEL = process.env.PROBE_MODEL ?? 'deepseek-v4.1-flash-1017'
const PROBE_MAX_TOKENS = 16

const REASONING = Array.from({ length: 40 }, (_, index) =>
  `Step ${index + 1}: check add tool contract, operands two and two, verify result field sum, note probe marker ${index * 7919 % 1000}.`,
).join(' ')

const TOOLS = [{
  type: 'function',
  function: {
    name: 'add',
    description: 'Add two numbers.',
    parameters: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] },
  },
}]

type Variant = 'none' | 'reasoning_content' | 'content'

function history(variant: Variant, salt: string): Record<string, unknown>[] {
  const assistant: Record<string, unknown> = {
    role: 'assistant',
    content: variant === 'content' ? REASONING : '',
    tool_calls: [{ id: 'call_probe_1', type: 'function', function: { name: 'add', arguments: '{"a":2,"b":2}' } }],
  }
  if (variant === 'reasoning_content') assistant.reasoning_content = REASONING
  return [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: `What is 2 plus 2? Use the add tool. (${salt})` },
    assistant,
    { role: 'tool', tool_call_id: 'call_probe_1', content: '{"sum":4}' },
    { role: 'user', content: 'Answer with the number only.' },
  ]
}

interface Outcome { status: number, promptTokens: number | null, error: string | null }

async function send(apiKey: string, body: Record<string, unknown>): Promise<Outcome> {
  const response = await fetch(QIANWEN_CHAT_COMPLETIONS_URL, {
    method: 'POST', headers: qianwenHeaders(apiKey), body: JSON.stringify(body), signal: AbortSignal.timeout(100_000),
  })
  const text = await response.text()
  let payload: { usage?: { prompt_tokens?: number }, error?: { message?: string } } | undefined
  try { payload = JSON.parse(text) } catch { payload = undefined }
  return {
    status: response.status,
    promptTokens: typeof payload?.usage?.prompt_tokens === 'number' ? payload.usage.prompt_tokens : null,
    error: response.ok ? null : (payload?.error?.message ?? text).replace(/sk-[A-Za-z0-9_-]+/g, '[redacted]').slice(0, 200),
  }
}

test('measure whether Qwen Token Plan forwards historical reasoning_content for V4.1 Flash', async () => {
  console.log('===== qianwen reasoning replay probe =====')
  console.log(`model: ${PROBE_MODEL}  reasoning chars: ${REASONING.length}`)
  if (process.env.PROBE_REASONING_REPLAY !== '1') {
    console.log('DRY RUN: set PROBE_REASONING_REPLAY=1 to send four short requests.')
    return
  }
  const credentials = await new QianwenCredentialStore().read()
  if (credentials === null) { console.log('no Qwen Token Plan key stored; skipped'); return }
  const base = { model: PROBE_MODEL, stream: false, max_completion_tokens: PROBE_MAX_TOKENS, tools: TOOLS, reasoning_effort: 'high' }
  const salt = randomUUID()
  const variants: Array<[string, Record<string, unknown>]> = [
    ['no reasoning', { ...base, messages: history('none', salt) }],
    ['reasoning_content', { ...base, messages: history('reasoning_content', salt) }],
    ['+ preserve_thinking', { ...base, enable_thinking: true, preserve_thinking: true, messages: history('reasoning_content', salt) }],
    ['same text in content', { ...base, messages: history('content', salt) }],
  ]
  let baseline: number | null = null
  for (const [label, body] of variants) {
    const outcome = await send(credentials.apiKey, body)
    baseline ??= outcome.promptTokens
    const delta = outcome.promptTokens !== null && baseline !== null ? outcome.promptTokens - baseline : null
    console.log(`  ${label.padEnd(22)} status=${outcome.status} prompt_tokens=${outcome.promptTokens ?? '-'} delta=${delta ?? '-'}` + (outcome.error === null ? '' : ` error=${outcome.error}`))
  }
}, 600_000)
