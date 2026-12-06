/**
 * Progress-updates loader row: registers the `progress_update` tool, its prompt section,
 * the read route and nudge counting, independently of any provider line.
 */
import type { Context } from '@deepseek-ai/cordis'
import {
  installProgressUpdates,
  type ProgressUpdatesContext,
  type ProgressUpdatesSettings,
} from '../host/runtime/progress-updates/index.ts'

export const name = 'dsh-chatgpt-subscription-progress-updates'

/**
 * This row waits for no service: optional services are probed at call time and a host
 * without one degrades to a weaker implementation instead of failing to mount.
 */
export const inject: string[] = []

/**
 * Settings arrive from the core row in either order: deliver immediately when it is already
 * mounted, otherwise park the callback until the core calls. A global symbol keeps two
 * module instances sharing one slot, and `apply` never waits on the core.
 */
const SETTINGS_BRIDGE_SLOT = Symbol.for('dsh-chatgpt-subscription.progress-updates.settings-bridge')

interface ProgressSettingsBridge {
  read?: () => ProgressUpdatesSettings
  readonly waiters: Set<(read: () => ProgressUpdatesSettings) => void>
}

function progressSettingsBridge(): ProgressSettingsBridge {
  const holder = globalThis as unknown as Record<symbol, unknown>
  const existing = holder[SETTINGS_BRIDGE_SLOT] as ProgressSettingsBridge | undefined
  if (existing !== undefined && existing.waiters instanceof Set) return existing
  const created: ProgressSettingsBridge = { waiters: new Set() }
  holder[SETTINGS_BRIDGE_SLOT] = created
  return created
}

/** Hand over the volatile settings reader; last delivery wins after a core remount. */
export function attachProgressSettings(read: () => ProgressUpdatesSettings): void {
  const bridge = progressSettingsBridge()
  bridge.read = read
  for (const waiter of [...bridge.waiters]) {
    bridge.waiters.delete(waiter)
    waiter(read)
  }
}

export function apply(ctx: Context): void {
  // No settings yet: stay idle without blocking loader.await() when the core row is disabled.
  // Pass the reader, not a snapshot: settings saves and core remounts take effect immediately.
  const bridge = progressSettingsBridge()
  ctx.effect(() => {
    let disposed = false
    let mounted = false
    let uninstall: (() => void) | undefined
    const mount = (read: () => ProgressUpdatesSettings): void => {
      if (disposed || mounted) return
      mounted = true
      uninstall = installProgressUpdates(ctx as unknown as ProgressUpdatesContext, {
        settings: () => (bridge.read ?? read)(),
      })
    }
    if (bridge.read !== undefined) {
      mount(bridge.read)
    } else {
      bridge.waiters.add(mount)
    }
    return () => {
      disposed = true
      bridge.waiters.delete(mount)
      uninstall?.()
    }
  }, 'dsh-progress-updates: host half')
}
