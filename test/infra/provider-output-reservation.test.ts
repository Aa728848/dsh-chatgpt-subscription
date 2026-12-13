import { afterEach, describe, expect, it, vi } from 'vitest'
import { outputReservation } from '../../src/host/common/output-reservation.ts'
import { openAiGptReservedOutputTokens } from '../../src/host/common/openai-gpt-defaults.ts'
import { CommandCodeAdapter } from '../../src/host/providers/command-code/adapter.ts'
import { FALLBACK_MODELS as COMMAND, declaredMaxOutputTokens as commandCap } from '../../src/host/providers/command-code/types.ts'
import { COMMAND_CODE_MODELS } from '../../src/host/providers/command-code/model-catalog.ts'
import { ClaudeAdapter } from '../../src/host/providers/claude/adapter.ts'
import { CLAUDE_MODELS } from '../../src/host/providers/claude/model-catalog.ts'
import { GlmCodingPlanAdapter } from '../../src/host/providers/glm-coding-plan/adapter.ts'
import { GLM_MODEL_CATALOG as GLM } from '../../src/host/providers/glm-coding-plan/model-catalog.ts'
import { OllamaAdapter } from '../../src/host/providers/ollama/adapter.ts'
import { resolveCodexModel } from '../../src/host/providers/codex-chatgpt/model-catalog.ts'
import { CODEX_MODEL_CATALOG, codexModelMaxTokens } from '../../src/shared/model-catalog.ts'

afterEach(() => vi.restoreAllMocks())

/**
 * One provider row. `cap` is the provider's declared output cap; `undefined`
 * means it declares none, so the host reserves and publishes no default.
 */
interface ProviderRow {
  provider: string
  model: string
  window: number
  cap: number | undefined
}

function valid(window: number, cap: number) {
  const budget = window - cap
  return Math.floor(Math.min(window * 0.8, budget - 65_536)) > Math.floor(budget * 0.16)
    && budget > 65_536
}

/**
 * A declared cap is reserved only while it fits DSH's compaction headroom;
 * GPT routes additionally get the Codex-scale planning budget even when the
 * provider declares no cap. A non-GPT provider that declares none reserves nothing.
 */
function reserved(row: ProviderRow): number | undefined {
  const cap = openAiGptReservedOutputTokens(row.model, row.cap)
  if (cap === undefined) return undefined
  return outputReservation(row.window, cap).defaultMaxTokens
}

const rows: ProviderRow[] = [
  ...COMMAND.map(m => ({ provider: 'command', model: m.id, window: m.contextWindow, cap: commandCap(m.id) })),
  ...CLAUDE_MODELS.map(m => ({ provider: 'claude', model: m.id, window: m.contextWindow, cap: m.maxTokens })),
  ...GLM.map(m => ({ provider: 'glm', model: m.id, window: m.defaultContextWindow, cap: m.defaultMaxTokens })),
  ...CODEX_MODEL_CATALOG.map(m => ({ provider: 'codex', model: m.id, window: m.contextWindow, cap: codexModelMaxTokens(m.id) })),
  ...[80_000, 128_000, 262_144].map(window => ({ provider: 'ollama', model: 'live-model', window, cap: 8192 })),
]

async function resolve(row: ProviderRow, window = row.window) {
  const settings = { enabled: true, enabledModelIds: [row.model], catalogModels: [],
    contextWindowOverrides: { [row.model]: window }, defaultReasoningEffort: null }
  if (row.provider === 'codex') return resolveCodexModel(row.model, { status: () => settings } as never)
  const adapter = row.provider === 'command' ? new CommandCodeAdapter()
    : row.provider === 'claude' ? new ClaudeAdapter()
      : row.provider === 'glm' ? new GlmCodingPlanAdapter() : new OllamaAdapter()
  // Isolate metadata resolution from disk, credentials and network while exercising
  // resolveModel/prepareCall through every provider boundary.
  const seam = adapter as any
  if (row.provider !== 'ollama') vi.spyOn(seam, 'settings').mockResolvedValue(settings)
  if (row.provider === 'command') vi.spyOn(seam, 'catalog').mockResolvedValue(COMMAND)
  if (row.provider === 'claude') vi.spyOn(seam, 'primaryAccount').mockResolvedValue(null)
  if (row.provider === 'glm') vi.spyOn(seam, 'credentialFor').mockResolvedValue(null)
  if (row.provider === 'ollama') vi.spyOn(seam, 'catalog').mockResolvedValue([{ id: row.model, contextWindow: window }])
  return (await adapter.prepareCall(row.provider, row.model)).model
}

describe('all provider fixed output reservations', () => {
  it.each(rows)('$provider/$model keeps safe defaults and omits unsafe reservations', async row => {
    const info = await resolve(row)
    expect(info.context?.contextWindow).toBe(row.window)
    expect(info.defaultMaxTokens).toBe(reserved(row))
    if (valid(row.window, 0)) expect(valid(row.window, info.defaultMaxTokens ?? 0)).toBe(true)
  })

  it.each(['command', 'claude', 'glm', 'codex', 'ollama'])(
    '%s handles a smaller effective window without inventing capacity', async provider => {
      const row = rows.find(r => r.provider === provider)!
      const window = 80_000
      const info = await resolve(row, window)
      expect(info.context?.contextWindow).toBe(window)
      expect(info).not.toHaveProperty('defaultMaxTokens')
      expect(valid(window, 0)).toBe(true)
    })

  it('checks retention as well as positive pressure, including the exact boundary', () => {
    expect(outputReservation(200_000, 128_000)).toEqual({})
    expect(outputReservation(262_144, 184_124)).toEqual({ defaultMaxTokens: 184_124 })
    expect(outputReservation(262_144, 184_125)).toEqual({})
    expect(outputReservation(384_000, 128_000)).toEqual({ defaultMaxTokens: 128_000 })
  })

  it('does not pretend omission can repair a window smaller than DSH headroom', () => {
    expect(outputReservation(65_536, 8192)).toEqual({})
    expect(valid(65_536, 0)).toBe(false)
  })
})

describe('command line output reservations', () => {
  // The official registry alone declares caps, so every entry is checked here,
  // including hidden ones, and a catalog refresh cannot silently change the contract.
  const commandRows: ProviderRow[] = COMMAND_CODE_MODELS.flatMap(model =>
    model.contextWindow === null
      ? []
      : [{ provider: 'command', model: model.id, window: model.contextWindow, cap: commandCap(model.id) }],
  )

  it.each(commandRows)('$model reserves only the officially declared cap', async row => {
    const info = await resolve(row)
    expect(info.context?.contextWindow).toBe(row.window)
    // GPT routes get the Codex-scale planning reservation even without a declared
    // cap; every other undeclared cap still publishes no default.
    const cap = openAiGptReservedOutputTokens(row.model, row.cap)
    const expected = cap === undefined ? undefined : outputReservation(row.window, cap).defaultMaxTokens
    expect(info.defaultMaxTokens).toBe(expected)
    if (expected === undefined) expect(info).not.toHaveProperty('defaultMaxTokens')
  })
})
