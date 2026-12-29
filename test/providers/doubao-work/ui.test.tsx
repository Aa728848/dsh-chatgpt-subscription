// @vitest-environment jsdom
/** Offline UI and copy guards for the Doubao Work settings card. */
import React, { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { doubaoWorkModelOptions, DOUBAO_WORK_KNOWN_MODELS } from '../../../src/host/providers/doubao-work/model-catalog.ts'
import type {
  DoubaoWorkBrowserCookieCandidateDto,
  DoubaoWorkModelOptionDto,
  DoubaoWorkStatusDto,
} from '../../../src/shared/doubao-work-contracts.ts'
import {
  DoubaoWorkSection,
  doubaoWorkContextSource,
  doubaoWorkModelHint,
  doubaoWorkModelMeta,
} from '../../../src/client/providers/doubao-work/DoubaoWorkSection.tsx'
import { DoubaoWorkQuotaCheckin } from '../../../src/client/providers/doubao-work/DoubaoWorkQuotaCheckin.tsx'
import {
  availableDoubaoWorkReasoningEfforts,
  normalizeDoubaoWorkStatus,
} from '../../../src/client/providers/doubao-work/useDoubaoWorkSection.ts'
import { dictionaries, en, zh } from '../../../src/client/providers/doubao-work/locales.ts'
import { dictionary as ru } from '../../../src/client/locales-ru/doubao-work.ts'
import { BASE_LINE_ZH } from '../../../src/client/common/base-line-locales.ts'
import { accountPoolZh } from '../../../src/client/common/account-pool-labels.ts'
import { doubaoWorkToSnapshot } from '../../../src/client/features/session-quota/adapters.ts'
import { zh as sessionQuotaZh } from '../../../src/client/features/session-quota/locales.ts'

globalThis.IS_REACT_ACT_ENVIRONMENT = true

const MODELS: DoubaoWorkModelOptionDto[] = doubaoWorkModelOptions({ enabledModelIds: null }, DOUBAO_WORK_KNOWN_MODELS)

function browserCandidate(
  overrides: Partial<DoubaoWorkBrowserCookieCandidateDto> = {},
): DoubaoWorkBrowserCookieCandidateDto {
  return {
    id: 'opaque-ready', browser: 'chrome', profile: 'Default', cookieCount: 5, hasSessionCookie: true,
    encryption: 'v10', locked: false, importable: true, reason: 'ready', message: 'Ready on the Host.',
    ...overrides,
  }
}

function status(): DoubaoWorkStatusDto {
  return {
    providerId: 'doubao-work', enabled: true, authenticated: true, poolInstalled: true, serving: true,
    conflict: null, accounts: [{
      id: 'synthetic-account', alias: 'Synthetic account', isPrimary: true, source: 'cookie', createdAt: 1, updatedAt: 2,
    }], rotationStrategy: 'sequential', storagePath: 'synthetic storage description',
    models: MODELS, enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null,
    quotaSupported: true, quota: {
      windows: [{ label: 'Synthetic window', usedPercent: 25, remainingPercent: 75, usedAmount: 25, totalAmount: 100,
        exhausted: false, windowDurationMins: 300, resetsAt: 1_700_000_000_000 }],
      fetchedAt: 100, planLabel: 'Synthetic plan', sources: ['window_limit_section'],
    }, checkin: {
      enabled: false, totalAccounts: 1, doneToday: 1, skippedToday: 0, failedToday: 0, lastRunAt: null,
      streakDays: 2, claimedAmount: 3,
    },
    catalogSource: 'bundled', catalogFetchedAt: null, catalogRefreshing: false,
  }
}

function placeholders(template: string): string[] {
  return [...template.matchAll(/\{[a-zA-Z0-9_]+\}/g)].map(match => match[0]).sort()
}

async function flush(): Promise<void> {
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)) })
}

describe('Doubao Work card composition', () => {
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
    vi.restoreAllMocks()
  })

  it('reuses the shared account, grouped model, context and quota widgets without adding a second explanation block', async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => Response.json({ ok: true, value: status() }))
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()

    expect(container.querySelectorAll('section.dsha-group')).toHaveLength(4)
    expect(container.querySelectorAll('.dsha-account-card')).toHaveLength(1)
    expect(container.querySelector('.dsh-mcl-split')).not.toBeNull()
    expect(container.querySelector('.dsh-mcl-search')).not.toBeNull()
    expect(container.querySelectorAll('.dsh-mcl-vendor[data-vendor]').length).toBeGreaterThanOrEqual(2)
    expect(container.querySelector('.dsh-mcl-pane-head .dsh-mcl-action')).not.toBeNull()
    expect(container.querySelector('.dsha-context-settings')).not.toBeNull()
    expect(container.querySelector('[data-testid="doubao-work-quota-checkin"]')).not.toBeNull()
    expect(container.querySelector('[data-testid="doubao-work-status"]')?.textContent).toContain(zh.authenticated)
    expect(container.textContent).toContain('今日已签 1/1')
    expect(container.textContent).toContain('连续 2 天')
    expect(container.textContent).toContain(doubaoWorkModelMeta(MODELS[0]!, zh))
    expect(container.textContent).toContain(zh.contextSourceThirdParty)
    const modelSection = [...container.querySelectorAll('section.dsha-group')][1]!
    expect(modelSection.querySelectorAll('p.dsha-muted')).toHaveLength(1)
    expect(modelSection.querySelector('p.dsha-muted')?.textContent).toBe(zh.modelsIntro)
    expect(container.textContent).not.toContain(MODELS[0]!.description)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(String(fetchMock.mock.calls[0]![0])).toBe('/doubao-work/api/status')
  })

  it('keeps the pasted Cookie local to the import field, sends only the documented input, and clears it after success', async () => {
    const secret = 'sessionid=synthetic-browser-only-cookie; theme=light'
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} })
      return Response.json({ ok: true, value: status() })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()

    const open = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.importCookies)!
    await act(async () => { open.click() })
    const importRoot = container.querySelector('[data-testid="doubao-work-cookie-import"]')!
    const textarea = importRoot.querySelector('textarea')!
    expect(textarea.getAttribute('autocomplete')).toBe('off')
    expect(textarea.getAttribute('spellcheck')).toBe('false')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, secret)
    await act(async () => { textarea.dispatchEvent(new Event('input', { bubbles: true })) })
    const submit = [...importRoot.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.cookieSubmit)!
    expect(submit.disabled).toBe(false)
    await act(async () => { submit.click() })
    await flush()

    expect(requests).toHaveLength(2)
    expect(requests[1]!.url).toBe('/doubao-work/api/accounts/import')
    expect(requests[1]!.init.method).toBe('POST')
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({ input: secret })
    expect(container.querySelector('[data-testid="doubao-work-cookie-import"]')).toBeNull()
    expect(container.textContent).not.toContain(secret)
  })

  it('scans local browser candidates only on request and offers confirmation only for importable profiles', async () => {
    const candidates = [
      browserCandidate(),
      browserCandidate({
        id: 'opaque-missing', browser: 'edge', profile: 'Profile 1', cookieCount: 0,
        hasSessionCookie: false, importable: false, reason: 'session-missing',
        message: 'HOST_MESSAGE_SHOULD_NOT_LEAK',
      }),
      browserCandidate({
        id: 'opaque-app-bound', browser: 'edge', profile: 'Profile 2', cookieCount: null,
        encryption: 'v20-app-bound', importable: false, reason: 'app-bound',
      }),
      browserCandidate({
        id: 'opaque-unknown', profile: 'Profile 3', cookieCount: 2, encryption: 'unknown',
        importable: false, reason: 'unknown-encryption',
      }),
      browserCandidate({
        id: 'opaque-locked', profile: 'Profile 4', cookieCount: null, locked: true,
        importable: false, reason: 'database-locked',
      }),
    ]
    const requests: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      requests.push(url)
      if (url === '/doubao-work/api/status') return Response.json({ ok: true, value: status() })
      if (url === '/doubao-work/api/accounts/browser/candidates') {
        return Response.json({ ok: true, value: { supported: true, candidates } })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()
    expect(requests).toEqual(['/doubao-work/api/status'])

    const open = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.importFromBrowser)!
    await act(async () => { open.click() })
    await flush()
    await flush()

    expect(requests).toEqual([
      '/doubao-work/api/status',
      '/doubao-work/api/accounts/browser/candidates',
    ])
    const panel = container.querySelector('[data-testid="doubao-work-local-browser-import"]')!
    const rows = [...panel.querySelectorAll('[data-testid="doubao-work-browser-candidate"]')]
    expect(rows).toHaveLength(5)
    expect(rows[0]!.textContent).toContain('Chrome')
    expect(rows[0]!.textContent).toContain(zh.browserProfile.replace('{profile}', 'Default'))
    expect(rows[0]!.textContent).toContain(zh.browserCookieCount.replace('{count}', '5'))
    expect(rows[0]!.textContent).toContain(zh.browserStatusReady)
    expect(rows[0]!.querySelectorAll('button')).toHaveLength(1)
    expect(rows[0]!.querySelector('button')?.textContent).toBe(zh.browserImportConfirm)
    for (const row of rows.slice(1)) expect(row.querySelectorAll('button')).toHaveLength(0)
    expect(panel.textContent).toContain(zh.browserStatusSessionMissing)
    expect(panel.textContent).toContain(zh.browserStatusAppBound)
    expect(panel.textContent).toContain(zh.browserStatusUnknownEncryption)
    expect(panel.textContent).toContain(zh.browserStatusDatabaseLocked)
    expect(panel.textContent).toContain(zh.browserCookieCountUnknown)
    expect(panel.textContent).not.toContain('HOST_MESSAGE_SHOULD_NOT_LEAK')
    expect(panel.textContent).not.toContain('C:\\Users')
    expect(panel.textContent).not.toContain('sessionid=')
    expect(panel.textContent).not.toContain('opaque-')
  })

  it('confirms one candidate, closes the panel and then refreshes the account menu catalog', async () => {
    const imported: DoubaoWorkStatusDto = {
      ...status(),
      accounts: [...status().accounts, {
        id: 'imported-browser-account', alias: 'Imported browser account', isPrimary: false,
        source: 'cookie', createdAt: 3, updatedAt: 4,
      }],
    }
    const refreshed: DoubaoWorkStatusDto = {
      ...imported,
      catalogSource: 'live',
      models: imported.models.map(model => ({ ...model, contextWindowSource: 'official-live-menu' })),
    }
    let committed = false
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const url = String(input)
      requests.push({ url, init: init ?? {} })
      if (url === '/doubao-work/api/status') return Response.json({ ok: true, value: committed ? imported : status() })
      if (url === '/doubao-work/api/accounts/browser/candidates') {
        return Response.json({ ok: true, value: { supported: true, candidates: [browserCandidate()] } })
      }
      if (url === '/doubao-work/api/accounts/browser/import') {
        committed = true
        return Response.json({ ok: true, value: { imported: true, status: imported } })
      }
      if (url === '/doubao-work/api/catalog/refresh') return Response.json({ ok: true, value: refreshed })
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()
    const open = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.importFromBrowser)!
    await act(async () => { open.click() })
    await flush()
    await flush()
    const confirm = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="doubao-work-browser-candidate"] button')]
      .find(button => button.textContent === zh.browserImportConfirm)!
    await act(async () => { confirm.click() })
    await flush()
    await flush()

    expect(requests.map(request => request.url)).toEqual([
      '/doubao-work/api/status',
      '/doubao-work/api/accounts/browser/candidates',
      '/doubao-work/api/accounts/browser/import',
      '/doubao-work/api/status',
      '/doubao-work/api/catalog/refresh',
    ])
    expect(requests[2]!.init.method).toBe('POST')
    expect(JSON.parse(String(requests[2]!.init.body))).toEqual({ candidateId: 'opaque-ready' })
    expect(requests[4]!.init.method).toBe('POST')
    expect(container.querySelector('[data-testid="doubao-work-local-browser-import"]')).toBeNull()
    expect(container.textContent).toContain('Imported browser account')
    expect(container.textContent).toContain(zh.contextSourceLive)
    expect(container.querySelector('[data-testid="doubao-work-catalog-refresh-error"]')).toBeNull()
  })

  it('retries one lost import response without duplicating the account', async () => {
    const imported: DoubaoWorkStatusDto = {
      ...status(),
      accounts: [...status().accounts, {
        id: 'imported-browser-account', alias: 'Imported browser account', isPrimary: false,
        source: 'cookie', createdAt: 3, updatedAt: 4,
      }],
    }
    let committed = false
    let importCalls = 0
    const requests: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      requests.push(url)
      if (url === '/doubao-work/api/status') return Response.json({ ok: true, value: committed ? imported : status() })
      if (url === '/doubao-work/api/accounts/browser/candidates') {
        return Response.json({ ok: true, value: { supported: true, candidates: [browserCandidate()] } })
      }
      if (url === '/doubao-work/api/accounts/browser/import') {
        importCalls += 1
        if (importCalls === 1) {
          committed = true
          throw new Error('synthetic lost response')
        }
        return Response.json({ ok: true, value: { imported: true, status: imported } })
      }
      if (url === '/doubao-work/api/catalog/refresh') return Response.json({ ok: true, value: imported })
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()
    const open = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.importFromBrowser)!
    await act(async () => { open.click() })
    await flush()
    await flush()
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="doubao-work-browser-candidate"] button')!
    await act(async () => { confirm.click() })
    await flush()
    await flush()
    expect(importCalls).toBe(2)
    expect(requests.filter(url => url === '/doubao-work/api/accounts/browser/import')).toHaveLength(2)
    expect(container.querySelector('[data-testid="doubao-work-local-browser-import"]')).toBeNull()
    expect(container.textContent).toContain('Imported browser account')
    expect(container.textContent).not.toContain(zh.browserImportFailed)
  })

  it('keeps the imported account when the follow-up catalog refresh fails and shows a separate error', async () => {
    const imported: DoubaoWorkStatusDto = {
      ...status(),
      accounts: [...status().accounts, {
        id: 'imported-browser-account', alias: 'Imported browser account', isPrimary: false,
        source: 'cookie', createdAt: 3, updatedAt: 4,
      }],
    }
    let committed = false
    const requests: string[] = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL): Promise<Response> => {
      const url = String(input)
      requests.push(url)
      if (url === '/doubao-work/api/status') return Response.json({ ok: true, value: committed ? imported : status() })
      if (url === '/doubao-work/api/accounts/browser/candidates') {
        return Response.json({ ok: true, value: { supported: true, candidates: [browserCandidate()] } })
      }
      if (url === '/doubao-work/api/accounts/browser/import') {
        committed = true
        return Response.json({ ok: true, value: { imported: true, status: null } })
      }
      if (url === '/doubao-work/api/catalog/refresh') {
        return Response.json({ ok: false, error: 'synthetic catalog outage' }, { status: 503 })
      }
      throw new Error(`unexpected request: ${url}`)
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()
    const open = [...container.querySelectorAll<HTMLButtonElement>('button')]
      .find(button => button.textContent === zh.importFromBrowser)!
    await act(async () => { open.click() })
    await flush()
    await flush()
    const confirm = container.querySelector<HTMLButtonElement>('[data-testid="doubao-work-browser-candidate"] button')!
    await act(async () => { confirm.click() })
    await flush()
    await flush()

    expect(requests.at(-1)).toBe('/doubao-work/api/catalog/refresh')
    expect(container.querySelector('[data-testid="doubao-work-local-browser-import"]')).toBeNull()
    expect(container.textContent).toContain('Imported browser account')
    expect(container.querySelector('[data-testid="doubao-work-catalog-refresh-error"]')?.textContent)
      .toBe(zh.browserImportRefreshFailed)
    expect(container.textContent).not.toContain('synthetic catalog outage')
  })

  it('turns the check-in switch into the frozen settings patch without starting a check-in', async () => {
    const requests: Array<{ url: string; init: RequestInit }> = []
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(input), init: init ?? {} })
      return Response.json({ ok: true, value: status() })
    })
    vi.stubGlobal('fetch', fetchMock)
    await act(async () => { root.render(React.createElement(DoubaoWorkSection)) })
    await flush()
    const toggle = container.querySelector<HTMLInputElement>('input[role="switch"]')!
    expect(toggle.checked).toBe(false)
    await act(async () => { toggle.click() })
    await flush()
    expect(requests).toHaveLength(2)
    expect(requests[1]!.url).toBe('/doubao-work/api/settings')
    expect(requests[1]!.init.method).toBe('POST')
    expect(JSON.parse(String(requests[1]!.init.body))).toEqual({ checkin: { enabled: true } })
    expect(requests.some(request => request.url === '/doubao-work/api/checkin/run')).toBe(false)
  })

  it('renders the quota placeholder rather than a fake zero bar when no quota was read', async () => {
    await act(async () => {
      root.render(React.createElement(DoubaoWorkQuotaCheckin, {
        labels: zh, quota: undefined, quotaRefreshing: false, quotaError: undefined, checkin: null,
        busy: null, canRun: false, onRefreshQuota: () => undefined, onRunCheckin: () => undefined, onSetCheckin: () => undefined,
      }))
    })
    expect(container.querySelector('[data-testid="doubao-work-quota-empty"]')?.textContent).toBe(zh.quotaEmpty)
    expect(container.textContent).not.toMatch(/0\s*%/)
    expect(container.textContent).toContain(zh.checkinUnavailable)
  })

  it('renders the measured quota window, remaining balance and percentage from the host status', async () => {
    await act(async () => {
      root.render(React.createElement(DoubaoWorkQuotaCheckin, {
        labels: zh, quota: status().quota, quotaRefreshing: false, quotaError: undefined, checkin: status().checkin,
        busy: null, canRun: true, onRefreshQuota: () => undefined, onRunCheckin: () => undefined, onSetCheckin: () => undefined,
      }))
    })
    expect(container.querySelector('[data-testid="doubao-work-quota-empty"]')).toBeNull()
    const row = container.querySelector('[data-testid="doubao-work-quota-window"]')!
    expect(row.textContent).toContain('Synthetic window')
    expect(row.textContent).toContain(zh.quotaBalance.replace('{remaining}', '75').replace('{total}', '100'))
    expect(row.textContent).toContain('25%')
    expect(row.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25')
    expect(row.querySelector<HTMLElement>('.dsha-account-quota-fill')?.style.width).toBe('25%')
  })
})

describe('Doubao Work UI facts and copy', () => {
  it('derives model hints only from frozen DTO facts and labels each context source without promotion', () => {
    const flash = MODELS.find(model => model.id === 'deepseek-v4-1-flash')!
    expect(doubaoWorkModelHint(flash, zh)).toBe(
      '上下文 256K–1M · 推理 low/medium/high/xhigh/max · ' + zh.contextSourceThirdParty,
    )
    const saved = { ...flash, contextWindowSource: 'saved-account-menu' as const }
    const live = { ...flash, contextWindowSource: 'official-live-menu' as const }
    expect(doubaoWorkModelHint(saved, zh)).toBe(
      '上下文 256K–1M · 推理 low/medium/high/xhigh/max · ' + zh.contextSourceSnapshot,
    )
    expect(doubaoWorkModelHint(live, zh)).toBe(
      '上下文 256K–1M · 推理 low/medium/high/xhigh/max · ' + zh.contextSourceLive,
    )
    expect(doubaoWorkContextSource(flash)).toBe('third-party-snapshot')
    expect(doubaoWorkContextSource(saved)).toBe('saved-menu')
    expect(doubaoWorkContextSource(live)).toBe('official-menu')
    const localBudget = MODELS.find(model => model.contextWindowEvidence === 'local-budget')!
    expect(doubaoWorkContextSource(localBudget)).toBe('local-budget')
    expect(doubaoWorkModelHint(localBudget, zh)).toContain(zh.contextSourceLocalBudget)
    expect(doubaoWorkModelHint(localBudget, zh)).not.toContain(zh.contextSourceLive)
    // A live catalog can retain bundled rows; the global source must not promote them.
    expect(doubaoWorkContextSource({ ...flash, contextWindowSource: 'third-party-menu-snapshot' })).toBe('third-party-snapshot')
    expect(zh.contextSourceLive).toBe('官方菜单')
    expect(zh.contextSourceSnapshot).toBe('已保存菜单')
    expect(zh.contextSourceThirdParty).toBe('第三方菜单快照，未在本账号确认')
    expect(zh.contextSourceLocalBudget).toBe('本地保守值')
    expect(doubaoWorkModelMeta(flash, zh)).toBe('本地输出 33k')
    const unknown = { ...flash, id: 'unknown', identity: 'unknown' as const, automaticRouting: false,
      reasoningEfforts: [] as const, supportsImages: false as const }
    expect(doubaoWorkModelHint(unknown, zh)).toBe(
      '本地上下文 256K · 推理未披露 · ' + zh.contextSourceThirdParty,
    )
    expect(doubaoWorkModelMeta(unknown, zh)).toBe('本地输出 33k')
  })

  it('keeps a stored unsupported reasoning level visible instead of silently dropping it', () => {
    const lite = MODELS.find(model => model.id === 'seed-lite-7b')!
    expect(availableDoubaoWorkReasoningEfforts([lite], null)).toEqual(['low', 'medium', 'high'])
    expect(availableDoubaoWorkReasoningEfforts([lite], 'xhigh')).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(availableDoubaoWorkReasoningEfforts([], null)).toEqual([])
  })

  it('normalizes a partial status without inventing quota or model facts', () => {
    const partial = normalizeDoubaoWorkStatus({
      ...status(), accounts: undefined as never, models: undefined as never,
      contextWindowOverrides: undefined as never, rotationStrategy: undefined as never,
      enabledModelIds: undefined as never,
    })
    expect(partial.accounts).toEqual([])
    expect(partial.models).toEqual([])
    expect(partial.contextWindowOverrides).toEqual({})
    expect(partial.rotationStrategy).toBe('sequential')
    expect(partial.enabledModelIds).toBeNull()
    expect(partial.quota).toBeDefined()
  })

  it('keeps the zh/en/ru key sets and placeholders aligned and the local copy short', () => {
    expect(Object.keys(en).sort()).toEqual(Object.keys(zh).sort())
    expect(Object.keys(ru).sort()).toEqual(Object.keys(zh).sort())
    expect(dictionaries.zh).toBe(zh)
    expect(dictionaries.en).toBe(en)
    for (const key of Object.keys(zh) as Array<keyof typeof zh>) {
      expect(placeholders(en[key]), key).toEqual(placeholders(zh[key]))
      expect(placeholders(ru[key]), key).toEqual(placeholders(zh[key]))
      expect(zh[key], `${key} must be one line`).not.toMatch(/[\r\n]/)
      expect(en[key], `${key} must be one line`).not.toMatch(/[\r\n]/)
      expect(ru[key], `${key} must be one line`).not.toMatch(/[\r\n]/)
    }
    const own = (Object.keys(zh) as Array<keyof typeof zh>).filter(key =>
      !(key in BASE_LINE_ZH) && !(key in (accountPoolZh as unknown as Record<string, string>)))
    expect(own.length).toBeGreaterThan(20)
    for (const key of own) {
      expect(zh[key].length, `zh ${key}`).toBeLessThanOrEqual(100)
      expect(en[key].length, `en ${key}`).toBeLessThanOrEqual(100)
      expect(ru[key].length, `ru ${key}`).toBeLessThanOrEqual(100)
    }
    expect(zh.cookieHint).toBe('粘贴浏览器 Cookie，仅保存在主机。')
    expect(zh.modelsIntro).toBe('仅勾选的模型进入 DSH 选择器。')
    expect(ru.cookieHint).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('treats an exhausted session quota as zero even when the percentage disagrees', () => {
    const exhausted = status()
    const quota = exhausted.quota!
    exhausted.quota = {
      ...quota,
      windows: [{ ...quota.windows[0]!, remainingPercent: 60, exhausted: true }],
    }
    const snapshot = doubaoWorkToSnapshot(exhausted, undefined, sessionQuotaZh)
    expect(snapshot?.bars[0]?.remainingPercent).toBe(0)
  })
})
