/**
 * One-shot probe: does the DeepSeek V4.1 Flash reasoning-style seed change MiniMax-M4's thinking form?
 */
import { test } from 'vitest'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProxyManager } from '../../src/host/infra/network/proxy-manager.ts'
import { QoderAdapter } from '../../src/host/providers/qoder/adapter.ts'
import { QoderAccountPool } from '../../src/host/providers/qoder/account-pool.ts'
import {
  QODER_BODY_ALPHABET,
  QODER_BODY_PADDING_CHAR,
  QODER_STD_ALPHABET,
} from '../../src/host/providers/qoder/types.ts'
import { insertReasoningSeed, type SeedMessage } from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import type { GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'

const MODEL = (process.env.PROBE_MINIMAX_MODEL || 'MiniMax-M4').trim()
const EFFORT = (process.env.PROBE_MINIMAX_EFFORT || 'high').trim()
const MAX_TOKENS = Number(process.env.PROBE_MINIMAX_MAX_TOKENS || 1600)
const REPEATS = Number(process.env.PROBE_MINIMAX_REPEATS || 1)
const TIMEOUT_MS = 240_000
const LIVE = process.env.PROBE_REASONING_SEED === '1'

const TOOLS = [{ name: 'read_changelog', description: 'Read changelog.', parameters: { type: 'object', properties: {} } }]
const ALL_CASES = [
  { name: 'updates', answer: /OpenDesign|千帆|Copilot/, prompt: '更新日志已给出，无需调用工具：OpenDesign 修复短断流重试；千帆扩展思考强度；Copilot 修复设备码登录。分析下最近的更新内容有哪些？用三个要点概括。' },
  { name: 'arithmetic', answer: /19/, prompt: '小明有 3 盒铅笔，每盒 8 支，送出 5 支后还剩多少？给出答案和一句计算说明。' },
  { name: 'race', answer: /重复|不会|会/, prompt: '下面这段 TypeScript 在两个请求同时进入时会写出重复的订单吗？请先给出判断，再说明理由和一句最小修复建议。\n\n```ts\nconst seen = new Set<string>()\nasync function handle(id: string) {\n  if (seen.has(id)) return\n  seen.add(id)\n  await saveOrder(id)\n}\n```' },
]
const CASES = ALL_CASES.filter((item) => process.env.PROBE_CASES === undefined || process.env.PROBE_CASES.split(',').includes(item.name))
const STYLE = /Should|Perhaps|Actually|But wait|Hmm|I need|I should|I can|No need/gi
const LEAKAGE = /run_code|consult_helper|顾问.{0,8}超时|apply_patch|Plan noted|dsh-reasoning-seed/i
const SEED_TALK = /practice round|previous messages|system says|exemplar|seed|示范|练习回合/i

const proxy = new ProxyManager({ getPreferences: () => ({ proxyMode: 'auto', customProxyUrl: null }) })
const fetchFn = proxy.createFetch() as unknown as typeof fetch

function redact(text: string): string {
  return text
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function original(prompt: string): SeedMessage[] {
  return [
    { role: 'system', content: [{ type: 'text', text: '你是乐于助人的编程助手。' }] },
    { role: 'user', content: [{ type: 'text', text: prompt }] },
  ]
}

function options(messages: readonly SeedMessage[], provider: string): GenerateOptions {
  return {
    provider,
    model: MODEL,
    maxTokens: MAX_TOKENS,
    reasoningEffort: EFFORT,
    tools: TOOLS,
    messages: messages as unknown as Message[],
  } as unknown as GenerateOptions
}

interface Reply {
  status: number
  ms: number
  reasoning: string
  text: string
  stopReason: string
  error: string | null
  reasoningTokens?: number
}

function describe(label: string, reply: Reply): Record<string, unknown> {
  const sentences = reply.reasoning.split(/[.!?。！？\n]+/).filter((part) => part.trim() !== '').length
  const row = {
    label,
    status: reply.status,
    ms: reply.ms,
    reasoningChars: reply.reasoning.length,
    reasoningSentences: sentences,
    styleMarkers: (reply.reasoning.match(STYLE) ?? []).length,
    seedTalk: SEED_TALK.test(reply.reasoning),
    leakage: LEAKAGE.test(`${reply.reasoning}\n${reply.text}`),
    answered: CASES.some((item) => item.answer.test(reply.text)),
    stopReason: reply.stopReason,
    reasoningTokens: reply.reasoningTokens ?? null,
    error: reply.error,
  }
  console.log('[probe] ' + JSON.stringify(row))
  if (reply.error !== null) console.log('[probe]   error: ' + reply.error)
  console.log('[probe]   answer: ' + reply.text.replace(/\s+/g, ' ').slice(0, 160))
  console.log('[probe]   thought: ' + reply.reasoning.replace(/\s+/g, ' ').slice(0, 500))
  return { ...row, reasoning: reply.reasoning, text: reply.text }
}

function save(name: string, rows: readonly unknown[]): void {
  const file = join(tmpdir(), name)
  writeFileSync(file, JSON.stringify(rows, null, 2))
  console.log('[probe] full texts: ' + file)
}

// ── Qoder: the seed as `reasoning_content` ────────────────────────────────────

/** Inverse of `encodeQoderBody` (custom-alphabet base64 with a three-part rotation). */
function decodeQoderBody(encoded: string): string | null {
  try {
    let std = ''
    for (const ch of encoded) {
      if (ch === QODER_BODY_PADDING_CHAR) {
        std += '='
        continue
      }
      const index = QODER_BODY_ALPHABET.indexOf(ch)
      std += index >= 0 ? QODER_STD_ALPHABET[index] : ch
    }
    const n = std.length
    const third = Math.floor(n / 3)
    return Buffer.from(std.slice(n - third) + std.slice(third, n - third) + std.slice(0, third), 'base64').toString('utf8')
  } catch {
    return null
  }
}

function qoderWireFacts(encoded: string): Record<string, unknown> {
  const decoded = decodeQoderBody(encoded)
  if (decoded === null) return { decodeFailed: true }
  try {
    const parsed = JSON.parse(decoded) as Record<string, unknown>
    const messages = Array.isArray(parsed['messages']) ? (parsed['messages'] as Array<Record<string, unknown>>) : []
    const assistants = messages.filter((message) => message['role'] === 'assistant')
    const withReasoning = assistants.filter((message) => typeof message['reasoning_content'] === 'string' || typeof message['reasoning'] === 'string')
    const config = isRecord(parsed['model_config']) ? parsed['model_config'] : {}
    return {
      modelKey: config['key'],
      parameters: parsed['parameters'],
      userTurns: messages.filter((message) => message['role'] === 'user').length,
      assistantTurns: assistants.length,
      assistantTurnsWithReasoning: withReasoning.length,
      replayedReasoningChars: withReasoning.reduce((sum, message) => sum + String(message['reasoning_content'] ?? message['reasoning'] ?? '').length, 0),
    }
  } catch {
    return { decodeFailed: true }
  }
}

async function qoderRun(adapter: QoderAdapter, messages: readonly SeedMessage[]): Promise<Reply> {
  const prepared = await adapter.prepareCall('qoder', MODEL)
  const started = Date.now()
  let reasoning = ''
  let text = ''
  let stopReason = ''
  let reasoningTokens: number | undefined
  for await (const chunk of prepared.stream(options(messages, 'qoder') as never)) {
    const record = chunk as unknown as Record<string, unknown>
    if (record['type'] === 'reasoning-delta' && typeof record['text'] === 'string') reasoning += record['text']
    else if (record['type'] === 'text-delta' && typeof record['text'] === 'string') text += record['text']
    else if (record['type'] === 'finish' && typeof record['reason'] === 'string') stopReason = record['reason']
    else if (record['type'] === 'usage' && isRecord(record['usage']) && typeof record['usage']['reasoningTokens'] === 'number') reasoningTokens = record['usage']['reasoningTokens']
  }
  return { status: 200, ms: Date.now() - started, reasoning, text, stopReason, error: null, ...(reasoningTokens === undefined ? {} : { reasoningTokens }) }
}

function failedReply(error: unknown): Reply {
  return { status: 0, ms: 0, reasoning: '', text: '', stopReason: '', error: redact(String((error as Error).message ?? error)).replace(/\s+/g, ' ').slice(0, 300) }
}

test('preflight: which lines hold pool accounts', async () => {
  try {
    const accounts = await new QoderAccountPool().listAccounts()
    console.log(`[probe] qoder: ${accounts.length} pool account(s)`)
  } catch (error) {
    console.log(`[probe] qoder: pool read failed: ${redact(String((error as Error).message)).slice(0, 160)}`)
  }
})

test('Qoder MiniMax-M4 thinking form with and without the reasoning seed', async () => {
  if (!LIVE) {
    console.log('SKIP qoder: set PROBE_REASONING_SEED=1.')
    return
  }
  let wire: Record<string, unknown> = {}
  const wrapped = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    if (typeof init?.body === 'string' && init.body !== '') wire = qoderWireFacts(init.body)
    return fetchFn(input, init)
  }) as unknown as typeof fetch
  const adapter = new QoderAdapter(undefined, undefined, undefined, { accountPool: new QoderAccountPool(), fetchFn: wrapped })
  console.log(`[probe] qoder model=${MODEL} effort=${EFFORT} maxTokens=${MAX_TOKENS} repeats=${REPEATS}`)

  const rows: Array<Record<string, unknown>> = []
  for (const item of CASES) {
    for (let round = 1; round <= REPEATS; round += 1) {
      for (const arm of ['baseline', 'seeded'] as const) {
        // The shipped path: the envelope names the requested visible id and the mapper accepts it.
        const messages = arm === 'baseline' ? original(item.prompt) : insertReasoningSeed(original(item.prompt), 'qoder', MODEL)
        let reply: Reply
        try {
          reply = await qoderRun(adapter, messages)
        } catch (error) {
          reply = failedReply(error)
        }
        const seedOnWire = arm !== 'seeded' || wire['assistantTurnsWithReasoning'] === 5
        console.log('[probe]   wire: ' + JSON.stringify(wire) + (seedOnWire ? '' : '  SEED NOT ON WIRE'))
        rows.push({ ...describe(`${item.name}/${arm}/r${round}`, reply), wire, seedOnWire })
      }
    }
  }
  save(`minimax-m4-seed-qoder-${EFFORT}.json`, rows)
}, 900_000)
