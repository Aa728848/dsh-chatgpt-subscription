/**
 * Local stand-ins for the harness settings seam. Newer harness uses SettingsForms
 * without a register API; older 0.1.2-0.1.6 exposes only register, so the seam is
 * probed at runtime. Nothing else in `src/host/**` may import the removed names.
 */

import * as SettingsModule from '@deepseek-ai/dsh-settings'

export type SettingsWatch<T> = (next: T, prev: T) => void | Promise<void>

export interface SettingsScope<T> {
  get(): T
  /**
   * Typed `object` because that is what the older harness accepted: a deep partial
   * of the namespace value.
   */
  update(patch: object): Promise<unknown>
  watch(callback: SettingsWatch<T>): () => void
}

export interface SettingsService {
  register(namespace: unknown, schema: unknown): SettingsScope<unknown>
}

/** False for SettingsForms, reduced test contexts, or no settings service. */
export function hasRegister(settings: unknown): settings is SettingsService {
  if (typeof settings !== 'object' || settings === null) return false
  return typeof (settings as { register?: unknown }).register === 'function'
}

/**
 * Older harness brands namespaces through `settingsNamespace`; builds without it,
 * and test doubles, take the plain string.
 */
export function resolveSettingsNamespace(namespace: string): unknown {
  const factory = (SettingsModule as unknown as { settingsNamespace?: (namespace: string) => unknown })
    .settingsNamespace
  return typeof factory === 'function' ? factory(namespace) : namespace
}
