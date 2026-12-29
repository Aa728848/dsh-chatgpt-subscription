// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, expect, it, vi } from 'vitest'
import { CODEX_IMAGE_TOOL_NAME } from '../../src/compat.ts'
import { CODEX_MODEL_CATALOG } from '../../src/shared/model-catalog.ts'
import { LINE_PROXY_PROVIDER_IDS } from '../../src/shared/contracts.ts'
import { CodexSubscriptionSection, formatImageBudgetMb, parseCapacity, parseImageBudgetMb } from '../../src/client/providers/codex-chatgpt/CodexSubscriptionSection.tsx'
import { ProviderHubSection } from '../../src/client/hub/ProviderHubSection.tsx'
import { PROVIDER_BRANDS } from '../../src/client/hub/brand-icons.tsx'
import { apply, inject } from '../../src/client/index.tsx'
import { zh } from '../../src/client/providers/codex-chatgpt/locales.ts'
import { CODE_RUN_TOOL_NAME } from '../../src/client/features/codemode/tool-name.ts'
import { SESSION_SECTION_ID } from '../../src/client/features/progress-updates/session-section.tsx'
import { SESSION_QUOTA_ADAPTERS } from '../../src/client/features/session-quota/adapters.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

describe('client registration', () => {
  it('registers the Doubao Work proxy id and session quota adapter', () => {
    expect(LINE_PROXY_PROVIDER_IDS).toContain('doubao-work')
    const adapter = SESSION_QUOTA_ADAPTERS.get('doubao-work')
    expect(adapter).toMatchObject({ providerId: 'doubao-work' })
    expect(adapter?.readStatus).toBeTypeOf('function')
    expect(adapter?.toSnapshot).toBeTypeOf('function')
  })

  it('parses context capacities within the GPT-5.6 provider limit', () => {
    expect(parseCapacity('128K')).toBe(128_000)
    expect(parseCapacity('256,000')).toBe(256_000)
    expect(parseCapacity('1M')).toBe(1_000_000)
    expect(parseCapacity('1000001')).toBeNull()
    expect(parseCapacity('128.5K')).toBe(128_500)
    expect(parseCapacity('invalid')).toBeNull()
  })

  it('enforces the GPT-6 family subscription context limit', () => {
    expect(parseCapacity('872K', 872_000)).toBe(872_000)
    expect(parseCapacity('872001', 872_000)).toBeNull()
    expect(parseCapacity('1M', 872_000)).toBeNull()
  })

  it('parses and formats the request image budget in MiB', () => {
    expect(parseImageBudgetMb('8')).toBe(8 * 1024 * 1024)
    expect(parseImageBudgetMb('2.5')).toBe(Math.round(2.5 * 1024 * 1024))
    expect(parseImageBudgetMb('0')).toBeNull()
    expect(parseImageBudgetMb('abc')).toBeNull()
    expect(formatImageBudgetMb(2 * 1024 * 1024)).toBe('2')
    expect(formatImageBudgetMb(1.5 * 1024 * 1024)).toBe('1.5')
  })

  /** Fake host applies preference patches like the real route: a `null` override deletes that model's key. */
  async function mountCodexSection(options: {
    visibleModelIds: string[]
    contextWindowOverrides?: Record<string, number>
    /** Pooled accounts as the host reports them, quota included. */
    accounts?: Array<Record<string, unknown>>
    activeAccountId?: string
    quota?: Record<string, unknown>
  }): Promise<{ container: HTMLElement; fetchMock: ReturnType<typeof vi.fn>; teardown: () => Promise<void> }> {
    const preferences = {
      visibleModelIds: [...options.visibleModelIds],
      contextWindowOverrides: { ...(options.contextWindowOverrides ?? {}) },
    }
    const payload = (): Record<string, unknown> => ({
      quickQuotaVisible: false,
      fastMode: false,
      outputVerbosity: null,
      reasoningSummary: null,
      visibleModelIds: preferences.visibleModelIds,
      searchProvider: 'dsh',
      contextWindowOverrides: preferences.contextWindowOverrides,
      proxyMode: 'auto',
      customProxyUrl: null,
      writable: true,
    })
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === 'POST') {
        const patch = JSON.parse(String(init.body)) as {
          visibleModelIds?: string[]
          contextWindowOverrides?: Record<string, number | null>
        }
        if (patch.visibleModelIds !== undefined) preferences.visibleModelIds = patch.visibleModelIds
        for (const [model, value] of Object.entries(patch.contextWindowOverrides ?? {})) {
          if (value === null) delete preferences.contextWindowOverrides[model]
          else preferences.contextWindowOverrides[model] = value
        }
        return Response.json({ ok: true, value: payload() })
      }
      return Response.json({ ok: true, value: {
        authenticated: false,
        account: null,
        accounts: options.accounts ?? [],
        ...(options.activeAccountId === undefined ? {} : { activeAccountId: options.activeAccountId }),
        rotationStrategy: 'sequential',
        storage: { kind: 'memory', encrypted: false, available: true },
        login: { active: false, loginId: null, expiresAt: null },
        quota: options.quota ?? { state: 'signed-out', buckets: [], credits: null, individualLimit: null, spendControlReached: null, resetCredits: null, fetchedAt: null, stale: false },
        preferences: payload(),
      } })
    })
    const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
    const originalFetch = globalThis.fetch
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    globalThis.fetch = fetchMock as typeof fetch
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const t = ((key: keyof typeof zh) => zh[key]) as never
    await act(async () => root.render(createElement(CodexSubscriptionSection, { t } as never)))
    return {
      container,
      fetchMock,
      teardown: async () => {
        await act(async () => root.unmount())
        container.remove()
        globalThis.fetch = originalFetch
        globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
      },
    }
  }

  it.each([
    ['gpt-5.6-sol', '5.6 Sol'],
    ['gpt-6-astra', '6 Astra'],
    ['gpt-6.1-sol', '6.1 Sol'],
    ['gpt-6.1-terra', '6.1 Terra'],
    ['gpt-6-sol', '6 Sol'],
    ['gpt-6-luna', '6 Luna'],
    ['gpt-6.2-astra', '6.2 Astra'],
    ['gpt-6.2-sol', '6.2 Sol'],
  ] as const)('keeps %s context options rendered while typing a numeric draft', async (model, modelName) => {
    const harness = await mountCodexSection({ visibleModelIds: CODEX_MODEL_CATALOG.map((entry) => entry.id) })
    try {
      const { container, fetchMock } = harness
      const input = container.querySelector<HTMLInputElement>(`input[aria-label="${modelName} 上下文窗口"]`)
      expect(input).not.toBeNull()
      const modelChecks = container.querySelectorAll<HTMLButtonElement>('.dsh-mcl-option[role="checkbox"]')
      // Derived rather than pinned: adding a catalog entry must not require editing a count in a rendering test.
      expect(modelChecks).toHaveLength(CODEX_MODEL_CATALOG.length)
      // One row per checked model, so checking everything shows the whole catalog.
      expect(container.querySelectorAll('.dsha-context-row')).toHaveLength(CODEX_MODEL_CATALOG.length)
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '5')
        input!.dispatchEvent(new Event('input', { bubbles: true }))
      })
      expect(input?.value).toBe('5')
      const save = container.querySelector<HTMLButtonElement>(`button[data-model="${model}"]`)
      expect(save).not.toBeNull()
      expect(save?.disabled).toBe(false)
      await act(async () => save?.click())
      expect(fetchMock).toHaveBeenCalledTimes(2)
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ contextWindowOverrides: { [model]: 5 } })
      expect(save?.disabled).toBe(true)
      if (model === 'gpt-6-astra') {
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, '1M')
          input!.dispatchEvent(new Event('input', { bubbles: true }))
        })
        await act(async () => save?.click())
        expect(fetchMock).toHaveBeenCalledTimes(2)
        expect(container.textContent).toContain(zh.contextWindowInvalid)
      }
    } finally {
      await harness.teardown()
    }
  })

  it('puts each account its own quota, and leaves only facts on the quota block', async () => {
    const readAt = Date.parse('2030-06-15T00:00:00Z')
    const harness = await mountCodexSection({
      visibleModelIds: ['gpt-5.6-sol'],
      activeAccountId: 'acc_1',
      accounts: [
        { id: 'acc_1', alias: '主账号', isPrimary: true, quota: { fetchedAt: readAt, windows: [{ label: '', usedPercent: 42, windowDurationMins: 300, resetsAt: null }] } },
        { id: 'acc_2', alias: '备用账号', isPrimary: false },
      ],
      quota: {
        state: 'ready',
        buckets: [{ id: 'codex', name: 'Codex', planType: 'plus', primary: null, secondary: null, windows: [{ usedPercent: 42, windowDurationMins: 300, resetsAt: null }] }],
        credits: { hasCredits: true, unlimited: false, balance: '12.50' },
        individualLimit: null,
        spendControlReached: null,
        resetCredits: null,
        fetchedAt: readAt,
        stale: false,
      },
    })
    try {
      const { container } = harness
      // The progress bar is drawn inside the account it belongs to.
      const row = container.querySelector('.dsha-account-card .dsha-account-quota-row')
      expect(row).not.toBeNull()
      expect(row!.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('42')
      expect(row!.textContent).toContain('42%')
      // The unread account says exactly that.
      expect(container.textContent).toContain(zh.quotaNone)
      // The page-level block keeps the facts and says whose they are.
      const block = [...container.querySelectorAll('.dsha-group')].find((group) => group.textContent?.includes(zh.quota))!
      expect(block.textContent).toContain(zh.quotaFactsScope)
      expect(block.textContent).toContain('plus')
      expect(block.textContent).toContain('12.50')
    } finally {
      await harness.teardown()
    }
  })

  it('lists a context row only for the models checked under Available models', async () => {
    const harness = await mountCodexSection({ visibleModelIds: ['gpt-5.6-sol', 'gpt-5.6-terra'] })
    try {
      const { container, fetchMock } = harness
      expect([...container.querySelectorAll('.dsha-context-row label')].map((label) => label.textContent)).toEqual(['5.6 Sol', '5.6 Terra'])
      expect(container.querySelector('input[aria-label="6 Astra 上下文窗口"]')).toBeNull()
      // Nothing is overridden yet, so there is nothing to restore.
      expect(container.querySelector<HTMLButtonElement>('.dsha-context-settings .dsha-actions button')?.disabled).toBe(true)

      const astraCheck = container.querySelector<HTMLButtonElement>('.dsh-mcl-option[title="gpt-6-astra"]')
      expect(astraCheck?.getAttribute('aria-checked')).toBe('false')
      await act(async () => astraCheck?.click())
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
        visibleModelIds: ['gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6-astra'],
      })
      // A freshly checked model gets a row showing its catalog value, not an empty box.
      expect(container.querySelector<HTMLInputElement>('input[aria-label="6 Astra 上下文窗口"]')?.value).toBe('272K')
      expect(container.querySelectorAll('.dsha-context-row')).toHaveLength(3)
    } finally {
      await harness.teardown()
    }
  })

  it('restores one modified model context window to its default', async () => {
    const harness = await mountCodexSection({
      visibleModelIds: ['gpt-5.6-sol', 'gpt-5.6-terra'],
      contextWindowOverrides: { 'gpt-5.6-sol': 500_000 },
    })
    try {
      const { container, fetchMock } = harness
      expect(container.querySelector<HTMLInputElement>('input[aria-label="5.6 Sol 上下文窗口"]')?.value).toBe('500K')
      const modified = container.querySelector<HTMLButtonElement>('button[data-reset-model="gpt-5.6-sol"]')
      const untouched = container.querySelector<HTMLButtonElement>('button[data-reset-model="gpt-5.6-terra"]')
      expect(modified?.className).toContain('dsha-context-reset')
      expect(modified?.disabled).toBe(false)
      expect(untouched?.disabled).toBe(true)

      await act(async () => modified?.click())
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ contextWindowOverrides: { 'gpt-5.6-sol': null } })
      expect(container.querySelector<HTMLInputElement>('input[aria-label="5.6 Sol 上下文窗口"]')?.value).toBe('272K')
      expect(container.querySelector<HTMLButtonElement>('button[data-reset-model="gpt-5.6-sol"]')?.disabled).toBe(true)
    } finally {
      await harness.teardown()
    }
  })

  it('restores every modified context window at once', async () => {
    const confirmMock = vi.fn(() => true)
    const originalConfirm = window.confirm
    window.confirm = confirmMock
    // The second override belongs to an unchecked model and is cleared too.
    const harness = await mountCodexSection({
      visibleModelIds: ['gpt-5.6-sol'],
      contextWindowOverrides: { 'gpt-5.6-sol': 500_000, 'gpt-5.4': 300_000 },
    })
    try {
      const { container, fetchMock } = harness
      const resetAll = container.querySelector<HTMLButtonElement>('.dsha-context-settings .dsha-actions button')
      expect(resetAll?.textContent).toBe(zh.contextWindowResetAll)
      expect(resetAll?.disabled).toBe(false)
      await act(async () => resetAll?.click())
      expect(confirmMock).toHaveBeenCalledWith(zh.contextWindowResetAllConfirm)
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({
        contextWindowOverrides: { 'gpt-5.6-sol': null, 'gpt-5.4': null },
      })
      expect(resetAll?.disabled).toBe(true)
    } finally {
      await harness.teardown()
      window.confirm = originalConfirm
    }
  })

  it('contributes the tabbed subscription hub, composer quotas, and image toolview', () => {
    const injectedSlots: string[] = []
    const registrations: Array<Record<string, unknown>> = []
    const localeNamespaces: string[] = []
    const disposers: Array<() => void> = []
    // The host already occupies these tool names at priority 0. A keyed slot throws on a duplicate at the same priority and rolls back the whole client entry, so taking the row over needs a lower priority. The fake models that occupancy so a collision fails here.
    const occupied = new Map<string, number>([
      ['tool.call.toolview\0subagent', 0],
      ['tool.call.toolview\0subagent_fork', 0],
      ['tool.call.toolview\0list_subagent_models', 0],
    ])
    const ctx = {
      effect(factory: () => void | (() => void)) {
        const dispose = factory()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      locale: {
        register(ns: string) { localeNamespaces.push(ns); return () => undefined },
        bind() { return (key: keyof typeof zh) => zh[key] },
      },
      slots: {
        inject(name: string, callback: () => () => void) {
          injectedSlots.push(name)
          disposers.push(callback())
        },
        register(options: Record<string, unknown>) {
          const key = options.key
          if (typeof options.name === 'string' && typeof key === 'string') {
            const priority = typeof options.priority === 'number' ? options.priority : 0
            const slot = `${options.name}\0${key}`
            const occupant = occupied.get(slot)
            if (occupant === priority) {
              throw new Error(`keyed slot "${options.name}" already has an entry for key "${key}" at priority ${priority} (registered by details-toolview) — register at a different priority to shadow it (lowest renders)`)
            }
            occupied.set(slot, priority)
          }
          registrations.push(options)
          return () => undefined
        },
      },
    }

    apply(ctx as never)

    // Claude API registers dictionaries and its sheet only; the line has no quota badge.
    expect(localeNamespaces).toContain('dsh-claude-api')
    expect(localeNamespaces).toContain('dsh-doubao-work')
    expect(document.getElementById('dsh-claude-api-settings-style')).not.toBeNull()
    expect(registrations.some((registration) => registration.id === 'claude-api-quota')).toBe(false)
    expect(registrations.filter((registration) => registration.name === 'conversation.input.right'
      && String(registration.id).startsWith('claude'))).toEqual([expect.objectContaining({ id: 'claude-quota' })])

    expect(injectedSlots).toEqual([
      'settings.section',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.model.options',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'conversation.input.right',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'tool.call.toolview',
      'sidebar.right.tab.document',
      'conversation.session.panel.section',
      'tool.call.toolview',
      'sidebar.right.pane.tab',
      'sidebar.right.pane.tab.title',
      'conversation.session.panel.section',
      'settings.section',
      'conversation.session.panel.section',
      'conversation.session.panel.section.actions',
      'conversation.input.overlay',
    ])
    expect(registrations.filter((registration) => registration.name === 'settings.section')).toEqual([
      expect.objectContaining({ name: 'settings.section', id: 'subscription-hub', order: 45 }),
      expect.objectContaining({ name: 'settings.section', id: 'progress-updates', order: 150 }),
    ])
    const progressSessionSection = registrations.find((registration) =>
      registration.name === 'conversation.session.panel.section' && registration.id === SESSION_SECTION_ID)
    expect(progressSessionSection).toEqual(expect.objectContaining({
      name: 'conversation.session.panel.section',
      id: SESSION_SECTION_ID,
      order: 320,
      locale: 'dsh-progress-updates',
    }))
    expect(typeof progressSessionSection?.label).toBe('function')
    expect(registrations.filter((registration) => registration.name === 'conversation.input.right')).toEqual([
      expect.objectContaining({ name: 'conversation.input.right', id: 'codex-subscription-quota', order: 35 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'command-code-quota', order: 37 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'kimi-code-quota', order: 38 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'minimax-code-quota', order: 40 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'claude-quota', order: 41 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'glm-coding-plan-quota', order: 42 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'step-code-quota', order: 43 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'cline-pass-quota', order: 44 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'qoder-quota', order: 45 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'opendesign-quota', order: 46 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'workbuddy-quota', order: 47 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'antigravity-acp-quota', order: 48 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'qianwen-token-plan-quota', order: 49 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'relayone-quota', order: 50 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'opencode-go-quota', order: 51 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'advisor-model', order: 52 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'advisor-effort', order: 53 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'copilot-quota', order: 54 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'volcengine-ark-quota', order: 55 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'qianfan-token-plan-quota', order: 56 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'longcat-quota', order: 57 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'xiaomi-mimo-quota', order: 58 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'tencent-tokenhub-quota', order: 59 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'alibaba-token-plan-quota', order: 60 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'opencode-zen-quota', order: 61 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'grok-quota', order: 62 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'codearts-quota', order: 63 }),
      expect.objectContaining({ name: 'conversation.input.right', id: 'vercel-token-pass-quota', order: 64 }),
    ])
    expect(registrations.filter((registration) => registration.name === 'conversation.input.model.options')).toEqual([
      expect.objectContaining({ name: 'conversation.input.model.options', id: 'compact-after-turn', locale: 'dsh-compact-after-turn' }),
    ])
    expect(registrations.filter((registration) => registration.name === 'conversation.input.overlay')).toEqual([
      expect.objectContaining({ name: 'conversation.input.overlay', id: 'minimax-video-form', order: 3 }),
    ])
    expect(registrations.filter((registration) => registration.name === 'tool.call.toolview')).toEqual([
      expect.objectContaining({ key: CODEX_IMAGE_TOOL_NAME }),
      expect.objectContaining({ key: 'minimax_generate_video' }),
      expect.objectContaining({ key: 'relayone_generate_image' }),
      expect.objectContaining({ key: 'relayone_generate_video' }),
      expect.objectContaining({ key: 'sub2api_generate_image' }),
      expect.objectContaining({ key: CODE_RUN_TOOL_NAME }),
      // The mandate card takes the whole row and keeps the rejection code.
      expect.objectContaining({ key: 'subagent' }),
      expect.objectContaining({ key: 'subagent_fork' }),
      expect.objectContaining({ key: 'list_subagent_models' }),
      expect.objectContaining({ key: 'progress_update' }),
    ])
    // Priority must stay below the host's occupied keys, or the whole client plugin rolls back.
    expect(registrations.filter((registration) => registration.name === 'tool.call.toolview'
      && (registration.key === 'subagent' || registration.key === 'subagent_fork' || registration.key === 'list_subagent_models'))).toEqual([
      expect.objectContaining({ key: 'subagent', priority: -10 }),
      expect.objectContaining({ key: 'subagent_fork', priority: -10 }),
      expect.objectContaining({ key: 'list_subagent_models', priority: -10 }),
    ])
    expect(document.querySelector('style[data-plugin="@eddyskywalker/dsh-chatgpt-subscription"]')).not.toBeNull()
    for (const dispose of disposers.reverse()) dispose()
  })

  it('hosts every subscription provider behind an overview hub in one settings page', async () => {
    const TAB_IDS = ['chatgpt', 'command-code', 'kimi-code', 'minimax-code', 'glm-coding-plan', 'claude', 'claude-api', 'ollama', 'step-code', 'cline-pass', 'qoder', 'opendesign', 'workbuddy', 'antigravity-acp', 'qianwen-token-plan', 'relayone', 'aws-quick', 'opencode-go', 'copilot', 'volcengine-ark', 'qianfan-token-plan', 'longcat', 'xiaomi-mimo', 'tencent-tokenhub', 'alibaba-token-plan', 'opencode-zen', 'grok', 'chatgpt-api', 'codearts', 'vercel-token-pass', 'composio', 'doubao-work'] as const
    const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT
    globalThis.IS_REACT_ACT_ENVIRONMENT = true
    const originalFetch = globalThis.fetch
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.startsWith('/api/dsh-chatgpt-subscription/hub/overview')) {
        return Response.json({ ok: true, value: {
          providers: TAB_IDS.map((id, index) => ({
            id,
            providerId: `${id}-provider`,
            canToggle: id !== 'ollama',
            enabled: true,
            accountCount: index % 3,
            authenticated: index % 3 > 0,
            enabledModelCount: id === 'chatgpt' ? 2 : null,
            totalModelCount: id === 'chatgpt' ? CODEX_MODEL_CATALOG.length : null,
          })),
        } })
      }
      // MiniMax Code mounts under its own prefix; a missing quota means the line exposes no usage endpoint.
      if (url.startsWith('/minimax-code/api/accounts')) {
        return Response.json({ ok: true, value: {
          accounts: [{
            id: 'acc_1',
            alias: 'mini@example.com',
            isPrimary: true,
            email: 'mini@example.com',
            removable: false,
          }],
          activeAccountId: 'acc_1',
          rotationStrategy: 'sequential',
        } })
      }
      if (url.startsWith('/minimax-code/api')) {
        return Response.json({ ok: true, value: {
          enabled: true,
          authenticated: false,
          account: null,
          region: 'cn',
          storage: { kind: 'minimax-native', path: '/tmp/minimax-auth.json' },
          models: [{
            id: 'MiniMax-M3',
            name: 'MiniMax M3',
            enabled: true,
            defaultContextWindow: 200_000,
            contextWindow: 200_000,
            defaultMaxTokens: 128_000,
            thinking: 'toggle',
            description: 'flagship',
          }],
          contextWindowOverrides: {},
          defaultReasoningEffort: null,
          serving: true,
          conflict: null,
          ownedByPlugin: false,
        } })
      }
      if (url.startsWith('/glm-coding-plan/api')) {
        // GLM mounts under its own prefix; one /status carries the whole card.
        return Response.json({ ok: true, value: {
          enabled: true,
          authenticated: false,
          hasCredentials: false,
          providerId: 'glm-coding-plan',
          storagePath: 'DPAPI: /tmp/glm-credentials.json.dpapi',
          region: 'cn',
          account: null,
          quota: null,
          lastFetchedAt: null,
          models: [],
          contextWindowOverrides: {},
          defaultReasoningEffort: null,
          login: { status: 'idle' },
          accounts: [],
          rotationStrategy: 'sequential',
          serving: true,
          conflict: null,
        } })
      }
      if (url.startsWith('/ollama/api')) {
        // Ollama uses the shared account card over an API-key pool plus a synced catalog.
        return Response.json({ ok: true, value: {
          pool: {
            accounts: [{ id: 'ok_1', alias: 'Ollama 账号 1', isPrimary: true }],
            activeAccountId: 'ok_1',
            rotationStrategy: 'sequential',
          },
          models: [{ id: 'gpt-oss:120b-cloud' }],
          usable: true,
          catalogSynced: true,
        } })
      }
      if (url.startsWith('/step-code/api')) {
        // Step Code has one /status carrying pool, models, quota, cache and login; signed out renders the empty branches, not a fake plan.
        return Response.json({ ok: true, value: {
          enabled: true,
          authenticated: false,
          hasCredentials: false,
          providerId: 'step-code',
          storagePath: 'DPAPI: /tmp/step-code-credentials.json.dpapi',
          profile: 'step_plan',
          account: null,
          quota: null,
          lastFetchedAt: null,
          models: [],
          contextWindowOverrides: {},
          defaultReasoningEffort: null,
          login: { status: 'idle' },
          accounts: [],
          rotationStrategy: 'sequential',
          cacheRequestParams: false,
          serving: true,
          conflict: null,
        } })
      }
      if (url.startsWith('/doubao-work/api/status')) {
        return Response.json({ ok: true, value: {
          providerId: 'doubao-work', enabled: true, authenticated: false, poolInstalled: true, serving: false, conflict: null,
          accounts: [], rotationStrategy: 'sequential', storagePath: '/tmp/doubao-work-credentials.json', models: [],
          enabledModelIds: null, contextWindowOverrides: {}, defaultReasoningEffort: null, quotaSupported: true,
          catalogSource: 'bundled', catalogFetchedAt: null, catalogRefreshing: false,
        } })
      }
      if (url.startsWith('/claude/api') || url.startsWith('/command-code/api') || url.startsWith('/kimi-code/api')) {
        return Response.json({ ok: true, value: {
          authenticated: false,
          account: null,
          quota: null,
          models: [],
          contextWindowOverrides: {},
          defaultReasoningEffort: '',
          authDirectory: '/tmp/auth',
          claudeCodeSignInAvailable: false,
          claudeCodePaths: [],
        } })
      }
      return Response.json({ ok: true, value: {
        authenticated: false,
        account: null,
        storage: { kind: 'memory', encrypted: false, available: true },
        login: { active: false, loginId: null, expiresAt: null },
        quota: { state: 'signed-out', buckets: [], credits: null, individualLimit: null, spendControlReached: null, resetCredits: null, fetchedAt: null, stale: false },
        preferences: {
          quickQuotaVisible: false,
          fastMode: false,
          outputVerbosity: null,
          reasoningSummary: null,
          visibleModelIds: ['gpt-5.6-sol'],
          searchProvider: 'dsh',
          contextWindowOverrides: {},
          writable: true,
        },
      } })
    })
    globalThis.fetch = fetchMock as typeof fetch
    const container = document.createElement('div')
    document.body.appendChild(container)
    const root = createRoot(container)
    const t = ((key: keyof typeof zh) => zh[key]) as never
    try {
      sessionStorage.removeItem('dsh-chatgpt-subscription:hub-view')
      await act(async () => root.render(createElement(ProviderHubSection, { t, close: () => undefined } as never)))

      // The opening screen is the overview: one card per provider in registry order, with no section underneath.
      const cards = [...container.querySelectorAll<HTMLElement>('.dsh-hub-card')]
      expect(cards.map((card) => card.querySelector('.dsh-hub-card-name')?.textContent)).toEqual(['ChatGPT', 'Command Code', 'Kimi Code', 'MiniMax Code', 'GLM（ZCode 账号）', 'Claude', 'Claude API', 'Ollama', 'Step Code（Step Plan 订阅）', 'Cline Pass', 'Qoder（订阅）', 'OpenDesign', 'WorkBuddy', 'Antigravity（ACP）', 'Qwen Token Plan（千问）', 'MOSBRIDGE', 'AWS Quick', 'OpenCode Go（订阅）', 'GitHub Copilot（订阅）', '火山方舟（Ark 套餐）', '千帆 Token Plan（百度）', 'LongCat', 'Xiaomi MiMo Token Plan（小米）', '腾讯 TokenHub（Token Plan）', '阿里云百炼（Token Plan）', 'Grok（SuperGrok / API Key）', 'OpenCode Zen', 'ChatGPT API', '华为云 CodeArts（码道）', 'Vercel Token Pass', 'Composio Sandbox（实验）', '豆包工作'])
      // New cards carry the vendor's own artwork, not a monogram: a letter beside real marks reads as unfinished.
      for (const id of ['copilot', 'volcengine-ark', 'qianfan-token-plan', 'longcat', 'xiaomi-mimo', 'tencent-tokenhub', 'alibaba-token-plan', 'opencode-zen', 'grok', 'codearts', 'vercel-token-pass', 'composio', 'doubao-work'] as const) {
        const src = PROVIDER_BRANDS[id].image?.src ?? ''
        expect(src.startsWith('data:image/svg+xml;base64,') || src.startsWith('data:image/x-icon;base64,') || src.startsWith('data:image/png;base64,')).toBe(true)
      }
      for (const id of ['copilot', 'volcengine-ark', 'doubao-work'] as const) {
        expect((PROVIDER_BRANDS[id] as { monogram?: string }).monogram).toBeUndefined()
      }
      expect(container.querySelector('.dsh-hub-detail')).toBeNull()
      expect(container.querySelector('#dsh-codex-title')).toBeNull()
      // Every toggleable line renders a switch; Ollama has no host switch, while Step Code posts enabled to its own /settings.
      expect(container.querySelectorAll('.dsh-hub-card [role="switch"]')).toHaveLength(31)
      const ollamaCard = cards.find((card) => card.textContent?.includes('Ollama'))!
      expect(ollamaCard.querySelector('[role="switch"]')).toBeNull()
      // Annotations carry the account count from the aggregated overview.
      expect(cards[1]?.textContent).toContain('1 个账号')

      // The newly appended Doubao Work card opens its own section and status route.
      fetchMock.mockClear()
      const doubaoCard = container.querySelector<HTMLElement>('.dsh-hub-card[data-id="doubao-work"]')
      expect(doubaoCard).not.toBeNull()
      expect(doubaoCard?.getAttribute('data-enabled')).toBe('true')
      await act(async () => { doubaoCard?.click() })
      expect(Boolean(container.querySelector('.dsh-hub-overview')), 'Doubao Work card').toBe(false)
      expect(container.querySelector('.dsh-hub-detail .dsha-page')).not.toBeNull()
      expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith('/doubao-work/api/status'))).toBe(true)
      await act(async () => { container.querySelector<HTMLButtonElement>('.dsh-hub-back')?.click() })
      expect(container.querySelector('.dsh-hub-overview')).not.toBeNull()

      // Drilling in unmounts the overview and mounts that line's section under the back bar.
      for (const [index, apiPrefix] of [[1, '/command-code/api/status'], [2, '/kimi-code/api/status'], [3, '/minimax-code/api/status'], [4, '/glm-coding-plan/api/status'], [5, '/claude/api/status']] as const) {
        const id: string = TAB_IDS[index]
        fetchMock.mockClear()
        await act(async () => { container.querySelectorAll<HTMLElement>('.dsh-hub-card')[index]?.click() })
        expect(Boolean(container.querySelector('.dsh-hub-overview')), `card index ${index}`).toBe(false)
        expect(container.querySelector('.dsh-hub-detail .dsha-page')).not.toBeNull()
        expect(container.querySelector('.dsh-hub-backbar-name')?.textContent?.length).toBeGreaterThan(0)
        expect(fetchMock.mock.calls.some((call) => String(call[0]).startsWith(apiPrefix))).toBe(true)
        await act(async () => { container.querySelector<HTMLButtonElement>('.dsh-hub-back')?.click() })
        expect(container.querySelector('.dsh-hub-overview')).not.toBeNull()
        expect(container.querySelector('.dsh-hub-detail')).toBeNull()
      }

      // The ChatGPT card mounts the one section with its own page-level header.
      fetchMock.mockClear()
      await act(async () => { container.querySelectorAll<HTMLElement>('.dsh-hub-card')[0]?.click() })
      expect(container.querySelector('.dsh-hub-detail .dsha-page')).not.toBeNull()
      expect(container.querySelector('#dsh-codex-title')).not.toBeNull()
      expect(container.querySelector('.dsh-hub-detail .dsha-grouphead')?.textContent).toContain(zh.accountPool)
      await act(async () => { container.querySelector<HTMLButtonElement>('.dsh-hub-back')?.click() })

      // The MiniMax detail must use its own dictionary, not the hub's ChatGPT-bound seat: wrong keys render as literal names or ChatGPT wording.
      await act(async () => { container.querySelectorAll<HTMLElement>('.dsh-hub-card')[3]?.click() })
      const minimaxText = container.querySelector('.dsh-hub-detail .dsha-page')?.textContent ?? ''
      expect(minimaxText).not.toContain('使用 ChatGPT 登录')
      expect(minimaxText).not.toContain(zh.signIn)
      // A literal key would appear as a camelCase word with no CJK context.
      for (const key of ['pageDesc', 'accountLabel', 'storagePath', 'quotaSection', 'regionCn']) {
        expect(minimaxText).not.toContain(key)
      }
      expect(minimaxText).toContain('MiniMax Code')
      await act(async () => { container.querySelector<HTMLButtonElement>('.dsh-hub-back')?.click() })

      // The last detail page survives a settings-page remount.
      await act(async () => { container.querySelectorAll<HTMLElement>('.dsh-hub-card')[5]?.click() })
      expect(container.querySelector('.dsh-hub-backbar-name')?.textContent).toBe('Claude')
      await act(async () => root.unmount())
      const remountRoot = createRoot(container)
      await act(async () => remountRoot.render(createElement(ProviderHubSection, { t, close: () => undefined } as never)))
      expect(container.querySelector('.dsh-hub-backbar-name')?.textContent).toBe('Claude')
      expect(container.querySelector('.dsh-hub-detail .dsha-page')).not.toBeNull()
      await act(async () => remountRoot.unmount())
    } finally {
      await act(async () => { try { root.unmount() } catch { /* already unmounted */ } })
      container.remove()
      globalThis.fetch = originalFetch
      globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment
    }
  })

  it('safely mounts in a real Cordis Context with strict inject checks', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const rootCtx = new Context()
    rootCtx.provide('slots', {
      inject: () => () => undefined,
      register: () => () => undefined,
    })
    rootCtx.provide('locale', {
      register: () => () => undefined,
      bind: () => (key: string) => key,
    })
    rootCtx.provide('modelDirectories', {
      directoryFor: () => ({ store: {}, load: async () => {} }),
    })
    rootCtx.provide('conversation', {
      resolveImage: async () => '',
    })
    rootCtx.provide('sessions', {} as any)
    rootCtx.provide('remote', { session: {} } as any)
    rootCtx.provide('remote.session', {} as any)

    const errors: unknown[] = []
    ;(rootCtx as any).on('internal/error', (err: unknown) => { errors.push(err) })
    const fiber = rootCtx.plugin({
      inject,
      apply,
    })
    await fiber
    expect(errors).toEqual([])
    expect(fiber.state).toBe(2)
  })

  it('activates cleanly in a real Cordis Context when optional services (commandUi, remote.workspaceFiles, documentPreviews) are guarded Cordis Services', async () => {
    const { Context, Service } = await import('@deepseek-ai/cordis')
    const rootCtx = new Context()
    const errors: unknown[] = []
    ;(rootCtx as any).on('internal/error', (err: unknown) => { errors.push(err) })

    const slotRegistrations: Array<Record<string, unknown>> = []
    rootCtx.provide('slots', {
      inject: (_name: string, cb: () => () => void) => cb(),
      register: (options: Record<string, unknown>) => {
        slotRegistrations.push(options)
        return () => undefined
      },
    })
    rootCtx.provide('locale', {
      register: () => () => undefined,
      bind: () => (key: string) => key,
    })
    rootCtx.provide('modelDirectories', {
      directoryFor: () => ({ store: {}, load: async () => {} }),
    })
    rootCtx.provide('conversation', {
      resolveImage: async () => '',
    })
    rootCtx.provide('sessions', {} as any)

    class MockRemoteService extends Service {
      constructor(ctx: any) {
        super(ctx, 'remote')
      }
    }
    class MockRemoteSessionService extends Service {
      constructor(ctx: any) {
        super(ctx, 'remote.session')
      }
    }
    class MockWorkspaceFilesService extends Service {
      constructor(ctx: any) {
        super(ctx, 'remote.workspaceFiles')
      }
      async readBytes(_sessionId: string, _path: string) {
        // The remote call does not throw: success is `{ ok: true, value }` with bytes in `value.data`.
        return { ok: true as const, value: { data: new Uint8Array([1, 2, 3, 4]) } }
      }
    }
    const registeredCommands: unknown[] = []
    class MockCommandUiService extends Service {
      constructor(ctx: any) {
        super(ctx, 'commandUi')
      }
      register(contribution: unknown) {
        registeredCommands.push(contribution)
        return () => undefined
      }
    }
    const registeredPreviews: unknown[] = []
    class MockDocumentPreviewsService extends Service {
      constructor(ctx: any) {
        super(ctx, 'documentPreviews')
      }
      register(definition: unknown) {
        registeredPreviews.push(definition)
        return () => undefined
      }
    }

    await rootCtx.plugin(MockRemoteService)
    await rootCtx.plugin(MockRemoteSessionService)
    await rootCtx.plugin(MockWorkspaceFilesService)
    await rootCtx.plugin(MockCommandUiService)

    const fiber = rootCtx.plugin({
      inject,
      apply,
    })
    await fiber

    // Regression guard: an uninjected property read on real Cordis throws inside apply and leaves the fiber FAILED, failing bootClient.
    expect(errors).toEqual([])
    expect(fiber.state).toBe(2)
    expect(registeredCommands).toHaveLength(1)

    // `documentPreviews` usually activates after this plugin, and late mounting must still register the video preview definition.
    await rootCtx.plugin(MockDocumentPreviewsService)
    expect(registeredPreviews).toHaveLength(1)

    // Resolve `remote.workspaceFiles` without tripping Cordis's property guard; the tool card reads the file itself.
    const toolEntry = slotRegistrations.find(
      (entry) => entry.name === 'tool.call.toolview' && entry.key === 'minimax_generate_video',
    ) as { inject?: (sessionId: string) => { readVideo: (sessionId: string, path: string, signal?: AbortSignal) => Promise<Uint8Array> } } | undefined
    expect(toolEntry?.inject).toBeTypeOf('function')
    const { readVideo } = toolEntry!.inject!('s1')
    await expect(readVideo('s1', '/tmp/clip.mp4')).resolves.toEqual(new Uint8Array([1, 2, 3, 4]))

    // The sidebar body reads nothing: the host already read the file and hands bytes through the keyed slot's `content`.
    const docEntry = slotRegistrations.find(
      (entry) => entry.name === 'sidebar.right.tab.document',
    ) as { inject?: () => unknown } | undefined
    expect(docEntry?.inject).toBeUndefined()
  })

  it('reads video bytes with WorkspaceLocation and hostId on DSH 0.4.0-alpha.2 without retrying too-large errors', async () => {
    const { Context, Service } = await import('@deepseek-ai/cordis')
    const rootCtx = new Context()
    const errors: unknown[] = []
    ;(rootCtx as any).on('internal/error', (err: unknown) => { errors.push(err) })

    const slotRegistrations: Array<Record<string, unknown>> = []
    rootCtx.provide('slots', {
      inject: (_name: string, cb: () => () => void) => cb(),
      register: (options: Record<string, unknown>) => {
        slotRegistrations.push(options)
        return () => undefined
      },
    })
    rootCtx.provide('locale', {
      register: () => () => undefined,
      bind: () => (key: string) => key,
    })
    rootCtx.provide('modelDirectories', {
      directoryFor: () => ({ store: {}, load: async () => {} }),
    })
    rootCtx.provide('conversation', {
      resolveImage: async () => '',
    })
    rootCtx.provide('sessions', {
      binding: () => ({
        session: {
          executionWorkingDirectory: () => '/remote/ws',
          projections: {
            faceOf: (name: string) => name === 'workingDirectoryHost'
              ? { getSnapshot: () => ({ id: 'ssh-box', cwd: '/remote/ws' }) }
              : undefined,
          },
        },
      }),
    } as any)

    const seen: unknown[] = []
    class MockRemoteService extends Service {
      constructor(ctx: any) { super(ctx, 'remote') }
    }
    class MockRemoteSessionService extends Service {
      constructor(ctx: any) { super(ctx, 'remote.session') }
    }
    class MockLocationWorkspaceFilesService extends Service {
      constructor(ctx: any) { super(ctx, 'remote.workspaceFiles') }
      async readBytes(_sessionId: string, location: unknown) {
        seen.push(location)
        if (typeof location !== 'object' || location === null) {
          return { ok: false as const, error: { code: 'gateway/bad-request', message: 'expected location' } }
        }
        const { path } = location as { path?: string }
        if (path?.endsWith('huge.mp4')) {
          return { ok: false as const, error: { code: 'workspace-file/too-large', message: 'too large', details: { limit: 100 } } }
        }
        return { ok: true as const, value: { data: new Uint8Array([7, 8, 9]) } }
      }
    }

    await rootCtx.plugin(MockRemoteService)
    await rootCtx.plugin(MockRemoteSessionService)
    await rootCtx.plugin(MockLocationWorkspaceFilesService)

    const fiber = rootCtx.plugin({ inject, apply })
    await fiber
    expect(errors).toEqual([])
    expect(fiber.state).toBe(2)

    const toolEntry = slotRegistrations.find(
      (entry) => entry.name === 'tool.call.toolview' && entry.key === 'minimax_generate_video',
    ) as { inject?: (sessionId: string) => { readVideo: (sessionId: string, path: string, signal?: AbortSignal) => Promise<Uint8Array> } } | undefined
    const { readVideo } = toolEntry!.inject!('s-remote')
    await expect(readVideo('s-remote', 'clips/out.mp4')).resolves.toEqual(new Uint8Array([7, 8, 9]))
    expect(seen).toEqual([{ path: '/remote/ws/clips/out.mp4', hostId: 'ssh-box' }])

    await expect(readVideo('s-remote', 'clips/huge.mp4')).rejects.toMatchObject({ code: 'workspace-file/too-large' })
    expect(seen).toHaveLength(2)
  })

  it('allows accessing remote.session through client context inject', async () => {
    const { Context } = await import('@deepseek-ai/cordis')
    const rootCtx = new Context()
    rootCtx.provide('slots', {
      inject: () => () => undefined,
      register: () => () => undefined,
    })
    rootCtx.provide('locale', {
      register: () => () => undefined,
      bind: () => (key: string) => key,
    })
    rootCtx.provide('modelDirectories', {
      directoryFor: () => ({ store: {}, load: async () => {} }),
    })
    rootCtx.provide('conversation', {
      resolveImage: async () => '',
    })
    rootCtx.provide('sessions', {} as any)
    rootCtx.provide('remote', { session: {} } as any)
    rootCtx.provide('remote.session', {} as any)

    let capturedCtx: any
    await rootCtx.plugin({
      inject,
      apply(ctx) {
        capturedCtx = ctx
      },
    })

    expect(capturedCtx.remote.session).toBeDefined()
    expect(capturedCtx.sessions).toBeDefined()
  })

  it('allows modelDirectories.directoryFor to access remote.session without throwing', async () => {
    const { Context, Service } = await import('@deepseek-ai/cordis')
    const rootCtx = new Context()
    rootCtx.provide('slots', {
      inject: () => () => undefined,
      register: () => () => undefined,
    })
    rootCtx.provide('locale', {
      register: () => () => undefined,
      bind: () => (key: string) => key,
    })
    rootCtx.provide('conversation', {
      resolveImage: async () => '',
    })
    rootCtx.provide('sessions', {
      scope: () => ({}),
      binding: () => ({ session: { projections: { faceOf: () => ({}) } } }),
      subagentAddress: () => undefined,
    } as any)
    rootCtx.provide('remote', { session: { modelCatalog: async () => ({}) } } as any)
    rootCtx.provide('remote.session', { modelCatalog: async () => ({}) } as any)

    class MockModelDirectoryResolver extends Service {
      constructor(ctx: any) {
        super(ctx, 'modelDirectories')
      }
      directoryFor(sessionId: string) {
        const session = (this.ctx as any).remote.session
        return { session, store: {}, load: async () => {} }
      }
    }
    new MockModelDirectoryResolver(rootCtx)

    let capturedCtx: any
    await rootCtx.plugin({
      inject,
      apply(ctx) {
        capturedCtx = ctx
      },
    })

    expect(() => {
      const dir = capturedCtx.modelDirectories.directoryFor('test-session')
      expect(dir.session).toBeDefined()
    }).not.toThrow()
  })
})
