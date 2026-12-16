/** Progress-updates browser half, installed from the client entry. */

import type { Context as ClientContext } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-client-ui-settings/client'
import type { SidebarRightTabDefinition, SidebarRightTabRegistryService } from './contracts.ts'
import { ProgressUpdatesArtwork } from './guide-artwork.tsx'
import { ProgressRow } from './progress-row.tsx'
import { ProgressUpdatesSettingsSection } from './settings-section.tsx'
import { ProgressUpdatesTab, ProgressUpdatesTabTitle, type ProgressSnapshotSource } from './updates-panel.tsx'
import { ProgressSessionSection, SESSION_SECTION_ID } from './session-section.tsx'
import { PROGRESS_UPDATE_TOOL_NAME } from './tool-name.ts'
import { createHostProgressSource, isProgressUpdatesHostPresent, type HostProgressSource } from './host-source.ts'
import { createProgressSettingsForm, type ProgressSettingsForm } from './settings-binding.ts'
import { fetchReasoningSeedRoutes, type ReasoningSeedCatalogFetchOptions } from './reasoning-seed-catalog.ts'
import { fetchTaskExecutionSeedExtensionStatus, installTaskExecutionSeedExtension, uninstallTaskExecutionSeedExtension, updateTaskExecutionSeedExtension } from './task-execution-seed-extension.ts'
import { NS_PROGRESS_UPDATES, zh, type ProgressUpdatesLocaleKey } from './locales.ts'

/** Tab id, also the key for the keyed slot registrations. */
export const PANEL_TAB_ID = '@eddyskywalker/dsh-chatgpt-subscription/progress-updates'

/** Tab kind used by `ctx.sidebarRight.openTab`. */
export const PANEL_TAB_KIND = 'progress-updates'

/** A separate settings section, not part of the subscription hub. */
export const SETTINGS_SECTION_ID = 'progress-updates'

/** Navigation order 150, after every existing setting entry. */
export const SETTINGS_SECTION_ORDER = 150

export interface ProgressUpdatesClientOptions {
  /** Explicit source wins, for tests and replacement implementations. */
  source?: ProgressSnapshotSource
  openPanel?: (kind: string) => void
  settings?: ProgressSettingsForm
}

/** Optional session-panel slot; narrowed to inject/register because merging its owner into SlotMap conflicts with the official declaration. */
interface SessionPanelSlotsService {
  inject(name: string, callback: () => (() => void) | void): unknown
  register(options: Record<string, unknown>, component: unknown): () => void
}

/** Read an optional service through `get`; a name outside this scope's inject list would throw on property access. */
function serviceOf(ctx: ClientContext, name: string): unknown {
  try {
    return (ctx as unknown as { get(name: string): unknown }).get(name)
  } catch {
    // The context refused the lookup (service absent or unloaded): treat it as missing.
    return undefined
  }
}

/** Prefer an explicit opener, else `ctx.sidebarRight`; fall back to a no-op so a settings button never breaks the GUI. Re-read the service on every click because it may mount late or unload. */
function openPanelAction(ctx: ClientContext, explicit?: (kind: string) => void): () => void {
  return () => {
    if (explicit !== undefined) {
      explicit(PANEL_TAB_KIND)
      return
    }
    const sidebarRight = serviceOf(ctx, 'sidebarRight') as { openTab?: (kind: string) => void } | undefined
    if (typeof sidebarRight?.openTab !== 'function') return
    sidebarRight.openTab(PANEL_TAB_KIND)
  }
}

/** Registration failures are swallowed: an apply throw would take down the whole web shell. */
export function installProgressUpdatesClient(ctx: ClientContext, options: ProgressUpdatesClientOptions = {}): void {
  const explicitSource = options.source

  /** Probe once at startup; with an explicit source the host is not in the path and no probe is needed. */
  let hostPresent = true
  const registrations: Array<() => void> = []
  const keep = (dispose: () => void): () => void => {
    registrations.push(dispose)
    return dispose
  }
  if (explicitSource === undefined) {
    void isProgressUpdatesHostPresent().then((present) => {
      if (present) return
      hostPresent = false
      for (const dispose of registrations.splice(0)) {
        try {
          dispose()
        } catch {
          // The slot service is already unloaded: nothing to withdraw.
        }
      }
    })
  }

  /** One polling source per session, cached across session switches; a missing id falls back to the host's merged bucket. */
  const hostSources = new Map<string, HostProgressSource>()

  const hostSourceOf = (sessionId: string | undefined): HostProgressSource => {
    const key = sessionId ?? ''
    let source = hostSources.get(key)
    if (source === undefined) {
      source = createHostProgressSource(sessionId === undefined || sessionId === '' ? undefined : sessionId)
      hostSources.set(key, source)
    }
    return source
  }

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

  // Stop every poll on unload: a disabled plugin row must leave no requests in flight.
  ctx.effect(() => () => {
    for (const source of hostSources.values()) {
      try {
        source.stop()
      } catch {
        // A failed stop has no remedy and must not escape into the unload path.
      }
    }
    hostSources.clear()
  }, 'dsh-progress-updates: poll lifecycle')

  /** Try the property read first, then `get()`; this plugin's static inject list does not contain `sidebarRightTabs`. */
  const tabsOf = (scope: ClientContext): SidebarRightTabRegistryService | undefined => {
    try {
      const direct = (scope as unknown as { sidebarRightTabs?: SidebarRightTabRegistryService }).sidebarRightTabs
      if (direct !== undefined) return direct
    } catch {
      // Cordis refused the property read (not in this scope's inject list): treat it as missing.
    }
    return serviceOf(scope, 'sidebarRightTabs') as SidebarRightTabRegistryService | undefined
  }

  /** Declare the tab type; omitting `patterns` makes it a page tab. Without ui-sidebar-right the whole step is skipped and registered later through `ctx.inject`. */
  const registerTabDefinition = (targetCtx: ClientContext): (() => void) => {
    const tabs = tabsOf(targetCtx)
    if (typeof tabs?.register !== 'function') return () => {}
    try {
      const definition: SidebarRightTabDefinition = {
        id: PANEL_TAB_ID,
        kind: PANEL_TAB_KIND,
        title: () => {
          try {
            return ctx.locale.bind(NS_PROGRESS_UPDATES)('progressTitle')
          } catch {
            return zh.progressTitle
          }
        },
        // The guide entry is the visible arrival point; a registered type alone adds no clickable card.
        guide: [{
          id: 'open',
          order: 60,
          title: () => {
            try {
              return ctx.locale.bind(NS_PROGRESS_UPDATES)('progressTitle')
            } catch {
              return zh.progressTitle
            }
          },
          description: () => {
            try {
              return ctx.locale.bind(NS_PROGRESS_UPDATES)('progressGuideNote')
            } catch {
              return zh.progressGuideNote
            }
          },
          icon: ProgressUpdatesArtwork,
        }],
      }
      return tabs.register(definition)
    } catch {
      return () => {}
    }
  }
  const immediateTabs = tabsOf(ctx)
  const injectService = (ctx as unknown as {
    inject?: (deps: readonly string[], callback: (scope: ClientContext) => void) => void
  }).inject
  if (typeof immediateTabs?.register === 'function' || typeof injectService !== 'function') {
    // Service is present (or this context cannot inject): register in place.
    ctx.effect(() => registerTabDefinition(ctx), 'dsh-progress-updates: tab type')
  } else {
    // Service is not up yet: register when it arrives, otherwise the sidebar never shows this entry.
    injectService.call(ctx, ['sidebarRightTabs'], (scope) => {
      scope.effect(() => registerTabDefinition(scope), 'dsh-progress-updates: tab type')
    })
  }

  /** The progress row in the transcript: the primary form, independent of the sidebar and host route. */
  ctx.slots.inject('tool.call.toolview', () => {
    if (!hostPresent) return () => {}
    try {
      return keep(ctx.slots.register({
        name: 'tool.call.toolview',
        key: PROGRESS_UPDATE_TOOL_NAME,
        locale: NS_PROGRESS_UPDATES,
      }, ProgressRow))
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('sidebar.right.pane.tab', () => {
    if (!hostPresent) return () => {}
    try {
      return keep(ctx.slots.register({
        name: 'sidebar.right.pane.tab',
        key: PANEL_TAB_ID,
        locale: NS_PROGRESS_UPDATES,
        // Session-scoped injection factory: the first argument is the current session id.
        inject: (sessionId: string) => ({
          source: explicitSource ?? hostSourceOf(sessionId),
        }),
      }, ProgressUpdatesTab))
    } catch {
      return () => {}
    }
  })

  ctx.slots.inject('sidebar.right.pane.tab.title', () => {
    if (!hostPresent) return () => {}
    try {
      return keep(ctx.slots.register({
        name: 'sidebar.right.pane.tab.title',
        key: PANEL_TAB_ID,
        locale: NS_PROGRESS_UPDATES,
      }, ProgressUpdatesTabTitle))
    } catch {
      return () => {}
    }
  })

  /** A separate settings section, without which the panel has no visible entrance. */
  const sessionPanelSlots = ctx.slots as unknown as SessionPanelSlotsService
  sessionPanelSlots.inject('conversation.session.panel.section', () => {
    if (!hostPresent) return () => {}
    try {
      return keep(sessionPanelSlots.register({
        name: 'conversation.session.panel.section',
        id: SESSION_SECTION_ID,
        order: 320,
        label: () => {
          try { return ctx.locale.bind(NS_PROGRESS_UPDATES)('progressTitle') }
          catch { return zh.progressTitle }
        },
        locale: NS_PROGRESS_UPDATES,
        inject: (sessionId: string) => ({
          source: explicitSource ?? hostSourceOf(sessionId),
          t: ctx.locale?.bind?.(NS_PROGRESS_UPDATES),
        }),
      }, ProgressSessionSection))
    } catch { return () => {} }
  })

  ctx.slots.inject('settings.section', () => {
    if (!hostPresent) return () => {}
    try {
      const openPanel = openPanelAction(ctx, options.openPanel)
      return keep(ctx.slots.register({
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
          const loadTaskExecutionSeedExtension = () => fetchTaskExecutionSeedExtensionStatus()
          const installTaskExecutionSeedExtensionAction = () => installTaskExecutionSeedExtension()
          const uninstallTaskExecutionSeedExtensionAction = () => uninstallTaskExecutionSeedExtension()
          const updateTaskExecutionSeedExtensionAction = () => updateTaskExecutionSeedExtension()
          return currentSettings === undefined
            ? { openPanel, loadReasoningSeedRoutes, loadTaskExecutionSeedExtension, installTaskExecutionSeedExtension: installTaskExecutionSeedExtensionAction, uninstallTaskExecutionSeedExtension: uninstallTaskExecutionSeedExtensionAction, updateTaskExecutionSeedExtension: updateTaskExecutionSeedExtensionAction }
            : { openPanel, settings: currentSettings, loadReasoningSeedRoutes, loadTaskExecutionSeedExtension, installTaskExecutionSeedExtension: installTaskExecutionSeedExtensionAction, uninstallTaskExecutionSeedExtension: uninstallTaskExecutionSeedExtensionAction, updateTaskExecutionSeedExtension: updateTaskExecutionSeedExtensionAction }
        },
      }, ProgressUpdatesSettingsSection))
    } catch {
      return () => {}
    }
  })
}
