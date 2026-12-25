import fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { dshHomeDir } from './home.ts'

/**
 * Persist the last successful listing so a restart answers from disk before the
 * upstream wait, which can otherwise time out on a fresh install. Writes are
 * best-effort: persistence is an optimization, never a capability.
 */

export function catalogSnapshotPath(name: string): string {
  return path.join(dshHomeDir(), 'storages', `${name}-catalog.json`)
}

/**
 * `null` means "nothing synced yet" rather than zero models; the overview hides
 * the count in that case.
 */
export function catalogTotal(count: number): number | null {
  return count === 0 ? null : count
}

/**
 * Snapshot name includes the credential scope because the file answers before any
 * credential is read; otherwise a region-specific listing could answer another
 * scope. Everything outside `[a-z0-9]` folds to `_`, keeping paths confined.
 */
export function catalogSnapshotName(base: string, scope: string): string {
  const normalized = scope.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
  return normalized === '' ? base : `${base}-${normalized}`
}

/** Shape errors and unreadable files return undefined; the next fetch overwrites. */
export async function readCatalogSnapshot<T>(
  name: string,
  parseModels: (value: unknown) => T[] | undefined,
): Promise<{ fetchedAt: number; models: T[] } | undefined> {
  try {
    const content = await fs.readFile(catalogSnapshotPath(name), 'utf8')
    const parsed: unknown = JSON.parse(content)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined
    const record = parsed as Record<string, unknown>
    const fetchedAt = record.fetchedAt
    if (typeof fetchedAt !== 'number' || !Number.isFinite(fetchedAt) || fetchedAt <= 0) return undefined
    const models = parseModels(record.models)
    if (models === undefined || models.length === 0) return undefined
    return { fetchedAt, models }
  } catch {
    return undefined
  }
}

/**
 * Writes are fire-and-forget in production, so tests need this set to wait for
 * them; a late write could otherwise recreate a deleted test directory.
 */
const pendingSnapshotWrites = new Set<Promise<void>>()

const STALE_SNAPSHOT_TEMP_MS = 10 * 60 * 1000
const SNAPSHOT_SWEEP_INTERVAL_MS = 10 * 60 * 1000
const LEGACY_OR_NEW_TEMP_SUFFIX = /\.tmp\.(?:\d{13}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i
const lastSnapshotSweepAt = new Map<string, number>()

/**
 * Only remove orphan files created by this writer's older and newer temp-name
 * formats. Other stores share `storages/`, and a concurrent writer's file may
 * be young enough that its mtime still looks active, so exact ownership and
 * age both gate deletion. Old failures had no cleanup path; newer ones only
 * reach here after a crash or process exit.
 */
export async function pruneCatalogSnapshotTemps(filePath: string, now = Date.now()): Promise<number> {
  const directory = path.dirname(filePath)
  const prefix = path.basename(filePath) + '.tmp.'
  let entries
  try {
    entries = await fs.readdir(directory, { withFileTypes: true })
  } catch {
    return 0
  }
  let removed = 0
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.startsWith(prefix)) continue
    if (!LEGACY_OR_NEW_TEMP_SUFFIX.test(entry.name.slice(prefix.length - 5))) continue
    const target = path.join(directory, entry.name)
    try {
      const stats = await fs.stat(target)
      if (!stats.isFile() || now - stats.mtimeMs < STALE_SNAPSHOT_TEMP_MS) continue
      await fs.unlink(target)
      removed += 1
    } catch {
      // A concurrent sweeper or rename can remove it first; cleanup stays best-effort.
    }
  }
  return removed
}

async function sweepStaleSnapshotTemps(filePath: string): Promise<void> {
  const now = Date.now()
  const previous = lastSnapshotSweepAt.get(filePath)
  if (previous !== undefined && now >= previous && now - previous < SNAPSHOT_SWEEP_INTERVAL_MS) return
  lastSnapshotSweepAt.set(filePath, now)
  await pruneCatalogSnapshotTemps(filePath, now)
}

export function writeCatalogSnapshot<T>(name: string, models: T[], fetchedAt: number): Promise<void> {
  const write = (async (): Promise<void> => {
    const filePath = catalogSnapshotPath(name)
    const tmp = `${filePath}.tmp.${randomUUID()}`
    let handle: Awaited<ReturnType<typeof fs.open>> | undefined
    let ownsTemp = false
    try {
      await fs.mkdir(path.dirname(filePath), { recursive: true })
      handle = await fs.open(tmp, 'wx')
      ownsTemp = true
      await handle.writeFile(JSON.stringify({ fetchedAt, models }, null, 2), 'utf8')
      await handle.close()
      handle = undefined
      await fs.rename(tmp, filePath)
      ownsTemp = false
    } catch {
      // Best-effort: an unwritable home must not fail the caller.
    } finally {
      if (handle !== undefined) await handle.close().catch(() => undefined)
      if (ownsTemp) await fs.unlink(tmp).catch(() => undefined)
      try {
        await sweepStaleSnapshotTemps(filePath)
      } catch {
        // Sweeping must never turn an optional cache write into a failure.
      }
    }
  })()
  pendingSnapshotWrites.add(write)
  void write.finally(() => { pendingSnapshotWrites.delete(write) })
  return write
}

/**
 * Yield first: a caller still fetching registers its write only after its await,
 * so reading the set immediately would miss it. Production never calls this.
 */
export async function flushCatalogSnapshots(): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    // Settle queued writes, then yield so revalidating callers register theirs.
    if (pendingSnapshotWrites.size > 0) await Promise.all([...pendingSnapshotWrites])
    await new Promise((resolve) => { setImmediate(resolve) })
    if (pendingSnapshotWrites.size === 0) return
  }
}

/**
 * Warm from the snapshot only when it is fresher than memory; returns `fetchedAt`
 * or 0 when no usable snapshot exists.
 */
export async function rehydrateCatalogCache<T>(
  name: string,
  parseModels: (value: unknown) => T[] | undefined,
  accept: (fetchedAt: number, models: T[]) => void,
  currentFetchedAt: number,
): Promise<number> {
  const snapshot = await readCatalogSnapshot(name, parseModels)
  if (snapshot === undefined || snapshot.fetchedAt <= currentFetchedAt) return 0
  accept(snapshot.fetchedAt, snapshot.models)
  return snapshot.fetchedAt
}
