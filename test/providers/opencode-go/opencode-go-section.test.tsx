// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React from 'react'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { OpenCodeGoSection } from '../../../src/client/providers/opencode-go/OpenCodeGoSection.tsx'
import { en, zh } from '../../../src/client/providers/opencode-go/locales.ts'
import { dictionary as ru } from '../../../src/client/locales-ru/opencode-go.ts'
import type { OpenCodeGoSettingsUpdateDto } from '../../../src/shared/opencode-go-contracts.ts'
import { selectOpenCodeGoBadgeFacts } from '../../../src/client/providers/opencode-go/OpenCodeGoComposerQuota.tsx'
import { webStatus } from './helpers.ts'

describe('OpenCodeGoSection', () => {
  let root: Root
  let container: HTMLDivElement
  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: webStatus() }), { status: 200, headers: { 'content-type': 'application/json' } })))
  })
  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  it('renders the shared Kimi account shell and indexed OPENCODE letters', async () => {
    await act(async () => { root.render(<OpenCodeGoSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelectorAll('.dsha-account-card--kimi')).toHaveLength(1)
    const letters = [...container.querySelectorAll('.dshoc-art text')]
    expect(letters.map(node => node.textContent).join('')).toBe('OPENCODE')
    expect(letters.map(node => (node as HTMLElement).style.getPropertyValue('--i'))).toEqual(['0', '1', '2', '3', '4', '5', '6', '7'])
    expect(container.querySelector('.dshoc-apikey')).toBeNull()
    expect(document.body.innerHTML).not.toContain('oc_sk_test')
  })

  it('updates only the active vendor group using the original OpenCode model ids', async () => {
    const status = webStatus()
    const model = status.models[0]!
    status.models = [
      model,
      { ...model, id: 'v4-pro', canonicalId: 'deepseek/deepseek-v4-pro', enabled: false },
      ...Array.from({ length: 8 }, (_, index) => ({
        ...model, id: `qwen-${index}`, canonicalId: `qwen/qwen-${index}`, enabled: index === 0,
      })),
    ]
    status.catalogCount = status.models.length
    const savedSelections: string[][] = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        const { enabledModelIds } = JSON.parse(init.body) as { enabledModelIds?: string[] }
        if (enabledModelIds !== undefined) {
          savedSelections.push(enabledModelIds)
          status.models = status.models.map(item => ({ ...item, enabled: enabledModelIds.includes(item.id) }))
        }
      }
      return new Response(JSON.stringify({ ok: true, value: status }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    await act(async () => { root.render(<OpenCodeGoSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const vendor = container.querySelector<HTMLButtonElement>('[data-vendor="deepseek"]')!
    await act(async () => vendor.click())
    const groupActions = () => container.querySelectorAll<HTMLButtonElement>('.dsh-mcl-pane-head .dsh-mcl-action')
    expect(groupActions()).toHaveLength(2)
    await act(async () => groupActions()[0]!.click())
    await act(async () => groupActions()[1]!.click())
    expect(savedSelections).toEqual([['deepseek-v4.1-flash', 'qwen-0', 'v4-pro'], ['qwen-0']])
  })

  it('opens the password-only API Key form and selects the shortest-window badge', async () => {
    await act(async () => { root.render(<OpenCodeGoSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const login = container.querySelector('button[aria-expanded]') as HTMLButtonElement
    await act(async () => { login.click() })
    const input = container.querySelector('input[type=password]') as HTMLInputElement
    expect(input).not.toBeNull()
    expect(input.value).toBe('')
    expect(selectOpenCodeGoBadgeFacts(webStatus())).toMatchObject({ text: '88%' })
  })

  it('renders line and per-account protocol controls and saves each selection through status updates', async () => {
    const status = webStatus()
    status.protocol = 'responses'
    const primary = status.accounts[0]!
    status.accounts = [primary, { ...primary, id: 'acc_2', alias: '备用账号', isPrimary: false }]
    status.accountProtocols = { acc_2: 'messages' }
    const patches: OpenCodeGoSettingsUpdateDto[] = []
    vi.stubGlobal('fetch', vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body === 'string') {
        const patch = JSON.parse(init.body) as OpenCodeGoSettingsUpdateDto
        patches.push(patch)
        if (patch.protocol !== undefined) status.protocol = patch.protocol
        for (const [accountId, mode] of Object.entries(patch.accountProtocols ?? {})) {
          if (mode === 'inherit') delete status.accountProtocols[accountId]
          else status.accountProtocols[accountId] = mode
        }
      }
      return new Response(JSON.stringify({ ok: true, value: status }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))

    await act(async () => { root.render(<OpenCodeGoSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const headings = [...container.querySelectorAll('h3')].map(node => node.textContent)
    expect(headings.indexOf('API 协议')).toBeGreaterThan(headings.indexOf('OpenCode Go'))
    expect(headings.indexOf('API 协议')).toBeLessThan(headings.indexOf('连接'))
    expect(headings.indexOf('API 协议')).toBeLessThan(headings.indexOf('思考与上下文'))

    const lineSelect = container.querySelector<HTMLSelectElement>('select[aria-label="线路默认协议"]')!
    expect(lineSelect.value).toBe('responses')
    expect([...lineSelect.options].map(option => option.value)).toEqual(['auto', 'chat-completions', 'responses', 'messages', 'generate-content'])
    expect([...lineSelect.options].map(option => option.textContent)).toEqual(['自动（沿用模型路由）', 'Chat Completions', 'Responses', 'Anthropic Messages', 'Gemini 原生'])

    const primarySelect = container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 主账号"]')!
    const backupSelect = container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 备用账号"]')!
    expect(primarySelect.value).toBe('inherit')
    expect([...primarySelect.options].map(option => option.value)).toEqual(['inherit', 'auto', 'chat-completions', 'responses', 'messages', 'generate-content'])
    expect(backupSelect.value).toBe('messages')

    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!
    const choose = async (select: HTMLSelectElement, value: string) => {
      await act(async () => {
        setter.call(select, value)
        select.dispatchEvent(new Event('change', { bubbles: true }))
        await new Promise(resolve => setTimeout(resolve, 0))
      })
    }
    await choose(lineSelect, 'messages')
    expect(patches[0]).toEqual({ protocol: 'messages' })
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="线路默认协议"]')!.value).toBe('messages')

    await choose(primarySelect, 'generate-content')
    expect(patches[1]).toEqual({ accountProtocols: { acc_1: 'generate-content' } })
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 主账号"]')!.value).toBe('generate-content')
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 备用账号"]')!.value).toBe('messages')

    await choose(primarySelect, 'inherit')
    expect(patches[2]).toEqual({ accountProtocols: { acc_1: 'inherit' } })
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 主账号"]')!.value).toBe('inherit')
  })

  it('keeps protocol labels complete in Chinese, English, and Russian', () => {
    const dictionaries = [zh, en, ru] as const
    const keys = ['apiProtocol', 'lineProtocol', 'accountProtocol', 'apiProtocolHint', 'protocolAuto', 'protocolInherit', 'protocolResponses', 'protocolChatCompletions', 'protocolMessages', 'protocolGenerateContent'] as const
    for (const dictionary of dictionaries) {
      for (const key of keys) expect(dictionary[key].trim()).not.toBe('')
      expect([dictionary.protocolResponses, dictionary.protocolChatCompletions, dictionary.protocolMessages]).toEqual(['Responses', 'Chat Completions', 'Anthropic Messages'])
    }
    expect(zh.protocolGenerateContent).toBe('Gemini 原生')
    expect(en.protocolGenerateContent).toBe('Gemini native')
    expect(ru.protocolGenerateContent).toBe('Нативный Gemini')
  })
})
