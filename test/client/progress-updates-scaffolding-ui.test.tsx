// @vitest-environment jsdom
/**
 * Progress Updates settings UI: verifies the new two-level grouped subpages
 * ("Scaffolding & Runtime Meter", "Context Inspector & Milestone Compaction")
 * plus the all-provider cache warmup toggle and zh/en/ru locale parity.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { ProgressUpdatesSettingsSection } from '../../src/client/features/progress-updates/settings-section.tsx'
import type { ProgressSettingsForm, ProgressUpdatesSettingsValues } from '../../src/client/features/progress-updates/settings-binding.ts'
import { en, zh } from '../../src/client/features/progress-updates/locales.ts'
import { dictionary as ru } from '../../src/client/locales-ru/progress-updates.ts'
import type { ContextBreakdownResponseDto } from '../../src/shared/runtime-meter.ts'
import type { CompactAfterTurnStateDto, CompactAfterTurnUpdateDto } from '../../src/shared/compact-after-turn.ts'

declare global {
  // eslint-disable-next-line no-var
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined
}

let container: HTMLDivElement
let root: ReturnType<typeof createRoot>

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.appendChild(container)
  root = createRoot(container)
})

afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
  vi.restoreAllMocks()
})

function fakeForm(initial: Partial<ProgressUpdatesSettingsValues> = {}): ProgressSettingsForm & { writes: Array<[string, unknown]> } {
  const writes: Array<[string, unknown]> = []
  let snapshot = {
    status: 'ready' as const,
    value: initial,
    base: undefined,
    user: undefined,
    revision: 1,
    writable: true,
  }
  const listeners = new Set<() => void>()
  return {
    writes,
    getSnapshot: () => snapshot as never,
    subscribe: (listener) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set: async (field, next) => {
      writes.push([field, next])
      snapshot = { ...snapshot, value: { ...snapshot.value, [field]: next } }
      for (const listener of Array.from(listeners)) listener()
      return true
    },
    dispose: () => { listeners.clear() },
  }
}

const SAMPLE_BREAKDOWN: ContextBreakdownResponseDto = {
  selectedSessionId: 'sess-alpha',
  sessions: [
    {
      sessionId: 'sess-alpha',
      title: '架构优化任务',
      provider: 'claude',
      model: 'claude-opus-5-5',
      estimatedContextTokens: 64_000,
      contextWindow: 200_000,
      contextPercent: 32,
      cacheHitRatio: 0.94,
      compactPhase: 'off',
      updatedAt: 1000,
    },
  ],
  selected: {
    summary: {
      sessionId: 'sess-alpha',
      title: '架构优化任务',
      provider: 'claude',
      model: 'claude-opus-5-5',
      capabilityTier: 'frontier',
      estimatedContextTokens: 64_000,
      contextWindow: 200_000,
      contextPercent: 32,
      reservedOutputTokens: 64_000,
      compactionCeiling: 70_464,
      compactionPercent: 91,
      cacheHitRatio: 0.94,
      watermarkStatus: 'soft-milestone',
      compactPhase: 'off',
      updatedAt: 1000,
    },
    buckets: [
      { kind: 'system', estimatedTokens: 8_000, chars: 24_000, share: 0.125 },
      { kind: 'conversation', estimatedTokens: 20_000, chars: 64_000, share: 0.3125 },
      { kind: 'tool-results', estimatedTokens: 32_000, chars: 102_400, share: 0.5 },
      { kind: 'images', estimatedTokens: 4_000, chars: 12_000, share: 0.0625 },
    ],
    topTools: [
      { toolName: 'code_run', target: 'npm test', estimatedTokens: 18_000, chars: 57_600, seq: 14 },
      { toolName: 'read', target: 'src/index.ts', estimatedTokens: 9_200, chars: 29_440, seq: 9 },
    ],
    totalEstimatedTokens: 64_000,
    eventCount: 22,
  },
}

describe('进展更新一级 + 二级分组 UI', () => {
  it('一级页面按组展示脚手架与度量、上下文透视入口，点击进入二级页并可读写与返回', async () => {
    const form = fakeForm()
    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, {
        openPanel: () => {},
        close: () => {},
        settings: form,
      }))
    })

    // Level 1 cards exist, detail pages are closed.
    expect(container.querySelector('[data-dsh-part="settings-row-scaffolding-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-row-context-inspector-group"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-scaffolding-detail"]')).toBeNull()

    // Open Level 2: Scaffolding & Runtime Meter.
    const openScaffolding = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-scaffolding-configure"]')!
    await act(async () => { openScaffolding.click() })
    expect(container.querySelector('[data-dsh-part="settings-scaffolding-detail"]')).not.toBeNull()

    const modeSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-scaffolding-mode"]')!
    const meterSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-runtime-meter"]')!
    const pollSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-polling-loop-guard-switch"]')!

    expect(modeSelect.value).toBe('adaptive')
    expect(meterSelect.value).toBe('auto')
    expect(pollSwitch.getAttribute('aria-checked')).toBe('true')

    await act(async () => {
      modeSelect.value = 'minimal'
      modeSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => {
      meterSelect.value = 'always'
      meterSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { pollSwitch.click() })

    expect(form.writes).toEqual([
      ['scaffoldingMode', 'minimal'],
      ['runtimeMeter', 'always'],
      ['pollingLoopGuard', false],
    ])

    // Return to Level 1 and open Cache detail to toggle cacheWarmupAllProviders.
    const back = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-scaffolding-back"]')!
    await act(async () => { back.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-scaffolding-group"]')).not.toBeNull()

    const openCache = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-configure"]')!
    await act(async () => { openCache.click() })
    const allProvidersSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-warmup-all-providers-switch"]')!
    const softRatioSelect = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-compact-soft-ratio"]')!
    const beforeExpirySwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-compact-before-cache-expiry-switch"]')!
    const deferredBatchSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-deferred-batch-pruning-switch"]')!
    const skipWarmRouteSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-compaction-route-skip-warm-cache-switch"]')!
    const rollingSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-rolling-compaction-switch"]')!

    expect(allProvidersSwitch.getAttribute('aria-checked')).toBe('true')
    expect(softRatioSelect.value).toBe('0.6')
    expect(beforeExpirySwitch.getAttribute('aria-checked')).toBe('true')
    expect(deferredBatchSwitch.getAttribute('aria-checked')).toBe('false')
    expect(skipWarmRouteSwitch.getAttribute('aria-checked')).toBe('true')
    // Older profiles omit the key; it must read as on, like the host default.
    expect(rollingSwitch.getAttribute('aria-checked')).toBe('true')
    expect(rollingSwitch.getAttribute('aria-label')).toBe(zh.settingsRollingCompactionName)

    await act(async () => { allProvidersSwitch.click() })
    await act(async () => {
      softRatioSelect.value = '0.7'
      softRatioSelect.dispatchEvent(new Event('change', { bubbles: true }))
    })
    await act(async () => { beforeExpirySwitch.click() })
    await act(async () => { deferredBatchSwitch.click() })
    await act(async () => { skipWarmRouteSwitch.click() })
    await act(async () => { rollingSwitch.click() })
    expect(rollingSwitch.getAttribute('aria-checked')).toBe('false')
    await act(async () => { rollingSwitch.click() })

    expect(form.writes.slice(-7, -2)).toEqual([
      ['cacheWarmupAllProviders', false],
      ['compactSoftRatio', 0.7],
      ['compactBeforeCacheExpiry', false],
      ['deferredBatchPruning', true],
      ['compactionRouteSkipWarmCache', false],
    ])
    expect(form.writes.slice(-2)).toEqual([
      ['rollingCompaction', false],
      ['rollingCompaction', true],
    ])
  })

  it('滚动压缩开关读取已保存的关闭值', async () => {
    const form = fakeForm({ rollingCompaction: false })
    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, { openPanel: () => {}, close: () => {}, settings: form }))
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-configure"]')!.click() })
    const rollingSwitch = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-rolling-compaction-switch"]')!
    expect(rollingSwitch.getAttribute('aria-checked')).toBe('false')
    await act(async () => { rollingSwitch.click() })
    expect(form.writes).toEqual([['rollingCompaction', true]])
  })

  describe('压缩决策模式', () => {
    const openCacheDetail = async (form: ProgressSettingsForm): Promise<HTMLSelectElement> => {
      // A fresh root per form: the open subpage is component state and would survive a re-render.
      await act(async () => root.unmount())
      root = createRoot(container)
      await act(async () => {
        root.render(createElement(ProgressUpdatesSettingsSection, { openPanel: () => {}, close: () => {}, settings: form }))
      })
      await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-cache-configure"]')!.click() })
      return container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-compact-decision-mode"]')!
    }

    it('紧跟软水位行展示，缺省读作智能协同，切换即时保存', async () => {
      const form = fakeForm()
      const select = await openCacheDetail(form)
      const row = container.querySelector('[data-dsh-part="settings-row-compact-decision-mode"]')!
      expect(container.querySelector('[data-dsh-part="settings-row-compact-soft-ratio"]')!.nextElementSibling).toBe(row)
      expect(select.getAttribute('aria-label')).toBe(zh.settingsCompactDecisionModeName)
      expect(row.textContent).toContain(zh.settingsCompactDecisionModeNote)
      expect(select.disabled).toBe(false)
      expect(select.value).toBe('cooperative')
      expect(Array.from(select.options).map((option) => [option.value, option.textContent])).toEqual([
        ['conservative', zh.settingsCompactDecisionModeConservative],
        ['cooperative', zh.settingsCompactDecisionModeCooperative],
        ['aggressive', zh.settingsCompactDecisionModeAggressive],
      ])

      for (const next of ['aggressive', 'conservative', 'cooperative'] as const) {
        await act(async () => {
          select.value = next
          select.dispatchEvent(new Event('change', { bubbles: true }))
        })
        expect(select.value).toBe(next)
      }
      expect(form.writes).toEqual([
        ['compactDecisionMode', 'aggressive'],
        ['compactDecisionMode', 'conservative'],
        ['compactDecisionMode', 'cooperative'],
      ])
    })

    it('读取已保存的模式，未知值回落为智能协同', async () => {
      expect((await openCacheDetail(fakeForm({ compactDecisionMode: 'conservative' }))).value).toBe('conservative')
      expect((await openCacheDetail(fakeForm({ compactDecisionMode: 'aggressive' }))).value).toBe('aggressive')
      expect((await openCacheDetail(fakeForm({ compactDecisionMode: 'bogus' as never }))).value).toBe('cooperative')
    })

    it('保存被拒绝时在该行显示失败提示', async () => {
      const form = fakeForm()
      form.set = async (field, next) => {
        form.writes.push([field, next])
        return false
      }
      const select = await openCacheDetail(form)
      await act(async () => {
        select.value = 'aggressive'
        select.dispatchEvent(new Event('change', { bubbles: true }))
      })
      expect(form.writes).toEqual([['compactDecisionMode', 'aggressive']])
      const row = container.querySelector('[data-dsh-part="settings-row-compact-decision-mode"]')!
      expect(row.textContent).toContain(zh.settingsSaveFailed)
      expect(row.textContent).not.toContain(zh.settingsCompactDecisionModeNote)
    })

    it('设置不可写时只读展示', async () => {
      const form = fakeForm({ compactDecisionMode: 'aggressive' })
      // useSyncExternalStore needs a stable snapshot reference.
      const frozen = { ...form.getSnapshot(), writable: false }
      const readOnly: ProgressSettingsForm = { ...form, getSnapshot: () => frozen }
      const select = await openCacheDetail(readOnly)
      expect(select.value).toBe('aggressive')
      expect(select.disabled).toBe(true)
    })

    it('三语文案齐备且不泄露字段名', () => {
      const keys = [
        'settingsCompactDecisionModeName',
        'settingsCompactDecisionModeNote',
        'settingsCompactDecisionModeConservative',
        'settingsCompactDecisionModeCooperative',
        'settingsCompactDecisionModeAggressive',
      ] as const
      for (const dict of [zh, en, ru]) {
        for (const key of keys) {
          expect(dict[key].trim().length).toBeGreaterThan(0)
          expect(dict[key]).not.toContain('compactDecisionMode')
        }
      }
    })
  })

  async function openInspectorWith(response: ContextBreakdownResponseDto): Promise<void> {
    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, {
        openPanel: () => {},
        close: () => {},
        settings: fakeForm(),
        loadContextBreakdown: async () => response,
      }))
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-context-inspector-configure"]')!.click() })
  }

  const part = (name: string): string | null | undefined =>
    container.querySelector(`[data-dsh-part="${name}"]`)?.textContent

  it('上下文透视展示滚动压缩的本地测得效果与节省比例', async () => {
    await openInspectorWith({
      ...SAMPLE_BREAKDOWN,
      selected: {
        ...SAMPLE_BREAKDOWN.selected!,
        compactionStats: {
          count: 3,
          rollingCount: 2,
          lastInputTokens: 40_000,
          lastSummaryTokens: 4_000,
          lastRetainedTokens: 12_000,
          lastIntervalMs: 754_000,
        },
      },
    })
    const section = container.querySelector('[data-dsh-part="settings-context-compaction-stats"]')!
    expect(section).not.toBeNull()
    const titleId = section.getAttribute('aria-labelledby')!
    expect(document.getElementById(titleId)?.textContent).toBe(zh.settingsContextCompactionStatsTitle)
    expect(part('settings-context-compaction-count')).toBe('3 · 滚动 2')
    expect(part('settings-context-compaction-last')).toBe('40.0k → 4.0k')
    expect(part('settings-context-compaction-saved')).toBe('90%')
    expect(part('settings-context-compaction-retained')).toBe('12.0k')
    expect(part('settings-context-compaction-interval')).toBe('13m')
  })

  it('常规压缩显示为常规，无间隔时不显示间隔', async () => {
    await openInspectorWith({
      ...SAMPLE_BREAKDOWN,
      selected: {
        ...SAMPLE_BREAKDOWN.selected!,
        compactionStats: { count: 1, rollingCount: 0, lastInputTokens: 30_000, lastSummaryTokens: 3_000, lastRetainedTokens: 0 },
      },
    })
    expect(part('settings-context-compaction-retained')).toBe(zh.settingsContextCompactionRegular)
    expect(container.querySelector('[data-dsh-part="settings-context-compaction-interval"]')).toBeNull()
  })

  it('旧版宿主无统计或统计无效时不显示压缩效果', async () => {
    await openInspectorWith(SAMPLE_BREAKDOWN)
    expect(container.querySelector('[data-dsh-part="settings-context-body"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-context-compaction-stats"]')).toBeNull()

    await act(async () => root.unmount())
    root = createRoot(container)
    await openInspectorWith({
      ...SAMPLE_BREAKDOWN,
      selected: {
        ...SAMPLE_BREAKDOWN.selected!,
        compactionStats: { count: Number.NaN, rollingCount: 0, lastInputTokens: 0, lastSummaryTokens: 0, lastRetainedTokens: 0 },
      },
    })
    expect(container.querySelector('[data-dsh-part="settings-context-compaction-stats"]')).toBeNull()
    expect(container.textContent).not.toContain('NaN')
  })

  it('压缩次数有效但摘要量无效时整体隐藏，不显示虚假节省', async () => {
    const invalidSummaries: unknown[] = [undefined, 0, Number.NaN, 1.5, 40_000, 50_000]
    for (const lastSummaryTokens of invalidSummaries) {
      await act(async () => root.unmount())
      root = createRoot(container)
      await openInspectorWith({
        ...SAMPLE_BREAKDOWN,
        selected: {
          ...SAMPLE_BREAKDOWN.selected!,
          compactionStats: { count: 2, rollingCount: 1, lastInputTokens: 40_000, lastSummaryTokens, lastRetainedTokens: 0 } as never,
        },
      })
      expect(container.querySelector('[data-dsh-part="settings-context-compaction-stats"]')).toBeNull()
      expect(container.textContent).not.toContain('100%')
    }
  })

  it('上下文透视二级页展示分桶占比、缓存命中、Top 工具并支持里程碑压缩预约与取消', async () => {
    const form = fakeForm()
    const updates: CompactAfterTurnUpdateDto[] = []
    const loadContextBreakdown = vi.fn(async () => SAMPLE_BREAKDOWN)
    const updateCompactAfterTurn = vi.fn(async (payload: CompactAfterTurnUpdateDto): Promise<CompactAfterTurnStateDto> => {
      updates.push(payload)
      return {
        sessionId: payload.sessionId,
        phase: payload.armed ? 'armed' : 'off',
        available: true,
        last: null,
        ...(payload.armed && payload.handoffNotes ? { handoffNotes: payload.handoffNotes } : {}),
      }
    })

    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, {
        openPanel: () => {},
        close: () => {},
        settings: form,
        loadContextBreakdown,
        updateCompactAfterTurn,
      }))
    })

    const openInspector = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-context-inspector-configure"]')!
    await act(async () => { openInspector.click() })

    expect(container.querySelector('[data-dsh-part="settings-context-inspector-detail"]')).not.toBeNull()
    expect(loadContextBreakdown).toHaveBeenCalledTimes(1)
    expect(container.querySelector('[data-dsh-part="settings-context-total"]')?.textContent).toContain('64.0k / 70.5k (91%)')
    expect(container.querySelector('[data-dsh-part="settings-context-total"]')?.textContent).toContain('200k')
    expect(container.querySelector('[data-dsh-part="settings-context-cache"]')?.textContent).toContain('94%')
    expect(container.querySelector('[data-dsh-part="settings-context-tier"]')?.textContent).toBe(zh.settingsContextTierFrontier)
    expect(container.querySelector('[data-dsh-part="settings-context-watermark"]')?.textContent).toBe(zh.settingsContextWatermarkSoft)
    expect(container.querySelectorAll('[data-dsh-part="settings-context-top-tools"] li')).toHaveLength(2)

    const textarea = container.querySelector<HTMLTextAreaElement>('[data-dsh-part="settings-context-handoff-input"]')!
    const armButton = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-context-compact-arm"]')!
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!
      setter.call(textarea, '保留 src/index.ts 变更与未完验证项')
      textarea.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await act(async () => { armButton.click() })

    expect(updates).toEqual([{
      sessionId: 'sess-alpha',
      armed: true,
      handoffNotes: '保留 src/index.ts 变更与未完验证项',
    }])
    expect(container.querySelector('[data-dsh-part="settings-context-compact-phase"]')?.textContent)
      .toContain(zh.settingsContextCompactStatusArmed)

    const cancelButton = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-context-compact-cancel"]')!
    await act(async () => { cancelButton.click() })
    expect(updates[1]).toEqual({ sessionId: 'sess-alpha', armed: false, handoffNotes: '' })

    const back = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-context-inspector-back"]')!
    await act(async () => { back.click() })
    expect(container.querySelector('[data-dsh-part="settings-row-context-inspector-group"]')).not.toBeNull()
  })

  it('zh / en / ru 三语词典键完全对齐且无空值', () => {
    const zhKeys = Object.keys(zh).sort()
    expect(Object.keys(en).sort()).toEqual(zhKeys)
    expect(Object.keys(ru).sort()).toEqual(zhKeys)
    for (const key of zhKeys) {
      expect((zh as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
      expect((en as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
      expect((ru as Record<string, string>)[key]!.trim().length).toBeGreaterThan(0)
    }
  })
})
