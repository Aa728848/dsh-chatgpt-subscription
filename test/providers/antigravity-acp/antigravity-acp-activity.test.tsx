// @vitest-environment jsdom
/**
 * Antigravity (ACP) collaboration surface: the Auto preference control and the
 * line-wide latest tool-activity counts on the settings card and composer badge.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { AntigravityAcpSection } from '../../../src/client/providers/antigravity-acp/AntigravityAcpSection.tsx'
import { factsFor } from '../../../src/client/providers/antigravity-acp/AntigravityAcpComposerBadge.tsx'
import { zh } from '../../../src/client/providers/antigravity-acp/locales.ts'
import { summarizeToolActivity } from '../../../src/client/providers/antigravity-acp/tool-activity.ts'

// Scoped to this file and restored afterwards, so no other suite inherits the act flag.
const actGlobal = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
let previousActFlag: boolean | undefined
beforeAll(() => {
  previousActFlag = actGlobal.IS_REACT_ACT_ENVIRONMENT
  actGlobal.IS_REACT_ACT_ENVIRONMENT = true
})
afterAll(() => {
  if (previousActFlag === undefined) delete actGlobal.IS_REACT_ACT_ENVIRONMENT
  else actGlobal.IS_REACT_ACT_ENVIRONMENT = previousActFlag
})

const BASE = {
  enabled: true,
  binary: { kind: 'local-cli', path: '/usr/local/bin/agy', version: '1.5.3' },
  auth: { authenticated: true, tier: { id: 't', name: 'Google AI Ultra' } },
  models: [{ id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', efforts: ['low', 'high'] }],
  enabledModelIds: null,
  defaultReasoningEffort: null,
  permissionPolicy: 'allow',
  nativeToolPolicy: 'cancel',
  streamIdleTimeoutMs: 120_000,
  catalogSynced: true,
}

const ACTIVITY = { bridge: 2, native: 3, unknown: 1, reads: 2, denied: 1, truncated: true, autoMode: 'active' as const }
const count = (template: string, value: number) => template.replace('{count}', String(value))

describe('summarizeToolActivity', () => {
  it('reports counts only, keeping subsets out of the total and naming incompleteness', () => {
    expect(summarizeToolActivity(ACTIVITY, zh)?.split(' · ')).toEqual([
      count(zh.toolSummaryBridge, 2),
      count(zh.toolSummaryNative, 3),
      count(zh.toolSummaryUnknown, 1),
      count(zh.toolSummaryDenied, 1),
      zh.toolSummaryAutoActive,
      zh.toolSummaryTruncated,
    ])
  })

  it('reports an unconfirmed or unavailable Auto apart from an active one', () => {
    const quiet = { bridge: 0, native: 0, unknown: 0, reads: 0, denied: 0 }
    expect(summarizeToolActivity({ ...quiet, autoMode: 'rejected' }, zh)).toBe(`${zh.toolSummaryNone} · ${zh.toolSummaryAutoUnconfirmed}`)
    expect(summarizeToolActivity({ ...quiet, autoMode: 'unavailable' }, zh)).toBe(`${zh.toolSummaryNone} · ${zh.toolSummaryAutoUnavailable}`)
    expect(summarizeToolActivity(quiet, zh)).toBe(zh.toolSummaryNone)
  })

  it('returns null for an older status and ignores malformed counts', () => {
    expect(summarizeToolActivity(undefined, zh)).toBeNull()
    const odd = { bridge: -4, native: Number.NaN, unknown: 1.5, reads: 0, denied: Infinity } as never
    expect(summarizeToolActivity(odd, zh)).toBe(zh.toolSummaryNone)
  })
})

describe('AntigravityAcpSection collaboration controls', () => {
  let container: HTMLDivElement
  let root: Root
  let requests: { url: string; body: unknown }[]

  function serve(status: Record<string, unknown>): void {
    requests = []
    vi.stubGlobal('fetch', vi.fn(async (input: unknown, init?: { body?: string | null }) => {
      requests.push({ url: String(input), body: init?.body == null ? null : JSON.parse(init.body) })
      return Response.json({ ok: true, value: status })
    }))
  }

  function autoSelect(): HTMLSelectElement {
    return [...container.querySelectorAll('select')].find((entry) => entry.getAttribute('aria-label') === zh.autoMode)!
  }

  async function choose(select: HTMLSelectElement, value: string): Promise<void> {
    await act(async () => {
      select.value = value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  beforeEach(() => {
    container = document.createElement('div')
    document.body.appendChild(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  })

  it('keeps an older status readable: Auto locked off, no activity group', async () => {
    serve(BASE)
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(true)
    expect([...select.options].map((option) => option.textContent)).toEqual([zh.autoModeUnavailable])
    const text = container.textContent ?? ''
    expect(text).toContain(zh.autoModeUnavailableHint)
    expect(text).toContain(zh.collaborationOff)
    expect(container.querySelector('[data-dsh-part="antigravity-tool-activity"]')).toBeNull()
  })

  it('shows both tool routes and Auto enabled for the host defaults', async () => {
    serve({ ...BASE, permissionPolicy: 'allow', nativeToolPolicy: 'allow', autoMode: true })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const selected = (label: string) => [...container.querySelectorAll('select')]
      .find(control => control.getAttribute('aria-label') === label)?.value
    expect(selected(zh.permissionPolicy)).toBe('allow')
    expect(selected(zh.nativeTools)).toBe('allow')
    expect(autoSelect().value).toBe('on')
    expect(autoSelect().disabled).toBe(false)
    expect(container.textContent).toContain(zh.collaborationOn)
    expect(container.textContent).toContain(zh.autoModeHint)
  })

  it('re-enables Auto only when both policies allow, and saves the preference', async () => {
    serve({ ...BASE, nativeToolPolicy: 'allow', autoMode: false })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(false)
    expect(select.value).toBe('off')
    expect(container.textContent).toContain(zh.collaborationOn)
    expect(container.textContent).toContain(zh.autoModeHint)
    await choose(select, 'on')
    const patch = requests.find((entry) => entry.url === '/antigravity-acp/api/settings')
    expect(patch?.body).toEqual({ autoMode: true })
  })

  it('lets a stored Auto be turned off after a policy stopped allowing it', async () => {
    serve({ ...BASE, permissionPolicy: 'reject', nativeToolPolicy: 'allow', autoMode: true })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(false)
    expect(select.value).toBe('on')
    expect(container.textContent).toContain(zh.autoModeInactiveHint)
    await choose(select, 'off')
    const patch = requests.find((entry) => entry.url === '/antigravity-acp/api/settings')
    expect(patch?.body).toEqual({ autoMode: false })
  })

  it('does not report collaboration on a disabled line and keeps a stored-off Auto locked', async () => {
    serve({ ...BASE, enabled: false, nativeToolPolicy: 'allow', autoMode: false })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(true)
    expect([...select.options].map((option) => option.textContent)).toEqual([zh.autoModeUnavailable])
    const text = container.textContent ?? ''
    expect(text).toContain(zh.collaborationLineDisabled)
    expect(text).not.toContain(zh.collaborationOn)
    expect(text).toContain(zh.autoModeDisabledHint)
    expect(text).not.toContain(zh.autoModeHint)
  })

  it('lets a stored-on Auto be turned off while the line is disabled, but never turned on', async () => {
    serve({ ...BASE, enabled: false, nativeToolPolicy: 'allow', autoMode: true })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(false)
    expect(select.value).toBe('on')
    const text = container.textContent ?? ''
    expect(text).toContain(zh.collaborationLineDisabled)
    expect(text).not.toContain(zh.collaborationOn)
    expect(text).toContain(zh.autoModeDisabledOnHint)
    await choose(select, 'off')
    const patch = requests.find((entry) => entry.url === '/antigravity-acp/api/settings')
    expect(patch?.body).toEqual({ autoMode: false })
  })

  it('shows only the neutral Auto description before the first status loads', async () => {
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(() => undefined)))
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const select = autoSelect()
    expect(select.disabled).toBe(true)
    expect([...select.options].map((option) => option.textContent)).toEqual([zh.autoModeOff])
    const text = container.textContent ?? ''
    expect(text).toContain(zh.autoModeHint)
    expect(text).not.toContain(zh.autoModeUnavailableHint)
    const labels = [...container.querySelectorAll('.dsha-row .dsha-label')].map(el => el.textContent)
    expect(labels).not.toContain(zh.collaborationLabel)
  })

  it('shows the latest turn counts and the negotiated Auto result without raw payloads', async () => {
    serve({
      ...BASE,
      nativeToolPolicy: 'allow',
      autoMode: false,
      // Fields an older or careless host might leak must never reach the card.
      toolActivity: { ...ACTIVITY, rawInput: { command: 'rm secret.txt' }, path: 'C:/private/notes.md' },
    })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const group = container.querySelector('[data-dsh-part="antigravity-tool-activity"]')!
    const rows = [...group.querySelectorAll('.dsha-row')].map((row) => row.textContent)
    expect(rows).toEqual([
      zh.activityBridgeLabel + '2',
      zh.activityNativeLabel + '3',
      zh.activityUnknownLabel + '1',
      zh.activityReadsLabel + '2',
      zh.activityDeniedLabel + '1',
      zh.activityAutoLabel + zh.activityAutoActive,
    ])
    const text = group.textContent ?? ''
    expect(text).toContain(zh.activityScope)
    expect(text).toContain(zh.activityTruncated)
    expect(text).toContain(zh.activityHint)
    expect(container.textContent).not.toContain('rm secret.txt')
    expect(container.textContent).not.toContain('notes.md')
    // The preference stays off even though the latest turn's negotiation was active.
    expect(autoSelect().value).toBe('off')
  })

  it('shows no records, not a claim that nothing ran, and an unconfirmed Auto', async () => {
    serve({ ...BASE, toolActivity: { bridge: 0, native: 0, unknown: 0, reads: 0, denied: 0, autoMode: 'rejected' } })
    await act(async () => root.render(createElement(AntigravityAcpSection, {})))
    const group = container.querySelector('[data-dsh-part="antigravity-tool-activity"]')!
    expect(group.querySelector('.dsha-empty')?.textContent).toBe(zh.activityNone)
    expect([...group.querySelectorAll('.dsha-row')].map((row) => row.textContent))
      .toEqual([zh.activityAutoLabel + zh.activityAutoUnconfirmed])
  })
})

describe('Antigravity composer badge tool summary', () => {
  const status = (extra: Record<string, unknown>) => ({ ...BASE, authenticated: true, ...extra }) as never

  it('appends the line-wide summary to the tooltip only', () => {
    const facts = factsFor(status({ usage: { inputTokens: 1200, outputTokens: 30, at: 1 }, toolActivity: ACTIVITY }), zh)
    expect(facts?.text).toBe('Google AI Ultra')
    expect(facts?.tooltip).toContain(zh.activitySummary.replace('{summary}', summarizeToolActivity(ACTIVITY, zh)!))
  })

  it('leaves an older status tooltip unchanged', () => {
    const facts = factsFor(status({ usage: { inputTokens: 1200, outputTokens: 30, at: 1 } }), zh)
    expect(facts?.tooltip).toBe('Google AI Ultra · 输入 1.2K · 输出 30')
  })

  it('still shows activity when the server reported neither tier nor usage', () => {
    const facts = factsFor(status({ auth: { authenticated: true }, toolActivity: ACTIVITY }), zh)
    expect(facts?.text).toBe('ACP')
    expect(facts?.tooltip).toBe(zh.activitySummary.replace('{summary}', summarizeToolActivity(ACTIVITY, zh)!))
  })
})
