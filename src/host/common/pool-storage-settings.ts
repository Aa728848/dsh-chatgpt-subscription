/**
 * The profile sets the deployment default; the card writes the operator's choice
 * here instead of rewriting `cordis.yml`. Stored beside the plugin's other state,
 * atomic and schema-validated; null means the profile keeps winning.
 */

import { join } from 'node:path'
import z from '@deepseek-ai/schemastery'
import { dshHomeDir } from './home.ts'
import { FilePreferencesStore } from './file-preferences.ts'
import { DEFAULT_POOL_STORAGE_MODE, poolStorageChanged } from './pool-storage.ts'
import type { PoolStorageMode } from '../../shared/contracts.ts'

export function poolStorageSettingsPath(): string {
  return join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-pool-storage.json')
}

/** Stored choice; null means nobody chose here, so the profile wins. */
interface PoolStorageDocument {
  mode: PoolStorageMode | null
}

const schema = z.object({
  mode: z.union([z.const('keyring'), z.const('credentials'), z.const(null)])
    .default(null),
}) as unknown as z<PoolStorageDocument>

export class PoolStorageSettings {
  private readonly store: FilePreferencesStore<PoolStorageDocument>

  constructor(filePath = poolStorageSettingsPath()) {
    this.store = new FilePreferencesStore<PoolStorageDocument>(schema, filePath)
  }

  hydrate(): Promise<void> {
    return this.store.hydrate()
  }

  chosen(): PoolStorageMode | null {
    return this.store.get().mode
  }

  effective(configured?: PoolStorageMode): PoolStorageMode {
    return this.chosen() ?? configured ?? DEFAULT_POOL_STORAGE_MODE
  }

  /**
   * Store the choice and invalidate pool backends in one step. A route that forgot
   * the second step would leave pools on the old store until restart, reading and
   * writing in different places.
   */
  async update(mode: PoolStorageMode): Promise<void> {
    await this.store.update({ mode })
    poolStorageChanged()
  }
}
