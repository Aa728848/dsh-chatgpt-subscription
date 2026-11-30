// @vitest-environment jsdom
import { act } from 'react'
import { createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GrokSection } from '../../src/client/providers/grok/GrokSection.tsx'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const status = {
  providerId: 'grok', enabled: true, authenticated: false, hasCredentials: false,
  authMode: null, accountLabel: null, expiresAt: null, storagePath: 'DPAPI: Grok',
  accounts: [], activeAccountId: undefined, rotationStrategy: 'sequential', hasWebCookie: false,
  login: { state: 'idle', verificationUri: null, userCode: null, expiresAt: null, error: null },
  models: [], contextWindowOverrides: {}, defaultReasoningEffort: null,
  catalog: { source: 'bundled', fetchedAt: null, count: 2 }, quotaSupported: false,
  serving: true, conflict: null,
}

describe('GrokSection', () => {
  let container: HTMLDivElement
  let root: Root
  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })
  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })
  it('survives the loading-to-loaded render without changing hook order', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: status }), { status: 200, headers: { 'content-type': 'application/json' } })))
    await act(async () => { root.render(createElement(GrokSection)) })
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.textContent).toContain('Grok')
    expect(container.textContent).toContain('账号管理')
  })
})
