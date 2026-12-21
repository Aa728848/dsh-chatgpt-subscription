/** Browser-side reader for the live preset catalog used by prompt-injection exclusions. */

import {
  parsePromptInjectionPresetsBody,
  PROMPT_INJECTION_PRESETS_RELATIVE_PATH,
  type PromptInjectionPresetOption,
} from '../../../shared/prompt-injection.ts'

export async function fetchPromptInjectionPresets(fetchImpl: typeof globalThis.fetch | undefined = globalThis.fetch): Promise<readonly PromptInjectionPresetOption[]> {
  if (typeof fetchImpl !== 'function') throw new Error('fetch-unavailable')
  const response = await fetchImpl(PROMPT_INJECTION_PRESETS_RELATIVE_PATH, {
    method: 'GET',
    headers: { accept: 'application/json' },
    credentials: 'same-origin',
    signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error('preset-request-failed')
  const presets = parsePromptInjectionPresetsBody(await response.json())
  if (presets === undefined) throw new Error('invalid-preset-response')
  return presets
}
