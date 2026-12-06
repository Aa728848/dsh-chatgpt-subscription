/**
 * One-shot probe: whether an Anthropic-shaped line accepts a mid-conversation
 * tool addition, per line and beta marker. Reads real ~/.dsh credentials and
 * prints only status/errors, never a token.
 * Run: npx vitest run --config scripts/vitest.probe.config.ts scripts/probes/probe-anthropic-tool-changes.probe.ts
 */
import { test } from 'vitest'
import { MinimaxCodeCredentialStore } from '../../src/host/providers/minimax-code/token-store.ts'
import { MinimaxCodeAccountPool } from '../../src/host/providers/minimax-code/account-pool.ts'
import { ensureAccessToken } from '../../src/host/providers/minimax-code/oauth.ts'
import { PROBE_MODEL, probeRequestHeaders } from '../../src/host/providers/minimax-code/client.ts'
import { messagesUrl } from '../../src/host/providers/minimax-code/types.ts'
import { GlmCodingPlanCredentialStore } from '../../src/host/providers/glm-coding-plan/token-store.ts'
import { glmAnthropicUrl } from '../../src/host/providers/glm-coding-plan/mapper-anthropic.ts'
import { glmAnthropicProbeHeaders } from '../../src/host/providers/glm-coding-plan/client.ts'
import { FileCredentialStore as CommandCodeCredentialStore } from '../../src/host/providers/command-code/token-store.ts'
import { providerUrl } from '../../src/host/providers/command-code/types.ts'
import { commandCodeHeaders } from '../../src/host/providers/command-code/client.ts'

const NARROW_BETA = 'mid-conversation-tool-changes-2026-07-01'
const WIDE_BETA = 'inline-tools-2026-09-15'

const tool = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  description: 'Look up a probe value by key.',
  input_schema: {
    type: 'object',
    properties: { key: { type: 'string' } },
    required: ['key'],
  },
  ...extra,
})

const body = {
  model: PROBE_MODEL,
  max_tokens: 64,
  stream: false,
  tools: [tool('probe_lookup'), tool('probe_extra', { defer_loading: true })],
  messages: [
    { role: 'user', content: 'Reply with the single word OK.' },
    {
      role: 'system',
      content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'probe_extra' } }],
    },
    { role: 'user', content: 'Now call probe_extra with key "x". Do not explain.' },
  ],
}

test('command-code: does the Anthropic face accept a tool_addition block', async () => {
  const store = new CommandCodeCredentialStore()
  const credentials = await store.read().catch(() => null)
  if (credentials === null || typeof credentials.apiKey !== 'string' || credentials.apiKey.trim() === '') {
    console.log('[probe] command-code: no credential on disk, skipped')
    return
  }
  const model = process.env.PROBE_COMMAND_CODE_MODEL ?? 'claude-sonnet-5-5'
  const url = providerUrl() + '/messages'
  console.log('[probe] command-code url =', url, 'model =', model)

  const headers = commandCodeHeaders(credentials.apiKey)
  const ask = async (label: string, payload: Record<string, unknown>, beta?: string): Promise<void> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: beta === undefined ? headers : { ...headers, 'anthropic-beta': beta },
      body: JSON.stringify(payload),
    })
    const text = await response.text()
    if (!response.ok) {
      console.log(`[probe] ${label}: HTTP ${response.status} body=${text.slice(0, 220)}`)
      return
    }
    let called: string[] = []
    try {
      const parsed = JSON.parse(text) as { content?: { type?: string; name?: string }[] }
      called = (parsed.content ?? []).filter((block) => block.type === 'tool_use').map((block) => String(block.name))
    } catch {
    }
    console.log(`[probe] ${label}: HTTP ${response.status} calls=[${called.join(',')}]`)
  }

  await ask('defer_loading only (no block, no beta)', {
    model,
    max_tokens: 32,
    stream: false,
    tools: [tool('probe_lookup'), tool('probe_extra', { defer_loading: true })],
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
  })
  for (const beta of [NARROW_BETA, WIDE_BETA]) {
    await ask(`beta=${beta}`, { ...body, model }, beta)
  }
})

test('glm-coding-plan: does the Anthropic face accept a tool_addition block', async () => {
  const store = new GlmCodingPlanCredentialStore()
  const credentials = await store.read()
  if (credentials === null) {
    console.log('[probe] glm-coding-plan: no credential on disk, skipped')
    return
  }
  const region = credentials.codingPlan.region
  const rawKey = credentials.codingPlan.codingPlanKey as unknown
  const key = typeof rawKey === 'string' ? rawKey : ''
  if (key === '') {
    console.log('[probe] glm-coding-plan: credential carries no usable plan key, skipped')
    return
  }
  const model = process.env.PROBE_GLM_MODEL ?? 'GLM-5.3'
  const url = glmAnthropicUrl(region)
  console.log('[probe] glm-coding-plan url =', url, 'model =', model, 'region =', region)

  const headers = { ...glmAnthropicProbeHeaders(key), 'content-type': 'application/json' }
  const ask = async (label: string, payload: Record<string, unknown>, beta?: string): Promise<void> => {
    const response = await fetch(url, {
      method: 'POST',
      headers: beta === undefined ? headers : { ...headers, 'anthropic-beta': beta },
      body: JSON.stringify(payload),
    })
    const text = await response.text()
    if (!response.ok) {
      console.log(`[probe] ${label}: HTTP ${response.status} body=${text.slice(0, 220)}`)
      return
    }
    let called: string[] = []
    try {
      const parsed = JSON.parse(text) as { content?: { type?: string; name?: string }[] }
      called = (parsed.content ?? []).filter((block) => block.type === 'tool_use').map((block) => String(block.name))
    } catch {
    }
    console.log(`[probe] ${label}: HTTP ${response.status} calls=[${called.join(',')}]`)
  }

  await ask('defer_loading only (no block, no beta)', {
    model,
    max_tokens: 32,
    stream: false,
    tools: [tool('probe_lookup'), tool('probe_extra', { defer_loading: true })],
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
  })

  for (const beta of [NARROW_BETA, WIDE_BETA]) {
    await ask(`beta=${beta}`, body, beta)
  }
})

test('minimax-code: does the Anthropic face accept a tool_addition block', async () => {
  const store = new MinimaxCodeCredentialStore()
  let credentials
  try {
    const pool = new MinimaxCodeAccountPool({ store })
    const effective = await pool.getEffectiveCredential()
    credentials = effective.credentials
    console.log('[probe] minimax-code account =', effective.account.id.slice(0, 12) + '…', 'region =', credentials.region)
  } catch (error) {
    try {
      credentials = await ensureAccessToken(store, {})
    } catch (fallback) {
      console.log('[probe] minimax-code: no usable credential, skipped:',
        fallback instanceof Error ? fallback.message : String(fallback))
      return
    }
  }
  const url = messagesUrl(credentials.region)
  console.log('[probe] minimax-code url =', url, 'model =', PROBE_MODEL)

  const withoutChange = {
    model: PROBE_MODEL,
    max_tokens: 32,
    stream: false,
    tools: [tool('probe_lookup'), tool('probe_extra', { defer_loading: true })],
    messages: [{ role: 'user', content: 'Reply with the single word OK.' }],
  }
  {
    const response = await fetch(url, {
      method: 'POST',
      headers: { ...probeRequestHeaders(credentials.accessToken), 'content-type': 'application/json' },
      body: JSON.stringify(withoutChange),
    })
    const text = await response.text()
    console.log(`[probe] defer_loading only (no block, no beta): HTTP ${response.status} ${response.ok ? '' : text.slice(0, 200)}`)
  }

  for (const beta of [NARROW_BETA, WIDE_BETA]) {
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        ...probeRequestHeaders(credentials.accessToken),
        'content-type': 'application/json',
        'anthropic-beta': beta,
      },
      body: JSON.stringify(body),
    })
    const text = await response.text()
    if (!response.ok) {
      console.log(`[probe] beta=${beta}: HTTP ${response.status} body=${text.slice(0, 240)}`)
      continue
    }
    let called: string[] = []
    let blocks: string[] = []
    try {
      const parsed = JSON.parse(text) as { content?: { type?: string; name?: string }[] }
      const content = Array.isArray(parsed.content) ? parsed.content : []
      blocks = content.map((block) => String(block.type ?? '?'))
      called = content.filter((block) => block.type === 'tool_use').map((block) => String(block.name))
    } catch {
    }
    console.log(`[probe] beta=${beta}: HTTP ${response.status} blocks=[${blocks.join(',')}] calls=[${called.join(',')}]`)
  }
})
