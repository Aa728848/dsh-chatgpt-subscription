import { describe, expect, it } from 'vitest'
import {
  fittedSummaryOutputCap,
  isAssistantReply,
  resolveEngineQuoteTokens,
  toolPairingBalancedAfter,
  toolPairingBalancedBefore,
  unreadStepIndex,
  type PairingEvent,
  type PairingSession,
} from '../../src/host/runtime/compaction/tool-pairing.ts'

function sessionFrom(
  events: Record<number, PairingEvent>,
  nodes: readonly number[],
  derive?: (event: unknown) => unknown,
): PairingSession {
  return {
    surface: { nodes, replaceGeneration: 0 },
    eventAt: (seq) => events[seq],
    ...(derive ? { deriveEventMessage: derive } : {}),
  }
}

describe('isAssistantReply', () => {
  it('uses deriveEventMessage when present and falls back to non-empty data.message.content', () => {
    const emptyAssistant = { type: 'assistant/message', data: { message: { content: [] } } }
    const textAssistant = { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'ok' }] } } }
    const user = { type: 'user/message', data: { message: { content: [{ type: 'text', text: 'hi' }] } } }

    const withDerive = sessionFrom({}, [], (event) => {
      const item = event as PairingEvent
      return item === textAssistant ? { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } : null
    })
    expect(isAssistantReply(withDerive, textAssistant)).toBe(true)
    expect(isAssistantReply(withDerive, emptyAssistant)).toBe(false)
    expect(isAssistantReply(withDerive, user)).toBe(false)
    expect(isAssistantReply(withDerive, undefined)).toBe(false)

    const fallback = sessionFrom({}, [])
    expect(isAssistantReply(fallback, textAssistant)).toBe(true)
    expect(isAssistantReply(fallback, emptyAssistant)).toBe(false)
    expect(isAssistantReply(fallback, { type: 'assistant/message' })).toBe(false)
    expect(isAssistantReply(fallback, user)).toBe(false)
  })
})

describe('tool pairing balance', () => {
  it('checks cuts around parallel calls and rejects malformed or missing surfaces', () => {
    const events: Record<number, PairingEvent> = {
      10: { seq: 10, type: 'user/message' },
      20: { seq: 20, type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }, { type: 'tool-call' }] } } },
      30: { seq: 30, type: 'tool/result' },
      40: { seq: 40, type: 'tool/result' },
      50: { seq: 50, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'done' }] } } },
    }
    const s = sessionFrom(events, [10, 20, 30, 40, 50])
    expect(toolPairingBalancedBefore(s, 20)).toBe(true)
    expect(toolPairingBalancedAfter(s, 20)).toBe(false)
    expect(toolPairingBalancedBefore(s, 30)).toBe(false)
    expect(toolPairingBalancedAfter(s, 30)).toBe(false)
    expect(toolPairingBalancedAfter(s, 40)).toBe(true)
    expect(toolPairingBalancedAfter(s, 50)).toBe(true)

    expect(toolPairingBalancedBefore(s, 999)).toBe(false)
    expect(toolPairingBalancedAfter(s, NaN)).toBe(false)
    expect(toolPairingBalancedAfter(s, -1)).toBe(false)
    expect(toolPairingBalancedBefore(sessionFrom({}, []), 10)).toBe(false)

    // Orphan tool result or mismatched seq invalidates the surface.
    expect(toolPairingBalancedAfter(sessionFrom({ 1: { seq: 1, type: 'tool/result' } }, [1]), 1)).toBe(false)
    expect(toolPairingBalancedAfter(sessionFrom({ 1: { seq: 2, type: 'user/message' } }, [1]), 1)).toBe(false)

    // Uses derived tool-call blocks when deriveEventMessage is available.
    const derived = sessionFrom(
      {
        1: { seq: 1, type: 'assistant/message' },
        2: { seq: 2, type: 'tool/result' },
      },
      [1, 2],
      (event) => (event as PairingEvent).seq === 1 ? { role: 'assistant', content: [{ type: 'tool-call' }] } : { role: 'tool' },
    )
    expect(toolPairingBalancedAfter(derived, 1)).toBe(false)
    expect(toolPairingBalancedAfter(derived, 2)).toBe(true)
  })
})

describe('unreadStepIndex', () => {
  it('returns the calling assistant index only for a balanced trailing unread tool step', () => {
    const events: Record<number, PairingEvent> = {
      1: { type: 'user/message' },
      2: { type: 'assistant/message', data: { message: { content: [{ type: 'tool-call' }, { type: 'tool-call' }] } } },
      3: { type: 'tool/result' },
      4: { type: 'tool/result' },
      5: { type: 'assistant/message', data: { message: { content: [] } } },
      6: { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'read' }] } } },
    }
    const base = sessionFrom(events, [1, 2, 3, 4])
    expect(unreadStepIndex(base, [1, 2, 3, 4])).toBe(1)
    // An empty truncated assistant message does not read the tool results.
    expect(unreadStepIndex(base, [1, 2, 3, 4, 5])).toBe(1)
    // A real assistant reply after the tool results marks them read.
    expect(unreadStepIndex(base, [1, 2, 3, 4, 6])).toBeUndefined()
    // Missing second tool result leaves the step incomplete.
    expect(unreadStepIndex(base, [1, 2, 3])).toBeUndefined()
    // Empty or invalid inputs yield undefined.
    expect(unreadStepIndex(base, [])).toBeUndefined()
    expect(unreadStepIndex(base, undefined)).toBeUndefined()
  })
})

describe('fittedSummaryOutputCap', () => {
  it('matches DSH output-cap margins and guards invalid inputs', () => {
    expect(fittedSummaryOutputCap(65_536, 200_000, 100_000)).toBe(65_536)
    expect(fittedSummaryOutputCap(65_536, 200_000, 180_000)).toBe(15_000)
    expect(fittedSummaryOutputCap(200_000, 1_000_000, 800_000)).toBe(167_232)
    expect(fittedSummaryOutputCap(65_536, 200_000, 210_000)).toBe(-7_500)
    expect(fittedSummaryOutputCap(65_536, 200_000, -100)).toBe(65_536)
    expect(fittedSummaryOutputCap(0, 200_000, 10_000)).toBe(0)
    expect(fittedSummaryOutputCap(65_536, 0, 10_000)).toBe(0)
    expect(fittedSummaryOutputCap(NaN, 200_000, 10_000)).toBe(0)
    expect(fittedSummaryOutputCap(65_536, Infinity, 10_000)).toBe(0)
    expect(fittedSummaryOutputCap(65_536, 200_000, NaN)).toBe(0)
  })
})

describe('resolveEngineQuoteTokens', () => {
  it('returns quote budget only when retainTail resolves to false and honors overrides', () => {
    expect(resolveEngineQuoteTokens({}, routeOf('a', 'b'), 200_000)).toBe(0)
    expect(resolveEngineQuoteTokens({ retainTail: true }, routeOf('a', 'b'), 200_000)).toBe(0)
    expect(resolveEngineQuoteTokens({ retainTail: false }, routeOf('a', 'b'), 200_000)).toBe(32_000)
    expect(resolveEngineQuoteTokens({ retainTail: false }, routeOf('a', 'b'), 500_000)).toBe(32_768)
    expect(resolveEngineQuoteTokens({ retainTail: false }, routeOf('a', 'b'))).toBe(32_768)
    expect(resolveEngineQuoteTokens({ retainTail: false, quoteTokens: 12_000 }, routeOf('a', 'b'))).toBe(12_000)
    expect(resolveEngineQuoteTokens({ retainTail: false, quoteTokens: 0 }, routeOf('a', 'b'), 200_000)).toBe(0)
    expect(resolveEngineQuoteTokens({ retainTail: false }, routeOf('a', 'b'), 0)).toBe(0)
    expect(resolveEngineQuoteTokens({ retainTail: false }, routeOf('a', 'b'), NaN)).toBe(0)

    const policies = [
      { provider: 'p1', model: 'm1', retainTail: true },
      { provider: 'p2', model: 'm2', retainTail: false, quoteTokens: 10_000, quoteRatio: 0.1 },
    ]
    const cfg = { retainTail: false, quoteTokens: 20_000, modelPolicies: policies }
    expect(resolveEngineQuoteTokens(cfg, routeOf('p1', 'm1'), 200_000)).toBe(0)
    expect(resolveEngineQuoteTokens(cfg, routeOf('p2', 'm2'), 80_000)).toBe(8_000)
    expect(resolveEngineQuoteTokens(cfg, routeOf('p2', 'm2'), 200_000)).toBe(10_000)

    // Supports synthetic policies exposed only through modelPolicies.find().
    const syntheticPolicies: Array<Record<string, unknown>> = []
    Object.defineProperty(syntheticPolicies, 'find', {
      value: (pred: (row: unknown) => boolean) => {
        const candidate = { provider: 'px', model: 'mx', retainTail: false, quoteTokens: 6_000 }
        return pred(candidate) ? candidate : undefined
      },
    })
    expect(resolveEngineQuoteTokens({ modelPolicies: syntheticPolicies }, routeOf('px', 'mx'), 200_000)).toBe(6_000)
  })
})

function routeOf(provider: string, model: string) {
  return { provider, model }
}
