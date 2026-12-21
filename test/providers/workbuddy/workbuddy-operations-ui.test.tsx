// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkBuddySection } from '../../../src/client/providers/workbuddy/WorkBuddySection.tsx'
import { zh } from '../../../src/client/providers/workbuddy/locales.ts'
import { DEFAULT_WORKBUDDY_FEATURES, type WorkBuddyModelRule } from '../../../src/shared/workbuddy-contracts.ts'

const NOW = new Date('2026-12-01T04:00:00Z').getTime()
const ACCOUNT = {
  id: 'cn:u1', alias: 'main', isPrimary: true, uin: '100000000001', region: 'cn', source: 'managed',
  removable: true, hidden: false, domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
}
const TASK_SNAPSHOT = {
  fetchedAt: NOW,
  accounts: [{ accountId: 'cn:u1', fetchedAt: NOW, tasks: [
    { code: 'chat_5', name: 'Chat 5', current: 1, target: 5, acceptStatus: 'accepted', claimable: false },
  ] }],
}

function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    authenticated: true, hasCredentials: true, authDirectory: '/a', storagePath: '/s', managedStoragePath: '/m',
    account: ACCOUNT, quota: null, lastFetchedAt: null,
    models: [{ id: 'model-a', name: 'Model A', contextWindow: 1000, maxOutputTokens: 100, supportsImage: false, enabled: true }],
    contextWindowOverrides: {}, defaultReasoningEffort: null, selectedAccountId: 'cn:u1', accounts: [ACCOUNT], activeAccountId: 'cn:u1',
    rotationStrategy: 'sequential', enabled: true, serving: true, conflict: null, protocol: 'auto', accountProtocols: {},
    checkin: { enabled: true, totalAccounts: 1, doneToday: 0, skippedToday: 0, failedToday: 0, lastRunAt: null },
    guardrails: { reserveCredits: 0, dailyTokens: 0, modelDailyTokens: 0, dailyCredits: 0, quotaSkipPercent: 0 },
    features: { ...DEFAULT_WORKBUDDY_FEATURES },
    automation: { enabled: false, totalAccounts: 1, doneToday: 0, failedToday: 0, skippedToday: 0, lastRunAt: null },
    modelRules: [], preferExpiringCredits: false,
    ...overrides,
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let originalFetch: typeof globalThis.fetch
let requests: { url: string; method: string; body: any }[]
let taskFails = false
let ruleSaveFails = false
let taskPending: Promise<Response> | null = null

async function render(overrides: Record<string, unknown> = {}) {
  requests = []
  taskFails = false
  ruleSaveFails = false
  taskPending = null
  globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    requests.push({ url, method, body })
    if (url.endsWith('/automation/tasks') || url.endsWith('/automation/tasks/refresh')) {
      if (taskPending !== null) return taskPending
      return taskFails
        ? Response.json({ ok: false, error: 'scan failed' }, { status: 500 })
        : Response.json({ ok: true, value: TASK_SNAPSHOT })
    }
    if (url === '/workbuddy/api/settings' && body?.modelRules !== undefined && ruleSaveFails) {
      return Response.json({ ok: false, error: 'save failed' }, { status: 500 })
    }
    return Response.json({ ok: true, value: statusPayload(overrides) })
  }) as typeof fetch
  await act(async () => root.render(createElement(WorkBuddySection, {})))
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.setSystemTime(NOW)
  originalFetch = globalThis.fetch
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.fetch = originalFetch
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function openDetails(testId: string): Promise<HTMLDetailsElement> {
  const details = container.querySelector<HTMLDetailsElement>(`details[data-testid="${testId}"]`)!
  await act(async () => {
    details.open = true
    details.dispatchEvent(new Event('toggle'))
  })
  return details
}

describe('WorkBuddy account operations UI', () => {
  it('loads tasks only on expansion and reports refresh failures inline', async () => {
    await render()
    expect(requests.filter((request) => request.url.includes('/automation/tasks'))).toHaveLength(0)
    const details = container.querySelector<HTMLDetailsElement>('details[data-testid="workbuddy-task-progress"]')!
    expect(details.open).toBe(false)

    await openDetails('workbuddy-task-progress')
    expect(requests.filter((request) => request.url.endsWith('/automation/tasks')).map((request) => request.method)).toEqual(['GET'])
    expect(details.textContent).toContain('Chat 5')
    expect(details.textContent).toContain('1/5')

    taskFails = true
    const refresh = [...details.querySelectorAll('button')].find((button) => button.textContent === zh.taskRefresh)!
    await act(async () => refresh.click())
    expect(requests.some((request) => request.url.endsWith('/automation/tasks/refresh') && request.method === 'POST')).toBe(true)
    expect(details.textContent).toContain('scan failed')
  })

  it('shows every credit expiry with UTC+8 totals inside the account card', async () => {
    await render({ accounts: [{ ...ACCOUNT, creditExpiries: [
      { expiresAt: NOW + 60_000, remainingCredits: 5 },
      { expiresAt: NOW + 2 * 86_400_000, remainingCredits: 7 },
    ] }] })
    const details = await openDetails('workbuddy-credit-expiries')
    expect(details.textContent).toContain('2026-12-01')
    expect(details.textContent).toContain('2026-12-03')
    expect(details.textContent).toContain('5 credits')
    expect(details.textContent).toContain('12 credits')
  })

  it('drops expired credit batches and refreshes the day totals when the next expiry arrives', async () => {
    await render({ accounts: [{ ...ACCOUNT, creditExpiries: [
      { expiresAt: NOW - 1, remainingCredits: 50 },
      { expiresAt: NOW + 60_000, remainingCredits: 5 },
      { expiresAt: NOW + 24 * 60 * 60 * 1000, remainingCredits: 7 },
    ] }] })
    const details = await openDetails('workbuddy-credit-expiries')
    expect(details.textContent).not.toContain('50 credits')
    expect(details.textContent).toContain(zh.creditExpiryToday.replace('{credits}', '5'))
    expect(details.textContent).toContain(zh.creditExpiryNext7.replace('{credits}', '12'))

    await act(async () => { vi.advanceTimersByTime(120_000) })
    expect(details.textContent).not.toContain('5 credits')
    expect(details.textContent).toContain(zh.creditExpiryToday.replace('{credits}', '0'))
    expect(details.textContent).toContain(zh.creditExpiryNext7.replace('{credits}', '7'))
  })

  it('includes batches entering the seven-day window at UTC+8 midnight', async () => {
    const expiry = NOW + 6 * 24 * 60 * 60 * 1000 + 13 * 60 * 60 * 1000
    await render({ accounts: [{ ...ACCOUNT, creditExpiries: [{ expiresAt: expiry, remainingCredits: 7 }] }] })
    const details = await openDetails('workbuddy-credit-expiries')
    expect(details.textContent).toContain(zh.creditExpiryNext7.replace('{credits}', '0'))

    await act(async () => { vi.advanceTimersByTime(12 * 60 * 60 * 1000 + 1_000) })
    expect(details.textContent).toContain(zh.creditExpiryNext7.replace('{credits}', '7'))
  })

  it('creates and deletes static account model rules through the settings route', async () => {
    await render()
    const details = await openDetails('workbuddy-model-rules')
    await act(async () => [...details.querySelectorAll('button')].find((button) => button.textContent === zh.modelRuleAdd)!.click())
    const name = details.querySelector<HTMLInputElement>('.dsh-wb-rule-editor input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Expensive')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => [...details.querySelectorAll('button')].find((button) => button.textContent === zh.selectAll)!.click())
    await act(async () => details.querySelector<HTMLInputElement>('input[aria-label="应用账号: main"]')!.click())
    const save = [...details.querySelectorAll('button')].find((button) => button.textContent === zh.save)!
    expect(save.disabled).toBe(false)
    await act(async () => save.click())

    const created = requests.filter((request) => request.url === '/workbuddy/api/settings' && request.body?.modelRules !== undefined).at(-1)
    expect(created?.url).toBe('/workbuddy/api/settings')
    expect(created?.body.modelRules[0]).toMatchObject({ name: 'Expensive', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u1'] })
  })

  it('deletes an existing static account model rule through the settings route', async () => {
    const rule: WorkBuddyModelRule = { id: 'rule-1', name: 'Expensive', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u1'] }
    await render({ modelRules: [rule] })
    window.confirm = vi.fn(() => true)
    const rules = await openDetails('workbuddy-model-rules')
    await act(async () => [...rules.querySelectorAll('button')].find((button) => button.textContent === zh.modelRuleDelete)!.click())
    expect(requests.filter((request) => request.url === '/workbuddy/api/settings' && request.body?.modelRules !== undefined).at(-1)?.body.modelRules).toEqual([])
  })

  it('keeps expiring-credit preference off by default and patches the switch', async () => {
    await render()
    const toggle = container.querySelector<HTMLInputElement>(`input[aria-label="${zh.preferExpiringCredits}"]`)!
    expect(toggle.checked).toBe(false)
    await act(async () => toggle.click())
    expect(requests.at(-1)?.body).toEqual({ preferExpiringCredits: true })
  })

  it('keeps task loading independent from another settings operation', async () => {
    await render()
    let resolveTasks!: (value: Response) => void
    taskPending = new Promise<Response>((resolve) => { resolveTasks = resolve })
    await openDetails('workbuddy-task-progress')
    const toggle = container.querySelector<HTMLInputElement>(`input[aria-label="${zh.preferExpiringCredits}"]`)!
    await act(async () => toggle.click())
    expect(requests.some((request) => request.url === '/workbuddy/api/settings' && request.body?.preferExpiringCredits === true)).toBe(true)
    await act(async () => resolveTasks(Response.json({ ok: true, value: TASK_SNAPSHOT })))
  })

  it('keeps a rule draft and shows an inline error when saving fails', async () => {
    await render()
    const details = await openDetails('workbuddy-model-rules')
    await act(async () => [...details.querySelectorAll('button')].find((button) => button.textContent === zh.modelRuleAdd)!.click())
    const name = details.querySelector<HTMLInputElement>('.dsh-wb-rule-editor input')!
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(name, 'Expensive')
      name.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => [...details.querySelectorAll('button')].find((button) => button.textContent === zh.selectAll)!.click())
    ruleSaveFails = true
    await act(async () => [...details.querySelectorAll('button')].find((button) => button.textContent === zh.save)!.click())
    expect(details.querySelector<HTMLInputElement>('.dsh-wb-rule-editor input')?.value).toBe('Expensive')
    expect(details.textContent).toContain(zh.modelRuleSaveFailed)
  })

  it('disables conflicting rule actions while a draft is open', async () => {
    const rule: WorkBuddyModelRule = { id: 'rule-1', name: 'Expensive', mode: 'deny', modelIds: ['model-a'], accountIds: ['cn:u1'] }
    await render({ modelRules: [rule] })
    const details = await openDetails('workbuddy-model-rules')
    const edit = details.querySelector<HTMLButtonElement>(`button[aria-label="${zh.modelRuleEdit}: Expensive"]`)!
    await act(async () => edit.click())
    for (const button of details.querySelectorAll<HTMLButtonElement>('.dsh-wb-rule button')) expect(button.disabled).toBe(true)
  })
})
