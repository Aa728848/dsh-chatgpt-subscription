/** Prompt-injection contracts shared by the host, browser, and compatibility shim. */

export const PROMPT_INJECTION_PRESETS_RELATIVE_PATH = 'api/dsh-chatgpt-subscription/prompt-injection/presets'
export const PROMPT_INJECTION_PRESETS_PATH = '/' + PROMPT_INJECTION_PRESETS_RELATIVE_PATH

export interface PromptInjectionPresetOption {
  readonly id: string
  readonly name?: string
  readonly description?: string
}

/** Split the persisted comma/newline-separated exclusion field into trimmed non-empty IDs. */
export function parsePromptInjectionIdList(raw: string | undefined): string[] {
  if (typeof raw !== 'string') return []
  return raw.split(/[,，\n\r]+/).map((entry) => entry.trim()).filter((entry) => entry !== '')
}

export function togglePromptInjectionPresetExcluded(raw: string | undefined, id: string, excluded: boolean): string {
  const key = id.trim().toLowerCase()
  const current = parsePromptInjectionIdList(raw).filter((entry) => entry.toLowerCase() !== key)
  if (excluded && key !== '') current.push(id.trim())
  return current.join(', ')
}

function trimmedString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.trim()
  return text === '' ? undefined : text
}

/** Keep only the preset metadata the picker renders, rejecting malformed wire payloads. */
export function parsePromptInjectionPresetsBody(body: unknown): readonly PromptInjectionPresetOption[] | undefined {
  if (typeof body !== 'object' || body === null) return undefined
  const record = body as { ok?: unknown; presets?: unknown }
  if (record.ok !== true || !Array.isArray(record.presets)) return undefined
  const seen = new Set<string>()
  const presets: PromptInjectionPresetOption[] = []
  for (const entry of record.presets) {
    if (typeof entry !== 'object' || entry === null) continue
    const row = entry as { id?: unknown; name?: unknown; description?: unknown }
    const id = trimmedString(row.id)
    if (id === undefined || seen.has(id.toLowerCase())) continue
    seen.add(id.toLowerCase())
    const name = trimmedString(row.name)
    const description = trimmedString(row.description)
    presets.push({ id, ...(name === undefined ? {} : { name }), ...(description === undefined ? {} : { description }) })
  }
  return presets
}
