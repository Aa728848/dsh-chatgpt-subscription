import fs from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { isContextOverflow, isHttpContextOverflow } from '../src/host/common/context-overflow.ts'
import {
  assertPublicFetchTarget,
  isProxyFakeIpAddress,
  isPublicIpAddress,
} from '../src/host/infra/network/fetch-address-policy.ts'
import { resolveModelFacts } from '../src/host/common/model-facts.ts'
import {
  orderStaticPrefixMessages,
  sharedPrefixGroupKey,
} from '../src/host/common/prefix-stability.ts'
import { offloadOldestRequestImages } from '../src/host/common/request-images.ts'
import { stripMetaSchema } from '../src/host/common/tool-schema.ts'
import { normalizeToolErrorFamily } from '../src/host/common/tool-runaway.ts'
import { codePointLength } from '../src/entries/tool-result-pruner.ts'
import { parseDsmlToolCalls, parseLeakedToolCalls, printedCallHoldIndex } from '../src/host/providers/workbuddy/dsml.ts'
import { createDispatchLedgerCache } from '../src/host/runtime/dispatch-ledger/guard.ts'
import { actionableProgramErrorHint } from '../src/host/runtime/codemode/error-hints.ts'
import { fingerprintPollingResult } from '../src/host/runtime/guards/polling-loop-guard.ts'
import { formatRuntimeMeterLine } from '../src/host/runtime/meter/formatter.ts'
import { resolveModelCapabilityTier } from '../src/host/common/model-capability-tier.ts'
import { evaluateCompactionWatermarks } from '../src/host/runtime/compaction-gate.ts'
import { semanticRecurrence } from '../src/host/runtime/reasoning-collapse-guard/index.ts'
import { replayReverseEvents } from '../src/host/runtime/reverse/store.ts'
import type { ReverseEvent } from '../src/host/runtime/reverse/types.ts'
import type { GenerateOptions, Message } from '../src/host/common/llm-compat.ts'

interface BenchResult {
  readonly name: string
  readonly iterations: number
  readonly totalMs: number
  readonly nsPerOp: number
  readonly opsPerSec: number
}

function measure(name: string, fn: () => unknown, warmup = 100, minMs = 250): BenchResult {
  let sink: unknown
  for (let i = 0; i < warmup; i++) sink = fn()

  // Pick iteration count so each benchmark runs at least minMs for low variance.
  let batch = 1
  const probeStart = performance.now()
  while (performance.now() - probeStart < 25) {
    for (let i = 0; i < batch; i++) sink = fn()
    if (batch < 1_000_000) batch *= 2
    else break
  }
  const probeElapsed = Math.max(0.01, performance.now() - probeStart)
  const targetIters = Math.max(10, Math.min(2_000_000, Math.ceil((batch * 2 * minMs) / probeElapsed)))

  const start = performance.now()
  for (let i = 0; i < targetIters; i++) sink = fn()
  const totalMs = performance.now() - start
  if (sink === Symbol.for('never')) console.log(sink)

  const nsPerOp = (totalMs * 1e6) / targetIters
  const opsPerSec = (targetIters * 1000) / Math.max(1e-6, totalMs)
  return { name, iterations: targetIters, totalMs, nsPerOp, opsPerSec }
}

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor !== undefined && 'value' in descriptor) deepFreeze(descriptor.value, seen)
  }
  return Object.freeze(value)
}

// Synthetic realistic fixtures
const sampleIps = [
  '8.8.8.8',
  '1.1.1.1',
  '127.0.0.1',
  '10.20.30.40',
  '172.18.0.5',
  '192.168.1.10',
  '198.18.0.42',
  '203.0.113.9',
  '2606:4700:4700::1111',
  '::ffff:10.0.0.1',
  '::ffff:8.8.4.4',
  'fe80::1',
]

const sampleErrors: readonly unknown[] = [
  'Bad Gateway: upstream returned 502 while forwarding stream chunk',
  'Rate limit exceeded for model gpt-5 on organization tier-3, retry after 12s',
  'Internal server error: connection reset by peer during TLS handshake',
  '{"error":{"code":"rate_limit_exceeded","message":"Please slow down your requests"}}',
  { status: 400, error: { code: 'invalid_request', message: 'temperature must be between 0 and 2' } },
  'This model\'s maximum context length is 128000 tokens. However, your messages resulted in 140021 tokens.',
  '{"error":{"code":"context_length_exceeded","message":"prompt is too long: 210000 tokens > 200000 maximum"}}',
]

const realisticToolSchemas = Array.from({ length: 48 }, (_, i) => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  $defs: {
    Filter: {
      type: 'object',
      properties: {
        field: { enum: ['name', 'path', 'status', 'owner', 'priority'] },
        op: { enum: ['eq', 'neq', 'contains', 'gt', 'lt'] },
        value: { type: 'string' },
      },
      required: ['field', 'op'],
    },
  },
  properties: {
    query: { type: 'string', description: `Search query for tool ${i}` },
    limit: { type: 'integer', minimum: 1, maximum: 500 },
    mode: { enum: ['fast', 'accurate', 'balanced'] },
    version: { const: 2 },
    filter: { $ref: '#/$defs/Filter' },
    tags: { type: 'array', items: { type: 'string' } },
    nested: {
      properties: {
        includeArchived: { type: 'boolean' },
        sortBy: { enum: ['asc', 'desc'] },
        extra: { type: 'object', properties: { region: { type: 'string' }, timeoutMs: { type: 'number' } } },
      },
    },
  },
  required: ['query'],
}))

const realisticTools = realisticToolSchemas.map((parameters, i) => ({
  name: `workspace_tool_${i}`,
  description: `Executes structured workspace operation #${i} with deterministic schema validation.`,
  parameters,
}))

const longConversationMessages: Message[] = [
  {
    role: 'user',
    source: { kind: 'runtime-context' },
    content: [{ type: 'text', text: 'Current runtime context. This snapshot supersedes previous state.\nOS: win32' }],
  } as unknown as Message,
  {
    role: 'user',
    source: { kind: 'agent-instructions' },
    content: [{
      type: 'text',
      text: '<system-reminder>\nThe following workspace instructions apply.\n\nInstructions from: /repo/AGENTS.md\nLocal rule.\n\nInstructions from: ~/.dsh/AGENTS.md\nGlobal rule.\n</system-reminder>',
    }],
  } as unknown as Message,
  {
    role: 'user',
    source: { kind: 'skill-catalog' },
    content: [{ type: 'text', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\n- a\n- b\n</system-reminder>' }],
  } as unknown as Message,
  ...Array.from({ length: 200 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `Turn ${i}: ` + 'x'.repeat(240) }],
  })) as unknown as Message[],
]

const generateOptions = {
  model: 'qwen4-coder-plus',
  system: 'You are a helpful coding assistant.\n' + 'Policy rule line.\n'.repeat(120),
  messages: longConversationMessages,
  tools: realisticTools,
} as unknown as GenerateOptions
const frozenGenerateOptions = deepFreeze(structuredClone(generateOptions))

const largeBase64Image = 'data:image/png;base64,' + 'A'.repeat(2 * 1024 * 1024)
const imageOptions = {
  model: 'qwen4-vl',
  messages: [
    { role: 'user', content: [{ type: 'image', data: largeBase64Image }, { type: 'text', text: 'first' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'image', data: largeBase64Image }, { type: 'text', text: 'second' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'ok' }] },
    { role: 'user', content: [{ type: 'image', data: largeBase64Image }, { type: 'text', text: 'third' }] },
  ],
} as unknown as GenerateOptions

const dsmlAdversarialText = '<div class="DSML-note">'.repeat(400) + 'plain response without tool call'
const dsmlRedosText = '<DSML '.repeat(600) + 'calls></DSML calls>'
const htmlCodeOutput = '```tsx\n' + '<Component<string, number> prop="value"><span>hello world</span></Component>\n'.repeat(200) + '```'
const html55kStream = '<div class="row"><span>cell value</span></div>\n'.repeat(1200)
const dsmlValidText = 'Let me run that.\n<|DSML|calls><|DSML|invoke name="run_code"><|DSML|parameter name="code">print(42)</|DSML|parameter><|DSML|parameter name="lang">py</|DSML|parameter></|DSML|invoke></|DSML|calls>'
const shortSentences400 = Array.from({ length: 400 }, (_, i) => `step ${i} checks module alpha${i % 40} against rule beta${i % 29}.`).join(' ')
const mixedEmoji1Mb = 'hello世界🚀test𝄞code\n'.repeat(52_000)
const longErrorLine = 'ERR_TIMEOUT at offset 12345 in file /tmp/work_99999.ts: ' + 'x'.repeat(1_600_000)
const reverseEvents1500: ReverseEvent[] = [
  { v: 2, seq: 1, time: '2026-01-01T00:00:00.000Z', runId: 'bench', actor: 'bench', kind: 'goal', prev: '0', hash: 'h1', payload: { goal: { text: 'bench', acceptance: 'done', criteria: [] } } },
  ...Array.from({ length: 1500 }, (_, i): ReverseEvent => ({
    v: 2,
    seq: i + 2,
    time: '2026-01-01T00:00:01.000Z',
    runId: 'bench',
    actor: 'bench',
    kind: 'node',
    prev: `h${i + 1}`,
    hash: `h${i + 2}`,
    payload: {
      node: {
        id: `fn_${i}`,
        kind: 'Function',
        title: `func_${i}`,
        status: 'queued',
        attrs: { cell: 'root', addr: `0x${i.toString(16)}` },
      },
    },
  })),
]
const ledgerEvents500 = Array.from({ length: 500 }, (_, i) => ({ seq: i, type: 'message/note', at: 1000 + i }))
const makeFreshSchema = () => ({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    query: { type: 'string' },
    mode: { enum: ['fast', 'accurate'] },
    nested: { properties: { count: { type: 'integer' }, flag: { const: true } } },
  },
})

const results: BenchResult[] = [
  measure('ssrf:isPublicIpAddress(12 mixed IPs)', () => {
    let acc = 0
    for (const ip of sampleIps) if (isPublicIpAddress(ip)) acc++
    return acc
  }),
  measure('ssrf:isProxyFakeIpAddress(12 mixed IPs)', () => {
    let acc = 0
    for (const ip of sampleIps) if (isProxyFakeIpAddress(ip)) acc++
    return acc
  }),
  measure('ssrf:assertPublicFetchTarget(public)', () => {
    assertPublicFetchTarget('api.example.com', ['1.1.1.1', '8.8.8.8', '2606:4700:4700::1111'])
    return 1
  }),
  measure('overflow:isContextOverflow(7 errors)', () => {
    let acc = 0
    for (const e of sampleErrors) if (isContextOverflow(e)) acc++
    return acc
  }),
  measure('overflow:isHttpContextOverflow(400 plain)', () => {
    return isHttpContextOverflow(400, 'invalid_request_error: temperature must be <= 2.0')
  }),
  measure('schema:stripMetaSchema(48 tools warm)', () => {
    let count = 0
    for (const s of realisticToolSchemas) {
      const out = stripMetaSchema(s)
      if (out.type) count++
    }
    return count
  }, 10, 300),
  measure('schema:stripMetaSchema(1 tool cold)', () => {
    return stripMetaSchema(makeFreshSchema())
  }, 50, 250),
  measure('prefix:orderStaticPrefixMessages(203 msgs)', () => {
    return orderStaticPrefixMessages(longConversationMessages)
  }, 20, 250),
  measure('prefix:sharedPrefixGroupKey(48 tools, 203 msgs)', () => {
    return sharedPrefixGroupKey('kimi-code', generateOptions, 'ns', 'acct-1')
  }, 10, 300),
  measure('prefix:sharedPrefixGroupKey(48 frozen tools, 203 msgs)', () => {
    return sharedPrefixGroupKey('kimi-code', frozenGenerateOptions, 'ns', 'acct-1')
  }, 10, 300),
  measure('images:offloadOldestRequestImages(3x 2MB dataURL)', () => {
    return offloadOldestRequestImages(imageOptions, 3 * 1024 * 1024)
  }, 5, 300),
  measure('dsml:parseDsmlToolCalls(400x <DSML> no-close)', () => {
    return parseDsmlToolCalls(dsmlAdversarialText)
  }, 10, 300),
  measure('dsml:parseDsmlToolCalls(valid call)', () => {
    return parseDsmlToolCalls(dsmlValidText)
  }, 20, 250),
  measure('dsml:parseLeakedToolCalls(15KB TSX code)', () => {
    return parseLeakedToolCalls(htmlCodeOutput)
  }, 10, 300),
  measure('dsml:printedCallHoldIndex(55KB HTML)', () => {
    return printedCallHoldIndex(html55kStream)
  }, 2, 250),
  measure('modelFacts:resolveModelFacts(hit+miss)', () => {
    return resolveModelFacts('grok', 'grok-4.7') ?? resolveModelFacts('unknown', 'x')
  }),
  measure('dsml:redos(600x <DSML + calls>)', () => {
    return parseDsmlToolCalls(dsmlRedosText)
  }, 5, 250),
  measure('collapse:semanticRecurrence(400 short sents)', () => {
    return semanticRecurrence(shortSentences400, 6)
  }, 2, 250),
  measure('pruner:codePointLength(1MB mixed emoji)', () => {
    return codePointLength(mixedEmoji1Mb)
  }, 2, 250),
  measure('reverse:replayReverseEvents(1500 nodes)', () => {
    return replayReverseEvents('bench', reverseEvents1500)
  }, 3, 250),
  measure('runaway:normalizeToolErrorFamily(1.6MB line)', () => {
    return normalizeToolErrorFamily(longErrorLine)
  }, 5, 250),
  measure('ledger:cacheFold(500 incremental appends)', () => {
    const cache = createDispatchLedgerCache()
    const stream: typeof ledgerEvents500 = []
    let last
    for (const ev of ledgerEvents500) {
      stream.push(ev)
      last = cache.fold({ id: 'bench', events: stream })
    }
    return last
  }, 2, 250),
  measure('meter:formatRuntimeMeterLine', () => {
    return formatRuntimeMeterLine({
      sessionId: 'bench',
      contextTokens: 68_400,
      contextWindow: 200_000,
      contextPercent: 34,
      cacheHitRatio: 0.94,
      step: 12,
      elapsedMs: 42_000,
      at: 1000,
    })
  }),
  measure('polling:fingerprintPollingResult(1.6MB log)', () => {
    return fingerprintPollingResult([{ type: 'text', text: longErrorLine }])
  }, 10, 250),
  measure('codemode:actionableProgramErrorHint(1.6MB)', () => {
    return actionableProgramErrorHint(longErrorLine, { kind: 'runtime', programFormat: 'scoped-repl' })
  }, 10, 250),
  measure('tier:resolveModelCapabilityTier', () => {
    return resolveModelCapabilityTier('anthropic/claude-opus-5-5[1m]', 'claude')
  }),
  measure('compaction:evaluateCompactionWatermarks', () => {
    return evaluateCompactionWatermarks({
      contextTokens: 130_000,
      contextWindow: 200_000,
      capabilityTier: 'frontier',
      softRatio: 0.6,
      cacheTtlMs: 25 * 60_000,
      cacheRemainingMs: 120_000,
      compactBeforeCacheExpiry: true,
    })
  }),
]

const outArgIdx = process.argv.indexOf('--out')
const compareArgIdx = process.argv.indexOf('--compare')
let baseline: Record<string, BenchResult> | undefined
if (compareArgIdx !== -1 && process.argv[compareArgIdx + 1]) {
  const raw = JSON.parse(fs.readFileSync(process.argv[compareArgIdx + 1]!, 'utf8')) as BenchResult[]
  baseline = Object.fromEntries(raw.map(r => [r.name, r]))
}

console.log('Benchmark'.padEnd(50) + 'ns/op'.padStart(14) + 'ops/s'.padStart(14) + (baseline ? '   speedup' : ''))
console.log('-'.repeat(baseline ? 90 : 78))
for (const r of results) {
  let suffix = ''
  if (baseline?.[r.name]) {
    const ratio = baseline[r.name]!.nsPerOp / Math.max(1e-6, r.nsPerOp)
    suffix = `   ${ratio.toFixed(2)}x`
  }
  console.log(
    r.name.padEnd(50)
    + r.nsPerOp.toFixed(1).padStart(14)
    + Math.round(r.opsPerSec).toLocaleString('en-US').padStart(14)
    + suffix,
  )
}

if (outArgIdx !== -1 && process.argv[outArgIdx + 1]) {
  const target = path.resolve(process.argv[outArgIdx + 1]!)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, JSON.stringify(results, null, 2) + '\n', 'utf8')
  console.log(`\nSaved benchmark JSON to ${target}`)
}
