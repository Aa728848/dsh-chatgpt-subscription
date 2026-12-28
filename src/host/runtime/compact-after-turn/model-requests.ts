import path from 'node:path'
import type z from '@deepseek-ai/schemastery'
import { z as zod } from 'zod'
import type { ModelRequestStateDto } from '../../../shared/compact-after-turn.ts'
import { FilePreferencesStore } from '../../common/file-preferences.ts'
import { dshHomeDir } from '../../common/home.ts'

const MAX_CHOICES = 512
const LINEAGE_DEPTH_LIMIT = 16
const document = zod.object({
  sessions: zod.array(zod.object({ sessionId: zod.string().min(1), enabled: zod.boolean() })).max(MAX_CHOICES).default([]),
})
type Choices = zod.infer<typeof document>
const validate = ((input: unknown) => document.parse(input)) as z<Choices>

/** Only explicit choices are saved, newest first. Inherited values always follow their source. */
export class ModelRequestStore {
  private readonly store: FilePreferencesStore<Choices>
  private readonly fallback: () => boolean
  private readonly parentOf: (id: string) => unknown
  private pending: Promise<void> = Promise.resolve()

  constructor(fallback: () => boolean, parentOf: (id: string) => unknown,
    filePath = path.join(dshHomeDir(), 'storages', 'dsh-chatgpt-subscription-model-requests.json')) {
    this.fallback = fallback
    this.parentOf = parentOf
    this.store = new FilePreferencesStore(validate, filePath)
  }

  hydrate(): Promise<void> {
    return this.store.hydrate()
  }

  state(sessionId?: string, parentSession?: unknown): ModelRequestStateDto {
    const { sessions } = this.store.get()
    let id = sessionId
    const seen = new Set<string>()
    while (sessions.length && id && !seen.has(id) && seen.size <= LINEAGE_DEPTH_LIMIT) {
      const choice = sessions.find(entry => entry.sessionId === id)
      if (choice) return { enabled: choice.enabled, source: id === sessionId ? 'session' : 'ancestor' }
      seen.add(id)
      try {
        // A delegated agent can still know its parent after the registry has forgotten it.
        const parent = (id === sessionId ? parentSession : undefined) ?? this.parentOf(id)
        id = typeof parent === 'string' ? parent : undefined
      } catch {
        break
      }
    }
    return { enabled: this.fallback(), source: 'global' }
  }

  update(sessionId: string, enabled: boolean): Promise<void> {
    // Serialize the read as well as the write so two menus cannot overwrite one another.
    const operation = this.pending.then(async () => {
      await this.store.hydrate()
      const others = this.store.get().sessions.filter(entry => entry.sessionId !== sessionId)
      await this.store.update({ sessions: [{ sessionId, enabled }, ...others.slice(0, MAX_CHOICES - 1)] })
    })
    this.pending = operation.catch(() => undefined)
    return operation
  }
}
