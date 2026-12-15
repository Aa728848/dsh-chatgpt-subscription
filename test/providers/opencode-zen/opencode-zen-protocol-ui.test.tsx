// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { OpenCodeZenSection } from '../../../src/client/providers/opencode-zen/OpenCodeZenSection.tsx'
import { en, zh } from '../../../src/client/providers/opencode-zen/locales.ts'
import { dictionary as ru } from '../../../src/client/locales-ru/opencode-zen.ts'
import type { OpenCodeZenStatusDto } from '../../../src/shared/opencode-zen-contracts.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

function status(protocol: OpenCodeZenStatusDto['protocol'] = 'auto'): OpenCodeZenStatusDto {
  return {
    providerId: 'opencode-zen', enabled: true, authenticated: true, hasCredentials: false, keyless: true,
    storagePath: 'memory://zen', models: [], freeModelCount: 0, contextWindowOverrides: {},
    defaultReasoningEffort: null, protocol, serving: true, conflict: null,
  }
}

let container: HTMLDivElement
let root: Root
let current: OpenCodeZenStatusDto
let settingsBodies: Array<Record<string, unknown>>
let deferSettings: { resolve: ((response: Response) => void) | null } | null
const originalFetch = globalThis.fetch
let fetchMock: ReturnType<typeof vi.fn>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  current = status()
  settingsBodies = []
  deferSettings = null
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (url === '/api/dsh-chatgpt-subscription/proxy') {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    if (url.endsWith('/opencode-zen/api/status')) return Response.json({ ok: true, value: current })
    if (url.endsWith('/opencode-zen/api/settings')) {
      const patch = JSON.parse(String(init?.body ?? '{}')) as { protocol?: OpenCodeZenStatusDto['protocol'] }
      settingsBodies.push(patch)
      if (patch.protocol !== undefined) current = { ...current, protocol: patch.protocol }
      const response = Response.json({ ok: true, value: current })
      if (deferSettings !== null) return await new Promise<Response>(resolve => { deferSettings!.resolve = resolve })
      return response
    }
    return Response.json({ ok: true, value: {} })
  })
  globalThis.fetch = fetchMock as unknown as typeof fetch
})

afterEach(() => {
  act(() => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function flush(): Promise<void> {
  await act(async () => { await Promise.resolve(); await Promise.resolve() })
}

async function renderCard(): Promise<void> {
  await act(async () => { root.render(<OpenCodeZenSection />) })
  await flush()
}

function protocolSelect(): HTMLSelectElement {
  const select = [...container.querySelectorAll('select')].find(candidate =>
    [...candidate.options].map(option => option.value).join(',') === 'auto,chat-completions,responses,messages')
  if (select === undefined) throw new Error('Zen protocol selector is not rendered')
  return select
}

describe('opencode-zen API protocol control', () => {
  it('renders the Zen line selector after the account area and before models with unified option names', async () => {
    await renderCard()
    const select = protocolSelect()
    expect(select.value).toBe('auto')
    expect([...select.options].map(option => option.textContent)).toEqual(['自动', 'Chat Completions', 'Responses', 'Anthropic Messages'])
    expect(select.disabled).toBe(false)
    const protocolSection = select.closest('section.dsha-group')!
    const account = container.querySelector('.dshzen-account')!
    const models = container.querySelector('.dshzen-models')!
    expect(account.compareDocumentPosition(protocolSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(protocolSection.compareDocumentPosition(models) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('saves a selected protocol through the existing settings endpoint and adopts the server state', async () => {
    await renderCard()
    const select = protocolSelect()
    await act(async () => {
      select.value = 'messages'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(settingsBodies).toEqual([{ protocol: 'messages' }])
    expect(fetchMock.mock.calls.some(([url, init]) => String(url).endsWith('/opencode-zen/api/settings') && init?.method === 'POST')).toBe(true)
    expect(protocolSelect().value).toBe('messages')
  })

  it('disables the selector while the protocol write is in flight', async () => {
    deferSettings = { resolve: null }
    await renderCard()
    const select = protocolSelect()
    act(() => {
      select.value = 'responses'
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await flush()
    expect(settingsBodies).toEqual([{ protocol: 'responses' }])
    expect(protocolSelect().disabled).toBe(true)
    act(() => { deferSettings?.resolve?.(Response.json({ ok: true, value: current })) })
    await flush()
    expect(protocolSelect().disabled).toBe(false)
    expect(protocolSelect().value).toBe('responses')
  })

  it('provides matching protocol labels in Chinese, English and Russian', () => {
    for (const locale of [zh, en, ru]) {
      expect(locale.protocolAuto.length).toBeGreaterThan(0)
      expect(locale.protocolChatCompletions).toBe('Chat Completions')
      expect(locale.protocolResponses).toBe('Responses')
      expect(locale.protocolMessages).toBe('Anthropic Messages')
      expect(locale.apiProtocol.length).toBeGreaterThan(0)
      expect(locale.lineProtocol.length).toBeGreaterThan(0)
      expect(locale.apiProtocolHint.length).toBeGreaterThan(0)
    }
    expect(zh.apiProtocol).toBe('API 协议')
    expect(en.protocolAuto).toBe('Automatic')
    expect(ru.protocolAuto).toBe('Автоматически')
  })
})
