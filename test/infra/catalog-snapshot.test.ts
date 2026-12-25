/**
 * Persisted snapshots keep a cold first resolution off the network and serve an
 * expired listing while it refreshes. A corrupt or missing snapshot never fails
 * the caller, and snapshots are scoped per region.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const { catalogSnapshotName, catalogSnapshotPath, catalogTotal, readCatalogSnapshot, writeCatalogSnapshot, pruneCatalogSnapshotTemps, rehydrateCatalogCache, flushCatalogSnapshots } = await import(
  '../../src/host/common/catalog-snapshot.ts'
)
const commandCode = await import('../../src/host/providers/command-code/client.ts')
const kimi = await import('../../src/host/providers/kimi-code/client.ts')
const { FileCredentialStore } = await import('../../src/host/providers/kimi-code/token-store.ts')

const home = () => process.env.DSH_HOME ?? path.join(os.tmpdir(), 'dsh-catalog-snapshot-fallback')
const storages = () => path.join(home(), 'storages')

function snapshotOf(name: string): string {
  return catalogSnapshotPath(name)
}

async function writeRaw(name: string, content: unknown): Promise<void> {
  const filePath = snapshotOf(name)
  await fs.mkdir(path.dirname(filePath), { recursive: true })
  await fs.writeFile(filePath, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
}

/** Snapshot presence probe: the models count, or undefined when unusable. */
function countModels(value: unknown): number[] | undefined {
  return Array.isArray(value) && value.length > 0 ? (value as number[]) : undefined
}

describe('catalog size for the hub overview', () => {
  it('reports a synced catalog as its size', () => {
    expect(catalogTotal(1)).toBe(1)
    expect(catalogTotal(12)).toBe(12)
  })

  it('reports a catalog nobody has synced as unknown, not as zero', () => {
    // A null count hides the number; zero would falsely claim the line offers no models.
    expect(catalogTotal(0)).toBeNull()
  })
})

beforeEach(async () => {
  await fs.mkdir(storages(), { recursive: true })
})

afterEach(async () => {
  commandCode.clearCachedCatalog()
  kimi.clearCachedCatalog()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  // Catalog writes are fire-and-forget; flush them before cleanup so a late write
  // cannot recreate the file in the next test.
  await flushCatalogSnapshots()
  await fs.rm(storages(), { recursive: true, force: true })
})

describe('catalog snapshot storage', () => {
  it('round-trips one snapshot', async () => {
    await writeCatalogSnapshot('test-a', [{ id: 'm1' }], 1_000)
    const read = await readCatalogSnapshot('test-a', (value) => value as Array<{ id: string }>)
    expect(read).toEqual({ fetchedAt: 1_000, models: [{ id: 'm1' }] })
  })

  it('returns undefined for a missing, corrupt, or malformed file', async () => {
    expect(await readCatalogSnapshot('test-b', () => [])).toBeUndefined()
    await writeRaw('test-b', 'not json')
    expect(await readCatalogSnapshot('test-b', () => [])).toBeUndefined()
    await writeRaw('test-b', { fetchedAt: 'nope', models: [] })
    expect(await readCatalogSnapshot('test-b', () => [])).toBeUndefined()
    await writeRaw('test-b', { fetchedAt: 1, models: [] })
    expect(await readCatalogSnapshot('test-b', () => [])).toBeUndefined()
  })
})

describe('catalog snapshot temporary writes', () => {
  it('leaves no temporary file when replacing the snapshot fails', async () => {
    const name = 'test-failed-replace'
    await fs.mkdir(catalogSnapshotPath(name), { recursive: true })

    await writeCatalogSnapshot(name, [{ id: 'm1' }], 1_000)

    const leftovers = (await fs.readdir(storages())).filter((entry) => entry.startsWith(`${name}-catalog.json.tmp.`))
    expect(leftovers).toEqual([])
  })

  it('keeps concurrent writes isolated even when their clocks match', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_795_413_651_821)
    const writes = Array.from({ length: 12 }, (_, index) =>
      writeCatalogSnapshot('test-concurrent-write', [{ id: `m${index}` }], 1_000 + index),
    )

    await Promise.all(writes)

    const leftovers = (await fs.readdir(storages())).filter((entry) => entry.startsWith('test-concurrent-write-catalog.json.tmp.'))
    expect(leftovers).toEqual([])
    const snapshot = await readCatalogSnapshot('test-concurrent-write', countModels)
    expect(snapshot?.models).toHaveLength(1)
    expect(snapshot?.fetchedAt).toBeGreaterThanOrEqual(1_000)
    expect(snapshot?.fetchedAt).toBeLessThan(1_012)
  })

  it('sweeps only stale snapshot temps belonging to the target file', async () => {
    const filePath = catalogSnapshotPath('test-sweep')
    const legacy = `${filePath}.tmp.1795413651821`
    const crashed = `${filePath}.tmp.123e4567-e89b-12d3-a456-426614174000`
    const otherSnapshot = `${catalogSnapshotPath('test-sweep-other')}.tmp.1795413651821`
    await fs.writeFile(legacy, '{}', 'utf8')
    await fs.writeFile(crashed, '{}', 'utf8')
    await fs.writeFile(otherSnapshot, '{}', 'utf8')
    const old = new Date(Date.now() - 11 * 60 * 1000)
    await fs.utimes(legacy, old, old)
    await fs.utimes(otherSnapshot, old, old)

    await expect(pruneCatalogSnapshotTemps(filePath)).resolves.toBe(1)

    await expect(fs.stat(legacy)).rejects.toThrow()
    await expect(fs.stat(crashed)).resolves.toBeDefined()
    await expect(fs.stat(otherSnapshot)).resolves.toBeDefined()
  })

  it('removes an old target-specific orphan on the next snapshot write', async () => {
    const name = 'test-sweep-on-write'
    const orphan = `${catalogSnapshotPath(name)}.tmp.1795413651821`
    await fs.writeFile(orphan, '{}', 'utf8')
    const old = new Date(Date.now() - 11 * 60 * 1000)
    await fs.utimes(orphan, old, old)

    await writeCatalogSnapshot(name, [{ id: 'm1' }], 2_000)

    await expect(fs.stat(orphan)).rejects.toThrow()
    await expect(readCatalogSnapshot(name, countModels)).resolves.toEqual({ fetchedAt: 2_000, models: [{ id: 'm1' }] })
  })
})

describe('command-code persisted catalog', () => {
  const models = [
    { id: 'cc-1', name: 'CC 1', contextWindow: 128_000 },
    { id: 'cc-2', name: 'CC 2', contextWindow: 200_000 },
  ]

  it('persists a fetched listing and serves it to the next process', async () => {
    const fetchFn = vi.fn(async () => new Response(
      JSON.stringify({ data: models.map((m) => ({ id: m.id, context_length: m.contextWindow })) }),
      { status: 200 },
    ))

    const first = await commandCode.loadProviderModels({ fetchFn })
    expect(first.map((m) => m.id)).toEqual(['cc-1', 'cc-2'])
    expect(fetchFn).toHaveBeenCalledTimes(1)
    await vi.waitFor(async () => {
      expect((await readCatalogSnapshot(catalogSnapshotName('command-code', 'prod'), countModels))?.fetchedAt).toBeGreaterThan(0)
    })

    commandCode.clearCachedCatalog()
    const fetchFn2 = vi.fn(async () => new Response('{}', { status: 500 }))
    const second = await commandCode.loadProviderModels({ fetchFn: fetchFn2 })
    expect(second.map((m) => m.id)).toEqual(['cc-1', 'cc-2'])
    expect(fetchFn2).toHaveBeenCalledTimes(1)
  })

  it('falls back to an empty listing without any snapshot', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }))
    const result = await commandCode.loadProviderModels({ fetchFn })
    expect(result).toEqual([])
    expect(fetchFn).toHaveBeenCalledTimes(1)
  })
})

describe('kimi-code persisted catalog', () => {
  const listing = {
    data: [
      { id: 'k3', context_length: 262_144 },
      { id: 'kimi-for-coding', context_length: 1_048_576 },
    ],
  }

  it('persists a fetched listing and serves it to the next process', async () => {
    const store = new FileCredentialStore(path.join(os.tmpdir(), `kc-snap-${Date.now()}.json`))
    vi.spyOn(store, 'read').mockResolvedValue({
      accessToken: 'at-1',
      refreshToken: 'rt-1',
      expiresAt: Date.now() + 24 * 60 * 60 * 1000,
      expiresIn: 86_400,
      region: 'global',
      oauthHost: 'https://auth.kimi.com',
      baseUrl: 'https://api.kimi.com/coding',
    })
    vi.spyOn(store, 'write').mockResolvedValue(undefined)
    const fetchFn = vi.fn(async () => new Response(JSON.stringify(listing), { status: 200 }))

    const first = await kimi.loadProviderModels({ fetchFn, region: 'global', store })
    expect(first.map((m) => m.id)).toEqual(['k3', 'kimi-for-coding'])
    await vi.waitFor(async () => {
      expect((await readCatalogSnapshot(catalogSnapshotName('kimi-code', 'global'), countModels))?.fetchedAt).toBeGreaterThan(0)
    })

    kimi.clearCachedCatalog()
    const fetchFn2 = vi.fn(async () => new Response('{}', { status: 500 }))
    const second = await kimi.loadProviderModels({ fetchFn: fetchFn2, region: 'global' })
    expect(second.map((m) => m.id)).toEqual(['k3', 'kimi-for-coding'])
  })

  it('returns nothing when no snapshot exists and no store is available', async () => {
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }))
    expect(await kimi.loadProviderModels({ fetchFn, region: 'global' })).toEqual([])
  })

  it('never serves one region a snapshot fetched for another', async () => {
    // A mainland-cn snapshot must not answer a global caller: regions are distinct
    // services, and serving it would skip the credential read naming the account.
    await writeRaw(catalogSnapshotName('kimi-code', 'mainland-cn'), {
      fetchedAt: Date.now(),
      models: [{ id: 'cn-only', contextWindow: 262_144 }],
    })
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }))
    expect(await kimi.loadProviderModels({ fetchFn, region: 'global' })).toEqual([])
    kimi.clearCachedCatalog()
    const sameRegion = await kimi.loadProviderModels({ fetchFn, region: 'mainland-cn' })
    expect(sameRegion.map((m) => m.id)).toEqual(['cn-only'])
  })

  it('serves a snapshot written before a newer catalog column existed', async () => {
    // Snapshots may lack optional columns; entries with an id and a positive context
    // window still rehydrate, with missing values left undefined.
    await writeRaw(catalogSnapshotName('kimi-code', 'global'), {
      fetchedAt: Date.now(),
      models: [{ id: 'kimi-legacy', name: 'Legacy', contextWindow: 100_000 }],
    })
    const fetchFn = vi.fn(async () => new Response('{}', { status: 500 }))
    const models = await kimi.loadProviderModels({ fetchFn, region: 'global' })
    const legacy = models.find((model) => model.id === 'kimi-legacy')!
    expect(legacy).toBeDefined()
    expect(legacy.contextWindow).toBe(100_000)
    expect(legacy.minimumPlan).toBeUndefined()
    expect(legacy.supportsVideo).toBeUndefined()
  })
})

describe('catalogSnapshotName', () => {
  it('keeps each scope in its own file under storages', () => {
    expect(catalogSnapshotName('kimi-code', 'global')).not.toBe(catalogSnapshotName('kimi-code', 'mainland-cn'))
    expect(catalogSnapshotName('command-code', 'prod')).not.toBe(catalogSnapshotName('command-code', 'staging'))
  })

  it('folds a scope that could not be a file name into one that is', () => {
    // Scope names are sanitized so no snapshot path can leave `storages`.
    expect(catalogSnapshotName('kimi-code', '../evil')).toBe('kimi-code-evil')
    expect(catalogSnapshotName('kimi-code', 'a/b')).toBe('kimi-code-a_b')
    const path1 = catalogSnapshotPath(catalogSnapshotName('kimi-code', '../evil'))
    expect(path.basename(path1)).toBe('kimi-code-evil-catalog.json')
  })
})

describe('rehydrateCatalogCache', () => {
  it('accepts only a snapshot fresher than the current cache', async () => {
    await writeCatalogSnapshot('test-d', [{ id: 'm1' }], 2_000)
    let accepted: unknown = null
    const at = await rehydrateCatalogCache(
      'test-d',
      (value) => value as Array<{ id: string }>,
      (fetchedAt, models) => {
        accepted = { fetchedAt, models }
      },
      5_000,
    )
    expect(at).toBe(0)
    expect(accepted).toBeNull()

    const at2 = await rehydrateCatalogCache(
      'test-d',
      (value) => value as Array<{ id: string }>,
      (fetchedAt, models) => {
        accepted = { fetchedAt, models }
      },
      1_000,
    )
    expect(at2).toBe(2_000)
    expect(accepted).toEqual({ fetchedAt: 2_000, models: [{ id: 'm1' }] })
  })
})
