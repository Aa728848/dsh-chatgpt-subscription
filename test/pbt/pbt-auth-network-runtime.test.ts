/**
 * Property-based tests for auth/token-store decoding, proxy-manager URL/NO_PROXY/
 * bypass/OS-registry parsers, fetch-address-policy SSRF invariants, same-origin
 * mutation guards, tool-runaway detection (ABAB unordered dedupe, cyclic objects,
 * BigInt, exempt tools, normalizeToolErrorFamily), reasoning-collapse-guard metrics,
 * Kimi tool-argument guard, and compat version sync.
 */
import fs from 'node:fs'
import type { IncomingMessage } from 'node:http'
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import {
  isLoopbackHostname,
  noProxyBypasses,
  normalizeProxyUrl,
  parseEnvProxy,
  parseLinuxSystemProxy,
  parseMacOsScutilProxy,
  parseNoProxy,
  parseWindowsProxyRegistry,
  proxyAgentOptions,
  shouldBypassProxy,
  stripDispatchHeaders,
} from '../../src/host/infra/network/proxy-manager.ts'
import {
  assertPublicFetchTarget,
  isIpLiteral,
  isNonPublicIpLiteral,
  isProxyFakeIpAddress,
  isPublicIpAddress,
} from '../../src/host/infra/network/fetch-address-policy.ts'
import { isSameOriginMutation } from '../../src/host/common/same-origin.ts'
import {
  DEFAULT_REMIND_AFTER_OCCURRENCES,
  TOOL_RUNAWAY_EXEMPT_TOOLS,
  canonicalToolCallKey,
  createExactRepeatBreaker,
  createReadOnlySpinTracker,
  createToolRunawayGuard,
  isToolRunawayExemptTool,
  normalizeToolErrorFamily,
} from '../../src/host/common/tool-runaway.ts'
import {
  collapseScore,
  distinctSentenceRatio,
  resolveGuardOptions,
  semanticRecurrence,
  splitSentences,
} from '../../src/host/runtime/reasoning-collapse-guard/index.ts'
import { parseSecurityPayload } from '../../src/host/infra/storage/token-store-macos.ts'
import {
  isKimiToolArgumentGuardCode,
  repairAskUserQuestionArgumentWhitespace,
  toolArgumentLimit,
  TOOL_ARGUMENT_BYTES_EXCEEDED_CODE,
  TOOL_ARGUMENT_REPEATED_KEY_CODE,
} from '../../src/host/providers/kimi-code/tool-argument-guard.ts'
import {
  QODER_GUARD_DEFAULT_MAX_CONCURRENCY,
  QODER_GUARD_DEFAULT_WAIT_MS,
} from '../../src/host/providers/qoder/traffic-guard.ts'
import { progressUpdatesProjection } from '../../src/host/runtime/progress-updates/projection.ts'
import { MAX_UPDATES } from '../../src/host/runtime/progress-updates/store.ts'
import { NOTIFY_USER_TOOL } from '../../src/host/runtime/progress-updates/tool.ts'
import { PLUGIN_VERSION } from '../../src/compat.ts'

function fakeReq(host?: string, origin?: string): IncomingMessage {
  const headers: Record<string, string | undefined> = {}
  if (host !== undefined) headers.host = host
  if (origin !== undefined) headers.origin = origin
  return { headers } as unknown as IncomingMessage
}

describe('Auth, Network, Proxy & Runtime Guards (PBT)', () => {
  it('PROVES normalizeProxyUrl is idempotent, preserves explicit http/https/socks schemes, and returns empty on whitespace', () => {
    const hostArb = arb.map(
      arb.tuple(arb.ident(1, 10), arb.integer({ min: 1, max: 65535 })),
      ([h, p]) => `${h}.proxy.local:${p}`,
    )
    const schemeArb = arb.constantFrom('', 'http://', 'https://', 'socks://', 'socks5://', 'HTTP://', 'HTTPS://')
    const wsArb = arb.constantFrom('', ' ', '  ', '\t')

    assertProperty(
      arb.tuple(wsArb, schemeArb, hostArb, wsArb),
      ([pre, scheme, host, post]) => {
        const once = normalizeProxyUrl(`${pre}${scheme}${host}${post}`)
        const twice = normalizeProxyUrl(once)
        expect(twice).toBe(once)
        expect(once).toMatch(/^(?:https?|socks5?):\/\//i)
        if (scheme === '') expect(once).toBe(`http://${host}`)
        else expect(once).toBe(`${scheme}${host}`)
      },
      { numRuns: 150, seed: 5001 },
    )
    for (const blank of ['', ' ', '\t\n  ']) {
      expect(normalizeProxyUrl(blank)).toBe('')
    }

    // proxyAgentOptions keeps explicit connectTimeout and omits allowH2 unless false
    const optAuto = proxyAgentOptions('http://127.0.0.1:7890')
    expect(optAuto.connectTimeout).toBeGreaterThan(0)
    expect('allowH2' in optAuto).toBe(false)
    const optH1 = proxyAgentOptions('http://127.0.0.1:7890', false, 15_000)
    expect(optH1.allowH2).toBe(false)
    expect(optH1.headersTimeout).toBe(15_000)
  })

  it('PROVES NO_PROXY & shouldBypassProxy always bypass loopback, honor wildcard/domain-suffix/host:port, and resist sibling suffix collisions', () => {
    const labelArb = arb.string({ minLength: 1, maxLength: 10, alphabet: 'abcdefghijklmnopqrstuvwxyz0123456789' })
    const portArb = arb.integer({ min: 1, max: 65535 })

    // Loopback (127.0.0.0/8, localhost, *.localhost, ::1) always bypasses proxy regardless of NO_PROXY
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 255 }), arb.integer({ min: 0, max: 255 }), arb.integer({ min: 0, max: 255 }), portArb, labelArb),
      ([b1, b2, b3, port, sub]) => {
        expect(isLoopbackHostname(`127.${b1}.${b2}.${b3}`)).toBe(true)
        expect(shouldBypassProxy(`http://127.${b1}.${b2}.${b3}:${port}/v1`)).toBe(true)
        expect(isLoopbackHostname('localhost')).toBe(true)
        expect(isLoopbackHostname(`${sub}.localhost`)).toBe(true)
        expect(shouldBypassProxy(`http://${sub}.localhost:${port}/`)).toBe(true)
        expect(isLoopbackHostname('::1')).toBe(true)
        expect(shouldBypassProxy(`http://[::1]:${port}/`)).toBe(true)
      },
      { numRuns: 150, seed: 5002 },
    )

    // Domain suffix & port matching without partial-label false positives (notexample.com != example.com)
    assertProperty(
      arb.tuple(labelArb, labelArb, portArb, portArb),
      ([sub, domain, p1, p2]) => {
        const base = `${domain}.example`
        expect(noProxyBypasses(base, String(p1), base)).toBe(true)
        expect(noProxyBypasses(`${sub}.${base}`, String(p1), base)).toBe(true)
        expect(noProxyBypasses(`${sub}.${base}`, String(p1), `.${base}`)).toBe(true)
        expect(noProxyBypasses(`evil${base}`, String(p1), base)).toBe(false)
        expect(noProxyBypasses(base, String(p1), '*')).toBe(true)
        expect(noProxyBypasses(base, String(p1), `${base}:${p1}`)).toBe(true)
        if (p1 !== p2) {
          expect(noProxyBypasses(base, String(p2), `${base}:${p1}`)).toBe(false)
        }
        // Invalid URL string fails closed (false) without throwing
        expect(shouldBypassProxy('not a url', '*')).toBe(false)
      },
      { numRuns: 150, seed: 5003 },
    )

    // Env proxy precedence: HTTPS_PROXY > HTTP_PROXY > ALL_PROXY, envFile=null disables disk reads
    expect(parseEnvProxy({ ALL_PROXY: 'a:1', HTTP_PROXY: 'b:2', HTTPS_PROXY: 'c:3' }, { envFile: null })).toBe('http://c:3')
    expect(parseEnvProxy({ ALL_PROXY: 'a:1', HTTP_PROXY: 'b:2' }, { envFile: null })).toBe('http://b:2')
    expect(parseEnvProxy({}, { envFile: null })).toBeNull()
    expect(parseNoProxy({ NO_PROXY: ' foo.local , bar.local ' }, { envFile: null })).toBe('foo.local , bar.local')
    expect(parseNoProxy({}, { envFile: null })).toBe('')
  })

  it('PROVES Windows registry, macOS scutil, and Linux gsettings proxy parsers enforce enabled flag, protocol precedence, and IPv6 bracketing', () => {
    const portArb = arb.integer({ min: 1, max: 65535 })
    const hostArb = arb.map(arb.ident(1, 8), (h) => `${h}.corp`)
    assertProperty(
      arb.tuple(hostArb, portArb, portArb, arb.boolean()),
      ([host, httpPort, httpsPort, enabled]) => {
        const regOut = [
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
          `    ProxyEnable    REG_DWORD    ${enabled ? '0x1' : '0x0'}`,
          `    ProxyServer    REG_SZ    http=${host}:${httpPort};https=${host}:${httpsPort}`,
        ].join('\r\n')
        const parsedWin = parseWindowsProxyRegistry(regOut)
        expect(parsedWin).toBe(enabled ? `http://${host}:${httpsPort}` : null)

        const socksOnly = [
          '    ProxyEnable    REG_DWORD    1',
          `    ProxyServer    REG_SZ    socks=${host}:${httpPort}`,
        ].join('\n')
        expect(parseWindowsProxyRegistry(socksOnly)).toBe(`socks5://${host}:${httpPort}`)

        const scutilOut = [
          '<dictionary> {',
          `  HTTPEnable : ${enabled ? '1' : '0'}`,
          `  HTTPProxy : ${host}`,
          `  HTTPPort : ${httpPort}`,
          `  HTTPSEnable : ${enabled ? '1' : '0'}`,
          `  HTTPSProxy : ${host}`,
          `  HTTPSPort : ${httpsPort}`,
          '}',
        ].join('\n')
        expect(parseMacOsScutilProxy(scutilOut)).toBe(enabled ? `http://${host}:${httpsPort}` : null)

        const linux = parseLinuxSystemProxy((key) => {
          if (key === 'org.gnome.system.proxy mode') return enabled ? "'manual'" : "'none'"
          if (key === 'org.gnome.system.proxy.https host') return `'${host}'`
          if (key === 'org.gnome.system.proxy.https port') return String(httpsPort)
          return null
        })
        expect(linux).toBe(enabled ? `http://${host}:${httpsPort}` : null)
      },
      { numRuns: 100, seed: 5004 },
    )

    // Linux IPv6 host bracketing
    const v6 = parseLinuxSystemProxy((key) => {
      if (key === 'org.gnome.system.proxy mode') return "'manual'"
      if (key === 'org.gnome.system.proxy.socks host') return "'fd00::1'"
      if (key === 'org.gnome.system.proxy.socks port') return '1080'
      return null
    })
    expect(v6).toBe('socks5://[fd00::1]:1080')

    // stripDispatchHeaders removes banned headers case-insensitively on both array & record forms
    let captured: unknown
    const wrapped = stripDispatchHeaders(
      {
        dispatch(opts: Record<string, unknown>) { captured = opts.headers; return true },
        close() {},
        destroy() {},
      },
      ['X-Secret', 'User-Agent'],
    )
    ;(wrapped as unknown as { dispatch: (o: Record<string, unknown>, h: unknown) => boolean }).dispatch(
      { headers: { 'x-secret': '1', 'Authorization': 'ok', 'USER-AGENT': 'bot' } },
      null,
    )
    expect(captured).toEqual({ Authorization: 'ok' })
    ;(wrapped as unknown as { dispatch: (o: Record<string, unknown>, h: unknown) => boolean }).dispatch(
      { headers: [['X-SECRET', '1'], ['accept', 'json']] },
      null,
    )
    expect(captured).toEqual([['accept', 'json']])
  })

  it('PROVES tool-runaway canonicalToolCallKey is key-order invariant and safe on cyclic graphs, BigInt, Set, Map & RegExp', () => {
    const keyValArb = arb.uniqueArray(
      arb.tuple(arb.ident(1, 8), arb.oneOf<unknown>(arb.integer(), arb.string({ maxLength: 10 }), arb.boolean(), arb.constant(null))),
      { minLength: 1, maxLength: 8, key: ([k]) => k },
    )
    assertProperty(arb.tuple(arb.ident(1, 10), keyValArb), ([tool, pairs]) => {
      const fwd = Object.fromEntries(pairs)
      const rev = Object.fromEntries([...pairs].reverse())
      expect(canonicalToolCallKey(tool, fwd)).toBe(canonicalToolCallKey(tool, rev))
    }, { numRuns: 150, seed: 5005 })

    // Cyclic object + BigInt + Set + Map + RegExp never throw and produce distinct BigInt keys
    const cycA: Record<string, unknown> = { count: 9007199254740993n, rx: /foo/gi, s: new Set([1, 2]), m: new Map([['k', 3n]]) }
    cycA.self = cycA
    const cycB: Record<string, unknown> = { count: 9007199254740994n, rx: /foo/gi, s: new Set([1, 2]), m: new Map([['k', 3n]]) }
    cycB.self = cycB
    const kA = canonicalToolCallKey('t', cycA)
    const kB = canonicalToolCallKey('t', cycB)
    expect(kA).toContain('[Circular]')
    expect(kA).not.toBe(kB)
  })

  it('PROVES tool-runaway ABAB cycle folds continuous A,B,A,B,... into ONE unordered episode, honors exempt tools, and normalizes error families', () => {
    // Continuous alternating A,B,A,B,A,B... of length 4..16 produces strictly ONE abab_action_cycle signal
    assertProperty(
      arb.tuple(arb.ident(2, 8), arb.ident(2, 8), arb.integer({ min: 4, max: 16 })),
      ([toolA, toolB, len]) => {
        if (toolA === toolB) return true
        const guard = createToolRunawayGuard({ remindOnAbabCycle: true, remindAfterOccurrences: 99 })
        let reminders = 0
        for (let i = 0; i < len; i++) {
          const r = guard.observe({ toolName: i % 2 === 0 ? toolA : toolB, arguments: { i: i % 2 } })
          if (r !== undefined) {
            expect(r.kind).toBe('abab_action_cycle')
            reminders++
          }
        }
        const ababSignals = guard.signals.filter((s) => s.kind === 'abab_action_cycle')
        expect(ababSignals.length).toBe(1)
        expect(reminders).toBe(1)
      },
      { numRuns: 100, seed: 5006 },
    )

    // Exempt tools neither break nor inflate ReadOnlySpinTracker or ExactRepeatBreaker
    const exemptArb = arb.constantFrom(...TOOL_RUNAWAY_EXEMPT_TOOLS)
    assertProperty(
      arb.tuple(arb.array(exemptArb, { minLength: 1, maxLength: 5 }), arb.integer({ min: 1, max: 5 })),
      ([exempts, reads]) => {
        const spin = createReadOnlySpinTracker()
        for (let i = 0; i < reads; i++) {
          expect(spin.observe('read')).toBe(i + 1)
          for (const ex of exempts) {
            expect(isToolRunawayExemptTool(ex)).toBe(true)
            expect(spin.observe(ex)).toBe(i + 1)
          }
        }
        expect(spin.observe('write_file')).toBe(0)

        const breaker = createExactRepeatBreaker({
          reminder: (c) => (c >= DEFAULT_REMIND_AFTER_OCCURRENCES ? `remind:${c}` : undefined),
          forceStopAt: 4,
          handoffVeto: 'STOP',
        })
        for (const ex of exempts) {
          for (let i = 0; i < 6; i++) {
            expect(breaker.checkBeforeExecute('s1', ex, { x: 1 })).toBeUndefined()
            expect(breaker.recordAfterExecute('s1', ex, { x: 1 })).toBeUndefined()
          }
        }
      },
      { numRuns: 80, seed: 5007 },
    )

    // normalizeToolErrorFamily collapses drifting numbers to '#', drops subsequent lines, caps at 200 chars, idempotent
    assertProperty(
      arb.tuple(
        arb.string({ minLength: 1, maxLength: 30, alphabet: 'abcdefghijklmnopqrstuvwxyz _-:' }),
        arb.integer({ min: 0, max: 999_999 }),
        arb.integer({ min: 0, max: 999_999 }),
        arb.string({ maxLength: 40 }),
      ),
      ([prefix, n1, n2, secondLine]) => {
        const f1 = normalizeToolErrorFamily(`${prefix}${n1}ms\n${secondLine}`)
        const f2 = normalizeToolErrorFamily(`${prefix}${n2}ms\r\nother tail`)
        expect(f1).toBe(f2)
        expect(f1.length).toBeLessThanOrEqual(200)
        expect(f1).not.toMatch(/\d/)
        expect(normalizeToolErrorFamily(f1)).toBe(f1)
      },
      { numRuns: 150, seed: 5008 },
    )
    expect(normalizeToolErrorFamily(undefined)).toBe('unknown')
    expect(normalizeToolErrorFamily('')).toBe('unknown')
  })

  it('PROVES reasoning-collapse-guard collapseScore, distinctSentenceRatio, semanticRecurrence stay in [0, 1] and satisfy monotonicity/boundary axioms', () => {
    const wordArb = arb.constantFrom('check', 'verify', 'state', 'branch', 'loop', '验证', '推理', '步骤')
    const sentArb = arb.map(arb.array(wordArb, { minLength: 2, maxLength: 6 }), (ws) => ws.join(' ') + '.')
    assertProperty(
      arb.tuple(arb.array(sentArb, { minLength: 0, maxLength: 16 }), arb.integer({ min: 2, max: 12 }), arb.integer({ min: 0, max: 6 })),
      ([sents, n, lag]) => {
        const text = sents.join(' ')
        const cs = collapseScore(text, n)
        const dsr = distinctSentenceRatio(text)
        const sr = semanticRecurrence(text, lag)
        for (const v of [cs, dsr, sr]) {
          expect(Number.isFinite(v)).toBe(true)
          expect(v).toBeGreaterThanOrEqual(0)
          expect(v).toBeLessThanOrEqual(1)
        }
        if (text.length < n) expect(cs).toBe(0)
        const split = splitSentences(text)
        if (split.length > 0) {
          expect(Math.abs(dsr - new Set(split).size / split.length)).toBeLessThan(1e-12)
        }
      },
      { numRuns: 150, seed: 5009 },
    )

    // Verbatim repetition converges to high collapseScore, low distinctSentenceRatio, and semanticRecurrence === 1
    assertProperty(arb.integer({ min: 10, max: 20 }), (reps) => {
      const unit = 'Re-checking the exact same branch condition again.'
      const loopText = Array.from({ length: reps }, () => unit).join(' ')
      expect(collapseScore(loopText, 8)).toBeGreaterThan(0.8)
      expect(distinctSentenceRatio(loopText)).toBeCloseTo(1 / reps, 10)
      expect(semanticRecurrence(loopText, 3)).toBeCloseTo(1, 10)
    }, { numRuns: 20, seed: 5010 })

    // Decimals & file names must NOT split mid-token
    expect(splitSentences('version 1.2.3 in src/app.ts works.')).toEqual(['version 1.2.3 in src/app.ts works.'])

    // resolveGuardOptions clamps low-literal path >= high path and rejects out-of-range thresholds
    const resolved = resolveGuardOptions({ threshold: 0.7, semanticThreshold: 0.6, semanticStrictThreshold: 0.2, semanticLiteralFloor: 0.9 })
    expect(resolved.semanticStrictThreshold).toBeGreaterThanOrEqual(resolved.semanticThreshold)
    expect(resolved.semanticLiteralFloor).toBeLessThanOrEqual(resolved.threshold)
    expect(resolved.semanticStrictConfirmations).toBeGreaterThan(resolved.semanticConfirmations)
    expect(() => resolveGuardOptions({ threshold: 1 })).toThrow()
    expect(() => resolveGuardOptions({ threshold: 0 })).toThrow()
    expect(() => resolveGuardOptions({ ngramSize: 1 })).toThrow()
  })

  it('PROVES parseSecurityPayload decodes both plain and hex-encoded UTF-8 macOS Keychain JSON payloads identically', () => {
    assertProperty(
      arb.record({
        token: arb.ident(4, 20),
        alias: arb.unicodeString({ minLength: 1, maxLength: 20 }),
        count: arb.integer({ min: 0, max: 1000 }),
      }),
      (doc) => {
        const json = JSON.stringify(doc)
        const hexLower = Buffer.from(json, 'utf8').toString('hex')
        const hexUpper = hexLower.toUpperCase()
        expect(parseSecurityPayload(json + '\n')).toEqual(doc)
        expect(parseSecurityPayload(hexLower + '\n')).toEqual(doc)
        expect(parseSecurityPayload(hexUpper + '\r\n')).toEqual(doc)
      },
      { numRuns: 100, seed: 5011 },
    )
  })

  it('PROVES fetch-address-policy IPv6 private/ULA/link-local & same-origin cross-checks hold', () => {
    const hex4 = arb.hex(1, 4)
    assertProperty(hex4, (seg) => {
      // ULA fc00::/7 and link-local fe80::/10 are always non-public
      expect(isPublicIpAddress(`fd00::${seg}`)).toBe(false)
      expect(isPublicIpAddress(`fc00::${seg}`)).toBe(false)
      expect(isPublicIpAddress(`fe80::${seg}`)).toBe(false)
      expect(isNonPublicIpLiteral(`fd00::${seg}`)).toBe(true)
      expect(isIpLiteral(`fd00::${seg}`)).toBe(true)
      expect(isProxyFakeIpAddress(`fd00::${seg}`)).toBe(false)
      expect(() => assertPublicFetchTarget('host.example', [`fd00::${seg}`])).toThrow()
    }, { numRuns: 80, seed: 5012 })

    // Same-origin rejects mismatched scheme/host/port and accepts exact Host == Origin authority
    assertProperty(
      arb.tuple(arb.ident(2, 10), arb.integer({ min: 1024, max: 60000 }), arb.integer({ min: 1024, max: 60000 })),
      ([host, p1, p2]) => {
        expect(isSameOriginMutation(fakeReq(`${host}.test:${p1}`, `https://${host}.test:${p1}`))).toBe(true)
        if (p1 !== p2) {
          expect(isSameOriginMutation(fakeReq(`${host}.test:${p1}`, `https://${host}.test:${p2}`))).toBe(false)
        }
        expect(isSameOriginMutation(fakeReq(`${host}.test:${p1}`, 'null'))).toBe(false)
      },
      { numRuns: 100, seed: 5013 },
    )
  })

  it('PROVES Kimi tool-argument guard codes/limits, Qoder traffic-guard defaults, progressUpdatesProjection PTC fold, and PLUGIN_VERSION sync', () => {
    expect(isKimiToolArgumentGuardCode(TOOL_ARGUMENT_BYTES_EXCEEDED_CODE)).toBe(true)
    expect(isKimiToolArgumentGuardCode(TOOL_ARGUMENT_REPEATED_KEY_CODE)).toBe(true)
    expect(isKimiToolArgumentGuardCode('OTHER')).toBe(false)
    assertProperty(arb.ident(1, 16), (tool) => {
      expect(toolArgumentLimit(tool)).toBeGreaterThan(0)
    }, { numRuns: 40, seed: 5014 })
    // Repairing ask_user_question whitespace leaves non-question tools untouched
    const raw = '{"q":"hello   world"}'
    expect(repairAskUserQuestionArgumentWhitespace('other_tool', raw)).toBe(raw)
    expect(QODER_GUARD_DEFAULT_MAX_CONCURRENCY).toBe(2)
    expect(QODER_GUARD_DEFAULT_WAIT_MS).toBe(2_000)

    // progressUpdatesProjection folds both native tool/call and PTC tool/ptc-dispatch, strips blank titles, and enforces MAX_UPDATES
    const proj = progressUpdatesProjection()
    assertProperty(
      arb.array(
        arb.record({
          ptc: arb.boolean(),
          title: arb.oneOf(arb.constant(''), arb.constant('   '), arb.ident(1, 10)),
          message: arb.ident(1, 20),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      (items) => {
        let st = proj.init({ id: 'sess-p' }, 0)
        items.forEach((item, i) => {
          const seq = i + 1
          const time = 1_700_000_000_000 + seq * 100
          const payload = { title: item.title, message: item.message }
          st = proj.apply(st, item.ptc
            ? { type: 'tool/ptc-dispatch', seq, time, data: { name: NOTIFY_USER_TOOL, arguments: payload } }
            : { type: 'tool/call', seq, time, data: { name: NOTIFY_USER_TOOL, arguments: JSON.stringify(payload) } })
        })
        expect(st.updates.length).toBe(Math.min(items.length, MAX_UPDATES))
        const tail = items.slice(-st.updates.length)
        st.updates.forEach((u, i) => {
          expect(u.message).toBe(tail[i]!.message)
          expect(u.source).toBe('sess-p')
          const trimmed = tail[i]!.title.trim()
          expect(u.title).toBe(trimmed === '' ? undefined : trimmed)
        })
      },
      { numRuns: 50, seed: 5015 },
    )

    // PLUGIN_VERSION in src/compat.ts always equals package.json version
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8')) as { version: string }
    expect(PLUGIN_VERSION).toBe(pkg.version)
  })
})
