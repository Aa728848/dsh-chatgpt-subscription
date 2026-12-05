// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { CodeartsSection } from '../../../src/client/providers/codearts/CodeartsSection.tsx'
import { selectCodeartsBadgeFacts } from '../../../src/client/providers/codearts/CodeartsComposerQuota.tsx'
import {
  CODEARTS_PROVIDER_ID,
  CODEARTS_ROUTE_PREFIX,
  type CodeartsAccountSummaryDto,
  type CodeartsModelOption,
  type CodeartsStatusDto,
} from '../../../src/shared/codearts-contracts.ts'

function model(id: string, overrides: Partial<CodeartsModelOption> = {}): CodeartsModelOption {
  return {
    id,
    name: id,
    hint: '支持图片输入 · 上下文 128K',
    enabled: false,
    defaultContextWindow: 128_000,
    contextWindow: 128_000,
    maxOutputTokens: 16_384,
    supportsImages: true,
    reasoningEfforts: ['low', 'high'],
    ratio: null,
    benefit: false,
    ...overrides,
  }
}

function account(overrides: Partial<CodeartsAccountSummaryDto> = {}): CodeartsAccountSummaryDto {
  return {
    id: 'account-1',
    alias: 'codearts-user',
    isPrimary: true,
    userName: '张三',
    domainId: 'domain-1',
    planName: 'CodeArts Pro',
    quota: {
      fetchedAt: Date.now(),
      windows: [{ label: '', usedPercent: 20, windowDurationMins: 60 }],
    },
    ...overrides,
  }
}

function makeStatus(overrides: Partial<CodeartsStatusDto> = {}): CodeartsStatusDto {
  return {
    providerId: CODEARTS_PROVIDER_ID,
    enabled: true,
    authenticated: true,
    poolInstalled: true,
    storagePath: 'test-store',
    models: [
      model('GLM-5.2', { name: 'GLM-5.2', enabled: true }),
      model('deepseek-v4.1-flash', { name: 'DeepSeek V4.1 Flash' }),
    ],
    enabledModelIds: null,
    contextWindowOverrides: {},
    defaultReasoningEffort: null,
    login: { status: 'idle' },
    accounts: [account()],
    activeAccountId: 'account-1',
    rotationStrategy: 'sequential',
    catalogRefreshing: false,
    serving: true,
    conflict: null,
    ...overrides,
  }
}

let container: HTMLDivElement
let root: Root
let current: CodeartsStatusDto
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
    if (!url.includes(`${CODEARTS_ROUTE_PREFIX}/`)) throw new Error(`unexpected route ${url}`)
    if (url.endsWith('/settings') && method === 'POST') {
      const patch = body as { enabledModelIds?: string[]; contextWindowOverrides?: Record<string, number | null> }
      if (Array.isArray(patch.enabledModelIds)) {
        const ids = patch.enabledModelIds
        current = {
          ...current,
          enabledModelIds: ids,
          models: current.models.map((entry) => ({ ...entry, enabled: ids.includes(entry.id) })),
        }
      }
      if (patch.contextWindowOverrides !== undefined) {
        const overrides = { ...current.contextWindowOverrides }
        for (const [id, value] of Object.entries(patch.contextWindowOverrides)) {
          if (value === null) delete overrides[id]
          else overrides[id] = value
        }
        current = { ...current, contextWindowOverrides: overrides }
      }
      return Response.json({ ok: true, value: current })
    }
    if (url.endsWith('/quota/refresh') || url.endsWith('/catalog/refresh')) {
      return Response.json({ ok: true, value: current })
    }
    if (url.endsWith('/connection/test')) {
      return Response.json({ ok: true, value: { connected: true, latencyMs: 12, model: 'model-a', checkedAt: Date.now() } })
    }
    if (url.endsWith('/accounts')) return Response.json({ ok: true, value: current })
    return Response.json({ ok: true, value: url.endsWith('/login/status') ? current.login : current })
  }) as typeof fetch
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
})

async function render(): Promise<void> {
  await act(async () => { root.render(<CodeartsSection />) })
  await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
}

describe('CodeArts settings UI', () => {
  it('renders the shared account pool and vendor-grouped model selector without a second sign-in section', async () => {
    await render()
    expect(container.querySelectorAll('.dsha-account-card')).toHaveLength(1)
    expect(container.querySelector('.dsh-mcl-is-split')).not.toBeNull()
    expect(container.querySelector('.dsh-mcl-search')).not.toBeNull()
    expect(container.querySelector('[data-vendor="zai"]')).not.toBeNull()
    expect(container.querySelector('[data-vendor="deepseek"]')).not.toBeNull()
    // The split view opens on the first vendor, matching the shared selector.
    expect(container.querySelectorAll('.dsh-mcl-option')).toHaveLength(1)
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-vendor="deepseek"]')!.click() })
    expect(container.querySelectorAll('.dsh-mcl-option')).toHaveLength(1)
    expect(container.querySelector('.dsh-mcl-option')?.getAttribute('title')).toBe('deepseek-v4.1-flash')
    expect(container.querySelectorAll('.dsha-grouphead button')).toHaveLength(2)
    const headings = [...container.querySelectorAll('h3')].map((heading) => heading.textContent ?? '')
    expect(headings.filter((heading) => heading.includes('账号管理'))).toHaveLength(1)
    expect(headings.some((heading) => heading.includes('登录授权'))).toBe(false)
    expect(container.textContent).toContain('张三')
    expect(container.textContent).toContain('domain-1')
    expect(container.textContent).toContain('CodeArts Pro')
    expect(container.querySelector('[data-line-proxy="codearts"]')).not.toBeNull()
  })

  it('renders the pending login block, cancellation and the manual callback fallback', async () => {
    current = makeStatus({
      login: {
        status: 'pending',
        flowId: 'flow-1',
        authorizeUrl: 'https://example.test/authorize',
        expiresAt: Date.now() + 60_000,
      },
    })
    await render()
    expect(container.textContent).toContain('等待浏览器完成登录与授权')
    expect(container.querySelector('.dshcodearts-flow a')?.getAttribute('href')).toBe('https://example.test/authorize')
    expect(container.querySelector('input[aria-label="手工提交回调地址"]')).not.toBeNull()
    const cancel = [...container.querySelectorAll<HTMLButtonElement>('.dshcodearts-flow button')]
      .find((button) => button.textContent === '取消登录')
    expect(cancel).toBeDefined()
    expect(container.querySelectorAll('.dsha-grouphead button')).toHaveLength(2)
  })

  it('toggles a model through the settings route and keeps the grouped selector in sync', async () => {
    await render()
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-vendor="deepseek"]')!.click() })
    const option = [...container.querySelectorAll<HTMLButtonElement>('.dsh-mcl-option')]
      .find((button) => button.getAttribute('title') === 'deepseek-v4.1-flash')!
    await act(async () => option.click())
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
    const call = calls.find((entry) => entry.url.endsWith('/settings'))
    expect(call?.method).toBe('POST')
    expect(call?.body).toEqual({ enabledModelIds: ['GLM-5.2', 'deepseek-v4.1-flash'] })
    const updated = [...container.querySelectorAll<HTMLButtonElement>('.dsh-mcl-option')]
      .find((button) => button.getAttribute('title') === 'deepseek-v4.1-flash')!
    expect(updated.getAttribute('aria-checked')).toBe('true')
  })

  it('batch-toggles the models of one vendor from the grouped selector', async () => {
    await render()
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-vendor="deepseek"]')!.click()
    })
    const paneActions = () => [...container.querySelectorAll<HTMLButtonElement>('.dsh-mcl-pane-head .dsh-mcl-action')]
    await act(async () => { paneActions().find((button) => button.textContent === '全选')!.click() })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
    expect(calls.filter((entry) => entry.url.endsWith('/settings')).at(-1)?.body)
      .toEqual({ enabledModelIds: ['GLM-5.2', 'deepseek-v4.1-flash'] })
    await act(async () => { paneActions().find((button) => button.textContent === '全不选')!.click() })
    await act(async () => { await new Promise((resolve) => window.setTimeout(resolve, 0)) })
    expect(calls.filter((entry) => entry.url.endsWith('/settings')).at(-1)?.body)
      .toEqual({ enabledModelIds: ['GLM-5.2'] })
  })

  it('maps the active account quota to remaining percentage and hides unknown windows', () => {
    const facts = selectCodeartsBadgeFacts(makeStatus({
      quota: { fetchedAt: Date.now(), windows: [{ label: '', usedPercent: 20, windowDurationMins: 60 }] },
      accounts: [account({ quota: { fetchedAt: Date.now(), windows: [{ label: '', usedPercent: 20 }] } })],
    }))
    expect(facts?.text).toBe('80%')
    expect(facts?.percent).toBe(80)
    expect(facts?.level).toBe('normal')

    const tight = selectCodeartsBadgeFacts(makeStatus({
      quota: { fetchedAt: Date.now(), windows: [{ label: '', usedPercent: 97 }] },
      accounts: [],
    }))
    expect(tight?.text).toBe('3%')
    expect(tight?.level).toBe('danger')

    expect(selectCodeartsBadgeFacts(makeStatus({ quota: undefined, accounts: [] }))).toBeNull()
    expect(selectCodeartsBadgeFacts(makeStatus({
      accounts: [],
      quota: { fetchedAt: Date.now(), windows: [{ label: '', usedPercent: Number.NaN }] },
    }))).toBeNull()
  })
})
