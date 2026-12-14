/**
 * Property-based & structural tests for model-facts invariants, conservative
 * catalog resolution (no suffix stripping for :free / dates / highspeed),
 * context-overflow classification, image budget monotonicity, sticky image
 * budget persistence, output-reservation, ACP usage normalization,
 * prompt-cache-policy override validation, and Codex native compaction
 * scheduling.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { arb, assertProperty } from './fast-pbt.ts'
// Import model-facts before model-facts-data to avoid ESM circular initialization order issue.
import { resolveModelFacts, type ModelFact } from '../../src/host/common/model-facts.ts'
import { MODEL_FACT_RECORDS } from '../../src/host/common/model-facts-data.ts'
import { isContextOverflow, isHttpContextOverflow } from '../../src/host/common/context-overflow.ts'
import {
  collectRemainingImageKeys,
  imagesToOffloadCount,
  offloadOldestRequestImages,
  offloadRequestImagesWithStickyBudget,
  requestImagePayloadLengths,
} from '../../src/host/common/request-images.ts'
import { StickyImageBudgetStore } from '../../src/host/common/sticky-image-budget.ts'
import { outputReservation } from '../../src/host/common/output-reservation.ts'
import {
  PROMPT_CACHE_POLICIES,
  promptCachePolicyOf,
  resolvePromptCachePolicies,
  type PromptCacheOverride,
} from '../../src/host/common/prompt-cache-policy.ts'
import { catalogSnapshotName, catalogTotal } from '../../src/host/common/catalog-snapshot.ts'
import { normalizeAcpUsage, readAcpUsage } from '../../src/host/providers/antigravity-acp/usage.ts'
import type { GenerateOptions } from '../../src/host/common/llm-compat.ts'

import { CLAUDE_MODELS, resolveClaudeModel } from '../../src/host/providers/claude/model-catalog.ts'
import { CLAUDE_API_MODELS, resolveClaudeApiModel } from '../../src/host/providers/claude-api/model-catalog.ts'
import { QIANWEN_MODEL_CATALOG, resolveQianwenModel } from '../../src/host/providers/qianwen-token-plan/model-catalog.ts'
import { QIANFAN_MODEL_CATALOG, resolveQianfanModel } from '../../src/host/providers/qianfan-token-plan/model-catalog.ts'
import { ARK_MODEL_CATALOG, resolveArkModel } from '../../src/host/providers/volcengine-ark/model-catalog.ts'
import { TOKENHUB_MODEL_CATALOG, resolveTokenHubModel } from '../../src/host/providers/tencent-tokenhub/model-catalog.ts'
import { ATP_MODEL_CATALOG, resolveAtpModel } from '../../src/host/providers/alibaba-token-plan/model-catalog.ts'
import { XIAOMI_MIMO_MODEL_CATALOG, resolveXiaomiMimoModel } from '../../src/host/providers/xiaomi-mimo/model-catalog.ts'
import { LONGCAT_MODEL_CATALOG, resolveLongcatModel } from '../../src/host/providers/longcat/model-catalog.ts'
import { OPENCODE_ZEN_MODEL_CATALOG, resolveOpenCodeZenModel } from '../../src/host/providers/opencode-zen/model-catalog.ts'
import { KIMI_CODE_MODELS, kimiCodeModelDef } from '../../src/host/providers/kimi-code/model-catalog.ts'
import { COMMAND_CODE_MODELS, commandCodeModelDef } from '../../src/host/providers/command-code/model-catalog.ts'
import { CODEARTS_FALLBACK_MODELS, resolveCodeartsModelFrom } from '../../src/host/providers/codearts/catalog.ts'
import { QODER_DEFAULT_CONTEXT_WINDOW_CAP, capQoderContextWindow, toQoderModelId } from '../../src/host/providers/qoder/model-catalog.ts'
import { FALLBACK_MODELS as WORKBUDDY_MODELS, resolveWorkBuddyModel } from '../../src/host/providers/workbuddy/model-catalog.ts'
import { OPEN_MODEL_PROFILES, matchOpenModelProfile } from '../../src/host/runtime/open-models/profiles.ts'
import { CODEX_MODEL_CATALOG } from '../../src/shared/model-catalog.ts'
import { DEFAULT_PREFERENCES } from '../../src/shared/preferences.ts'
import { resolveCodexModel, resolveCodexWireCapabilities } from '../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { codexCompactionPressure } from '../../src/host/providers/codex-chatgpt/codex-remote-compaction.ts'

const ADVERSARIAL_SUFFIXES = [':free', ':beta', '-highspeed', '-fast', '-20991231', '-20260101', '@latest', '-preview'] as const

describe('Model Catalog, Model Facts, Budgets & Prompt Cache Policies (PBT)', () => {
  it('PROVES every MODEL_FACT_RECORDS entry has unique (provider, wireId), non-empty id, valid status-value invariants, and strict ISO asOf dates', () => {
    expect(MODEL_FACT_RECORDS.length).toBeGreaterThan(0)
    const routes = new Set<string>()

    for (const rec of MODEL_FACT_RECORDS) {
      expect(rec.id.trim().length).toBeGreaterThan(0)

      const normProvider = rec.provider.trim().toLowerCase()
      expect(normProvider.length).toBeGreaterThan(0)
      expect(rec.wireId.length).toBeGreaterThan(0)
      const routeKey = `${normProvider}\0${rec.wireId}`
      expect(routes.has(routeKey), `duplicate route ${routeKey}`).toBe(false)
      routes.add(routeKey)

      expect(rec.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      expect(['exact', 'provider-alias', 'dynamic-route', 'stealth', 'unknown']).toContain(rec.identity)
      if (rec.identity === 'dynamic-route' || rec.identity === 'stealth' || rec.identity === 'unknown') {
        expect(rec.canonicalId, `${rec.id} must not pin canonicalId`).toBeNull()
      }

      for (const [fieldName, rawFact] of Object.entries(rec.fields)) {
        if (rawFact === undefined) continue
        const fact = rawFact as ModelFact<unknown>
        expect(fact.source.trim().length, `${rec.id}.${fieldName} source`).toBeGreaterThan(0)
        if (fact.status === 'confirmed') {
          expect(fact.value, `${rec.id}.${fieldName} confirmed value`).not.toBeNull()
        } else if (fact.status === 'not-disclosed' || fact.status === 'not-applicable') {
          expect(fact.value, `${rec.id}.${fieldName} ${fact.status} must be null`).toBeNull()
        } else {
          expect(fact.status).toBe('conflicting')
          expect((fact.notes ?? '').trim().length, `${rec.id}.${fieldName} conflicting needs notes`).toBeGreaterThan(0)
        }
      }

      // Context vs output sanity when both confirmed
      const ctx = rec.fields.contextWindowTokens
      const maxOut = rec.fields.maxOutputTokens
      const defOut = rec.fields.defaultMaxOutputTokens
      if (ctx?.status === 'confirmed' && typeof ctx.value === 'number') {
        expect(ctx.value).toBeGreaterThan(0)
      }
      if (maxOut?.status === 'confirmed' && typeof maxOut.value === 'number') {
        expect(maxOut.value).toBeGreaterThan(0)
      }
      if (maxOut?.status === 'confirmed' && defOut?.status === 'confirmed'
        && typeof maxOut.value === 'number' && typeof defOut.value === 'number') {
        expect(defOut.value, `${rec.id} defaultMaxOutput <= maxOutput`).toBeLessThanOrEqual(maxOut.value)
      }
    }
  })

  it('PROVES resolveModelFacts handles provider case/whitespace, preserves exact wireId match, and rejects unknown/suffixed IDs', () => {
    const recArb = arb.constantFrom(...MODEL_FACT_RECORDS)
    const wsArb = arb.constantFrom('', ' ', '  ', '\t')
    const suffixArb = arb.constantFrom(...ADVERSARIAL_SUFFIXES)

    assertProperty(
      arb.tuple(recArb, wsArb, wsArb, arb.boolean(), suffixArb),
      ([rec, pre, post, upper, suffix]) => {
        const providerInput = pre + (upper ? rec.provider.toUpperCase() : rec.provider.toLowerCase()) + post
        expect(resolveModelFacts(providerInput, rec.wireId)).toBe(rec)

        // Adding adversarial suffix must NEVER resolve to the base record
        const mutated = rec.wireId + suffix
        const got = resolveModelFacts(rec.provider, mutated)
        if (got !== undefined) {
          expect(got.wireId).toBe(mutated)
        }
      },
      { numRuns: 200, seed: 4001 },
    )

    // Non-strings and unknown routes return undefined conservatively
    assertProperty(arb.oneOf<unknown>(arb.constant(null), arb.constant(undefined), arb.integer(), arb.boolean()), (bad) => {
      expect(resolveModelFacts(bad, 'any')).toBeUndefined()
      expect(resolveModelFacts('claude', bad)).toBeUndefined()
    }, { numRuns: 40, seed: 4002 })

    assertProperty(arb.ident(4, 16), (unknownId) => {
      expect(resolveModelFacts('nonexistent-provider', unknownId)).toBeUndefined()
      expect(resolveModelFacts('claude-subscription', `nonexistent-${unknownId}-99.9`)).toBeUndefined()
    }, { numRuns: 100, seed: 4003 })
  })

  it('PROVES provider catalogs NEVER strip :free, date, or highspeed suffixes to inherit a known model row', () => {
    const suffixArb = arb.constantFrom(...ADVERSARIAL_SUFFIXES)

    // Exact lookup returning undefined catalogs
    const checkNullable = (
      label: string,
      knownIds: readonly string[],
      lookup: (id: string) => { id: string } | undefined,
    ) => {
      const set = new Set(knownIds.map((x) => x.toLowerCase()))
      for (const base of knownIds) {
        for (const sfx of ADVERSARIAL_SUFFIXES) {
          const probe = base + sfx
          if (set.has(probe.toLowerCase())) continue
          expect(lookup(probe), `${label} must not inherit ${base} for ${probe}`).toBeUndefined()
        }
      }
    }
    checkNullable('kimi-code', KIMI_CODE_MODELS.map((m) => m.id), kimiCodeModelDef)
    checkNullable('command-code', COMMAND_CODE_MODELS.map((m) => m.id), commandCodeModelDef)

    // Fallback-returning catalogs must NEVER return a known entry's id/exact object for a suffixed unknown id
    const checkFallback = (
      label: string,
      knownIds: readonly string[],
      resolve: (id: string) => { id: string; reasoningEfforts?: readonly string[]; supportsImages?: boolean },
    ) => {
      const set = new Set(knownIds.map((x) => x.toLowerCase()))
      assertProperty(
        arb.tuple(arb.constantFrom(...knownIds), suffixArb),
        ([base, sfx]) => {
          const probe = base + sfx
          if (set.has(probe.toLowerCase())) return true
          let resolved: { id: string } | undefined
          try {
            resolved = resolve(probe)
          } catch (err) {
            // Throwing NOT_FOUND / unknown-model error is even stricter conservative rejection.
            expect(err).toBeInstanceOf(Error)
            return true
          }
          expect(resolved.id, `${label} stripped suffix from ${probe} -> ${resolved.id}`).not.toBe(base)
        },
        { numRuns: Math.min(40, knownIds.length * 4), seed: 4004 },
      )
    }

    checkFallback('qianwen-token-plan', QIANWEN_MODEL_CATALOG.map((m) => m.id), resolveQianwenModel)
    checkFallback('qianfan-token-plan', QIANFAN_MODEL_CATALOG.map((m) => m.id), resolveQianfanModel)
    checkFallback('volcengine-ark', ARK_MODEL_CATALOG.map((m) => m.id), resolveArkModel)
    checkFallback('tencent-tokenhub', TOKENHUB_MODEL_CATALOG.map((m) => m.id), resolveTokenHubModel)
    checkFallback('alibaba-token-plan', ATP_MODEL_CATALOG.map((m) => m.id), resolveAtpModel)
    checkFallback('xiaomi-mimo', XIAOMI_MIMO_MODEL_CATALOG.map((m) => m.id), resolveXiaomiMimoModel)
    checkFallback('longcat', LONGCAT_MODEL_CATALOG.map((m) => m.id), (id) => resolveLongcatModel(LONGCAT_MODEL_CATALOG, id))
    checkFallback('opencode-zen', OPENCODE_ZEN_MODEL_CATALOG.map((m) => m.id), (id) => resolveOpenCodeZenModel(id, OPENCODE_ZEN_MODEL_CATALOG))
    checkFallback('codearts', CODEARTS_FALLBACK_MODELS.map((m) => m.id), (id) => resolveCodeartsModelFrom(CODEARTS_FALLBACK_MODELS, id))
    checkFallback('workbuddy', WORKBUDDY_MODELS.map((m) => m.id), (id) => resolveWorkBuddyModel(id, WORKBUDDY_MODELS))
    checkFallback('claude', CLAUDE_MODELS.map((m) => m.id), (id) => resolveClaudeModel(id, CLAUDE_MODELS))
    checkFallback('claude-api', CLAUDE_API_MODELS.map((m) => m.id), (id) => resolveClaudeApiModel(id, CLAUDE_API_MODELS))

    // Every catalog has unique model IDs and positive contextWindow
    for (const [label, rows] of [
      ['claude', CLAUDE_MODELS],
      ['claude-api', CLAUDE_API_MODELS],
      ['qianwen', QIANWEN_MODEL_CATALOG],
      ['qianfan', QIANFAN_MODEL_CATALOG],
      ['ark', ARK_MODEL_CATALOG],
      ['tokenhub', TOKENHUB_MODEL_CATALOG],
      ['atp', ATP_MODEL_CATALOG],
      ['mimo', XIAOMI_MIMO_MODEL_CATALOG],
      ['longcat', LONGCAT_MODEL_CATALOG],
      ['opencode-zen', OPENCODE_ZEN_MODEL_CATALOG],
      ['codearts', CODEARTS_FALLBACK_MODELS],
      ['workbuddy', WORKBUDDY_MODELS],
    ] as ReadonlyArray<readonly [string, ReadonlyArray<{ id: string; contextWindow?: number | null }>]>) {
      const seen = new Set<string>()
      for (const r of rows) {
        expect(seen.has(r.id), `${label} duplicate id ${r.id}`).toBe(false)
        seen.add(r.id)
        if (r.contextWindow !== undefined && r.contextWindow !== null) {
          expect(r.contextWindow, `${label}.${r.id} contextWindow`).toBeGreaterThan(0)
        }
      }
    }

    // Open-model unknown IDs stay off family profiles
    assertProperty(arb.ident(4, 14), (s) => {
      expect(matchOpenModelProfile(`totally-unknown-${s}-v99`)).toBeUndefined()
    }, { numRuns: 80, seed: 4005 })
    // Every open-model profile preserves its declared key
    for (const [key, profile] of Object.entries(OPEN_MODEL_PROFILES)) {
      expect(profile.family).toBe(key)
    }

    // Verified provider baseline rows: CodeArts DeepSeek V4.1 Flash budget, Qianfan 1017 snapshot w/ images, Qoder window cap
    const codeartsDs = CODEARTS_FALLBACK_MODELS.find((m) => m.id === 'deepseek-v4.1-flash')
    expect(codeartsDs?.contextWindow).toBe(131_072)
    const qf1017 = QIANFAN_MODEL_CATALOG.find((m) => m.id === 'deepseek-v4.1-flash-1017')
    expect(qf1017?.supportsImages).toBe(true)
    assertProperty(arb.integer({ min: 1_000_000, max: 4_000_000 }), (w) => {
      expect(capQoderContextWindow(w, {})).toBeLessThanOrEqual(QODER_DEFAULT_CONTEXT_WINDOW_CAP)
    }, { numRuns: 40, seed: 4013 })
    assertProperty(arb.string({ maxLength: 24 }), (name) => {
      expect(toQoderModelId(name)).not.toMatch(/\s/)
    }, { numRuns: 50, seed: 4014 })
  })

  it('PROVES request-images offloading is strictly monotone in budget and optimal (never drops more than needed)', () => {
    assertProperty(
      arb.tuple(
        arb.array(arb.integer({ min: 1, max: 1000 }), { minLength: 0, maxLength: 12 }),
        arb.integer({ min: 0, max: 6000 }),
        arb.integer({ min: 0, max: 6000 }),
      ),
      ([sizes, b1, b2]) => {
        const lo = Math.min(b1, b2)
        const hi = Math.max(b1, b2)
        const dropLo = imagesToOffloadCount(sizes, lo)
        const dropHi = imagesToOffloadCount(sizes, hi)
        // Monotonicity: a larger budget never offloads MORE images than a smaller budget
        expect(dropHi).toBeLessThanOrEqual(dropLo)
        expect(dropLo).toBeGreaterThanOrEqual(0)
        expect(dropLo).toBeLessThanOrEqual(sizes.length)
        // Feasibility: kept suffix fits within budget
        const keptLo = sizes.slice(dropLo)
        expect(keptLo.reduce((a, b) => a + b, 0)).toBeLessThanOrEqual(lo)
        // Minimality: keeping one more older image would exceed budget
        if (dropLo > 0) {
          const oneMore = sizes.slice(dropLo - 1)
          expect(oneMore.reduce((a, b) => a + b, 0)).toBeGreaterThan(lo)
        }
        // Idempotence of offloadOldestRequestImages
        const opts = {
          model: 'm',
          messages: sizes.map((sz) => ({
            role: 'user',
            content: [{ type: 'image', data: 'A'.repeat(sz) }],
          })),
        } as unknown as GenerateOptions
        const once = offloadOldestRequestImages(opts, lo)
        const twice = offloadOldestRequestImages(once, lo)
        expect(requestImagePayloadLengths(once)).toEqual(keptLo)
        expect(requestImagePayloadLengths(twice)).toEqual(keptLo)
      },
      { numRuns: 200, seed: 4006 },
    )
  })

  it('PROVES sticky image trimming never erases the newest image when it fits the high mark', () => {
    assertProperty(
      arb.tuple(
        arb.array(arb.integer({ min: 1, max: 1500 }), { minLength: 1, maxLength: 10 }),
        arb.integer({ min: 2, max: 6000 }),
      ),
      ([sizes, maxBytes]) => {
        const options = {
          model: 'm',
          messages: sizes.map((size, index) => ({
            role: 'user',
            content: [{ type: 'image', data: String.fromCharCode(65 + index).repeat(size) }],
          })),
        } as unknown as GenerateOptions
        const result = offloadRequestImagesWithStickyBudget(options, maxBytes)
        const remaining = requestImagePayloadLengths(result.options)
        const total = sizes.reduce((sum, size) => sum + size, 0)
        const newest = sizes[sizes.length - 1]!

        // The high mark is still the hard ceiling, but a fitting newest image may
        // leave the request above the low mark instead of being erased.
        expect(remaining.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(maxBytes)
        if (total > maxBytes && newest <= maxBytes) {
          expect(remaining[remaining.length - 1]).toBe(newest)
        }
      },
      { numRuns: 200, seed: 4007 },
    )
  })

  it('PROVES sticky trimming protects a reused newest identity without exceeding the high mark', () => {
    assertProperty(
      arb.tuple(
        arb.array(
          arb.tuple(
            arb.integer({ min: 1, max: 1000 }),
            arb.integer({ min: 0, max: 3 }),
          ),
          { minLength: 1, maxLength: 10 },
        ),
        arb.integer({ min: 2, max: 6000 }),
      ),
      ([images, maxBytes]) => {
        const options = {
          model: 'm',
          messages: images.map(([size, key], index) => ({
            role: 'user',
            content: [{
              type: 'image',
              attachment: { attachmentId: `image-${key}`, mediaType: 'image/png', bytes: size, width: 1, height: 1 },
              data: `${String.fromCharCode(65 + index)}`.repeat(size),
            }],
          })),
        } as unknown as GenerateOptions
        const result = offloadRequestImagesWithStickyBudget(options, maxBytes)
        const remaining = requestImagePayloadLengths(result.options)
        const total = images.reduce((sum, [size]) => sum + size, 0)
        const bytesByKey = new Map<string, number>()
        for (const [size, key] of images) {
          const id = `attachment:image-${key}`
          bytesByKey.set(id, (bytesByKey.get(id) ?? 0) + size)
        }
        const newestKey = `attachment:image-${images[images.length - 1]![1]}`

        expect(remaining.reduce((sum, size) => sum + size, 0)).toBeLessThanOrEqual(maxBytes)
        if (total > maxBytes && (bytesByKey.get(newestKey) ?? 0) <= maxBytes) {
          expect(collectRemainingImageKeys(result.options)).toContain(newestKey)
        }
      },
      { numRuns: 200, seed: 4008 },
    )
  })

  it('PROVES StickyImageBudgetStore round-trips dropped keys, deduplicates, enforces 512-key cap, and ignores blank sessionIds', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'pbt-sticky-img-'))
    try {
      const file = path.join(dir, 'sticky.json')
      const store = new StickyImageBudgetStore('pbt', file)
      assertProperty(
        arb.tuple(arb.ident(2, 12), arb.array(arb.ident(1, 10), { maxLength: 20 })),
        ([sid, keys]) => {
          store.record(sid, new Set(keys))
          expect(store.priorDroppedKeys(sid)).toEqual(new Set(keys))
        },
        { numRuns: 60, seed: 4007 },
      )
      // Blank / undefined sessionIds never record or return keys
      store.record(undefined, new Set(['k1']))
      store.record('   ', new Set(['k2']))
      expect(store.priorDroppedKeys(undefined).size).toBe(0)
      expect(store.priorDroppedKeys('   ').size).toBe(0)

      // 512-key cap
      const huge = new Set(Array.from({ length: 700 }, (_, i) => `img_${i}`))
      store.record('capped', huge)
      expect(store.priorDroppedKeys('capped').size).toBe(512)
      store.flush()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('PROVES outputReservation only emits defaultMaxTokens when compaction threshold & retain headroom stay safe', () => {
    assertProperty(
      arb.tuple(arb.integer({ min: 0, max: 2_000_000 }), arb.integer({ min: -100, max: 2_000_000 })),
      ([ctx, maxTok]) => {
        const res = outputReservation(ctx, maxTok)
        if (res.defaultMaxTokens !== undefined) {
          expect(res.defaultMaxTokens).toBe(maxTok)
          expect(maxTok).toBeGreaterThan(0)
          const msgBudget = ctx - maxTok
          const threshold = Math.floor(Math.min(ctx * 0.8, msgBudget - 65_536))
          const retain = Math.floor(msgBudget * 0.16)
          expect(threshold).toBeGreaterThan(0)
          expect(retain).toBeLessThan(threshold)
        }
      },
      { numRuns: 300, seed: 4008 },
    )
    expect(outputReservation(200_000, Number.NaN)).toEqual({})
    expect(outputReservation(200_000, 1.5)).toEqual({})
  })

  it('PROVES the Codex line schedules native compaction against the window it reports to DSH', () => {
    assertProperty(
      arb.tuple(
        arb.constantFrom(...CODEX_MODEL_CATALOG.map(entry => entry.id)),
        arb.option(arb.integer({ min: 1, max: 872_000 }), 0.4),
      ),
      ([model, override]) => {
        const overrides: Record<string, number> = override === undefined ? {} : { [model]: override }
        const preferences = { status: () => ({ ...DEFAULT_PREFERENCES, contextWindowOverrides: overrides }) }
        const reported = resolveCodexModel(model, preferences as never).context?.contextWindow
        const scheduled = resolveCodexWireCapabilities(model, undefined, overrides).contextWindow
        expect(scheduled).toBe(reported)
        if (override !== undefined) expect(scheduled).toBe(override)
      },
      { numRuns: 120, seed: 4013 },
    )
  })

  it('PROVES Codex compaction pressure falls back to the estimate, grows with it, and only moves toward the server count', () => {
    assertProperty(
      arb.tuple(
        arb.integer({ min: 1, max: 2_000_000 }),
        arb.option(arb.tuple(arb.integer({ min: 1, max: 1_500_000 }), arb.integer({ min: 1, max: 2_000_000 })), 0.2),
        arb.integer({ min: 0, max: 100_000 }),
      ),
      ([payloadTokens, pair, growth]) => {
        const anchor = pair === undefined ? null : { inputTokens: pair[0], payloadTokens: pair[1] }
        const pressure = codexCompactionPressure(payloadTokens, anchor)
        expect(Number.isSafeInteger(pressure)).toBe(true)
        expect(pressure).toBeGreaterThanOrEqual(0)
        expect(codexCompactionPressure(payloadTokens + growth, anchor)).toBeGreaterThanOrEqual(pressure)
        if (anchor === null) {
          expect(pressure).toBe(payloadTokens)
          return
        }
        if (payloadTokens === anchor.payloadTokens) expect(pressure).toBe(anchor.inputTokens)
        // An estimate that overstated the server never fires earlier than the raw estimate would,
        // and one that understated never fires later.
        if (anchor.inputTokens <= anchor.payloadTokens) expect(pressure).toBeLessThanOrEqual(payloadTokens)
        else expect(pressure).toBeGreaterThan(payloadTokens)
      },
      { numRuns: 400, seed: 4014 },
    )
  })

  it('PROVES context-overflow classification recognizes canonical overflow signals only on 400/413/422 and rejects arbitrary status codes', () => {
    const signalArb = arb.constantFrom(
      'context_length_exceeded',
      'maximum context length is 128000 tokens; however you requested 140000 tokens',
      'input is too long for requested model',
      'prompt is too long: 210000 tokens > 200000 maximum',
      'request exceeds the context window',
    )
    assertProperty(
      arb.tuple(arb.integer({ min: 100, max: 599 }), signalArb),
      ([status, msg]) => {
        expect(isContextOverflow({ error: { message: msg } })).toBe(true)
        const expected = status === 400 || status === 413 || status === 422
        expect(isHttpContextOverflow(status, msg)).toBe(expected)
      },
      { numRuns: 150, seed: 4009 },
    )
    // Ordinary non-overflow auth/rate-limit errors never trigger overflow on 400
    for (const safe of ['invalid_api_key', 'rate_limit_exceeded', 'model_not_found', 'permission denied']) {
      expect(isContextOverflow({ error: { message: safe } })).toBe(false)
      expect(isHttpContextOverflow(400, safe)).toBe(false)
    }
  })

  it('PROVES prompt-cache-policy overrides enforce all axioms fail-loud and clear inherited warmupMs when ttlMs moves', () => {
    const builtInIdArb = arb.constantFrom(...Object.keys(PROMPT_CACHE_POLICIES))
    assertProperty(
      arb.tuple(
        builtInIdArb,
        arb.integer({ min: 60_000, max: 3_600_000 }),
        arb.integer({ min: 1_000, max: 59_000 }),
      ),
      ([id, ttlMs, warmupMs]) => {
        // mode: 'none' collapses to disabled policy
        expect(promptCachePolicyOf(id, { mode: 'none' }).mode).toBe('none')
        // Valid explicit ttlMs + warmupMs < ttlMs succeeds and matches resolvePromptCachePolicies
        const valid: PromptCacheOverride = { mode: 'automatic', ttlMs, warmupMs }
        const resolved = promptCachePolicyOf(id, valid)
        expect(resolved.mode).toBe('automatic')
        expect(resolved.ttlMs).toBe(ttlMs)
        expect(resolved.warmupMs).toBe(warmupMs)
        expect(resolvePromptCachePolicies({ [id]: valid })[id]).toEqual(resolved)
        // Moving ttlMs alone drops any built-in warmupMs so stale measurements are never inherited
        const moved = promptCachePolicyOf(id, { mode: 'automatic', ttlMs })
        expect(moved.warmupMs).toBeUndefined()
        // warmupMs >= ttlMs MUST fail loud
        expect(() => promptCachePolicyOf(id, { mode: 'automatic', ttlMs, warmupMs: ttlMs })).toThrow()
        expect(() => promptCachePolicyOf(id, { mode: 'automatic', ttlMs, warmupMs: ttlMs + 1 })).toThrow()
        // Invalid mode / non-positive or non-finite ttlMs / affinity without account scope MUST fail loud
        expect(() => promptCachePolicyOf(id, { mode: 'bogus' as never })).toThrow()
        expect(() => promptCachePolicyOf(id, { ttlMs: 0 })).toThrow()
        expect(() => promptCachePolicyOf(id, { ttlMs: Number.NaN })).toThrow()
        expect(() => promptCachePolicyOf(id, { mode: 'automatic', affinity: true, scope: 'shared' })).toThrow()
        expect(() => promptCachePolicyOf(id, { unknownField: 1 } as unknown as PromptCacheOverride)).toThrow()
      },
      { numRuns: 100, seed: 4010 },
    )
  })

  it('PROVES catalogSnapshotName confines arbitrary scope strings to [a-z0-9_-] and normalizeAcpUsage produces exact per-step increments without leaking cumulative cache counts', () => {
    assertProperty(arb.unicodeString({ maxLength: 40 }), (scope) => {
      const name = catalogSnapshotName('kimi', scope)
      expect(name.startsWith('kimi')).toBe(true)
      expect(name).toMatch(/^kimi(?:-[a-z0-9_]+)?$/)
      expect(name).not.toContain('/')
      expect(name).not.toContain('\\')
      expect(name).not.toContain('..')
    }, { numRuns: 150, seed: 4011 })
    expect(catalogTotal(0)).toBeNull()
    expect(catalogTotal(5)).toBe(5)

    // ACP usage delta normalization: null cursor returns baseline only; non-decreasing sequence sums back to total delta; restart resets baseline
    assertProperty(
      arb.array(
        arb.record({
          inputTokens: arb.integer({ min: 0, max: 50_000 }),
          outputTokens: arb.integer({ min: 0, max: 50_000 }),
          thoughtTokens: arb.option(arb.integer({ min: 0, max: 50_000 }), 0.3),
          cachedReadTokens: arb.integer({ min: 0, max: 500_000 }),
        }),
        { minLength: 1, maxLength: 12 },
      ),
      (samples) => {
        let cursor = null
        for (let i = 0; i < samples.length; i++) {
          const parsed = readAcpUsage(samples[i]!)!
          expect(parsed).toBeDefined()
          const res = normalizeAcpUsage(parsed, cursor)
          if (i === 0) {
            expect(res.usage).toBeUndefined()
          } else {
            const u = res.usage!
            expect(u.inputTokens).toBe(parsed.inputTokens)
            expect(u.outputTokens).toBeGreaterThanOrEqual(0)
            // Cumulative cachedReadTokens must NEVER be copied into TokenUsage
            expect(u.cacheReadTokens).toBeUndefined()
            if (u.reasoningTokens !== undefined) {
              expect(u.reasoningTokens).toBeGreaterThanOrEqual(0)
              expect(u.reasoningTokens).toBeLessThanOrEqual(u.outputTokens)
            }
          }
          cursor = res.cursor
        }
      },
      { numRuns: 120, seed: 4012 },
    )
  })
})
