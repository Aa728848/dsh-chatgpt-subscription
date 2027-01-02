/** Browser half of the agent-runtime settings section, installed from the client entry. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import { ProgressUpdatesSettingsSection } from './settings-section.tsx'
import { createProgressSettingsForm, type ProgressSettingsForm } from './settings-binding.ts'
import { fetchReasoningSeedRoutes, type ReasoningSeedCatalogFetchOptions } from './reasoning-seed-catalog.ts'
import { NS_PROGRESS_UPDATES, zh } from './locales.ts'
import { fetchPromptInjectionPresets } from './prompt-injection-presets.ts'
import { fetchCredentialStorage, saveCredentialStorage, type CredentialStorageLoader, type CredentialStorageUpdater } from './credential-storage.ts'

/** A separate settings section, not part of the subscription hub. */
export const SETTINGS_SECTION_ID = 'progress-updates'

/** Navigation order 150, after every existing setting entry. */
export const SETTINGS_SECTION_ORDER = 150

export interface ProgressUpdatesClientOptions {
  settings?: ProgressSettingsForm
  /** Explicit host adapters for tests and replacement implementations. */
  loadCredentialStorage?: CredentialStorageLoader
  updateCredentialStorage?: CredentialStorageUpdater
}

/** Registration failures are swallowed: an apply throw would take down the whole web shell. */
export function installProgressUpdatesClient(ctx: ClientContext, options: ProgressUpdatesClientOptions = {}): void {
  /** Use the caller's form channel, else `ctx.configForms`; a service that mounts later is picked up on render, and absence leaves the card read-only. */
  let settings: ProgressSettingsForm | undefined = options.settings
  const resolveSettings = (): ProgressSettingsForm | undefined => {
    if (settings !== undefined) return settings
    const form = createProgressSettingsForm(ctx as unknown as { get(name: string): unknown })
    if (form !== undefined) {
      settings = form
      ctx.effect(() => () => {
        form.dispose()
        if (settings === form) settings = undefined
      }, 'dsh-progress-updates: settings form')
    }
    return settings
  }
  resolveSettings()

  ctx.slots.inject('settings.section', () => {
    try {
      return ctx.slots.register({
        name: 'settings.section',
        id: SETTINGS_SECTION_ID,
        order: SETTINGS_SECTION_ORDER,
        label: () => {
          try {
            return ctx.locale.bind(NS_PROGRESS_UPDATES)('navTitle')
          } catch {
            return zh.navTitle
          }
        },
        locale: NS_PROGRESS_UPDATES,
        inject: () => {
          const currentSettings = resolveSettings()
          const loadReasoningSeedRoutes = (options?: ReasoningSeedCatalogFetchOptions) => {
            return fetchReasoningSeedRoutes(undefined, options)
          }
          const loadPromptInjectionPresets = () => fetchPromptInjectionPresets()
          const loadCredentialStorage = options.loadCredentialStorage ?? (() => fetchCredentialStorage())
          const updateCredentialStorage = options.updateCredentialStorage ?? ((mode) => saveCredentialStorage(mode))
          const injected = { loadReasoningSeedRoutes, loadPromptInjectionPresets, loadCredentialStorage, updateCredentialStorage }
          return currentSettings === undefined ? injected : { ...injected, settings: currentSettings }
        },
      }, ProgressUpdatesSettingsSection)
    } catch {
      return () => {}
    }
  })
}
