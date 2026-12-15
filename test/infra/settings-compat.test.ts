import { describe, expect, it } from 'vitest'
import { createRegisteredPreferenceStore } from '../../src/host/common/settings-compat.ts'

type Settings = { count: number }

function storeWith(fallbackWrite: () => Promise<Settings>) {
  let current: Settings = { count: 0 }
  return createRegisteredPreferenceStore<Settings, Partial<Settings>>({
    settings: {
      register: () => ({
        get: () => current,
        update: async (patch: object) => {
          current = { ...current, ...(patch as Partial<Settings>) }
        },
        watch: () => () => undefined,
      }),
    },
    namespace: 'settings-compat-test',
    schema: {},
    fallbackStore: {
      read: async () => ({ count: 0 }),
      updateSettings: fallbackWrite,
    },
    initialFallback: () => ({ count: 0 }),
    readStatus: (raw) => raw as Settings,
    merge: (value, patch) => ({ ...value, ...patch }),
  })
}

describe('createRegisteredPreferenceStore', () => {
  it('waits for the fallback write to settle before update resolves', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let written = false
    const store = storeWith(async () => { await gate; written = true; return { count: 1 } })

    let settled = false
    const pending = store.update({ count: 1 }).then(() => { settled = true })
    await new Promise((resolve) => setImmediate(resolve))
    expect(settled).toBe(false)

    release()
    await pending
    expect(written).toBe(true)
    expect(store.status()).toEqual({ count: 1 })
  })

  it('keeps the update successful when the fallback write fails', async () => {
    const store = storeWith(async () => { throw new Error('disk full') })
    await expect(store.update({ count: 1 })).resolves.toEqual({ count: 1 })
  })
})
