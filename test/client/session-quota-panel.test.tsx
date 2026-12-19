// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { ComposerQuotaBadge } from '../../src/client/common/ComposerQuotaBadge.tsx'
import type { SnapshotStore } from '../../src/client/providers/codex-chatgpt/store.ts'
import {
  antigravityToSnapshot,
  claudeToSnapshot,
  codexToSnapshot,
  type SessionQuotaAdapter,
} from '../../src/client/features/session-quota/adapters.ts'
import {
  installSessionQuotaPanel,
  SESSION_QUOTA_SECTION_ID,
} from '../../src/client/features/session-quota/index.ts'
import { zh } from '../../src/client/features/session-quota/locales.ts'
import {
  acquireSessionPanelQuota,
  isSessionPanelQuotaActive,
  resetSessionPanelQuotaForTest,
} from '../../src/client/features/session-quota/panel-availability.ts'
import {
  SessionQuotaReading,
  SessionQuotaSection,
} from '../../src/client/features/session-quota/SessionQuotaSection.tsx'
import { resetSessionQuotaCacheForTest } from '../../src/client/features/session-quota/session-quota-store.ts'

;(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true

function createDirectoryStore(provider?: string, model?: string): SnapshotStore<ModelDirectoryState> {
  const state = {
    current: provider ? { provider, model: model ?? 'default' } : undefined,
  } as unknown as ModelDirectoryState
  return {
    getSnapshot: () => state,
    subscribe: () => () => {},
  }
}

describe('session quota panel', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    resetSessionPanelQuotaForTest()
    resetSessionQuotaCacheForTest()
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => {
      root.unmount()
    })
    container.remove()
    resetSessionPanelQuotaForTest()
    resetSessionQuotaCacheForTest()
  })

  it('activates panel availability when session panel slot is provided and restores on dispose', () => {
    const disposers: Array<() => void> = []
    const registeredSlots: Array<{ name: string; id?: string; key?: string }> = []
    const ctx = {
      locale: { bind: () => (k: keyof typeof zh) => zh[k] },
      modelDirectories: {
        directoryFor: () => ({ store: createDirectoryStore(), load: async () => {} }),
      },
      slots: {
        inject(name: string, cb: () => (() => void) | void) {
          const dispose = cb()
          if (typeof dispose === 'function') disposers.push(dispose)
        },
        register(options: { name: string; id?: string; key?: string }) {
          registeredSlots.push({ name: options.name, id: options.id, key: options.key })
          return () => {}
        },
      },
    }

    expect(isSessionPanelQuotaActive()).toBe(false)
    installSessionQuotaPanel(ctx as any)
    expect(isSessionPanelQuotaActive()).toBe(true)
    expect(registeredSlots).toEqual([
      { name: 'conversation.session.panel.section', id: SESSION_QUOTA_SECTION_ID, key: undefined },
      { name: 'conversation.session.panel.section.actions', id: undefined, key: SESSION_QUOTA_SECTION_ID },
    ])

    for (const dispose of disposers) dispose()
    expect(isSessionPanelQuotaActive()).toBe(false)
  })

  it('keeps panel availability false when host does not provide the session panel slot', () => {
    const ctx = {
      locale: { bind: () => (k: keyof typeof zh) => zh[k] },
      slots: {
        inject() {
          // An older harness never invokes the callback for an unknown slot.
        },
        register: vi.fn(),
      },
    }
    installSessionQuotaPanel(ctx as any)
    expect(isSessionPanelQuotaActive()).toBe(false)
    expect(ctx.slots.register).not.toHaveBeenCalled()
  })

  it('automatically hides ComposerQuotaBadge and skips polling when session panel slot is active', async () => {
    const readStatus = vi.fn(async () => ({ authenticated: true, remaining: 56 }))
    const release = acquireSessionPanelQuota()

    await act(async () => {
      root.render(
        <ComposerQuotaBadge
          directory={createDirectoryStore('claude-subscription')}
          loadModelDirectory={() => {}}
          providerId="claude-subscription"
          label="Claude"
          readStatus={readStatus}
          selectFacts={() => ({ text: '56%', tooltip: '56% left', level: 'normal' })}
        />,
      )
    })

    expect(container.querySelector('.dsha-composer-quota')).toBeNull()
    expect(readStatus).not.toHaveBeenCalled()

    await act(async () => {
      release()
    })
    await act(async () => {
      await Promise.resolve()
    })

    expect(readStatus).toHaveBeenCalledTimes(1)
    expect(container.querySelector('.dsha-composer-quota')?.textContent).toContain('56%')
  })

  it('renders horizontal bars, reset countdowns, and folded summary for windowed providers', async () => {
    const now = Date.UTC(2026, 10, 24, 10, 0, 0)
    const snapshot = claudeToSnapshot({
      authenticated: true,
      account: { subscriptionType: 'Pro' } as any,
      quota: {
        windows: [
          {
            id: 'five_hour',
            label: '5-hour',
            windowMinutes: 300,
            usedFraction: 0.44,
            usedPercent: 44,
            remainingPercent: 56,
            resetsAt: new Date(now + 3 * 3_600_000 + 45 * 60_000).toISOString(),
            source: 'usage',
          },
          {
            id: 'seven_day',
            label: 'Weekly',
            windowMinutes: 10_080,
            usedFraction: 0.59,
            usedPercent: 59,
            remainingPercent: 41,
            resetsAt: new Date(now + 6 * 86_400_000 + 12 * 3_600_000).toISOString(),
            source: 'usage',
          },
        ],
      } as any,
    } as any, 'claude-sonnet', zh, now)

    expect(snapshot).not.toBeNull()
    expect(snapshot?.planBadge).toBe('Pro')
    expect(snapshot?.summaryText).toBe('41%')
    expect(snapshot?.bars).toHaveLength(2)
    expect(snapshot?.bars[0]?.resetText).toBe('3 小时 45 分钟后重置')
    expect(snapshot?.bars[1]?.resetText).toBe('6 天 12 小时后重置')

    const readStatus = vi.fn(async () => ({ ok: true }))
    const adapters = new Map<string, SessionQuotaAdapter>([
      ['claude-subscription', {
        providerId: 'claude-subscription',
        readStatus,
        toSnapshot: () => snapshot,
      }],
    ])

    await act(async () => {
      root.render(
        <>
          <SessionQuotaSection
            directory={createDirectoryStore('claude-subscription')}
            loadModelDirectory={() => {}}
            adapters={adapters}
          />
          <SessionQuotaReading
            directory={createDirectoryStore('claude-subscription')}
            loadModelDirectory={() => {}}
            adapters={adapters}
          />
        </>,
      )
    })

    // Section and summary share one provider fetch.
    expect(readStatus).toHaveBeenCalledTimes(1)
    expect(container.querySelectorAll('.dsh-sq-bar-item')).toHaveLength(2)
    expect(container.querySelector('.dsh-sq-tier')?.textContent).toBe('Pro')
    expect(container.querySelector('.dsh-sq-reading')?.textContent).toContain('41%')
    expect(container.querySelector('.dsh-sq-reading-mini')).not.toBeNull()

    // Clicking refresh triggers a forced refresh.
    const refreshBtn = container.querySelector<HTMLButtonElement>('.dsh-sq-refresh')
    expect(refreshBtn).not.toBeNull()
    await act(async () => {
      refreshBtn?.click()
    })
    expect(readStatus).toHaveBeenCalledWith(true)
  })

  it('shows the full MiniMax weekly boost in both readings while the gauge stops at 100%', async () => {
    const status = {
      authenticated: true,
      quota: {
        label: 'Token Plan',
        windows: [{ key: 'weekly', remainingPercent: 120, usedPercent: 0 }],
      },
    }
    vi.stubGlobal('fetch', async () => Response.json({ ok: true, value: status }))
    try {
      const directory = createDirectoryStore('minimax-code')
      await act(async () => {
        root.render(<>
          <SessionQuotaSection directory={directory} />
          <SessionQuotaReading directory={directory} />
        </>)
      })
      expect(container.querySelector('.dsh-sq-bar-pct')?.textContent).toBe('120%')
      expect(container.querySelector('.dsh-sq-reading')?.textContent).toBe('120%')
      expect(container.querySelector<HTMLElement>('.dsh-sq-fill')?.style.width).toBe('100%')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('shows the active OpenCode Go account and shares refreshes between the section and its summary', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-15T00:00:00Z'))
    const now = Date.now()
    const windows = [
      { label: '', windowDurationMins: 300, usedPercent: 12, resetsAt: now + 3 * 3_600_000 },
      { label: '', windowDurationMins: 10_080, usedPercent: 35, resetsAt: now + 2 * 86_400_000 },
      { label: '', windowDurationMins: 43_200, usedPercent: 70, resetsAt: now + 20 * 86_400_000 },
    ]
    const status = {
      authenticated: true,
      activeAccountId: 'chosen',
      accounts: [
        { id: 'primary', isPrimary: true, planName: 'Other' },
        { id: 'chosen', isPrimary: false, planName: 'Go Plus', quota: { windows, fetchedAt: now } },
      ],
    }
    const updated = {
      ...status,
      accounts: [status.accounts[0], {
        ...status.accounts[1],
        quota: { fetchedAt: now, windows: windows.map(window => ({ ...window, usedPercent: window.usedPercent + 5 })) },
      }],
    }
    const fetchMock = vi.fn<typeof fetch>(async (_url, init) => new Response(JSON.stringify({
      ok: true, value: init?.method === 'POST' ? updated : status,
    })))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const directory = createDirectoryStore('opencode-go')
      await act(async () => {
        root.render(<>
          <SessionQuotaSection directory={directory} />
          <SessionQuotaReading directory={directory} />
        </>)
      })
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['/opencode-go/api/status'])
      expect(container.querySelector('.dsh-sq-panel')?.getAttribute('data-provider')).toBe('opencode-go')
      expect(container.querySelector('.dsh-sq-tier')?.textContent).toBe('Go Plus')
      expect([...container.querySelectorAll('.dsh-sq-bar-label')].map(node => node.textContent)).toEqual([
        zh.windowFiveHour, zh.windowWeekly, zh.windowMonthly,
      ])
      expect(container.textContent).toContain('3 小时 0 分钟后重置')
      expect(container.querySelector('.dsh-sq-reading')?.textContent).toContain('30%')

      await act(async () => { await vi.advanceTimersByTimeAsync(29_999) })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await act(async () => { await vi.advanceTimersByTimeAsync(1) })
      expect(fetchMock.mock.calls[1]).toEqual([
        '/opencode-go/api/quota/refresh', expect.objectContaining({ method: 'POST' }),
      ])
      expect(container.querySelector('.dsh-sq-reading')?.textContent).toContain('25%')

      await act(async () => { container.querySelector<HTMLButtonElement>('.dsh-sq-refresh')!.click() })
      expect(fetchMock.mock.calls[2]).toEqual([
        '/opencode-go/api/quota/refresh', expect.objectContaining({ method: 'POST' }),
      ])
      await act(async () => { root.render(null) })
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000) })
      expect(fetchMock).toHaveBeenCalledTimes(3)
    } finally {
      vi.unstubAllGlobals()
      vi.useRealTimers()
    }
  })

  it('renders Antigravity (ACP) tier and last-turn token usage without fabricated percentage bars', async () => {
    const snapshot = antigravityToSnapshot({
      auth: { authenticated: true, tier: { id: 'ultra', name: 'Google AI Ultra' } },
      usage: { inputTokens: 12_400, outputTokens: 3_200 },
    } as any, 'gemini-4-neon', zh)

    expect(snapshot).not.toBeNull()
    expect(snapshot?.planBadge).toBe('Google AI Ultra')
    expect(snapshot?.summaryText).toBe('Google AI Ultra')
    expect(snapshot?.summaryPercent).toBeNull()
    expect(snapshot?.bars).toHaveLength(0)
    expect(snapshot?.facts.map((f) => [f.label, f.value])).toEqual([
      [zh.planTier, 'Google AI Ultra'],
      [zh.lastInput, '12K'],
      [zh.lastOutput, '3.2K'],
    ])

    const adapters = new Map<string, SessionQuotaAdapter>([
      ['antigravity-acp', {
        providerId: 'antigravity-acp',
        readStatus: async () => ({}),
        toSnapshot: () => snapshot,
      }],
    ])

    await act(async () => {
      root.render(
        <>
          <SessionQuotaSection
            directory={createDirectoryStore('antigravity-acp')}
            loadModelDirectory={() => {}}
            adapters={adapters}
          />
          <SessionQuotaReading
            directory={createDirectoryStore('antigravity-acp')}
            loadModelDirectory={() => {}}
            adapters={adapters}
          />
        </>,
      )
    })

    expect(container.querySelectorAll('.dsh-sq-bar-item')).toHaveLength(0)
    expect(container.querySelectorAll('.dsh-sq-fact')).toHaveLength(3)
    expect(container.querySelector('.dsh-sq-reading')?.textContent).toBe('Google AI Ultra')
    expect(container.querySelector('.dsh-sq-reading-mini')).toBeNull()
  })

  it('adds the Antigravity line-wide tool summary as a labelled fact, and stays compatible without it', () => {
    const base = {
      auth: { authenticated: true, tier: { id: 'ultra', name: 'Google AI Ultra' } },
      usage: { inputTokens: 12_400, outputTokens: 3_200 },
    }
    const withActivity = antigravityToSnapshot({
      ...base,
      toolActivity: { bridge: 4, native: 2, unknown: 0, reads: 1, denied: 1, autoMode: 'unavailable' },
    } as any, undefined, zh)
    expect(withActivity?.facts.at(-1)).toEqual({
      key: 'tool-activity',
      label: zh.acpToolsLabel,
      value: [
        zh.toolSummaryBridge.replace('{count}', '4'),
        zh.toolSummaryNative.replace('{count}', '2'),
        zh.toolSummaryDenied.replace('{count}', '1'),
        zh.toolSummaryAutoUnavailable,
      ].join(' · '),
    })
    expect(withActivity?.bars).toHaveLength(0)
    expect(antigravityToSnapshot(base as any, undefined, zh)?.facts.map((f) => f.key)).toEqual(['tier', 'input', 'output'])
    const onlyActivity = antigravityToSnapshot({
      auth: { authenticated: true },
      toolActivity: { bridge: 0, native: 0, unknown: 0, reads: 0, denied: 0 },
    } as any, undefined, zh)
    expect(onlyActivity?.facts).toEqual([{ key: 'tool-activity', label: zh.acpToolsLabel, value: zh.toolSummaryNone }])
    // The badge keeps a short marker; the summary line stays in its labelled fact.
    expect(onlyActivity?.summaryText).toBe('ACP')
    expect(antigravityToSnapshot({ auth: { authenticated: false }, toolActivity: { bridge: 1, native: 0, unknown: 0, reads: 0, denied: 0 } } as any, undefined, zh)).toBeNull()
  })

  it('returns null for non-subscription providers so host hides the section', async () => {
    await act(async () => {
      root.render(
        <SessionQuotaSection
          directory={createDirectoryStore('deepseek-official')}
          loadModelDirectory={() => {}}
        />,
      )
    })
    expect(container.innerHTML).toBe('')
  })

  it('formats Codex windows sorted shortest-first with Unix-second resetsAt', () => {
    const now = Date.UTC(2026, 10, 24, 10, 0, 0)
    const snapshot = codexToSnapshot({
      preferences: { quickQuotaVisible: true },
      quota: {
        buckets: [{
          id: 'codex',
          name: 'Codex',
          planType: 'Plus',
          primary: null,
          secondary: null,
          windows: [
            { usedPercent: 59, windowDurationMins: 10_080, resetsAt: Math.floor((now + 2 * 86_400_000) / 1000) },
            { usedPercent: 18, windowDurationMins: 300, resetsAt: Math.floor((now + 2 * 3_600_000) / 1000) },
          ],
        }],
        credits: null,
        resetCredits: null,
      },
    } as any, 'gpt-5-codex', zh, now)

    expect(snapshot?.bars.map((b) => b.label)).toEqual([zh.windowFiveHour, zh.windowWeekly])
    expect(snapshot?.summaryText).toBe('41%')
  })
})
