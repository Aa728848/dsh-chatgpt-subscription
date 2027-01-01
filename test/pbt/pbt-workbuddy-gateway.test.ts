import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
import { createThinkTagState, feedThinkTag, type ThinkTagSegment } from '../../src/host/providers/workbuddy/think-tag.ts'
import { classify401Refusal, untilNextCreditReset, readQueueRetryAfter, quotaSkipDelay } from '../../src/host/providers/workbuddy/adapter.ts'
import { guardEmptyTextParts, sanitizeText } from '../../src/host/providers/workbuddy/mapper.ts'
import { workBuddyHeaders } from '../../src/host/providers/workbuddy/client.ts'
import { withPromptCacheKey, workBuddyPromptCacheKey } from '../../src/host/providers/workbuddy/cache-key.ts'

function joined(segments: readonly ThinkTagSegment[]): { reasoning: string; text: string } {
  let reasoning = ''
  let text = ''
  for (const segment of segments) {
    if (segment.kind === 'reasoning') reasoning += segment.text
    else text += segment.text
  }
  return { reasoning, text }
}

/** Feed `input` cut at the given points, then flush. */
function feedChunked(input: string, cuts: readonly number[]): { reasoning: string; text: string } {
  const state = createThinkTagState()
  const points = [...new Set(cuts.map((cut) => cut % (input.length + 1)))].sort((a, b) => a - b)
  const segments: ThinkTagSegment[] = []
  let from = 0
  for (const point of [...points, input.length]) {
    segments.push(...feedThinkTag(state, input.slice(from, point)))
    from = point
  }
  segments.push(...feedThinkTag(state, '', true))
  return joined(segments)
}

describe('WorkBuddy gateway invariants', () => {
  it('PROVES the think-tag splitter is independent of how the stream is chunked', () => {
    const piece = arb.constantFrom('<think:6124c78e>', '</think:6124c78e>', 'abc', '<', '<thi', '</', '>', 'plan ', '\n')
    assertProperty(
      arb.tuple(arb.array(piece, { minLength: 0, maxLength: 12 }), arb.array(arb.nat(200), { maxLength: 8 })),
      ([pieces, cuts]) => {
        const input = pieces.join('')
        const whole = feedChunked(input, [])
        expect(feedChunked(input, cuts)).toEqual(whole)
        // Only tags are removed, and content that does not open with one passes through untouched.
        expect((whole.reasoning + whole.text).length).toBeLessThanOrEqual(input.length)
        if (!input.startsWith('<think:')) expect(whole).toEqual({ reasoning: '', text: input })
      },
      { numRuns: 300, seed: 1140 },
    )
  })

  it('PROVES the credit reset always lands on the next 04:00 Beijing time within a day', () => {
    assertProperty(arb.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 }), (now) => {
      const delay = untilNextCreditReset(now)
      expect(delay).toBeGreaterThan(0)
      expect(delay).toBeLessThanOrEqual(86_400_000)
      const beijing = new Date(now + delay + 8 * 3_600_000)
      expect([beijing.getUTCHours(), beijing.getUTCMinutes(), beijing.getUTCSeconds(), beijing.getUTCMilliseconds()])
        .toEqual([4, 0, 0, 0])
    }, { numRuns: 300, seed: 14018 })
  })

  it('PROVES a queue wait is bounded and only read from the structured field', () => {
    assertProperty(arb.integer({ min: -5, max: 100_000 }), (seconds) => {
      const parsed = readQueueRetryAfter(JSON.stringify({ code: 6020, data: { retry_after: seconds } }))
      if (seconds <= 0) expect(parsed).toBeUndefined()
      else expect(parsed).toBe(Math.min(seconds * 1000, 600_000))
      expect(readQueueRetryAfter(JSON.stringify({ code: 6020, requestId: `r${seconds}` }))).toBeUndefined()
    }, { numRuns: 200, seed: 6020 })
  })

  it('PROVES the quota skip never parks below the threshold or without a future reset', () => {
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 100 }), arb.integer({ min: 0, max: 100 }), arb.option(arb.integer({ min: -1_000, max: 1_000_000 }))),
      ([threshold, used, offset]) => {
        const now = 1_700_000_000_000
        const delay = quotaSkipDelay(threshold, used, offset === undefined ? null : now + offset, now)
        if (threshold === 0 || used < threshold || offset === undefined || offset <= 0) expect(delay).toBeUndefined()
        else expect(delay).toBe(offset)
      },
      { numRuns: 300, seed: 9100 },
    )
  })

  it('PROVES the empty-text guard leaves every non-empty text and every other part untouched', () => {
    const part = arb.oneOf(
      arb.map(arb.string({ maxLength: 4 }), (text) => ({ type: 'text', text })),
      arb.constant({ type: 'text' }),
      arb.constant({ type: 'text', text: null }),
      arb.constant({ type: 'image_url', image_url: { url: 'data:x' } }),
    )
    assertProperty(arb.array(part, { maxLength: 6 }), (parts) => {
      const [guarded] = guardEmptyTextParts([{ role: 'user', content: parts }]) as Array<{ content: Array<Record<string, unknown>> }>
      expect(guarded!.content).toHaveLength(parts.length)
      guarded!.content.forEach((after, index) => {
        const before = parts[index] as Record<string, unknown>
        if (before.type !== 'text') expect(after).toBe(before)
        else if (typeof before.text === 'string' && before.text.length > 0) expect(after).toBe(before)
        else expect(after.text).toBe(' ')
      })
    }, { numRuns: 200, seed: 11151 })
  })

  it('PROVES the cache-key splice keeps the body valid JSON and the key stable per account and session', () => {
    assertProperty(arb.tuple(arb.map(arb.ident(1, 8), (id) => `uid-${id}`), arb.option(arb.ident(1, 8))), ([account, session]) => {
      const key = workBuddyPromptCacheKey(account, session)
      expect(workBuddyPromptCacheKey(account, session)).toBe(key)
      expect(key).not.toContain(account)
      const body = withPromptCacheKey(JSON.stringify({ model: 'm', messages: [] }), key)
      expect(JSON.parse(body)).toEqual({ prompt_cache_key: key, model: 'm', messages: [] })
      expect(withPromptCacheKey(body, 'other')).toBe(body)
    }, { numRuns: 120, seed: 1913 })
  })
})

describe('WorkBuddy risk-control state machine invariants', () => {
  it('PROVES 401 classification precedence: revoked markers > Session has been revoked > invalid_token/code > bare', () => {
    const piece = arb.constantFrom(
      '<html>', '</html>', '401', '"code":', '12153', '"code":11128', 'msg:', 'refresh token revoked',
      'Session has been revoked', 'invalid_grant', 'unauthorized', ' ', '\n', 'port 11128', 'x',
    )
    const challenge = arb.constantFrom(
      '',
      'Bearer realm="copilot"',
      'Bearer error="invalid_token"',
      'Bearer error="invalid_token", error_description="Session has been revoked, please login again"',
      'Bearer realm="copilot", error_description="Session has been revoked"',
    )
    assertProperty(arb.tuple(arb.array(piece, { minLength: 0, maxLength: 14 }), challenge, arb.boolean()), ([parts, auth, passHeader]) => {
      const body = parts.join('')
      const headers = passHeader ? new Headers({ 'www-authenticate': auth }) : undefined
      const effChallenge = passHeader ? auth : ''
      const kind = classify401Refusal(body, headers)
      expect(['bare', 'session-revoked', 'rt-revoked', 'token-refused']).toContain(kind)
      const hasRtRevoked = /offline user session not found|refresh token revoked/i.test(body) || /"code"\s*:\s*12153\b/.test(body)
      const hasSessionRevoked = /session has been revoked/i.test(effChallenge) || /session has been revoked/i.test(body)
      if (hasRtRevoked) expect(kind).toBe('rt-revoked')
      else if (hasSessionRevoked) expect(kind).toBe('session-revoked')
      else if (/invalid_token/i.test(effChallenge)) expect(kind).toBe('token-refused')
      if (body === '<html>' || body === '') {
        if (effChallenge === '' || effChallenge === 'Bearer realm="copilot"') expect(kind).toBe('bare')
      }
    }, { numRuns: 400, seed: 12153 })
  })

  it('PROVES sanitizeText is idempotent, strips NULs, and never hyphenates bare port/id digits', () => {
    const piece = arb.constantFrom(
      'You are an AI agent powered by DeepSeek Harness.',
      'you are an ai agent powered by deepseek harness',
      'Tokens prefixed with @',
      'Tokens prefixed\n  with   @',
      'code 11128',
      '错误码: 11128',
      '"code":11128',
      'port 11128',
      '11128',
      '11-128',
      'Codex CLI is an open source project led by OpenAI.',
      '\u0000',
      ' ',
      '\n',
      'abc',
    )
    assertProperty(arb.array(piece, { minLength: 0, maxLength: 20 }), (parts) => {
      const input = parts.join('')
      const once = sanitizeText(input)
      expect(sanitizeText(once)).toBe(once)
      expect(once.includes('\u0000')).toBe(false)
      expect(once.toLowerCase().includes('tokens prefixed with @')).toBe(false)
      expect(once.includes('port 11-128')).toBe(false)
      expect(/(?<![a-z])(?:code|错误码)\s*[:：]?\s*11128(?!\d)/i.test(once)).toBe(false)
    }, { numRuns: 300, seed: 11128 })
  })

  it('PROVES workBuddyHeaders emits single-valued lowercase keys matching one persona and official id shapes', () => {
    const product = arb.constantFrom('workbuddy', 'cli', 'vscode')
    const domain = arb.constantFrom('copilot.tencent.com', 'www.workbuddy.ai')
    const asChat = arb.boolean()
    assertProperty(arb.tuple(product, domain, asChat), ([p, d, chat]) => {
      const cred = { accessToken: 't', domain: d, uid: 'u-1', backend: `https://${d}` }
      const h = chat
        ? workBuddyHeaders(cred, {}, { sessionId: 's1', turnKey: 't1', product: p as 'workbuddy' | 'cli' | 'vscode' })
        : workBuddyHeaders(cred, {}, undefined, { product: p as 'workbuddy' | 'cli' | 'vscode' })
      expect(Object.keys(h).every((k) => k === k.toLowerCase())).toBe(true)
      expect(h['user-agent']).toBeDefined()
      expect(h['user-agent']).not.toContain(',')
      expect(h['x-ide-name']).not.toContain(',')
      if (p === 'workbuddy') {
        expect(h['x-ide-name']).toBe('WorkBuddy')
        expect(h['user-agent'].startsWith('WorkBuddy/')).toBe(true)
      } else if (p === 'cli') {
        expect(h['x-ide-name']).toBe('CLI')
        expect(h['user-agent'].startsWith('CLI/')).toBe(true)
        expect(JSON.stringify(h)).not.toContain('CodeBuddyIDE')
      } else {
        expect(h['x-ide-name']).toBe('VSCode')
      }
      if (chat) {
        expect(h['x-conversation-id']).toBeDefined()
        expect(h['x-request-id']).toBe(h['x-conversation-message-id'])
        expect(h['x-request-id']).toMatch(/^[0-9a-f]{32}$/)
        expect(h['x-conversation-request-id']).toMatch(/^[0-9a-f]{32}$/)
      } else {
        expect(h['x-conversation-id']).toBeUndefined()
        expect(h['x-request-id']).toBeUndefined()
      }
    },  { numRuns: 200, seed: 19200 })
  })
})
