// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { WorkBuddySection } from '../../../src/client/providers/workbuddy/WorkBuddySection.tsx'
import { zh } from '../../../src/client/providers/workbuddy/locales.ts'
import { DEFAULT_WORKBUDDY_FEATURES } from '../../../src/shared/workbuddy-contracts.ts'

const ACCOUNT = {
  id: 'cn:u1', alias: 'main', isPrimary: true, uin: '100000000001', region: 'cn', source: 'managed',
  removable: true, hidden: false, domain: 'copilot.tencent.com', backend: 'https://copilot.tencent.com',
}

function statusPayload(overrides: Record<string, unknown> = {}) {
  return {
    authenticated: true, hasCredentials: true, authDirectory: '/a', storagePath: '/s', managedStoragePath: '/m',
    account: ACCOUNT, quota: null, lastFetchedAt: null, models: [], contextWindowOverrides: {},
    defaultReasoningEffort: null, selectedAccountId: 'cn:u1', accounts: [ACCOUNT], activeAccountId: 'cn:u1',
    rotationStrategy: 'sequential', enabled: true, serving: true, conflict: null,
    checkin: { enabled: true, totalAccounts: 1, doneToday: 0, skippedToday: 0, failedToday: 0, lastRunAt: null },
    guardrails: { reserveCredits: 0, dailyTokens: 0, modelDailyTokens: 0, dailyCredits: 0, quotaSkipPercent: 0 },
    features: { ...DEFAULT_WORKBUDDY_FEATURES },
    automation: { enabled: false, totalAccounts: 1, doneToday: 0, failedToday: 0, skippedToday: 0, lastRunAt: null },
    ...overrides,
  }
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>
let originalFetch: typeof globalThis.fetch
let posts: Array<{ url: string; body: any }>

async function render(overrides: Record<string, unknown> = {}): Promise<void> {
  posts = []
  globalThis.fetch = vi.fn(async (input: any, init?: RequestInit) => {
    if (init?.method === 'POST') posts.push({ url: String(input), body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined })
    return Response.json({ ok: true, value: statusPayload(overrides) })
  }) as typeof fetch
  await act(async () => root.render(createElement(WorkBuddySection, {})))
}

beforeEach(() => {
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
})

function switchLabelled(label: string): HTMLInputElement {
  const input = container.querySelector<HTMLInputElement>(`input[role="switch"][aria-label="${label}"]`)
  if (input === null) throw new Error('no switch ' + label)
  return input
}

describe('WorkBuddy optional switches', () => {
  it('keeps the tool and reward switches folded, off, and out of the group headings', async () => {
    await render()
    const tools = container.querySelector<HTMLDetailsElement>('details.dsh-wb-details[data-testid="workbuddy-tools"]')
    const rewards = container.querySelector<HTMLDetailsElement>('details.dsh-wb-details[data-testid="workbuddy-rewards"]')
    const activity = container.querySelector<HTMLDetailsElement>('details.dsh-wb-details[data-testid="workbuddy-activity"]')
    expect(tools?.open).toBe(false)
    expect(rewards?.open).toBe(false)
    expect(activity?.open).toBe(false)
    expect(tools!.querySelectorAll('input[role="switch"]')).toHaveLength(3)
    expect(rewards!.querySelectorAll('input[role="switch"]')).toHaveLength(5)
    expect(activity!.querySelectorAll('input[role="switch"]')).toHaveLength(2)
    for (const input of [
      ...tools!.querySelectorAll<HTMLInputElement>('input'),
      ...rewards!.querySelectorAll<HTMLInputElement>('input'),
      ...activity!.querySelectorAll<HTMLInputElement>('input'),
    ]) {
      expect(input.checked).toBe(false)
    }
    // No heading grows past two actions, and no run-now button while every reward is off.
    for (const head of container.querySelectorAll('.dsha-grouphead')) {
      expect(head.querySelectorAll('button').length).toBeLessThanOrEqual(2)
    }
    expect(rewards!.textContent).not.toContain(zh.rewardsNow)
    // The two new guardrails sit with the existing ones.
    expect(container.textContent).toContain(zh.guardrailsDailyCredits)
    expect(container.textContent).toContain(zh.guardrailsQuotaSkip)
  })

  it('patches one switch at a time', async () => {
    await render()
    await act(async () => { switchLabelled(zh.toolsWeb).click() })
    expect(posts.at(-1)).toEqual({ url: '/workbuddy/api/settings', body: { features: { webTools: true } } })
  })

  it('offers both activity switches in their own folded group', async () => {
    await render()
    expect(switchLabelled(zh.activityReport).checked).toBe(false)
    expect(switchLabelled(zh.activityWeb).checked).toBe(false)
    await act(async () => { switchLabelled(zh.activityReport).click() })
    expect(posts.at(-1)).toEqual({ url: '/workbuddy/api/settings', body: { features: { activityReport: true } } })
  })

  it('offers a run-now once a reward is on', async () => {
    await render({
      features: { ...DEFAULT_WORKBUDDY_FEATURES, catTravel: true },
      automation: { enabled: true, totalAccounts: 1, doneToday: 1, failedToday: 0, skippedToday: 0, lastRunAt: null },
    })
    expect(switchLabelled(zh.rewardsTravel).checked).toBe(true)
    const run = [...container.querySelectorAll('button')].find((button) => button.textContent === zh.rewardsNow)
    expect(run).toBeDefined()
    await act(async () => { run!.click() })
    expect(posts.at(-1)?.url).toBe('/workbuddy/api/automation/now')
  })
})
