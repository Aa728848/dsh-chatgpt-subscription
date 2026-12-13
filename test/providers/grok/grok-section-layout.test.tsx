// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { GrokSection } from '../../../src/client/providers/grok/GrokSection.tsx'
import { installGrokStyles } from '../../../src/client/providers/grok/styles.ts'
import type { GrokStatusDto } from '../../../src/shared/grok-contracts.ts'

const status: GrokStatusDto = {
  providerId: 'grok',
  enabled: true,
  authenticated: true,
  hasCredentials: true,
  authMode: 'subscription',
  accountLabel: 'main@example.com',
  expiresAt: null,
  storagePath: '/tmp/grok-accounts.json',
  accounts: [{ id: 'acc_1', alias: 'Main', isPrimary: true, authMode: 'subscription' }],
  activeAccountId: 'acc_1',
  rotationStrategy: 'sequential',
  hasWebCookie: false,
  login: { state: 'idle', verificationUri: null, userCode: null, expiresAt: null, error: null },
  models: [],
  contextWindowOverrides: {},
  defaultReasoningEffort: null,
  imageTools: false,
  catalog: { source: 'bundled', fetchedAt: null, count: 0 },
  quotaSupported: false,
  serving: true,
  conflict: null,
}

describe('Grok settings layout', () => {
  let root: Root
  let container: HTMLDivElement

  beforeEach(() => {
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: status }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })))
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
    document.getElementById('dsh-grok-settings-style')?.remove()
  })

  it('keeps the import/test toolbar clear of the divider and aligns the docs footer', async () => {
    await act(async () => {
      root.render(<GrokSection />)
      await new Promise(resolve => setTimeout(resolve, 0))
    })

    const mediaSwitch = container.querySelector<HTMLInputElement>('.dshg-media input[role="switch"]')
    expect(mediaSwitch).not.toBeNull()
    expect(mediaSwitch?.checked).toBe(false)
    expect(mediaSwitch?.getAttribute('aria-label')).toBe('启用生图工具')

    const tools = container.querySelector('.dshg-account-tools')
    expect(tools).not.toBeNull()
    expect([...tools!.querySelectorAll('button')].map(button => button.textContent))
      .toEqual(['导入 Grok Build 登录', '测试连接'])

    const footer = container.querySelector('.dshg-notes-row')
    expect(footer?.querySelector('summary')?.textContent).toBe('更多说明')
    expect([...footer!.querySelectorAll('.dshg-doc-links a')].map(link => link.textContent))
      .toEqual(['xAI 控制台', 'API 文档', 'Grok Build'])

    installGrokStyles()
    const css = document.getElementById('dsh-grok-settings-style')?.textContent ?? ''
    expect(css).toContain('.dshg-account-tools{')
    expect(css).toContain('.dshg-notes-row{')
    expect(css).toContain('.dshg-doc-links a{')
  })
})
