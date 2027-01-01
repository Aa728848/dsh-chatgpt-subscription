// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CACHE_WARMUP_DEFAULTS,
  cacheWarmupBudget,
  clearAcpCounters,
  observeAcpCounters,
  resetCacheWarmupForTests,
} from '../../src/host/runtime/cache-warmup/index.ts'
import { defaultEstimateContextTokens } from '../../src/host/runtime/deepseek-v41-flash/state-anchor.ts'
import { installTurnSettlement } from '../../src/host/runtime/turn-settlement/index.ts'
import { apply as applyCodemode } from '../../src/entries/codemode.ts'
import { mountTestSessionData } from './_helpers/create-test-session.ts'

beforeEach(() => {
  resetCacheWarmupForTests()
})

describe('ACP cache warmup budget isolation', () => {
  const ctx = {
    sessionId: 'acp-session-1',
    acpSessionId: 'acp-a',
    model: 'gemini-4-neon',
    generation: 1,
    compacted: false,
  }
  const sample = { outputTokens: 200, cachedReadTokens: 250_000, cachedWriteTokens: 80 }

  it('keeps ACP on steady-state preview budget and tracks comparable counter deltas without affecting other providers', () => {
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model)).toMatchObject({
      maxChars: CACHE_WARMUP_DEFAULTS.steadyStateMaxChars,
      warmup: false,
      acpCounterStatus: 'unreported',
    })
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'kimi-code', 'kimi')).toMatchObject({
      maxChars: CACHE_WARMUP_DEFAULTS.warmupMaxChars,
      warmup: true,
    })

    observeAcpCounters(ctx, sample, 100)
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model)).toMatchObject({
      maxChars: 8000,
      warmup: false,
      acpCounterStatus: 'baseline',
    })

    observeAcpCounters(ctx, { ...sample, cachedReadTokens: 250_123, cachedWriteTokens: 81 }, 110)
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model)).toMatchObject({
      acpCounterStatus: 'observed',
      acpReadDelta: 123,
      acpWriteDelta: 1,
    })

    // Model switch or TTL expiry isolates the previous reading.
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', 'other-model').acpCounterStatus).toBe('unreported')
    expect(cacheWarmupBudget(ctx.sessionId, 2_000_000, undefined, 'antigravity-acp', ctx.model).acpCounterStatus).toBe('unreported')

    // Decreasing counter reports reset.
    observeAcpCounters(ctx, sample, 120)
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model).acpCounterStatus).toBe('reset')

    // Compaction or ACP session replacement starts a new baseline.
    observeAcpCounters({ ...ctx, compacted: true }, sample, 130)
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model).acpCounterStatus).toBe('baseline')

    clearAcpCounters(ctx.sessionId)
    expect(cacheWarmupBudget(ctx.sessionId, 500, undefined, 'antigravity-acp', ctx.model).acpCounterStatus).toBe('unreported')
  })
})

describe('defaultEstimateContextTokens deriveMessages preference', () => {
  it('uses session.deriveMessages() to exclude internal PTC dispatch records and replaced history', () => {
    const internalBlob = 'x'.repeat(35_000)
    const agent = {
      session: {
        deriveMessages: () => [
          { role: 'user', content: [{ type: 'text', text: 'a'.repeat(350) }] },
          { role: 'assistant', content: [{ type: 'tool-call', arguments: 'b'.repeat(350) }] },
        ],
        events: [
          { type: 'tool/ptc-dispatch', data: { content: [{ type: 'text', text: internalBlob }] } },
        ],
      },
    }
    expect(defaultEstimateContextTokens(agent, 0)).toBe(200)
  })
})

describe('turn-settlement ACP empty non-tool guard', () => {
  it('does not record completion or steer on an empty non-tool antigravity-acp turn', () => {
    const listeners = new Map<string, (...args: unknown[]) => unknown>()
    const steer = vi.fn()
    const append = vi.fn()
    const fakeHost = {
      on(event: string, listener: (...args: unknown[]) => unknown) {
        listeners.set(event, listener)
        return () => listeners.delete(event)
      },
      get: (name: string) => name === 'agents' ? { get: () => ({ steer, session: { id: 'acp-empty' } }) } : undefined,
    }
    const dispose = installTurnSettlement(fakeHost, { enabled: () => true, completionCheck: () => true })
    try {
      const session = {
        id: 'acp-empty',
        append,
        events: [
          { type: 'model/selection', data: { provider: 'antigravity-acp', model: 'gemini-4-neon' } },
          { type: 'turn/start', data: { turn: 1 } },
          { type: 'assistant/message', data: { turn: 1, step: 1, message: { content: [] }, finishReason: 'stop' } },
          { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } },
        ],
      }
      listeners.get('session/event')?.(session, session.events.at(-1))
      expect(steer).not.toHaveBeenCalled()
      expect(append).not.toHaveBeenCalled()
    } finally {
      dispose()
    }
  })
})

describe('codemode synchronous pipeline preload', () => {
  it('resolves ToolExecutionPipeline before setRoot so code_run description never drifts after Call 0', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const SystemPromptMod = await import('@deepseek-ai/dsh-system-prompt')
    const SystemPrompt = SystemPromptMod.default ?? SystemPromptMod.SystemPrompt
    const toolsMod = await import('@deepseek-ai/dsh-tools')
    const ToolRuntime = toolsMod.default ?? toolsMod.ToolRuntime

    const ctx = new Context()
    try {
      await mountTestSessionData(ctx)
      try {
        const sessionProjectionPkg = '@deepseek-ai/dsh-session-projection'
        const projections = (await import(sessionProjectionPkg)) as {
          default?: unknown
          SessionProjections?: unknown
        }
        const SessionProjections = projections.default ?? projections.SessionProjections ?? projections
        if (SessionProjections) await (ctx.plugin as unknown as (p: unknown) => Promise<unknown>)(SessionProjections)
      } catch {
      }
      await ctx.plugin(SystemPrompt)
      await ctx.plugin(ToolRuntime)
      ctx.provide('sandboxPolicy' as never, {
        resolve: () => ({ mode: 'read-only', workspaceRoot: '/workspace' }),
        registerExecutionMode: () => () => undefined,
      } as never)
      ctx.provide('ptcRuntime' as never, {
        language: 'typescript',
        programFormat: 'scoped-repl',
        sandboxMode: 'read-only',
        resolve: (req: Record<string, unknown>) => req,
        run: async () => ({ output: [] }),
      } as never)

      applyCodemode(ctx, {})
      const tools = ctx.get('tools') as { get(name: string): { description?: string } | undefined }
      const descCall0 = tools.get('code_run')?.description
      // Allow any async microtasks/imports to flush, then re-read description.
      await new Promise((resolve) => setTimeout(resolve, 25))
      const descCall1 = tools.get('code_run')?.description

      expect(typeof descCall0).toBe('string')
      expect(descCall0).toBe(descCall1)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
