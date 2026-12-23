import type { GenerateOptions } from './llm-compat.ts'

/**
 * Static prompt prefixes: they must not vary by turn, time, tool identity, or observed failure.
 * Runaway tool use is handled separately; this expresses policy, not a blocker.
 */
export const GPT_ENGINEERING_GUIDANCE = 'Engineering execution rule for coding tasks: make the smallest COMPLETE change that addresses the root cause. Before editing, inspect the affected call sites, shared interfaces, and existing implementations; do not stop at a surface symptom, duplicate existing logic merely to reduce the diff, or perform unrelated refactors. Verify proportionally: start with the most focused relevant tests or checks. When neither code nor configuration has changed, do not rerun an equivalent check that already passed. Broaden to full suites, typechecks, or builds for shared contracts, build/release work, or other risk-relevant changes. If repeated actions produce no new evidence, substantive artifact change, or newly verified criterion, change approach or report the blocker instead of repeating the ritual.'

/** Outcome- and boundary-oriented profile for the confirmed GPT-6.3 route. */
export const GPT_63_ENGINEERING_GUIDANCE = 'Follow repository conventions. Fix the root cause with the smallest coherent change that fully satisfies the request; inspect affected call sites and shared contracts and avoid unrelated cleanup. Verify real behavior or artifacts, not tool success messages: start focused, broaden only as risk warrants, and recheck only when code, configuration, inputs, or results change. When stuck, try another approach only within authorized task scope; never bypass permissions, approvals, sandbox restrictions, or explicit user instructions, or weaken tests to manufacture success. Ask before substituting a result; if part is blocked, finish the rest and report what remains unverified and why.'

export const GPT_PROGRESS_GUIDANCE = 'Send the user a 1–2 sentence update before starting and at natural checkpoints so they can follow along. Say what you just found or finished, and what you\'re doing next.'

export type GptEngineeringProfile = 'legacy' | 'gpt-6.3'

/** Select only an explicitly registered model identity; future unconfirmed variants stay on the legacy profile. */
export function gptEngineeringProfileOf(model: string | undefined): GptEngineeringProfile {
  const id = typeof model === 'string' ? model.trim().toLowerCase().replace(/^openai\//, '') : ''
  return id === 'gpt-6.3-astra' ? 'gpt-6.3' : 'legacy'
}

export function gptEngineeringGuidance(tools: GenerateOptions['tools'], model?: string): string | undefined {
  if (!tools?.length) return undefined
  const engineering = gptEngineeringProfileOf(model) === 'gpt-6.3'
    ? GPT_63_ENGINEERING_GUIDANCE
    : GPT_ENGINEERING_GUIDANCE
  return engineering + '\n\n' + GPT_PROGRESS_GUIDANCE
}

export function appendGptEngineeringGuidance(base: string, tools: GenerateOptions['tools'], model?: string): string {
  const guidance = gptEngineeringGuidance(tools, model)
  if (guidance === undefined) return base
  return base === '' ? guidance : base + '\n\n' + guidance
}
