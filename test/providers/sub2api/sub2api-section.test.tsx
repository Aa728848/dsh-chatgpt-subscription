// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { Sub2ApiSection } from '../../../src/client/providers/sub2api/Sub2ApiSection.tsx'
import { webStatus } from './helpers.ts'

function response(value: unknown): Response {
  return new Response(JSON.stringify({ ok: true, value }), { status: 200, headers: { 'content-type': 'application/json' } })
}

describe('Sub2ApiSection', () => {
  let root: Root
  let container: HTMLDivElement
  beforeEach(() => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
    const status = webStatus()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/sub2api/api/')) return response(status)
      return response({})
    }))
  })
  afterEach(async () => {
    await act(async () => { root.unmount() })
    container.remove()
    vi.unstubAllGlobals()
  })

  it('renders the shared account shell, deployment URL and cache split without a quota bar', async () => {
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    expect(container.querySelector('.dsha-account-card')).not.toBeNull()
    expect(container.textContent).toContain('主力账号')
    expect(container.textContent).toContain('https://sub2api.example.com')
    expect(container.textContent).toContain('Claude Sonnet 5')
    expect(container.textContent).toContain('自动（按模型）')
    expect(container.textContent).toContain('19%')
    expect(container.textContent).toContain('缓存读取')
    expect(container.textContent).toContain('缓存写入')
    expect(container.querySelector('.dsha-account-quota')).toBeNull()
    expect(container.textContent).not.toContain('sk_test')
  })

  it('renders and saves a default effort offered by the enabled models', async () => {
    const baseline = webStatus()
    const status = webStatus({
      defaultReasoningEffort: 'high',
      models: [{ ...baseline.models[0]!, reasoningEfforts: ['low', 'medium', 'high', 'xhigh'], defaultReasoningEffort: 'medium' }],
    })
    const bodies: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/sub2api/api/settings')) bodies.push(String(init?.body))
      return response(status)
    }))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="默认思考档位"]')
    expect(select?.value).toBe('high')
    expect([...select!.options].map(option => option.value)).toEqual(['', 'low', 'medium', 'high', 'xhigh'])
    await act(async () => {
      select!.value = 'low'
      select!.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(bodies.some(body => body.includes('"defaultReasoningEffort":"low"'))).toBe(true)
  })

  it('renders the image model as a themed combobox and keeps custom ids editable', async () => {
    const bodies: string[] = []
    const status = webStatus()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/sub2api/api/settings')) bodies.push(String(init?.body))
      return response(status)
    }))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const input = container.querySelector<HTMLInputElement>('#dshs2-image-model')
    expect(input).not.toBeNull()
    expect(input?.getAttribute('role')).toBe('combobox')
    expect(container.querySelector('datalist')).toBeNull()
    await act(async () => { input!.focus() })
    const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options.map(option => option.querySelector('.dshs2-model-option-name')?.textContent)).toEqual([
      '不设置默认模型（调用时指定）',
      'Claude Sonnet 5',
    ])
    expect(options[1]?.textContent).toContain('claude-sonnet-5')
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!
      setter.call(input, 'custom-image-route')
      input!.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => {
      input!.dispatchEvent(new FocusEvent('focusout', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(bodies.some(body => body.includes('"imageModel":"custom-image-route"'))).toBe(true)
    const toggle = container.querySelector<HTMLInputElement>('.dshs2-media input[role="switch"]')!
    expect(toggle.checked).toBe(false)
    await act(async () => {
      toggle.click()
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(bodies.some(body => body.includes('"imageTools":true'))).toBe(true)
  })

  it('selects a catalog suggestion with the keyboard and saves it immediately', async () => {
    const bodies: string[] = []
    let status = webStatus()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/sub2api/api/settings')) {
        const body = String(init?.body)
        bodies.push(body)
        status = { ...status, ...JSON.parse(body) }
      }
      return response(status)
    }))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const input = container.querySelector<HTMLInputElement>('#dshs2-image-model')!
    await act(async () => { input.focus() })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    })
    expect(input.getAttribute('aria-activedescendant')).toBe('dshs2-image-model-option-1')
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(input.value).toBe('claude-sonnet-5')
    expect(container.querySelector('[role="listbox"]')).toBeNull()
    expect(bodies.some(body => body.includes('"imageModel":"claude-sonnet-5"'))).toBe(true)
    await act(async () => { input.click() })
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
    expect(container.querySelectorAll('[role="option"]')).toHaveLength(2)
  })

  it('does not commit or select while an IME composition is active', async () => {
    const bodies: string[] = []
    const status = webStatus()
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/sub2api/api/settings')) bodies.push(String(init?.body))
      return response(status)
    }))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const input = container.querySelector<HTMLInputElement>('#dshs2-image-model')!
    await act(async () => { input.focus() })
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(bodies).toHaveLength(0)
    expect(container.querySelector('[role="listbox"]')).not.toBeNull()
  })

  it('keeps the image model editable when the catalog is empty', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => response(webStatus({ models: [] }))))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const input = container.querySelector<HTMLInputElement>('#dshs2-image-model')
    expect(input).not.toBeNull()
    expect(input?.disabled).toBe(false)
    await act(async () => { input!.focus() })
    const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')]
    expect(options.map(option => option.querySelector('.dshs2-model-option-name')?.textContent)).toEqual(['不设置默认模型（调用时指定）'])
  })

  it('opens the Base URL and password fields from the single heading action', async () => {
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const add = [...container.querySelectorAll('button')].find(button => button.textContent === '添加账号')
    expect(add).toBeDefined()
    await act(async () => { add!.click() })
    expect(container.querySelector('#dshs2-base-url')).not.toBeNull()
    expect(container.querySelector('#dshs2-protocol')).toBeNull()
    const key = container.querySelector<HTMLInputElement>('#dshs2-api-key')
    expect(key?.type).toBe('password')
    expect(key?.value).toBe('')
  })

  it('offers line default and per-account protocol controls that save through settings', async () => {
    const bodies: string[] = []
    const baseline = webStatus({ protocol: 'messages', accountProtocols: { acc_1: 'responses' } })
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/sub2api/api/settings') && init?.body !== undefined) bodies.push(String(init.body))
      return response(baseline)
    }))
    await act(async () => { root.render(<Sub2ApiSection />); await new Promise(resolve => setTimeout(resolve, 0)) })
    const line = container.querySelector<HTMLSelectElement>('select[aria-label="线路默认协议"]')!
    expect(line.value).toBe('messages')
    expect([...line.options].map(option => option.value)).toEqual(['auto', 'responses', 'chat', 'messages', 'gemini'])
    const account = container.querySelector<HTMLSelectElement>('select[aria-label="账号协议 · 主力账号"]')!
    expect(account.value).toBe('responses')
    expect([...account.options].map(option => option.value)).toEqual(['inherit', 'auto', 'responses', 'chat', 'messages', 'gemini'])
    expect(container.querySelector('#dshs2-protocol')).toBeNull()
    await act(async () => {
      line.value = 'gemini'
      line.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    await act(async () => {
      account.value = 'auto'
      account.dispatchEvent(new Event('change', { bubbles: true }))
      await new Promise(resolve => setTimeout(resolve, 0))
    })
    expect(bodies).toContain(JSON.stringify({ protocol: 'gemini' }))
    expect(bodies).toContain(JSON.stringify({ accountProtocols: { acc_1: 'auto' } }))
  })
})
