/**
 * Live model catalogue read through one disposable ACP session and cached in memory and on disk.
 * The signed-in account, not this plugin, defines the catalogue, so no bundled model table is
 * authoritative.
 */

import type { AcpClient } from './acp-client.ts'
import { AcpClient as Client } from './acp-client.ts'
import { collapseModels, type AcpAvailableModel, type AcpModelOption } from './types.ts'
import {
  catalogSnapshotName,
  readCatalogSnapshot,
  writeCatalogSnapshot,
} from '../../common/catalog-snapshot.ts'
import type { AntigravityAcpModelDto } from '../../../shared/antigravity-acp-contracts.ts'
import type { AcpLaunch } from './adapter.ts'
import { CATALOG_SNAPSHOT_NAME } from './types.ts'
import { asRecord } from '../../common/json-utils.ts'

/**
 * How long a live listing is trusted before a background refresh. A refresh spawns `agy`,
 * while plan changes are rare and the card exposes an explicit force-refresh action.
 */
export const CATALOG_TTL_MS = 15 * 60_000

/** A failed cold read is retried at most once per window unless explicitly forced. */
export const CATALOG_FAILURE_TTL_MS = 5 * 60_000

/** Budget for passive launch resolution and one ACP session read; explicit CLI downloads are outside it. */
export const CATALOG_TIMEOUT_MS = 20_000

export interface AcpCatalogRead {
  models: AntigravityAcpModelDto[]
  /** Subscription tier the server reported, when it reported one. */
  tier?: { id: string; name: string }
  /** Whether this came from the persisted snapshot rather than a live session. */
  fromSnapshot: boolean
  /** Unix milliseconds this listing was produced. */
  fetchedAt: number
}

/** The reader, with the cache it maintains. */
export class AcpCatalog {
  private cached: AcpCatalogRead | undefined
  private failedAt: number | undefined
  private inflight: Promise<AcpCatalogRead | undefined> | undefined
  private readonly snapshotName: string

  constructor(
    private readonly resolveLaunch: (options: { download: boolean }) => Promise<AcpLaunch>,
    private readonly spawnClient: (launch: AcpLaunch) => AcpClient,
    private readonly scope: string = 'default',
    private readonly now: () => number = Date.now,
  ) {
    this.snapshotName = catalogSnapshotName(CATALOG_SNAPSHOT_NAME, scope)
  }

  /** The listing without touching the network: what the picker renders first. */
  async rehydrate(): Promise<AcpCatalogRead | undefined> {
    if (this.cached !== undefined) return this.cached
    const snapshot = await readCatalogSnapshot<AntigravityAcpModelDto>(this.snapshotName, parseSnapshotModels)
    if (snapshot === undefined) return undefined
    this.cached = { models: snapshot.models, fromSnapshot: true, fetchedAt: snapshot.fetchedAt }
    return this.cached
  }

  /**
   * Read the live listing, or answer from cache while a refresh runs.
   */
  async read(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<AcpCatalogRead | undefined> {
    const current = this.cached ?? await this.rehydrate()
    if (!options.force) {
      if (current !== undefined && this.now() - current.fetchedAt < CATALOG_TTL_MS) return current
      if (this.failedAt !== undefined && this.now() - this.failedAt < CATALOG_FAILURE_TTL_MS) return current
    }
    if (this.inflight !== undefined) return this.inflight
    this.inflight = this.refresh(options.signal, options.force === true)
      .catch(() => {
        this.failedAt = this.now()
        return current
      })
      .finally(() => {
        this.inflight = undefined
      })
    return this.inflight
  }

  /** Discard the in-memory listing; the next read rehydrates from disk. */
  invalidate(): void {
    this.cached = undefined
    this.failedAt = undefined
  }

  private async refresh(signal: AbortSignal | undefined, download: boolean): Promise<AcpCatalogRead | undefined> {
    const resolving = this.resolveLaunch({ download })
    // A deliberate refresh may install a large CLI archive; passive model aggregation must stay bounded.
    const launch = download ? await resolving : await withTimeout(resolving, CATALOG_TIMEOUT_MS)
    const client = this.spawnClient(launch)
    try {
      const result = await withTimeout(readCatalogFrom(client, signal), CATALOG_TIMEOUT_MS)
      const read: AcpCatalogRead = {
        models: result.models,
        ...(result.tier === undefined ? {} : { tier: result.tier }),
        fromSnapshot: false,
        fetchedAt: this.now(),
      }
      this.cached = read
      this.failedAt = undefined
      await writeCatalogSnapshot(this.snapshotName, read.models, read.fetchedAt).catch(() => undefined)
      return read
    } finally {
      await client.dispose().catch(() => undefined)
    }
  }
}

/**
 * Read one catalogue from a connected agent. ACP publishes the model list twice - as `availableModels`
 * (tier ids) and as a `model` config option (base ids) - and the thinking ladder as a separate
 * `thought_level` option. The three are reconciled here rather than in three call sites; see {@link
 * collapseModels}.
 */
export async function readCatalogFrom(
  client: AcpClient,
  signal?: AbortSignal,
): Promise<{ models: AntigravityAcpModelDto[]; tier?: { id: string; name: string } }> {
  await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: { name: 'dsh-chatgpt-subscription', version: '1.0.0' },
  }, signal)
  // This is a passive read. An authentication wall is a failed read, never a
  // reason to start OAuth or open the user's browser; explicit login owns that.
  const session = asRecord(await client.request('session/new', { cwd: process.cwd(), mcpServers: [] }, signal))
  if (session === undefined) throw new Error('Antigravity ACP did not return a session.')
  // Accept both nested and top-level tier lists; reading only one can silently
  // empty every model's thinking ladder.
  const availableModels = readAvailableModels(
    asRecord(session.models)?.availableModels ?? session.availableModels,
  )
  const configOptions = Array.isArray(session.configOptions) ? session.configOptions : []
  const modelOption = configOptions.find((entry): entry is Record<string, unknown> =>
    typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).id === 'model')
  // The thought_level option describes the session's current model only; each
  // model's own ladder comes from its tier-suffixed ids, so it is not read here.
  const optionValues = readOptionValues(modelOption)
  const models = collapseModels(optionValues, availableModels)
  const tier = readTier(session._meta)
  return { models, ...(tier === undefined ? {} : { tier }) }
}

function readAvailableModels(raw: unknown): AcpAvailableModel[] {
  if (!Array.isArray(raw)) return []
  const models: AcpAvailableModel[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.modelId !== 'string') continue
    models.push({
      modelId: record.modelId,
      ...(typeof record.name === 'string' ? { name: record.name } : {}),
      // Not every server publishes capacity, and the ones that do may not do it
      // per tier id; when it is there it is the upstream's own number and it
      // beats anything this line would otherwise declare.
      ...(typeof record.contextWindow === 'number' && record.contextWindow > 0 ? { contextWindow: record.contextWindow } : {}),
    })
  }
  return models
}

function readOptionValues(raw: Record<string, unknown> | undefined): AcpModelOption[] {
  const options = raw?.options
  if (!Array.isArray(options)) return []
  const values: AcpModelOption[] = []
  for (const entry of options) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.value !== 'string') continue
    values.push({ value: record.value, ...(typeof record.name === 'string' ? { name: record.name } : {}) })
  }
  return values
}

function readTier(meta: unknown): { id: string; name: string } | undefined {
  const antigravity = asRecord(asRecord(meta)?.antigravity)
  const tier = asRecord(antigravity?.tier)
  if (tier === undefined) return undefined
  const id = typeof tier.id === 'string' ? tier.id : undefined
  const name = typeof tier.name === 'string' ? tier.name : undefined
  if (id === undefined || name === undefined) return undefined
  return { id, name }
}

/** Parse one persisted snapshot; anything that is not a model row is dropped. */
function parseSnapshotModels(value: unknown): AntigravityAcpModelDto[] | undefined {
  if (!Array.isArray(value)) return undefined
  const models: AntigravityAcpModelDto[] = []
  for (const entry of value) {
    if (typeof entry !== 'object' || entry === null) continue
    const record = entry as Record<string, unknown>
    if (typeof record.id !== 'string' || typeof record.name !== 'string') continue
    models.push({
      id: record.id,
      name: record.name,
      efforts: Array.isArray(record.efforts) ? record.efforts.filter((level): level is string => typeof level === 'string') : [],
      ...(typeof record.contextWindow === 'number' ? { contextWindow: record.contextWindow } : {}),
    })
  }
  return models.length === 0 ? undefined : models
}

function withTimeout<T>(promise: Promise<T>, budgetMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Antigravity ACP catalogue read timed out after ${budgetMs}ms.`)), budgetMs)
    timer.unref?.()
    promise.then((value) => {
      clearTimeout(timer)
      resolve(value)
    }, (error) => {
      clearTimeout(timer)
      reject(error)
    })
  })
}

export { Client }
