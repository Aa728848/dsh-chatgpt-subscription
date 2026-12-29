import { describe, expect, it } from 'vitest'
import {
  type ModelFact,
  type ModelFactsRecord,
  resolveModelFacts,
} from '../../src/host/common/model-facts.ts'
import { MODEL_FACT_RECORDS } from '../../src/host/common/model-facts-data.ts'

function requireRecord(provider: string, wireId: string): ModelFactsRecord {
  const record = resolveModelFacts(provider, wireId)
  expect(record, `${provider}/${wireId} is missing`).toBeDefined()
  return record!
}

function confirmedValue<T>(fact: ModelFact<T> | undefined): T {
  expect(fact?.status).toBe('confirmed')
  expect(fact?.value).not.toBeNull()
  return fact!.value as T
}

function allFacts(record: ModelFactsRecord): readonly ModelFact<unknown>[] {
  return Object.values(record.fields) as readonly ModelFact<unknown>[]
}

describe('model fact records', () => {
  it('resolves provider case-insensitively and trims provider whitespace', () => {
    expect(resolveModelFacts(' GroK ', 'grok-4.7')?.id).toBe('grok-4.7')
    expect(resolveModelFacts('KIMI-CODE', 'k3')?.id).toBe('k3')
    expect(resolveModelFacts('glm-coding-plan', 'GLM-5.4')?.id).toBe('GLM-5.4')
  })

  it('never normalises wire ids, strips :free, or strips date suffixes', () => {
    expect(resolveModelFacts('grok', 'GROK-4.7')).toBeUndefined()
    expect(resolveModelFacts('grok', 'grok-4.7:free')).toBeUndefined()
    expect(resolveModelFacts('grok', 'grok-4.7-2026-01-01')).toBeUndefined()
    expect(resolveModelFacts('longcat', 'longcat-2.5')).toBeUndefined()
  })

  it('does not fall through across providers', () => {
    expect(resolveModelFacts('qoder', 'default-model')).toBeUndefined()
    expect(resolveModelFacts('workbuddy-subscription', 'Auto')).toBeUndefined()
    expect(resolveModelFacts('step-code', 'grok-4.7')).toBeUndefined()
  })

  it('keeps DeepSeek route facts exact and does not inherit them into suffix variants', () => {
    for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
      const fields = requireRecord('relayone', id).fields
      expect(confirmedValue(fields.contextWindowTokens)).toBe(1_000_000)
      expect(confirmedValue(fields.maxOutputTokens)).toBe(393_216)
      expect(confirmedValue(fields.reasoningEfforts)).toEqual(['none', 'low', 'high', 'max'])
      expect(fields.inputModalities?.status).toBe('conflicting')
      expect(fields.inputModalities?.value).toEqual(['text'])
      expect(fields.defaultMaxOutputTokens?.status).toBe('not-disclosed')
    }
    expect(requireRecord('relayone', 'deepseek-v4.1-flash-1017').resolvedVersion).toBe('DeepSeek-V4.1-Flash-1017')
    for (const id of ['deepseek-v4.1-flash-1214', 'deepseek-v4.1-flash', 'deepseek-flash', 'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp']) {
      expect(requireRecord('relayone', id).resolvedVersion, id).toBe('DeepSeek-V4.1-Flash-1214')
    }
    expect(requireRecord('relayone', 'deepseek-v4-pro').fields.inputModalities?.value).toEqual(['text'])
    expect(resolveModelFacts('relayone', 'deepseek-v4.1-flash-1017-fast')).toBeUndefined()
    expect(resolveModelFacts('relayone', 'deepseek-v4.1-flash-1214-fast')).toBeUndefined()
    expect(resolveModelFacts('qoder', 'deepseek-flash')).toBeUndefined()
  })

  it('carries non-empty source evidence for every populated field', () => {
    for (const record of MODEL_FACT_RECORDS) {
      expect(record.asOf).toMatch(/^\d{4}-\d{2}-\d{2}$/)
      for (const fact of allFacts(record)) {
        expect(fact.source.trim().length, `${record.id} has an empty source`).toBeGreaterThan(0)
        if (fact.status === 'not-disclosed') expect(fact.value).toBeNull()
        if (fact.status === 'confirmed') expect(fact.value).not.toBeNull()
      }
    }
  })

  it('records the Grok 4.7 context, default output and effort facts', () => {
    const fields = requireRecord('grok', 'grok-4.7').fields
    expect(confirmedValue(fields.contextWindowTokens)).toBe(500_000)
    expect(fields.maxOutputTokens?.status).toBe('not-applicable')
    expect(fields.maxOutputTokens?.value).toBeNull()
    expect(confirmedValue(fields.defaultMaxOutputTokens)).toBe(128_000)
    expect(confirmedValue(fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(confirmedValue(fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(fields.inputModalities)).toEqual(['text', 'image'])
  })

  it('separates Step 5 GA and Preview hosted facts', () => {
    const ga = requireRecord('step-code', 'step-5').fields
    const preview = requireRecord('step-code', 'step-5-preview').fields
    expect(confirmedValue(ga.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(preview.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(ga.maxOutputTokens)).toBe(65_536)
    expect(confirmedValue(preview.maxOutputTokens)).toBe(65_536)
    expect(confirmedValue(ga.reasoningEfforts)).toHaveLength(5)
    expect(confirmedValue(preview.reasoningEfforts)).toEqual(['low', 'medium', 'high'])
    expect(confirmedValue(ga.openWeights)).toBe(false)
    expect(confirmedValue(preview.openWeights)).toBe(true)
    expect(preview.contextWindowTokens?.notes).toContain('1M')
    expect(preview.contextWindowTokens?.notes).toContain('65536')
  })

  it('keeps LongCat hosted output and cache facts distinct from its HF config', () => {
    const fields = requireRecord('longcat', 'LongCat-2.5').fields
    expect(confirmedValue(fields.contextWindowTokens)).toBe(1_048_576)
    expect(fields.contextWindowTokens?.notes).toContain('524288')
    expect(confirmedValue(fields.maxOutputTokens)).toBe(262_144)
    expect(confirmedValue(fields.automaticPromptCaching)).toBe(true)
    expect(fields.explicitCacheControl?.status).toBe('not-disclosed')
    expect(fields.explicitCacheControl?.notes).toContain('prompt_cache_key')
  })

  it('records MiniMax-M4 context, output, modalities and caching', () => {
    const fields = requireRecord('minimax-code', 'MiniMax-M4').fields
    expect(confirmedValue(fields.architecture)).toContain('MSA2')
    expect(confirmedValue(fields.openWeights)).toBe(false)
    expect(confirmedValue(fields.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(fields.maxOutputTokens)).toBe(262_144)
    expect(confirmedValue(fields.defaultMaxOutputTokens)).toBe(131_072)
    expect(confirmedValue(fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(fields.defaultReasoningEffort)).toBe('max')
    expect(confirmedValue(fields.inputModalities)).toEqual(['text', 'image', 'video'])
    expect(confirmedValue(fields.automaticPromptCaching)).toBe(true)
    expect(confirmedValue(fields.explicitCacheControl)).toBe(false)
    expect(fields.structuredOutput?.status).toBe('not-disclosed')
  })

  it('keeps Qoder SOTA product ids route-scoped and refuses suffix inheritance', () => {
    for (const id of ['Sonus', 'Cantus']) {
      const record = requireRecord('qoder', id)
      expect(record.identity).toBe('stealth')
      expect(record.canonicalId).toBeNull()
      expect(confirmedValue(record.fields.contextWindowTokens)).toBe(1_000_000)
      expect(confirmedValue(record.fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
      expect(confirmedValue(record.fields.defaultReasoningEffort)).toBe('high')
      expect(confirmedValue(record.fields.inputModalities)).toEqual(['text', 'image'])
    }
    expect(resolveModelFacts('qoder', 'Sonus-Pro')).toBeUndefined()
    expect(resolveModelFacts('qoder', 'CantusX')).toBeUndefined()
    expect(resolveModelFacts('qoder', 'sonus')).toBeUndefined()
  })

  it('scopes MiniMax-M4 facts to each route that now serves it', () => {
    const qoder = requireRecord('qoder', 'MiniMax-M4').fields
    expect(confirmedValue(qoder.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(qoder.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(qoder.inputModalities)).toEqual(['text', 'image'])

    const commandCode = requireRecord('command-code', 'minimax/minimax-m4').fields
    expect(confirmedValue(commandCode.contextWindowTokens)).toBe(1_000_000)

    const openDesign = requireRecord('opendesign', 'minimax-m4').fields
    expect(confirmedValue(openDesign.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(openDesign.maxOutputTokens)).toBe(262_144)

    const tencent = requireRecord('tencent-tokenhub', 'minimax-m4').fields
    expect(confirmedValue(tencent.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(tencent.maxOutputTokens)).toBe(524_288)
    expect(confirmedValue(tencent.inputModalities)).toEqual(['text', 'image', 'video'])

    const workBuddy = requireRecord('workbuddy-subscription', 'minimax-m4').fields
    expect(confirmedValue(workBuddy.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(workBuddy.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(workBuddy.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(workBuddy.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(workBuddy.inputModalities)).toEqual(['text', 'image'])
  })

  it('records OpenDesign Eco 1214 context and image support as route-scoped facts', () => {
    const record = requireRecord('opendesign', 'deepseek-v4.1-flash-eco-1214')
    expect(record.identity).toBe('exact')
    expect(record.resolvedVersion).toBe('DeepSeek-V4.1-Flash-Eco-1214')
    expect(confirmedValue(record.fields.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(record.fields.inputModalities)).toEqual(['text', 'image'])
    expect(resolveModelFacts('opendesign', 'deepseek-v4.1-flash-eco-12140')).toBeUndefined()
    expect(resolveModelFacts('relayone', 'deepseek-v4.1-flash-eco-1214')).toBeUndefined()
  })

  it('records the Kimi Code model identities and capabilities', () => {
    const k3 = requireRecord('kimi-code', 'k3')
    expect(confirmedValue(k3.fields.contextWindowTokens)).toBe(262_144)
    expect(k3.fields.contextWindowTokens?.notes).toContain('1048576')
    expect(confirmedValue(k3.fields.inputModalities)).toEqual(['text', 'image', 'video'])
    expect(confirmedValue(k3.fields.reasoningEfforts)).toEqual(['low', 'high', 'max'])
    expect(confirmedValue(k3.fields.defaultReasoningEffort)).toBe('high')

    const small = requireRecord('kimi-code', 'k3-256k')
    expect(confirmedValue(small.fields.contextWindowTokens)).toBe(262_144)
    expect(confirmedValue(small.fields.inputModalities)).toEqual(['text', 'image'])

    const alias = requireRecord('kimi-code', 'kimi-for-coding')
    expect(alias.identity).toBe('provider-alias')
    expect(alias.canonicalId).toBeNull()
    expect(alias.resolvedVersion).toBe('K2.8 Preview')
    expect(confirmedValue(alias.fields.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(alias.fields.defaultReasoningEffort)).toBe('max')

    const highspeed = requireRecord('kimi-code', 'kimi-for-coding-highspeed')
    expect(highspeed.resolvedVersion).toBe('K2.7 Code HighSpeed')
    expect(confirmedValue(highspeed.fields.contextWindowTokens)).toBe(262_144)
    expect(confirmedValue(highspeed.fields.reasoningEfforts)).toEqual(['high'])
    expect(confirmedValue(highspeed.fields.defaultReasoningEffort)).toBe('high')

    const pro = requireRecord('kimi-code', 'k3.1-pro')
    expect(confirmedValue(pro.fields.contextWindowTokens)).toBe(262_144)
    expect(confirmedValue(pro.fields.defaultReasoningEffort)).toBe('high')
    expect(pro.fields.defaultReasoningEffort?.notes).toContain('max')

    const proFast = requireRecord('kimi-code', 'k3.1-pro-highspeed')
    expect(confirmedValue(proFast.fields.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(proFast.fields.reasoningEfforts)).toEqual(['low', 'high', 'max'])
    expect(confirmedValue(proFast.fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(proFast.fields.inputModalities)).toEqual(['text', 'image', 'video'])

    const flash = requireRecord('kimi-code', 'k3.2-flash')
    expect(flash.identity).toBe('exact')
    expect(flash.canonicalId).toBe('k3.2-flash')
    expect(flash.resolvedVersion).toBe('K3.2 Flash')
    expect(flash.asOf).toBe('2026-12-24')
    expect(confirmedValue(flash.fields.contextWindowTokens)).toBe(1_048_576)
    expect(flash.fields.maxOutputTokens?.status).toBe('not-disclosed')
    expect(flash.fields.defaultMaxOutputTokens?.status).toBe('not-disclosed')
    expect(confirmedValue(flash.fields.inputModalities)).toEqual(['text', 'image', 'video'])
    expect(confirmedValue(flash.fields.reasoningEfforts)).toEqual(['low', 'high', 'max'])
    expect(confirmedValue(flash.fields.defaultReasoningEffort)).toBe('high')
    expect(flash.fields.openWeights).toBeUndefined()
  })

  it('records the 2026-12-23 K3.2 Flash gateway rows with route-specific limits and ladders', () => {
    const go = requireRecord('opencode-go', 'kimi-k3.2-flash')
    expect(go.asOf).toBe('2026-12-23')
    expect(go.canonicalId).toBe('moonshotai/kimi-k3.2-flash')
    expect(confirmedValue(go.fields.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(go.fields.maxOutputTokens)).toBe(1_048_576)
    expect(confirmedValue(go.fields.reasoningEfforts)).toEqual(['low', 'high', 'max'])
    expect(confirmedValue(go.fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(go.fields.inputModalities)).toEqual(['text', 'image', 'video'])

    const qoder = requireRecord('qoder', 'Kimi-K3.2-Flash')
    expect(qoder.identity).toBe('exact')
    expect(confirmedValue(qoder.fields.contextWindowTokens)).toBe(1_000_000)
    expect(qoder.fields.maxOutputTokens?.status).toBe('not-disclosed')
    expect(confirmedValue(qoder.fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(qoder.fields.inputModalities)).toEqual(['text', 'image'])

    const workbuddy = requireRecord('workbuddy-subscription', 'kimi-k3.2-flash')
    expect(workbuddy.identity).toBe('exact')
    expect(workbuddy.asOf).toBe('2026-12-25')
    expect(confirmedValue(workbuddy.fields.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(workbuddy.fields.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(workbuddy.fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(workbuddy.fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(workbuddy.fields.inputModalities)).toEqual(['text', 'image'])

    const workbuddyPaid = requireRecord('workbuddy-subscription', 'kimi-k3.2-flash-paid')
    expect(workbuddyPaid.identity).toBe('provider-alias')
    expect(workbuddyPaid.canonicalId).toBe('kimi-k3.2-flash')
    expect(workbuddyPaid.asOf).toBe('2026-12-25')
    expect(confirmedValue(workbuddyPaid.fields.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(workbuddyPaid.fields.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(workbuddyPaid.fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(workbuddyPaid.fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(workbuddyPaid.fields.inputModalities)).toEqual(['text', 'image'])

    const relay = requireRecord('relayone', 'kimi-k3.2-flash')
    expect(relay.identity).toBe('exact')
    expect(confirmedValue(relay.fields.contextWindowTokens)).toBe(1_048_576)
    expect(relay.fields.maxOutputTokens?.status).toBe('not-disclosed')
    expect(confirmedValue(relay.fields.reasoningEfforts)).toEqual(['low', 'high', 'max'])
    expect(confirmedValue(relay.fields.inputModalities)).toEqual(['text', 'image'])
  })

  it('records the 2026-12-24 Hy4.1 flash rows without crossing the legacy wire ids into other routes', () => {
    for (const [wireId, identity, canonicalId] of [
      ['hy4.1-flash', 'exact', 'hy4.1-flash'],
      ['hy4.1-flash-paid', 'provider-alias', 'hy4.1-flash'],
    ] as const) {
      const workbuddy = requireRecord('workbuddy-subscription', wireId)
      expect(workbuddy.identity, wireId).toBe(identity)
      expect(workbuddy.canonicalId, wireId).toBe(canonicalId)
      expect(workbuddy.resolvedVersion, wireId).toBe('Hy4.1 flash')
      expect(workbuddy.asOf, wireId).toBe('2026-12-24')
      expect(confirmedValue(workbuddy.fields.contextWindowTokens), wireId).toBe(1_000_000)
      expect(confirmedValue(workbuddy.fields.maxOutputTokens), wireId).toBe(64_000)
      expect(confirmedValue(workbuddy.fields.reasoningEfforts), wireId).toEqual(['high'])
      expect(confirmedValue(workbuddy.fields.defaultReasoningEffort), wireId).toBe('high')
      expect(confirmedValue(workbuddy.fields.inputModalities), wireId).toEqual(['text', 'image'])
      expect(confirmedValue(workbuddy.fields.openWeights), wireId).toBe(true)
    }

    const go = requireRecord('opencode-go', 'hy4-flash')
    expect(go.identity).toBe('provider-alias')
    expect(go.resolvedVersion).toBe('Hy4.1 flash')
    expect(go.canonicalId).toBe('tencent/hy4-flash')
    expect(go.fields.contextWindowTokens?.notes).toContain('previous Hy4 flash metadata')
    expect(confirmedValue(go.fields.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(go.fields.maxOutputTokens)).toBe(65_536)
    expect(confirmedValue(go.fields.reasoningEfforts)).toEqual(['none', 'high'])
    expect(confirmedValue(go.fields.inputModalities)).toEqual(['text', 'image'])

    const zen = requireRecord('opencode-zen', 'hy4-flash-free')
    expect(zen.identity).toBe('provider-alias')
    expect(zen.resolvedVersion).toBe('Hy4.1 flash Free')
    expect(zen.canonicalId).toBe('tencent/hy4-flash')
    expect(zen.fields.reasoningEfforts?.notes).toContain('whitelist exposes only high')
    expect(confirmedValue(zen.fields.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(zen.fields.maxOutputTokens)).toBe(65_536)
    expect(confirmedValue(zen.fields.inputModalities)).toEqual(['text', 'image'])

    const commandCode = requireRecord('command-code', 'tencent/hy4.1-flash')
    expect(commandCode.identity).toBe('exact')
    expect(commandCode.resolvedVersion).toBe('Hy4.1 flash')
    expect(commandCode.canonicalId).toBe('tencent/hy4.1-flash')
    expect(confirmedValue(commandCode.fields.contextWindowTokens)).toBe(1_024_000)
    expect(commandCode.fields.maxOutputTokens?.status).toBe('not-disclosed')
    expect(confirmedValue(commandCode.fields.reasoningEfforts)).toEqual(['high'])
    expect(confirmedValue(commandCode.fields.defaultReasoningEffort)).toBe('high')
    expect(confirmedValue(commandCode.fields.inputModalities)).toEqual(['text', 'image'])
    expect(confirmedValue(commandCode.fields.openWeights)).toBe(true)

    expect(resolveModelFacts('tencent-tokenhub', 'hy4.1-flash')).toBeUndefined()
    expect(resolveModelFacts('opencode-go', 'hy4.1-flash')).toBeUndefined()
  })

  it('records the GLM 5.1, 5.3 and 5.4 field-level facts', () => {
    const glm51 = requireRecord('glm-coding-plan', 'GLM-5.1').fields
    expect(confirmedValue(glm51.contextWindowTokens)).toBe(202_752)
    expect(glm51.contextWindowTokens?.notes).toContain('200K')
    expect(confirmedValue(glm51.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(glm51.architecture)).toContain('78 layers')

    const glm53 = requireRecord('glm-coding-plan', 'GLM-5.3').fields
    expect(confirmedValue(glm53.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(glm53.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(glm53.architecture)).toContain('GLM-5.2')
    expect(confirmedValue(glm53.inputModalities)).toEqual(['text'])

    const glm54 = requireRecord('glm-coding-plan', 'GLM-5.4').fields
    expect(confirmedValue(glm54.contextWindowTokens)).toBe(1_048_576)
    expect(confirmedValue(glm54.maxOutputTokens)).toBe(128_000)
    expect(confirmedValue(glm54.architecture)).toContain('28-layer')
    expect(glm54.architecture?.notes).toContain('Preserved Thinking')
    expect(glm54.architecture?.notes).toContain('top-k')
    expect(glm54.architecture?.notes).toContain('2048')
  })

  it('never binds dynamic or unknown ids to a concrete backend', () => {
    const dynamicIds = [
      ['workbuddy-subscription', 'default-model'],
      ['qoder', 'Auto'],
      ['qoder', 'Ultimate'],
      ['qoder', 'Performance'],
      ['qoder', 'Fast'],
      ['qoder', 'Efficient'],
    ] as const
    for (const [provider, wireId] of dynamicIds) {
      const record = requireRecord(provider, wireId)
      expect(record.identity).toBe('dynamic-route')
      expect(record.canonicalId).toBeNull()
      expect(allFacts(record)).toEqual([])
    }

    for (const wireId of ['hy4-preview-x', 'hunyuan-chat']) {
      const record = requireRecord('workbuddy-subscription', wireId)
      expect(record.identity).toBe('unknown')
      expect(record.canonicalId).toBeNull()
      expect(allFacts(record).some(fact => fact.status === 'confirmed')).toBe(false)
    }
    expect(requireRecord('workbuddy-subscription', 'hunyuan-chat').fields.architecture?.status).toBe('conflicting')
  })

  it('records open-weight route facts for command-code and codearts models and keeps fugu-ultra dynamic', () => {
    const mistral = requireRecord('command-code', 'mistral/mistral-large-4').fields
    expect(confirmedValue(mistral.openWeights)).toBe(true)
    expect(confirmedValue(mistral.contextWindowTokens)).toBe(524_288)
    expect(confirmedValue(mistral.architecture)).toContain('DSA')

    expect(confirmedValue(requireRecord('command-code', 'nvidia/nemotron-3-ultra-550b-a55b').fields.architecture)).toContain('Mamba-2')
    expect(confirmedValue(requireRecord('command-code', 'nvidia/nemotron-3.5-super-vl').fields.contextWindowTokens)).toBe(262_144)
    expect(confirmedValue(requireRecord('command-code', 'meta/muse-spark-open').fields.openWeights)).toBe(true)
    expect(resolveModelFacts('command-code', 'meta/muse-spark-1.3')).toBeUndefined()
    expect(confirmedValue(requireRecord('command-code', 'ornith/ornith-1.5-122b').fields.openWeights)).toBe(true)
    expect(confirmedValue(requireRecord('command-code', 'ornith/ornith-1.5-122b:free').fields.openWeights)).toBe(true)
    expect(requireRecord('command-code', 'reflection/beam:free').identity).toBe('provider-alias')
    expect(requireRecord('command-code', 'thinkingmachines/inkling').identity).toBe('provider-alias')
    expect(confirmedValue(requireRecord('command-code', 'thinkingmachines/inkling-small').fields.contextWindowTokens)).toBe(1_000_000)
    expect(confirmedValue(requireRecord('command-code', 'poolside/laguna-s-2.1-free').fields.contextWindowTokens)).toBe(256_000)

    const fugu = requireRecord('command-code', 'sakana/fugu-ultra')
    expect(fugu.identity).toBe('dynamic-route')
    expect(fugu.canonicalId).toBeNull()
    expect(confirmedValue(fugu.fields.openWeights)).toBe(false)

    expect(confirmedValue(requireRecord('codearts', 'OpenPangu-2.0-Pro').fields.architecture)).toContain('1:2 DSA/SWA')
    expect(confirmedValue(requireRecord('codearts', 'OpenPangu-2.0-Flash').fields.contextWindowTokens)).toBe(524_288)
    expect(confirmedValue(requireRecord('codearts', 'Qwen3-VL-235B').fields.architecture)).toContain('GQA')
    expect(resolveModelFacts('opendesign', 'mistral/mistral-large-4')).toBeUndefined()
  })

  it('records every Doubao Work concrete row with route-scoped evidence and honest undisclosed fields', () => {
    const concrete = [
      ['seed-lite-7b', 'seed-lite-7b', 'Doubao 2.1 Lite'],
      ['deepseek-v4-1-flash', 'person-deepseek-v4-1-flash-261017', 'DeepSeek V4.1 Flash'],
      ['kimi-k3-1-pro', 'person-kimi-k3-1-pro-261111', 'Kimi K3.1 Pro'],
      ['kimi-k3-1-pro-highspeed', 'person-kimi-k3-1-pro-highspeed-261111', 'Kimi K3.1 Pro Highspeed'],
      ['kimi-k3', 'person-kimi-k3-261111', 'Kimi K3'],
      ['glm-5-3', 'person-glm-5-3-261111', 'GLM 5.3'],
      ['glm-5-3-flash', 'person-glm-5-3-flash-261111', 'GLM 5.3 Flash'],
      ['deepseek-v4-pro-ga', 'person-deepseek-v4-pro-ga-260813', 'DeepSeek V4 Pro'],
      ['doubao-2-1-pro', '5', 'Doubao 2.1 Pro'],
      ['glm-5-4', 'person-glm-5-4', 'GLM 5.4'],
      ['qwen4-max', 'person-qwen4-max', 'Qwen 4 Max'],
      ['qwen3-8-max', 'person-qwen3-8-max', 'Qwen 3.8 Max'],
      ['mimo-v2-6-flash', 'person-mimo-v2-6-flash', 'MiMo V2.6 Flash'],
      ['mimo-v2-6-pro', 'person-mimo-v2-6-pro', 'MiMo V2.6 Pro'],
      ['minimax-m4', 'person-minimax-m4', 'MiniMax M4'],
    ] as const
    expect(MODEL_FACT_RECORDS.filter(record => record.provider === 'doubao-work' && record.identity === 'exact')).toHaveLength(concrete.length)
    for (const [id, wireId, name] of concrete) {
      const record = requireRecord('doubao-work', id)
      expect(record.identity, id).toBe('exact')
      expect(record.wireId, id).toBe(id)
      expect(requireRecord('doubao-work', wireId).canonicalId, wireId).toBe(id)
      expect(record.canonicalId, id).toBe(id)
      expect(record.resolvedVersion, id).toBe(name)
      expect(record.asOf, id).toBe('2026-12-29')
      if (id === 'minimax-m4') expect(record.fields.contextWindowTokens?.status, id).toBe('not-disclosed')
      else expect(confirmedValue(record.fields.contextWindowTokens), id).toBe(256_000)
      expect(record.fields.maxOutputTokens?.status, id).toBe('not-disclosed')
      expect(record.fields.defaultMaxOutputTokens?.status, id).toBe('not-disclosed')
      expect(record.fields.inputModalities?.status, id).toBe('not-disclosed')
      expect(record.fields.inputModalities?.value, id).toBeNull()
      expect(record.fields.structuredOutput?.status, id).toBe('not-disclosed')
      expect(record.fields.automaticPromptCaching?.status, id).toBe('not-disclosed')
      expect(record.fields.explicitCacheControl?.status, id).toBe('not-disclosed')
      expect(record.fields.openWeights, id).toBeUndefined()
    }

    const flash = requireRecord('doubao-work', 'deepseek-v4-1-flash')
    expect(flash.fields.contextWindowTokens?.notes).toContain('requires the explicit 1m profile')
    expect(confirmedValue(flash.fields.reasoningEfforts)).toEqual(['low', 'medium', 'high', 'xhigh', 'max'])
    expect(confirmedValue(flash.fields.defaultReasoningEffort)).toBe('high')
    expect(flash.fields.contextWindowTokens?.source).toContain('lib/models.mjs')
    const doubaoPro = requireRecord('doubao-work', 'doubao-2-1-pro')
    expect(doubaoPro.fields.reasoningEfforts?.source).toContain('doubao.com/work/docs')
  })

  it('maps every Doubao Work upstream wire id to its exact facts without creating a new capability row', () => {
    const aliases = [
      ['deepseek-v4-1-flash', 'person-deepseek-v4-1-flash-261017'],
      ['kimi-k3-1-pro', 'person-kimi-k3-1-pro-261111'],
      ['kimi-k3-1-pro-highspeed', 'person-kimi-k3-1-pro-highspeed-261111'],
      ['kimi-k3', 'person-kimi-k3-261111'],
      ['glm-5-3', 'person-glm-5-3-261111'],
      ['glm-5-3-flash', 'person-glm-5-3-flash-261111'],
      ['deepseek-v4-pro-ga', 'person-deepseek-v4-pro-ga-260813'],
      ['doubao-2-1-pro', '5'],
      ['glm-5-4', 'person-glm-5-4'],
      ['qwen4-max', 'person-qwen4-max'],
      ['qwen3-8-max', 'person-qwen3-8-max'],
      ['mimo-v2-6-flash', 'person-mimo-v2-6-flash'],
      ['mimo-v2-6-pro', 'person-mimo-v2-6-pro'],
      ['minimax-m4', 'person-minimax-m4'],
    ] as const
    for (const [id, wireId] of aliases) {
      const exact = requireRecord('doubao-work', id)
      const alias = requireRecord('doubao-work', wireId)
      expect(alias.identity, wireId).toBe('provider-alias')
      expect(alias.id, wireId).toBe(id)
      expect(alias.canonicalId, wireId).toBe(id)
      expect(alias.fields, wireId).toEqual(exact.fields)
    }
  })

  it('keeps Doubao Work dynamic and unknown ids free of confirmed facts, images, and aliases from other routes', () => {
    for (const wireId of ['auto', '9']) {
      const record = requireRecord('doubao-work', wireId)
      expect(record.identity, wireId).toBe('dynamic-route')
      expect(record.canonicalId, wireId).toBeNull()
      expect(record.fields.contextWindowTokens?.status, wireId).toBe('not-disclosed')
      expect(record.fields.reasoningEfforts?.status, wireId).toBe('not-disclosed')
      expect(record.fields.inputModalities?.status, wireId).toBe('not-disclosed')
      expect(allFacts(record).every(fact => fact.status === 'not-disclosed'), wireId).toBe(true)
    }
    for (const id of [
      'deepseek-v4-1-flash-high',
      'deepseek-v4-1-flash-261017',
      'person-deepseek-v4-1-flash-261017-extra',
      'kimi-k3-1-pro-max',
      'GLM-5.3',
      'deepseek-v4.1-flash',
      'person-qwen3-8-max-extra',
    ]) {
      expect(resolveModelFacts('doubao-work', id), id).toBeUndefined()
    }
    expect(resolveModelFacts('relayone', 'deepseek-v4-1-flash')).toBeUndefined()
    expect(resolveModelFacts('command-code', 'glm-5-4')).toBeUndefined()
    expect(resolveModelFacts('doubao-work', 'person-deepseek-v4-1-flash-261017')?.id).toBe('deepseek-v4-1-flash')
  })

})
