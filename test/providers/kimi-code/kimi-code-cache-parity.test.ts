import { describe, expect, it } from 'vitest'
import type { GenerateOptions, Message } from '../../../src/host/common/llm-compat.ts'
import { promptCachePolicyOf } from '../../../src/host/common/prompt-cache-policy.ts'
import { resolveEffectiveCacheTtl } from '../../../src/host/common/cache-liveness.ts'
import { DEFAULT_SKIP_PROVIDERS, shouldSkipPruningForSession } from '../../../src/entries/tool-result-pruner.ts'
import {
  DEFAULT_PRESERVE_RECENT_TOOL_RESULTS,
  evaluateDeferredBatchWindow,
  isThinkingSignatureProtectedProvider,
} from '../../../src/host/runtime/cache-warmup/deferred-batch-pruner.ts'
import {
  isOpenModelCacheWarmupProtected,
  isOpenModelPrefixCacheProtected,
  isOpenModelSessionPrefixCacheProtected,
  matchOpenModelProfile } from '../../../src/host/runtime/open-models/profiles.ts'
import { DEFAULT_CACHE_WARMUP_SETTINGS } from '../../../src/host/runtime/cache-warmup/settings.ts'
import { DEFAULT_TIMELINE_CACHE_PROVIDERS } from '../../../src/host/runtime/guards/timeline-cache-guard.ts'
import { DEFAULT_PTC_SDK_CACHE_PROVIDERS } from '../../../src/host/runtime/guards/ptc-sdk-cache-guard.ts'
import { KIMI_CODE_MODELS as KIMI_COMPACTION_PRESEED } from '../../../src/host/runtime/guards/compaction-policy-guard.ts'
import { KIMI_CODE_MODELS, kimiCodeModelDef } from '../../../src/host/providers/kimi-code/model-catalog.ts'
import { maxRequestBodyBytesFor } from '../../../src/host/providers/kimi-code/types.ts'
import { resolveCacheAffinityEnabled } from '../../../src/host/providers/kimi-code/cache-affinity.ts'
import { buildRequest, promptCacheKey } from '../../../src/host/providers/kimi-code/mapper.ts'

// Side-by-side guard: K3.2 Flash must inherit every cache-protection layer K3.1 Pro gets on kimi-code.
const MODELS = ['k3.1-pro', 'k3.2-flash'] as const

function sessionOf(model: string, provider = 'kimi-code') {
  return {
    requestHeader: () => ({ config: { provider, model } }),
    model: { current: () => ({ provider, model }) },
    session: { header: { id: `s-${model}` }, requestHeader: () => ({ config: { provider, model } }) },
  }
}

describe('K3.2 Flash inherits K3.1 Pro cache protections on kimi-code', () => {
  it('uses the same provider prompt-cache policy and 25-minute effective TTL', () => {
    const pol = promptCachePolicyOf('kimi-code')
    expect(pol).toMatchObject({
      mode: 'automatic',
      scope: 'account',
      ttlMs: 25 * 60 * 1000,
      affinity: true,
      hint: true,
      waitWarmup: true,
      waitJobs: true,
      stickyImages: true,
      staticPrefix: true,
      coldStart: 'warm',
    })
    for (const model of MODELS) {
      expect(resolveEffectiveCacheTtl({ provider: 'kimi-code', model })).toEqual({ ttlMs: 25 * 60 * 1000, source: 'policy' })
      expect(resolveEffectiveCacheTtl({ provider: 'kimi-code', model, overrides: { 'kimi-code': { ttlMs: 30 * 60 * 1000 } } })).toEqual({
        ttlMs: 30 * 60 * 1000, source: 'override',
      })
      expect(resolveCacheAffinityEnabled()).toBe(true)
    }
  })

  it('skips tool-result pruning by provider and by model profile identically', () => {
    expect(DEFAULT_SKIP_PROVIDERS).toContain('kimi-code')
    for (const model of MODELS) {
      const session = sessionOf(model)
      expect(shouldSkipPruningForSession(session)).toBe(true)
      // Even with an explicit custom provider skip-list omitting kimi-code, profile prefixCacheGuard still skips.
      expect(shouldSkipPruningForSession(session, new Set(), true, true)).toBe(true)
      expect(isOpenModelSessionPrefixCacheProtected(session)).toBe(true)
      expect(isOpenModelPrefixCacheProtected(session)).toBe(true)
      expect(shouldSkipPruningForSession(session, new Set(), true, false)).toBe(false)
    }
  })

  it('inherits timeline, PTC-SDK, plan, cache-warmup and deferred-batch warm-cache protections', () => {
    expect(DEFAULT_TIMELINE_CACHE_PROVIDERS).toContain('kimi-code')
    expect(DEFAULT_PTC_SDK_CACHE_PROVIDERS).toContain('kimi-code')
    expect(DEFAULT_CACHE_WARMUP_SETTINGS).toMatchObject({ enabled: true, retrievalEnabled: true, providers: ['kimi-code'] })
    for (const model of MODELS) {
      expect(isOpenModelCacheWarmupProtected(model, 'kimi-code')).toBe(true)
      expect(matchOpenModelProfile(model, 'kimi-code')).toMatchObject({ prefixCacheGuard: true, cacheWarmup: true })
      expect(isThinkingSignatureProtectedProvider('kimi-code')).toBe(false)
      // Warm cache is never rewritten by cold-window batch slimming; only expired caches qualify.
      expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'kimi-code', hasKnownTtl: true, cacheWarm: true })).toEqual({
        eligible: false, reason: 'cache-still-warm',
      })
      expect(evaluateDeferredBatchWindow({ enabled: true, provider: 'kimi-code', hasKnownTtl: true, cacheWarm: false })).toEqual({
        eligible: true, reason: 'cache-cold',
      })
    }
    expect(DEFAULT_PRESERVE_RECENT_TOOL_RESULTS).toBe(2)
  })

  it('keeps session prompt_cache_key stable regardless of model or tail messages', () => {
    for (const model of MODELS) {
      const opts = { model, sessionId: 'sess-stable', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] } as unknown as GenerateOptions
      expect(promptCacheKey(opts)).toBe('dsh-sess-stable')
    }
  })

  it('places identical Anthropic ephemeral breakpoints and context-management edits on both models', () => {
    const buildAnthropic = (model: string) => {
      const options = {
        model,
        system: 'sys',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
        tools: [{ name: 'read', description: 'r', parameters: { type: 'object' } }],
        reasoningEffort: 'high',
      } as unknown as GenerateOptions
      return buildRequest(options, 'anthropic') as unknown as Record<string, unknown>
    }
    const k31 = buildAnthropic('k3.1-pro')
    const k32 = buildAnthropic('k3.2-flash')
    // max_tokens follows each model's window budget (1M vs 256K); cache markers/edits must match byte-for-byte.
    const stripRouteBudget = (b: Record<string, unknown>) => {
      const { model: _m, max_tokens: _mt, ...rest } = b
      return rest
    }
    expect(k31['max_tokens']).toBe(262_144 - 4_096)
    expect(k32['max_tokens']).toBe(1_048_576 - 4_096)
    expect(stripRouteBudget(k32)).toEqual(stripRouteBudget(k31))
    expect(JSON.stringify(k32)).toContain('ephemeral')
    expect(JSON.stringify(k32)).toContain('clear_thinking_20251015')
  })

  it('protects both models from cross-model reasoning replay in both directions', () => {
    const msg = (model: string, thought: string, reply: string) => ({
      role: 'assistant',
      source: { kind: 'model', provider: 'kimi-code', model },
      content: [
        { type: 'reasoning', text: thought },
        { type: 'text', text: reply },
      ],
    })
    const baseMessages = [
      { role: 'user', content: [{ type: 'text', text: 'start' }] },
      msg('k3.1-pro', 'k31-secret-thought', 'k31 answer'),
      { role: 'user', content: [{ type: 'text', text: 'next' }] },
      msg('k3.2-flash', 'k32-secret-thought', 'k32 answer'),
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
    ] as unknown as Message[]

    for (const target of MODELS) {
      // The adapter always supplies options.provider on real requests (omitting it is the hand-built replay-all fallback).
      const body = buildRequest({ provider: 'kimi-code', model: target, messages: baseMessages, reasoningEffort: 'high' } as unknown as GenerateOptions, 'openai') as unknown as {
        messages: Array<Record<string, unknown>>
        model: string
      }
      expect(body.model).toBe(target)
      const assistants = body.messages.filter((entry) => entry['role'] === 'assistant')
      expect(assistants).toHaveLength(2)
      if (target === 'k3.2-flash') {
        expect(JSON.stringify(assistants[0])).not.toContain('k31-secret-thought')
        expect(assistants[0]).toHaveProperty('reasoning_content')
        expect(JSON.stringify(assistants[1])).toContain('k32-secret-thought')
      } else {
        expect(JSON.stringify(assistants[0])).toContain('k31-secret-thought')
        expect(JSON.stringify(assistants[1])).not.toContain('k32-secret-thought')
        expect(assistants[1]).toHaveProperty('reasoning_content')
      }
    }
  })

  it('carries visible process notes alongside reasoning and tool calls on the Kimi OpenAI wire', () => {
    const note = '已定位根因，接下来跑最小复现验证。'
    const messages = [
      { role: 'user', content: [{ type: 'text', text: '查一下问题' }] },
      {
        role: 'assistant',
        source: { kind: 'model', provider: 'kimi-code', model: 'k3.2-flash' },
        content: [
          { type: 'reasoning', text: '先检查入口函数' },
          { type: 'text', text: note },
          { type: 'tool-call', id: 'call_read_1', name: 'read', arguments: { file_path: 'src/a.ts' } },
        ],
      },
    ] as unknown as Message[]
    const body = buildRequest({ provider: 'kimi-code', model: 'k3.2-flash', messages, reasoningEffort: 'high' } as unknown as GenerateOptions, 'openai') as unknown as {
      messages: Array<Record<string, unknown>>
    }
    const assistant = body.messages.find((entry) => entry['role'] === 'assistant')!
    expect(assistant['content']).toBe(note)
    expect(assistant['reasoning_content']).toBe('先检查入口函数')
    const calls = assistant['tool_calls'] as Array<{ function?: { name?: string } }>
    expect(calls).toHaveLength(1)
    expect(calls[0]?.function?.name).toBe('read')
  })

  it('inherits compaction preseed and 1M-tier long-context headroom with a larger body ceiling', () => {
    expect(KIMI_COMPACTION_PRESEED).toContain('k3.1-pro')
    expect(KIMI_COMPACTION_PRESEED).toContain('k3.2-flash')
    const flashRow = kimiCodeModelDef('k3.2-flash')!
    expect(flashRow.contextWindow).toBe(1_048_576)
    expect(flashRow.contextWindow).toBeGreaterThan(kimiCodeModelDef('k3.1-pro')!.contextWindow)
    expect(maxRequestBodyBytesFor(flashRow, {})).toBe(25_165_824)
    expect(KIMI_CODE_MODELS.map((m) => m.id)).toContain('k3.2-flash')
  })
})
