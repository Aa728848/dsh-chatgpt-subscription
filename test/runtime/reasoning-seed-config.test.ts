import { describe, expect, it } from 'vitest'
import { Config } from '../../src/index.ts'
import { resolveReasoningSeedSelection } from '../../src/host/runtime/deepseek-v41-flash/reasoning-seed.ts'
import { DEFAULT_REASONING_SEED_TARGETS } from '../../src/shared/reasoning-seed-models.ts'

describe('reasoning seed configuration', () => {
  it('keeps the provider route list absent while defaulting to the CodeArts route', () => {
    const absent = Config({})
    expect(absent.reasoningSeedTargets?.get()).toBeUndefined()
    expect(resolveReasoningSeedSelection(absent)).toEqual({ targets: [...DEFAULT_REASONING_SEED_TARGETS] })

    const empty = Config({ reasoningSeedTargets: [] })
    expect(empty.reasoningSeedTargets?.get()).toEqual([])
    expect(resolveReasoningSeedSelection(empty)).toEqual({ targets: [] })

    const route = { provider: 'qoder', model: 'MiniMax-M4' }
    const selected = Config({ reasoningSeedTargets: [route] })
    expect(selected.reasoningSeedTargets?.get()).toEqual([route])
    expect(resolveReasoningSeedSelection(selected)).toEqual({ targets: [route] })
  })

  it('rejects incomplete provider routes', () => {
    expect(() => Config({ reasoningSeedTargets: [{ provider: '', model: 'MiniMax-M4' }] })).toThrow()
    expect(() => Config({ reasoningSeedTargets: [{ provider: 'qoder', model: '' }] })).toThrow()
  })

  it('keeps pre-existing single-model switches working until the route list is written', () => {
    const legacy = Config({ deepseekV41FlashReasoningSeed: true, minimaxM4ReasoningSeed: true })
    expect(legacy.reasoningSeedTargets?.get()).toBeUndefined()
    expect(resolveReasoningSeedSelection(legacy)).toEqual({ models: ['deepseek-v41-flash', 'minimax-m4'] })

    const migrated = Config({
      reasoningSeedTargets: [{ provider: 'qoder', model: 'MiniMax-M4' }],
      deepseekV41FlashReasoningSeed: true,
      minimaxM4ReasoningSeed: true,
    })
    expect(resolveReasoningSeedSelection(migrated)).toEqual({ targets: [{ provider: 'qoder', model: 'MiniMax-M4' }] })
  })
})
