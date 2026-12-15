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

export interface RegisteredPreferenceStoreConfig<TState, TPatch> {
  readonly settings: unknown
  readonly namespace: string
  readonly schema: unknown
  readonly fallbackStore: {
    read(): Promise<TState>
    updateSettings(patch: TPatch): Promise<TState>
  }
  readonly initialFallback: () => TState
  readonly readStatus: (raw: unknown) => TState
  readonly parseCurrent?: (raw: unknown) => TState
  readonly merge: (current: TState, patch: TPatch) => TState
  readonly toScopeUpdate?: (normalized: TState) => object
  readonly onReady?: (scope: SettingsScope<unknown>) => Promise<void>
}

export interface RegisteredPreferenceStore<TState, TPatch> {
  ready(): Promise<void>
  status(): TState
  update(patch: TPatch): Promise<TState>
}

/** Bind preferences to `settings.register` when available, otherwise to the sibling JSON file. */
export function createRegisteredPreferenceStore<TState extends object, TPatch>(
  config: RegisteredPreferenceStoreConfig<TState, TPatch>,
): RegisteredPreferenceStore<TState, TPatch> {
  if (!hasRegister(config.settings)) {
    let snapshot = config.initialFallback()
    const warmed = config.fallbackStore.read().then((stored) => { snapshot = stored }).catch(() => undefined)
    return {
      ready: () => warmed,
      status: () => snapshot,
      update: async (patch) => {
        snapshot = await config.fallbackStore.updateSettings(patch)
        return snapshot
      },
    }
  }
  const scope = config.settings.register(resolveSettingsNamespace(config.namespace), config.schema)
  const parseCurrent = config.parseCurrent ?? config.readStatus
  return {
    ready: config.onReady ? () => config.onReady!(scope).catch(() => undefined) : async () => undefined,
    status: () => config.readStatus(scope.get()),
    update: async (patch) => {
      const normalized = config.merge(parseCurrent(scope.get()), patch)
      await scope.update(config.toScopeUpdate ? config.toScopeUpdate(normalized) : normalized)
      // Best-effort mirror: a failing file write must not fail the update, but the
      // write still has to settle before update() returns so cleanup cannot race it.
      await config.fallbackStore.updateSettings(patch).catch(() => undefined)
      return normalized
    },
  }
}
