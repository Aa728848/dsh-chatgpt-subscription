/** Bounded, atomic JSON persistence for swarm boards with restart-interruption detection. */
import fs from 'node:fs/promises'
import path from 'node:path'
import { dshHomeDir } from '../../common/home.ts'
import { MAX_SWARM_HISTORY, markSwarmInterruptedByRestart, type SwarmState } from './model.ts'
import { MAX_RETAINED_BOARDS, rememberSwarmBoard, type SwarmRegistry } from './registry.ts'

const STORE_VERSION = 1 as const
let writeSequence = 0

export function swarmBoardsStorePath(): string {
  return path.join(dshHomeDir(), 'storages', 'dsh-swarm-boards.json')
}

interface SwarmBoardsDocument {
  version: typeof STORE_VERSION
  savedAt: number
  boards: Record<string, SwarmState>
}

function isBoardState(value: unknown): value is SwarmState {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const record = value as Partial<SwarmState>
  return record.version === 1
    && typeof record.id === 'string'
    && typeof record.sessionId === 'string'
    && typeof record.goal === 'string'
    && typeof record.stage === 'string'
    && Array.isArray(record.tasks)
    && Array.isArray(record.criteria)
}

function sanitizeBoard(state: SwarmState): SwarmState {
  const clone = JSON.parse(JSON.stringify(state)) as SwarmState
  if (Array.isArray(clone.history) && clone.history.length > MAX_SWARM_HISTORY) {
    clone.history = clone.history.slice(-MAX_SWARM_HISTORY)
  }
  for (const task of clone.tasks) {
    if (typeof task.summary === 'string' && task.summary.length > 12000) task.summary = task.summary.slice(0, 12000)
    if (typeof task.error === 'string' && task.error.length > 2000) task.error = task.error.slice(0, 2000)
    if (typeof task.brief === 'string' && task.brief.length > 16000) task.brief = task.brief.slice(0, 16000)
    if (Array.isArray(task.priorAttempts) && task.priorAttempts.length > 2) {
      task.priorAttempts = task.priorAttempts.slice(-2)
    }
  }
  return clone
}

export interface SwarmBoardStoreOptions {
  registry: SwarmRegistry
  filePath?: string
  now?: () => number
  debounceMs?: number
  maxBoards?: number
}

export interface SwarmBoardStore {
  hydrate(): Promise<number>
  schedulePersist(): void
  flush(): Promise<void>
  dispose(): Promise<void>
}

export function createSwarmBoardStore(options: SwarmBoardStoreOptions): SwarmBoardStore {
  const filePath = options.filePath ?? swarmBoardsStorePath()
  const now = options.now ?? (() => Date.now())
  const debounceMs = options.debounceMs ?? 400
  const maxBoards = options.maxBoards ?? MAX_RETAINED_BOARDS
  const registry = options.registry

  let timer: ReturnType<typeof setTimeout> | undefined
  let writing: Promise<void> = Promise.resolve()
  let hydrated = false
  let disposed = false

  const writeSnapshot = async (): Promise<void> => {
    const entries = [...registry.boards.entries()].slice(-maxBoards)
    const boards: Record<string, SwarmState> = {}
    for (const [sessionId, state] of entries) {
      boards[sessionId] = sanitizeBoard(state)
    }
    const doc: SwarmBoardsDocument = { version: STORE_VERSION, savedAt: now(), boards }
    await fs.mkdir(path.dirname(filePath), { recursive: true })
    writeSequence += 1
    const tmp = `${filePath}.tmp.${process.pid}.${writeSequence}`
    try {
      await fs.writeFile(tmp, JSON.stringify(doc), { encoding: 'utf8', mode: 0o600 })
      await fs.rename(tmp, filePath)
    } finally {
      await fs.unlink(tmp).catch(() => undefined)
    }
  }

  const flush = (): Promise<void> => {
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    const next = writing.then(() => writeSnapshot(), () => writeSnapshot())
    writing = next.then(() => undefined, () => undefined)
    return next
  }

  const schedulePersist = (): void => {
    if (disposed) return
    if (timer !== undefined) return
    if (debounceMs <= 0) {
      void flush().catch(() => undefined)
      return
    }
    timer = setTimeout(() => {
      timer = undefined
      void flush().catch(() => undefined)
    }, debounceMs)
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref()
    }
  }

  const hydrate = async (): Promise<number> => {
    if (hydrated) return 0
    hydrated = true
    let parsed: unknown
    try {
      parsed = JSON.parse(await fs.readFile(filePath, 'utf8')) as unknown
    } catch {
      return 0
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 0
    const doc = parsed as Partial<SwarmBoardsDocument>
    if (doc.version !== STORE_VERSION || typeof doc.boards !== 'object' || doc.boards === null || Array.isArray(doc.boards)) {
      return 0
    }
    const stamp = now()
    let restored = 0
    let interrupted = false
    const entries = Object.entries(doc.boards as Record<string, unknown>).slice(-maxBoards)
    for (const [sessionId, rawState] of entries) {
      if (sessionId === '' || !isBoardState(rawState)) continue
      if (registry.boards.has(sessionId)) continue
      const state = sanitizeBoard(rawState)
      if (markSwarmInterruptedByRestart(state, stamp)) interrupted = true
      rememberSwarmBoard(registry, sessionId, state, maxBoards, false)
      restored += 1
    }
    if (interrupted && !disposed) {
      await flush().catch(() => undefined)
    }
    return restored
  }

  const dispose = async (): Promise<void> => {
    if (disposed) return
    disposed = true
    const hadPending = timer !== undefined
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    if (hadPending) {
      await flush().catch(() => undefined)
    } else {
      await writing
    }
  }

  return { hydrate, schedulePersist, flush, dispose }
}

/** Attach persistence to the shared registry; returns a disposer that restores the previous hook. */
export function attachSwarmBoardPersistence(registry: SwarmRegistry, options: Omit<SwarmBoardStoreOptions, 'registry'> = {}): {
  store: SwarmBoardStore
  dispose: () => void
} {
  const store = createSwarmBoardStore({ registry, ...options })
  const previous = registry.persistSource
  const hook = (): void => { store.schedulePersist() }
  registry.persistSource = hook
  void store.hydrate().catch(() => undefined)
  return {
    store,
    dispose: () => {
      if (registry.persistSource === hook) {
        if (previous !== undefined) registry.persistSource = previous
        else delete registry.persistSource
      }
      void store.dispose().catch(() => undefined)
    },
  }
}
