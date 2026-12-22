// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, createElement } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { ProgressUpdatesSettingsSection } from '../../src/client/features/progress-updates/settings-section.tsx'
import type { ProgressSettingsForm } from '../../src/client/features/progress-updates/settings-binding.ts'
import type { PoolStorageDto } from '../../src/shared/contracts.ts'

declare global { var IS_REACT_ACT_ENVIRONMENT: boolean | undefined }

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  globalThis.IS_REACT_ACT_ENVIRONMENT = undefined
  vi.restoreAllMocks()
})

function form(): ProgressSettingsForm {
  const snapshot = { status: 'ready' as const, value: {}, base: undefined, user: undefined, revision: 1, writable: true }
  return {
    getSnapshot: () => snapshot as never,
    subscribe: () => () => {},
    set: async () => true,
    dispose: () => {},
  }
}

describe('运行增强的全局凭据存储设置', () => {
  it('展示实际后端并把切换到 DSH 凭据库保存到宿主接口', async () => {
    let current: PoolStorageDto = { mode: 'keyring', backend: 'keyring', encrypted: true }
    const load = vi.fn(async () => current)
    const update = vi.fn(async (mode: 'keyring' | 'credentials') => {
      current = mode === 'credentials'
        ? { mode, backend: 'credentials', encrypted: false }
        : { mode, backend: 'keyring', encrypted: true }
      return current
    })
    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, {
        openPanel: () => {}, close: () => {}, settings: form(), loadCredentialStorage: load, updateCredentialStorage: update,
      }))
    })
    await act(async () => {})
    expect(container.querySelector('[data-dsh-part="settings-row-credential-storage-group"]')?.textContent).toContain('桌面密钥环')
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-detail"]')).toBeNull()

    const open = container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-credential-storage-configure"]')!
    await act(async () => { open.click() })
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-detail"]')).not.toBeNull()
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-effective"]')?.textContent).toContain('Secret Service')
    const select = container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-credential-storage-select"]')!
    expect(select.value).toBe('keyring')

    await act(async () => {
      select.value = 'credentials'
      select.dispatchEvent(new Event('change', { bubbles: true }))
      await Promise.resolve()
    })
    expect(update).toHaveBeenCalledWith('credentials')
    expect(select.value).toBe('credentials')
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-option-hint"]')?.textContent).toContain('Linux')
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-effective"]')?.textContent).toContain('DSH 凭据库')
    expect(load.mock.calls.length).toBeGreaterThanOrEqual(2)
  })

  it('宿主缺少凭据服务时提示不可用并保留当前选择', async () => {
    const load = vi.fn(async (): Promise<PoolStorageDto> => ({ mode: 'credentials', backend: 'credentials', encrypted: false, unavailable: 'no-credentials-service' }))
    const update = vi.fn(async () => ({ mode: 'credentials' as const, backend: 'credentials' as const, encrypted: false }))
    await act(async () => {
      root.render(createElement(ProgressUpdatesSettingsSection, {
        openPanel: () => {}, close: () => {}, settings: form(), loadCredentialStorage: load, updateCredentialStorage: update,
      }))
    })
    await act(async () => { container.querySelector<HTMLButtonElement>('[data-dsh-part="settings-credential-storage-configure"]')!.click() })
    expect(container.querySelector('[data-dsh-part="settings-credential-storage-unavailable"]')?.textContent).toContain('没有提供凭据库服务')
    expect(container.querySelector<HTMLSelectElement>('[data-dsh-part="settings-credential-storage-select"]')!.value).toBe('credentials')
  })
})
