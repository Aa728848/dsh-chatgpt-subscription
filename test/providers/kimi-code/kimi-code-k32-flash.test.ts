import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GenerateOptions as HarnessGenerateOptions } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, Message, StreamChunk } from '../../../src/host/common/llm-compat.ts'
import {
  KIMI_CODE_MODELS,
  LONG_CONTEXT_MESSAGE_BODY_BYTES,
  isKimiCodeModelId,
  kimiCodeModelDef,
} from '../../../src/host/providers/kimi-code/model-catalog.ts'
import {
  CONTEXT_HEADROOM_TOKENS,
  coerceThinkingEffort,
  defaultReasoningEffortFor,
  inputModalitiesFor,
  maxOutputTokensFor,
  maxRequestBodyBytesFor,
  reasoningEffortsFor,
  thinkingTypeFor,
  wireForModel,
} from '../../../src/host/providers/kimi-code/types.ts'
import {
  buildModelOptions,
  clearCachedCatalog,
  defaultReasoningEffortForEntry,
  dynamicToolsForEntry,
  inputModalitiesForEntry,
  reasoningEffortsForEntry,
} from '../../../src/host/providers/kimi-code/client.ts'
import { resolveEnabledModelIds } from '../../../src/host/providers/kimi-code/routes.ts'
import { FALLBACK_MODELS } from '../../../src/host/providers/kimi-code/types.ts'
import {
  FileCredentialStore,
  FileModelSettingsStore,
  type KimiCodeCatalogModel,
} from '../../../src/host/providers/kimi-code/token-store.ts'
import { KimiCodeAdapter } from '../../../src/host/providers/kimi-code/adapter.ts'
import { buildRequest as buildKimiCodeRequest, resetCacheStats } from '../../../src/host/providers/kimi-code/mapper.ts'
import { videoOmissionText } from '../../../src/host/providers/kimi-code/modalities.ts'
import { EXACT_MODEL_TIERS, resolveModelCapabilityTier } from '../../../src/host/common/model-capability-tier.ts'
import { resolveModelFacts } from '../../../src/host/common/model-facts.ts'
import { matchOpenModelFamily } from '../../../src/host/runtime/open-models/identity.ts'
import { isKimiK31OpenModel, matchOpenModelProfile } from '../../../src/host/runtime/open-models/profiles.ts'
import { isDeepSeekV41Flash } from '../../../src/host/runtime/deepseek-v41-flash/match.ts'
import { resolveEffectiveCacheTtl } from '../../../src/host/common/cache-liveness.ts'
import { reasoningSeedSupport } from '../../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { KIMI_CODE_MODELS as KIMI_COMPACTION_MODELS } from '../../../src/host/runtime/guards/compaction-policy-guard.ts'
import { modelVendorGroup } from '../../../src/client/common/model-vendors.ts'

// Matches the managed GET /v1/models declaration recorded on 2026-12-22.
const LIVE_ROW: KimiCodeCatalogModel = {
  id: 'k3.2-flash',
  name: 'K3.2 Flash',
  contextWindow: 1_048_576,
  reasoningEfforts: ['low', 'high', 'max'],
  defaultReasoningEffort: 'high',
  inputModalities: ['text', 'image', 'video'],
  protocol: 'openai',
  supportsVideo: true,
  thinkingType: 'only',
  supportsDynamicTools: true,
}

const CHAT_TURN = [
  { choices: [{ delta: { content: 'hi' } }] },
  { choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 4, completion_tokens: 1 } },
]

function tmp(prefix: string): string {
  return path.join(os.tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
}

function sseResponse(frames: unknown[]): Response {
  return new Response(frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\n\n').join(''))
}

function buildAdapter(liveCatalog: KimiCodeCatalogModel[], bodies: Array<Record<string, unknown>>): KimiCodeAdapter {
  const store = new FileCredentialStore(tmp('kc-k32-cred'))
  vi.spyOn(store, 'read').mockResolvedValue({
    accessToken: 'at-1',
    refreshToken: 'rt-1',
    expiresAt: Date.now() + 86_400_000,
    expiresIn: 86_400,
    region: 'mainland-cn',
    oauthHost: 'https://auth.kimi.com',
    baseUrl: 'https://api.kimi.com/coding',
  })
  vi.spyOn(store, 'write').mockResolvedValue(undefined)
  const modelSettings = new FileModelSettingsStore(tmp('kc-k32-models'))
  vi.spyOn(modelSettings, 'read').mockResolvedValue({
    enabled: true,
    enabledModelIds: ['k3.2-flash'],
    catalogModels: [],
    contextWindowOverrides: {},
    defaultReasoningEffort: 'high',
    autoCompactAfterTasks: false,
  })
  const fetchFn = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
    return sseResponse(CHAT_TURN)
  }) as unknown as typeof fetch
  return new KimiCodeAdapter(store, modelSettings, undefined, { loadCatalog: async () => liveCatalog, fetchFn })
}

async function send(adapter: KimiCodeAdapter, overrides: Record<string, unknown>): Promise<void> {
  const options = {
    model: 'k3.2-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    ...overrides,
  } as unknown as HarnessGenerateOptions
  const chunks: StreamChunk[] = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
}

afterEach(() => {
  clearCachedCatalog()
  resetCacheStats()
  vi.restoreAllMocks()
})

describe('K3.2 Flash shipped static catalog', () => {
  it('appends k3.2-flash after the existing rows without reordering them', () => {
    const ids = KIMI_CODE_MODELS.map((model) => model.id)
    expect(ids.slice(0, 6)).toEqual(['k3', 'k3-256k', 'kimi-for-coding', 'kimi-for-coding-highspeed', 'k3.1-pro', 'k3.1-pro-highspeed'])
    expect(ids[ids.length - 1]).toBe('k3.2-flash')
    expect(isKimiCodeModelId('k3.2-flash')).toBe(true)
  })

  it('states the official model table fields exactly', () => {
    const row = kimiCodeModelDef('k3.2-flash')!
    expect(row.name).toBe('K3.2 Flash')
    expect(row.version).toBe('K3.2 Flash')
    expect(row.contextWindow).toBe(1_048_576)
    expect(row.maxContextWindow).toBeNull()
    expect(row.contextPlan).toBeNull()
    expect(row.maxTokens).toBe(32_768)
    expect(row.maxRequestBodyBytes).toBe(LONG_CONTEXT_MESSAGE_BODY_BYTES)
    expect(row.maxRequestBodyBytes).toBe(25_165_824)
    expect(row.inputModalities).toEqual(['text', 'image', 'video'])
    expect(row.reasoningEfforts).toEqual(['low', 'high', 'max'])
    expect(row.defaultReasoningEffort).toBe('high')
    expect(row.thinkingType).toBe('only')
    expect(row.minimumPlan).toBe('Andante')
    expect(row.description).toContain('Andante')
    expect(row.description).toContain('Plus')
    expect(row.supportsDynamicTools).toBe(true)
    expect(row.quotaMultiplier).toBeNull()
    expect(row.speed).toBe('regular')
  })

  it('drives static helpers and fallback picker options when no live listing is available', () => {
    expect(thinkingTypeFor('k3.2-flash')).toBe('only')
    expect(reasoningEffortsFor('k3.2-flash')).toEqual(['low', 'high', 'max'])
    expect(defaultReasoningEffortFor('k3.2-flash')).toBe('high')
    expect(wireForModel('k3.2-flash')).toBe('openai')
    expect(inputModalitiesFor('k3.2-flash')).toEqual(['text', 'image', 'video'])
    expect(maxRequestBodyBytesFor(kimiCodeModelDef('k3.2-flash'), {})).toBe(LONG_CONTEXT_MESSAGE_BODY_BYTES)
    expect(maxOutputTokensFor('k3.2-flash', 1_048_576)).toBe(1_048_576 - CONTEXT_HEADROOM_TOKENS)

    // The shape routes.ts builds from FALLBACK_MODELS when the live catalog is unreachable.
    const [option] = buildModelOptions([{ id: 'k3.2-flash', name: 'K3.2 Flash', contextWindow: 1_048_576 }], ['k3.2-flash'], {})
    expect(option).toMatchObject({
      id: 'k3.2-flash',
      name: 'K3.2 Flash',
      enabled: true,
      contextWindow: 1_048_576,
      thinkingType: 'only',
      defaultReasoningEffort: 'high',
      wire: 'openai',
      supportsVideo: true,
      supportsDynamicTools: true,
      supportsToolUse: true,
      minimumPlan: 'Andante',
      quotaMultiplier: null,
    })
    expect(option!.reasoningEfforts).toEqual(['low', 'high', 'max'])
  })

  it('applies thinking-only coercion and keeps live declarations authoritative', () => {
    expect(coerceThinkingEffort('k3.2-flash', 'none')).toEqual({ effort: 'low', coercedFrom: 'none' })
    for (const effort of ['low', 'high', 'max'] as const) {
      expect(coerceThinkingEffort('k3.2-flash', effort)).toEqual({ effort, coercedFrom: null })
    }
    expect(reasoningEffortsForEntry('k3.2-flash', [])).toEqual(['low', 'high', 'max'])
    expect(defaultReasoningEffortForEntry('k3.2-flash', [])).toBe('high')
    expect(reasoningEffortsForEntry('k3.2-flash', [LIVE_ROW])).toEqual(['low', 'high', 'max'])
    expect(defaultReasoningEffortForEntry('k3.2-flash', [LIVE_ROW])).toBe('high')
    expect(inputModalitiesForEntry('k3.2-flash', [LIVE_ROW])).toEqual(['text', 'image', 'video'])
    expect(dynamicToolsForEntry('k3.2-flash', [])).toBe(true)
    expect(dynamicToolsForEntry('k3.2-flash', [{ id: 'k3.2-flash', supportsDynamicTools: false }])).toBe(false)
  })
})

describe('K3.2 Flash adapter resolution and wire behavior', () => {
  it.each([['static fallback', []], ['live catalog', [LIVE_ROW]]] as const)('resolves and sends low/high/max on %s', async (_label, catalog) => {
    const bodies: Array<Record<string, unknown>> = []
    const adapter = buildAdapter([...catalog], bodies)
    const resolved = await adapter.resolveModel('kimi-code', 'k3.2-flash')
    expect(resolved.context?.contextWindow).toBe(1_048_576)
    expect(resolved.inputModalities).toEqual(['text', 'image', 'video'])
    expect(resolved.reasoning?.efforts.map((entry) => String(entry.id))).toEqual(['low', 'high', 'max'])
    expect(String(resolved.reasoning?.defaultEffort)).toBe('high')

    const listed = await adapter.listModels('kimi-code')
    expect(listed.map((model) => model.id)).toContain('k3.2-flash')

    for (const [index, effort] of ['low', 'high', 'max'].entries()) {
      await send(adapter, { sessionId: `sess-effort-${_label}-${index}`, reasoningEffort: effort })
      expect(bodies[index]!.model).toBe('k3.2-flash')
      expect(bodies[index]!.reasoning_effort).toBe(effort)
      expect(bodies[index]!.thinking).not.toMatchObject({ type: 'disabled' })
      expect(bodies[index]!).not.toHaveProperty('temperature')
    }
    expect(bodies[2]!.max_completion_tokens).toBeGreaterThan(32_768)
  })

  it('keeps the exact k3.2-flash selection across picker listing, enablement resolution and request body', async () => {
    // Fallback catalog shape produced by routes.ts when live /models is unavailable.
    const fallbackShape = FALLBACK_MODELS.map((model) => ({ id: model.id, name: model.name, contextWindow: model.contextWindow }))
    expect(resolveEnabledModelIds(['k3.2-flash'], fallbackShape)).toEqual(['k3.2-flash'])
    expect(resolveEnabledModelIds(['k3.2-flash'], [LIVE_ROW])).toEqual(['k3.2-flash'])
    // Mistyped or unregistered ids never masquerade as K3.2 Flash.
    expect(resolveEnabledModelIds(['K3.2 Flash', 'k3.2'], fallbackShape)).toEqual([])

    const bodies: Array<Record<string, unknown>> = []
    const adapter = buildAdapter([LIVE_ROW], bodies)
    const listed = await adapter.listModels('kimi-code')
    expect(listed.find((model) => model.id === 'k3.2-flash')?.name).toBe('K3.2 Flash')
    const resolved = await adapter.resolveModel('kimi-code', 'k3.2-flash')
    expect(resolved.id).toBe('k3.2-flash')
    expect(resolved.name).toBe('K3.2 Flash')
    await send(adapter, { sessionId: 'sess-exact-id', reasoningEffort: 'max' })
    expect(bodies[0]!.model).toBe('k3.2-flash')
    expect(bodies[0]!.reasoning_effort).toBe('max')
  })

  it('lifts a disabled-thinking request instead of emitting a thinking-off payload', async () => {
    for (const catalog of [[], [LIVE_ROW]] as const) {
      const bodies: Array<Record<string, unknown>> = []
      const adapter = buildAdapter([...catalog], bodies)
      await send(adapter, { sessionId: 'sess-none', reasoningEffort: 'none' })
      expect(bodies).toHaveLength(1)
      expect(bodies[0]!.reasoning_effort).toBe('low')
      expect(bodies[0]!.thinking).not.toMatchObject({ type: 'disabled' })
    }
  })

  it('serializes native video parts on OpenAI chat and omits them on Anthropic', () => {
    const message = {
      role: 'user',
      content: [{ type: 'video', attachment: { attachmentId: 'v1', mediaType: 'video/mp4', bytes: 8 } }],
    } as unknown as Message
    const options = { model: 'k3.2-flash', messages: [message] } as GenerateOptions
    const openai = JSON.stringify(buildKimiCodeRequest(options, 'openai', new Map(), true, {
      videoAccepted: true,
      videos: new Map([['v1', { kind: 'inline' as const, mediaType: 'video/mp4', data: 'AAAA' }]]),
    }))
    expect(openai).toContain('video_url')
    expect(JSON.stringify(buildKimiCodeRequest(options, 'anthropic'))).not.toContain('video_url')
    expect(videoOmissionText('unsupported-model')).toContain('k3.2-flash')
  })
})

describe('K3.2 Flash cross-registry registration and isolation', () => {
  it('records route-scoped facts with undisclosed output and weight facts left unclaimed', () => {
    const fact = resolveModelFacts('kimi-code', 'k3.2-flash')!
    expect(fact.identity).toBe('exact')
    expect(fact.wireId).toBe('k3.2-flash')
    expect(fact.canonicalId).toBe('k3.2-flash')
    expect(fact.fields.contextWindowTokens).toMatchObject({ status: 'confirmed', value: 1_048_576 })
    expect(fact.fields.maxOutputTokens?.status).toBe('not-disclosed')
    expect(fact.fields.architecture?.status).toBe('not-disclosed')
    expect(fact.fields.defaultReasoningEffort).toMatchObject({ status: 'confirmed', value: 'high' })
    expect(fact.fields.inputModalities).toMatchObject({ status: 'confirmed', value: ['text', 'image', 'video'] })
    expect(resolveModelFacts('workbuddy-subscription', 'k3.2-flash')).toBeUndefined()
  })

  it('registers a provider-scoped standard tier matching ds1214 without cross-line or suffix leakage', () => {
    // Same tier as deepseek-v4.1-flash-1214; soft compaction watermark offset stays 0%.
    expect(resolveModelCapabilityTier('k3.2-flash', 'kimi-code')).toBe('standard')
    expect(resolveModelCapabilityTier('deepseek-v4.1-flash-1214', 'opendesign')).toBe('standard')
    expect('k3.2-flash' in EXACT_MODEL_TIERS).toBe(false)
    expect(resolveModelCapabilityTier('k3.2-flash')).toBeUndefined()
    expect(resolveModelCapabilityTier('k3.2-flash', 'workbuddy-subscription')).toBeUndefined()
    expect(resolveModelCapabilityTier('k3.2-flash', 'minimax-code')).toBeUndefined()
    for (const variant of ['k3.2', 'k3.2-flash:free', 'k3.2-flash-free', 'k3.2-flash-highspeed', 'k3.2-flash-20261221']) {
      expect(resolveModelCapabilityTier(variant, 'kimi-code'), variant).toBeUndefined()
      expect(kimiCodeModelDef(variant), variant).toBeUndefined()
      expect(resolveModelFacts('kimi-code', variant), variant).toBeUndefined()
    }
  })

  it('binds only kimi-code/k3.2-flash to the kimi-k32-flash runtime profile without touching ds1214 identity', () => {
    expect(matchOpenModelFamily('k3.2-flash', 'kimi-code')).toBe('kimi-k32-flash')
    expect(matchOpenModelProfile('k3.2-flash', 'kimi-code')?.progressGovernor).toBe(true)
    expect(matchOpenModelFamily('k3.2-flash')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash', 'workbuddy-subscription')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash', 'opendesign')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash-highspeed', 'kimi-code')).toBeUndefined()
    expect(matchOpenModelProfile('k3.2-flash:free', 'kimi-code')).toBeUndefined()
    expect(isKimiK31OpenModel('k3.2-flash', 'kimi-code')).toBe(false)
    expect(isDeepSeekV41Flash('k3.2-flash', 'kimi-code')).toBe(false)
    expect(reasoningSeedSupport('kimi-code', 'k3.2-flash')).toBeUndefined()
    expect(resolveEffectiveCacheTtl({ provider: 'kimi-code', model: 'k3.2-flash' })).toEqual({
      ttlMs: 25 * 60 * 1000,
      source: 'policy',
    })
    expect(KIMI_COMPACTION_MODELS).toContain('k3.2-flash')
    expect(modelVendorGroup('k3.2-flash', 'Other').key).toBe('moonshot')
  })
})
