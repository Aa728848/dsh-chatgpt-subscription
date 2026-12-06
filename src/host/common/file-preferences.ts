/**
 * JSON storage for preferences the settings document cannot hold. Keeps the synchronous
 * get/update/watch contract, hydrates once from the harness home, and writes atomically.
 */

import fs from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type z from '@deepseek-ai/schemastery'
import { dshHomeDir } from './home.ts'
import type { SettingsScope, SettingsWatch } from './settings-compat.ts'

export function preferencesPath(): string {
  return path.join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-preferences.json')
}

let writeSequence = 0

export class FilePreferencesStore<T extends object> implements SettingsScope<T> {
  private value: T
  private loaded: Promise<void> | undefined
  private writing: Promise<unknown> = Promise.resolve()
  private readonly listeners = new Set<SettingsWatch<T>>()

  /**
   * `legacy` seeds an absent/default-only document from the harness settings document,
   * so values survive that document becoming unwritable.
   */
  constructor(
    private readonly schema: z<T>,
    private readonly filePath = preferencesPath(),
    private readonly legacy?: () => Promise<object | undefined>,
  ) {
    this.value = this.normalize({})
  }

  get(): T {
    return this.value
  }

  hydrate(): Promise<void> {
    this.loaded ??= this.read()
    return this.loaded
  }

  async update(patch: Partial<T>): Promise<T> {
    // A patch arriving before hydration must land on top of the file, not be
    // overwritten by the read still in flight.
    await this.hydrate()
    const operation = this.writing.then(async () => {
      const prev = this.value
      const next = this.normalize({ ...this.value, ...patch })
      await this.write(next)
      this.value = next
      this.notify(next, prev)
      return next
    })
    this.writing = operation.then(() => undefined, () => undefined)
    return operation
  }

  watch(callback: SettingsWatch<T>): () => void {
    this.listeners.add(callback)
    return () => {
      this.listeners.delete(callback)
    }
  }

  private normalize(input: object): T {
    return this.schema(input as never) as T
  }

  private async read(): Promise<void> {
    const stored = await this.readDocument()
    // A default-only document may predate the import, so it does not prove the
    // legacy values are absent.
    if (stored !== undefined && !isDeepStrictEqual(stored, this.normalize({}))) {
      this.adopt(stored)
      return
    }
    const imported = await this.legacy?.().catch(() => undefined)
    if (imported === undefined) return
    let value: T
    try {
      value = this.normalize(imported)
    } catch {
      return
    }
    if (isDeepStrictEqual(value, this.normalize({}))) return
    this.adopt(value)
    // Persist the import so the legacy document can be removed without losing it.
    await this.write(value).catch(() => undefined)
  }

  private async readDocument(): Promise<T | undefined> {
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as unknown
    } catch {
      return undefined
    }
    try {
      return this.normalize(parsed as object)
    } catch {
      // Schema-invalid documents are discarded, never half-trusted.
      return undefined
    }
  }

  private adopt(value: T): void {
    if (isDeepStrictEqual(value, this.value)) return
    const prev = this.value
    this.value = value
    this.notify(value, prev)
  }

  private notify(next: T, prev: T): void {
    for (const listener of [...this.listeners]) listener(next, prev)
  }

  private async write(value: T): Promise<void> {
    await fs.mkdir(path.dirname(this.filePath), { recursive: true })
    writeSequence += 1
    const tmp = `${this.filePath}.tmp.${process.pid}.${writeSequence}`
    try {
      // Owner-only on POSIX: a proxy URL can carry credentials.
      await fs.writeFile(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, this.filePath)
    } finally {
      // The rename consumes the temporary; a failed rename must not leave it behind.
      await fs.unlink(tmp).catch(() => undefined)
    }
  }
}
