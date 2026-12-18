import { afterEach, describe, expect, it } from 'vitest'
import { clearCachedCatalog } from '../../../src/host/providers/kimi-code/client.ts'
import { servesKimiVideoTool } from '../../../src/host/providers/kimi-code/video-tool.ts'
import type { KimiCodeCatalogModel } from '../../../src/host/providers/kimi-code/token-store.ts'

afterEach(() => { clearCachedCatalog() })

describe('Kimi video tool model scope', () => {
  it('offers the tool to a live video model outside the shipped table', () => {
    const catalog: KimiCodeCatalogModel[] = [
      { id: 'k3.2-video-preview', name: 'K3.2 Video Preview', contextWindow: 262_144, inputModalities: ['text', 'image', 'video'] },
    ]
    expect(servesKimiVideoTool({ provider: 'kimi-code', model: 'k3.2-video-preview' }, catalog)).toBe(true)
    expect(servesKimiVideoTool({ provider: 'codex-chatgpt', model: 'k3.2-video-preview' }, catalog)).toBe(false)
  })

  it('honors the live declaration over the shipped capability for the same id', () => {
    const catalog: KimiCodeCatalogModel[] = [{ id: 'k3', name: 'K3', contextWindow: 262_144, inputModalities: ['text', 'image'] }]
    expect(servesKimiVideoTool({ provider: 'kimi-code', model: 'k3' }, catalog)).toBe(false)
  })

  it('falls back to the shipped table when no live catalog is cached', () => {
    clearCachedCatalog()
    expect(servesKimiVideoTool({ provider: 'kimi-code', model: 'k3' })).toBe(true)
    expect(servesKimiVideoTool({ provider: 'kimi-code', model: 'k3-256k' })).toBe(false)
    expect(servesKimiVideoTool({ provider: 'kimi-code', model: 'unknown-model' })).toBe(false)
  })
})
