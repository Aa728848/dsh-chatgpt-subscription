/**
 * Cross-registry synchronization auditor for models, capability tiers, open-model
 * runtime profiles, prompt-cache policies, and pruner/signature protection lists.
 *
 * Run via `npm run check:models` locally and in CI whenever adding a model, alias,
 * or subscription line. See `.dsh/skills/sync-model-registries/SKILL.md`.
 */
import { pathToFileURL } from 'node:url'
import { MODEL_FACT_RECORDS } from '../src/host/common/model-facts-data.ts'
import type { ModelFactsRecord } from '../src/host/common/model-facts.ts'
import {
  EXACT_MODEL_TIERS,
  PROVIDER_SCOPED_TIERS,
  resolveModelCapabilityTier,
} from '../src/host/common/model-capability-tier.ts'
import { CONTROLLED_PROVIDERS } from '../src/host/common/model-request-control.ts'
import { PROMPT_CACHE_POLICIES, promptCachePolicyKey } from '../src/host/common/prompt-cache-policy.ts'
import {
  EXACT_FAMILIES,
  PROVIDER_SCOPED_FAMILIES,
  matchOpenModelFamily,
  type OpenModelFamily,
} from '../src/host/runtime/open-models/identity.ts'
import { OPEN_MODEL_PROFILES, type OpenModelProfile } from '../src/host/runtime/open-models/profiles.ts'
import { isDeepSeekV41Flash } from '../src/host/runtime/deepseek-v41-flash/match.ts'
import { DEFAULT_SKIP_PROVIDERS } from '../src/entries/tool-result-pruner.ts'
import { THINKING_SIGNATURE_PROTECTED_PROVIDERS } from '../src/host/runtime/cache-warmup/deferred-batch-pruner.ts'
import { REASONING_SEED_MODEL_IDS } from '../src/shared/reasoning-seed-models.ts'
import type { ModelCapabilityTier } from '../src/shared/runtime-meter.ts'

const VALID_TIERS: ReadonlySet<string> = new Set(['frontier', 'standard', 'lightweight'])

/** Dynamic/placeholder route names that must never receive a fixed capability tier. */
const FORBIDDEN_TIER_KEYS: ReadonlySet<string> = new Set([
  'auto',
  'latest',
  'default',
  'default-model',
  'fast',
  'fast-model',
  'balanced-model',
  'primary-model',
  'ultimate',
  'performance',
  'efficient',
])

/**
 * Controlled providers intentionally exempt from `PROMPT_CACHE_POLICIES` because they
 * delegate to external bridge/managed runtimes without a plugin-owned prompt-cache layer.
 */
export const CACHE_POLICY_EXEMPT_PROVIDERS: ReadonlySet<string> = new Set([
  'antigravity-acp',
  'aws-quick',
])

/**
 * Caching providers whose pruner skip check is dynamically gated at runtime
 * (e.g. `codex-chatgpt` follows `codexRemoteCompactionEnabled()`).
 */
export const PRUNER_DYNAMIC_SKIP_PROVIDERS: ReadonlySet<string> = new Set([
  'codex-chatgpt',
])

export interface ModelRegistryAuditViolation {
  readonly rule: string
  readonly target: string
  readonly message: string
}

export interface ModelRegistryAuditInput {
  readonly factRecords: readonly ModelFactsRecord[]
  readonly exactTiers: Readonly<Record<string, ModelCapabilityTier>>
  readonly providerScopedTiers: Readonly<Record<string, Readonly<Record<string, ModelCapabilityTier>>>>
  readonly resolveTier: (model: unknown, provider?: unknown) => ModelCapabilityTier | undefined
  readonly exactFamilies: Readonly<Record<string, OpenModelFamily>>
  readonly providerScopedFamilies: Readonly<Record<string, Readonly<Record<string, OpenModelFamily>>>>
  readonly matchFamily: (model: unknown, provider?: unknown) => OpenModelFamily | undefined
  readonly openModelProfiles: Readonly<Record<string, OpenModelProfile>>
  readonly controlledProviders: readonly string[]
  readonly promptCachePolicies: Readonly<Record<string, { readonly mode: string }>>
  readonly prunerSkipProviders: readonly string[]
  readonly thinkingSignatureProtectedProviders: ReadonlySet<string>
  readonly reasoningSeedModelIds: readonly string[]
}

export interface ModelRegistryAuditSummary {
  readonly violations: readonly ModelRegistryAuditViolation[]
  readonly stats: {
    readonly concreteFactRecords: number
    readonly exactTiers: number
    readonly scopedTiers: number
    readonly exactOpenModels: number
    readonly scopedOpenModels: number
    readonly openModelProfiles: number
    readonly controlledProviders: number
  }
}

function defaultAuditInput(): ModelRegistryAuditInput {
  return {
    factRecords: MODEL_FACT_RECORDS,
    exactTiers: EXACT_MODEL_TIERS,
    providerScopedTiers: PROVIDER_SCOPED_TIERS,
    resolveTier: resolveModelCapabilityTier,
    exactFamilies: EXACT_FAMILIES,
    providerScopedFamilies: PROVIDER_SCOPED_FAMILIES,
    matchFamily: matchOpenModelFamily,
    openModelProfiles: OPEN_MODEL_PROFILES,
    controlledProviders: CONTROLLED_PROVIDERS,
    promptCachePolicies: PROMPT_CACHE_POLICIES,
    prunerSkipProviders: DEFAULT_SKIP_PROVIDERS,
    thinkingSignatureProtectedProviders: THINKING_SIGNATURE_PROTECTED_PROVIDERS,
    reasoningSeedModelIds: REASONING_SEED_MODEL_IDS,
  }
}

/**
 * Pure cross-registry consistency audit. Returns zero violations when every registered
 * model, capability tier, runtime profile, cache policy, and pruner guard stays in sync.
 */
export function auditModelRegistries(
  overrides: Partial<ModelRegistryAuditInput> = {},
): ModelRegistryAuditSummary {
  const input: ModelRegistryAuditInput = { ...defaultAuditInput(), ...overrides }
  const violations: ModelRegistryAuditViolation[] = []

  let concreteFactRecords = 0
  for (const record of input.factRecords) {
    const isConcrete = record.identity === 'exact' || record.identity === 'provider-alias'
    const tier = input.resolveTier(record.id, record.provider)
    if (isConcrete) {
      concreteFactRecords += 1
      if (tier === undefined) {
        violations.push({
          rule: 'fact-requires-capability-tier',
          target: `${record.provider}/${record.id}`,
          message: `Concrete model fact "${record.provider}/${record.id}" is missing from src/host/common/model-capability-tier.ts.`,
        })
      }
      const isOpenWeights = record.fields.openWeights?.status === 'confirmed'
        && record.fields.openWeights.value === true
      if (isOpenWeights && !isDeepSeekV41Flash(record.id, record.provider)) {
        const family = input.matchFamily(record.id, record.provider)
        if (family === undefined) {
          violations.push({
            rule: 'open-weight-fact-requires-open-model-identity',
            target: `${record.provider}/${record.id}`,
            message: `Open-weight model fact "${record.provider}/${record.id}" is missing from src/host/runtime/open-models/identity.ts.`,
          })
        } else if (input.openModelProfiles[family] === undefined) {
          violations.push({
            rule: 'open-model-family-requires-profile',
            target: `${record.provider}/${record.id} -> ${family}`,
            message: `Open-model family "${family}" is missing from src/host/runtime/open-models/profiles.ts.`,
          })
        }
      }
    } else if (tier !== undefined) {
      violations.push({
        rule: 'non-concrete-fact-forbids-capability-tier',
        target: `${record.provider}/${record.id}`,
        message: `Non-concrete route "${record.provider}/${record.id}" (${record.identity}) must not bind to capability tier "${tier}".`,
      })
    }
  }

  // Validate exact & provider-scoped open-model identity entries against profiles & capability tiers.
  const referencedFamilies = new Set<string>()
  const exactOpenEntries = Object.entries(input.exactFamilies)
  for (const [modelId, family] of exactOpenEntries) {
    referencedFamilies.add(family)
    if (input.openModelProfiles[family] === undefined) {
      violations.push({
        rule: 'open-model-family-requires-profile',
        target: `${modelId} -> ${family}`,
        message: `Exact open model "${modelId}" references family "${family}" which has no profile in open-models/profiles.ts.`,
      })
    }
    if (input.resolveTier(modelId) === undefined) {
      violations.push({
        rule: 'open-model-requires-capability-tier',
        target: modelId,
        message: `Open model "${modelId}" (family ${family}) is missing from src/host/common/model-capability-tier.ts.`,
      })
    }
  }

  let scopedOpenModels = 0
  for (const [provider, aliases] of Object.entries(input.providerScopedFamilies)) {
    for (const [wireId, family] of Object.entries(aliases)) {
      scopedOpenModels += 1
      referencedFamilies.add(family)
      if (input.openModelProfiles[family] === undefined) {
        violations.push({
          rule: 'open-model-family-requires-profile',
          target: `${provider}/${wireId} -> ${family}`,
          message: `Scoped open model "${provider}/${wireId}" references family "${family}" which has no profile in open-models/profiles.ts.`,
        })
      }
      if (input.resolveTier(wireId, provider) === undefined) {
        violations.push({
          rule: 'open-model-requires-capability-tier',
          target: `${provider}/${wireId}`,
          message: `Scoped open model "${provider}/${wireId}" (family ${family}) is missing from PROVIDER_SCOPED_TIERS / EXACT_MODEL_TIERS in model-capability-tier.ts.`,
        })
      }
    }
  }

  // Every defined open-model profile must be reachable from at least one identity entry.
  for (const family of Object.keys(input.openModelProfiles)) {
    if (!referencedFamilies.has(family)) {
      violations.push({
        rule: 'open-model-profile-unreachable',
        target: family,
        message: `Open-model profile "${family}" in open-models/profiles.ts has no entry in open-models/identity.ts.`,
      })
    }
  }

  // Validate capability tier keys and values against hygiene & dynamic-route pollution.
  const exactTierEntries = Object.entries(input.exactTiers)
  for (const [key, tier] of exactTierEntries) {
    if (key !== key.trim().toLowerCase() || key.length === 0) {
      violations.push({
        rule: 'tier-key-format',
        target: key,
        message: `EXACT_MODEL_TIERS key "${key}" must be non-empty trimmed lowercase.`,
      })
    }
    if (FORBIDDEN_TIER_KEYS.has(key)) {
      violations.push({
        rule: 'tier-forbids-dynamic-route',
        target: key,
        message: `Dynamic/placeholder route "${key}" must never be registered in EXACT_MODEL_TIERS.`,
      })
    }
    if (!VALID_TIERS.has(tier)) {
      violations.push({
        rule: 'tier-value-valid',
        target: key,
        message: `EXACT_MODEL_TIERS["${key}"] has invalid tier "${String(tier)}".`,
      })
    }
  }

  let scopedTiers = 0
  for (const [provider, map] of Object.entries(input.providerScopedTiers)) {
    if (provider !== provider.trim().toLowerCase() || provider.length === 0) {
      violations.push({
        rule: 'tier-provider-format',
        target: provider,
        message: `PROVIDER_SCOPED_TIERS provider "${provider}" must be non-empty trimmed lowercase.`,
      })
    }
    for (const [key, tier] of Object.entries(map)) {
      scopedTiers += 1
      if (key !== key.trim().toLowerCase() || key.length === 0) {
        violations.push({
          rule: 'tier-key-format',
          target: `${provider}/${key}`,
          message: `PROVIDER_SCOPED_TIERS["${provider}"]["${key}"] must be non-empty trimmed lowercase.`,
        })
      }
      if (FORBIDDEN_TIER_KEYS.has(key)) {
        violations.push({
          rule: 'tier-forbids-dynamic-route',
          target: `${provider}/${key}`,
          message: `Dynamic/placeholder route "${provider}/${key}" must never be registered in PROVIDER_SCOPED_TIERS.`,
        })
      }
      if (!VALID_TIERS.has(tier)) {
        violations.push({
          rule: 'tier-value-valid',
          target: `${provider}/${key}`,
          message: `PROVIDER_SCOPED_TIERS["${provider}"]["${key}"] has invalid tier "${String(tier)}".`,
        })
      }
    }
  }

  // Provider-level cache policy, pruner skip-list, and signature protection sync.
  const prunerSkipSet = new Set(input.prunerSkipProviders.map(p => p.trim().toLowerCase()))
  for (const provider of input.controlledProviders) {
    if (CACHE_POLICY_EXEMPT_PROVIDERS.has(provider)) continue
    const policyKey = promptCachePolicyKey(provider)
    const policy = input.promptCachePolicies[provider] ?? input.promptCachePolicies[policyKey]
    if (policy === undefined) {
      violations.push({
        rule: 'controlled-provider-requires-cache-policy',
        target: provider,
        message: `Controlled provider "${provider}" is missing an entry in src/host/common/prompt-cache-policy.ts.`,
      })
      continue
    }
    if (
      policy.mode !== 'none'
      && !PRUNER_DYNAMIC_SKIP_PROVIDERS.has(provider)
      && !prunerSkipSet.has(provider.toLowerCase())
      && !prunerSkipSet.has(policyKey.toLowerCase())
    ) {
      violations.push({
        rule: 'cached-provider-requires-pruner-skip',
        target: provider,
        message: `Caching provider "${provider}" (mode=${policy.mode}) is missing from DEFAULT_SKIP_PROVIDERS in src/entries/tool-result-pruner.ts.`,
      })
    }
  }

  for (const provider of input.thinkingSignatureProtectedProviders) {
    if (!prunerSkipSet.has(provider)) {
      violations.push({
        rule: 'signature-protected-provider-requires-pruner-skip',
        target: provider,
        message: `Thinking-signature protected provider "${provider}" must also appear in DEFAULT_SKIP_PROVIDERS.`,
      })
    }
  }

  // Reasoning seed model families must remain backed by concrete recognition/tier entries.
  const SEED_REPRESENTATIVE_MODELS: Readonly<Record<string, string>> = {
    'deepseek-v41-flash': 'deepseek-v4.1-flash',
    'minimax-m4': 'minimax-m4',
    'glm-5.4': 'glm-5.4',
  }
  for (const seedId of input.reasoningSeedModelIds) {
    const sample = SEED_REPRESENTATIVE_MODELS[seedId] ?? seedId
    if (input.resolveTier(sample) === undefined) {
      violations.push({
        rule: 'reasoning-seed-requires-capability-tier',
        target: seedId,
        message: `Reasoning-seed model family "${seedId}" (sample "${sample}") is missing from src/host/common/model-capability-tier.ts.`,
      })
    }
  }

  return {
    violations,
    stats: {
      concreteFactRecords,
      exactTiers: exactTierEntries.length,
      scopedTiers,
      exactOpenModels: exactOpenEntries.length,
      scopedOpenModels,
      openModelProfiles: Object.keys(input.openModelProfiles).length,
      controlledProviders: input.controlledProviders.length,
    },
  }
}

const isDirectExecution = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectExecution) {
  const result = auditModelRegistries()
  if (result.violations.length > 0) {
    console.error(`[check:models] FAILED with ${result.violations.length} synchronization violation(s):`)
    for (const v of result.violations) {
      console.error(`  - [${v.rule}] ${v.target}: ${v.message}`)
    }
    console.error('\nSync guide: .dsh/skills/sync-model-registries/SKILL.md')
    process.exit(1)
  }
  const s = result.stats
  console.log(
    `[check:models] OK — ${s.concreteFactRecords} concrete facts, `
    + `${s.exactTiers}+${s.scopedTiers} capability tiers, `
    + `${s.exactOpenModels}+${s.scopedOpenModels} open-model ids -> ${s.openModelProfiles} profiles, `
    + `${s.controlledProviders} controlled providers in sync.`,
  )
}
