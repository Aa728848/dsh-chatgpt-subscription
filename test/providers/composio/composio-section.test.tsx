// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ComposioSection } from '../../../src/client/providers/composio/ComposioSection.tsx'
import { en, ru } from '../../../src/client/providers/composio/locales.ts'
import type { ComposioStatusDto } from '../../../src/shared/composio-contracts.ts'

function makeStatus(): ComposioStatusDto {
  return {
    providerId: 'composio', enabled: true, authenticated: true, hasCredentials: true, storagePath: 'test-store',
    models: [], contextWindowOverrides: {}, defaultReasoningEffort: null, imageDetail: 'auto', serving: true, conflict: null,
    quotaSupported: false, experimental: true, helperDefaultModel: 'openai/gpt-6.1-sol',
    accounts: [{ id: 'acc_1', alias: 'team.+prod · Composio #1', orgSlug: 'team.+prod', isPrimary: true }],
    activeAccountId: 'acc_1', rotationStrategy: 'sequential', poolInstalled: true,
  }
}

let container: HTMLDivElement
let root: Root
let current: ComposioStatusDto
const calls: Array<{ url: string; method: string; body: unknown }> = []
const originalFetch = globalThis.fetch

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  current = makeStatus()
  calls.length = 0
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
  globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = init?.body === undefined ? null : JSON.parse(String(init.body)) as unknown
    calls.push({ url, method, body })
    if (url.includes('/proxy')) {
      return Response.json({ ok: true, value: { lineProxies: {}, noProxy: null, detectedProxy: null, activeProxies: {} } })
    }
    if (!url.includes('/composio/api/')) throw new Error('unexpected route ' + url)
    if ((url.endsWith('/credentials') || url.endsWith('/accounts')) && method !== 'GET') {
      return Response.json({ ok: true, value: current })
    }
    return Response.json({ ok: true, value: current })
  }) as typeof fetch
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function render(): Promise<void> {
  await act(async () => { root.render(<ComposioSection />) })
  await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
}

describe('Composio settings UI', () => {
  it('uses localized account-pool labels for English and Russian', () => {
    expect(en.accountPool).toBe('Account Management')
    expect(en.deleteAccount).toBe('Delete')
    expect(en.noAccounts).toContain('pool is empty')
    expect(ru.accountPool).toBe('Аккаунты')
    expect(ru.clearCooldown).toBe('Сбросить паузу')
  })

  it('shows the shared account pool and a multiline request-header import field', async () => {
    await render()
    expect(container.querySelectorAll('.dsha-account-card')).toHaveLength(1)
    expect(container.textContent).toContain('team.+prod')
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')
    expect(textarea).not.toBeNull()
    expect(textarea?.getAttribute('aria-label')).toContain('Dashboard')
    expect([...container.querySelectorAll('button')].some(button => button.textContent === '添加账号')).toBe(true)
  })

  it('submits a JSON account array as one batch import request', async () => {
    await render()
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    const batch = JSON.stringify([
      { orgSlug: 'batch.one+prod', cookie: 'wos-session=batch-one' },
      { orgSlug: 'batch.two', cookie: 'wos-session=batch-two' },
    ])
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(textarea, batch)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(entry => entry.textContent === '添加账号')!
    await act(async () => { button.click() })
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
    const submission = calls.find(call => call.url.endsWith('/accounts/import') && call.method === 'POST')
    expect(submission?.body).toEqual({ input: batch })
  })

  it('submits a copied HTTP request without collapsing its newlines', async () => {
    await render()
    const textarea = container.querySelector<HTMLTextAreaElement>('textarea')!
    const copied = [
      'POST /api/arena HTTP/2',
      'Cookie: wos-session=test-session-value',
      'Referer: https://dashboard.composio.dev/team.+prod/~/chat',
      '',
    ].join('\n')
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
    await act(async () => {
      setValue.call(textarea, copied)
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(entry => entry.textContent === '添加账号')!
    await act(async () => { button.click() })
    await act(async () => { await new Promise(resolve => window.setTimeout(resolve, 0)) })
    const submission = calls.find(call => call.url.endsWith('/accounts/import') && call.method === 'POST')
    expect(submission?.body).toMatchObject({ input: copied.trim() })
    expect((submission?.body as { input?: string }).input).toContain('\nCookie: wos-session=test-session-value\n')
  })
})
