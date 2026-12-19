import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushCatalogSnapshots } from '../../../src/host/common/catalog-snapshot.ts'
import {
  DEFAULT_VISIBLE_MODEL_IDS,
  VERCEL_TOKEN_PASS_MODEL_CATALOG,
  VercelTokenPassCatalogManager,
  parsePersistedVercelTokenPassModelEntries,
  parseVercelTokenPassModelList,
  persistedVercelTokenPassModelEntries,
  resolveVercelTokenPassModel,
  vercelTokenPassModelOptions,
} from '../../../src/host/providers/vercel-token-pass/model-catalog.ts'
import { defaultVercelTokenPassSettings } from '../../../src/host/providers/vercel-token-pass/token-store.ts'

let home = ''
async function cleanupHome(directory: string): Promise<void> {
  const storages = path.join(directory, 'storages')
  for (const name of await fs.readdir(storages).catch(() => [] as string[])) {
    await fs.unlink(path.join(storages, name)).catch(() => undefined)
  }
  await fs.rmdir(storages).catch(() => undefined)
  for (const name of await fs.readdir(directory).catch(() => [] as string[])) {
    const target = path.join(directory, name)
    const stat = await fs.lstat(target).catch(() => undefined)
    if (stat?.isFile() || stat?.isSymbolicLink()) await fs.unlink(target).catch(() => undefined)
  }
  await fs.rmdir(directory).catch(() => undefined)
}

beforeEach(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'vercel-token-pass-catalog-'))
  vi.stubEnv('DSH_HOME', home)
})
afterEach(async () => {
  await flushCatalogSnapshots()
  vi.unstubAllEnvs()
  await cleanupHome(home)
})

describe('Vercel Token Pass featured catalog parsing', () => {
  it('accepts exact featured ids, merges live capabilities and rejects every other id', () => {
    const parsed = parseVercelTokenPassModelList({
      object: 'list',
      data: [
        {
          id: 'deepseek/deepseek-v4.1-flash-1017', name: 'Live Flash', context_window: 222_222, max_tokens: 4_096,
          reasoning_options: [{ type: 'effort', values: ['max', 'bogus', 'low', 'max'] }],
          modalities: { input: ['text', 'image'] }, tags: ['tool-use', 'explicit-caching'], description: 'live description',
        },
        { id: ' moonshotai/kimi-k3 ' },
        { id: 'zai/glm-5.3' },
        { id: 'zai/glm-5.3' },
        { id: 'openai/gpt-pay-as-you-go' },
        { id: 'deepseek/deepseek-v4.1-flash-1017-experimental' },
        { id: '' },
      ],
    })
    expect(parsed?.map(entry => entry.id)).toEqual([
      'deepseek/deepseek-v4.1-flash-1017', 'moonshotai/kimi-k3', 'zai/glm-5.3',
    ])
    expect(parsed?.[0]).toMatchObject({
      id: 'deepseek/deepseek-v4.1-flash-1017', name: 'Live Flash', contextWindow: 222_222, maxOutputTokens: 4_096,
      reasoningEfforts: ['max', 'low'], thinkingDisableable: false, supportsImages: true, supportsTools: true,
      supportsExplicitCache: true, automaticRouting: false, cacheTtlMs: 60 * 60_000,
      described: true, description: 'live description',
    })
    expect(parsed?.[1]).toMatchObject({
      name: 'Kimi K3', reasoningEfforts: ['low', 'high', 'max'], thinkingDisableable: false,
      supportsImages: true, supportsTools: true, described: true, description: null,
    })
    expect(parseVercelTokenPassModelList({ data: [{ id: 'openai/gpt-pay-as-you-go' }] })).toEqual([])
    expect(parseVercelTokenPassModelList({ data: 'nope' })).toBeUndefined()
    expect(parseVercelTokenPassModelList(null)).toBeUndefined()
  })

  it('resolves bundled ids exactly and keeps unknown point variants on the conservative fallback', () => {
    expect(resolveVercelTokenPassModel(VERCEL_TOKEN_PASS_MODEL_CATALOG, ' deepseek/deepseek-v4.1-flash-1017 '))
      .toMatchObject({ id: 'deepseek/deepseek-v4.1-flash-1017', contextWindow: 1_048_576, maxOutputTokens: 262_144 })
    const unknown = resolveVercelTokenPassModel(VERCEL_TOKEN_PASS_MODEL_CATALOG, 'deepseek/deepseek-v4.1-flash-1017-experimental')
    expect(unknown).toMatchObject({
      id: 'deepseek/deepseek-v4.1-flash-1017-experimental', contextWindow: 128_000, maxOutputTokens: 8_192,
      reasoningEfforts: [], supportsImages: false, supportsTools: false, described: false,
    })
    expect(unknown.description).toContain('Not a documented Token Pass featured model')
    expect(DEFAULT_VISIBLE_MODEL_IDS).toEqual(VERCEL_TOKEN_PASS_MODEL_CATALOG.map(entry => entry.id))
  })
})

describe('Vercel Token Pass catalog snapshot codec', () => {
  it('round-trips parsed live entries through the production writer and reader', () => {
    const live = parseVercelTokenPassModelList({
      data: [{
        id: 'deepseek/deepseek-v4.1-flash-1017', name: 'Snapshot Flash', context_window: 200_000, max_tokens: 2_048,
        reasoning_options: [{ type: 'effort', values: ['none', 'high'] }],
        modalities: { input: ['text', 'image'] }, tags: ['tool-use'], description: 'snapshot description',
      }],
    })!
    const written = persistedVercelTokenPassModelEntries(live)
    const read = parsePersistedVercelTokenPassModelEntries(JSON.parse(JSON.stringify(written)) as unknown)
    expect(read).toEqual(live)
    expect(parsePersistedVercelTokenPassModelEntries({})).toBeUndefined()
    expect(parsePersistedVercelTokenPassModelEntries([])).toBeUndefined()
    expect(parsePersistedVercelTokenPassModelEntries([{ id: 'openai/not-featured' }])).toBeUndefined()
  })

  it('rehydrates a snapshot written by the production manager into a fresh manager', async () => {
    const fetchFn = vi.fn(async () => Response.json({
      data: [{ id: 'moonshotai/kimi-k3' }, { id: 'zai/glm-5.3' }],
    })) as unknown as typeof fetch
    const writer = new VercelTokenPassCatalogManager()
    await writer.refresh(fetchFn)
    await flushCatalogSnapshots()
    expect(writer.snapshot()).toMatchObject({ source: 'live', fetchedAt: expect.any(Number) })
    const restored = new VercelTokenPassCatalogManager()
    await restored.restore()
    expect(restored.snapshot()).toMatchObject({ source: 'snapshot', fetchedAt: expect.any(Number) })
    expect(restored.snapshot().entries.map(entry => entry.id)).toEqual(['moonshotai/kimi-k3', 'zai/glm-5.3'])
  })
})

describe('Vercel Token Pass selection vocabulary', () => {
  it('keeps an unset cold-start catalog all-on and treats an explicit empty selection as all-off', () => {
    const defaults = defaultVercelTokenPassSettings()
    expect(defaults.enabledModelIds).toBeNull()
    const allOn = vercelTokenPassModelOptions(VERCEL_TOKEN_PASS_MODEL_CATALOG, defaults)
    expect(allOn).toHaveLength(VERCEL_TOKEN_PASS_MODEL_CATALOG.length)
    expect(allOn.every(model => model.enabled)).toBe(true)
    const allOff = vercelTokenPassModelOptions(VERCEL_TOKEN_PASS_MODEL_CATALOG, { ...defaults, enabledModelIds: [] })
    expect(allOff.every(model => !model.enabled)).toBe(true)
    const one = vercelTokenPassModelOptions(VERCEL_TOKEN_PASS_MODEL_CATALOG, {
      ...defaults, enabledModelIds: ['deepseek/deepseek-v4.1-flash-1017'], contextWindowOverrides: { 'deepseek/deepseek-v4.1-flash-1017': 512_000 },
    })
    expect(one.filter(model => model.enabled).map(model => model.id)).toEqual(['deepseek/deepseek-v4.1-flash-1017'])
    expect(one.find(model => model.id === 'deepseek/deepseek-v4.1-flash-1017')).toMatchObject({
      contextWindow: 512_000, defaultContextWindow: 1_048_576, supportsImages: true, supportsTools: true, thinkingDisableable: true,
    })
  })
})
