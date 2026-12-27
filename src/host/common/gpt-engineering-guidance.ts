import type { GenerateOptions } from './llm-compat.ts'
import { CHECKPOINT_GUIDANCE, hasProgressGuidance } from './progress-guidance.ts'

/**
 * Static prompt prefixes: they must not vary by turn, time, tool identity, or observed failure.
 * Runaway tool use is handled separately; this expresses policy, not a blocker.
 */
export const GPT_ENGINEERING_GUIDANCE = 'Engineering execution rule for coding tasks: make the smallest COMPLETE change that addresses the root cause. Before editing, inspect the affected call sites, shared interfaces, and existing implementations; do not stop at a surface symptom, duplicate existing logic merely to reduce the diff, or perform unrelated refactors. Verify proportionally: start with the most focused relevant tests or checks. When neither code nor configuration has changed, do not rerun an equivalent check that already passed. Broaden to full suites, typechecks, or builds for shared contracts, build/release work, or other risk-relevant changes. If repeated actions produce no new evidence, substantive artifact change, or newly verified criterion, change approach or report the blocker instead of repeating the ritual.'

/** Outcome- and boundary-oriented profile for the confirmed GPT-6.3 route. */
export const GPT_63_ENGINEERING_GUIDANCE = 'Follow repository conventions. Fix the root cause with the smallest coherent change that fully satisfies the request; inspect affected call sites and shared contracts and avoid unrelated cleanup. Verify real behavior or artifacts, not tool success messages: start focused, broaden only as risk warrants, and recheck only when code, configuration, inputs, or results change. When stuck, try another approach only within authorized task scope; never bypass permissions, approvals, sandbox restrictions, or explicit user instructions, or weaken tests to manufacture success. Ask before substituting a result; if part is blocked, finish the rest and report what remains unverified and why.'

export const GPT_PROGRESS_GUIDANCE = CHECKPOINT_GUIDANCE

export type GptEngineeringProfile = 'legacy' | 'gpt-6.3'

/** Select only an explicitly registered model identity; future unconfirmed variants stay on the legacy profile. */
export function gptEngineeringProfileOf(model: string | undefined): GptEngineeringProfile {
  const id = typeof model === 'string' ? model.trim().toLowerCase().replace(/^openai\//, '') : ''
  return id === 'gpt-6.3-astra' ? 'gpt-6.3' : 'legacy'
}

export function gptEngineeringGuidance(tools: GenerateOptions['tools'], model?: string, base = ''): string | undefined {
  if (!tools?.length) return undefined
  const engineering = gptEngineeringProfileOf(model) === 'gpt-6.3'
    ? GPT_63_ENGINEERING_GUIDANCE
    : GPT_ENGINEERING_GUIDANCE
  const parts: string[] = []
  if (!base.includes(GPT_ENGINEERING_GUIDANCE) && !base.includes(GPT_63_ENGINEERING_GUIDANCE)) parts.push(engineering)
  if (!hasProgressGuidance(base)) parts.push(GPT_PROGRESS_GUIDANCE)
  return parts.length ? parts.join('\n\n') : undefined
}

export function appendGptEngineeringGuidance(base: string, tools: GenerateOptions['tools'], model?: string): string {
  const guidance = gptEngineeringGuidance(tools, model, base)
  if (guidance === undefined) return base
  return base === '' ? guidance : base + '\n\n' + guidance
}
