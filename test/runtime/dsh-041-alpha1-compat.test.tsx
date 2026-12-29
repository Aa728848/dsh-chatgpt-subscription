// @vitest-environment jsdom
import { act, createElement } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decodeVideoBytes, unwrapVideoBytes } from '../../src/client/providers/minimax-code/video-contract.ts'
import { BundleSettingsSection, SUBSCRIPTION_BUNDLE_NAME } from '../../src/client/features/bundle-settings/BundleSettingsSection.tsx'
import {
  DISPATCH_PRESET,
  DIRECT_PRESET,
  REVERSE_PRESET,
  SWARM_PRESET,
  TOOL_CUA_PACKAGE,
} from '../../src/host/runtime/presets/agent-preset.ts'
import { hasAdmittingInput } from '../../src/host/runtime/no-answer-resume/index.ts'
import { liveSubagentModelSelectionPreference } from '../../src/host/runtime/guards/subagent-model-authorization.ts'
import { SubagentSettingsController } from '../../src/client/features/subagent/subagent-card-controller.ts'

describe('DSH 0.4.0-rc.2 / 0.4.1-alpha.1 compatibility', () => {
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
  })

  it('passes Blob payloads through unwrapVideoBytes zero-copy while keeping Uint8Array and base64 support', () => {
    const blob = new Blob([new Uint8Array([1, 2, 3])], { type: 'video/mp4' })
    expect(decodeVideoBytes(blob)).toBe(blob)
    expect(unwrapVideoBytes({ ok: true, value: { data: blob } })).toBe(blob)
    const raw = new Uint8Array([4, 5, 6])
    expect(decodeVideoBytes(raw)).toBe(raw)
    expect(decodeVideoBytes(btoa('ok'))).toEqual(new Uint8Array([111, 107]))
  })

  it('declares tool-cua with exposedTool: cua in all four preset templates', () => {
    for (const preset of [DISPATCH_PRESET, REVERSE_PRESET, DIRECT_PRESET, SWARM_PRESET]) {
      const row = preset.plugins.find(item => item.id === 'tool-cua')
      expect(row?.name).toBe(TOOL_CUA_PACKAGE)
      expect((row?.config as { exposedTool?: string } | undefined)?.exposedTool).toBe('cua')
    }
  })

  it('detects active admitting projection entries without throwing on older hosts', () => {
    const agent = { id: 's1', session: { id: 's1' } }
    const ctxActive = {
      get: (name: string) => name === 'sessionProjections'
        ? { getProjections: () => ({ admitting: { active: true } }) }
        : undefined,
    }
    const ctxEmpty = {
      get: (name: string) => name === 'sessionProjections'
        ? { getProjections: () => ({ admitting: { items: [] } }) }
        : undefined,
    }
    expect(hasAdmittingInput(ctxActive, agent)).toBe(true)
    expect(hasAdmittingInput(ctxEmpty, agent)).toBe(false)
    expect(hasAdmittingInput({}, agent)).toBe(false)
  })

  it('forwards parentRoute to subagentModelSelection.allowedRoutes(parent)', () => {
    const allowedRoutes = vi.fn((parent?: { provider: string; model: string }) => (
      parent ? [parent] : []
    ))
    const pref = liveSubagentModelSelectionPreference(
      { allowedRoutes, defaultRoute: () => undefined },
      { provider: 'openai', model: 'gpt-5' },
    )
    expect(allowedRoutes).toHaveBeenCalledWith({ provider: 'openai', model: 'gpt-5' })
    expect(pref?.allowedModels).toEqual([{ provider: 'openai', model: 'gpt-5' }])
  })

  it('supports allowParentModel sync, defaultModel locking, and group bulk selection in SubagentSettingsController', async () => {
    const mutate = vi.fn(async (_ops: ReadonlyArray<{ op: string; path: readonly string[]; value?: unknown }>, _rev?: number) => true)
    let snapshot = {
      status: 'ready' as const,
      value: {
        enabled: true,
        allowedModels: [{ provider: 'p1', model: 'm2' }],
        allowParentModel: false,
        defaultModel: { provider: 'p1', model: 'm1' },
      },
      base: {},
      user: { allowParentModel: false },
      revision: 1,
      writable: true,
    }
    const controller = new SubagentSettingsController({
      modelSelection: {
        getSnapshot: () => snapshot,
        subscribe: () => () => {},
        mutate,
      },
      loadCatalog: async () => ({
        ok: true,
        groups: [{
          provider: 'p1',
          providerName: 'Provider 1',
          models: [
            { id: 'm1', name: 'Model 1' },
            { id: 'm2', name: 'Model 2' },
            { id: 'm3', name: 'Model 3' },
          ],
        }],
      }),
      loadPreferences: async () => ({ subagentDefaultModels: [{ provider: 'p1', model: 'm1' }, { provider: 'p1', model: 'm2' }] }),
      savePreferences: async () => {},
    })
    await Promise.resolve()
    await Promise.resolve()
    const actions = controller.inject()
    actions.toggleModel('p1/m1')
    expect(actions.store.getSnapshot().candidates.find(c => c.key === 'p1/m1')?.selected).toBe(true)
    actions.setProviderModelsSelected('p1', true)
    expect(actions.store.getSnapshot().candidates.every(c => c.selected)).toBe(true)
    actions.setProviderModelsSelected('p1', false)
    expect(actions.store.getSnapshot().candidates.find(c => c.key === 'p1/m1')?.selected).toBe(true)
    expect(actions.store.getSnapshot().candidates.find(c => c.key === 'p1/m2')?.selected).toBe(false)
    actions.toggleAllowParentModel()
    expect(actions.store.getSnapshot().allowParentModel).toBe(true)
    actions.save()
    await vi.waitFor(() => expect(mutate).toHaveBeenCalledTimes(1))
    const ops = mutate.mock.calls[0]?.[0]
    expect(ops).toContainEqual({ op: 'set', path: ['allowParentModel'], value: true })
    controller.dispose()
  })

  it('renders BundleSettingsSection only for this bundle', async () => {
    await act(async () => {
      root.render(createElement(BundleSettingsSection, { subject: { pkg: { name: 'other-bundle' } }, t: () => '订阅服务' }))
    })
    expect(container.textContent).toBe('')
    await act(async () => {
      root.render(createElement(BundleSettingsSection, { subject: { pkg: { name: SUBSCRIPTION_BUNDLE_NAME } }, t: () => '订阅服务' }))
    })
    expect(container.textContent).toContain('多线路订阅中枢')
  })
})
