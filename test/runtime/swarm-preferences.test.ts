import z from '@deepseek-ai/schemastery'
import { describe, expect, it } from 'vitest'
import { registerPreferenceStore } from '../../src/host/providers/codex-chatgpt/preferences.ts'
import type { SubscriptionPreferencesDto } from '../../src/shared/contracts.ts'
import { defaultOrchestration } from '../../src/shared/orchestration.ts'

type Settings = Omit<SubscriptionPreferencesDto, 'writable'>
function store(initial: unknown = {}) {
  return registerPreferenceStore({ register(_ns: unknown, schema: z<Settings>) {
    let value = schema(initial as never)
    return { get: () => value, update: async (patch: object) => { value = schema({ ...value, ...patch } as never) }, watch: () => () => undefined }
  } })
}

describe('swarm preferences', () => {
  it('round trips an explicit role pool and rejects invalid candidate budgets', async () => {
    const s = store()
    const orchestration = defaultOrchestration()
    orchestration.candidates.builder = [{ provider: 'kimi-code', model: 'k3.2-flash' }]
    await s.update({ orchestration })
    expect(s.status().orchestration).toEqual(orchestration)
    await expect(s.update({ orchestration: { ...orchestration, candidateLimit: 9 as 2 } })).rejects.toThrow(/orchestration/)
    expect(s.status().orchestration).toEqual(orchestration)
  })

  it('ships independent defaults and persists only explicit honeycomb limits', async () => {
    const s = store()
    expect(s.status().swarmMaxActiveMembers).toBe(6)
    expect(s.status().swarmMaxDepth).toBe(2)
    const updated = await s.update({ swarmMaxActiveMembers: 13, swarmMaxDepth: 4 })
    expect(updated).toMatchObject({ swarmMaxActiveMembers: 13, swarmMaxDepth: 4 })
    expect(store({ swarmMaxActiveMembers: 13, swarmMaxDepth: 4 }).status()).toMatchObject({ swarmMaxActiveMembers: 13, swarmMaxDepth: 4 })
  })

  it('rejects out-of-range, fractional, and unsafe honeycomb limits', async () => {
    const s = store()
    for (const bad of [0, -1, 33, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e20]) {
      await expect(s.update({ swarmMaxActiveMembers: bad })).rejects.toThrow(/swarmMaxActiveMembers/)
    }
    for (const bad of [0, -1, 5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(s.update({ swarmMaxDepth: bad })).rejects.toThrow(/swarmMaxDepth/)
    }
    expect(s.status()).toMatchObject({ swarmMaxActiveMembers: 6, swarmMaxDepth: 2 })
  })
})
