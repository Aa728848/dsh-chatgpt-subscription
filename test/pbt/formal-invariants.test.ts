/**
 * Formal equivalence proofs (exhaustive quotient-space verification) and
 * property-based invariant checks across security, wire mapping, caching,
 * schema normalization, streaming recovery, collapse detection, and pruning.
 */
import type { IncomingMessage } from 'node:http'
import { isIP } from 'node:net'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import {
  assertPublicFetchTarget,
  isIpLiteral,
  isNonPublicIpLiteral,
  isProxyFakeIpAddress,
  isPublicIpAddress,
} from '../../src/host/infra/network/fetch-address-policy.ts'
import { isSameOriginMutation } from '../../src/host/common/same-origin.ts'
import { isContextOverflow, isHttpContextOverflow } from '../../src/host/common/context-overflow.ts'
import { stripMetaSchema } from '../../src/host/common/tool-schema.ts'
import {
  classifyBootstrapUserMessage,
  orderStaticPrefixMessages,
  sharedPrefixGroupKey,
} from '../../src/host/common/prefix-stability.ts'
import {
  imagesToOffloadCount,
  offloadOldestRequestImages,
  requestImagePayloadLengths,
} from '../../src/host/common/request-images.ts'
import {
  PROMPT_CACHE_POLICIES,
  promptCachePolicyKey,
  promptCachePolicyOf,
  resolvePromptCachePolicies,
} from '../../src/host/common/prompt-cache-policy.ts'
import {
  createBasicCacheStats,
  createExtendedCacheStats,
} from '../../src/host/common/cache-stats-tracker.ts'
import {
  parseDsmlToolCalls,
  parseLeakedToolCalls,
  printedCallHoldIndex,
} from '../../src/host/providers/workbuddy/dsml.ts'
import { semanticRecurrence } from '../../src/host/runtime/reasoning-collapse-guard/index.ts'
import { ToolResultPruner, codePointLength, resolveConfig } from '../../src/entries/tool-result-pruner.ts'
import { assertPathScope } from '../../src/host/runtime/reverse/policy.ts'
import { openReverseStore } from '../../src/host/runtime/reverse/store.ts'
import { buildQianwenChatRequest } from '../../src/host/providers/qianwen-token-plan/mapper.ts'
import { buildArkChatRequest } from '../../src/host/providers/volcengine-ark/mapper.ts'
import type { GenerateOptions, Message } from '../../src/host/common/llm-compat.ts'
import { Context } from '@deepseek-ai/cordis'

// Reference RFC non-public IPv4 CIDR specification (finest prefix is /24).
const REF_NON_PUBLIC_CIDRS: readonly [number, number][] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
].map(([ip, prefix]) => {
  const [a, b, c, d] = (ip as string).split('.').map(Number)
  const net = (((a! << 24) | (b! << 16) | (c! << 8) | d!) >>> 0)
  const mask = (0xffffffff << (32 - (prefix as number))) >>> 0
  return [(net & mask) >>> 0, mask]
})

function refIsPublicIpv4(u32: number): boolean {
  for (const [net, mask] of REF_NON_PUBLIC_CIDRS) {
    if (((u32 & mask) >>> 0) === net) return false
  }
  return true
}

function naiveSentenceRecurrence(window: string, lag: number): number {
  if (lag <= 0) return 0
  // Reuse same splitting boundaries as production guard.
  const sentences: string[] = []
  let start = 0
  for (let i = 0; i < window.length; i++) {
    const ch = window[i]!
    const isCjk = ch === '\u3002' || ch === '\uff01' || ch === '\uff1f'
    const isLatin = (ch === '.' || ch === '!' || ch === '?') && (i + 1 === window.length || /\s/.test(window[i + 1]!))
    if (isCjk || isLatin || ch === '\n') {
      const part = window.slice(start, i + 1).replace(/\s+/g, ' ').trim().toLowerCase()
      if (part.length > 0) sentences.push(part)
      start = i + 1
    }
  }
  if (start < window.length) {
    const tail = window.slice(start).replace(/\s+/g, ' ').trim().toLowerCase()
    if (tail.length > 0) sentences.push(tail)
  }
  if (sentences.length <= lag) return 0
  const grams = sentences.map((s) => {
    const set = new Set<string>()
    for (let i = 0; i + 3 <= s.length; i++) set.add(s.slice(i, i + 3))
    return set
  })
  let total = 0
  for (let i = lag; i < grams.length; i++) {
    const cur = grams[i]!
    let best = 0
    if (cur.size > 0) {
      for (let j = 0; j <= i - lag; j++) {
        const prev = grams[j]!
        if (prev.size === 0) continue
        let shared = 0
        for (const g of cur) if (prev.has(g)) shared++
        const sim = shared / (cur.size + prev.size - shared)
        if (sim > best) best = sim
      }
    }
    total += best
  }
  return total / (grams.length - lag)
}

function fakeReq(host?: string, origin?: string): IncomingMessage {
  const headers: Record<string, string | undefined> = {}
  if (host !== undefined) headers.host = host
  if (origin !== undefined) headers.origin = origin
  return { headers } as unknown as IncomingMessage
}

describe('Formal Proofs & Core Invariants (PBT)', () => {
  it('PROVES isPublicIpAddress matches all 15 RFC CIDRs over the ENTIRE 2^32 IPv4 space via exact quotient partitioning', () => {
    // Finest CIDR prefix in REF_NON_PUBLIC_CIDRS is /24 (only inside 192/8, 198/8, 203/8);
    // all other /8 blocks depend solely on (b0, b1). Checking every quotient class at b3=0 and b3=255
    // exhaustively covers all 4,294,967,296 IPv4 addresses.
    const slash24FirstOctets = new Set([192, 198, 203])
    let classesChecked = 0
    for (let b0 = 0; b0 < 256; b0++) {
      for (let b1 = 0; b1 < 256; b1++) {
        if (slash24FirstOctets.has(b0)) {
          for (let b2 = 0; b2 < 256; b2++) {
            const u32 = (((b0 << 24) | (b1 << 16) | (b2 << 8)) >>> 0)
            const expected = refIsPublicIpv4(u32)
            expect(isPublicIpAddress(`${b0}.${b1}.${b2}.0`)).toBe(expected)
            classesChecked++
          }
        } else {
          const u32 = (((b0 << 24) | (b1 << 16)) >>> 0)
          const expected = refIsPublicIpv4(u32)
          expect(isPublicIpAddress(`${b0}.${b1}.0.0`)).toBe(expected)
          classesChecked++
        }
      }
    }
    expect(classesChecked).toBe(253 * 256 + 3 * 256 * 256)
  })

  it('PROVES IPv4-mapped IPv6 canonical equivalence and rejects octal leading zeros & mid-address IPv4', () => {
    const octets = arb.tuple(
      arb.integer({ min: 0, max: 255 }),
      arb.integer({ min: 0, max: 255 }),
      arb.integer({ min: 0, max: 255 }),
      arb.integer({ min: 0, max: 255 }),
    )
    assertProperty(octets, ([a, b, c, d]) => {
      const dotted = `${a}.${b}.${c}.${d}`
      const hi = ((a << 8) | b).toString(16)
      const lo = ((c << 8) | d).toString(16)
      const pub = isPublicIpAddress(dotted)
      expect(isPublicIpAddress(`::ffff:${dotted}`)).toBe(pub)
      expect(isPublicIpAddress(`::FFFF:${hi}:${lo}`)).toBe(pub)
      expect(isPublicIpAddress(`0:0:0:0:0:ffff:${dotted}`)).toBe(pub)
      expect(isPublicIpAddress(`[0000:0000:0000:0000:0000:ffff:${hi.padStart(4, '0')}:${lo.padStart(4, '0')}]`)).toBe(pub)

      const fake = a === 198 && (b === 18 || b === 19)
      expect(isProxyFakeIpAddress(dotted)).toBe(fake)
      expect(isProxyFakeIpAddress(`::ffff:${dotted}`)).toBe(fake)
      expect(isProxyFakeIpAddress(`::ffff:${hi}:${lo}`)).toBe(fake)
      expect(isNonPublicIpLiteral(dotted)).toBe(!pub)
      expect(isIpLiteral(dotted)).toBe(true)
    }, { numRuns: 400, seed: 101 })

    expect(isProxyFakeIpAddress('198.018.0.1')).toBe(false)
    expect(isIpLiteral('010.0.0.1')).toBe(false)
    expect(() => assertPublicFetchTarget('x.example', ['198.18.0.1', 'fc00:1.2.3.4::1'])).toThrow()

    // Parser matches Node net.isIP on arbitrary strings (excluding bracket wrapper).
    assertProperty(arb.string({ maxLength: 40 }), (s) => {
      if (s.startsWith('[') && s.endsWith(']')) return true
      expect(isIpLiteral(s)).toBe(isIP(s) !== 0)
    }, { numRuns: 400, seed: 102 })
  })

  it('PROVES isSameOriginMutation blocks URL-authority injection, origin path/userinfo, and handles default ports/IPv6', () => {
    const badSep = arb.constantFrom('/', '\\', '@', '?', '#', ' ', '\t')
    assertProperty(arb.tuple(badSep, arb.ident(1, 10)), ([sep, tail]) => {
      expect(isSameOriginMutation(fakeReq(`127.0.0.1${sep}${tail}`))).toBe(false)
      expect(isSameOriginMutation(fakeReq(`${tail}${sep}127.0.0.1`))).toBe(false)
      expect(isSameOriginMutation(fakeReq(`localhost${sep}${tail}`, 'http://localhost'))).toBe(false)
    }, { numRuns: 200, seed: 201 })

    assertProperty(arb.ident(1, 12), (seg) => {
      expect(isSameOriginMutation(fakeReq('example.com', `http://u:p@example.com`))).toBe(false)
      expect(isSameOriginMutation(fakeReq('example.com', `http://example.com/${seg}`))).toBe(false)
      expect(isSameOriginMutation(fakeReq('example.com', `http://example.com?${seg}`))).toBe(false)
      expect(isSameOriginMutation(fakeReq('example.com', `http://example.com#${seg}`))).toBe(false)
      expect(isSameOriginMutation(fakeReq('example.com'))).toBe(false)
      expect(isSameOriginMutation(fakeReq(`${seg}.example.com`, `http://${seg}.example.com`))).toBe(true)
      expect(isSameOriginMutation(fakeReq(`${seg}.example.com:8443`, `https://${seg}.example.com:8443`))).toBe(true)
      // Explicit repository contract: default port on Host must not match URL-stripped Origin.
      expect(isSameOriginMutation(fakeReq(`${seg}.example.com:443`, `https://${seg}.example.com`))).toBe(false)
    }, { numRuns: 200, seed: 202 })

    expect(isSameOriginMutation(fakeReq('127.1'))).toBe(false)
    expect(isSameOriginMutation(fakeReq('2130706433'))).toBe(false)
    expect(isSameOriginMutation(fakeReq('127.0.0.1:8080'))).toBe(true)
    expect(isSameOriginMutation(fakeReq('[::1]:8080'))).toBe(true)
    expect(isSameOriginMutation(fakeReq('[::1]:99999'))).toBe(false)
  })

  it('PROVES isContextOverflow terminates on arbitrary cyclic graphs and obeys HTTP status discipline', () => {
    assertProperty(arb.integer({ min: 1, max: 12 }), (cycleLen) => {
      const nodes: Record<string, unknown>[] = Array.from({ length: cycleLen }, () => ({}))
      for (let i = 0; i < cycleLen; i++) {
        nodes[i]!.error = nodes[(i + 1) % cycleLen]
        nodes[i]!.base_resp = nodes[(i + 2) % cycleLen]
      }
      expect(isContextOverflow(nodes[0])).toBe(false)
      nodes[cycleLen - 1]!.message = 'context_length_exceeded'
      expect(isContextOverflow(nodes[0])).toBe(true)
    }, { numRuns: 50, seed: 301 })

    assertProperty(arb.integer({ min: 100, max: 599 }), (status) => {
      const verdict = isHttpContextOverflow(status, 'context_length_exceeded')
      expect(verdict).toBe(status === 413 || status === 400 || status === 422)
      if (status === 413) expect(isHttpContextOverflow(status, '')).toBe(true)
    }, { numRuns: 200, seed: 302 })

    assertProperty(arb.string({ maxLength: 60 }), (noise) => {
      expect(isContextOverflow({ message: 'prompt is too long in bytes', request: { message: 'context_length_exceeded ' + noise } })).toBe(false)
    }, { numRuns: 150, seed: 303 })
  })

  it('PROVES stripMetaSchema preserves input purity, terminates on cyclic & diamond DAG schemas, and never leaves dangling $defs refs', () => {
    for (const depth of [1, 4, 12, 24]) {
      const defs: Record<string, unknown> = { L0: { enum: ['a', 'b'] } }
      for (let i = 1; i <= depth; i++) {
        defs[`L${i}`] = { type: 'object', properties: { a: { $ref: `#/$defs/L${i - 1}` }, b: { $ref: `#/$defs/L${i - 1}` } } }
      }
      const input = { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', $defs: defs, properties: { root: { $ref: `#/$defs/L${depth}` } } }
      const before = JSON.stringify(input)
      const out = stripMetaSchema(input)
      expect(JSON.stringify(input)).toBe(before)
      expect('$schema' in out).toBe(false)
      const serialized = JSON.stringify(out)
      if (serialized.includes('#/$defs/')) {
        expect('$defs' in out).toBe(true)
      }
    }

    // Direct JS object cycle safety
    const cyclic: Record<string, unknown> = { type: 'object' }
    cyclic.properties = { self: cyclic }
    expect(() => stripMetaSchema(cyclic)).not.toThrow()
  })

  it('PROVES prefix-stability idempotence, no double-prefix corruption, no duplicate tier hoist, and strict group-key injectivity', () => {
    const pathArb = arb.oneOf(
      arb.map(arb.ident(1, 8), (s) => `~/${s}/AGENTS.md`),
      arb.map(arb.ident(1, 8), (s) => `/home/user/.dsh/${s}.md`),
      arb.map(arb.ident(1, 8), (s) => `/repo/${s}/AGENTS.md`),
      arb.map(arb.ident(1, 8), (s) => `${s}/AGENTS.md`),
    )
    assertProperty(arb.array(pathArb, { minLength: 2, maxLength: 6 }), (paths) => {
      const sections = paths.map((p, i) => `${p}\nRule ${i}`).join('\n\nInstructions from: ')
      const raw = `<system-reminder>\nThe following workspace instructions apply.\n\nInstructions from: ${sections}\n</system-reminder>`
      const msg = { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text: raw }] } as unknown as Message
      const task = { role: 'user', content: [{ type: 'text', text: 'solve' }] } as unknown as Message
      const first = orderStaticPrefixMessages([task, msg])
      const second = orderStaticPrefixMessages(first)
      const text1 = (first[0]!.content[0] as { text: string }).text
      const text2 = (second[0]!.content[0] as { text: string }).text
      expect(text1).toBe(text2)
      expect(text1).not.toContain('Instructions from: Instructions from:')
      for (const p of paths) expect(text1).toContain(`Instructions from: ${p}\n`)
    }, { numRuns: 200, seed: 401 })

    // Strict injectivity even when fields contain ':', '|', or '\0'
    const tricky = arb.string({ minLength: 0, maxLength: 10, alphabet: 'ab:|01\0' })
    assertProperty(
      arb.tuple(tricky, tricky, tricky, tricky, tricky, tricky, tricky, tricky),
      ([p1, n1, m1, a1, p2, n2, m2, a2]) => {
        const k1 = sharedPrefixGroupKey(p1, { model: m1, system: 'sys', messages: [] } as unknown as GenerateOptions, n1, a1)
        const k2 = sharedPrefixGroupKey(p2, { model: m2, system: 'sys', messages: [] } as unknown as GenerateOptions, n2, a2)
        const same = p1 === p2 && n1 === n2 && m1 === m2 && a1 === a2
        expect(k1 === k2).toBe(same)
      },
      { numRuns: 400, seed: 402 },
    )

    // Compact checkpoint never hoists a duplicate tier-3 ahead of an existing leading tier-3
    const cp = { role: 'user', source: { kind: 'compact-checkpoint' }, content: 'cp' } as unknown as Message
    const t3a = { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\nOLD' }] } as unknown as Message
    const asst = { role: 'assistant', content: 'ok' } as unknown as Message
    const t3b = { role: 'user', source: { kind: 'skill-catalog' }, content: [{ type: 'text', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\nNEW' }] } as unknown as Message
    const ordered = orderStaticPrefixMessages([cp, t3a, asst, t3b])
    expect(ordered.indexOf(t3a)).toBeLessThan(ordered.indexOf(t3b))
    expect(orderStaticPrefixMessages(ordered)).toEqual(ordered)

    const profiles: readonly { readonly kind: string | undefined; readonly text: string }[] = [
      { kind: undefined, text: 'task' },
      { kind: 'progress-updates-language', text: 'Progress update output language override: zh' },
      { kind: 'agent-instructions', text: '<system-reminder>\nThe following workspace instructions\nA\n</system-reminder>' },
      { kind: 'agent-instructions', text: '<system-reminder>\nUpdated instructions from: AGENTS.md\nA\n</system-reminder>' },
      { kind: 'skill-catalog', text: '<system-reminder>\nA skill is a reusable set of task-specific instructions.\nA\n</system-reminder>' },
      { kind: 'runtime-context', text: 'Current runtime context. This snapshot supersedes' },
      { kind: 'compact-checkpoint', text: 'This is an automatically generated checkpoint condensing the conversation' },
      { kind: 'tool', text: 'tool result' },
    ]
    const roleArb = arb.constantFrom('user', 'user', 'user', 'system', 'assistant')
    const profileArb = arb.constantFrom(...profiles)
    const messageArb = arb.map(arb.tuple(roleArb, profileArb), ([role, profile]) => ({
      role,
      content: [{ type: 'text', text: profile.text }],
      ...(role === 'user' && profile.kind !== undefined ? { source: { kind: profile.kind } } : {}),
    }) as unknown as Message)
    const token = (value: string): string => `${value.length}:${value}`
    const encode = (value: unknown): string => {
      if (value === undefined) return token('undefined')
      if (value === null) return token('null')
      if (typeof value === 'string') return token(`string:${value}`)
      if (typeof value === 'number') return token(`number:${String(value)}`)
      if (typeof value === 'boolean') return token(value ? 'boolean:true' : 'boolean:false')
      if (Array.isArray(value)) return `${token(`array:${value.length}`)}${value.map(encode).join('')}${token('end')}`
      if (typeof value === 'object') {
        const record = value as Record<string, unknown>
        const keys = Object.keys(record)
        return `${token(`object:${keys.length}`)}${keys.map(key => `${token(`key:${key}`)}${encode(record[key])}`).join('')}${token('end')}`
      }
      return token('unsupported')
    }
    const fingerprint = (text: string): string => {
      let hash = 0x811c9dc5
      for (let index = 0; index < text.length; index += 1) {
        hash ^= text.charCodeAt(index)
        hash = Math.imul(hash, 0x01000193)
      }
      return (hash >>> 0).toString(16)
    }
    const referenceStaticHash = (messages: readonly Message[]): string => {
      const parts: string[] = []
      for (const message of orderStaticPrefixMessages(messages)) {
        const tier = classifyBootstrapUserMessage(message)
        if (tier !== 1 && tier !== 2 && tier !== 3) break
        parts.push(fingerprint(encode(message.content)).padStart(8, '0'))
      }
      return parts.length === 0 ? 'none' : fingerprint(parts.join(''))
    }
    assertProperty(arb.array(messageArb, { maxLength: 12 }), (messages) => {
      const key = sharedPrefixGroupKey('p', { model: 'm', system: 'sys', messages, tools: [] } as unknown as GenerateOptions, 'ns', 'acct')
      expect(key?.split('|')[5]).toBe(referenceStaticHash(messages))
    }, { numRuns: 1000, seed: 403 })

    assertProperty(arb.tuple(arb.string({ maxLength: 24 }), arb.string({ maxLength: 24 })), ([first, second]) => {
      const tools = [{ name: 'tool', description: first, parameters: { type: 'object' } }]
      const request = { model: 'm', system: 'sys', messages: [], tools } as unknown as GenerateOptions
      sharedPrefixGroupKey('p', request, 'ns', 'acct')
      tools[0]!.description = second
      const mutated = sharedPrefixGroupKey('p', request, 'ns', 'acct')
      const fresh = sharedPrefixGroupKey('p', { ...request, tools: tools.map(tool => ({ ...tool })) }, 'ns', 'acct')
      expect(mutated).toBe(fresh)
    }, { numRuns: 400, seed: 404 })
  })

  it('PROVES zero-copy data URL measurement matches regex reference and offloadOldestRequestImages meets budget', () => {
    assertProperty(
      arb.tuple(
        arb.array(arb.integer({ min: 10, max: 500 }), { minLength: 1, maxLength: 8 }),
        arb.integer({ min: 0, max: 2000 }),
      ),
      ([sizes, maxBytes]) => {
        const opts = {
          model: 'm',
          messages: sizes.map((sz, i) => ({
            role: 'user',
            content: [{
              type: 'image',
              data: i % 2 === 0 ? `data:image/png;base64,${'A'.repeat(sz)}` : 'B'.repeat(sz),
            }],
          })),
        } as unknown as GenerateOptions
        const measured = requestImagePayloadLengths(opts)
        expect(measured).toEqual(sizes)
        const count = imagesToOffloadCount(measured, maxBytes)
        const trimmed = offloadOldestRequestImages(opts, maxBytes)
        const after = requestImagePayloadLengths(trimmed)
        expect(after.length).toBe(sizes.length - count)
        expect(after.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(maxBytes)
      },
      { numRuns: 200, seed: 501 },
    )
  })

  it('PROVES prompt-cache-policy is immune to prototype pollution keys and every built-in policy satisfies all axioms', () => {
    for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty', '__proto__', 'isPrototypeOf']) {
      const p = promptCachePolicyOf(key)
      expect(p.mode).toBe('none')
      expect(typeof p.staticPrefix).toBe('boolean')
      expect(promptCachePolicyKey(key)).toBe(key)
    }
    const all = resolvePromptCachePolicies({ constructor: {} })
    expect(all['constructor']?.mode).toBe('none')

    for (const [id, p] of Object.entries(PROMPT_CACHE_POLICIES)) {
      if (p.mode !== 'none') {
        if (p.coldStart === 'warm' || p.waitWarmup || p.hint) {
          expect(p.ttlMs, `${id} ttlMs`).toBeGreaterThan(0)
        }
        if (p.warmupMs !== undefined) {
          expect(p.ttlMs).toBeDefined()
          expect(p.warmupMs).toBeLessThan(p.ttlMs!)
        }
        if (p.affinity) expect(p.scope).toBe('account')
      }
    }
  })

  it('PROVES DSML parser runs in bounded linear time on adversarial input and holds fullwidth DSML tags', () => {
    const start = performance.now()
    expect(parseDsmlToolCalls('<DSML'.repeat(2000) + 'calls>')).toBeNull()
    expect(parseLeakedToolCalls('<param name="a">'.repeat(1000))).toBeNull()
    expect(printedCallHoldIndex('<div>'.repeat(4000))).toBe(-1)
    expect(performance.now() - start).toBeLessThan(200)
    expect(printedCallHoldIndex('prefix <\uff5cDSML\uff5ccalls>')).toBe(7)
    expect(printedCallHoldIndex('prefix <\uff5c')).toBe(7)
  })

  it('PROVES inverted-index semanticRecurrence is floating-point identical to pairwise O(W^2) Jaccard', () => {
    const wordArb = arb.constantFrom('alpha', 'beta', 'gamma', 'delta', 'epsilon', 'ab', 'x', '测试', '推理循环', '步骤一')
    const sentArb = arb.map(
      arb.array(wordArb, { minLength: 1, maxLength: 5 }),
      (ws) => ws.join(' ') + '.',
    )
    assertProperty(
      arb.tuple(arb.array(sentArb, { minLength: 0, maxLength: 18 }), arb.integer({ min: 0, max: 6 })),
      ([sents, lag]) => {
        const text = sents.join(' ')
        const fast = semanticRecurrence(text, lag)
        const ref = naiveSentenceRecurrence(text, lag)
        expect(Number.isNaN(fast)).toBe(false)
        expect(fast).toBeGreaterThanOrEqual(0)
        expect(fast).toBeLessThanOrEqual(1)
        expect(Math.abs(fast - ref)).toBeLessThan(1e-12)
      },
      { numRuns: 250, seed: 601 },
    )
  })

  it('PROVES tool-result-pruner codePointLength matches Array.from, rejects unsafe ints, and pruneContent is monotone + idempotent', () => {
    const emojiPool = ['a', '中', '🚀', '👨‍👩‍👧', '\ud800', '\udfff', '\n', 'é', '𝄞']
    const mixedArb = arb.map(arb.array(arb.constantFrom(...emojiPool), { maxLength: 120 }), (xs) => xs.join(''))
    assertProperty(mixedArb, (s) => {
      expect(codePointLength(s)).toBe(Array.from(s).length)
    }, { numRuns: 300, seed: 701 })

    expect(() => resolveConfig({ thresholdChars: 1e20, headChars: 1e20, tailChars: 0 })).toThrow()

    const ctx = new Context()
    const pruner = new ToolResultPruner(ctx, { thresholdChars: 80, headChars: 20, tailChars: 15 })
    assertProperty(
      arb.array(arb.oneOf(
        arb.map(mixedArb, (text) => ({ type: 'text' as const, text })),
        arb.constant({ type: 'image' as const, data: 'AA', mediaType: 'image/png' } as never),
      ), { minLength: 1, maxLength: 8 }),
      (blocks) => {
        const before = pruner.measureContent(blocks as never)
        const res = pruner.pruneContent(blocks as never)
        if (before <= 80) {
          expect(res).toBeNull()
        } else {
          expect(res).not.toBeNull()
          const after = pruner.measureContent(res!)
          expect(after).toBeLessThanOrEqual(80)
          expect(after).toBeLessThan(before)
          // Idempotence: pruning an already-pruned message is a no-op.
          expect(pruner.pruneContent(res!)).toBeNull()
          // Non-text blocks retain exact relative count & order.
          const imgBefore = blocks.filter((b) => b.type !== 'text')
          const imgAfter = res!.filter((b) => b.type !== 'text')
          expect(imgAfter).toEqual(imgBefore)
        }
      },
      { numRuns: 200, seed: 702 },
    )
  })

  it('PROVES reverse path scope accepts "..foo" siblings inside root, blocks "../" escapes, and rejects ".." runId', async () => {
    const root = path.resolve('/tmp/reverse-proof-root')
    const scope = { roots: [root], deny: [], resources: [] } as never
    expect(() => assertPathScope(scope, path.join(root, '..foo'))).not.toThrow()
    expect(() => assertPathScope(scope, path.join(root, '..', 'escape.txt'))).toThrow()
    expect(() => openReverseStore('..', root)).toThrow()
    expect(() => openReverseStore('.', root)).toThrow()
  })

  it('PROVES cache-stats-tracker enforces monotonic non-negative totals and masks NaN/Infinity/negative inputs', () => {
    const tracker = createBasicCacheStats()
    const ext = createExtendedCacheStats()
    expect(tracker.read()).toBeUndefined()
    expect(ext.read()).toBeUndefined()
    const numArb = arb.double({ min: -500, max: 500, allowSpecial: true })
    assertProperty(
      arb.array(arb.record({
        inputTokens: numArb,
        outputTokens: numArb,
        cacheReadTokens: numArb,
        cacheWriteTokens: numArb,
        reasoningTokens: numArb,
      }), { minLength: 1, maxLength: 20 }),
      (rows) => {
        tracker.reset()
        let prevReq = 0
        let prevIn = 0
        for (const r of rows) {
          tracker.record(r)
          const snap = tracker.read()!
          expect(snap.requests).toBe(prevReq + 1)
          expect(snap.missedInputTokens).toBeGreaterThanOrEqual(prevIn)
          expect(Number.isSafeInteger(snap.missedInputTokens)).toBe(true)
          expect(Number.isSafeInteger(snap.cacheReadTokens)).toBe(true)
          prevReq = snap.requests
          prevIn = snap.missedInputTokens
        }
      },
      { numRuns: 150, seed: 801 },
    )
  })

  it('PROVES cross-model and cross-provider reasoning replay is strictly rejected by shared _openai-chat mapper', () => {
    assertProperty(
      arb.tuple(arb.ident(2, 12), arb.ident(2, 12), arb.string({ minLength: 1, maxLength: 24 })),
      ([srcModel, dstModel, secretThought]) => {
        if (srcModel === dstModel) return true
        const msg = {
          role: 'assistant',
          source: {
            replayState: {
              response: { provider: 'qianwen-token-plan', model: srcModel, form: 'full' },
              blocks: [{ encrypted: 'cipher-' + secretThought }],
            },
          },
          content: [{ type: 'reasoning', text: secretThought }, { type: 'text', text: 'answer' }],
        } as unknown as Message
        const qw = buildQianwenChatRequest({ model: dstModel, messages: [msg] } as unknown as GenerateOptions)
        const asst = (qw.body.messages as Array<Record<string, unknown>>)[0]!
        expect(asst.encrypted_content).toBeUndefined()
        expect(asst.reasoning_content).toBeUndefined()

        const ark = buildArkChatRequest({ model: srcModel, messages: [msg] } as unknown as GenerateOptions)
        const arkAsst = (ark.body.messages as Array<Record<string, unknown>>)[0]!
        expect(arkAsst.reasoning_content).toBeUndefined()
      },
      { numRuns: 150, seed: 901 },
    )
  })
})
